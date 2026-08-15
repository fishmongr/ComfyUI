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
    worker-compose.sh worker-restart.sh worker-start.sh worker-stop.sh worker-uninstall.sh \
    worker-update-checker.sh; do
    if ! bash -n "$temp_dir/$required_file"; then
      log_error "Installer archive contains invalid shell syntax: $required_file"
      return 1
    fi
  done
}

# ------------------------------------------------------------------------------
# Migrate managed Compose services that predate the RTX VSR NGX requirement.
# ------------------------------------------------------------------------------
compose_with_ngx_capability() {
  local compose_file="$1"
  local compose_kind="$2"
  local output_file="$3"

  awk -v compose_kind="$compose_kind" '
    function indentation(line, stripped) {
      stripped=line
      sub(/[^ ].*$/, "", stripped)
      return length(stripped)
    }

    function spaces(count, result) {
      result=""
      while (length(result) < count) result=result " "
      return result
    }

    function is_target_service(name) {
      if (compose_kind == "standard") return name == "server"
      return name ~ /^worker[0-9]+$/
    }

    function capability_is_present(value, count, values, item_index, normalized) {
      normalized=tolower(value)
      sub(/[[:space:]]+#.*$/, "", normalized)
      gsub(/[[:space:]"\047]/, "", normalized)
      count=split(normalized, values, ",")
      for (item_index=1; item_index <= count; item_index++) {
        if (values[item_index] == "ngx" || values[item_index] == "all") return 1
      }
      return 0
    }

    function capability_value(value, comment_at) {
      comment_at=match(value, /[[:space:]]+#/)
      if (comment_at) value=substr(value, 1, comment_at - 1)
      gsub(/^[[:space:]"\047]+|[[:space:]"\047]+$/, "", value)
      return value
    }

    function capability_comment(value, comment_at) {
      comment_at=match(value, /[[:space:]]+#/)
      if (comment_at) return substr(value, comment_at)
      return ""
    }

    function emit_missing_capability() {
      if (!target_service || capability_seen) return
      if (environment_style == "mapping") {
        print spaces(environment_indent + 2) "NVIDIA_DRIVER_CAPABILITIES: compute,utility,ngx"
      } else {
        print spaces(environment_indent + 2) "- NVIDIA_DRIVER_CAPABILITIES=compute,utility,ngx"
      }
      capability_seen=1
      changed=1
    }

    function finish_environment() {
      if (!in_environment) return
      emit_missing_capability()
      in_environment=0
    }

    function finish_service() {
      if (!target_service) return
      finish_environment()
      if (!environment_seen) {
        print spaces(service_indent + 2) "environment:"
        print spaces(service_indent + 4) "- NVIDIA_DRIVER_CAPABILITIES=compute,utility,ngx"
        changed=1
      }
      target_service=0
    }

    {
      line=$0
      trimmed=line
      sub(/^[[:space:]]*/, "", trimmed)
      indent=indentation(line)
      significant=(trimmed != "" && trimmed !~ /^#/)
      service_header=(in_services && indent == 2 && trimmed ~ /^[A-Za-z0-9_.-]+:[[:space:]]*([^#].*)?$/)
      leaving_services=(in_services && significant && indent == 0 && trimmed !~ /^services:[[:space:]]*(#.*)?$/)

      if (target_service && in_environment && significant && indent <= environment_indent) {
        finish_environment()
      }
      if (target_service && (service_header || leaving_services)) {
        finish_service()
      }

      if (trimmed ~ /^services:[[:space:]]*(#.*)?$/ && indent == 0) {
        in_services=1
      } else if (leaving_services) {
        in_services=0
      }

      if (service_header) {
        service_name=trimmed
        sub(/:.*/, "", service_name)
        target_service=is_target_service(service_name)
        service_indent=indent
        environment_seen=0
        environment_style=""
        capability_seen=0
      }

      if (target_service && indent == service_indent + 2 && trimmed ~ /^environment[[:space:]]*:/) {
        environment_seen=1
        environment_indent=indent
        environment_value=trimmed
        sub(/^environment[[:space:]]*:[[:space:]]*/, "", environment_value)
        sub(/[[:space:]]+#.*$/, "", environment_value)
        if (environment_value == "[]" || environment_value == "{}") {
          print spaces(environment_indent) "environment:"
          environment_style="list"
          emit_missing_capability()
          next
        }
        if (environment_value != "") {
          unsupported=1
          print line
          next
        }
        in_environment=1
        print line
        next
      }

      if (target_service && in_environment && significant && indent > environment_indent) {
        if (environment_style == "") {
          if (trimmed ~ /^-/) environment_style="list"
          else environment_style="mapping"
        }

        if (trimmed ~ /^-[[:space:]]*["\047]?NVIDIA_DRIVER_CAPABILITIES=/) {
          raw_value=trimmed
          sub(/^-[[:space:]]*["\047]?NVIDIA_DRIVER_CAPABILITIES=/, "", raw_value)
          if (!capability_is_present(raw_value)) {
            value=capability_value(raw_value)
            if (value ~ /\$/) {
              unsupported=1
            } else {
              if (value == "") value="compute,utility"
              line=spaces(indent) "- NVIDIA_DRIVER_CAPABILITIES=" value ",ngx" capability_comment(raw_value)
              changed=1
            }
          }
          capability_seen=1
        } else if (trimmed ~ /^NVIDIA_DRIVER_CAPABILITIES[[:space:]]*:/) {
          raw_value=trimmed
          sub(/^NVIDIA_DRIVER_CAPABILITIES[[:space:]]*:[[:space:]]*/, "", raw_value)
          if (!capability_is_present(raw_value)) {
            value=capability_value(raw_value)
            if (value ~ /\$/) {
              unsupported=1
            } else {
              if (value == "") value="compute,utility"
              line=spaces(indent) "NVIDIA_DRIVER_CAPABILITIES: " value ",ngx" capability_comment(raw_value)
              changed=1
            }
          }
          capability_seen=1
        }
      }

      print line
    }

    END {
      finish_service()
      if (unsupported) exit 42
    }
  ' "$compose_file" > "$output_file"
}

compose_uses_managed_comfy_image() {
  local compose_file="$1"

  awk '
    {
      line=$0
      sub(/^[[:space:]]*image[[:space:]]*:[[:space:]]*/, "", line)
      sub(/[[:space:]]+#.*$/, "", line)
      gsub(/^[[:space:]"\047]+|[[:space:]"\047]+$/, "", line)
      if (line ~ /^sogni\/comfy-worker(-cu13)?:[^[:space:]]+$/) found=1
    }
    END { exit found ? 0 : 1 }
  ' "$compose_file"
}

COMPOSE_MIGRATION_ACTIVE=false
COMPOSE_MIGRATION_ROLLBACK_FAILED=false
COMPOSE_MIGRATION_ROLLBACK_DIR=""
declare -a COMPOSE_MIGRATION_TARGETS=()
declare -a COMPOSE_MIGRATION_STAGED=()
declare -a COMPOSE_MIGRATION_APPLIED=()

cleanup_staged_compose_migrations() {
  local staged_file

  for staged_file in "${COMPOSE_MIGRATION_STAGED[@]}"; do
    rm -f "$staged_file" 2>/dev/null || true
  done
  COMPOSE_MIGRATION_STAGED=()
}

rollback_active_compose_migration() {
  local index target backup

  [ "$COMPOSE_MIGRATION_ACTIVE" = true ] || return 0
  COMPOSE_MIGRATION_ACTIVE=false
  log_error "Compose migration was interrupted; restoring the previous configuration."
  for ((index=${#COMPOSE_MIGRATION_APPLIED[@]}-1; index>=0; index--)); do
    target="${COMPOSE_MIGRATION_APPLIED[$index]}"
    backup="$COMPOSE_MIGRATION_ROLLBACK_DIR/$(basename "$target")"
    if ! cp -a "$backup" "$target" 2>/dev/null; then
      log_error "Compose rollback failed for $target"
      COMPOSE_MIGRATION_ROLLBACK_FAILED=true
    fi
  done
}

compose_migration_exit() {
  local status="$1"

  rollback_active_compose_migration
  cleanup_staged_compose_migrations
  if [ "$COMPOSE_MIGRATION_ROLLBACK_FAILED" = true ]; then
    status=1
    log_error "Compose rollback was incomplete. Restore the affected Compose files from $COMPOSE_MIGRATION_ROLLBACK_DIR before starting workers."
  else
    rm -rf "$COMPOSE_MIGRATION_ROLLBACK_DIR" 2>/dev/null || true
  fi
  trap - EXIT HUP INT QUIT PIPE TERM
  exit "$status"
}

migrate_existing_compose_ngx() {
  local candidate compose_file compose_kind staged_file rollback_dir index target backup
  local -a compose_candidates=(
    "docker-compose.yaml:standard"
    "docker-compose.yml:standard"
    "docker-compose-generated.yml:generated"
    "docker-compose-generated.yaml:generated"
  )

  COMPOSE_MIGRATION_TARGETS=()
  COMPOSE_MIGRATION_STAGED=()
  COMPOSE_MIGRATION_APPLIED=()
  COMPOSE_MIGRATION_ROLLBACK_FAILED=false

  for candidate in "${compose_candidates[@]}"; do
    compose_file="$SCRIPT_DIR/${candidate%%:*}"
    compose_kind="${candidate##*:}"
    [ -e "$compose_file" ] || continue
    if [ -L "$compose_file" ] || [ ! -f "$compose_file" ]; then
      log_error "Refusing to migrate non-regular Compose target: $compose_file"
      cleanup_staged_compose_migrations
      return 1
    fi
    if ! compose_uses_managed_comfy_image "$compose_file"; then
      continue
    fi
    if ! staged_file=$(mktemp "$SCRIPT_DIR/.$(basename "$compose_file").ngx.XXXXXX"); then
      log_error "Could not stage the NGX migration for $compose_file"
      cleanup_staged_compose_migrations
      return 1
    fi
    if ! compose_with_ngx_capability "$compose_file" "$compose_kind" "$staged_file"; then
      log_error "Could not safely migrate NVIDIA_DRIVER_CAPABILITIES in $compose_file"
      rm -f "$staged_file"
      cleanup_staged_compose_migrations
      return 1
    fi
    if cmp -s "$compose_file" "$staged_file"; then
      rm -f "$staged_file"
      continue
    fi
    if ! chmod --reference="$compose_file" "$staged_file" 2>/dev/null; then
      chmod 644 "$staged_file" 2>/dev/null || true
    fi
    if ! command -v docker >/dev/null 2>&1 || \
       ! docker compose --project-directory "$SCRIPT_DIR" -f "$staged_file" config >/dev/null; then
      log_error "NGX migration produced an invalid Compose configuration for $compose_file"
      rm -f "$staged_file"
      cleanup_staged_compose_migrations
      return 1
    fi
    COMPOSE_MIGRATION_TARGETS+=("$compose_file")
    COMPOSE_MIGRATION_STAGED+=("$staged_file")
  done

  if [ "${#COMPOSE_MIGRATION_TARGETS[@]}" -eq 0 ]; then
    cleanup_staged_compose_migrations
    return 0
  fi

  if ! rollback_dir=$(mktemp -d "${TMPDIR:-/tmp}/sogni-compose-ngx-rollback.XXXXXX"); then
    log_error "Could not create a Compose migration rollback directory."
    cleanup_staged_compose_migrations
    return 1
  fi
  COMPOSE_MIGRATION_ROLLBACK_DIR="$rollback_dir"
  for target in "${COMPOSE_MIGRATION_TARGETS[@]}"; do
    backup="$rollback_dir/$(basename "$target")"
    if ! cp -a "$target" "$backup"; then
      log_error "Could not back up $target before the NGX migration."
      rm -rf "$rollback_dir"
      cleanup_staged_compose_migrations
      return 1
    fi
  done

  COMPOSE_MIGRATION_ACTIVE=true
  trap 'compose_migration_exit $?' EXIT
  trap 'exit 129' HUP
  trap 'exit 130' INT TERM
  trap 'exit 131' QUIT
  trap 'exit 141' PIPE

  for ((index=0; index<${#COMPOSE_MIGRATION_TARGETS[@]}; index++)); do
    target="${COMPOSE_MIGRATION_TARGETS[$index]}"
    staged_file="${COMPOSE_MIGRATION_STAGED[$index]}"
    if ! mv -f "$staged_file" "$target"; then
      log_error "Failed to install the NGX migration for $target"
      rollback_active_compose_migration
      cleanup_staged_compose_migrations
      trap - EXIT HUP INT QUIT PIPE TERM
      if [ "$COMPOSE_MIGRATION_ROLLBACK_FAILED" = true ]; then
        log_error "Compose rollback was incomplete. Restore the affected Compose files from $rollback_dir before starting workers."
      else
        rm -rf "$rollback_dir"
      fi
      return 1
    fi
    COMPOSE_MIGRATION_APPLIED+=("$target")
    log_success "Added the NGX driver capability to $(basename "$target")"
  done

  COMPOSE_MIGRATION_ACTIVE=false
  COMPOSE_MIGRATION_STAGED=()
  trap - EXIT HUP INT QUIT PIPE TERM
  rm -rf "$rollback_dir"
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
    worker-restart.sh
    worker-start.sh
    worker-stop.sh
    worker-uninstall.sh
    worker-update-checker.sh
  )
  local -a managed_scripts=(
    check-installer-update.sh
    worker-compose.sh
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
  # replace an existing installation's Compose file. Narrow, validated managed
  # migrations are applied separately after the installer files are updated.
  if [ -f "$SCRIPT_DIR/docker-compose.yaml" ] || [ -f "$SCRIPT_DIR/docker-compose.yml" ] || \
     [ -f "$SCRIPT_DIR/docker-compose-generated.yml" ] || [ -f "$SCRIPT_DIR/docker-compose-generated.yaml" ]; then
    log_info "Preserving your existing Compose configuration (not installing the template; managed migrations may still apply)"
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

  if ! migrate_existing_compose_ngx; then
    log_error "Installer files were updated, but the managed Compose migration failed."
    return 1
  fi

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

  # This also runs when the installer is already current. That is required for
  # one-release bootstrap compatibility: an older updater installs this script,
  # and the requested re-run then performs the new managed migration.
  if ! migrate_existing_compose_ngx; then
    return 1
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
