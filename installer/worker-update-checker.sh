#!/bin/bash
# ==============================================================================
# Sogni Comfy Worker - Background Update Checker (Linux/macOS)
# ==============================================================================
# Checks for Docker image updates every 15 minutes and restarts if needed.
# ==============================================================================

set -euo pipefail

INTERVAL="${INTERVAL:-900}"  # 15 minutes default

log() { echo "[$(date '+%Y-%m-%d %H:%M:%S')] $*"; }

# Ensure compose file exists
if [ ! -f "docker-compose.yaml" ] && [ ! -f "docker-compose.yml" ]; then
    log "❌ No docker-compose file found. Exiting."
    exit 1
fi

# Get images from compose config
images_in_compose() {
    docker compose config \
        | sed -n 's/^[[:space:]]*image:[[:space:]]*//p' \
        | tr -d '"' \
        | awk 'NF' \
        | sort -u
}

# Get local image ID
image_id() {
    docker image inspect "$1" -f '{{.Id}}' 2>/dev/null || true
}

# Check if containers are running
containers_running() {
    local running_containers
    running_containers=$(docker compose ps --status running -q 2>/dev/null)
    [ -n "$running_containers" ]
}

trap 'log "Exiting update checker"; exit 0' SIGINT SIGTERM

log "=== Sogni Comfy Worker Update Checker started (interval: ${INTERVAL}s) ==="

while true; do
    sleep "$INTERVAL"

    # Exit if no containers running (worker was stopped)
    if ! containers_running; then
        log "No running containers. Exiting update checker."
        exit 0
    fi

    log "Checking for image updates..."

    mapfile -t IMAGES < <(images_in_compose)
    if [ "${#IMAGES[@]}" -eq 0 ]; then
        log "⚠️ No images found in compose config"
        continue
    fi

    # Record pre-pull IDs
    declare -A BEFORE AFTER
    for img in "${IMAGES[@]}"; do
        BEFORE["$img"]="$(image_id "$img")"
    done

    # Pull images
    if ! docker compose pull; then
        log "⚠️ Pull failed, retrying in 10s..."
        sleep 10
        docker compose pull || continue
    fi

    # Check for changes
    changed=0
    for img in "${IMAGES[@]}"; do
        AFTER["$img"]="$(image_id "$img")"
        if [ "${BEFORE[$img]}" != "${AFTER[$img]}" ]; then
            changed=1
            log "→ Updated: $img"
        fi
    done

    if [ "$changed" -eq 1 ]; then
        log "New image detected → restarting containers"
        if docker compose up -d --force-recreate; then
            log "✅ Containers restarted with latest images"
        else
            log "❌ Failed to restart containers"
        fi
    else
        log "No new images found"
    fi
done


