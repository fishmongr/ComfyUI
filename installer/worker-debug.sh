#!/bin/bash
# ==============================================================================
# Sogni Comfy Worker - Debug Script (Linux/macOS)
# ==============================================================================
# Shows real-time logs from the worker container.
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

echo "=============================================="
echo "   Sogni Comfy Worker - Debug Logs"
echo "=============================================="
echo ""
echo "Press Ctrl+C to exit log view"
echo ""

docker compose logs -f --tail=100
