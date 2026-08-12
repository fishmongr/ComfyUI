#!/bin/bash
set -Eeuo pipefail

INSTALLER_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PROJECT_ROOT="$(cd "$INSTALLER_DIR/.." && pwd)"
TEST_ROOT="$(mktemp -d)"
trap 'rm -rf "$TEST_ROOT"' EXIT

fail() {
  echo "FAIL: $*" >&2
  exit 1
}

# Package from an isolated tree so the regression test cannot modify the source
# checkout's dist directory.
mkdir -p "$TEST_ROOT/project/worker/scripts"
cp -a "$INSTALLER_DIR" "$TEST_ROOT/project/installer"
cp "$PROJECT_ROOT/worker/package.json" "$TEST_ROOT/project/worker/package.json"
cp "$PROJECT_ROOT/worker/scripts/pack-installer.js" "$TEST_ROOT/project/worker/scripts/pack-installer.js"

version="$(tr -d '[:space:]' < "$INSTALLER_DIR/VERSION")"
(
  cd "$TEST_ROOT/project/worker"
  node scripts/pack-installer.js linux --no-upload >/dev/null
)
archive="$TEST_ROOT/project/dist/sogni-fast-worker-linux-$version.tar.gz"
[ -f "$archive" ] || fail "Linux installer archive was not created"

# The updater shipped in 1.0.159 rejects every top-level filename outside this
# exact set. Validate the real packaged archive against that deployed contract.
declare -a expected_files=(
  README.md
  VERSION
  check-installer-update.sh
  docker-compose.yaml
  worker-compose.sh
  worker-debug.sh
  worker-generator.sh
  worker-install.sh
  worker-restart.sh
  worker-start.sh
  worker-stop.sh
  worker-uninstall.sh
  worker-update-checker.sh
)
mapfile -t actual_files < <(
  tar -tzf "$archive" |
    sed -n 's#^sogni-fast-worker/##p' |
    awk 'NF' |
    sort
)
mapfile -t expected_files < <(printf '%s\n' "${expected_files[@]}" | sort)

if [ "$(printf '%s\n' "${actual_files[@]}")" != "$(printf '%s\n' "${expected_files[@]}")" ]; then
  printf 'Expected legacy-compatible files:\n%s\n' "$(printf '%s\n' "${expected_files[@]}")" >&2
  printf 'Actual packaged files:\n%s\n' "$(printf '%s\n' "${actual_files[@]}")" >&2
  fail "Linux installer archive changed the deployed 1.0.159 filename contract"
fi

mkdir -p "$TEST_ROOT/extracted"
tar -xzf "$archive" -C "$TEST_ROOT/extracted" --strip-components=1
[ ! -e "$TEST_ROOT/extracted/worker-image-selector.sh" ] || \
  fail "Linux archive contains the selector file rejected by 1.0.159"
bash -c '
  source "$1/worker-compose.sh"
  declare -F sogni_worker_recommended_image >/dev/null
  declare -F sogni_worker_reconcile_compose_image >/dev/null
' _ "$TEST_ROOT/extracted" || fail "packaged worker-compose.sh is missing image-selection helpers"

echo "PASS: Linux package preserves the deployed 1.0.159 updater filename contract"
