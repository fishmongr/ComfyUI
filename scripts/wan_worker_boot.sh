#!/usr/bin/env bash

set -euo pipefail

COMFY_BIN="${COMFY_BIN:-python}"
COMFY_HOST="${COMFY_HOST:-0.0.0.0}"
COMFY_PORT="${COMFY_PORT:-8188}"
COMFY_EXTRA_ARGS="${COMFY_EXTRA_ARGS:-}"
WAN_CLIENT_ID="${WAN_CLIENT_ID:-wan-fast-worker}"
WAN_WORKFLOW_GROUP="${WAN_WORKFLOW_GROUP:-all}"
WAN_DOWNLOAD_SCRIPT="${WAN_DOWNLOAD_SCRIPT:-scripts/download_models.py}"
WAN_SUPERVISOR_ENTRY="${WAN_SUPERVISOR_ENTRY:-worker/dist/wan2.2/index.js}"
WAN_MODELS_DIR="${WAN_MODELS_DIR:-}"
WAN_SKIP_DOWNLOAD="${WAN_SKIP_DOWNLOAD:-0}"
WAN_HEALTH_TIMEOUT="${WAN_HEALTH_TIMEOUT:-300}"
WAN_READY_ENDPOINT="${WAN_READY_ENDPOINT:-/system_stats}"
WAN_PREWARM_HOOK="${WAN_PREWARM_HOOK:-}"

log() {
  printf '[wan-worker][%s] %s\n' "$(date -u '+%Y-%m-%dT%H:%M:%SZ')" "$*" >&2
}

die() {
  log "FATAL: $*"
  exit 1
}

ensure_gpu() {
  if ! command -v nvidia-smi >/dev/null 2>&1; then
    die "nvidia-smi not found; ensure NVIDIA Container Toolkit is configured"
  fi
  log "Validating GPU availability"
  nvidia-smi || die "GPU check failed"
}

download_models() {
  if [[ "${WAN_SKIP_DOWNLOAD}" == "1" ]]; then
    log "WAN_SKIP_DOWNLOAD=1, skipping model sync"
    return
  fi

  local args=( "${WAN_DOWNLOAD_SCRIPT}" "--workflow" "${WAN_WORKFLOW_GROUP}" )
  if [[ -n "${WAN_MODELS_DIR}" ]]; then
    args+=( "--models-dir" "${WAN_MODELS_DIR}" )
  fi

  log "Ensuring Wan 2.2 models for '${WAN_WORKFLOW_GROUP}' workflow"
  "${COMFY_BIN}" "${args[@]}" || die "Model download script failed"
}

start_comfy() {
  log "Starting ComfyUI server on ${COMFY_HOST}:${COMFY_PORT}"
  "${COMFY_BIN}" main.py \
    --listen "${COMFY_HOST}" \
    --port "${COMFY_PORT}" \
    --disable-gui \
    ${COMFY_EXTRA_ARGS} &
  COMFY_PID=$!
  log "ComfyUI PID ${COMFY_PID}"
}

wait_for_comfy() {
  local elapsed=0
  local url="http://127.0.0.1:${COMFY_PORT}${WAN_READY_ENDPOINT}?client_id=${WAN_CLIENT_ID}"

  log "Waiting for ComfyUI readiness (${WAN_HEALTH_TIMEOUT}s timeout)"
  until curl -fsS "${url}" >/dev/null 2>&1; do
    sleep 2
    elapsed=$((elapsed + 2))
    if [[ "${elapsed}" -ge "${WAN_HEALTH_TIMEOUT}" ]]; then
      die "ComfyUI failed to become ready within ${WAN_HEALTH_TIMEOUT}s"
    fi
    if ! kill -0 "${COMFY_PID}" >/dev/null 2>&1; then
      die "ComfyUI process exited unexpectedly"
    fi
  done
  log "ComfyUI is ready"
}

run_prewarm_hook() {
  if [[ -z "${WAN_PREWARM_HOOK}" ]]; then
    return
  fi
  log "Running prewarm hook: ${WAN_PREWARM_HOOK}"
  if ! bash -c "${WAN_PREWARM_HOOK}"; then
    die "Prewarm hook failed"
  fi
}

start_supervisor() {
  if [[ ! -f "${WAN_SUPERVISOR_ENTRY}" ]]; then
    die "Supervisor entry '${WAN_SUPERVISOR_ENTRY}' not found"
  fi
  log "Starting NodeJS supervisor (${WAN_SUPERVISOR_ENTRY})"
  node "${WAN_SUPERVISOR_ENTRY}" &
  SUPERVISOR_PID=$!
  log "Supervisor PID ${SUPERVISOR_PID}"
}

shutdown() {
  local code=$?
  log "Received shutdown signal (code ${code})"
  if [[ -n "${SUPERVISOR_PID:-}" ]] && kill -0 "${SUPERVISOR_PID}" >/dev/null 2>&1; then
    log "Stopping supervisor (${SUPERVISOR_PID})"
    kill "${SUPERVISOR_PID}" 2>/dev/null || true
    wait "${SUPERVISOR_PID}" 2>/dev/null || true
  fi
  if [[ -n "${COMFY_PID:-}" ]] && kill -0 "${COMFY_PID}" >/dev/null 2>&1; then
    log "Stopping ComfyUI (${COMFY_PID})"
    kill "${COMFY_PID}" 2>/dev/null || true
    wait "${COMFY_PID}" 2>/dev/null || true
  fi
  exit "${code}"
}

ensure_gpu
download_models
start_comfy
trap shutdown EXIT INT TERM
wait_for_comfy
run_prewarm_hook
start_supervisor

wait "${SUPERVISOR_PID}"

