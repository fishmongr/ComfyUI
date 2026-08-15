#!/bin/bash
set -Eeuo pipefail

INSTALLER_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TEST_ROOT="$(mktemp -d)"
trap 'rm -rf "$TEST_ROOT"' EXIT

fail() {
  echo "FAIL: $*" >&2
  exit 1
}

assert_contains() {
  local file="$1"
  local expected="$2"
  grep -Fq -- "$expected" "$file" || fail "$file does not contain: $expected"
}

PACKAGE_ROOT="$TEST_ROOT/package/sogni-fast-worker"
TARGET_DIR="$TEST_ROOT/existing-install"
mkdir -p "$PACKAGE_ROOT" "$TARGET_DIR"

for file in VERSION docker-compose.yaml worker-compose.sh worker-install.sh worker-start.sh worker-stop.sh \
  worker-restart.sh worker-debug.sh worker-generator.sh worker-uninstall.sh worker-update-checker.sh \
  check-installer-update.sh README.md; do
  cp "$INSTALLER_DIR/$file" "$PACKAGE_ROOT/$file"
done
tar -czf "$TEST_ROOT/installer.tar.gz" -C "$TEST_ROOT/package" sogni-fast-worker

cp "$INSTALLER_DIR/check-installer-update.sh" "$TARGET_DIR/"
printf 'existing-default-compose\n' > "$TARGET_DIR/docker-compose.yaml"
printf 'existing-generated-compose\n' > "$TARGET_DIR/docker-compose-generated.yml"
printf 'API_KEY=base\nNFT_TOKEN_ID=base-token\n' > "$TARGET_DIR/.env"
printf 'API_KEY=key-0\nNFT_TOKEN_ID=token-0\nGPU_INDEX=0\nGPU_COUNT=2\n' > "$TARGET_DIR/.env0"
printf 'API_KEY=key-1\nNFT_TOKEN_ID=token-1\nGPU_INDEX=1\nGPU_COUNT=2\n' > "$TARGET_DIR/.env1"
printf 'old-start\n' > "$TARGET_DIR/worker-start.sh"
mkdir -p "$TARGET_DIR/comfy-data0" "$TARGET_DIR/comfy-data1" "$TARGET_DIR/comfy-data-models"
printf 'data-0\n' > "$TARGET_DIR/comfy-data0/sentinel"
printf 'data-1\n' > "$TARGET_DIR/comfy-data1/sentinel"
printf 'models\n' > "$TARGET_DIR/comfy-data-models/sentinel"

protected_hashes() {
  (
    cd "$TARGET_DIR"
    for path in docker-compose.yaml docker-compose-generated.yml .env .env0 .env1 \
      comfy-data0/sentinel comfy-data1/sentinel comfy-data-models/sentinel; do
      stat -c '%n|%F|%a' "$path"
      sha256sum "$path"
    done
  )
}

BEFORE_PROTECTED="$(protected_hashes)"
(
  cd "$TARGET_DIR"
  bash ./check-installer-update.sh --dry-run-archive "$TEST_ROOT/installer.tar.gz"
) > "$TEST_ROOT/dry-run.log"
assert_contains "$TEST_ROOT/dry-run.log" "Dry run passed"
[ "$BEFORE_PROTECTED" = "$(protected_hashes)" ] || fail "dry run changed protected installation state"

for run in 1 2; do
  (
    cd "$TARGET_DIR"
    bash ./check-installer-update.sh --apply-archive "$TEST_ROOT/installer.tar.gz"
  ) > "$TEST_ROOT/apply-$run.log"
  assert_contains "$TEST_ROOT/apply-$run.log" "Preserving your existing Compose configuration"
  assert_contains "$TEST_ROOT/apply-$run.log" "Update applied successfully"
  [ "$BEFORE_PROTECTED" = "$(protected_hashes)" ] || fail "update run $run changed protected installation state"
done

# A supported single-GPU Comfy Compose file receives the same managed NGX
# capability without replacing its installation-specific settings.
NGX_TARGET="$TEST_ROOT/existing-single-ngx"
NGX_BIN="$TEST_ROOT/ngx-bin"
mkdir -p "$NGX_TARGET" "$NGX_BIN"
cp "$INSTALLER_DIR/check-installer-update.sh" "$NGX_TARGET/"
cp "$INSTALLER_DIR/tests/fixtures/docker" "$NGX_BIN/"
chmod +x "$NGX_TARGET/check-installer-update.sh" "$NGX_BIN/docker"
cat > "$NGX_TARGET/docker-compose.yaml" <<'COMPOSE'
services:
  server:
    image: sogni/comfy-worker:latest
    restart: "no"
    volumes:
      - ./custom-data:/data
COMPOSE
printf 'API_KEY=single-key\nNFT_TOKEN_ID=single-token\n' > "$NGX_TARGET/.env"
for run in 1 2; do
  PATH="$NGX_BIN:$PATH" MOCK_DOCKER_LOG="$TEST_ROOT/ngx-docker.log" \
    bash "$NGX_TARGET/check-installer-update.sh" --apply-archive "$TEST_ROOT/installer.tar.gz" \
    > "$TEST_ROOT/ngx-update-$run.log"
  assert_contains "$NGX_TARGET/docker-compose.yaml" "- NVIDIA_DRIVER_CAPABILITIES=compute,utility,ngx"
  assert_contains "$NGX_TARGET/docker-compose.yaml" "restart: \"no\""
  assert_contains "$NGX_TARGET/docker-compose.yaml" "- ./custom-data:/data"
  if [ "$run" -eq 1 ]; then
    ngx_after_first="$(sha256sum "$NGX_TARGET/docker-compose.yaml")"
  else
    [ "$ngx_after_first" = "$(sha256sum "$NGX_TARGET/docker-compose.yaml")" ] || \
      fail "repeated update changed the already-migrated single-GPU Compose file"
  fi
done


# An updater newly installed by an older release cannot migrate within the old
# process. The mandatory command re-run must therefore migrate before reporting
# that the newly installed version is current.
BOOTSTRAP_TARGET="$TEST_ROOT/bootstrap-multi-ngx"
mkdir -p "$BOOTSTRAP_TARGET"
cp "$INSTALLER_DIR/check-installer-update.sh" "$INSTALLER_DIR/VERSION" "$BOOTSTRAP_TARGET/"
cat > "$BOOTSTRAP_TARGET/docker-compose-generated.yml" <<'COMPOSE'
x-worker-base: &worker-base
  image: sogni/comfy-worker:latest
services:
  worker0:
    <<: *worker-base
    environment:
      - CUDA_VISIBLE_DEVICES=0
  worker1:
    <<: *worker-base
    environment:
      - CUDA_VISIBLE_DEVICES=1
COMPOSE
cat > "$NGX_BIN/curl" <<'MOCK_CURL'
#!/bin/bash
printf '{"downloadSogniWorker":"%s"}\n' "${MOCK_REMOTE_VERSION:?}"
MOCK_CURL
chmod +x "$NGX_BIN/curl"
PATH="$NGX_BIN:$PATH" MOCK_DOCKER_LOG="$TEST_ROOT/bootstrap-docker.log" \
  MOCK_REMOTE_VERSION="$(tr -d '[:space:]' < "$INSTALLER_DIR/VERSION")" \
  bash "$BOOTSTRAP_TARGET/check-installer-update.sh" > "$TEST_ROOT/bootstrap-update.log"
assert_contains "$TEST_ROOT/bootstrap-update.log" "Installer is up to date"
[ "$(grep -Fc -- '- NVIDIA_DRIVER_CAPABILITIES=compute,utility,ngx' "$BOOTSTRAP_TARGET/docker-compose-generated.yml")" -eq 2 ] || \
  fail "the post-update command re-run did not migrate both GPU workers"

cmp "$PACKAGE_ROOT/worker-start.sh" "$TARGET_DIR/worker-start.sh" || fail "worker-start.sh was not updated"
cmp "$PACKAGE_ROOT/worker-compose.sh" "$TARGET_DIR/worker-compose.sh" || fail "worker-compose.sh was not installed"
[ ! -e "$TARGET_DIR/worker-image-selector.sh" ] || fail "Linux update introduced a file rejected by legacy updaters"

PROTECTED_PACKAGE_ROOT="$TEST_ROOT/protected-package/sogni-fast-worker"
mkdir -p "$PROTECTED_PACKAGE_ROOT"
cp "$PACKAGE_ROOT"/* "$PROTECTED_PACKAGE_ROOT/"
printf 'should-never-install\n' > "$PROTECTED_PACKAGE_ROOT/.env0"
tar -czf "$TEST_ROOT/protected-installer.tar.gz" -C "$TEST_ROOT/protected-package" sogni-fast-worker
if (
  cd "$TARGET_DIR"
  bash ./check-installer-update.sh --dry-run-archive "$TEST_ROOT/protected-installer.tar.gz"
) > "$TEST_ROOT/protected.log" 2>&1; then
  fail "archive containing .env0 should have been rejected"
fi
assert_contains "$TEST_ROOT/protected.log" "protected installation state: .env0"
[ "$BEFORE_PROTECTED" = "$(protected_hashes)" ] || fail "rejected archive changed protected installation state"

make_invalid_archive() {
  local case_name="$1"
  local case_root="$TEST_ROOT/$case_name/sogni-fast-worker"
  mkdir -p "$case_root"
  cp -a "$PACKAGE_ROOT"/. "$case_root/"
  printf '%s\n' "$case_root"
}

MISSING_ROOT="$(make_invalid_archive missing-package)"
rm "$MISSING_ROOT/worker-restart.sh"
tar -czf "$TEST_ROOT/missing-installer.tar.gz" -C "$(dirname "$MISSING_ROOT")" sogni-fast-worker
if bash "$TARGET_DIR/check-installer-update.sh" --dry-run-archive "$TEST_ROOT/missing-installer.tar.gz" \
  >"$TEST_ROOT/missing.log" 2>&1; then
  fail "archive missing a required script should have been rejected"
fi
assert_contains "$TEST_ROOT/missing.log" "missing worker-restart.sh"

UNEXPECTED_ROOT="$(make_invalid_archive unexpected-package)"
printf 'unexpected\n' > "$UNEXPECTED_ROOT/not-managed.txt"
tar -czf "$TEST_ROOT/unexpected-installer.tar.gz" -C "$(dirname "$UNEXPECTED_ROOT")" sogni-fast-worker
if bash "$TARGET_DIR/check-installer-update.sh" --dry-run-archive "$TEST_ROOT/unexpected-installer.tar.gz" \
  >"$TEST_ROOT/unexpected.log" 2>&1; then
  fail "archive containing an unexpected file should have been rejected"
fi
assert_contains "$TEST_ROOT/unexpected.log" "unexpected top-level file: not-managed.txt"

SYMLINK_ROOT="$(make_invalid_archive symlink-package)"
rm "$SYMLINK_ROOT/README.md"
ln -s VERSION "$SYMLINK_ROOT/README.md"
tar -czf "$TEST_ROOT/symlink-installer.tar.gz" -C "$(dirname "$SYMLINK_ROOT")" sogni-fast-worker
if bash "$TARGET_DIR/check-installer-update.sh" --dry-run-archive "$TEST_ROOT/symlink-installer.tar.gz" \
  >"$TEST_ROOT/symlink.log" 2>&1; then
  fail "archive containing a symlink should have been rejected"
fi
assert_contains "$TEST_ROOT/symlink.log" "link or unsupported entry type"

# Applying to an installation that uses the alternate standard .yml suffix
# must preserve it and must not add the packaged .yaml template.
ALT_TARGET="$TEST_ROOT/existing-yml-install"
mkdir -p "$ALT_TARGET"
cp "$INSTALLER_DIR/check-installer-update.sh" "$ALT_TARGET/"
printf 'existing-yml-compose\n' > "$ALT_TARGET/docker-compose.yml"
yml_before="$(sha256sum "$ALT_TARGET/docker-compose.yml")"
bash "$ALT_TARGET/check-installer-update.sh" --apply-archive "$TEST_ROOT/installer.tar.gz" \
  >"$TEST_ROOT/alternate-yml.log"
[ "$yml_before" = "$(sha256sum "$ALT_TARGET/docker-compose.yml")" ] || fail "docker-compose.yml was changed"
[ ! -e "$ALT_TARGET/docker-compose.yaml" ] || fail "template docker-compose.yaml was added beside existing .yml"

# Force one managed-file copy to fail after earlier files were installed. The
# updater must restore all old files and remove every newly-added script.
ROLLBACK_TARGET="$TEST_ROOT/rollback-install"
FAIL_BIN="$TEST_ROOT/fail-bin"
mkdir -p "$ROLLBACK_TARGET" "$FAIL_BIN"
cp "$INSTALLER_DIR/check-installer-update.sh" "$ROLLBACK_TARGET/"
printf 'old-version\n' > "$ROLLBACK_TARGET/VERSION"
printf 'old-readme\n' > "$ROLLBACK_TARGET/README.md"
printf 'old-start\n' > "$ROLLBACK_TARGET/worker-start.sh"
printf 'existing-compose\n' > "$ROLLBACK_TARGET/docker-compose.yaml"
rollback_before="$(
  cd "$ROLLBACK_TARGET"
  for path in VERSION README.md worker-start.sh docker-compose.yaml check-installer-update.sh; do
    stat -c '%n|%F|%a' "$path"
    sha256sum "$path"
  done
)"
cat > "$FAIL_BIN/cp" <<'FAIL_CP'
#!/bin/bash
set -Eeuo pipefail
source_path="${@: -2:1}"
destination="${@: -1}"
if [ "$(basename "$source_path")" = "worker-start.sh" ] && [ "$destination" = "${FAIL_CP_DEST:?}" ] && \
   [[ "$source_path" == *sogni-fast-worker-update* ]]; then
  exit 73
fi
exec /bin/cp "$@"
FAIL_CP
chmod +x "$FAIL_BIN/cp"
if PATH="$FAIL_BIN:$PATH" FAIL_CP_DEST="$ROLLBACK_TARGET/worker-start.sh" \
  bash "$ROLLBACK_TARGET/check-installer-update.sh" --apply-archive "$TEST_ROOT/installer.tar.gz" \
  >"$TEST_ROOT/rollback.log" 2>&1; then
  fail "forced managed-file copy failure should have failed the update"
fi
assert_contains "$TEST_ROOT/rollback.log" "restoring the previous installer files"
rollback_after="$(
  cd "$ROLLBACK_TARGET"
  for path in VERSION README.md worker-start.sh docker-compose.yaml check-installer-update.sh; do
    stat -c '%n|%F|%a' "$path"
    sha256sum "$path"
  done
)"
[ "$rollback_before" = "$rollback_after" ] || fail "failed update did not restore original installer files"
[ ! -e "$ROLLBACK_TARGET/worker-compose.sh" ] || fail "failed update left a newly-added installer script"
[ "$BEFORE_PROTECTED" = "$(protected_hashes)" ] || fail "negative archive tests changed protected state"

echo "PASS: installer archive validation, rollback, and repeated apply preserve existing installation state"
