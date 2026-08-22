#!/bin/bash
# ==============================================================================
# Sogni Worker for macOS — package builder
# ==============================================================================
# Builds dist/SogniWorker-<version>.pkg from this checkout:
#
#   releases/<version>/
#     VERSION, release.env            version + pins stamped into the payload
#     bin/sogni-worker                CLI (linked to /usr/local/bin at install)
#     bin/sogni-worker-run            launchd runner
#     bin/uv                          pinned uv release (sha256-verified)
#     bin/ffmpeg                      pinned static ffmpeg (sha256-verified)
#     node/bin/node                   pinned Node.js (sha256-verified)
#     lib/install-lib.sh              shared postinstall / repair logic
#     etc/com.sogni.worker.plist      LaunchAgent template
#     etc/requirements-macos.lock     hash-pinned wheels (uv pip compile)
#     etc/patches/                    provenance of vendored custom-node patches
#     comfy/                          ComfyUI source (git archive of HEAD) +
#                                     worker/dist/worker.js + vendored custom
#                                     nodes at pinned commits with patches applied
#
# The Python runtime + venv are NOT in the pkg: postinstall creates them as root
# from the lock (uv python install / uv venv / uv pip sync --require-hashes).
#
# Usage:
#   build-pkg.sh (--unsigned | --sign "Developer ID Installer: NAME (TEAMID)")
#                [--app-sign "Developer ID Application: NAME (TEAMID)"]
#                [--notarize <notarytool keychain profile>]
#                [--skip-downloads] [--without-ffmpeg]
#                [--out DIR] [--stage DIR] [--keep-stage]
#                [--minisign-key FILE]
#
#   --skip-downloads  stage without fetching uv/node/ffmpeg and vendor the custom
#                     nodes from the local custom_nodes/ checkouts (tests, offline)
#   --without-ffmpeg  build a pkg that does not vendor ffmpeg (hash still TODO)
#   --app-sign        re-sign vendored Mach-O binaries with hardened runtime so
#                     notarization accepts them regardless of upstream signing
#   --minisign-key    sign dist/release-macos.json's pkg with minisign
# ==============================================================================

set -Eeuo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${HERE}/../.." && pwd)"
# shellcheck disable=SC1091
. "${HERE}/pins.sh"

PKG_ID="com.sogni.worker"
PKG_NAME="SogniWorker"
SOGNI_ROOT_REL="Library/Application Support/Sogni/Worker"

SIGN_IDENTITY=""
APP_SIGN_IDENTITY=""
UNSIGNED=0
NOTARIZE_PROFILE=""
SKIP_DOWNLOADS=0
WITHOUT_FFMPEG=0
OUT_DIR="${REPO_ROOT}/dist"
STAGE_DIR=""
KEEP_STAGE=0
MINISIGN_KEY=""
CACHE_DIR="${SOGNI_MACOS_BUILD_CACHE:-${REPO_ROOT}/dist/macos-build-cache}"

while [ $# -gt 0 ]; do
  case "$1" in
    --unsigned) UNSIGNED=1; shift ;;
    --sign) SIGN_IDENTITY="$2"; shift 2 ;;
    --app-sign) APP_SIGN_IDENTITY="$2"; shift 2 ;;
    --notarize) NOTARIZE_PROFILE="$2"; shift 2 ;;
    --skip-downloads) SKIP_DOWNLOADS=1; shift ;;
    --without-ffmpeg) WITHOUT_FFMPEG=1; shift ;;
    --out) OUT_DIR="$2"; shift 2 ;;
    --stage) STAGE_DIR="$2"; shift 2 ;;
    --keep-stage) KEEP_STAGE=1; shift ;;
    --minisign-key) MINISIGN_KEY="$2"; shift 2 ;;
    -h|--help) sed -n '2,40p' "${BASH_SOURCE[0]}"; exit 0 ;;
    *) echo "[ERROR] Unknown option: $1" >&2; exit 2 ;;
  esac
done

# ANSI colors
RED='\033[0;31m'; GREEN='\033[0;32m'; YELLOW='\033[1;33m'; BLUE='\033[0;34m'; NC='\033[0m'
log_info()    { printf "${BLUE}[INFO]${NC} %s\n" "$*"; }
log_success() { printf "${GREEN}[SUCCESS]${NC} %s\n" "$*"; }
log_warn()    { printf "${YELLOW}[WARN]${NC} %s\n" "$*"; }
log_error()   { printf "${RED}[ERROR]${NC} %s\n" "$*" >&2; }
die()         { log_error "$*"; exit 1; }

if [ "${UNSIGNED}" = "1" ] && [ -n "${SIGN_IDENTITY}" ]; then
  die "--unsigned and --sign are mutually exclusive"
fi
if [ "${UNSIGNED}" = "0" ] && [ -z "${SIGN_IDENTITY}" ]; then
  die "choose --unsigned (local testing) or --sign \"Developer ID Installer: ...\""
fi
if [ -n "${NOTARIZE_PROFILE}" ] && [ -z "${SIGN_IDENTITY}" ]; then
  die "--notarize requires --sign"
fi

for tool in pkgbuild productbuild git tar curl shasum plutil sed; do
  command -v "${tool}" >/dev/null 2>&1 || die "${tool} not found"
done
[ "$(uname -s)" = "Darwin" ] || die "build-pkg.sh must run on macOS (pkgbuild/productbuild)"

VERSION="$(tr -d '[:space:]' < "${HERE}/VERSION")"
[ -n "${VERSION}" ] || die "installer/macos/VERSION is empty"
case "${VERSION}" in
  [0-9]*.[0-9]*.[0-9]*) ;;
  *) die "VERSION '${VERSION}' is not MAJOR.MINOR.PATCH" ;;
esac
GIT_REVISION="$(git -C "${REPO_ROOT}" rev-parse HEAD)"
WORKER_VERSION="$(sed -n 's/^[[:space:]]*"version":[[:space:]]*"\([^"]*\)".*/\1/p' "${REPO_ROOT}/worker/package.json" | head -n1)"
[ -n "${WORKER_VERSION}" ] || die "could not read worker/package.json version"
BUILD_DATE="$(date -u '+%Y-%m-%dT%H:%M:%SZ')"

if [ -z "${STAGE_DIR}" ]; then
  STAGE_DIR="$(mktemp -d -t sogni-worker-build)"
fi
mkdir -p "${STAGE_DIR}" "${OUT_DIR}" "${CACHE_DIR}"
STAGE_DIR="$(cd "${STAGE_DIR}" && pwd)"
OUT_DIR="$(cd "${OUT_DIR}" && pwd)"
cleanup() {
  if [ "${KEEP_STAGE}" = "0" ]; then
    rm -rf "${STAGE_DIR}"
  else
    log_info "Stage kept at ${STAGE_DIR}"
  fi
}
trap cleanup EXIT

ROOT_DIR="${STAGE_DIR}/root"
REL_DIR="${ROOT_DIR}/${SOGNI_ROOT_REL}/releases/${VERSION}"
SCRIPTS_DIR="${STAGE_DIR}/scripts"
PKGS_DIR="${STAGE_DIR}/pkgs"
rm -rf "${ROOT_DIR}" "${SCRIPTS_DIR}" "${PKGS_DIR}"
mkdir -p "${REL_DIR}/bin" "${REL_DIR}/lib" "${REL_DIR}/etc" "${REL_DIR}/comfy" "${SCRIPTS_DIR}" "${PKGS_DIR}"

log_info "Building ${PKG_NAME} ${VERSION} (worker ${WORKER_VERSION}, revision ${GIT_REVISION:0:12})"
log_info "Stage: ${STAGE_DIR}"

# ==============================================================================
# Helpers
# ==============================================================================
sha256_of() { shasum -a 256 "$1" | cut -d' ' -f1; }

# fetch_verified URL SHA256 DEST — cached by sha256, verified on every use.
fetch_verified() {
  local url="$1" expected="$2" dest="$3" cached actual
  cached="${CACHE_DIR}/${expected}"
  if [ -f "${cached}" ]; then
    actual="$(sha256_of "${cached}")"
    if [ "${actual}" = "${expected}" ]; then
      cp -f "${cached}" "${dest}"
      log_info "Using cached $(basename "${url}") (${expected:0:12})"
      return 0
    fi
    rm -f "${cached}"
  fi
  log_info "Downloading ${url}"
  curl -fsSL --retry 3 -o "${cached}.part" "${url}" || die "download failed: ${url}"
  actual="$(sha256_of "${cached}.part")"
  if [ "${actual}" != "${expected}" ]; then
    rm -f "${cached}.part"
    die "sha256 mismatch for ${url}: expected ${expected}, got ${actual}"
  fi
  mv -f "${cached}.part" "${cached}"
  cp -f "${cached}" "${dest}"
  log_success "Verified $(basename "${url}") sha256 ${expected:0:12}"
}

copy_tree_without_git() {
  local src="$1" dest="$2"
  mkdir -p "${dest}"
  (cd "${src}" && tar -cf - --exclude '.git' --exclude '__pycache__' --exclude '.DS_Store' .) | tar -xf - -C "${dest}"
}

# vendor_node NAME REPO COMMIT [PATCH_DIR]
vendor_node() {
  local name="$1" repo="$2" commit="$3" patch_dir="${4:-}"
  local dest="${REL_DIR}/comfy/custom_nodes/${name}" work patch head
  rm -rf "${dest}"
  if [ "${SKIP_DOWNLOADS}" = "1" ]; then
    local local_src="${REPO_ROOT}/custom_nodes/${name}"
    [ -d "${local_src}" ] || die "--skip-downloads needs a local checkout at ${local_src}"
    head="$(git -C "${local_src}" rev-parse HEAD 2>/dev/null || echo unknown)"
    log_info "Vendoring ${name} from local checkout (${head:0:12}, already patched)"
    copy_tree_without_git "${local_src}" "${dest}"
    return 0
  fi
  work="${STAGE_DIR}/clone-${name}"
  rm -rf "${work}"
  log_info "Cloning ${repo} @ ${commit:0:12}"
  git clone -q --no-checkout "${repo}" "${work}" || die "clone failed: ${repo}"
  git -C "${work}" checkout -q "${commit}" || die "commit ${commit} not found in ${repo}"
  head="$(git -C "${work}" rev-parse HEAD)"
  [ "${head}" = "${commit}" ] || die "${name}: checked out ${head}, expected ${commit}"
  if [ -n "${patch_dir}" ] && [ -d "${patch_dir}" ]; then
    for patch in "${patch_dir}"/*.patch; do
      [ -f "${patch}" ] || continue
      git -C "${work}" apply --check "${patch}" || die "patch does not apply cleanly: $(basename "${patch}")"
      git -C "${work}" apply --whitespace=nowarn "${patch}" || die "patch failed: $(basename "${patch}")"
      log_info "Applied $(basename "${patch}")"
    done
  fi
  copy_tree_without_git "${work}" "${dest}"
  rm -rf "${work}"
}

# ==============================================================================
# 1. Worker supervisor bundle
# ==============================================================================
WORKER_BUNDLE="${REPO_ROOT}/worker/dist/worker.js"
if [ ! -f "${WORKER_BUNDLE}" ]; then
  log_warn "worker/dist/worker.js missing; building the supervisor"
  command -v npm >/dev/null 2>&1 || die "npm required to build worker/dist"
  if [ ! -d "${REPO_ROOT}/worker/node_modules" ]; then
    (cd "${REPO_ROOT}/worker" && npm ci)
  fi
  (cd "${REPO_ROOT}/worker" && npm run build)
fi
[ -f "${WORKER_BUNDLE}" ] || die "worker/dist/worker.js still missing after build"

# ==============================================================================
# 2. ComfyUI source (tracked files at HEAD only; excludes dev/test/docker trees)
# ==============================================================================
log_info "Staging ComfyUI source from git HEAD"
git -C "${REPO_ROOT}" archive --format=tar HEAD | tar -xf - -C "${REL_DIR}/comfy" \
  --exclude 'worker/src' --exclude 'worker/src/*' \
  --exclude 'worker/test' --exclude 'worker/test/*' \
  --exclude 'worker/scripts' --exclude 'worker/scripts/*' \
  --exclude 'worker/tsconfig*.json' --exclude 'worker/.eslintrc*' --exclude 'worker/eslint.config.*' \
  --exclude 'tests' --exclude 'tests/*' \
  --exclude 'tests-unit' --exclude 'tests-unit/*' \
  --exclude 'tests-ui' --exclude 'tests-ui/*' \
  --exclude 'docs' --exclude 'docs/*' \
  --exclude 'installer' --exclude 'installer/*' \
  --exclude 'benchmarks' --exclude 'benchmarks/*' \
  --exclude '.github' --exclude '.github/*' \
  --exclude '.ci' --exclude '.ci/*' \
  --exclude 'Dockerfile*' --exclude 'docker-compose*' \
  --exclude '.gitattributes' --exclude '.gitignore' --exclude '.pre-commit-config.yaml'
[ -f "${REL_DIR}/comfy/main.py" ] || die "git archive did not produce comfy/main.py"
[ -d "${REL_DIR}/comfy/worker/src" ] && die "worker/src leaked into the payload"
[ -d "${REL_DIR}/comfy/installer" ] && die "installer/ leaked into the payload"

mkdir -p "${REL_DIR}/comfy/worker/dist"
cp -f "${WORKER_BUNDLE}" "${REL_DIR}/comfy/worker/dist/worker.js"
[ -f "${REL_DIR}/comfy/worker/package.json" ] || die "worker/package.json missing from archive"

# Tracked models/ holds only placeholders + SD config yamls; postinstall seeds the
# user's models dir from this skeleton and replaces comfy/models with a symlink.
if [ -d "${REL_DIR}/comfy/models" ]; then
  mv "${REL_DIR}/comfy/models" "${REL_DIR}/comfy/models-skel"
fi
for d in input output temp user custom_nodes/__pycache__; do
  rm -rf "${REL_DIR}/comfy/${d}"
done
mkdir -p "${REL_DIR}/comfy/custom_nodes"

# ==============================================================================
# 3. Custom nodes (vendored, no .git)
# ==============================================================================
vendor_node "ComfyUI-GGUF" "${GGUF_REPO}" "${GGUF_COMMIT}" "${HERE}/patches/comfyui-gguf"
grep -q '"minimax_h3"' "${REL_DIR}/comfy/custom_nodes/ComfyUI-GGUF/loader.py" \
  || die "ComfyUI-GGUF loader.py is missing the minimax_h3 patch"
vendor_node "comfyui-krea2edit" "${KREA2EDIT_REPO}" "${KREA2EDIT_COMMIT}"
[ -f "${REL_DIR}/comfy/custom_nodes/comfyui-krea2edit/__init__.py" ] || die "comfyui-krea2edit __init__.py missing"
find "${REL_DIR}/comfy" -name '.git' -prune -exec rm -rf {} + 2>/dev/null || true

# ==============================================================================
# 4. Installer assets: CLI, runner, lib, plist, lock, patches, pins
# ==============================================================================
install -m 755 "${HERE}/bin/sogni-worker" "${REL_DIR}/bin/sogni-worker"
install -m 755 "${HERE}/bin/sogni-worker-run" "${REL_DIR}/bin/sogni-worker-run"
install -m 644 "${HERE}/lib/install-lib.sh" "${REL_DIR}/lib/install-lib.sh"
install -m 644 "${HERE}/com.sogni.worker.plist" "${REL_DIR}/etc/com.sogni.worker.plist"
plutil -lint "${REL_DIR}/etc/com.sogni.worker.plist" >/dev/null || die "plist template is invalid"
install -m 644 "${HERE}/requirements-macos.lock" "${REL_DIR}/etc/requirements-macos.lock"
grep -q -- '--hash=sha256:' "${REL_DIR}/etc/requirements-macos.lock" || die "requirements-macos.lock carries no hashes; run refresh-lock.sh"
if [ -f "${HERE}/constraints-venv-mac.txt" ]; then
  install -m 644 "${HERE}/constraints-venv-mac.txt" "${REL_DIR}/etc/constraints-venv-mac.txt"
fi
mkdir -p "${REL_DIR}/etc/patches/comfyui-gguf"
cp -f "${HERE}"/patches/comfyui-gguf/*.patch "${REL_DIR}/etc/patches/comfyui-gguf/"
printf '%s\n' "${VERSION}" > "${REL_DIR}/VERSION"

# ==============================================================================
# 5. Pinned binaries
# ==============================================================================
FFMPEG_VENDORED=0
if [ "${SKIP_DOWNLOADS}" = "1" ]; then
  log_warn "--skip-downloads: uv, node and ffmpeg are NOT in this payload (test build only)"
else
  fetch_verified "${UV_URL}" "${UV_SHA256}" "${STAGE_DIR}/uv.tar.gz"
  tar -xzf "${STAGE_DIR}/uv.tar.gz" -C "${STAGE_DIR}" "uv-aarch64-apple-darwin/uv"
  install -m 755 "${STAGE_DIR}/uv-aarch64-apple-darwin/uv" "${REL_DIR}/bin/uv"
  rm -rf "${STAGE_DIR}/uv.tar.gz" "${STAGE_DIR}/uv-aarch64-apple-darwin"
  "${REL_DIR}/bin/uv" --version | grep -q "^uv ${UV_VERSION} " || die "vendored uv does not report ${UV_VERSION}"

  fetch_verified "${NODE_URL}" "${NODE_SHA256}" "${STAGE_DIR}/node.tar.gz"
  mkdir -p "${REL_DIR}/node"
  tar -xzf "${STAGE_DIR}/node.tar.gz" -C "${REL_DIR}/node" --strip-components=1 \
    "node-v${NODE_VERSION}-darwin-arm64/bin/node" "node-v${NODE_VERSION}-darwin-arm64/LICENSE"
  rm -f "${STAGE_DIR}/node.tar.gz"
  "${REL_DIR}/node/bin/node" --version | grep -qx "v${NODE_VERSION}" || die "vendored node does not report v${NODE_VERSION}"

  if [ "${WITHOUT_FFMPEG}" = "1" ]; then
    log_warn "--without-ffmpeg: payload carries no ffmpeg; video transcodes depend on PATH"
  else
    case "${FFMPEG_SHA256}" in
      TODO*) die "FFMPEG_SHA256 in pins.sh is still a placeholder. Publish the static build to ${FFMPEG_URL}, record its sha256, or pass --without-ffmpeg." ;;
    esac
    fetch_verified "${FFMPEG_URL}" "${FFMPEG_SHA256}" "${REL_DIR}/bin/ffmpeg"
    chmod 755 "${REL_DIR}/bin/ffmpeg"
    FFMPEG_VENDORED=1
  fi

  if [ -n "${APP_SIGN_IDENTITY}" ]; then
    for bin in "${REL_DIR}/bin/uv" "${REL_DIR}/node/bin/node" "${REL_DIR}/bin/ffmpeg"; do
      [ -f "${bin}" ] || continue
      log_info "codesign $(basename "${bin}")"
      codesign --force --options runtime --timestamp --sign "${APP_SIGN_IDENTITY}" "${bin}" || die "codesign failed for ${bin}"
    done
  fi
fi

# ==============================================================================
# 6. release.env (read by preinstall/postinstall/CLI; never contains secrets)
# ==============================================================================
cat > "${REL_DIR}/release.env" <<EOF
PKG_ID="${PKG_ID}"
PKG_VERSION="${VERSION}"
WORKER_VERSION="${WORKER_VERSION}"
GIT_REVISION="${GIT_REVISION}"
BUILD_DATE="${BUILD_DATE}"
PYTHON_VERSION="${PYTHON_VERSION}"
UV_VERSION="${UV_VERSION}"
NODE_VERSION="${NODE_VERSION}"
FFMPEG_VENDORED="${FFMPEG_VENDORED}"
SKIP_DOWNLOADS="${SKIP_DOWNLOADS}"
GGUF_COMMIT="${GGUF_COMMIT}"
KREA2EDIT_COMMIT="${KREA2EDIT_COMMIT}"
MIN_MACOS_MAJOR="${MIN_MACOS_MAJOR}"
MIN_RAM_GB="${MIN_RAM_GB}"
DISK_HEADROOM_GB="${DISK_HEADROOM_GB}"
EOF
chmod 644 "${REL_DIR}/release.env"

# Strip anything a checkout may have left that must not ship. Extended
# attributes (Finder/provenance tags) would otherwise be packaged as AppleDouble
# "._*" entries next to every tagged file.
find "${REL_DIR}" -name '.DS_Store' -delete 2>/dev/null || true
find "${REL_DIR}" -name '__pycache__' -type d -prune -exec rm -rf {} + 2>/dev/null || true
xattr -rc "${ROOT_DIR}" 2>/dev/null || true
if find "${ROOT_DIR}" -name '._*' -print -quit | grep -q .; then
  die "AppleDouble files present in the stage root"
fi
# com.apple.provenance is kernel-managed and cannot be cleared: it is stamped on
# every file created by a process launched from a provenance-tracked app (an IDE
# or agent started via LaunchServices). pkgbuild then records a "._" AppleDouble
# shadow per entry; the Installer discards the attribute, so the installed tree
# is clean, but the BOM is noisy. Build from Terminal/ssh/CI for a clean BOM.
RESIDUAL_XATTRS="$(xattr -lr "${ROOT_DIR}" 2>/dev/null | sed -n 's/^.*: \([^:]*\):.*$/\1/p' | sort -u | tr '\n' ' ')"
case "${RESIDUAL_XATTRS}" in
  "") ;;
  "com.apple.provenance ") log_warn "Stage carries com.apple.provenance xattrs (provenance-tracked build shell); the BOM will list AppleDouble shadows" ;;
  *) die "stage still carries extended attributes after xattr -rc: ${RESIDUAL_XATTRS}" ;;
esac

# ==============================================================================
# 7. pkg scripts + component pkg
# ==============================================================================
install -m 755 "${HERE}/scripts/preinstall" "${SCRIPTS_DIR}/preinstall"
install -m 755 "${HERE}/scripts/postinstall" "${SCRIPTS_DIR}/postinstall"
install -m 644 "${REL_DIR}/release.env" "${SCRIPTS_DIR}/release.env"
for s in "${SCRIPTS_DIR}/preinstall" "${SCRIPTS_DIR}/postinstall" "${REL_DIR}/bin/sogni-worker" "${REL_DIR}/bin/sogni-worker-run" "${REL_DIR}/lib/install-lib.sh"; do
  bash -n "${s}" || die "syntax error in ${s}"
done

COMPONENT_PKG="${PKGS_DIR}/${PKG_NAME}-component.pkg"
log_info "pkgbuild ${COMPONENT_PKG}"
pkgbuild \
  --root "${ROOT_DIR}" \
  --scripts "${SCRIPTS_DIR}" \
  --identifier "${PKG_ID}" \
  --version "${VERSION}" \
  --install-location / \
  --ownership recommended \
  "${COMPONENT_PKG}" >/dev/null

# ==============================================================================
# 8. Distribution (product) pkg
# ==============================================================================
DIST_XML="${STAGE_DIR}/distribution.xml"
sed -e "s|__VERSION__|${VERSION}|g" \
    -e "s|__MIN_MACOS__|${MIN_MACOS_MAJOR}.0|g" \
    -e "s|__COMPONENT_PKG__|$(basename "${COMPONENT_PKG}")|g" \
    "${HERE}/distribution.xml.in" > "${DIST_XML}"

FINAL_PKG="${OUT_DIR}/${PKG_NAME}-${VERSION}.pkg"
rm -f "${FINAL_PKG}"
PRODUCT_ARGS=(--distribution "${DIST_XML}" --package-path "${PKGS_DIR}" --resources "${HERE}/resources" --version "${VERSION}")
if [ -n "${SIGN_IDENTITY}" ]; then
  PRODUCT_ARGS+=(--sign "${SIGN_IDENTITY}" --timestamp)
fi
log_info "productbuild ${FINAL_PKG}"
productbuild "${PRODUCT_ARGS[@]}" "${FINAL_PKG}" >/dev/null
[ -f "${FINAL_PKG}" ] || die "productbuild produced no package"

if [ -n "${SIGN_IDENTITY}" ]; then
  pkgutil --check-signature "${FINAL_PKG}" >/dev/null || die "signature check failed on ${FINAL_PKG}"
  log_success "Signed with ${SIGN_IDENTITY}"
fi

# ==============================================================================
# 9. Notarization (optional)
# ==============================================================================
if [ -n "${NOTARIZE_PROFILE}" ]; then
  command -v xcrun >/dev/null 2>&1 || die "xcrun (Xcode command line tools) required for notarization"
  log_info "notarytool submit --wait (profile ${NOTARIZE_PROFILE})"
  xcrun notarytool submit "${FINAL_PKG}" --keychain-profile "${NOTARIZE_PROFILE}" --wait || die "notarization failed"
  xcrun stapler staple "${FINAL_PKG}" || die "stapler failed"
  xcrun stapler validate "${FINAL_PKG}" >/dev/null || die "stapled ticket did not validate"
  log_success "Notarized and stapled"
fi

# ==============================================================================
# 10. Checksums + release manifest skeleton
# ==============================================================================
PKG_SHA256="$(sha256_of "${FINAL_PKG}")"
printf '%s  %s\n' "${PKG_SHA256}" "$(basename "${FINAL_PKG}")" > "${FINAL_PKG}.sha256"

SIGNATURE=""
if [ -n "${MINISIGN_KEY}" ]; then
  command -v minisign >/dev/null 2>&1 || die "minisign not installed"
  minisign -S -s "${MINISIGN_KEY}" -m "${FINAL_PKG}" -x "${FINAL_PKG}.minisig" || die "minisign signing failed"
  SIGNATURE="$(sed -n '2p' "${FINAL_PKG}.minisig")"
  log_success "minisign signature written to ${FINAL_PKG}.minisig"
fi

# TODO: pkgUrl must point at the real CDN location that the release pipeline
# uploads to; the manifest is served from https://api.sogni.ai/v1/worker/release/macos.
cat > "${OUT_DIR}/release-macos.json" <<EOF
{
  "version": "${VERSION}",
  "workerVersion": "${WORKER_VERSION}",
  "revision": "${GIT_REVISION}",
  "builtAt": "${BUILD_DATE}",
  "pkgUrl": "https://cdn.sogni.ai/worker/macos/$(basename "${FINAL_PKG}")",
  "sha256": "${PKG_SHA256}",
  "signature": "${SIGNATURE}",
  "minMacOS": "${MIN_MACOS_MAJOR}.0",
  "arch": "arm64"
}
EOF

log_success "Built ${FINAL_PKG} ($(du -h "${FINAL_PKG}" | cut -f1))"
log_info "sha256 ${PKG_SHA256}"
log_info "manifest ${OUT_DIR}/release-macos.json"
if [ "${UNSIGNED}" = "1" ]; then
  log_warn "UNSIGNED build: for local testing only (Gatekeeper will block it for end users)"
fi
if [ "${SKIP_DOWNLOADS}" = "1" ]; then
  log_warn "Payload has no uv/node/ffmpeg: this package cannot bootstrap on a real host"
fi
