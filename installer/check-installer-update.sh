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
# Validate and stage an installer archive
# ------------------------------------------------------------------------------
stage_installer_archive() {
  local archive_path="$1"
  local temp_dir="$2"
  local listing_file="$temp_dir/.archive-listing"
  local types_file="$temp_dir/.archive-types"

  if [ ! -f "$archive_path" ]; then
    log_error "Installer archive not found: $archive_path"
    return 1
  fi
  if ! tar -tzf "$archive_path" > "$listing_file"; then
    log_error "Installer archive is not a readable tar.gz file: $archive_path"
    return 1
  fi
  if awk '
      /^\// { bad=1 }
      /(^|\/)\.\.(\/|$)/ { bad=1 }
      END { exit bad ? 0 : 1 }
    ' "$listing_file"; then
    log_error "Installer archive contains an unsafe absolute or parent-relative path."
    return 1
  fi
  if ! awk '
      {
        name=$0
        sub(/^\.\//, "", name)
        if (name !~ /^sogni-fast-worker\//) bad=1
        sub(/^[^/]+\//, "", name)
        if (name != "" && seen[name]++) duplicate=1
      }
      END { exit (bad || duplicate) ? 1 : 0 }
    ' "$listing_file"; then
    log_error "Installer archive must contain one unambiguous sogni-fast-worker root."
    return 1
  fi
  if ! tar -tvzf "$archive_path" > "$types_file"; then
    log_error "Could not inspect installer archive entry types."
    return 1
  fi
  if awk 'substr($1, 1, 1) !~ /^[-d]$/ { bad=1 } END { exit bad ? 0 : 1 }' "$types_file"; then
    log_error "Installer archive contains a link or unsupported entry type."
    return 1
  fi

  if ! tar -xzf "$archive_path" -C "$temp_dir" --strip-components=1; then
    log_error "Failed to extract installer archive"
    return 1
  fi
  rm -f "$listing_file" "$types_file"
}

validate_staged_installer() {
  local temp_dir="$1"
  local required_file staged_file staged_name allowed
  local -a staged_files=()
  local -a managed_files=(
    VERSION
    docker-compose.yaml
    README.md
    check-installer-update.sh
    worker-debug.sh
    worker-generator.sh
    worker-install.sh
    worker-compose.sh
    worker-image-selector.sh
    worker-restart.sh
    worker-start.sh
    worker-stop.sh
    worker-uninstall.sh
    worker-update-checker.sh
  )

  for required_file in "${managed_files[@]}"; do
    if [ ! -f "$temp_dir/$required_file" ]; then
      log_error "Installer archive is incomplete (missing $required_file)"
      return 1
    fi
  done

  shopt -s nullglob dotglob
  staged_files=("$temp_dir"/*)
  shopt -u nullglob dotglob
  for staged_file in "${staged_files[@]}"; do
    staged_name="$(basename "$staged_file")"
    if [ -L "$staged_file" ]; then
      log_error "Installer archive contains symbolic links, which are not allowed."
      return 1
    fi
    if [ -d "$staged_file" ]; then
      log_error "Installer archive contains an unexpected top-level directory: $staged_name"
      return 1
    fi
    if [ ! -f "$staged_file" ]; then
      log_error "Installer archive contains an unsupported top-level entry: $staged_name"
      return 1
    fi
    case "$staged_name" in
      .env*|docker-compose-generated.yml|docker-compose-generated.yaml|data|data-*|models-*|comfy-data*|comfy-input|comfy-output)
        log_error "Installer archive contains protected installation state: $staged_name"
        return 1
        ;;
    esac
    allowed=false
    for required_file in "${managed_files[@]}"; do
      if [ "$staged_name" = "$required_file" ]; then
        allowed=true
        break
      fi
    done
    if [ "$allowed" = false ]; then
      log_error "Installer archive contains an unexpected top-level file: $staged_name"
      return 1
    fi
  done

  for required_file in check-installer-update.sh worker-debug.sh worker-generator.sh worker-install.sh \
    worker-compose.sh worker-image-selector.sh worker-restart.sh worker-start.sh worker-stop.sh worker-uninstall.sh \
    worker-update-checker.sh; do
    if ! bash -n "$temp_dir/$required_file"; then
      log_error "Installer archive contains invalid shell syntax: $required_file"
      return 1
    fi
  done
}

INSTALLER_APPLY_ACTIVE=false
INSTALLER_APPLY_ROLLBACK_FAILED=false
INSTALLER_APPLY_ROLLBACK_DIR=""
INSTALLER_APPLY_STAGING_DIR=""
declare -a INSTALLER_APPLY_INSTALLED_NAMES=()
declare -a INSTALLER_APPLY_NEW_NAMES=()

rollback_active_installer_apply() {
  local rollback_name target

  [ "$INSTALLER_APPLY_ACTIVE" = true ] || return 0
  INSTALLER_APPLY_ACTIVE=false
  log_error "Installer update was interrupted; restoring the previous installer files."

  for rollback_name in "${INSTALLER_APPLY_INSTALLED_NAMES[@]}"; do
    target="$SCRIPT_DIR/$rollback_name"
    if [ -e "$INSTALLER_APPLY_ROLLBACK_DIR/$rollback_name" ]; then
      if ! cp -a "$INSTALLER_APPLY_ROLLBACK_DIR/$rollback_name" "$target" 2>/dev/null; then
        log_error "Rollback failed for $rollback_name"
        INSTALLER_APPLY_ROLLBACK_FAILED=true
      fi
    fi
  done
  for rollback_name in "${INSTALLER_APPLY_NEW_NAMES[@]}"; do
    if ! rm -f "$SCRIPT_DIR/$rollback_name" 2>/dev/null; then
      log_error "Rollback failed while removing newly-installed $rollback_name"
      INSTALLER_APPLY_ROLLBACK_FAILED=true
    fi
  done
}

installer_apply_exit() {
  local status="$1"

  rollback_active_installer_apply
  rm -rf "$INSTALLER_APPLY_ROLLBACK_DIR" "$INSTALLER_APPLY_STAGING_DIR" 2>/dev/null || true
  if [ "$INSTALLER_APPLY_ROLLBACK_FAILED" = true ]; then
    status=1
    log_error "Installer rollback was incomplete. Restore the installer scripts from backup before rerunning."
  fi
  trap - EXIT HUP INT QUIT PIPE TERM
  exit "$status"
}

apply_staged_installer() {
  local temp_dir="$1"
  local rollback_dir source_file name target script_name
  local -a managed_files=(
    VERSION
    docker-compose.yaml
    README.md
    check-installer-update.sh
    worker-debug.sh
    worker-generator.sh
    worker-install.sh
    worker-compose.sh
    worker-image-selector.sh
    worker-restart.sh
    worker-start.sh
    worker-stop.sh
    worker-uninstall.sh
    worker-update-checker.sh
  )
  local -a managed_scripts=(
    check-installer-update.sh
    worker-compose.sh
    worker-image-selector.sh
    worker-debug.sh
    worker-generator.sh
    worker-install.sh
    worker-restart.sh
    worker-start.sh
    worker-stop.sh
    worker-uninstall.sh
    worker-update-checker.sh
  )

  if ! rollback_dir=$(mktemp -d "${TMPDIR:-/tmp}/sogni-installer-rollback.XXXXXX"); then
    log_error "Could not create installer rollback directory."
    return 1
  fi
  INSTALLER_APPLY_ROLLBACK_DIR="$rollback_dir"
  INSTALLER_APPLY_STAGING_DIR="$temp_dir"
  INSTALLER_APPLY_ROLLBACK_FAILED=false
  INSTALLER_APPLY_INSTALLED_NAMES=()
  INSTALLER_APPLY_NEW_NAMES=()

  for script_name in "${managed_scripts[@]}"; do
    if ! chmod 755 "$temp_dir/$script_name"; then
      log_error "Could not prepare executable installer script: $script_name"
      rm -rf "$rollback_dir"
      return 1
    fi
  done
  for name in VERSION docker-compose.yaml README.md; do
    if ! chmod 644 "$temp_dir/$name"; then
      log_error "Could not normalize installer file permissions: $name"
      rm -rf "$rollback_dir"
      return 1
    fi
  done

  # docker-compose.yaml contains installation-specific image, volume, port, and
  # restart settings. It is a template for new installs only and must never
  # replace an existing installation's Compose file.
  if [ -f "$SCRIPT_DIR/docker-compose.yaml" ] || [ -f "$SCRIPT_DIR/docker-compose.yml" ] || \
     [ -f "$SCRIPT_DIR/docker-compose-generated.yml" ] || [ -f "$SCRIPT_DIR/docker-compose-generated.yaml" ]; then
    log_info "Preserving your existing Compose configuration (not installing the template)"
    if ! rm -f "$temp_dir/docker-compose.yaml" || [ -e "$temp_dir/docker-compose.yaml" ]; then
      log_error "Could not remove the staged Compose template."
      rm -rf "$rollback_dir"
      return 1
    fi
  fi

  for name in "${managed_files[@]}"; do
    source_file="$temp_dir/$name"
    [ -f "$source_file" ] || continue
    target="$SCRIPT_DIR/$name"
    if [ -L "$target" ] || { [ -e "$target" ] && [ ! -f "$target" ]; }; then
      log_error "Refusing to overwrite non-regular installer target: $target"
      rm -rf "$rollback_dir"
      return 1
    fi
    if [ -e "$target" ]; then
      if ! cp -a "$target" "$rollback_dir/$name"; then
        log_error "Failed to create rollback copy for $name"
        rm -rf "$rollback_dir"
        return 1
      fi
    else
      INSTALLER_APPLY_NEW_NAMES+=("$name")
    fi
    INSTALLER_APPLY_INSTALLED_NAMES+=("$name")
  done

  INSTALLER_APPLY_ACTIVE=true
  trap 'installer_apply_exit $?' EXIT
  trap 'exit 129' HUP
  trap 'exit 130' INT TERM
  trap 'exit 131' QUIT
  trap 'exit 141' PIPE

  for name in "${INSTALLER_APPLY_INSTALLED_NAMES[@]}"; do
    source_file="$temp_dir/$name"
    target="$SCRIPT_DIR/$name"
    if ! cp -a "$source_file" "$target"; then
      log_error "Failed to install $name; restoring the previous installer files."
      rollback_active_installer_apply
      if ! rm -rf "$rollback_dir"; then
        log_warn "Could not remove installer rollback directory: $rollback_dir"
      fi
      trap - EXIT HUP INT QUIT PIPE TERM
      if [ "$INSTALLER_APPLY_ROLLBACK_FAILED" = true ]; then
        log_error "Installer rollback was incomplete. Restore the installer scripts from backup before rerunning."
      fi
      return 1
    fi
  done

  INSTALLER_APPLY_ACTIVE=false
  trap - EXIT HUP INT QUIT PIPE TERM
  if ! rm -rf "$rollback_dir"; then
    log_warn "Update succeeded, but the temporary rollback directory could not be removed: $rollback_dir"
  fi
}

# ------------------------------------------------------------------------------
# Perform the update
# ------------------------------------------------------------------------------
perform_update() {
  local archive_path="${1:-}"
  local dry_run="${2:-false}"
  local temp_dir download_archive download_code

  if ! temp_dir=$(mktemp -d "${TMPDIR:-/tmp}/sogni-fast-worker-update.XXXXXX"); then
    log_error "Could not create installer update staging directory."
    return 1
  fi

  if [ -n "$archive_path" ]; then
    log_info "Validating installer archive: $archive_path"
    if ! stage_installer_archive "$archive_path" "$temp_dir"; then
      rm -rf "$temp_dir"
      return 1
    fi
  else
    log_info "Downloading latest installer..."
    if ! download_archive=$(mktemp "${TMPDIR:-/tmp}/sogni-fast-worker-download.XXXXXX"); then
      log_error "Could not create installer download staging file."
      rm -rf "$temp_dir"
      return 1
    fi

    set +e
    curl -L --fail -o "$download_archive" "$DOWNLOAD_URL" 2>/dev/null
    download_code=$?
    set -e

    if [ "$download_code" -ne 0 ]; then
      log_error "Failed to download update"
      rm -f "$download_archive"
      rm -rf "$temp_dir"
      return 1
    fi
    if ! stage_installer_archive "$download_archive" "$temp_dir"; then
      rm -f "$download_archive"
      rm -rf "$temp_dir"
      return 1
    fi
    rm -f "$download_archive"
  fi

  if ! validate_staged_installer "$temp_dir"; then
    rm -rf "$temp_dir"
    return 1
  fi

  if [ "$dry_run" = true ]; then
    log_success "Dry run passed. Installer archive is valid and contains no protected installation state."
    log_info "Existing docker-compose.yaml, generated Compose files, credentials, models, and data will be preserved."
    rm -rf "$temp_dir"
    return 0
  fi

  log_info "Applying update..."
  if ! apply_staged_installer "$temp_dir"; then
    rm -rf "$temp_dir"
    return 1
  fi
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

  if [ -n "${LOCAL_ARCHIVE:-}" ]; then
    perform_update "$LOCAL_ARCHIVE" "$LOCAL_ARCHIVE_DRY_RUN"
    return $?
  fi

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
        exit 1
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

LOCAL_ARCHIVE=""
LOCAL_ARCHIVE_DRY_RUN=false
while [ "$#" -gt 0 ]; do
  case "$1" in
    --apply-archive|--dry-run-archive)
      mode="$1"
      if [ -n "$LOCAL_ARCHIVE" ]; then
        log_error "Only one archive operation may be specified."
        exit 1
      fi
      shift
      if [ "$#" -eq 0 ]; then
        log_error "$mode requires a tar.gz archive path"
        exit 1
      fi
      LOCAL_ARCHIVE="$1"
      if [ "$mode" = "--dry-run-archive" ]; then
        LOCAL_ARCHIVE_DRY_RUN=true
      fi
      ;;
    *)
      log_error "Unknown option: $1"
      exit 1
      ;;
  esac
  shift
done

main
