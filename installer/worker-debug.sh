#!/bin/bash
# ==============================================================================
# Sogni Comfy Worker - Debug Script (Linux/macOS)
# ==============================================================================
# Shows real-time logs from the worker container.
# ==============================================================================

echo "=============================================="
echo "   Sogni Comfy Worker - Debug Logs"
echo "=============================================="
echo ""
echo "Press Ctrl+C to exit log view"
echo ""

docker compose logs -f --tail=100


