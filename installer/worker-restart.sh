#!/bin/bash
# ==============================================================================
# Sogni Fast Worker - Restart Script (Linux)
# ==============================================================================
set -Eeuo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

echo "Restarting Sogni worker project..."
# worker-start performs every credential, Compose, Docker, and GPU preflight
# before Compose replaces a running container. This avoids taking a healthy
# project offline first and preserves the existing project network.
exec bash "$SCRIPT_DIR/worker-start.sh" --force-recreate "$@"
