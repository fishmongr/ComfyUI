#!/usr/bin/env bash
# ==============================================================================
# ComfyUI Worker Boot Script — macOS / Apple Silicon (PyTorch MPS)
# ==============================================================================
# macOS counterpart of scripts/wan_worker_boot.sh. Run from anywhere; it works
# from the repository root:
#
#   1. creates venv-mac (uv, Python 3.12) and installs requirements + gguf
#   2. clones ComfyUI-GGUF into custom_nodes/ and patches loader.py so the
#      MiniMax H3 GGUF transformer is recognised ("minimax_h3" in IMG_ARCH_LIST)
#   3. starts ComfyUI on 127.0.0.1:${COMFY_PORT} with PyTorch SDPA attention
#   4. waits for /system_stats, then runs the Node supervisor with
#      COMFY_PLATFORM=mps (fp8/nvfp4 -> GGUF/bf16 loader + catalog overrides)
#      and SOGNI_WORKER_NETWORK (default: relaxed)
#
# Worker credentials come from worker/.env (see worker/env.example) or the
# environment: API_KEY, NFT_TOKEN_ID, SOGNI_ENV.
#
# Overrides:
#   COMFY_PORT            ComfyUI port (default 8188)
#   COMFY_EXTRA_ARGS      extra ComfyUI arguments (default empty)
#   SOGNI_WORKER_NETWORK  fast | relaxed (default relaxed)
#   MAC_HEALTH_TIMEOUT    seconds to wait for ComfyUI readiness (default 300)
#   WORKER_DATA_DIR       persistent worker state (default ~/Library/Application Support/sogni-comfy-worker)
# ==============================================================================

set -Eeuo pipefail

# The supervisor reports boot duration from this stamp, so it covers venv
# setup and ComfyUI startup rather than only the Node process's own startup.
export COMFY_BOOT_STARTED_AT_MS="$(($(date +%s) * 1000))"

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
VENV_DIR="${REPO_ROOT}/venv-mac"
PYTHON_BIN="${VENV_DIR}/bin/python"
GGUF_DIR="${REPO_ROOT}/custom_nodes/ComfyUI-GGUF"
GGUF_REPO="https://github.com/city96/ComfyUI-GGUF"
WORKER_DIR="${REPO_ROOT}/worker"
SUPERVISOR_ENTRY="${WORKER_DIR}/dist/worker.js"

COMFY_HOST="127.0.0.1"
COMFY_PORT="${COMFY_PORT:-8188}"
COMFY_EXTRA_ARGS="${COMFY_EXTRA_ARGS:-}"
MAC_HEALTH_TIMEOUT="${MAC_HEALTH_TIMEOUT:-300}"
export WORKER_DATA_DIR="${WORKER_DATA_DIR:-${HOME}/Library/Application Support/sogni-comfy-worker}"
READY_ENDPOINT="/system_stats"

log() {
  printf '[comfy-worker-mac][%s] %s\n' "$(date -u '+%Y-%m-%dT%H:%M:%SZ')" "$*" >&2
}

die() {
  log "FATAL: $*"
  exit 1
}

require_tool() {
  command -v "$1" >/dev/null 2>&1 || die "$1 not found; $2"
}

# ==============================================================================
# Host checks
# ==============================================================================
ensure_host() {
  [[ "$(uname -s)" == "Darwin" ]] || die "this script is for macOS; use scripts/wan_worker_boot.sh on Linux"
  [[ "$(uname -m)" == "arm64" ]] || die "Apple Silicon (arm64) is required for the MPS worker; found $(uname -m)"
  require_tool uv "install it with: curl -LsSf https://astral.sh/uv/install.sh | sh"
  require_tool node "install Node.js >= 20.19 (https://nodejs.org)"
  require_tool git "install the Xcode command line tools: xcode-select --install"
  require_tool curl "curl is part of macOS; check your PATH"

  local chip mem_gb
  chip="$(sysctl -n machdep.cpu.brand_string 2>/dev/null || echo unknown)"
  mem_gb="$(( $(sysctl -n hw.memsize 2>/dev/null || echo 0) / 1024 / 1024 / 1024 ))"
  log "Host: ${chip} | unified memory: ${mem_gb}GB | $(sw_vers -productName 2>/dev/null || echo macOS) $(sw_vers -productVersion 2>/dev/null || true)"
}

# ==============================================================================
# Python environment
# ==============================================================================
ensure_venv() {
  local created=0
  if [[ ! -x "${PYTHON_BIN}" ]]; then
    log "Creating ${VENV_DIR} (Python 3.12 via uv)"
    uv venv --python 3.12 "${VENV_DIR}"
    created=1
  fi

  # Reinstall only when the venv is new or requirements.txt changed since the
  # last successful install; the stamp lives inside the (gitignored) venv.
  local stamp="${VENV_DIR}/.requirements-stamp"
  if [[ "${created}" == "1" || ! -f "${stamp}" || "${REPO_ROOT}/requirements.txt" -nt "${stamp}" ]]; then
    log "Installing ComfyUI requirements + gguf into venv-mac"
    uv pip install --python "${PYTHON_BIN}" -r "${REPO_ROOT}/requirements.txt" gguf
    touch "${stamp}"
  else
    log "venv-mac requirements are current"
  fi

  local torch_info
  if torch_info="$("${PYTHON_BIN}" -c 'import torch; print(f"torch {torch.__version__}, mps available={torch.backends.mps.is_available()}")' 2>&1)"; then
    log "${torch_info}"
    [[ "${torch_info}" == *"mps available=True"* ]] || die "PyTorch reports MPS unavailable; check the torch build in venv-mac"
  else
    die "venv-mac cannot import torch: ${torch_info}"
  fi
}

# ==============================================================================
# ComfyUI-GGUF custom node (UnetLoaderGGUF / CLIPLoaderGGUF)
# ==============================================================================
ensure_gguf_node() {
  if [[ ! -d "${GGUF_DIR}" ]]; then
    log "Cloning ComfyUI-GGUF into custom_nodes/"
    git clone --depth 1 "${GGUF_REPO}" "${GGUF_DIR}"
  else
    log "ComfyUI-GGUF present at ${GGUF_DIR}"
  fi

  local loader="${GGUF_DIR}/loader.py"
  [[ -f "${loader}" ]] || die "ComfyUI-GGUF loader.py not found at ${loader}"

  # Upstream does not list MiniMax H3 as an image/video architecture, so the
  # H3 GGUF transformer would be rejected as an unknown model. Append it to
  # IMG_ARCH_LIST exactly once (idempotent; BSD sed needs -i '').
  if grep -q '"minimax_h3"' "${loader}"; then
    log "ComfyUI-GGUF loader.py already lists minimax_h3"
  else
    log "Patching ComfyUI-GGUF loader.py: adding \"minimax_h3\" to IMG_ARCH_LIST"
    sed -i '' -E 's/^(IMG_ARCH_LIST[[:space:]]*=[[:space:]]*\{.*)\}[[:space:]]*$/\1, "minimax_h3"}/' "${loader}"
    grep -q '"minimax_h3"' "${loader}" || die "failed to patch IMG_ARCH_LIST in ${loader}"
  fi

  # gguf itself is installed with the ComfyUI requirements; the node's own file
  # adds the optional tokenizer dependencies used by CLIPLoaderGGUF.
  if [[ -f "${GGUF_DIR}/requirements.txt" ]]; then
    uv pip install --python "${PYTHON_BIN}" -r "${GGUF_DIR}/requirements.txt"
  fi
}

# ==============================================================================
# Krea 2 Identity Edit nodes (Krea2EditModelPatch + Krea2EditGroundedEncode)
# Same pinned commit as Dockerfile.wan-worker; no pip dependencies.
# ==============================================================================
KREA2EDIT_DIR="${REPO_ROOT}/custom_nodes/comfyui-krea2edit"
KREA2EDIT_REPO="https://github.com/lbouaraba/comfyui-krea2edit.git"
KREA2EDIT_COMMIT="207c52d52b25f5ed23cd9bc5c2d88c6cf3026686"

ensure_krea2edit_node() {
  if [[ ! -d "${KREA2EDIT_DIR}" ]]; then
    log "Cloning comfyui-krea2edit into custom_nodes/"
    git clone --depth 50 "${KREA2EDIT_REPO}" "${KREA2EDIT_DIR}"
  fi
  local current
  current="$(git -C "${KREA2EDIT_DIR}" rev-parse HEAD 2>/dev/null || echo unknown)"
  if [[ "${current}" != "${KREA2EDIT_COMMIT}" ]]; then
    log "Pinning comfyui-krea2edit to ${KREA2EDIT_COMMIT}"
    git -C "${KREA2EDIT_DIR}" fetch --depth 50 origin "${KREA2EDIT_COMMIT}" >/dev/null 2>&1 || true
    git -C "${KREA2EDIT_DIR}" checkout -q "${KREA2EDIT_COMMIT}"
  else
    log "comfyui-krea2edit pinned at ${KREA2EDIT_COMMIT}"
  fi
}

# ==============================================================================
# Node supervisor build
# ==============================================================================
ensure_supervisor_build() {
  if [[ ! -d "${WORKER_DIR}/node_modules" ]]; then
    log "Installing worker npm dependencies"
    (cd "${WORKER_DIR}" && npm ci)
  fi
  if [[ ! -f "${SUPERVISOR_ENTRY}" ]]; then
    log "worker/dist missing; building the supervisor"
    (cd "${WORKER_DIR}" && npm run build)
  fi
  [[ -f "${SUPERVISOR_ENTRY}" ]] || die "supervisor entry '${SUPERVISOR_ENTRY}' not found after build"

  if [[ ! -f "${WORKER_DIR}/.env" && -z "${API_KEY:-}" ]]; then
    die "no worker/.env and API_KEY is not set; copy worker/env.example to worker/.env and fill in API_KEY / NFT_TOKEN_ID"
  fi
}

# ==============================================================================
# ComfyUI launch
# ==============================================================================
start_comfy() {
  # Ops PyTorch has not implemented for MPS fall back to the CPU instead of
  # aborting the prompt.
  export PYTORCH_ENABLE_MPS_FALLBACK="${PYTORCH_ENABLE_MPS_FALLBACK:-1}"
  export DISABLE_COMFYUI_MANAGER_FRONT=1

  local comfy_args="--listen ${COMFY_HOST} --port ${COMFY_PORT} --disable-auto-launch --use-pytorch-cross-attention"
  if [[ -n "${COMFY_EXTRA_ARGS}" ]]; then
    comfy_args="${comfy_args} ${COMFY_EXTRA_ARGS}"
  fi

  log "Starting ComfyUI on ${COMFY_HOST}:${COMFY_PORT}"
  log "ComfyUI args: ${comfy_args}"
  log "PYTORCH_ENABLE_MPS_FALLBACK: ${PYTORCH_ENABLE_MPS_FALLBACK}"

  cd "${REPO_ROOT}"
  # shellcheck disable=SC2086
  "${PYTHON_BIN}" main.py ${comfy_args} &
  COMFY_PID=$!
  log "ComfyUI PID ${COMFY_PID}"
}

wait_for_comfy() {
  local elapsed=0
  local url="http://${COMFY_HOST}:${COMFY_PORT}${READY_ENDPOINT}"

  log "Waiting for ComfyUI readiness (${MAC_HEALTH_TIMEOUT}s timeout)"
  until curl -fsS "${url}" >/dev/null 2>&1; do
    sleep 2
    elapsed=$((elapsed + 2))
    if [[ "${elapsed}" -ge "${MAC_HEALTH_TIMEOUT}" ]]; then
      die "ComfyUI failed to become ready within ${MAC_HEALTH_TIMEOUT}s"
    fi
    if ! kill -0 "${COMFY_PID}" >/dev/null 2>&1; then
      die "ComfyUI process exited unexpectedly"
    fi
  done
  export COMFY_READY_AT_MS="$(($(date +%s) * 1000))"
  log "ComfyUI is ready"
}

# ==============================================================================
# Node.js supervisor
# ==============================================================================
start_supervisor() {
  export COMFY_PLATFORM=mps
  export SOGNI_WORKER_NETWORK="${SOGNI_WORKER_NETWORK:-relaxed}"
  export COMFY_ROOT="${REPO_ROOT}"
  export COMFY_HOST COMFY_PORT

  log "Starting Node supervisor (network=${SOGNI_WORKER_NETWORK}, platform=${COMFY_PLATFORM})"
  # Run from worker/ so worker/.env is picked up by dotenv, matching `npm start`.
  cd "${WORKER_DIR}"
  node "${SUPERVISOR_ENTRY}" &
  SUPERVISOR_PID=$!
  log "Supervisor PID ${SUPERVISOR_PID}"
}

# ==============================================================================
# Shutdown handler
# ==============================================================================
stop_child_bounded() {
  local pid="$1"
  local label="$2"
  local attempt

  if ! kill -0 "${pid}" >/dev/null 2>&1; then
    wait "${pid}" 2>/dev/null || true
    return
  fi

  log "Stopping ${label} (${pid})"
  kill "${pid}" 2>/dev/null || true
  for attempt in 1 2 3 4 5 6 7 8 9 10; do
    if ! kill -0 "${pid}" >/dev/null 2>&1; then
      wait "${pid}" 2>/dev/null || true
      return
    fi
    sleep 1
  done

  log "${label} (${pid}) did not stop within 10s; sending SIGKILL"
  kill -KILL "${pid}" 2>/dev/null || true
  wait "${pid}" 2>/dev/null || true
}

shutdown() {
  local code=$?
  trap - EXIT INT TERM
  log "Shutting down (code ${code})"
  if [[ -n "${SUPERVISOR_PID:-}" ]]; then
    stop_child_bounded "${SUPERVISOR_PID}" "supervisor"
  fi
  if [[ -n "${COMFY_PID:-}" ]]; then
    stop_child_bounded "${COMFY_PID}" "ComfyUI"
  fi
  exit "${code}"
}

# ==============================================================================
# Main
# ==============================================================================
ensure_host
ensure_venv
ensure_gguf_node
ensure_krea2edit_node
ensure_supervisor_build
start_comfy
trap shutdown EXIT INT TERM
wait_for_comfy
start_supervisor

# The supervisor is the primary process; when it exits, the EXIT trap stops ComfyUI.
wait "${SUPERVISOR_PID}"
