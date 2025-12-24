#!/bin/bash
# Version: 0.1.39
# Date: 2025-12-23
# ==============================================================================
# Sogni Comfy Worker - Uninstall Script (Linux/macOS)
# ==============================================================================

echo ""
echo "=============================================="
echo "   Sogni Comfy Worker Uninstaller"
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
docker images | grep "sogni/comfy-worker" | awk '{print $3}' | xargs docker rmi -f 2>/dev/null || true

echo ""
echo "[SUCCESS] Sogni Comfy Worker has been uninstalled."
echo ""
echo "Your data has been preserved in:"
echo "  - ./comfy-data (configuration and cache)"
echo "  - ./comfy-data-models (downloaded models)"
echo ""
echo "To completely remove all data, delete these directories manually."
echo ""
echo "To reinstall: ./worker-install.sh"
echo ""


