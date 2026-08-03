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

cleanup() {
  local recorded_pid

  trap - EXIT SIGINT SIGTERM
  if [[ "$WAIT_PID" =~ ^[0-9]+$ ]]; then
    kill "$WAIT_PID" 2>/dev/null || true
    wait "$WAIT_PID" 2>/dev/null || true
    WAIT_PID=""
  fi
  recorded_pid="$(cat "$LOCK_FILE" 2>/dev/null || true)"
  if [ "$recorded_pid" = "$$" ]; then
    rm -f "$LOCK_FILE" 2>/dev/null || true
  fi
  recorded_pid="$(cat "$PID_FILE" 2>/dev/null || true)"
  if [ "$recorded_pid" = "$$" ]; then
    rm -f "$PID_FILE" 2>/dev/null || true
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
  while [ "$elapsed" -lt "$INTERVAL" ]; do
    wait_for="$EVENT_POLL_INTERVAL"
    if [ $((elapsed + wait_for)) -gt "$INTERVAL" ]; then
      wait_for=$((INTERVAL - elapsed))
    fi
    wait_seconds "$wait_for"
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

if ! worker_compose config >/dev/null 2>&1; then
  log "docker compose config failed for $SOGNI_WORKER_COMPOSE_DISPLAY. Exiting."
  exit 1
fi
mapfile -t WORKER_SERVICES < <(worker_compose_services)
if [ "${#WORKER_SERVICES[@]}" -eq 0 ]; then
  log "No worker services found in $SOGNI_WORKER_COMPOSE_DISPLAY. Exiting."
  exit 1
fi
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

# Determine whether Compose must create, start, or recreate any worker. Compare
# each container's immutable image ID to the current local ID behind its image
# reference. This catches both a pull performed by this checker and an image
# that another process pre-pulled while the container remained on the old ID.
workers_need_recreate() {
  local service container_id image_ref container_image_id desired_image_id running_ids
  local -a container_ids=()

  for service in "${WORKER_SERVICES[@]}"; do
    mapfile -t container_ids < <(worker_compose ps --all -q "$service" 2>/dev/null || true)
    if [ "${#container_ids[@]}" -eq 0 ]; then
      log "Worker service $service has no container; Compose recreation is required"
      return 0
    fi

    running_ids="$(worker_compose ps --status running -q "$service" 2>/dev/null || true)"
    if [ -z "$running_ids" ]; then
      log "Worker service $service is not running; Compose recreation is required"
      return 0
    fi

    for container_id in "${container_ids[@]}"; do
      image_ref="$(docker inspect -f '{{.Config.Image}}' "$container_id" 2>/dev/null || true)"
      container_image_id="$(docker inspect -f '{{.Image}}' "$container_id" 2>/dev/null || true)"
      desired_image_id="$(docker image inspect "$image_ref" -f '{{.Id}}' 2>/dev/null || true)"

      if [ -z "$image_ref" ] || [ -z "$container_image_id" ] || [ -z "$desired_image_id" ]; then
        log "Could not resolve the desired image for $service; Compose recreation is required"
        return 0
      fi
      if [ "$container_image_id" != "$desired_image_id" ]; then
        log "Worker service $service is on $container_image_id; desired image is $desired_image_id"
        return 0
      fi
    done
  done

  return 1
}

pull_with_retries() {
  local i=0
  while true; do
    if worker_compose pull "${WORKER_SERVICES[@]}"; then
      return 0
    fi
    i=$((i+1))
    if [ "$i" -gt "$PULL_RETRIES" ]; then
      return 1
    fi
    log "⚠️ Pull failed (attempt $i/$PULL_RETRIES). Retrying in ${PULL_RETRY_SLEEP}s..."
    wait_seconds "$PULL_RETRY_SLEEP"
  done
}

log "=== Sogni Worker Update Checker started (interval: ${INTERVAL}s; lifecycle poll: ${EVENT_POLL_INTERVAL}s) ==="

CHECK_COUNT=0
while true; do
  log "Checking for image updates..."
  if ! pull_with_retries; then
    log "⚠️ Pull failed after retries. Will try again next interval."
  elif workers_need_recreate; then
    log "Worker containers do not match the desired images; recreating through Compose"
    if worker_compose_up true; then
      log "Worker containers recreated with latest images"
    else
      log "Failed to recreate worker containers"
    fi
  else
    log "Worker containers already use the desired images"
  fi

  CHECK_COUNT=$((CHECK_COUNT + 1))
  if [ "$MAX_CHECKS" -gt 0 ] && [ "$CHECK_COUNT" -ge "$MAX_CHECKS" ]; then
    log "Completed $CHECK_COUNT configured update check(s). Exiting."
    exit 0
  fi
  wait_for_update_trigger || true
done
