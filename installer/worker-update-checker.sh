#!/bin/bash
# ==============================================================================
# Sogni Fast Worker - Background Update Checker (Linux/macOS)
# ==============================================================================
# Checks for Docker image updates periodically and restarts if needed.
# ==============================================================================

set -Eeuo pipefail

SCRIPT_DIR="${SOGNI_INSTALLER_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)}"
SCRIPT_DIR="$(cd "$SCRIPT_DIR" && pwd -P)"
SOGNI_INSTALLER_DIR="$SCRIPT_DIR"
export SOGNI_INSTALLER_DIR
cd "$SCRIPT_DIR"

# shellcheck source=worker-compose.sh
source "$SCRIPT_DIR/worker-compose.sh"

INTERVAL="${INTERVAL:-900}"          # 15 minutes default
EVENT_POLL_INTERVAL="${EVENT_POLL_INTERVAL:-2}"
# Ownership records are installer-internal state. Keep their paths canonical so
# an inherited shell environment cannot make the checker and lifecycle scripts
# disagree about which process owns this installation.
LOCK_FILE="$SCRIPT_DIR/.update-checker.lock"
PID_FILE="$SCRIPT_DIR/.worker-update-checker.pid"
PULL_RETRIES="${PULL_RETRIES:-2}"
PULL_RETRY_SLEEP="${PULL_RETRY_SLEEP:-10}"
MAX_CHECKS="${MAX_CHECKS:-0}"        # Test/diagnostic override; 0 means forever
MANAGED_UPGRADE_PROTOCOL=2
MANAGED_UPGRADE_DIR="/run/sogni-managed-upgrade"
MANAGED_UPGRADE_HOST_FILE="$MANAGED_UPGRADE_DIR/host.json"
MANAGED_UPGRADE_REQUEST_FILE="$MANAGED_UPGRADE_DIR/request.json"
MANAGED_UPGRADE_COMMAND_FILE="$MANAGED_UPGRADE_DIR/command.json"
MANAGED_UPGRADE_ACK_FILE="$MANAGED_UPGRADE_DIR/ack.json"
MANAGED_UPGRADE_HOST_TTL="${MANAGED_UPGRADE_HOST_TTL:-15}"
MANAGED_UPGRADE_MESSAGE_TTL="${MANAGED_UPGRADE_MESSAGE_TTL:-3600}"
MANAGED_UPGRADE_DRAIN_TIMEOUT="${MANAGED_UPGRADE_DRAIN_TIMEOUT:-3540}"
MANAGED_UPGRADE_POLL_INTERVAL="${MANAGED_UPGRADE_POLL_INTERVAL:-2}"
MANAGED_UPGRADE_CLOCK_SKEW_MARGIN=5
MANAGED_UPGRADE_V2_MIN_VERSION="1.0.162"
# The LLM worker is built from its own repository and carries its own version
# line, so one shared floor cannot gate both products: sogni-llm-worker 1.0.13
# is the first release that implements the v2 drain protocol, and comparing it
# against the Comfy floor would leave every LLM worker permanently untouched.
MANAGED_UPGRADE_LLM_V2_MIN_VERSION="1.0.13"
LEGACY_MIGRATION_VERSION="1.0.161"
LEGACY_MIGRATION_IMAGE_ID="sha256:57ae4ab96b1d941f787e3a63a6d6adbf6d8ca08cc829621ee4406b5b77b0e607"
LEGACY_MIGRATION_REPO_DIGEST="sha256:1575fd19b412a6ebdb6899aa295705e77cb51dd489949199fd8d72d16b74ef1f"
MANAGED_UPGRADE_CHECKER_ID=""
declare -A MANAGED_UPGRADE_TERMINAL_REQUESTS=()

log() { echo "[$(date '+%Y-%m-%d %H:%M:%S')] $*"; }

# Take the lifetime singleton guard before installer checks or Docker work.
# The PID files are ownership records, not the lock primitive.
worker_update_checker_require_primitives || exit 1
if ! worker_update_checker_guard_try_acquire; then
  EXISTING_CHECKER_PID="$(cat "$PID_FILE" 2>/dev/null || true)"
  if worker_update_checker_pid_matches "$EXISTING_CHECKER_PID"; then
    log "Another update checker is already running (pid $EXISTING_CHECKER_PID). Exiting."
  else
    log "Update-checker lifecycle ownership is busy. Exiting."
  fi
  exit 0
fi

WAIT_PID=""
ACTIVE_DOCKER_PID=""

cleanup() {
  local recorded_pid

  trap - EXIT SIGINT SIGTERM
  if [[ "$WAIT_PID" =~ ^[0-9]+$ ]]; then
    kill "$WAIT_PID" 2>/dev/null || true
    wait "$WAIT_PID" 2>/dev/null || true
    WAIT_PID=""
  fi
  if declare -F managed_upgrade_cancel_all_requests >/dev/null 2>&1; then
    managed_upgrade_cancel_all_requests updater-stopping || true
  fi
  if [[ "$ACTIVE_DOCKER_PID" =~ ^[0-9]+$ ]] && kill -0 "$ACTIVE_DOCKER_PID" 2>/dev/null; then
    # A pull is non-destructive and may be holding Docker's image-store lock.
    # Let that exact child finish, but stop advertising the updater so workers
    # cannot begin a new drain while this checker is exiting.
    wait "$ACTIVE_DOCKER_PID" 2>/dev/null || true
    ACTIVE_DOCKER_PID=""
  fi
  recorded_pid="$(cat "$LOCK_FILE" 2>/dev/null || true)"
  if [ "$recorded_pid" = "$$" ]; then
    rm -f "$LOCK_FILE" 2>/dev/null || true
  fi
  recorded_pid="$(cat "$PID_FILE" 2>/dev/null || true)"
  if [ "$recorded_pid" = "$$" ]; then
    rm -f "$PID_FILE" 2>/dev/null || true
  fi
  if declare -F managed_upgrade_cancel_all_requests >/dev/null 2>&1; then
    managed_upgrade_cancel_all_requests updater-stopping || true
  fi
  worker_update_checker_guard_release
  log "Exiting update checker"
}
trap cleanup EXIT
trap 'exit 0' SIGINT SIGTERM

# ------------------------------------------------------------------------------
# Check for installer updates (unless --skip-update-check is passed)
# ------------------------------------------------------------------------------
SKIP_UPDATE_CHECK=false
for arg in "$@"; do
  if [ "$arg" = "--skip-update-check" ]; then
    SKIP_UPDATE_CHECK=true
    break
  fi
done

if [ "$SKIP_UPDATE_CHECK" = false ]; then
  if [ -f "$SCRIPT_DIR/check-installer-update.sh" ]; then
    set +e
    bash "$SCRIPT_DIR/check-installer-update.sh"
    UPDATE_EXIT_CODE=$?
    set -e
    if [ $UPDATE_EXIT_CODE -eq 2 ]; then
      exit 0
    fi
    if [ $UPDATE_EXIT_CODE -ne 0 ]; then
      echo "[WARN] Installer update check failed (exit $UPDATE_EXIT_CODE). Continuing with current version."
    fi
  fi
fi

wait_seconds() {
  local seconds="$1"
  sleep "$seconds" &
  WAIT_PID=$!
  wait "$WAIT_PID"
  WAIT_PID=""
}

worker_state_fingerprint() {
  local container_id state
  local -a container_ids=()

  mapfile -t container_ids < <(worker_compose ps --all -q "${WORKER_SERVICES[@]}" 2>/dev/null | sort || true)
  if [ "${#container_ids[@]}" -eq 0 ]; then
    printf 'workers|missing\n'
    return 0
  fi
  for container_id in "${container_ids[@]}"; do
    # StartedAt changes persistently after an operator-initiated restart, while
    # RestartCount does not and the transient stopped state can fall between
    # polling intervals.
    state="$(docker inspect -f '{{.Id}}|{{.RestartCount}}|{{.State.Status}}|{{.State.StartedAt}}' "$container_id" 2>/dev/null || true)"
    printf '%s\n' "${state:-$container_id|unavailable}"
  done
}

wait_for_update_trigger() {
  local baseline current elapsed=0 wait_for

  if [ "$INTERVAL" -eq 0 ]; then
    return 1
  fi

  baseline="$(worker_state_fingerprint)"
  log "Watching worker lifecycle and managed-upgrade requests"
  while [ "$elapsed" -lt "$INTERVAL" ]; do
    wait_for="$EVENT_POLL_INTERVAL"
    if [ $((elapsed + wait_for)) -gt "$INTERVAL" ]; then
      wait_for=$((INTERVAL - elapsed))
    fi
    wait_seconds "$wait_for"
    managed_upgrade_publish_all_hosts || true
    if managed_upgrade_any_request; then
      log "Managed upgrade request received; checking the requested image immediately"
      return 0
    fi
    elapsed=$((elapsed + wait_for))
    current="$(worker_state_fingerprint)"
    if [ "$current" != "$baseline" ]; then
      log "Worker container lifecycle changed; checking for updates immediately"
      return 0
    fi
  done

  return 1
}

# ------------------------------------------------------------------------------
# Compose project and preconditions
# ------------------------------------------------------------------------------
if ! worker_compose_init ""; then
  log "No worker Compose file found. Exiting."
  exit 1
fi

if [ -n "${SOGNI_WORKER_COMPOSE_FILE:-}" ]; then
  if ! sogni_worker_reconcile_compose_image "$SOGNI_WORKER_COMPOSE_FILE"; then
    log "Automatic Comfy worker image selection failed. Existing worker containers were left unchanged."
    exit 1
  fi
else
  log "COMPOSE_FILE manages a custom/multi-file configuration; automatic Comfy worker image selection was skipped."
fi

if ! worker_compose config >/dev/null 2>&1; then
  log "docker compose config failed for $SOGNI_WORKER_COMPOSE_DISPLAY. Exiting."
  exit 1
fi
mapfile -t WORKER_SERVICES < <(worker_compose_services)
if [ "${#WORKER_SERVICES[@]}" -eq 0 ]; then
  log "No worker services found in $SOGNI_WORKER_COMPOSE_DISPLAY. Exiting."
  exit 1
fi
for service in "${WORKER_SERVICES[@]}"; do
  if ! [[ "$service" =~ ^[0-9A-Za-z._-]{1,128}$ ]]; then
    log "Compose service name is not safe for managed lifecycle control. Exiting."
    exit 1
  fi
done
log "Managing Compose project: $SOGNI_WORKER_COMPOSE_DISPLAY"

if ! [[ "$INTERVAL" =~ ^[0-9]+$ ]]; then
  log "INTERVAL must be a non-negative integer. Exiting."
  exit 1
fi
if ! [[ "$EVENT_POLL_INTERVAL" =~ ^[1-9][0-9]*$ ]]; then
  log "EVENT_POLL_INTERVAL must be a positive integer. Exiting."
  exit 1
fi

# Publish ownership only after initialization succeeds. The launcher treats
# these records as the readiness handshake and verifies the guard FD as well.
worker_update_checker_atomic_write_pid "$LOCK_FILE" "$$"
worker_update_checker_atomic_write_pid "$PID_FILE" "$$"

managed_upgrade_now_ms() {
  printf '%s000\n' "$(date +%s)"
}

managed_upgrade_random_id() {
  od -An -N32 -tx1 /dev/urandom | tr -d ' \n'
}

managed_upgrade_container_for_service() {
  local service="$1"
  local container_id full_id compose_service
  local -a container_ids=()

  mapfile -t container_ids < <(worker_compose ps --status running -q "$service" 2>/dev/null || true)
  [ "${#container_ids[@]}" -eq 1 ] || return 1
  container_id="${container_ids[0]}"
  full_id="$(docker inspect -f '{{.Id}}' "$container_id" 2>/dev/null || true)"
  compose_service="$(docker inspect -f '{{index .Config.Labels "com.docker.compose.service"}}' "$container_id" 2>/dev/null || true)"
  [[ "$full_id" =~ ^[a-f0-9]{64}$ ]] || return 1
  [ "$compose_service" = "$service" ] || return 1
  printf '%s\n' "$full_id"
}

# All host-to-container control writes are atomic, mode 0600, and live in the
# container's ephemeral /run filesystem. This deliberately does not inspect or
# assume anything about /data bind mounts.
managed_upgrade_atomic_write() {
  local container_id="$1"
  local destination="$2"
  local payload="$3"

  printf '%s' "$payload" | docker exec -i "$container_id" node -e '
const fs = require("fs");
const path = require("path");
const operation = process.argv[1];
const destination = process.argv[2];
if (operation !== "managed-write" || !destination.startsWith("/run/sogni-managed-upgrade/")) process.exit(64);
const directory = path.dirname(destination);
fs.mkdirSync(directory, {recursive: true, mode: 0o700});
const directoryStat = fs.lstatSync(directory);
if (!directoryStat.isDirectory() || directoryStat.isSymbolicLink()) process.exit(65);
fs.chmodSync(directory, 0o700);
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", chunk => { input += chunk; if (input.length > 8192) process.exit(66); });
process.stdin.on("end", () => {
  JSON.parse(input);
  const temporary = `${destination}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(temporary, input, {encoding: "utf8", mode: 0o600, flag: "wx"});
  try { fs.renameSync(temporary, destination); fs.chmodSync(destination, 0o600); }
  finally { try { fs.unlinkSync(temporary); } catch {} }
});
' managed-write "$destination" >/dev/null
}

managed_upgrade_publish_host() {
  local service="$1"
  local container_id="$2"
  local now_ms expires_ms payload

  now_ms="$(managed_upgrade_now_ms)"
  expires_ms=$((now_ms + MANAGED_UPGRADE_HOST_TTL * 1000))
  printf -v payload '{"protocol":%d,"containerId":"%s","service":"%s","checkerId":"%s","publishedAt":%d,"expiresAt":%d}\n' \
    "$MANAGED_UPGRADE_PROTOCOL" "$container_id" "$service" "$MANAGED_UPGRADE_CHECKER_ID" "$now_ms" "$expires_ms"
  managed_upgrade_atomic_write "$container_id" "$MANAGED_UPGRADE_HOST_FILE" "$payload"
}

managed_upgrade_publish_all_hosts() {
  local service container_id result=0

  for service in "${WORKER_SERVICES[@]}"; do
    container_id="$(managed_upgrade_container_for_service "$service" 2>/dev/null || true)"
    [ -n "$container_id" ] || continue
    if ! managed_upgrade_publish_host "$service" "$container_id"; then
      log "Could not publish managed-upgrade liveness to $service"
      result=1
    fi
  done
  return "$result"
}

# Validate request JSON inside the container, then validate every emitted field
# again in the host shell before it influences Docker. Output is tab-delimited:
# nonce, target version, target digest.
managed_upgrade_read_request() {
  local service="$1"
  local container_id="$2"
  local request nonce target_version target_digest

  request="$(docker exec "$container_id" node -e '
const fs = require("fs");
const operation = process.argv[1];
const file = process.argv[2];
const expectedContainer = process.argv[3];
const expectedService = process.argv[4];
const expectedChecker = process.argv[5];
if (operation !== "managed-read-request") process.exit(64);
let value;
try { value = JSON.parse(fs.readFileSync(file, "utf8")); } catch { process.exit(1); }
const now = Date.now();
if (value.protocol !== 2 || value.containerId !== expectedContainer || value.service !== expectedService || value.checkerId !== expectedChecker) process.exit(2);
if (!/^[a-f0-9]{64}$/.test(value.nonce) || !/^[0-9A-Za-z._+-]{1,64}$/.test(value.targetVersion) || !/^sha256:[a-f0-9]{64}$/.test(value.targetDigest)) process.exit(3);
if (!Number.isSafeInteger(value.requestedAt) || !Number.isSafeInteger(value.expiresAt) || value.requestedAt > now + 5000 || value.expiresAt < now || value.expiresAt - value.requestedAt > 3600000) process.exit(4);
process.stdout.write(`${value.nonce}\t${value.targetVersion}\t${value.targetDigest}`);
' managed-read-request "$MANAGED_UPGRADE_REQUEST_FILE" "$container_id" "$service" "$MANAGED_UPGRADE_CHECKER_ID" 2>/dev/null || true)"
  IFS=$'\t' read -r nonce target_version target_digest <<< "$request"
  [[ "$nonce" =~ ^[a-f0-9]{64}$ ]] || return 1
  [[ "$target_version" =~ ^[0-9A-Za-z._+-]{1,64}$ ]] || return 1
  [[ "$target_digest" =~ ^sha256:[a-f0-9]{64}$ ]] || return 1
  printf '%s\t%s\t%s\n' "$nonce" "$target_version" "$target_digest"
}

managed_upgrade_any_request() {
  local service container_id

  for service in "${WORKER_SERVICES[@]}"; do
    container_id="$(managed_upgrade_container_for_service "$service" 2>/dev/null || true)"
    [ -n "$container_id" ] || continue
    if managed_upgrade_read_request "$service" "$container_id" >/dev/null; then
      return 0
    fi
  done
  return 1
}

managed_upgrade_write_command() {
  local service="$1" container_id="$2" nonce="$3" target_version="$4" target_digest="$5"
  local action="$6" reason="$7" desired_image_id="${8:-}"
  local now_ms expires_ms payload desired_field=""

  [[ "$action" =~ ^(drain|cancel)$ ]] || return 1
  case "$action:$reason" in
    drain:image-changed | \
    cancel:updater-stopping | \
    cancel:pull-failed | \
    cancel:target-unavailable | \
    cancel:digest-mismatch | \
    cancel:no-change | \
    cancel:container-changed | \
    cancel:drain-timeout | \
    cancel:recreate-failed) ;;
    *) return 1 ;;
  esac
  if [ -n "$desired_image_id" ]; then
    [[ "$desired_image_id" =~ ^sha256:[a-f0-9]{64}$ ]] || return 1
    desired_field=",\"desiredImageId\":\"$desired_image_id\""
  fi
  now_ms="$(managed_upgrade_now_ms)"
  expires_ms=$((now_ms + MANAGED_UPGRADE_MESSAGE_TTL * 1000))
  printf -v payload '{"protocol":%d,"containerId":"%s","service":"%s","checkerId":"%s","nonce":"%s","targetVersion":"%s","targetDigest":"%s","action":"%s","reason":"%s","issuedAt":%d,"expiresAt":%d%s}\n' \
    "$MANAGED_UPGRADE_PROTOCOL" "$container_id" "$service" "$MANAGED_UPGRADE_CHECKER_ID" "$nonce" "$target_version" "$target_digest" "$action" "$reason" "$now_ms" "$expires_ms" "$desired_field"
  if managed_upgrade_atomic_write "$container_id" "$MANAGED_UPGRADE_COMMAND_FILE" "$payload"; then
    if [ "$action" = "cancel" ]; then
      MANAGED_UPGRADE_TERMINAL_REQUESTS["$container_id:$nonce"]=1
    fi
    return 0
  fi
  return 1
}

managed_upgrade_read_ack() {
  local service="$1" container_id="$2" nonce="$3" target_version="$4" target_digest="$5"
  local state

  state="$(docker exec "$container_id" node -e '
const fs = require("fs");
const [operation, file, expectedContainer, expectedService, expectedChecker, expectedNonce, expectedVersion, expectedDigest] = process.argv.slice(1);
if (operation !== "managed-read-ack") process.exit(64);
let value;
try { value = JSON.parse(fs.readFileSync(file, "utf8")); } catch { process.exit(1); }
const now = Date.now();
if (value.protocol !== 2 || value.containerId !== expectedContainer || value.service !== expectedService || value.checkerId !== expectedChecker || value.nonce !== expectedNonce || value.targetVersion !== expectedVersion || value.targetDigest !== expectedDigest) process.exit(2);
if (!new Set(["drained", "cancelled"]).has(value.state)) process.exit(3);
if (!Number.isSafeInteger(value.acknowledgedAt) || !Number.isSafeInteger(value.expiresAt) || value.acknowledgedAt > now + 5000 || value.expiresAt < now || value.expiresAt - value.acknowledgedAt > 3600000) process.exit(4);
process.stdout.write(value.state);
' managed-read-ack "$MANAGED_UPGRADE_ACK_FILE" "$container_id" "$service" "$MANAGED_UPGRADE_CHECKER_ID" "$nonce" "$target_version" "$target_digest" 2>/dev/null || true)"
  [[ "$state" =~ ^(drained|cancelled)$ ]] || return 1
  printf '%s\n' "$state"
}

managed_upgrade_cancel_request() {
  local service="$1" container_id="$2" reason="$3"
  local request nonce target_version target_digest

  request="$(managed_upgrade_read_request "$service" "$container_id" 2>/dev/null || true)"
  [ -n "$request" ] || return 0
  IFS=$'\t' read -r nonce target_version target_digest <<< "$request"
  [ "${MANAGED_UPGRADE_TERMINAL_REQUESTS["$container_id:$nonce"]:-0}" = "1" ] && return 0
  managed_upgrade_write_command "$service" "$container_id" "$nonce" "$target_version" "$target_digest" cancel "$reason"
}

managed_upgrade_cancel_all_requests() {
  local reason="$1" service container_id

  [ -n "${MANAGED_UPGRADE_CHECKER_ID:-}" ] || return 0
  declare -p WORKER_SERVICES >/dev/null 2>&1 || return 0
  [ "${#WORKER_SERVICES[@]}" -gt 0 ] || return 0
  for service in "${WORKER_SERVICES[@]}"; do
    container_id="$(managed_upgrade_container_for_service "$service" 2>/dev/null || true)"
    [ -n "$container_id" ] || continue
    managed_upgrade_cancel_request "$service" "$container_id" "$reason" || true
  done
}

managed_upgrade_repo_digest() {
  local image_ref="$1"
  local digests unique

  digests="$(docker image inspect "$image_ref" -f '{{range .RepoDigests}}{{println .}}{{end}}' 2>/dev/null \
    | sed -nE 's/^.*@(sha256:[a-f0-9]{64})$/\1/p' | sort -u)"
  [ "$(printf '%s\n' "$digests" | sed '/^$/d' | wc -l | tr -d ' ')" -eq 1 ] || return 1
  unique="$(printf '%s\n' "$digests" | sed '/^$/d')"
  [[ "$unique" =~ ^sha256:[a-f0-9]{64}$ ]] || return 1
  printf '%s\n' "$unique"
}

# Worker images install to different roots -- the Comfy worker to /opt/comfy and
# the LLM worker to /opt/llm -- so the manifest is resolved by probing both
# rather than by assuming one. The package name comes back with the version
# because the two products version independently and cannot share a floor.
managed_upgrade_worker_identity() {
  local container_id="$1"
  local identity

  identity="$(docker exec "$container_id" node -e '
const operation = process.argv[1];
if (operation !== "managed-worker-version") process.exit(64);
const manifests = ["/opt/comfy/worker/package.json", "/opt/llm/worker/package.json"];
for (const manifest of manifests) {
  let loaded;
  try { loaded = require(manifest); } catch (error) { continue; }
  if (typeof loaded.version !== "string") continue;
  process.stdout.write((typeof loaded.name === "string" ? loaded.name : "") + "\t" + loaded.version);
  process.exit(0);
}
process.exit(1);
' managed-worker-version 2>/dev/null || true)"
  managed_upgrade_parse_identity "$identity"
}

# The package name is reported separately from the version, and a manifest that
# omits it still yields a usable version. Tying the two together would make the
# 1.0.161 legacy allowlist -- which matches on version, image id and digest --
# depend on a field that image was never verified to carry.
managed_upgrade_parse_identity() {
  local identity="$1" product version

  product="${identity%%$'\t'*}"
  version="${identity#*$'\t'}"
  [ "$product" != "$identity" ] || return 1
  [[ "$product" =~ ^[A-Za-z0-9._-]{0,64}$ ]] || return 1
  [[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || return 1
  printf '%s\t%s\n' "$product" "$version"
}

managed_upgrade_identity_product() {
  local identity="$1"
  [ -n "$identity" ] || return 1
  printf '%s\n' "${identity%%$'\t'*}"
}

managed_upgrade_identity_version() {
  local identity="$1"
  [ -n "$identity" ] || return 1
  printf '%s\n' "${identity#*$'\t'}"
}

# An unknown package name has no known drain floor, so it is refused rather than
# guessed at: recreating a worker that cannot drain aborts its in-flight jobs.
managed_upgrade_min_version_for_product() {
  case "$1" in
    comfy-worker) printf '%s\n' "$MANAGED_UPGRADE_V2_MIN_VERSION" ;;
    sogni-llm-worker) printf '%s\n' "$MANAGED_UPGRADE_LLM_V2_MIN_VERSION" ;;
    *) return 1 ;;
  esac
}

managed_upgrade_worker_version() {
  local identity
  identity="$(managed_upgrade_worker_identity "$1")" || return 1
  managed_upgrade_identity_version "$identity"
}

managed_upgrade_image_worker_identity() {
  local image_id="$1"
  local identity

  [[ "$image_id" =~ ^sha256:[a-f0-9]{64}$ ]] || return 1
  identity="$(docker run --rm --entrypoint node "$image_id" -e '
const operation = process.argv[1];
if (operation !== "managed-target-version") process.exit(64);
const manifests = ["/opt/comfy/worker/package.json", "/opt/llm/worker/package.json"];
for (const manifest of manifests) {
  let loaded;
  try { loaded = require(manifest); } catch (error) { continue; }
  if (typeof loaded.version !== "string") continue;
  process.stdout.write((typeof loaded.name === "string" ? loaded.name : "") + "\t" + loaded.version);
  process.exit(0);
}
process.exit(1);
' managed-target-version 2>/dev/null || true)"
  managed_upgrade_parse_identity "$identity"
}

managed_upgrade_version_at_least() {
  local actual="$1" minimum="$2"

  [ "$(printf '%s\n%s\n' "$minimum" "$actual" | sort -V | head -n 1)" = "$minimum" ]
}

# Version 1.0.161 predates the v2 drain protocol. It is the only published
# image allowed to cross that boundary without an acknowledgement, and only
# when both its embedded package version and immutable registry digest match.
# This intentionally aborts any legacy in-flight job; the operator explicitly
# authorized that one-time migration. Unknown legacy images remain untouched.
managed_upgrade_recreate_allowlisted_legacy() {
  local service="$1" container_id="$2" desired_image_id="$3" target_digest="$4"
  local image_ref live_version live_image_id live_digest target_identity target_version target_min
  local current_id current_image_id current_digest

  image_ref="$(worker_compose_service_image "$service" 2>/dev/null || true)"
  live_version="$(managed_upgrade_worker_version "$container_id" 2>/dev/null || true)"
  live_image_id="$(docker inspect -f '{{.Image}}' "$container_id" 2>/dev/null || true)"
  live_digest="$(managed_upgrade_repo_digest "$live_image_id" 2>/dev/null || true)"
  target_identity="$(managed_upgrade_image_worker_identity "$desired_image_id" 2>/dev/null || true)"
  target_version="$(managed_upgrade_identity_version "$target_identity" 2>/dev/null || true)"
  target_min="$(managed_upgrade_min_version_for_product "$(managed_upgrade_identity_product "$target_identity" 2>/dev/null || true)" 2>/dev/null || true)"
  current_id="$(managed_upgrade_container_for_service "$service" 2>/dev/null || true)"
  current_image_id="$(docker image inspect "$image_ref" -f '{{.Id}}' 2>/dev/null || true)"
  current_digest="$(managed_upgrade_repo_digest "$image_ref" 2>/dev/null || true)"
  if [ "$current_id" != "$container_id" ] || [ "$live_version" != "$LEGACY_MIGRATION_VERSION" ] || \
     [ "$live_image_id" != "$LEGACY_MIGRATION_IMAGE_ID" ] || \
     [ "$live_digest" != "$LEGACY_MIGRATION_REPO_DIGEST" ] || [ "$current_image_id" != "$desired_image_id" ] || \
     [ "$current_digest" != "$target_digest" ] || [ -z "$target_version" ] || [ -z "$target_min" ] || \
     ! managed_upgrade_version_at_least "$target_version" "$target_min"; then
    log "Legacy migration identity changed for $service; leaving it untouched"
    return 1
  fi

  log "Worker service $service is verified published $LEGACY_MIGRATION_VERSION; performing its one-time migration to the v2 upgrade protocol"
  if ! worker_compose up -d --pull never --force-recreate --no-deps "$service"; then
    log "Failed to migrate legacy worker service $service"
    return 1
  fi
  current_id="$(managed_upgrade_container_for_service "$service" 2>/dev/null || true)"
  current_image_id="$(docker inspect -f '{{.Image}}' "$current_id" 2>/dev/null || true)"
  current_digest="$(managed_upgrade_repo_digest "$image_ref" 2>/dev/null || true)"
  if [ -n "$current_id" ] && [ "$current_id" != "$container_id" ] && \
     [ "$current_image_id" = "$desired_image_id" ] && [ "$current_digest" = "$target_digest" ]; then
    log "Worker service $service migrated from $LEGACY_MIGRATION_VERSION to the verified target image"
    return 0
  fi
  log "Compose returned success for legacy service $service, but the recreated container could not be verified"
  return 1
}

managed_upgrade_wait_for_drain() {
  local service="$1" container_id="$2" nonce="$3" target_version="$4" target_digest="$5"
  local elapsed=0 current_id state

  while [ "$elapsed" -le "$MANAGED_UPGRADE_DRAIN_TIMEOUT" ]; do
    current_id="$(managed_upgrade_container_for_service "$service" 2>/dev/null || true)"
    if [ "$current_id" != "$container_id" ]; then
      managed_upgrade_write_command "$service" "$container_id" "$nonce" "$target_version" "$target_digest" cancel container-changed 2>/dev/null || true
      return 1
    fi
    if ! managed_upgrade_publish_all_hosts; then
      managed_upgrade_write_command "$service" "$container_id" "$nonce" "$target_version" "$target_digest" cancel updater-stopping 2>/dev/null || true
      return 1
    fi
    state="$(managed_upgrade_read_ack "$service" "$container_id" "$nonce" "$target_version" "$target_digest" 2>/dev/null || true)"
    [ "$state" = "drained" ] && return 0
    [ "$state" = "cancelled" ] && return 1
    [ "$elapsed" -ge "$MANAGED_UPGRADE_DRAIN_TIMEOUT" ] && break
    wait_seconds "$MANAGED_UPGRADE_POLL_INTERVAL"
    elapsed=$((elapsed + MANAGED_UPGRADE_POLL_INTERVAL))
  done

  managed_upgrade_write_command "$service" "$container_id" "$nonce" "$target_version" "$target_digest" cancel drain-timeout || true
  return 1
}

managed_upgrade_recreate_service() {
  local service="$1" container_id="$2" desired_image_id="$3" target_version="$4" target_digest="$5" nonce="$6"
  local current_id recreated_image_id image_ref current_desired_id current_desired_digest

  current_id="$(managed_upgrade_container_for_service "$service" 2>/dev/null || true)"
  if [ "$current_id" != "$container_id" ]; then
    managed_upgrade_write_command "$service" "$container_id" "$nonce" "$target_version" "$target_digest" cancel container-changed 2>/dev/null || true
    return 1
  fi
  image_ref="$(worker_compose_service_image "$service" 2>/dev/null || true)"
  current_desired_id="$(docker image inspect "$image_ref" -f '{{.Id}}' 2>/dev/null || true)"
  current_desired_digest="$(managed_upgrade_repo_digest "$image_ref" 2>/dev/null || true)"
  if [ "$current_desired_id" != "$desired_image_id" ] || [ "$current_desired_digest" != "$target_digest" ]; then
    managed_upgrade_write_command "$service" "$container_id" "$nonce" "$target_version" "$target_digest" cancel digest-mismatch "$desired_image_id" 2>/dev/null || true
    log "Verified target image changed while $service was draining; leaving it unchanged"
    return 1
  fi

  if worker_compose up -d --pull never --force-recreate --no-deps "$service"; then
    current_id="$(managed_upgrade_container_for_service "$service" 2>/dev/null || true)"
    recreated_image_id="$(docker inspect -f '{{.Image}}' "$current_id" 2>/dev/null || true)"
    current_desired_digest="$(managed_upgrade_repo_digest "$image_ref" 2>/dev/null || true)"
    if [ -n "$current_id" ] && [ "$current_id" != "$container_id" ] && [ "$recreated_image_id" = "$desired_image_id" ] && [ "$current_desired_digest" = "$target_digest" ]; then
      log "Worker service $service recreated with the verified target image"
      return 0
    fi
    log "Compose returned success for $service, but the recreated container could not be verified"
  else
    log "Failed to recreate worker service $service"
  fi

  current_id="$(managed_upgrade_container_for_service "$service" 2>/dev/null || true)"
  if [ "$current_id" = "$container_id" ]; then
    managed_upgrade_write_command "$service" "$container_id" "$nonce" "$target_version" "$target_digest" cancel recreate-failed "$desired_image_id" || true
  fi
  return 1
}

managed_upgrade_process_service() {
  local service="$1"
  local container_id image_ref container_image_id desired_image_id desired_digest request
  local nonce target_version target_digest worker_identity worker_version worker_min live_digest
  local -a all_ids=()

  mapfile -t all_ids < <(worker_compose ps --all -q "$service" 2>/dev/null || true)
  container_id="$(managed_upgrade_container_for_service "$service" 2>/dev/null || true)"
  if [ -z "$container_id" ]; then
    if [ "${#all_ids[@]}" -gt 1 ]; then
      log "Worker service $service does not resolve to exactly one container; refusing automatic mutation"
      return 1
    fi
    log "Worker service $service is missing or stopped; starting only that service"
    worker_compose up -d --pull never --force-recreate --no-deps "$service"
    return
  fi

  managed_upgrade_publish_host "$service" "$container_id" || {
    log "Managed upgrade is unavailable for $service because liveness publication failed"
    return 1
  }
  request="$(managed_upgrade_read_request "$service" "$container_id" 2>/dev/null || true)"
  image_ref="$(worker_compose_service_image "$service" 2>/dev/null || true)"
  container_image_id="$(docker inspect -f '{{.Image}}' "$container_id" 2>/dev/null || true)"
  desired_image_id="$(docker image inspect "$image_ref" -f '{{.Id}}' 2>/dev/null || true)"
  desired_digest="$(managed_upgrade_repo_digest "$image_ref" 2>/dev/null || true)"

  if [ -z "$image_ref" ] || ! [[ "$container_image_id" =~ ^sha256:[a-f0-9]{64}$ ]] || ! [[ "$desired_image_id" =~ ^sha256:[a-f0-9]{64}$ ]] || ! [[ "$desired_digest" =~ ^sha256:[a-f0-9]{64}$ ]]; then
    log "Could not resolve a unique trusted target image for $service; leaving it unchanged"
    [ -z "$request" ] || managed_upgrade_cancel_request "$service" "$container_id" target-unavailable || true
    return 1
  fi

  if [ -n "$request" ]; then
    IFS=$'\t' read -r nonce target_version target_digest <<< "$request"
    if [ "$target_digest" != "$desired_digest" ]; then
      log "Requested digest for $service is not the digest pulled for its Compose image"
      managed_upgrade_write_command "$service" "$container_id" "$nonce" "$target_version" "$target_digest" cancel digest-mismatch "$desired_image_id" || true
      return 1
    fi
  else
    nonce="$(managed_upgrade_random_id)"
    target_version="managed"
    target_digest="$desired_digest"
  fi

  if [ "$container_image_id" = "$desired_image_id" ]; then
    [ -z "$request" ] || managed_upgrade_write_command "$service" "$container_id" "$nonce" "$target_version" "$target_digest" cancel no-change "$desired_image_id" || true
    log "Worker service $service already uses the desired image"
    return 0
  fi

  worker_identity="$(managed_upgrade_worker_identity "$container_id" 2>/dev/null || true)"
  worker_version="$(managed_upgrade_identity_version "$worker_identity" 2>/dev/null || true)"
  worker_min="$(managed_upgrade_min_version_for_product "$(managed_upgrade_identity_product "$worker_identity" 2>/dev/null || true)" 2>/dev/null || true)"
  live_digest="$(managed_upgrade_repo_digest "$container_image_id" 2>/dev/null || true)"
  if [ "$worker_version" = "$LEGACY_MIGRATION_VERSION" ] && [ "$container_image_id" = "$LEGACY_MIGRATION_IMAGE_ID" ] && \
     [ "$live_digest" = "$LEGACY_MIGRATION_REPO_DIGEST" ]; then
    managed_upgrade_recreate_allowlisted_legacy "$service" "$container_id" "$desired_image_id" "$desired_digest"
    return
  fi
  if [ -z "$worker_version" ] || [ -z "$worker_min" ] || ! managed_upgrade_version_at_least "$worker_version" "$worker_min"; then
    log "Worker service $service does not have the v2 drain protocol and is not the exact allowlisted $LEGACY_MIGRATION_VERSION image; leaving it untouched"
    return 1
  fi

  log "Worker service $service has a verified image update; requesting a safe drain"
  if ! managed_upgrade_write_command "$service" "$container_id" "$nonce" "$target_version" "$target_digest" drain image-changed "$desired_image_id"; then
    log "Could not request a safe drain from $service; leaving it unchanged"
    return 1
  fi
  if ! managed_upgrade_wait_for_drain "$service" "$container_id" "$nonce" "$target_version" "$target_digest"; then
    log "Worker service $service did not acknowledge a safe drain; leaving it unchanged"
    return 1
  fi
  managed_upgrade_recreate_service "$service" "$container_id" "$desired_image_id" "$target_version" "$target_digest" "$nonce"
}

pull_with_retries() {
  local i=0 heartbeat_ticks
  while true; do
    worker_compose pull "${WORKER_SERVICES[@]}" &
    ACTIVE_DOCKER_PID=$!
    heartbeat_ticks=0
    while kill -0 "$ACTIVE_DOCKER_PID" 2>/dev/null; do
      sleep 0.1
      heartbeat_ticks=$((heartbeat_ticks + 1))
      if [ "$heartbeat_ticks" -ge $((MANAGED_UPGRADE_POLL_INTERVAL * 10)) ]; then
        managed_upgrade_publish_all_hosts || true
        heartbeat_ticks=0
      fi
    done
    if wait "$ACTIVE_DOCKER_PID"; then
      ACTIVE_DOCKER_PID=""
      return 0
    fi
    ACTIVE_DOCKER_PID=""
    i=$((i+1))
    if [ "$i" -gt "$PULL_RETRIES" ]; then
      return 1
    fi
    log "⚠️ Pull failed (attempt $i/$PULL_RETRIES). Retrying in ${PULL_RETRY_SLEEP}s..."
    managed_upgrade_wait_with_liveness "$PULL_RETRY_SLEEP"
  done
}

managed_upgrade_wait_with_liveness() {
  local remaining="$1" wait_for

  while [ "$remaining" -gt 0 ]; do
    wait_for="$MANAGED_UPGRADE_POLL_INTERVAL"
    [ "$wait_for" -le "$remaining" ] || wait_for="$remaining"
    wait_seconds "$wait_for"
    managed_upgrade_publish_all_hosts || true
    remaining=$((remaining - wait_for))
  done
}

log "=== Sogni Worker Update Checker started (interval: ${INTERVAL}s; lifecycle poll: ${EVENT_POLL_INTERVAL}s) ==="

for numeric_setting in MANAGED_UPGRADE_HOST_TTL MANAGED_UPGRADE_MESSAGE_TTL MANAGED_UPGRADE_DRAIN_TIMEOUT MANAGED_UPGRADE_POLL_INTERVAL; do
  numeric_value="${!numeric_setting}"
  if ! [[ "$numeric_value" =~ ^[1-9][0-9]*$ ]]; then
    log "$numeric_setting must be a positive integer. Exiting."
    exit 1
  fi
done
if [ "$MANAGED_UPGRADE_HOST_TTL" -gt 60 ] || [ "$MANAGED_UPGRADE_MESSAGE_TTL" -gt 3600 ] || [ "$MANAGED_UPGRADE_DRAIN_TIMEOUT" -gt 3600 ] || [ "$MANAGED_UPGRADE_POLL_INTERVAL" -gt 60 ]; then
  log "Managed-upgrade timing configuration exceeds its safety bounds. Exiting."
  exit 1
fi
if [ "$EVENT_POLL_INTERVAL" -ge "$MANAGED_UPGRADE_HOST_TTL" ] || [ "$MANAGED_UPGRADE_POLL_INTERVAL" -ge "$MANAGED_UPGRADE_HOST_TTL" ]; then
  log "Every managed-upgrade poll cadence must be strictly below MANAGED_UPGRADE_HOST_TTL. Exiting."
  exit 1
fi
if [ $((MANAGED_UPGRADE_DRAIN_TIMEOUT + MANAGED_UPGRADE_POLL_INTERVAL + MANAGED_UPGRADE_CLOCK_SKEW_MARGIN)) -ge "$MANAGED_UPGRADE_MESSAGE_TTL" ]; then
  log "MANAGED_UPGRADE_DRAIN_TIMEOUT must leave poll and clock-skew margin below MANAGED_UPGRADE_MESSAGE_TTL. Exiting."
  exit 1
fi
MANAGED_UPGRADE_CHECKER_ID="$(managed_upgrade_random_id)"
[[ "$MANAGED_UPGRADE_CHECKER_ID" =~ ^[a-f0-9]{64}$ ]] || {
  log "Could not create a managed-upgrade checker identity. Exiting."
  exit 1
}
managed_upgrade_publish_all_hosts || true

CHECK_COUNT=0
while true; do
  log "Checking for image updates..."
  if ! pull_with_retries; then
    log "⚠️ Pull failed after retries. Will try again next interval."
    managed_upgrade_cancel_all_requests pull-failed || true
  else
    for service in "${WORKER_SERVICES[@]}"; do
      managed_upgrade_publish_all_hosts || true
      managed_upgrade_process_service "$service" || true
    done
  fi

  CHECK_COUNT=$((CHECK_COUNT + 1))
  if [ "$MAX_CHECKS" -gt 0 ] && [ "$CHECK_COUNT" -ge "$MAX_CHECKS" ]; then
    log "Completed $CHECK_COUNT configured update check(s). Exiting."
    exit 0
  fi
  wait_for_update_trigger || true
done
