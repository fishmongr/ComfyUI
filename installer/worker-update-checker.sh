#!/bin/bash
# ==============================================================================
# Sogni Fast Worker - Background Update Checker (Linux/macOS)
# ==============================================================================
# Checks for Docker image updates periodically and restarts if needed.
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

INTERVAL="${INTERVAL:-900}"          # 15 minutes default
LOCK_FILE="${LOCK_FILE:-.update-checker.lock}"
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
  docker compose config --images 2>/dev/null | sort -u
}

image_id() {
  docker image inspect "$1" -f '{{.Id}}' 2>/dev/null || true
}

containers_running() {
  local running
  running=$(docker compose ps --status running -q 2>/dev/null || true)
  [ -n "$running" ]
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

cleanup_docker() {
  log "Cleaning up unused Docker resources..."

  # Remove dangling images (untagged images from previous builds)
  # This is safe - only removes images with <none> tag that aren't used by any container
  local dangling=$(docker image prune -f 2>&1 | grep -oP 'Total reclaimed space: \K[\d.]+ [KMGT]?B' || echo "0 B")
  if [ "$dangling" != "0 B" ]; then
    log "→ Removed dangling images: $dangling"
  fi

  # Clean build cache (keeps recent cache, removes old unused layers)
  # This is safe - only affects Docker build cache, not runtime data
  local cache=$(docker builder prune -f 2>&1 | grep -oP 'Total reclaimed space: \K[\d.]+ [KMGT]?B' || echo "0 B")
  if [ "$cache" != "0 B" ]; then
    log "→ Cleaned build cache: $cache"
  fi

  # NOTE: We intentionally do NOT run 'docker volume prune' automatically.
  # While it would reclaim space from orphaned volumes, it could also delete
  # volumes from other Docker projects on the system. Users who want to
  # reclaim volume space can run 'docker volume prune' manually.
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
    log "New image detected → recreating containers"
    if docker compose up -d --force-recreate; then
      log "✅ Containers restarted with latest images"
      # Clean up unused Docker resources after successful update
      cleanup_docker
    else
      log "❌ Failed to restart containers"
    fi
  else
    log "No new images found"
  fi

  sleep "$INTERVAL"
done
