#!/bin/bash
# Shared Docker Compose and managed-image helpers for Sogni worker lifecycle
# scripts. Keep Linux lifecycle helpers in this already-managed file: installers
# through 1.0.159 reject new top-level archive files by design, so adding a new
# packaged .sh file would break their automatic update path.

if [ "${SOGNI_WORKER_COMPOSE_SH_LOADED:-0}" = "1" ]; then
  return 0
fi
SOGNI_WORKER_COMPOSE_SH_LOADED=1
WORKER_UPDATE_CHECKER_FROZEN_PIDS=()

worker_compose_error() {
  echo "[ERROR] $*" >&2
}

# ------------------------------------------------------------------------------
# Managed Comfy worker image selection
# ------------------------------------------------------------------------------
# Only the two Sogni-managed `latest` references are rewritten. Custom images
# and version-pinned releases are always preserved. sogni/comfy-worker-cu13 is
# built for every release, so eligible x86 Ada/Blackwell hosts on R580+ are
# selected onto it; reconciliation is bidirectional, so a host that stops
# qualifying (driver downgrade, hardware swap, ARM/Grace) migrates back to the
# universal CUDA 12.8 image on its next lifecycle update. Grace Blackwell
# systems use the separate ARM64/Spark image.
SOGNI_WORKER_IMAGE_SELECTOR_SH_LOADED=1
SOGNI_COMFY_WORKER_IMAGE="sogni/comfy-worker:latest"
SOGNI_COMFY_WORKER_CUDA13_IMAGE="sogni/comfy-worker-cu13:latest"
SOGNI_CUDA13_MIN_DRIVER_MAJOR=580

sogni_worker_image_selector_log() {
  echo "[INFO] $*" >&2
}

sogni_worker_image_selector_warn() {
  echo "[WARN] $*" >&2
}

sogni_worker_image_is_auto_managed() {
  case "${1:-}" in
    "$SOGNI_COMFY_WORKER_IMAGE"|"$SOGNI_COMFY_WORKER_CUDA13_IMAGE") return 0 ;;
    *) return 1 ;;
  esac
}

sogni_worker_host_supports_cuda13_image() {
  local host_arch
  host_arch="$(uname -m 2>/dev/null || true)"
  case "${host_arch,,}" in
    x86_64|amd64) return 0 ;;
    *)
      sogni_worker_image_selector_warn "Host architecture '${host_arch:-unknown}' cannot run the x86-64 CUDA 13 image. Keeping the standard image."
      return 1
      ;;
  esac
}

sogni_worker_gpu_supports_cuda13_image() {
  local gpu_name="${1:-}"

  shopt -s nocasematch
  # GB-prefixed products pair Blackwell GPUs with Grace ARM CPUs. They require
  # the separate ARM64 Spark/Grace image even when the name also says Blackwell.
  if [[ "$gpu_name" =~ (^|[[:space:]])GB[0-9]+([[:space:]]|$) ]] || \
     [[ "$gpu_name" =~ Grace[[:space:]]+Blackwell ]] || \
     [[ "$gpu_name" =~ DGX[[:space:]]+Spark ]]; then
    shopt -u nocasematch
    return 1
  fi

  if [[ "$gpu_name" =~ RTX[[:space:]]+4090([[:space:]]|$) ]] || \
     [[ "$gpu_name" =~ GeForce[[:space:]]+RTX[[:space:]]+50[0-9][0-9]([[:space:]]|$) ]] || \
     [[ "$gpu_name" =~ Blackwell ]] || \
     [[ "$gpu_name" =~ (^|[[:space:]])B(100|200|300)([[:space:]]|$) ]]; then
    shopt -u nocasematch
    return 0
  fi
  shopt -u nocasematch
  return 1
}

# Prints only the selected image on stdout. Diagnostics go to stderr so callers
# may safely capture the result.
sogni_worker_recommended_image() {
  local inventory line gpu_name driver_version driver_major
  local gpu_count=0

  if ! sogni_worker_host_supports_cuda13_image; then
    printf '%s\n' "$SOGNI_COMFY_WORKER_IMAGE"
    return 0
  fi

  if ! command -v nvidia-smi >/dev/null 2>&1; then
    sogni_worker_image_selector_warn "nvidia-smi is unavailable; keeping the standard Comfy worker image."
    printf '%s\n' "$SOGNI_COMFY_WORKER_IMAGE"
    return 0
  fi

  inventory="$(nvidia-smi --query-gpu=name,driver_version --format=csv,noheader 2>/dev/null || true)"
  if [ -z "$inventory" ]; then
    sogni_worker_image_selector_warn "Could not read the NVIDIA GPU/driver inventory; keeping the standard Comfy worker image."
    printf '%s\n' "$SOGNI_COMFY_WORKER_IMAGE"
    return 0
  fi

  while IFS= read -r line; do
    [ -n "$line" ] || continue
    gpu_name="${line%,*}"
    driver_version="${line##*,}"
    gpu_name="$(printf '%s' "$gpu_name" | sed 's/^[[:space:]]*//;s/[[:space:]]*$//')"
    driver_version="$(printf '%s' "$driver_version" | sed 's/^[[:space:]]*//;s/[[:space:]]*$//')"
    driver_major="${driver_version%%.*}"
    gpu_count=$((gpu_count + 1))

    if ! [[ "$driver_major" =~ ^[0-9]+$ ]] || [ "$driver_major" -lt "$SOGNI_CUDA13_MIN_DRIVER_MAJOR" ]; then
      sogni_worker_image_selector_warn "GPU '$gpu_name' uses driver ${driver_version:-unknown}; R580 or newer is required for the CUDA 13 image. Keeping the standard image."
      printf '%s\n' "$SOGNI_COMFY_WORKER_IMAGE"
      return 0
    fi
    if ! sogni_worker_gpu_supports_cuda13_image "$gpu_name"; then
      sogni_worker_image_selector_warn "GPU '$gpu_name' is not in the CUDA 13 optimized Comfy worker hardware set. Keeping the standard image."
      printf '%s\n' "$SOGNI_COMFY_WORKER_IMAGE"
      return 0
    fi
  done <<< "$inventory"

  if [ "$gpu_count" -eq 0 ]; then
    sogni_worker_image_selector_warn "No NVIDIA GPUs were reported; keeping the standard Comfy worker image."
    printf '%s\n' "$SOGNI_COMFY_WORKER_IMAGE"
    return 0
  fi

  sogni_worker_image_selector_log "Detected R580+ on compatible x86 Ada/Blackwell GPU hardware; selecting the CUDA 13 Comfy worker image."
  printf '%s\n' "$SOGNI_COMFY_WORKER_CUDA13_IMAGE"
}

sogni_worker_rewrite_managed_images() {
  local source_file="$1"
  local destination_file="$2"
  local target_image="$3"

  awk -v target="$target_image" '
    function ltrim(value) { sub(/^[[:space:]]+/, "", value); return value }
    function rtrim(value) { sub(/[[:space:]]+$/, "", value); return value }
    {
      line=$0
      if (match(line, /^[[:space:]]*image:[[:space:]]*/)) {
        prefix=substr(line, 1, RLENGTH)
        remainder=substr(line, RLENGTH + 1)
        suffix=""
        if (match(remainder, /[[:space:]]+#[^#]*$/)) {
          suffix=substr(remainder, RSTART)
          remainder=substr(remainder, 1, RSTART - 1)
        }
        remainder=rtrim(ltrim(remainder))
        quote=""
        if (length(remainder) >= 2) {
          first=substr(remainder, 1, 1)
          last=substr(remainder, length(remainder), 1)
          if ((first == "\"" || first == sprintf("%c", 39)) && last == first) {
            quote=first
            remainder=substr(remainder, 2, length(remainder) - 2)
          }
        }
        if (remainder == "sogni/comfy-worker:latest" || remainder == "sogni/comfy-worker-cu13:latest") {
          print prefix quote target quote suffix
          next
        }
      }
      print line
    }
  ' "$source_file" > "$destination_file"
}

# Reconcile a concrete Compose file. The replacement is staged, parsed by
# Docker Compose with the installation directory as its project root, and only
# then moved into place.
sogni_worker_reconcile_compose_image() {
  local compose_file="${1:-}"
  local target_image="${2:-}"
  local compose_dir staged_file

  if [ -z "$compose_file" ] || [ ! -f "$compose_file" ]; then
    sogni_worker_image_selector_warn "Compose file is unavailable; worker image selection was not changed."
    return 1
  fi
  if [ -z "$target_image" ]; then
    target_image="$(sogni_worker_recommended_image)"
  fi
  if ! sogni_worker_image_is_auto_managed "$target_image"; then
    sogni_worker_image_selector_warn "Refusing unsupported automatic worker image: $target_image"
    return 1
  fi

  compose_dir="$(cd "$(dirname "$compose_file")" && pwd -P)"
  compose_file="$compose_dir/$(basename "$compose_file")"
  staged_file="$(mktemp "$compose_dir/.sogni-compose-image.XXXXXX")" || return 1
  if ! sogni_worker_rewrite_managed_images "$compose_file" "$staged_file" "$target_image"; then
    rm -f "$staged_file"
    return 1
  fi

  if cmp -s "$compose_file" "$staged_file"; then
    rm -f "$staged_file"
    return 0
  fi
  if ! docker compose --project-directory "$compose_dir" -f "$staged_file" config >/dev/null 2>&1; then
    sogni_worker_image_selector_warn "The staged Compose image update did not validate; the existing configuration was preserved."
    rm -f "$staged_file"
    return 1
  fi
  if ! chmod --reference="$compose_file" "$staged_file" 2>/dev/null; then
    chmod 644 "$staged_file" 2>/dev/null || true
  fi
  if ! mv -f "$staged_file" "$compose_file"; then
    rm -f "$staged_file"
    return 1
  fi
  sogni_worker_image_selector_log "Updated $(basename "$compose_file") to $target_image."
}

worker_compose_init() {
  local requested_file="${1:-}"
  local installer_dir
  local -a generated_files=()
  local -a standard_files=()

  installer_dir="${SOGNI_INSTALLER_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)}"
  SOGNI_INSTALLER_DIR="$installer_dir"

  if [ -n "$requested_file" ]; then
    if [[ "$requested_file" != /* ]]; then
      requested_file="$installer_dir/$requested_file"
    fi
    if [ ! -f "$requested_file" ]; then
      worker_compose_error "Compose file not found: $requested_file"
      return 1
    fi
    SOGNI_WORKER_COMPOSE_FILE="$requested_file"
  elif [ -n "${SOGNI_WORKER_COMPOSE_FILE:-}" ]; then
    if [[ "$SOGNI_WORKER_COMPOSE_FILE" != /* ]]; then
      SOGNI_WORKER_COMPOSE_FILE="$installer_dir/$SOGNI_WORKER_COMPOSE_FILE"
    fi
    if [ ! -f "$SOGNI_WORKER_COMPOSE_FILE" ]; then
      worker_compose_error "Compose file not found: $SOGNI_WORKER_COMPOSE_FILE"
      return 1
    fi
  elif [ -n "${COMPOSE_FILE:-}" ]; then
    # Preserve Docker Compose's native COMPOSE_FILE behavior for existing custom
    # installations, including projects that merge multiple Compose files.
    SOGNI_WORKER_COMPOSE_DISPLAY="$COMPOSE_FILE"
    SOGNI_WORKER_COMPOSE_FILE=""
    WORKER_COMPOSE=(docker compose --project-directory "$installer_dir")
    export SOGNI_INSTALLER_DIR SOGNI_WORKER_COMPOSE_FILE SOGNI_WORKER_COMPOSE_DISPLAY COMPOSE_FILE
    return 0
  else
    [ -f "$installer_dir/docker-compose-generated.yml" ] && generated_files+=("$installer_dir/docker-compose-generated.yml")
    [ -f "$installer_dir/docker-compose-generated.yaml" ] && generated_files+=("$installer_dir/docker-compose-generated.yaml")

    if [ "${#generated_files[@]}" -gt 1 ]; then
      worker_compose_error "Both docker-compose-generated.yml and docker-compose-generated.yaml exist."
      worker_compose_error "Remove the stale file or pass --compose-file explicitly."
      return 1
    fi

    if [ "${#generated_files[@]}" -eq 1 ]; then
      SOGNI_WORKER_COMPOSE_FILE="${generated_files[0]}"
    else
      [ -f "$installer_dir/docker-compose.yaml" ] && standard_files+=("$installer_dir/docker-compose.yaml")
      [ -f "$installer_dir/docker-compose.yml" ] && standard_files+=("$installer_dir/docker-compose.yml")

      if [ "${#standard_files[@]}" -gt 1 ]; then
        worker_compose_error "Both docker-compose.yaml and docker-compose.yml exist."
        worker_compose_error "Remove the stale file or pass --compose-file explicitly."
        return 1
      fi
      if [ "${#standard_files[@]}" -eq 0 ]; then
        worker_compose_error "No worker Compose file found in $installer_dir."
        worker_compose_error "Run worker-install or worker-generator first."
        return 1
      fi
      SOGNI_WORKER_COMPOSE_FILE="${standard_files[0]}"
    fi
  fi

  WORKER_COMPOSE=(docker compose --project-directory "$installer_dir" -f "$SOGNI_WORKER_COMPOSE_FILE")
  SOGNI_WORKER_COMPOSE_DISPLAY="$SOGNI_WORKER_COMPOSE_FILE"
  export SOGNI_INSTALLER_DIR SOGNI_WORKER_COMPOSE_FILE SOGNI_WORKER_COMPOSE_DISPLAY
}

worker_compose() {
  "${WORKER_COMPOSE[@]}" "$@"
}

worker_update_checker_pid_matches() {
  local pid="${1:-}"
  local expected_dir expected_script process_cwd process_exe script_arg arg
  local -a process_argv=()

  [[ "$pid" =~ ^[0-9]+$ ]] || return 1
  [ -r "/proc/$pid/cmdline" ] || return 1
  process_exe="$(readlink -f "/proc/$pid/exe" 2>/dev/null || true)"
  [ "${process_exe##*/}" = "bash" ] || return 1

  while IFS= read -r -d '' arg; do
    process_argv+=("$arg")
  done < "/proc/$pid/cmdline"
  [ "${#process_argv[@]}" -ge 2 ] || return 1

  expected_dir="$(cd "$SOGNI_INSTALLER_DIR" 2>/dev/null && pwd -P)" || return 1
  expected_script="$expected_dir/worker-update-checker.sh"
  script_arg="${process_argv[1]}"

  if [[ "$script_arg" = /* ]]; then
    [ "$(readlink -f "$script_arg" 2>/dev/null || true)" = "$expected_script" ]
    return
  fi

  # Installers before 1.0.152 launched the checker as
  # `bash ./worker-update-checker.sh`. Accept that legacy spelling only when
  # the kernel confirms the process is running from this exact installer.
  process_cwd="$(readlink -f "/proc/$pid/cwd" 2>/dev/null || true)"
  [ "$process_cwd" = "$expected_dir" ] && \
    { [ "$script_arg" = "./worker-update-checker.sh" ] || [ "$script_arg" = "worker-update-checker.sh" ]; }
}

# List every exact update-checker process owned by this installer. State files
# are deliberately not consulted: they can be stale, missing, or split between
# duplicate legacy processes.
worker_update_checker_find_pids() {
  local proc_path pid

  [ -d /proc/self ] || return 1
  for proc_path in /proc/[0-9]*; do
    pid="${proc_path##*/}"
    if worker_update_checker_pid_matches "$pid"; then
      printf '%s\n' "$pid"
    fi
  done
}

worker_update_checker_require_primitives() {
  if [ ! -d /proc/self ]; then
    worker_compose_error "Exact update-checker process verification requires Linux /proc."
    return 1
  fi
  if ! command -v flock >/dev/null 2>&1; then
    worker_compose_error "Update-checker lifecycle locking requires flock (util-linux)."
    return 1
  fi
}

worker_update_checker_guard_path() {
  printf '%s/.worker-update-checker.guard\n' "$SOGNI_INSTALLER_DIR"
}

worker_update_checker_guard_try_acquire() {
  local guard_file

  if [[ "${WORKER_UPDATE_CHECKER_GUARD_FD:-}" =~ ^[0-9]+$ ]]; then
    return 0
  fi
  guard_file="$(worker_update_checker_guard_path)"
  exec {WORKER_UPDATE_CHECKER_GUARD_FD}<>"$guard_file"
  if flock -n "$WORKER_UPDATE_CHECKER_GUARD_FD"; then
    return 0
  fi
  exec {WORKER_UPDATE_CHECKER_GUARD_FD}>&-
  WORKER_UPDATE_CHECKER_GUARD_FD=""
  return 1
}

worker_update_checker_guard_release() {
  if [[ "${WORKER_UPDATE_CHECKER_GUARD_FD:-}" =~ ^[0-9]+$ ]]; then
    flock -u "$WORKER_UPDATE_CHECKER_GUARD_FD" 2>/dev/null || true
    exec {WORKER_UPDATE_CHECKER_GUARD_FD}>&-
    WORKER_UPDATE_CHECKER_GUARD_FD=""
  fi
}

worker_update_checker_guard_is_locked() {
  local guard_file probe_fd

  guard_file="$(worker_update_checker_guard_path)"
  exec {probe_fd}<>"$guard_file"
  if flock -n "$probe_fd"; then
    flock -u "$probe_fd" 2>/dev/null || true
    exec {probe_fd}>&-
    return 1
  fi
  exec {probe_fd}>&-
  return 0
}

worker_update_checker_pid_owns_guard() {
  local expected_pid="$1"
  local expected_guard fd_path fd_number fd_target

  worker_update_checker_pid_matches "$expected_pid" || return 1
  expected_guard="$(readlink -f "$(worker_update_checker_guard_path)" 2>/dev/null || true)"
  [ -n "$expected_guard" ] || return 1
  for fd_path in "/proc/$expected_pid/fd/"[0-9]*; do
    [ -e "$fd_path" ] || continue
    fd_target="$(readlink -f "$fd_path" 2>/dev/null || true)"
    [ "$fd_target" = "$expected_guard" ] || continue
    fd_number="${fd_path##*/}"
    if grep -Eq '^lock:.*FLOCK[[:space:]]+ADVISORY[[:space:]]+WRITE' \
      "/proc/$expected_pid/fdinfo/$fd_number" 2>/dev/null; then
      return 0
    fi
  done
  return 1
}

worker_update_checker_atomic_write_pid() {
  local destination="$1"
  local pid="$2"
  local file_umask="${3:-077}"
  local temporary="${destination}.tmp.${pid}.${RANDOM}.${RANDOM}"

  # noclobber prevents a pre-created symlink from redirecting this host write;
  # mv then replaces the destination entry itself rather than following it.
  (set -o noclobber; umask "$file_umask"; printf '%s\n' "$pid" > "$temporary") || return 1
  mv -f "$temporary" "$destination"
}

worker_update_checker_ownership_matches() {
  local expected_pid="$1"
  local pid_file="$SOGNI_INSTALLER_DIR/.worker-update-checker.pid"
  local lock_file="$SOGNI_INSTALLER_DIR/.update-checker.lock"
  local -a checker_pids=()

  worker_update_checker_pid_matches "$expected_pid" || return 1
  [ "$(cat "$pid_file" 2>/dev/null || true)" = "$expected_pid" ] || return 1
  [ "$(cat "$lock_file" 2>/dev/null || true)" = "$expected_pid" ] || return 1
  worker_update_checker_pid_owns_guard "$expected_pid" || return 1
  worker_update_checker_guard_is_locked || return 1
  mapfile -t checker_pids < <(worker_update_checker_find_pids)
  [ "${#checker_pids[@]}" -eq 1 ] && [ "${checker_pids[0]}" = "$expected_pid" ]
}

worker_update_checker_resume_frozen() {
  local checker_pid

  for checker_pid in "${WORKER_UPDATE_CHECKER_FROZEN_PIDS[@]}"; do
    if worker_update_checker_pid_matches "$checker_pid"; then
      kill -CONT "$checker_pid" 2>/dev/null || true
    fi
  done
  WORKER_UPDATE_CHECKER_FROZEN_PIDS=()
}

worker_update_checker_child_is_active() {
  local checker_pid="$1"
  local child_pid="$2"
  local child_command child_parent child_state

  [[ "$child_pid" =~ ^[0-9]+$ ]] || return 1
  child_parent="$(ps -p "$child_pid" -o ppid= 2>/dev/null | tr -d '[:space:]')"
  [ "$child_parent" = "$checker_pid" ] || return 1
  child_state="$(ps -p "$child_pid" -o stat= 2>/dev/null | tr -d '[:space:]')"
  [[ "$child_state" == Z* ]] && return 1
  child_command="$(ps -p "$child_pid" -o comm= 2>/dev/null | tr -d '[:space:]')"
  [ "$child_command" != "sleep" ]
}

worker_update_checker_group_stop() {
  local timeout_seconds="${SOGNI_UPDATE_CHECKER_STOP_TIMEOUT:-300}"
  local max_attempts wait_attempt=0 all_idle checker_pid child_pid child_command child_parent
  local -a checker_pids=("$@")
  local -a frozen_pids=()
  local -a child_pids=()

  [[ "$timeout_seconds" =~ ^[0-9]+$ ]] || {
    worker_compose_error "SOGNI_UPDATE_CHECKER_STOP_TIMEOUT must be a non-negative integer."
    return 1
  }
  max_attempts=$((timeout_seconds * 10))
  WORKER_UPDATE_CHECKER_FROZEN_PIDS=()

  # Freeze every exact checker before inspecting its children. Docker children
  # already in flight continue normally, but no checker can launch new work.
  for checker_pid in "${checker_pids[@]}"; do
    worker_update_checker_pid_matches "$checker_pid" || continue
    # Register before SIGSTOP so an asynchronous EXIT trap can never miss a
    # process in the tiny interval between pausing it and recording ownership.
    frozen_pids+=("$checker_pid")
    WORKER_UPDATE_CHECKER_FROZEN_PIDS+=("$checker_pid")
    if ! kill -STOP "$checker_pid" 2>/dev/null; then
      if worker_update_checker_pid_matches "$checker_pid"; then
        worker_compose_error "Could not pause update checker $checker_pid; worker containers were left unchanged."
        worker_update_checker_resume_frozen
        return 1
      fi
      continue
    fi
  done

  while true; do
    all_idle=true
    for checker_pid in "${frozen_pids[@]}"; do
      worker_update_checker_pid_matches "$checker_pid" || continue
      mapfile -t child_pids < <(pgrep -P "$checker_pid" 2>/dev/null || true)
      for child_pid in "${child_pids[@]}"; do
        if worker_update_checker_child_is_active "$checker_pid" "$child_pid"; then
          all_idle=false
          break
        fi
      done
      [ "$all_idle" = true ] || break
    done
    [ "$all_idle" = true ] && break
    if [ "$wait_attempt" -ge "$max_attempts" ]; then
      worker_update_checker_resume_frozen
      worker_compose_error "Timed out waiting for the update checker's active operation; it was resumed unchanged."
      return 1
    fi
    [ "$wait_attempt" -ne 0 ] || echo "Waiting for the background update checker's active operation to finish..."
    sleep 0.1
    wait_attempt=$((wait_attempt + 1))
  done

  for checker_pid in "${frozen_pids[@]}"; do
    worker_update_checker_pid_matches "$checker_pid" || continue
    echo "Stopping background update checker (pid $checker_pid)..."
    mapfile -t child_pids < <(pgrep -P "$checker_pid" 2>/dev/null || true)
    for child_pid in "${child_pids[@]}"; do
      child_parent="$(ps -p "$child_pid" -o ppid= 2>/dev/null | tr -d '[:space:]')"
      child_command="$(ps -p "$child_pid" -o comm= 2>/dev/null | tr -d '[:space:]')"
      if [ "$child_parent" = "$checker_pid" ] && [ "$child_command" = "sleep" ]; then
        kill -KILL "$child_pid" 2>/dev/null || true
      fi
    done
    if worker_update_checker_pid_matches "$checker_pid"; then
      kill -TERM "$checker_pid" 2>/dev/null || true
      kill -CONT "$checker_pid" 2>/dev/null || true
    fi
  done

  for _ in {1..50}; do
    all_idle=true
    for checker_pid in "${frozen_pids[@]}"; do
      if worker_update_checker_pid_matches "$checker_pid"; then
        all_idle=false
        break
      fi
    done
    [ "$all_idle" = true ] && break
    sleep 0.1
  done

  for checker_pid in "${frozen_pids[@]}"; do
    worker_update_checker_pid_matches "$checker_pid" || continue
    kill -STOP "$checker_pid" 2>/dev/null || true
    worker_update_checker_pid_matches "$checker_pid" || continue
    mapfile -t child_pids < <(pgrep -P "$checker_pid" 2>/dev/null || true)
    for child_pid in "${child_pids[@]}"; do
      if worker_update_checker_child_is_active "$checker_pid" "$child_pid"; then
        worker_update_checker_resume_frozen
        worker_compose_error "Update checker $checker_pid started an active child while stopping; refusing to force-kill it."
        return 1
      fi
      child_parent="$(ps -p "$child_pid" -o ppid= 2>/dev/null | tr -d '[:space:]')"
      child_command="$(ps -p "$child_pid" -o comm= 2>/dev/null | tr -d '[:space:]')"
      if [ "$child_parent" = "$checker_pid" ] && [ "$child_command" = "sleep" ]; then
        kill -KILL "$child_pid" 2>/dev/null || true
      fi
    done
    echo "[WARN] Background update checker did not stop gracefully; terminating the exact checker process." >&2
    kill -KILL "$checker_pid" 2>/dev/null || true
  done

  for _ in {1..20}; do
    all_idle=true
    for checker_pid in "${frozen_pids[@]}"; do
      if worker_update_checker_pid_matches "$checker_pid"; then all_idle=false; break; fi
    done
    if [ "$all_idle" = true ]; then
      WORKER_UPDATE_CHECKER_FROZEN_PIDS=()
      return 0
    fi
    sleep 0.1
  done
  worker_compose_error "An exact background update checker is still running; worker containers were left unchanged."
  worker_update_checker_resume_frozen
  return 1
}

# Stop every background update checker owned by this installer directory and
# retain the singleton guard for the caller's Compose mutation.
#
# Lifecycle commands must quiesce the checker before they mutate the Compose
# project. Otherwise a manual recreate changes the checker's lifecycle
# fingerprint and both processes can enter `docker compose up` concurrently.
# Keep the identity checks here shared by start and stop so neither command can
# signal an unrelated process based on a stale PID file.
worker_update_checker_stop() {
  local pid_file="$SOGNI_INSTALLER_DIR/.worker-update-checker.pid"
  local lock_file="$SOGNI_INSTALLER_DIR/.update-checker.lock"
  local guard_attempts="${SOGNI_UPDATE_CHECKER_GUARD_ATTEMPTS:-300}"
  local attempt=0
  local pid_file_value lock_file_value
  local -a checker_pids=()

  WORKER_UPDATE_CHECKER_WAS_RUNNING=false
  WORKER_UPDATE_CHECKER_WAS_STOPPED=false
  worker_update_checker_require_primitives || return 1
  [[ "$guard_attempts" =~ ^[1-9][0-9]*$ ]] || {
    worker_compose_error "SOGNI_UPDATE_CHECKER_GUARD_ATTEMPTS must be a positive integer."
    return 1
  }
  while [ "$attempt" -lt "$guard_attempts" ]; do
    mapfile -t checker_pids < <(worker_update_checker_find_pids)
    if [ "${#checker_pids[@]}" -gt 0 ]; then
      WORKER_UPDATE_CHECKER_WAS_RUNNING=true
      worker_update_checker_group_stop "${checker_pids[@]}" || return 1
      WORKER_UPDATE_CHECKER_WAS_STOPPED=true
    fi

    if worker_update_checker_guard_try_acquire; then
      mapfile -t checker_pids < <(worker_update_checker_find_pids)
      if [ "${#checker_pids[@]}" -eq 0 ]; then
        pid_file_value="$(cat "$pid_file" 2>/dev/null || true)"
        lock_file_value="$(cat "$lock_file" 2>/dev/null || true)"
        if [ -n "$pid_file_value" ] || [ -n "$lock_file_value" ]; then
          echo "[WARN] Cleaning stale update-checker state files." >&2
        fi
        rm -f "$pid_file" "$lock_file"
        return 0
      fi
      worker_update_checker_guard_release
    fi
    sleep 0.1
    attempt=$((attempt + 1))
  done

  worker_compose_error "Could not acquire exclusive update-checker lifecycle ownership; worker containers were left unchanged."
  return 1
}

worker_compose_services() {
  worker_compose config --services | while IFS= read -r service; do
    [ "$service" = "update_checker" ] || printf '%s\n' "$service"
  done
}

# Resolve the image configured for one service from Docker Compose's normalized
# configuration. The updater must follow this value rather than the image name
# stored on the old container, especially when migrating between repositories.
worker_compose_service_image() {
  local expected_service="${1:-}"

  [ -n "$expected_service" ] || return 1
  worker_compose config | awk -v expected="$expected_service" '
    /^services:[[:space:]]*$/ { in_services=1; next }
    in_services && /^[^[:space:]]/ { in_services=0 }
    in_services && /^  [^[:space:]][^:]*:[[:space:]]*$/ {
      current=$0
      sub(/^  /, "", current)
      sub(/:[[:space:]]*$/, "", current)
      next
    }
    in_services && current == expected && /^    image:[[:space:]]*/ {
      image=$0
      sub(/^    image:[[:space:]]*/, "", image)
      sub(/[[:space:]]+$/, "", image)
      if ((substr(image, 1, 1) == "\"" && substr(image, length(image), 1) == "\"") ||
          (substr(image, 1, 1) == sprintf("%c", 39) && substr(image, length(image), 1) == sprintf("%c", 39))) {
        image=substr(image, 2, length(image) - 2)
      }
      if (image != "" && !found++) print image
    }
    END { exit found == 1 ? 0 : 1 }
  '
}

worker_compose_has_service() {
  local expected="$1"
  worker_compose config --services | grep -Fxq "$expected"
}

worker_compose_layout() {
  local service
  local worker_count=0

  while IFS= read -r service; do
    if [[ "$service" =~ ^worker[0-9]+$ ]]; then
      worker_count=$((worker_count + 1))
    fi
  done < <(worker_compose_services)

  if [ "$worker_count" -gt 0 ]; then
    printf 'multi-gpu\n'
  else
    printf 'single-gpu\n'
  fi
}

worker_compose_up() {
  local force_recreate="${1:-false}"
  local -a args=(up -d --pull never)

  if [ "$force_recreate" = "true" ]; then
    args+=(--force-recreate)
  fi

  # Older generated files contain an embedded updater which can pull an image
  # but cannot recreate a container onto that image. Scale it to zero and use
  # the installer update checker, which owns the full Compose project.
  if worker_compose_has_service update_checker; then
    args+=(--scale update_checker=0)
  fi

  worker_compose "${args[@]}"
}
