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

# Stop the exact host update checker before taking down Compose. Otherwise a
# checker that finishes a pull concurrently could recreate containers while a
# user is intentionally stopping the project.
PID_FILE="$SCRIPT_DIR/.worker-update-checker.pid"
LOCK_FILE="$SCRIPT_DIR/.update-checker.lock"
CHECKER_PID=""
PID_FILE_VALUE="$(cat "$PID_FILE" 2>/dev/null || true)"
LOCK_FILE_VALUE="$(cat "$LOCK_FILE" 2>/dev/null || true)"

if worker_update_checker_pid_matches "$PID_FILE_VALUE"; then
  CHECKER_PID="$PID_FILE_VALUE"
fi
if worker_update_checker_pid_matches "$LOCK_FILE_VALUE"; then
  if [ -n "$CHECKER_PID" ] && [ "$CHECKER_PID" != "$LOCK_FILE_VALUE" ]; then
    echo "[ERROR] PID and lock files identify different live update checkers; refusing to stop ambiguously." >&2
    exit 1
  fi
  CHECKER_PID="$LOCK_FILE_VALUE"
fi

if [ -n "$CHECKER_PID" ]; then
  echo "Stopping background update checker (pid $CHECKER_PID)..."
  if ! kill "$CHECKER_PID" 2>/dev/null && worker_update_checker_pid_matches "$CHECKER_PID"; then
    echo "[ERROR] Could not signal background update checker; worker containers were left running." >&2
    exit 1
  fi
  for _ in {1..50}; do
    worker_update_checker_pid_matches "$CHECKER_PID" || break
    sleep 0.1
  done
  if worker_update_checker_pid_matches "$CHECKER_PID"; then
    echo "[WARN] Background update checker did not stop gracefully; terminating the verified checker process." >&2
    mapfile -t CHECKER_CHILD_PIDS < <(pgrep -P "$CHECKER_PID" 2>/dev/null || true)
    for checker_child_pid in "${CHECKER_CHILD_PIDS[@]}"; do
      kill -KILL "$checker_child_pid" 2>/dev/null || true
    done
    if ! kill -KILL "$CHECKER_PID" 2>/dev/null && worker_update_checker_pid_matches "$CHECKER_PID"; then
      echo "[ERROR] Could not terminate the background update checker; worker containers were left running." >&2
      exit 1
    fi
    for _ in {1..20}; do
      worker_update_checker_pid_matches "$CHECKER_PID" || break
      sleep 0.1
    done
    if worker_update_checker_pid_matches "$CHECKER_PID"; then
      echo "[ERROR] Background update checker is still running; worker containers were left running." >&2
      exit 1
    fi
  fi
elif [ -n "$PID_FILE_VALUE" ] || [ -n "$LOCK_FILE_VALUE" ]; then
  echo "[WARN] Ignoring stale update-checker state files."
fi
rm -f "$PID_FILE" "$LOCK_FILE"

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
