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

make_case() {
  local case_dir="$1"
  mkdir -p "$case_dir/bin"
  cp "$INSTALLER_DIR/worker-generator.sh" "$case_dir/"
  cp "$INSTALLER_DIR/worker-image-selector.sh" "$case_dir/"
  cp "$INSTALLER_DIR/tests/fixtures/docker" "$case_dir/bin/docker"
  cp "$INSTALLER_DIR/tests/fixtures/nvidia-smi" "$case_dir/bin/nvidia-smi"
  chmod +x "$case_dir/worker-generator.sh" "$case_dir/bin/"*
}

state_snapshot() {
  local case_dir="$1"
  (
    cd "$case_dir"
    find . -mindepth 1 -maxdepth 3 ! -path './bin*' ! -name '*.log' -printf '%P|%y|%m|' \
      -exec sha256sum {} \; 2>/dev/null | sort
  )
}

# Bad counts must fail before any generated configuration, credentials, or
# data directories are created.
for bad_count in 0 -1 nope 3; do
  case_dir="$TEST_ROOT/invalid-${bad_count//[^a-zA-Z0-9]/x}"
  make_case "$case_dir"
  before="$(state_snapshot "$case_dir")"
  if (
    cd "$TEST_ROOT"
    PATH="$case_dir/bin:$PATH" MOCK_DOCKER_LOG="$case_dir/docker.log" \
      bash "$case_dir/worker-generator.sh" --skip-update-check "$bad_count"
  ) >"$case_dir/run.log" 2>&1; then
    fail "GPU count $bad_count should have been rejected"
  fi
  [ "$before" = "$(state_snapshot "$case_dir")" ] || fail "bad GPU count $bad_count changed installer state"
done

# A Docker Compose validation failure must preserve an existing custom image,
# custom model mount, credentials, modes, and directory layout byte-for-byte.
FAIL_DIR="$TEST_ROOT/config-failure"
make_case "$FAIL_DIR"
cat > "$FAIL_DIR/docker-compose-generated.yml" <<'COMPOSE'
x-worker-base: &worker-base
  image: sogni/comfy-worker:custom-safe
services:
  worker0:
    <<: *worker-base
    volumes:
      - ./data-models:/data-models
COMPOSE
printf 'API_KEY=key-0\nNFT_TOKEN_ID=token-0\nGPU_INDEX=9\nGPU_COUNT=9\n' > "$FAIL_DIR/.env0"
printf 'API_KEY=key-1\nNFT_TOKEN_ID=token-1\nGPU_INDEX=9\nGPU_COUNT=9\n' > "$FAIL_DIR/.env1"
chmod 640 "$FAIL_DIR/.env0" "$FAIL_DIR/.env1"
mkdir -p "$FAIL_DIR/data-models"
printf 'model-sentinel\n' > "$FAIL_DIR/data-models/sentinel"
failure_before="$(state_snapshot "$FAIL_DIR")"
if (
  cd "$TEST_ROOT"
  PATH="$FAIL_DIR/bin:$PATH" MOCK_DOCKER_LOG="$FAIL_DIR/docker.log" \
    MOCK_CONFIG_IMAGE=sogni/comfy-worker:custom-safe MOCK_STAGED_CONFIG_FAIL=1 \
    bash "$FAIL_DIR/worker-generator.sh" --skip-update-check 2
) >"$FAIL_DIR/run.log" 2>&1; then
  fail "mocked Compose validation failure should have failed"
fi
assert_contains "$FAIL_DIR/run.log" "Existing configuration was not changed"
[ "$failure_before" = "$(state_snapshot "$FAIL_DIR")" ] || fail "Compose validation failure changed existing state"

# A valid deliberate regeneration preserves the custom image/model bind and
# credentials while correcting only GPU metadata. Repeating it remains safe.
SUCCESS_DIR="$TEST_ROOT/success"
make_case "$SUCCESS_DIR"
cp "$FAIL_DIR/docker-compose-generated.yml" "$SUCCESS_DIR/"
cp -p "$FAIL_DIR/.env0" "$FAIL_DIR/.env1" "$SUCCESS_DIR/"
mkdir -p "$SUCCESS_DIR/data-models"
printf 'model-sentinel\n' > "$SUCCESS_DIR/data-models/sentinel"

for run in 1 2; do
  (
    cd "$TEST_ROOT"
    PATH="$SUCCESS_DIR/bin:$PATH" MOCK_DOCKER_LOG="$SUCCESS_DIR/docker.log" \
      MOCK_CONFIG_IMAGE=sogni/comfy-worker:custom-safe \
      bash "$SUCCESS_DIR/worker-generator.sh" --skip-update-check 2
  ) >"$SUCCESS_DIR/run-$run.log" 2>&1
  assert_contains "$SUCCESS_DIR/docker-compose-generated.yml" "image: sogni/comfy-worker:custom-safe"
  assert_contains "$SUCCESS_DIR/docker-compose-generated.yml" "- ./data-models:/data-models"
  assert_contains "$SUCCESS_DIR/.env0" "API_KEY=key-0"
  assert_contains "$SUCCESS_DIR/.env0" "NFT_TOKEN_ID=token-0"
  assert_contains "$SUCCESS_DIR/.env0" "GPU_INDEX=0"
  assert_contains "$SUCCESS_DIR/.env0" "GPU_COUNT=2"
  assert_contains "$SUCCESS_DIR/.env1" "API_KEY=key-1"
  assert_contains "$SUCCESS_DIR/.env1" "NFT_TOKEN_ID=token-1"
  assert_contains "$SUCCESS_DIR/.env1" "GPU_INDEX=1"
  assert_contains "$SUCCESS_DIR/.env1" "GPU_COUNT=2"
  [ "$(stat -c '%a' "$SUCCESS_DIR/.env0")" = "640" ] || fail ".env0 mode changed"
  [ "$(stat -c '%a' "$SUCCESS_DIR/.env1")" = "640" ] || fail ".env1 mode changed"
  [ "$(cat "$SUCCESS_DIR/data-models/sentinel")" = "model-sentinel" ] || fail "model data changed"
done

backup_count="$(find "$SUCCESS_DIR" -maxdepth 1 -name 'docker-compose-generated.yml.bak.*' | wc -l)"
[ "$backup_count" -eq 2 ] || fail "expected one generated Compose backup per successful run"

echo "PASS: worker-generator validates first, preserves custom state, and safely supports repeated runs"
