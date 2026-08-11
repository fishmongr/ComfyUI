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

assert_not_contains() {
  local file="$1"
  local unexpected="$2"
  if grep -Fq -- "$unexpected" "$file"; then
    fail "$file unexpectedly contains: $unexpected"
  fi
}

CASE_DIR="$TEST_ROOT/existing-multi"
BIN_DIR="$TEST_ROOT/bin"
mkdir -p "$CASE_DIR" "$BIN_DIR"

cp "$INSTALLER_DIR/worker-install.sh" "$CASE_DIR/"
cp "$INSTALLER_DIR/worker-compose.sh" "$CASE_DIR/"
cp "$INSTALLER_DIR/worker-image-selector.sh" "$CASE_DIR/"
cp "$INSTALLER_DIR/tests/fixtures/docker" "$BIN_DIR/"
cp "$INSTALLER_DIR/tests/fixtures/nvidia-smi" "$BIN_DIR/"
chmod +x "$CASE_DIR"/*.sh "$BIN_DIR"/*

touch "$CASE_DIR/docker-compose.yaml"
touch "$CASE_DIR/docker-compose-generated.yml"
printf 'API_KEY=base-key\nNFT_TOKEN_ID=base-token\nBASE_SENTINEL=keep\n' > "$CASE_DIR/.env"
printf 'API_KEY=key-0\nNFT_TOKEN_ID=token-0\nGPU_INDEX=0\nGPU_COUNT=2\nENV_SENTINEL=zero\n' > "$CASE_DIR/.env0"
printf 'API_KEY=key-1\nNFT_TOKEN_ID=token-1\nGPU_INDEX=1\nGPU_COUNT=2\nENV_SENTINEL=one\n' > "$CASE_DIR/.env1"
mkdir -p "$CASE_DIR/comfy-data0" "$CASE_DIR/comfy-data1" "$CASE_DIR/comfy-data-models" "$CASE_DIR/comfy-input" "$CASE_DIR/comfy-output"
printf 'data-0\n' > "$CASE_DIR/comfy-data0/sentinel"
printf 'data-1\n' > "$CASE_DIR/comfy-data1/sentinel"
printf 'models\n' > "$CASE_DIR/comfy-data-models/sentinel"

state_hashes() {
  (
    cd "$CASE_DIR"
    sha256sum docker-compose.yaml docker-compose-generated.yml .env .env0 .env1 \
      comfy-data0/sentinel comfy-data1/sentinel comfy-data-models/sentinel
  )
}

BEFORE_HASHES="$(state_hashes)"
: > "$TEST_ROOT/docker.log"

(
  cd "$TEST_ROOT"
  PATH="$BIN_DIR:$PATH" \
    MOCK_DOCKER_LOG="$TEST_ROOT/docker.log" \
    MOCK_INSTALL_FLOW=1 \
    bash "$CASE_DIR/worker-install.sh" --dry-run
) > "$TEST_ROOT/install-dry-run.log"
assert_contains "$TEST_ROOT/install-dry-run.log" "Dry run complete"
[ "$BEFORE_HASHES" = "$(state_hashes)" ] || fail "installer dry run changed existing state"

for run in 1 2; do
  (
    cd "$CASE_DIR"
    PATH="$BIN_DIR:$PATH" \
      MOCK_DOCKER_LOG="$TEST_ROOT/docker.log" \
      MOCK_INSTALL_FLOW=1 \
      bash ./worker-install.sh --skip-update-check --yes
  ) > "$TEST_ROOT/install-$run.log"

  assert_contains "$TEST_ROOT/install-$run.log" "Detected an existing multi-GPU Sogni installation"
  assert_contains "$TEST_ROOT/install-$run.log" "Existing multi-GPU installation validated successfully"
  assert_contains "$TEST_ROOT/install-$run.log" "No Compose, credential, model, or data files were rewritten"
  assert_contains "$TEST_ROOT/install-$run.log" "--yes does not restart production workers"
done

(
  cd "$CASE_DIR"
  PATH="$BIN_DIR:$PATH" \
    MOCK_DOCKER_LOG="$TEST_ROOT/docker.log" \
    MOCK_INSTALL_FLOW=1 \
    MOCK_WORKERS_STOPPED=1 \
    bash ./worker-install.sh --skip-update-check --yes
) > "$TEST_ROOT/install-stopped.log"
assert_contains "$TEST_ROOT/install-stopped.log" "Workers are not all running; --yes does not start production workers automatically"

AFTER_HASHES="$(state_hashes)"
[ "$BEFORE_HASHES" = "$AFTER_HASHES" ] || fail "existing multi-GPU state changed across repeated installs"
assert_not_contains "$TEST_ROOT/docker.log" " up -d"
assert_not_contains "$TEST_ROOT/docker.log" " down"

echo "PASS: repeated worker-install runs detect and preserve an existing multi-GPU installation"
