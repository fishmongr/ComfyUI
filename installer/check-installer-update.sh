#!/bin/bash
# ==============================================================================
# Sogni Fast Worker - Installer Update Checker (Linux/macOS)
# ==============================================================================
# Checks if a newer version of the installer is available and offers to update.
# This script is called by other installer scripts.
#
# Exit codes:
#   0 - No update needed or user declined
#   1 - Error occurred
#   2 - Update was applied, caller should exit and ask user to re-run
# ==============================================================================

set -Eeuo pipefail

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

# Get the directory where this script is located
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
VERSION_FILE="$SCRIPT_DIR/VERSION"
API_URL="https://api.sogni.ai/v1/download/variables"
DOWNLOAD_URL="https://api.sogni.ai/v1/download/worker/linux"

# ------------------------------------------------------------------------------
# Read local version
# ------------------------------------------------------------------------------
get_local_version() {
  if [ -f "$VERSION_FILE" ]; then
    cat "$VERSION_FILE" | tr -d '[:space:]'
  else
    echo "0.0.0"
  fi
}

# ------------------------------------------------------------------------------
# Fetch remote version from API
# ------------------------------------------------------------------------------
get_remote_version() {
  local response
  set +e
  response=$(curl -fsS -m 10 "$API_URL" 2>/dev/null)
  local curl_code=$?
  set -e

  if [ $curl_code -ne 0 ]; then
    echo ""
    return 0
  fi

  # Extract downloadSogniWorker value from JSON
  # Using sed for portability (no jq dependency). Accepts optional JSON whitespace.
  printf '%s\n' "$response" | sed -nE 's/.*"downloadSogniWorker"[[:space:]]*:[[:space:]]*"([^"]+)".*/\1/p' | head -n 1 || true
}

# ------------------------------------------------------------------------------
# Compare versions (returns 0 if $1 < $2, 1 otherwise)
# ------------------------------------------------------------------------------
version_lt() {
  local v1="$1"
  local v2="$2"

  # If versions are equal, return false (not less than)
  if [ "$v1" = "$v2" ]; then
    return 1
  fi

  # Compare using sort -V (version sort)
  local lowest
  lowest=$(printf '%s\n%s' "$v1" "$v2" | sort -V | head -n1)

  if [ "$lowest" = "$v1" ]; then
    return 0  # v1 < v2
  else
    return 1  # v1 >= v2
  fi
}

# ------------------------------------------------------------------------------
# Perform the update
# ------------------------------------------------------------------------------
perform_update() {
  local temp_dir="sogni-fast-worker-update-$$"

  log_info "Downloading latest installer..."

  # Create temp directory and download
  mkdir -p "$temp_dir"

  set +e
  curl -L --fail "$DOWNLOAD_URL" 2>/dev/null | tar -xz -C "$temp_dir" --strip-components=1
  local download_code=$?
  set -e

  if [ $download_code -ne 0 ]; then
    log_error "Failed to download update"
    rm -rf "$temp_dir"
    return 1
  fi

  # Verify download has expected files
  if [ ! -f "$temp_dir/VERSION" ]; then
    log_error "Downloaded update appears invalid (missing VERSION file)"
    rm -rf "$temp_dir"
    return 1
  fi

  log_info "Applying update..."

  # Preserve existing docker-compose.yaml - never overwrite it
  TEMP_COMPOSE="$temp_dir/docker-compose.yaml"
  if [ -f "$SCRIPT_DIR/docker-compose.yaml" ] && [ -f "$TEMP_COMPOSE" ]; then
    log_info "Preserving your existing docker-compose.yaml (not overwriting)"
    rm -f "$TEMP_COMPOSE"
  fi

  # Copy all files from temp directory, overwriting existing
  # (docker-compose.yaml has been removed if it existed)
  command cp -afv "$temp_dir"/. "$SCRIPT_DIR"/ 2>/dev/null || cp -Rf "$temp_dir"/. "$SCRIPT_DIR"/

  # Make scripts executable
  chmod +x "$SCRIPT_DIR"/*.sh 2>/dev/null || true

  # Cleanup
  rm -rf "$temp_dir"

  log_success "Update applied successfully!"
  return 0
}

# ------------------------------------------------------------------------------
# Main
# ------------------------------------------------------------------------------
main() {
  local local_version
  local remote_version

  local_version=$(get_local_version)
  log_info "Current installer version: $local_version"

  log_info "Checking for installer updates..."
  remote_version=$(get_remote_version || true)

  if [ -z "$remote_version" ]; then
    log_warn "Could not check for updates (network error). Continuing with current version."
    exit 0
  fi

  log_info "Latest installer version: $remote_version"

  if version_lt "$local_version" "$remote_version"; then
    echo ""
    log_warn "A newer version of the Sogni installer is available!"
    log_warn "Current: $local_version → Latest: $remote_version"
    echo ""
    if [ ! -t 0 ]; then
      log_warn "Update available, but input is not interactive. Continuing with current version."
      exit 0
    fi

    if ! read -r -p "Would you like to update now? (Y/N): " UPDATE_CHOICE; then
      log_warn "Could not read update choice. Continuing with current version."
      exit 0
    fi

    if [[ "$UPDATE_CHOICE" =~ ^[Yy]$ ]]; then
      if perform_update; then
        echo ""
        log_success "Installer updated to version $remote_version"
        log_info "Please re-run your command to use the updated installer."
        echo ""
        exit 2  # Signal to caller that update was applied
      else
        log_error "Update failed. Continuing with current version."
        exit 0
      fi
    else
      log_info "Skipping update. Continuing with current version."
      exit 0
    fi
  else
    log_info "Installer is up to date."
    exit 0
  fi
}

main "$@"
