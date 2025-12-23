#!/bin/bash
# Version: 0.1.23
# Date: 2025-12-23
# ==============================================================================
# Sogni Comfy Worker - Stop Script (Linux/macOS)
# ==============================================================================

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


