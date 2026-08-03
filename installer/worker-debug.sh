#!/bin/bash
# ==============================================================================
# Sogni Comfy Worker - Debug Script (Linux/macOS)
# ==============================================================================
# Shows real-time logs from the worker container.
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

echo "=============================================="
echo "   Sogni Comfy Worker - Debug Logs"
echo "=============================================="
echo ""
echo "Press Ctrl+C to exit log view"
echo ""

worker_compose_init "$COMPOSE_OVERRIDE"
echo "Compose project: $SOGNI_WORKER_COMPOSE_DISPLAY"
echo ""
worker_compose logs -f --tail=100
