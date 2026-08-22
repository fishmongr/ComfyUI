#!/bin/bash
# bash -n over every shell script in installer/macos plus plist / XML lint.
set -Eeuo pipefail

MACOS_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

fail() {
  echo "FAIL: $*" >&2
  exit 1
}

checked=0
for f in \
  "${MACOS_DIR}/build-pkg.sh" \
  "${MACOS_DIR}/refresh-lock.sh" \
  "${MACOS_DIR}/pins.sh" \
  "${MACOS_DIR}"/bin/* \
  "${MACOS_DIR}"/lib/*.sh \
  "${MACOS_DIR}"/scripts/* \
  "${MACOS_DIR}"/tests/*.sh; do
  [ -f "${f}" ] || continue
  bash -n "${f}" || fail "syntax error in ${f}"
  head -n1 "${f}" | grep -q '^#!/' || fail "missing shebang in ${f}"
  checked=$((checked + 1))
done

# Every script that launchd or the pkg runs must target macOS' /bin/bash 3.2:
# reject bash-4-only constructs that would fail at runtime, not at -n time.
for f in "${MACOS_DIR}"/bin/* "${MACOS_DIR}"/lib/*.sh "${MACOS_DIR}"/scripts/*; do
  if grep -nE '^[^#]*(declare -A|mapfile|readarray|\$\{[A-Za-z_]+(,,|\^\^)\}|\[\[ -v )' "${f}" >/dev/null; then
    fail "bash-4-only construct in ${f}: $(grep -nE '^[^#]*(declare -A|mapfile|readarray|\$\{[A-Za-z_]+(,,|\^\^)\}|\[\[ -v )' "${f}" | head -n1)"
  fi
done

plutil -lint "${MACOS_DIR}/com.sogni.worker.plist" >/dev/null || fail "com.sogni.worker.plist does not lint"
if command -v xmllint >/dev/null 2>&1; then
  xmllint --noout "${MACOS_DIR}/distribution.xml.in" || fail "distribution.xml.in is not well-formed XML"
fi

[ -f "${MACOS_DIR}/requirements-macos.lock" ] || fail "requirements-macos.lock missing"
grep -q -- '--hash=sha256:' "${MACOS_DIR}/requirements-macos.lock" || fail "requirements-macos.lock has no hashes"
grep -q '^torch==' "${MACOS_DIR}/requirements-macos.lock" || fail "requirements-macos.lock does not pin torch"

# Patches directory must carry the four Sogni GGUF commits.
patch_count="$(ls -1 "${MACOS_DIR}"/patches/comfyui-gguf/*.patch 2>/dev/null | wc -l | tr -d ' ')"
[ "${patch_count}" -ge 4 ] || fail "expected >= 4 ComfyUI-GGUF patches, found ${patch_count}"

# Pins must be real sha256 hex for everything the build fetches unconditionally.
# shellcheck disable=SC1091
. "${MACOS_DIR}/pins.sh"
for v in UV_SHA256 NODE_SHA256; do
  eval "val=\${${v}}"
  echo "${val}" | grep -qE '^[0-9a-f]{64}$' || fail "${v} is not a sha256 (${val})"
done
echo "${PYTHON_VERSION}" | grep -qE '^3\.12\.[0-9]+$' || fail "PYTHON_VERSION '${PYTHON_VERSION}' is not a 3.12.x pin"

echo "PASS: ${checked} scripts parse under bash -n; plist/XML/lock/pins validated"
