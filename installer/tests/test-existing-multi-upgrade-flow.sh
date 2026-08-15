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
TARGET_DIR="$TEST_ROOT/existing-2gpu/installer"
BIN_DIR="$TEST_ROOT/bin"
mkdir -p "$PACKAGE_ROOT" "$TARGET_DIR" "$BIN_DIR"

for file in VERSION docker-compose.yaml README.md check-installer-update.sh worker-debug.sh \
  worker-generator.sh worker-install.sh worker-compose.sh worker-restart.sh worker-start.sh \
  worker-stop.sh worker-uninstall.sh worker-update-checker.sh; do
  cp "$INSTALLER_DIR/$file" "$PACKAGE_ROOT/$file"
done
tar -czf "$TEST_ROOT/installer.tar.gz" -C "$TEST_ROOT/package" sogni-fast-worker

cp "$INSTALLER_DIR/check-installer-update.sh" "$TARGET_DIR/"
cp "$INSTALLER_DIR/tests/fixtures/docker" "$BIN_DIR/"
cp "$INSTALLER_DIR/tests/fixtures/nvidia-smi" "$BIN_DIR/"
chmod +x "$TARGET_DIR/check-installer-update.sh" "$BIN_DIR/"*

printf 'legacy-version\n' > "$TARGET_DIR/VERSION"
cat > "$TARGET_DIR/docker-compose.yaml" <<'COMPOSE'
services:
  server:
    image: sogni/comfy-worker:latest
    restart: "no"
    volumes:
      - ./single-gpu-data:/data
COMPOSE
cat > "$TARGET_DIR/docker-compose-generated.yml" <<'COMPOSE'
x-worker-base: &worker-base
  image: sogni/comfy-worker:latest
services:
  worker0:
    <<: *worker-base
    env_file: [.env0]
    volumes:
      - ./comfy-data0:/data
      - ./data-models:/data-models
    environment:
      - CUDA_VISIBLE_DEVICES=0
  worker1:
    <<: *worker-base
    env_file: [.env1]
    volumes:
      - ./comfy-data1:/data
      - ./data-models:/data-models
    environment:
      CUDA_VISIBLE_DEVICES: "1"
      CUSTOM_ENV: keep-me
  update_checker:
    image: alpine:latest
COMPOSE
printf 'API_KEY=base-key\nNFT_TOKEN_ID=base-token\nBASE_SENTINEL=keep\n' > "$TARGET_DIR/.env"
printf 'API_KEY=key-0\nNFT_TOKEN_ID=token-0\nGPU_INDEX=0\nGPU_COUNT=2\nENV_SENTINEL=zero\n' > "$TARGET_DIR/.env0"
printf 'API_KEY=key-1\nNFT_TOKEN_ID=token-1\nGPU_INDEX=1\nGPU_COUNT=2\nENV_SENTINEL=one\n' > "$TARGET_DIR/.env1"
chmod 600 "$TARGET_DIR/.env" "$TARGET_DIR/.env0" "$TARGET_DIR/.env1"
mkdir -p "$TARGET_DIR/comfy-data0" "$TARGET_DIR/comfy-data1" "$TARGET_DIR/data-models" \
  "$TARGET_DIR/comfy-input" "$TARGET_DIR/comfy-output"
printf 'data-zero\n' > "$TARGET_DIR/comfy-data0/sentinel"
printf 'data-one\n' > "$TARGET_DIR/comfy-data1/sentinel"
printf '438gb-model-store-sentinel\n' > "$TARGET_DIR/data-models/sentinel"

protected_snapshot() {
  (
    cd "$TARGET_DIR"
    for path in .env .env0 .env1 comfy-data0/sentinel comfy-data1/sentinel \
      data-models/sentinel; do
      stat -c '%n|%F|%a' "$path"
      sha256sum "$path"
    done
  )
}

before="$(protected_snapshot)"
generated_after_first=""
standard_after_first=""
for run in 1 2; do
  (
    cd "$TEST_ROOT"
    PATH="$BIN_DIR:$PATH" MOCK_DOCKER_LOG="$TEST_ROOT/docker.log" \
      bash "$TARGET_DIR/check-installer-update.sh" --apply-archive "$TEST_ROOT/installer.tar.gz"
  ) > "$TEST_ROOT/update-$run.log"
  assert_contains "$TEST_ROOT/update-$run.log" "Update applied successfully"
  [ "$before" = "$(protected_snapshot)" ] || fail "archive apply $run changed protected 2-GPU state"
  [ "$(grep -c 'NVIDIA_DRIVER_CAPABILITIES.*compute,utility,ngx' "$TARGET_DIR/docker-compose-generated.yml")" -eq 2 ] || \
    fail "archive apply $run did not grant ngx to both GPU workers"
  [ "$(grep -c 'NVIDIA_DRIVER_CAPABILITIES.*compute,utility,ngx' "$TARGET_DIR/docker-compose.yaml")" -eq 1 ] || \
    fail "archive apply $run did not migrate the preserved standard Compose file"
  assert_contains "$TARGET_DIR/docker-compose-generated.yml" "CUSTOM_ENV: keep-me"
  assert_contains "$TARGET_DIR/docker-compose.yaml" "restart: \"no\""
  assert_contains "$TARGET_DIR/docker-compose.yaml" "- ./single-gpu-data:/data"
  if [ "$run" -eq 1 ]; then
    generated_after_first="$(sha256sum "$TARGET_DIR/docker-compose-generated.yml")"
    standard_after_first="$(sha256sum "$TARGET_DIR/docker-compose.yaml")"
  else
    [ "$generated_after_first" = "$(sha256sum "$TARGET_DIR/docker-compose-generated.yml")" ] || \
      fail "repeated archive apply changed the already-migrated multi-GPU Compose file"
    [ "$standard_after_first" = "$(sha256sum "$TARGET_DIR/docker-compose.yaml")" ] || \
      fail "repeated archive apply changed the already-migrated standard Compose file"
  fi
done

: > "$TEST_ROOT/docker.log"
(
  cd "$TEST_ROOT"
  PATH="$BIN_DIR:$PATH" MOCK_DOCKER_LOG="$TEST_ROOT/docker.log" MOCK_INSTALL_FLOW=1 \
    bash "$TARGET_DIR/worker-install.sh" --dry-run
) > "$TEST_ROOT/install-dry-run.log"
assert_contains "$TEST_ROOT/install-dry-run.log" "Dry run complete"

for run in 1 2; do
  (
    cd "$TEST_ROOT"
    PATH="$BIN_DIR:$PATH" MOCK_DOCKER_LOG="$TEST_ROOT/docker.log" MOCK_INSTALL_FLOW=1 \
      bash "$TARGET_DIR/worker-install.sh" --skip-update-check --yes
  ) > "$TEST_ROOT/install-$run.log"
  assert_contains "$TEST_ROOT/install-$run.log" "Detected an existing multi-GPU Sogni installation"
  assert_contains "$TEST_ROOT/install-$run.log" "Existing multi-GPU installation validated successfully"
  assert_contains "$TEST_ROOT/install-$run.log" "--yes does not restart production workers"
done

[ "$before" = "$(protected_snapshot)" ] || fail "newly installed worker-install changed protected 2-GPU state"
[ "$generated_after_first" = "$(sha256sum "$TARGET_DIR/docker-compose-generated.yml")" ] || \
  fail "existing-install validation changed the migrated multi-GPU Compose file"
[ "$standard_after_first" = "$(sha256sum "$TARGET_DIR/docker-compose.yaml")" ] || \
  fail "existing-install validation changed the migrated standard Compose file"
if grep -Eq '(^| )up -d|(^| )down( |$)' "$TEST_ROOT/docker.log"; then
  fail "validation-only installer flow started or stopped worker containers"
fi

echo "PASS: repeated archive updates and installer validation preserve an existing data-models 2-GPU install"
