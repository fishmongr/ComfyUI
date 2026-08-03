#!/bin/bash
# Shared Docker Compose project selection for Sogni worker lifecycle scripts.

if [ "${SOGNI_WORKER_COMPOSE_SH_LOADED:-0}" = "1" ]; then
  return 0
fi
SOGNI_WORKER_COMPOSE_SH_LOADED=1

worker_compose_error() {
  echo "[ERROR] $*" >&2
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
  local process_args process_cwd

  [[ "$pid" =~ ^[0-9]+$ ]] || return 1
  kill -0 "$pid" 2>/dev/null || return 1
  process_args="$(ps -p "$pid" -o args= 2>/dev/null || true)"
  if [[ "$process_args" == *"$SOGNI_INSTALLER_DIR/worker-update-checker.sh"* ]]; then
    return 0
  fi

  # Installers before 1.0.152 launched the checker as
  # `bash ./worker-update-checker.sh`. Accept that legacy spelling only when
  # the kernel confirms the process is running from this exact installer.
  process_cwd="$(readlink -f "/proc/$pid/cwd" 2>/dev/null || true)"
  [ "$process_cwd" = "$SOGNI_INSTALLER_DIR" ] && \
    [[ "$process_args" == *"worker-update-checker.sh"* ]]
}

worker_compose_services() {
  worker_compose config --services | while IFS= read -r service; do
    [ "$service" = "update_checker" ] || printf '%s\n' "$service"
  done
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
