#!/bin/bash
# ==============================================================================
# Sogni Fast Worker - Uninstall Script (Linux/WSL)
# ==============================================================================

set -Eeuo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

# shellcheck source=worker-compose.sh
source "$SCRIPT_DIR/worker-compose.sh"

SKIP_UPDATE_CHECK=false
COMPOSE_OVERRIDE=""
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

if [ "$SKIP_UPDATE_CHECK" = false ] && [ -f "$SCRIPT_DIR/check-installer-update.sh" ]; then
  set +e
  bash "$SCRIPT_DIR/check-installer-update.sh"
  UPDATE_EXIT_CODE=$?
  set -e
  if [ "$UPDATE_EXIT_CODE" -eq 2 ]; then
    exit 0
  fi
  if [ "$UPDATE_EXIT_CODE" -ne 0 ]; then
    echo "[WARN] Installer update check failed (exit $UPDATE_EXIT_CODE). Continuing with current version."
  fi
fi

worker_compose_init "$COMPOSE_OVERRIDE"
if ! worker_compose config >/dev/null 2>&1; then
  echo "[ERROR] Worker Compose configuration is invalid: $SOGNI_WORKER_COMPOSE_DISPLAY" >&2
  exit 1
fi

mapfile -t WORKER_IMAGES < <(
  worker_compose config --images |
    grep -E '(^|/)sogni/(comfy-worker|sogni-flux-worker|sogni-stable-diffusion-worker|sogni-llm-worker)(:|$)' |
    sort -u || true
)

echo ""
echo "=============================================="
echo "   Sogni Fast Worker Uninstaller"
echo "=============================================="
echo ""
echo "Compose project: $SOGNI_WORKER_COMPOSE_DISPLAY"
echo ""
echo "This will:"
echo "  - Stop this Sogni Compose project"
echo "  - Stop its managed background update checker"
echo "  - Remove this project's Sogni worker image when it is not used elsewhere"
echo ""
echo "Compose files, credentials, bind-mounted data, inputs, outputs, and models will be preserved."
echo ""

read -r -p "Are you sure you want to uninstall? (Y/N): " CONFIRM
if [[ ! "$CONFIRM" =~ ^[Yy]$ ]]; then
  echo "Uninstall cancelled."
  exit 0
fi

STOP_ARGS=(--skip-update-check)
if [ -n "$COMPOSE_OVERRIDE" ]; then
  STOP_ARGS+=(--compose-file "$COMPOSE_OVERRIDE")
fi
bash "$SCRIPT_DIR/worker-stop.sh" "${STOP_ARGS[@]}"

echo "Removing unshared worker images..."
for worker_image in "${WORKER_IMAGES[@]}"; do
  if docker image rm "$worker_image" >/dev/null 2>&1; then
    echo "  Removed $worker_image"
  else
    echo "  Preserved $worker_image (it may still be used by another container)"
  fi
done

echo ""
echo "[SUCCESS] Sogni Fast Worker has been uninstalled."
echo ""
echo "Your Compose configuration, credentials, data, and models remain in:"
echo "  $SCRIPT_DIR"
echo ""
echo "To reinstall or reuse this configuration: ./worker-install.sh"
echo ""
