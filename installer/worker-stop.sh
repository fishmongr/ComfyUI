#!/bin/bash
# ==============================================================================
# Sogni Comfy Worker - Stop Script (Linux/macOS)
# ==============================================================================

set -Eeuo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

# shellcheck source=worker-compose.sh
source "$SCRIPT_DIR/worker-compose.sh"

COMPOSE_OVERRIDE=""
SKIP_UPDATE_CHECK=false
while [ "$#" -gt 0 ]; do
  case "$1" in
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

worker_compose_init "$COMPOSE_OVERRIDE"
echo "Stopping Sogni worker project: $SOGNI_WORKER_COMPOSE_DISPLAY"

if ! worker_compose config >/dev/null 2>&1; then
  echo "[ERROR] Worker Compose configuration is invalid: $SOGNI_WORKER_COMPOSE_DISPLAY" >&2
  exit 1
fi

worker_stop_lifecycle_cleanup() {
  local status="$?"

  trap - EXIT INT TERM
  worker_update_checker_resume_frozen
  worker_update_checker_guard_release
  exit "$status"
}

# Stop the exact host update checker before taking down Compose. Otherwise a
# checker that finishes a pull concurrently could recreate containers while a
# user is intentionally stopping the project.
trap worker_stop_lifecycle_cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
worker_update_checker_stop

if ! worker_compose down; then
  echo "[ERROR] Failed to stop the Sogni worker project." >&2
  exit 1
fi

if [ -n "$(worker_compose ps -q 2>/dev/null || true)" ]; then
  echo "[ERROR] Some project containers are still present. Check with:" >&2
  echo "  docker compose -f '$SOGNI_WORKER_COMPOSE_DISPLAY' ps" >&2
  exit 1
fi

echo "[SUCCESS] Sogni worker project stopped."

echo ""
echo "To restart: ./worker-start.sh"
echo ""
