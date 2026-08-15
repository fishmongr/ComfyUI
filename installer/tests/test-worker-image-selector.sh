#!/bin/bash
set -Eeuo pipefail

INSTALLER_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TEST_ROOT="$(mktemp -d)"
trap 'rm -rf "$TEST_ROOT"' EXIT

fail() {
  echo "FAIL: $*" >&2
  exit 1
}

assert_recommendation() {
  local inventory="$1"
  local expected="$2"
  local host_arch="${3:-x86_64}"
  local actual

  actual="$(PATH="$TEST_ROOT/bin:$PATH" MOCK_NVIDIA_INVENTORY="$inventory" MOCK_HOST_ARCH="$host_arch" bash -c '
    source "$1"
    sogni_worker_recommended_image
  ' _ "$INSTALLER_DIR/worker-image-selector.sh")"
  [ "$actual" = "$expected" ] || fail "architecture '$host_arch' with inventory '$inventory' selected '$actual' instead of '$expected'"
}

mkdir -p "$TEST_ROOT/bin"
cp "$INSTALLER_DIR/tests/fixtures/nvidia-smi" "$TEST_ROOT/bin/nvidia-smi"
cp "$INSTALLER_DIR/tests/fixtures/docker" "$TEST_ROOT/bin/docker"
cp "$INSTALLER_DIR/tests/fixtures/uname" "$TEST_ROOT/bin/uname"
chmod +x "$TEST_ROOT/bin/"*
export MOCK_DOCKER_LOG="$TEST_ROOT/docker.log"
: > "$MOCK_DOCKER_LOG"

assert_recommendation 'NVIDIA GeForce RTX 4090, 580.95' 'sogni/comfy-worker-cu13:latest'
assert_recommendation 'NVIDIA GeForce RTX 4090 D, 580.95' 'sogni/comfy-worker-cu13:latest'
assert_recommendation 'NVIDIA GeForce RTX 5090, 580.95' 'sogni/comfy-worker-cu13:latest'
assert_recommendation 'NVIDIA RTX PRO 6000 Blackwell Server Edition, 580.95' 'sogni/comfy-worker-cu13:latest'
assert_recommendation 'NVIDIA B200, 580.95' 'sogni/comfy-worker-cu13:latest'
assert_recommendation 'NVIDIA GB10, 580.95' 'sogni/comfy-worker:latest'
assert_recommendation 'NVIDIA GB10 Blackwell, 580.95' 'sogni/comfy-worker:latest'
assert_recommendation 'NVIDIA GB200 NVL72, 580.95' 'sogni/comfy-worker:latest'
assert_recommendation 'NVIDIA Grace Blackwell Superchip, 580.95' 'sogni/comfy-worker:latest'
assert_recommendation 'NVIDIA DGX Spark, 580.95' 'sogni/comfy-worker:latest'
assert_recommendation 'NVIDIA B200, 580.95' 'sogni/comfy-worker:latest' 'aarch64'
assert_recommendation 'NVIDIA GeForce RTX 4090, 570.169' 'sogni/comfy-worker:latest'
assert_recommendation 'NVIDIA H100 PCIe, 580.95' 'sogni/comfy-worker:latest'
assert_recommendation 'NVIDIA RTX 5000 Ada Generation, 580.95' 'sogni/comfy-worker:latest'
assert_recommendation $'NVIDIA GeForce RTX 4090, 580.95\nNVIDIA A100-SXM4-80GB, 580.95' 'sogni/comfy-worker:latest'

CASE_DIR="$TEST_ROOT/reconcile"
mkdir -p "$CASE_DIR"
cat > "$CASE_DIR/docker-compose.yaml" <<'COMPOSE'
services:
  server:
    image: "sogni/comfy-worker:latest" # managed
COMPOSE

PATH="$TEST_ROOT/bin:$PATH" MOCK_NVIDIA_INVENTORY='NVIDIA GeForce RTX 5090, 580.95' bash -c '
  source "$1"
  sogni_worker_reconcile_compose_image "$2"
' _ "$INSTALLER_DIR/worker-image-selector.sh" "$CASE_DIR/docker-compose.yaml"
grep -Fq 'image: "sogni/comfy-worker-cu13:latest" # managed' "$CASE_DIR/docker-compose.yaml" || \
  fail 'eligible worker Compose image was not upgraded to the CUDA 13 repository'

# Reconciliation is bidirectional: a host that stops qualifying (here, an
# ineligible driver) must migrate an existing CUDA 13 reference back.
PATH="$TEST_ROOT/bin:$PATH" MOCK_NVIDIA_INVENTORY='NVIDIA GeForce RTX 5090, 570.95' bash -c '
  source "$1"
  sogni_worker_reconcile_compose_image "$2"
' _ "$INSTALLER_DIR/worker-image-selector.sh" "$CASE_DIR/docker-compose.yaml"
grep -Fq 'image: "sogni/comfy-worker:latest" # managed' "$CASE_DIR/docker-compose.yaml" || \
  fail 'CUDA 13 reference was not migrated back after the host stopped qualifying'

# restore the eligible state for the idempotency check below
PATH="$TEST_ROOT/bin:$PATH" MOCK_NVIDIA_INVENTORY='NVIDIA GeForce RTX 5090, 580.95' bash -c '
  source "$1"
  sogni_worker_reconcile_compose_image "$2"
' _ "$INSTALLER_DIR/worker-image-selector.sh" "$CASE_DIR/docker-compose.yaml"

before_hash="$(sha256sum "$CASE_DIR/docker-compose.yaml")"
PATH="$TEST_ROOT/bin:$PATH" MOCK_NVIDIA_INVENTORY='NVIDIA GeForce RTX 5090, 580.95' bash -c '
  source "$1"
  sogni_worker_reconcile_compose_image "$2"
' _ "$INSTALLER_DIR/worker-image-selector.sh" "$CASE_DIR/docker-compose.yaml"
[ "$before_hash" = "$(sha256sum "$CASE_DIR/docker-compose.yaml")" ] || fail 'selector is not idempotent'

cat > "$CASE_DIR/custom.yaml" <<'COMPOSE'
services:
  server:
    image: sogni/comfy-worker:1.0.166
COMPOSE
custom_hash="$(sha256sum "$CASE_DIR/custom.yaml")"
PATH="$TEST_ROOT/bin:$PATH" MOCK_NVIDIA_INVENTORY='NVIDIA GeForce RTX 5090, 580.95' bash -c '
  source "$1"
  sogni_worker_reconcile_compose_image "$2"
' _ "$INSTALLER_DIR/worker-image-selector.sh" "$CASE_DIR/custom.yaml"
[ "$custom_hash" = "$(sha256sum "$CASE_DIR/custom.yaml")" ] || fail 'version-pinned image was changed'

cat > "$CASE_DIR/rollback.yaml" <<'COMPOSE'
services:
  server:
    image: sogni/comfy-worker:latest
COMPOSE
rollback_hash="$(sha256sum "$CASE_DIR/rollback.yaml")"
if PATH="$TEST_ROOT/bin:$PATH" MOCK_STAGED_CONFIG_FAIL=1 \
  MOCK_NVIDIA_INVENTORY='NVIDIA GeForce RTX 5090, 580.95' bash -c '
    source "$1"
    sogni_worker_reconcile_compose_image "$2"
  ' _ "$INSTALLER_DIR/worker-image-selector.sh" "$CASE_DIR/rollback.yaml"; then
  fail 'invalid staged Compose configuration should have been rejected'
fi
[ "$rollback_hash" = "$(sha256sum "$CASE_DIR/rollback.yaml")" ] || fail 'failed validation changed Compose'

echo 'PASS: CUDA 13 worker image selection and safe Compose reconciliation'
