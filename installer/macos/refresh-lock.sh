#!/bin/bash
# ==============================================================================
# Regenerate requirements-macos.lock (hash-pinned wheel set for the installer)
# ==============================================================================
# Resolves requirements.txt + the ComfyUI-GGUF node requirements for
# aarch64-apple-darwin / CPython 3.12 / macOS 15 and writes every wheel hash.
# Nothing is installed. The proven macOS environment (venv-mac) is used as a
# constraints file when present so the lock reproduces the versions that were
# actually validated on Apple Silicon rather than whatever PyPI has newest.
#
# Usage: ./refresh-lock.sh [--uv /path/to/uv] [--no-constraints]
# ==============================================================================

set -Eeuo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${HERE}/../.." && pwd)"
# shellcheck disable=SC1091
. "${HERE}/pins.sh"

UV_BIN="uv"
USE_CONSTRAINTS=1
while [ $# -gt 0 ]; do
  case "$1" in
    --uv) UV_BIN="$2"; shift 2 ;;
    --no-constraints) USE_CONSTRAINTS=0; shift ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
done

command -v "${UV_BIN}" >/dev/null 2>&1 || { echo "uv not found (${UV_BIN})" >&2; exit 1; }
echo "[refresh-lock] using $("${UV_BIN}" --version)"

CONSTRAINTS="${HERE}/constraints-venv-mac.txt"
args=()
if [ "${USE_CONSTRAINTS}" = "1" ]; then
  if [ -x "${REPO_ROOT}/venv-mac/bin/python" ]; then
    echo "[refresh-lock] refreshing ${CONSTRAINTS} from venv-mac"
    "${UV_BIN}" pip freeze --python "${REPO_ROOT}/venv-mac/bin/python" > "${CONSTRAINTS}"
  fi
  if [ -f "${CONSTRAINTS}" ]; then
    args+=(--constraints "${CONSTRAINTS}")
  fi
fi

GGUF_REQ="${REPO_ROOT}/custom_nodes/ComfyUI-GGUF/requirements.txt"
[ -f "${GGUF_REQ}" ] || { echo "ComfyUI-GGUF requirements missing at ${GGUF_REQ}" >&2; exit 1; }

(
  cd "${REPO_ROOT}"
  MACOSX_DEPLOYMENT_TARGET="${MIN_MACOS_MAJOR}.0" \
  "${UV_BIN}" pip compile requirements.txt "${GGUF_REQ}" \
    --python-version "${PYTHON_VERSION%.*}" \
    --python-platform aarch64-apple-darwin \
    --generate-hashes --no-annotate --no-header --quiet \
    ${args[@]+"${args[@]}"} \
    -o "${HERE}/requirements-macos.lock"
)
echo "[refresh-lock] wrote ${HERE}/requirements-macos.lock ($(grep -cE '^[A-Za-z0-9_.-]+==' "${HERE}/requirements-macos.lock") packages)"
