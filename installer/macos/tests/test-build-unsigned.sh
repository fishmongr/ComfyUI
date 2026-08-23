#!/bin/bash
# Builds an unsigned, download-free pkg into a temp dir and verifies the payload
# contract with pkgutil --expand + lsbom. Never touches the source checkout's
# dist/, never fetches uv/node/ffmpeg, never installs anything.
set -Eeuo pipefail

MACOS_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TEST_ROOT="$(mktemp -d -t sogni-macos-pkg-test)"
trap 'rm -rf "${TEST_ROOT}"' EXIT

fail() {
  echo "FAIL: $*" >&2
  if [ -f "${TEST_ROOT}/build.log" ]; then
    echo "--- build.log (tail) ---" >&2
    tail -n 40 "${TEST_ROOT}/build.log" >&2
  fi
  exit 1
}

VERSION="$(tr -d '[:space:]' < "${MACOS_DIR}/VERSION")"
REL="./Library/Application Support/Sogni/Worker/releases/${VERSION}"

SOGNI_MACOS_BUILD_CACHE="${TEST_ROOT}/cache" \
bash "${MACOS_DIR}/build-pkg.sh" --unsigned --skip-downloads --without-ffmpeg \
  --out "${TEST_ROOT}/dist" --stage "${TEST_ROOT}/stage" --keep-stage \
  > "${TEST_ROOT}/build.log" 2>&1 || fail "build-pkg.sh --unsigned --skip-downloads failed"

PKG="${TEST_ROOT}/dist/SogniWorker-${VERSION}.pkg"
[ -f "${PKG}" ] || fail "package not produced at ${PKG}"
[ -f "${PKG}.sha256" ] || fail "sha256 sidecar missing"
[ -f "${TEST_ROOT}/dist/release-macos.json" ] || fail "release manifest skeleton missing"
plutil -convert json -o /dev/null "${TEST_ROOT}/dist/release-macos.json" >/dev/null 2>&1 || fail "release-macos.json is not valid JSON"
[ "$(plutil -extract version raw -o - "${TEST_ROOT}/dist/release-macos.json")" = "${VERSION}" ] || fail "manifest version != ${VERSION}"
[ "$(plutil -extract sha256 raw -o - "${TEST_ROOT}/dist/release-macos.json")" = "$(shasum -a 256 "${PKG}" | cut -d' ' -f1)" ] || fail "manifest sha256 does not match the pkg"

# --- expand -------------------------------------------------------------------
pkgutil --expand "${PKG}" "${TEST_ROOT}/expanded" || fail "pkgutil --expand failed"
[ -f "${TEST_ROOT}/expanded/Distribution" ] || fail "Distribution missing from product archive"
COMPONENT="${TEST_ROOT}/expanded/SogniWorker-component.pkg"
[ -d "${COMPONENT}" ] || fail "component package missing"
for f in Bom PackageInfo Payload Scripts/preinstall Scripts/postinstall Scripts/release.env; do
  [ -e "${COMPONENT}/${f}" ] || fail "component is missing ${f}"
done
[ -x "${COMPONENT}/Scripts/preinstall" ] || fail "preinstall is not executable"
[ -x "${COMPONENT}/Scripts/postinstall" ] || fail "postinstall is not executable"

grep -q "identifier=\"com.sogni.worker\"" "${COMPONENT}/PackageInfo" || fail "PackageInfo identifier"
grep -q "version=\"${VERSION}\"" "${COMPONENT}/PackageInfo" || fail "PackageInfo version"
grep -q "install-location=\"/\"" "${COMPONENT}/PackageInfo" || fail "PackageInfo install-location"
grep -q 'hostArchitectures="arm64"' "${TEST_ROOT}/expanded/Distribution" || fail "Distribution does not restrict to arm64"
grep -q '<os-version min="15.0"/>' "${TEST_ROOT}/expanded/Distribution" || fail "Distribution does not require macOS 15"
grep -q "<pkg-ref id=\"com.sogni.worker\" version=\"${VERSION}\"" "${TEST_ROOT}/expanded/Distribution" || fail "Distribution pkg-ref version"
grep -q "PKG_VERSION=\"${VERSION}\"" "${COMPONENT}/Scripts/release.env" || fail "release.env PKG_VERSION"
grep -q '^PYTHON_VERSION="3\.12\.' "${COMPONENT}/Scripts/release.env" || fail "release.env PYTHON_VERSION"
grep -q '^GIT_REVISION="[0-9a-f]\{40\}"' "${COMPONENT}/Scripts/release.env" || fail "release.env GIT_REVISION"

# --- payload contract ---------------------------------------------------------
lsbom -s "${COMPONENT}/Bom" | sort > "${TEST_ROOT}/files.txt"

expect() {
  grep -qxF -- "${REL}/$1" "${TEST_ROOT}/files.txt" || fail "payload is missing ${REL}/$1"
}
forbid() {
  if grep -qE -- "$1" "${TEST_ROOT}/files.txt"; then
    fail "payload must not contain $1: $(grep -E -- "$1" "${TEST_ROOT}/files.txt" | head -n3 | tr '\n' ' ')"
  fi
}

expect "VERSION"
expect "release.env"
expect "bin/sogni-worker"
expect "bin/sogni-worker-run"
expect "lib/install-lib.sh"
expect "etc/com.sogni.worker.plist"
expect "etc/requirements-macos.lock"
expect "etc/patches/comfyui-gguf/0001-fix-accept-minimax_h3-arch-string-in-unet-loader.patch"
expect "comfy/main.py"
expect "comfy/folder_paths.py"
expect "comfy/comfy/model_management.py"
expect "comfy/worker/dist/worker.js"
expect "comfy/worker/package.json"
expect "comfy/worker/test-assets/placeholder.jpg"
expect "comfy/workflows/wan2.2/manifest.json"
expect "comfy/workflows/image/manifest.json"
expect "comfy/scripts/interpolate_video_ffmpeg.py"
expect "comfy/custom_nodes/ComfyUI-GGUF/loader.py"
expect "comfy/custom_nodes/ComfyUI-GGUF/__init__.py"
expect "comfy/custom_nodes/comfyui-krea2edit/__init__.py"
expect "comfy/custom_nodes/websocket_image_save.py"
expect "comfy/models-skel/configs/v1-inference.yaml"
expect "comfy/models-skel/checkpoints/put_checkpoints_here"

forbid "/comfy/worker/src/"
forbid "/comfy/worker/test/"
forbid "/comfy/worker/scripts/"
forbid "/comfy/tests/"
forbid "/comfy/tests-unit/"
forbid "/comfy/docs/"
forbid "/comfy/installer/"
forbid "/comfy/benchmarks/"
forbid "/comfy/\\.github/"
forbid "/comfy/Dockerfile"
forbid "/comfy/docker-compose"
forbid "/\\.git/"
forbid "/\\.git$"
forbid "__pycache__"
forbid "\\.DS_Store"
forbid "/comfy/models/"
forbid "/comfy/input/"
forbid "/comfy/output/"
forbid "/comfy/user/"
forbid "/worker/\\.env$"
forbid "/comfy/venv"
forbid "/comfy/custom_nodes/ComfyUI-GGUF/\\.git(/|$)"
# --skip-downloads must not smuggle binaries in from PATH.
forbid "${REL}/bin/uv$"
forbid "${REL}/node/"
forbid "${REL}/bin/ffmpeg$"

# AppleDouble ("._*") entries: pkgbuild emits one per file carrying xattrs. A
# build shell launched from a provenance-tracked app stamps every file with the
# kernel-managed com.apple.provenance attribute, which cannot be cleared; in
# that case every shadow must belong to a real payload entry. Otherwise none
# may exist.
STAGED_PROBE="${TEST_ROOT}/stage/root/Library/Application Support/Sogni/Worker/releases/${VERSION}/VERSION"
if xattr "${STAGED_PROBE}" 2>/dev/null | grep -qx 'com.apple.provenance'; then
  echo "note: build shell is provenance-tracked; tolerating AppleDouble shadows of real entries"
  grep -E '/\._' "${TEST_ROOT}/files.txt" | sed 's#/\._\([^/]*\)$#/\1#' | sort > "${TEST_ROOT}/shadow-targets.txt"
  if grep -vxF -f "${TEST_ROOT}/files.txt" "${TEST_ROOT}/shadow-targets.txt" | head -n1 | grep -q .; then
    fail "AppleDouble entry without a real payload file: $(grep -vxF -f "${TEST_ROOT}/files.txt" "${TEST_ROOT}/shadow-targets.txt" | head -n3 | tr '\n' ' ')"
  fi
  grep -vE '/\._' "${TEST_ROOT}/files.txt" > "${TEST_ROOT}/files.real.txt"
  mv "${TEST_ROOT}/files.real.txt" "${TEST_ROOT}/files.txt"
else
  forbid "/\\._"
fi

# Top-level paths outside the release dir are not allowed (no stray files).
OUTSIDE_OK="^\\.$|^\\./Library$|^\\./Library/Application Support$|^\\./Library/Application Support/Sogni$|^\\./Library/Application Support/Sogni/Worker$|^\\./Library/Application Support/Sogni/Worker/releases$|^${REL}"
if grep -vE "${OUTSIDE_OK}" "${TEST_ROOT}/files.txt" | head -n1 | grep -q .; then
  fail "payload contains paths outside the release dir: $(grep -vE "${OUTSIDE_OK}" "${TEST_ROOT}/files.txt" | head -n3 | tr '\n' ' ')"
fi

# --- staged tree sanity ---------------------------------------------------------
STAGED="${TEST_ROOT}/stage/root/Library/Application Support/Sogni/Worker/releases/${VERSION}"
grep -q '"minimax_h3"' "${STAGED}/comfy/custom_nodes/ComfyUI-GGUF/loader.py" || fail "GGUF loader.py lacks the minimax_h3 patch"
plutil -lint "${STAGED}/etc/com.sogni.worker.plist" >/dev/null || fail "staged plist does not lint"
grep -q '__SOGNI_ROOT__/current/bin/sogni-worker-run' "${STAGED}/etc/com.sogni.worker.plist" || fail "plist ProgramArguments placeholder missing"
for k in COMFY_PLATFORM SOGNI_WORKER_NETWORK SOGNI_MAC_RUN_ON_BATTERY SOGNI_MAC_IDLE_ONLY_MINUTES SOGNI_MAC_PAUSE_WHEN_THROTTLED SOGNI_MAC_MIN_FREE_GB SOGNI_MAC_RELEASE_MODELS WORKER_DATA_DIR COMFY_PORT HEALTH_PORT PYTORCH_ENABLE_MPS_FALLBACK PATH; do
  plutil -extract "EnvironmentVariables.${k}" raw -o - "${STAGED}/etc/com.sogni.worker.plist" >/dev/null 2>&1 || fail "plist EnvironmentVariables.${k} missing"
done
[ "$(plutil -extract ProcessType raw -o - "${STAGED}/etc/com.sogni.worker.plist")" = "Interactive" ] || fail "plist ProcessType != Interactive"
[ "$(plutil -extract ThrottleInterval raw -o - "${STAGED}/etc/com.sogni.worker.plist")" = "30" ] || fail "plist ThrottleInterval != 30"
[ "$(plutil -extract KeepAlive.SuccessfulExit raw -o - "${STAGED}/etc/com.sogni.worker.plist")" = "false" ] || fail "plist KeepAlive.SuccessfulExit != false"
for s in bin/sogni-worker bin/sogni-worker-run lib/install-lib.sh; do
  bash -n "${STAGED}/${s}" || fail "staged ${s} does not parse"
done
[ -x "${STAGED}/bin/sogni-worker" ] || fail "staged CLI is not executable"
[ -x "${STAGED}/bin/sogni-worker-run" ] || fail "staged runner is not executable"
grep -q '^torch==' "${STAGED}/etc/requirements-macos.lock" || fail "staged lock does not pin torch"
# The vendored bundle must be byte-identical to the build input.
cmp -s "${STAGED}/comfy/worker/dist/worker.js" "${MACOS_DIR}/../../worker/dist/worker.js" || fail "staged worker.js differs from worker/dist/worker.js"

# Idempotency: a second build into the same stage/out dirs must succeed.
SOGNI_MACOS_BUILD_CACHE="${TEST_ROOT}/cache" \
bash "${MACOS_DIR}/build-pkg.sh" --unsigned --skip-downloads --without-ffmpeg \
  --out "${TEST_ROOT}/dist" --stage "${TEST_ROOT}/stage" --keep-stage \
  >> "${TEST_ROOT}/build.log" 2>&1 || fail "second build-pkg.sh run failed (not idempotent)"
[ -f "${PKG}" ] || fail "package missing after rebuild"

echo "PASS: unsigned pkg ${VERSION} builds without downloads; payload, scripts, plist and exclusions verified ($(wc -l < "${TEST_ROOT}/files.txt" | tr -d ' ') payload entries)"
