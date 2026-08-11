#!/bin/bash
# ==============================================================================
# Sogni Fast Worker - Start Script (Linux/macOS)
# ==============================================================================
set -Eeuo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

# shellcheck source=worker-compose.sh
source "$SCRIPT_DIR/worker-compose.sh"
# shellcheck source=worker-image-selector.sh
source "$SCRIPT_DIR/worker-image-selector.sh"

NO_UPDATE=false
FORCE_RECREATE=false
COMPOSE_OVERRIDE=""
SKIP_UPDATE_CHECK=false

while [ "$#" -gt 0 ]; do
  case "$1" in
    --no-update)
      NO_UPDATE=true
      ;;
    --force-recreate)
      FORCE_RECREATE=true
      ;;
    --skip-update-check)
      SKIP_UPDATE_CHECK=true
      ;;
    --compose-file)
      shift
      if [ "$#" -eq 0 ]; then
        echo "[ERROR] --compose-file requires a path" >&2
        exit 1
      fi
      COMPOSE_OVERRIDE="$1"
      ;;
    --compose-file=*)
      COMPOSE_OVERRIDE="${1#*=}"
      ;;
    *)
      echo "[ERROR] Unknown option: $1" >&2
      exit 1
      ;;
  esac
  shift
done

# ------------------------------------------------------------------------------
# Check for installer updates (unless --skip-update-check is passed)
# ------------------------------------------------------------------------------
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

# ANSI colors
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
BLUE='\033[0;34m'
NC='\033[0m'

log_info() { echo -e "${BLUE}[INFO]${NC} $*"; }
log_success() { echo -e "${GREEN}[SUCCESS]${NC} $*"; }
log_warn() { echo -e "${YELLOW}[WARN]${NC} $*"; }
log_error() { echo -e "${RED}[ERROR]${NC} $*" >&2; }

# ------------------------------------------------------------------------------
# Compose project and credential preconditions
# ------------------------------------------------------------------------------
worker_compose_init "$COMPOSE_OVERRIDE"

if [ "$NO_UPDATE" = false ]; then
  if [ -n "${SOGNI_WORKER_COMPOSE_FILE:-}" ]; then
    if ! sogni_worker_reconcile_compose_image "$SOGNI_WORKER_COMPOSE_FILE"; then
      log_error "Automatic Comfy worker image selection failed. The existing configuration was preserved."
      exit 1
    fi
  else
    log_warn "COMPOSE_FILE manages a custom/multi-file configuration; automatic Comfy worker image selection was skipped."
  fi
else
  log_warn "Skipping automatic Comfy worker image selection because --no-update was supplied."
fi

# Basic compose sanity check (catches missing compose file, YAML errors, etc.)
if ! worker_compose config >/dev/null 2>&1; then
  log_error "Worker Compose configuration is invalid. Fix it and try again."
  log_error "Tip: docker compose -f '$SOGNI_WORKER_COMPOSE_DISPLAY' config"
  exit 1
fi
COMPOSE_LAYOUT="$(worker_compose_layout)"
log_info "Using $COMPOSE_LAYOUT configuration: $SOGNI_WORKER_COMPOSE_DISPLAY"

env_value() {
  local env_file="$1"
  local key="$2"
  awk -v key="$key" 'index($0, key "=") == 1 { print substr($0, length(key) + 2); exit }' "$env_file"
}

credential_files() {
  local service
  local found_multi=false

  while IFS= read -r service; do
    if [[ "$service" =~ ^worker([0-9]+)$ ]]; then
      printf '%s/.env%s\n' "$SCRIPT_DIR" "${BASH_REMATCH[1]}"
      found_multi=true
    fi
  done < <(worker_compose_services)

  if [ "$found_multi" = false ]; then
    printf '%s/.env\n' "$SCRIPT_DIR"
  fi
}

# ------------------------------------------------------------------------------
# Credential validation (non-fatal network errors, fatal auth errors)
# ------------------------------------------------------------------------------
validate_credentials() {
  local env_file="$1"
  local api_key="$2"
  local nft_token_id="$3"
  local response curl_code http_code

  log_info "Validating credentials from $(basename "$env_file")..."
  set +e
  response=$(curl -sS -m 15 -w "%{http_code}" -X POST "https://api.sogni.ai/v1/account/api-key/token" \
    -H "Content-Type: application/json" \
    -d "{\"apiKey\":\"$api_key\",\"tokenId\":\"$nft_token_id\"}")
  curl_code=$?
  set -e

  if [ "$curl_code" -ne 0 ]; then
    log_warn "Credential validation request failed for $(basename "$env_file") (network/timeout). Continuing anyway."
    return 0
  fi

  http_code="${response: -3}"
  case "$http_code" in
    200)
      log_success "Credentials validated for $(basename "$env_file")"
      ;;
    000|429|5??)
      log_warn "Credential validation service unavailable (HTTP $http_code). Continuing anyway."
      ;;
    *)
      log_error "Invalid credentials in $(basename "$env_file") (HTTP $http_code)."
      exit 1
      ;;
  esac
}

declare -A SEEN_NFT_TOKEN_IDS=()
while IFS= read -r env_file; do
  if [ ! -f "$env_file" ]; then
    log_error "Credential file not found: $env_file"
    exit 1
  fi

  API_KEY_VALUE="$(env_value "$env_file" API_KEY)"
  NFT_TOKEN_ID_VALUE="$(env_value "$env_file" NFT_TOKEN_ID)"
  if [ -z "$API_KEY_VALUE" ] || [ -z "$NFT_TOKEN_ID_VALUE" ]; then
    log_error "API_KEY or NFT_TOKEN_ID is missing from $(basename "$env_file")."
    exit 1
  fi
  if [ -n "${SEEN_NFT_TOKEN_IDS[$NFT_TOKEN_ID_VALUE]:-}" ]; then
    log_error "NFT_TOKEN_ID is duplicated in $(basename "$env_file") and ${SEEN_NFT_TOKEN_IDS[$NFT_TOKEN_ID_VALUE]}."
    log_error "Each GPU worker requires a unique NFT token."
    exit 1
  fi
  SEEN_NFT_TOKEN_IDS["$NFT_TOKEN_ID_VALUE"]="$(basename "$env_file")"
  validate_credentials "$env_file" "$API_KEY_VALUE" "$NFT_TOKEN_ID_VALUE"
done < <(credential_files)

# ------------------------------------------------------------------------------
# GPU passthrough check (avoid CUDA 12.8 strict gate false-negatives)
# ------------------------------------------------------------------------------
check_gpu_passthrough() {
  if ! command -v nvidia-smi >/dev/null 2>&1; then
    log_error "nvidia-smi not found. NVIDIA driver isn't installed or not visible."
    exit 1
  fi

  local TEST_IMAGE="nvidia/cuda:12.0.0-base-ubuntu22.04"
  log_info "Verifying Docker GPU passthrough using: $TEST_IMAGE"

  set +e
  docker run --rm --gpus all "$TEST_IMAGE" nvidia-smi >/dev/null 2>&1
  local CODE=$?
  set -e

  if [ $CODE -ne 0 ]; then
    log_error "Docker GPU passthrough check failed."
    log_error "If you recently changed drivers/toolkit, try:"
    log_error "  sudo systemctl restart docker"
    log_error "  docker run --rm --gpus all $TEST_IMAGE nvidia-smi"
    exit 1
  fi

  log_success "Docker GPU passthrough OK"
}

check_gpu_passthrough

# ------------------------------------------------------------------------------
# Background update checker ownership
# ------------------------------------------------------------------------------
UPDATE_CHECKER="$SCRIPT_DIR/worker-update-checker.sh"
LOG_FILE="$SCRIPT_DIR/update-checker.log"
CHECKER_RELAUNCHED=false

start_background_update_checker() {
  local existing_checker_pid new_checker_pid attempt
  local -a existing_checker_pids=()

  if [ "${SOGNI_DISABLE_BACKGROUND_UPDATES:-0}" = "1" ]; then
    log_info "Background update checker disabled by SOGNI_DISABLE_BACKGROUND_UPDATES=1."
    return 0
  fi
  if [ ! -f "$UPDATE_CHECKER" ]; then
    log_info "No update checker found at $UPDATE_CHECKER (skipping)."
    return 0
  fi
  worker_update_checker_require_primitives || return 1

  mapfile -t existing_checker_pids < <(worker_update_checker_find_pids)
  if [ "${#existing_checker_pids[@]}" -gt 0 ]; then
    if [ "${#existing_checker_pids[@]}" -eq 1 ]; then
      existing_checker_pid="${existing_checker_pids[0]}"
      if worker_update_checker_ownership_matches "$existing_checker_pid"; then
        log_info "Background update checker already running and verified (pid $existing_checker_pid)."
        return 0
      fi
    fi
    log_error "Found update-checker process(es) without singular verified ownership."
    log_error "Refusing to launch another checker; run ./worker-stop.sh and inspect the reported processes."
    return 1
  fi

  log_info "Starting background update checker..."
  nohup env SOGNI_INSTALLER_DIR="$SCRIPT_DIR" SOGNI_WORKER_COMPOSE_FILE="$SOGNI_WORKER_COMPOSE_FILE" \
    SOGNI_WORKER_COMPOSE_DISPLAY="$SOGNI_WORKER_COMPOSE_DISPLAY" \
    bash "$UPDATE_CHECKER" --skip-update-check >>"$LOG_FILE" 2>&1 &
  new_checker_pid=$!

  # A successful fork does not prove ownership. The child must own both state
  # records and the flock guard, and it must be this installer's sole checker.
  # Allow initialization up to ten seconds on a busy multi-GPU host. A child
  # that exits or fails validation still breaks out immediately.
  for attempt in {1..100}; do
    if worker_update_checker_ownership_matches "$new_checker_pid"; then
      log_info "Background update checker started and verified (pid $new_checker_pid)"
      return 0
    fi
    if ! worker_update_checker_pid_matches "$new_checker_pid"; then
      # `$!` initially belongs to nohup/env and is only recognizable as the
      # checker after exec replaces that process image with Bash. A live PID
      # in that transition is still our direct child, not a failed launch.
      if kill -0 "$new_checker_pid" 2>/dev/null; then
        sleep 0.1
        continue
      fi
      mapfile -t existing_checker_pids < <(worker_update_checker_find_pids)
      if [ "${#existing_checker_pids[@]}" -eq 1 ] && \
         worker_update_checker_ownership_matches "${existing_checker_pids[0]}"; then
        log_info "Background update checker started and verified (pid ${existing_checker_pids[0]})."
        return 0
      fi
      break
    fi
    sleep 0.1
  done

  if worker_update_checker_pid_matches "$new_checker_pid"; then
    worker_update_checker_group_stop "$new_checker_pid" || true
  fi
  log_error "Background update checker did not establish singular verified ownership."
  log_error "Review the latest entries in $LOG_FILE."
  return 1
}

restore_update_checker_on_exit() {
  local status="$1"

  trap - EXIT INT TERM
  worker_update_checker_resume_frozen
  worker_update_checker_guard_release
  if [ "${WORKER_UPDATE_CHECKER_WAS_RUNNING:-false}" = true ] && \
     [ "${WORKER_UPDATE_CHECKER_WAS_STOPPED:-false}" = true ] && \
     [ "$CHECKER_RELAUNCHED" = false ] && \
     [ "${SOGNI_DISABLE_BACKGROUND_UPDATES:-0}" != "1" ]; then
    log_warn "Worker start did not complete; restoring the background update checker."
    if ! start_background_update_checker; then
      log_error "Could not restore the background update checker."
    fi
  fi
  exit "$status"
}

# ------------------------------------------------------------------------------
# Pull updates (optional) + start
# ------------------------------------------------------------------------------
mapfile -t WORKER_SERVICES < <(worker_compose_services)
if [ "${#WORKER_SERVICES[@]}" -eq 0 ]; then
  log_error "No worker services were found in $SOGNI_WORKER_COMPOSE_DISPLAY."
  exit 1
fi

# The checker also owns pull/check/recreate operations. Quiesce the exact
# process only after every preflight has passed, then guarantee that failures
# restore it. This prevents a manual start/restart from waking the checker and
# entering Docker Compose concurrently with it.
trap 'restore_update_checker_on_exit $?' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
worker_update_checker_stop

if [ "$NO_UPDATE" = false ]; then
  log_info "Checking for updates (docker compose pull)..."
  set +e
  worker_compose pull "${WORKER_SERVICES[@]}"
  PULL_CODE=$?
  set -e

  if [ $PULL_CODE -ne 0 ]; then
    log_warn "Failed to pull updates. Starting with current images..."
  fi
else
  log_info "Skipping update check (--no-update)"
fi

log_info "Starting containers..."
worker_compose_up "$FORCE_RECREATE"

log_success "Worker started as a background process."
echo ""
log_info "Monitor:  https://dashboard.sogni.ai/fast-workers"
log_info "Logs:     ./worker-debug.sh"
log_info "Stop:     ./worker-stop.sh"
echo ""

# ------------------------------------------------------------------------------
# Background update checker (optional)
# ------------------------------------------------------------------------------
worker_update_checker_guard_release
start_background_update_checker
CHECKER_RELAUNCHED=true
trap - EXIT INT TERM

exit 0
