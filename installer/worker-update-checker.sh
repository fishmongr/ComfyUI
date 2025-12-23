#!/bin/bash
# Version: 0.1.24
# Date: 2025-12-23
# ==============================================================================
# Sogni Fast Worker - Background Update Checker (Linux/macOS)
# ==============================================================================
# Checks for Docker image updates periodically and restarts if needed.
# ==============================================================================

set -Eeuo pipefail

INTERVAL="${INTERVAL:-900}"          # 15 minutes default
LOCK_FILE="${LOCK_FILE:-.update-checker.lock}"
TEST_IMAGE="${TEST_IMAGE:-nvidia/cuda:12.0.0-base-ubuntu22.04}"
GPU_CHECK="${GPU_CHECK:-1}"          # set to 0 to disable GPU check
PULL_RETRIES="${PULL_RETRIES:-2}"
PULL_RETRY_SLEEP="${PULL_RETRY_SLEEP:-10}"

log() { echo "[$(date '+%Y-%m-%d %H:%M:%S')] $*"; }

cleanup() {
  rm -f "$LOCK_FILE" 2>/dev/null || true
  log "Exiting update checker"
  exit 0
}
trap cleanup SIGINT SIGTERM

# ------------------------------------------------------------------------------
# Single-instance guard
# ------------------------------------------------------------------------------
if [ -f "$LOCK_FILE" ]; then
  if kill -0 "$(cat "$LOCK_FILE" 2>/dev/null)" 2>/dev/null; then
    log "Another update checker is already running (pid $(cat "$LOCK_FILE")). Exiting."
    exit 0
  fi
fi
echo $$ > "$LOCK_FILE"

# ------------------------------------------------------------------------------
# Preconditions
# ------------------------------------------------------------------------------
if [ ! -f "docker-compose.yaml" ] && [ ! -f "docker-compose.yml" ]; then
  log "❌ No docker-compose file found. Exiting."
  exit 1
fi

if ! docker compose config >/dev/null 2>&1; then
  log "❌ docker compose config failed (invalid compose file or docker unavailable). Exiting."
  exit 1
fi

# Get images from compose config
images_in_compose() {
  docker compose config 2>/dev/null \
    | sed -n 's/^[[:space:]]*image:[[:space:]]*//p' \
    | tr -d '"' \
    | awk 'NF' \
    | sort -u
}

image_id() {
  docker image inspect "$1" -f '{{.Id}}' 2>/dev/null || true
}

containers_running() {
  local running
  running=$(docker compose ps --status running -q 2>/dev/null || true)
  [ -n "$running" ]
}

check_gpu_passthrough() {
  [ "$GPU_CHECK" = "0" ] && return 0
  command -v nvidia-smi >/dev/null 2>&1 || return 0  # don't hard-fail on non-GPU nodes
  docker run --rm --gpus all "$TEST_IMAGE" nvidia-smi >/dev/null 2>&1
}

pull_with_retries() {
  local i=0
  while true; do
    if docker compose pull; then
      return 0
    fi
    i=$((i+1))
    if [ "$i" -gt "$PULL_RETRIES" ]; then
      return 1
    fi
    log "⚠️ Pull failed (attempt $i/$PULL_RETRIES). Retrying in ${PULL_RETRY_SLEEP}s..."
    sleep "$PULL_RETRY_SLEEP"
  done
}

log "=== Sogni Worker Update Checker started (interval: ${INTERVAL}s) ==="

while true; do
  # Exit if no containers running (worker was stopped)
  if ! containers_running; then
    log "No running containers. Exiting update checker."
    exit 0
  fi

  mapfile -t IMAGES < <(images_in_compose)
  if [ "${#IMAGES[@]}" -eq 0 ]; then
    log "⚠️ No images found in compose config"
    sleep "$INTERVAL"
    continue
  fi

  # Record pre-pull IDs
  declare -A BEFORE AFTER
  for img in "${IMAGES[@]}"; do
    BEFORE["$img"]="$(image_id "$img")"
  done

  log "Checking for image updates..."
  if ! pull_with_retries; then
    log "⚠️ Pull failed after retries. Will try again next interval."
    sleep "$INTERVAL"
    continue
  fi

  # Compare IDs
  changed=0
  for img in "${IMAGES[@]}"; do
    AFTER["$img"]="$(image_id "$img")"
    if [ -n "${AFTER[$img]}" ] && [ "${BEFORE[$img]}" != "${AFTER[$img]}" ]; then
      changed=1
      log "→ Updated: $img"
    fi
  done

  if [ "$changed" -eq 1 ]; then
    # Optional: verify GPU passthrough still works before we bounce containers
    if ! check_gpu_passthrough; then
      log "❌ GPU passthrough check failed (using $TEST_IMAGE). Skipping restart to avoid thrash."
      sleep "$INTERVAL"
      continue
    fi

    log "New image detected → recreating containers"
    if docker compose up -d --force-recreate; then
      log "✅ Containers restarted with latest images"
    else
      log "❌ Failed to restart containers"
    fi
  else
    log "No new images found"
  fi

  sleep "$INTERVAL"
done