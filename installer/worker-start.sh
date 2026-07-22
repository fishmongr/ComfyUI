#!/bin/bash
# ==============================================================================
# Sogni Fast Worker - Start Script (Linux/macOS)
# ==============================================================================
set -Eeuo pipefail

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
  SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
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
# Preconditions
# ------------------------------------------------------------------------------
if [ ! -f .env ]; then
  log_error ".env file not found. Please run ./worker-install.sh first."
  exit 1
fi

# shellcheck disable=SC1091
source .env

if [ -z "${API_KEY:-}" ] || [ -z "${NFT_TOKEN_ID:-}" ]; then
  log_error "API_KEY or NFT_TOKEN_ID not set. Please run ./worker-install.sh"
  exit 1
fi

# Basic compose sanity check (catches missing compose file, YAML errors, etc.)
if ! docker compose config >/dev/null 2>&1; then
  log_error "docker-compose.yaml appears invalid or missing. Fix it and try again."
  log_error "Tip: run 'docker compose config' to see details."
  exit 1
fi

# ------------------------------------------------------------------------------
# Credential validation (non-fatal network errors, fatal auth errors)
# ------------------------------------------------------------------------------
validate_credentials() {
  log_info "Validating credentials..."
  set +e
  RESPONSE=$(curl -sS -m 15 -w "%{http_code}" -X POST "https://api.sogni.ai/v1/account/api-key/token" \
    -H "Content-Type: application/json" \
    -d "{\"apiKey\":\"$API_KEY\",\"tokenId\":\"$NFT_TOKEN_ID\"}")
  CURL_CODE=$?
  set -e

  if [ $CURL_CODE -ne 0 ]; then
    log_warn "Credential validation request failed (network/timeout). Continuing anyway."
    return 0
  fi

  HTTP_CODE="${RESPONSE: -3}"
  case "$HTTP_CODE" in
    200)
      log_success "Credentials validated"
      ;;
    000|429|5??)
      log_warn "Credential validation service unavailable (HTTP $HTTP_CODE). Continuing anyway."
      ;;
    *)
      log_error "Invalid credentials (HTTP $HTTP_CODE). Please run ./worker-install.sh to update."
      exit 1
      ;;
  esac
}

validate_credentials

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
# Pull updates (optional) + start
# ------------------------------------------------------------------------------
if [ "${1:-}" != "--no-update" ]; then
  log_info "Checking for updates (docker compose pull)..."
  set +e
  docker compose pull
  PULL_CODE=$?
  set -e

  if [ $PULL_CODE -ne 0 ]; then
    log_warn "Failed to pull updates. Starting with current images..."
  fi
else
  log_info "Skipping update check (--no-update)"
fi

log_info "Starting containers..."
docker compose up -d

log_success "Worker started as a background process."
echo ""
log_info "Monitor:  https://dashboard.sogni.ai/fast-workers"
log_info "Logs:     ./worker-debug.sh"
log_info "Stop:     ./worker-stop.sh"
echo ""

# ------------------------------------------------------------------------------
# Background update checker (optional)
# ------------------------------------------------------------------------------
UPDATE_CHECKER="./worker-update-checker.sh"
PID_FILE=".worker-update-checker.pid"
LOG_FILE="update-checker.log"

if [ -f "$UPDATE_CHECKER" ]; then
  # Don’t spawn duplicates
  if [ -f "$PID_FILE" ] && kill -0 "$(cat "$PID_FILE" 2>/dev/null)" 2>/dev/null; then
    log_info "Background update checker already running (pid $(cat "$PID_FILE"))."
  else
    log_info "Starting background update checker..."
    nohup bash "$UPDATE_CHECKER" >>"$LOG_FILE" 2>&1 &
    echo $! > "$PID_FILE"
    log_info "Background update checker started (pid $!)"
  fi
else
  log_info "No update checker found at $UPDATE_CHECKER (skipping)."
fi

exit 0
