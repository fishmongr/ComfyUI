#!/bin/bash
# ==============================================================================
# Sogni Comfy Worker - Stop Script (Linux/macOS)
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
  if [ -x "$SCRIPT_DIR/check-installer-update.sh" ]; then
    "$SCRIPT_DIR/check-installer-update.sh"
    UPDATE_EXIT_CODE=$?
    if [ $UPDATE_EXIT_CODE -eq 2 ]; then
      exit 0
    fi
  fi
fi

echo "Stopping Sogni Comfy Worker..."

docker compose down

if [ $? -eq 0 ]; then
    echo "[SUCCESS] Sogni Comfy Worker stopped."
else
    echo "[WARN] Some containers may still be running. Check with: docker ps"
fi

# Kill update checker if running
pkill -f "worker-update-checker.sh" 2>/dev/null || true

echo ""
echo "To restart: ./worker-start.sh"
echo ""


