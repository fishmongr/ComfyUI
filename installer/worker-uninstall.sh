#!/bin/bash
# ==============================================================================
# Sogni Comfy Worker - Uninstall Script (Linux/macOS)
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

echo ""
echo "=============================================="
echo "   Sogni Fast Worker Uninstaller"
echo "=============================================="
echo ""

echo "This will:"
echo "  - Stop all Sogni Docker containers"
echo "  - Remove Sogni Docker images"
echo ""
echo "Your data and models in ./comfy-data and ./comfy-data-models will be preserved."
echo ""

read -p "Are you sure you want to uninstall? (Y/N): " CONFIRM
if [[ ! "$CONFIRM" =~ ^[Yy]$ ]]; then
    echo "Uninstall cancelled."
    exit 0
fi

echo ""
echo "Stopping containers..."
docker compose down 2>/dev/null || true

echo "Removing Docker images..."
docker images | grep -E "sogni/(comfy-worker|sogni-flux-worker|sogni-stable-diffusion-worker|sogni-llm-worker)" | awk '{print $3}' | xargs docker rmi -f 2>/dev/null || true

echo ""
echo "[SUCCESS] Sogni Fast Worker has been uninstalled."
echo ""
echo "Your data has been preserved in:"
echo "  - ./comfy-data (configuration and cache)"
echo "  - ./comfy-data-models (downloaded models)"
echo ""
echo "To completely remove all data, delete these directories manually."
echo ""
echo "To reinstall: ./worker-install.sh"
echo ""
