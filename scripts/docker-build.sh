#!/usr/bin/env bash
# ==============================================================================
# Docker Build Helper for ComfyUI Wan 2.2 Worker
# ==============================================================================
# Builds optimized Docker images for specific GPU architectures.
#
# Usage:
#   ./scripts/docker-build.sh [GPU_TYPE] [OPTIONS]
#
# GPU Types:
#   blackwell, rtx5090   - RTX 5090 32GB (SM100) - uses --normalvram
#   rtxpro6000           - RTX Pro 6000 96GB (SM100) - uses --gpu-only
#   b100                 - B100 180GB (SM100 datacenter)
#   b200                 - B200 192GB (SM100 datacenter)
#   hopper, h100         - H100 80-94GB (SM90)
#   h200                 - H200 141GB (SM90)
#   ada, rtx4090         - RTX 4090 24GB (SM89)
#   all, multi           - All supported architectures (larger binary)
#
# Options:
#   --push               Push to registry after build
#   --no-cache           Build without cache
#   --test               Run quick test after build
#
# Examples:
#   ./scripts/docker-build.sh blackwell
#   ./scripts/docker-build.sh h100 --push
#   ./scripts/docker-build.sh all --no-cache
# ==============================================================================

set -euo pipefail

# Colors for output
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
BLUE='\033[0;34m'
NC='\033[0m' # No Color

log_info() { echo -e "${BLUE}[INFO]${NC} $*"; }
log_success() { echo -e "${GREEN}[SUCCESS]${NC} $*"; }
log_warn() { echo -e "${YELLOW}[WARN]${NC} $*"; }
log_error() { echo -e "${RED}[ERROR]${NC} $*" >&2; }

# Default values
GPU_TYPE="${1:-all}"
PUSH=false
NO_CACHE=""
RUN_TEST=false
REGISTRY="${DOCKER_REGISTRY:-}"
IMAGE_NAME="${IMAGE_NAME:-sogni/comfy-worker}"

# Parse arguments
shift || true
while [[ $# -gt 0 ]]; do
  case "$1" in
    --push) PUSH=true ;;
    --no-cache) NO_CACHE="--no-cache" ;;
    --test) RUN_TEST=true ;;
    --registry) REGISTRY="$2"; shift ;;
    --help|-h)
      head -30 "$0" | tail -28
      exit 0
      ;;
    *)
      log_error "Unknown option: $1"
      exit 1
      ;;
  esac
  shift
done

# Map GPU type to architecture and tag
case "${GPU_TYPE}" in
  # Blackwell consumer/prosumer
  blackwell|rtx5090|"rtx 5090"|sm100)
    GPU_ARCH="sm100"
    TAG="blackwell"
    log_info "Building for Blackwell (RTX 5090) - SM100"
    log_warn "Remember: Use --normalvram NOT --highvram on Blackwell!"
    ;;
  # Blackwell workstation
  rtxpro6000|"rtx pro 6000"|workstation)
    GPU_ARCH="sm100"
    TAG="rtxpro6000"
    log_info "Building for Blackwell Workstation (RTX Pro 6000 96GB) - SM100"
    ;;
  # Blackwell datacenter
  b100)
    GPU_ARCH="sm100"
    TAG="b100"
    log_info "Building for Blackwell Datacenter (B100 180GB) - SM100"
    ;;
  b200)
    GPU_ARCH="sm100"
    TAG="b200"
    log_info "Building for Blackwell Datacenter (B200 192GB) - SM100"
    ;;
  # Hopper (FlashAttention is built by default for these)
  hopper|h100|sm90)
    GPU_ARCH="sm90"
    TAG="hopper"
    log_info "Building for Hopper (H100 80-94GB) - SM90 with FlashAttention"
    ;;
  h200)
    GPU_ARCH="sm90"
    TAG="h200"
    log_info "Building for Hopper (H200 141GB) - SM90 with FlashAttention"
    ;;
  # Ada Lovelace
  ada|rtx4090|"rtx 4090"|sm89)
    GPU_ARCH="sm89"
    TAG="ada"
    log_info "Building for Ada Lovelace (RTX 4090) - SM89"
    ;;
  # Ampere consumer
  ampere|rtx3090|"rtx 3090"|sm86)
    GPU_ARCH="sm86"
    TAG="ampere"
    log_info "Building for Ampere (RTX 3090 24GB) - SM86"
    ;;
  # Ampere datacenter
  a100|sm80)
    GPU_ARCH="sm80"
    TAG="a100"
    log_info "Building for Ampere Datacenter (A100 40-80GB) - SM80"
    ;;
  # Multi-arch
  all|multi)
    GPU_ARCH="all"
    TAG="multi"
    log_info "Building multi-architecture image (SM86 + SM89 + SM90 + SM100)"
    log_warn "Multi-arch builds are larger and take longer"
    ;;
  *)
    log_error "Unknown GPU type: ${GPU_TYPE}"
    log_info "Valid options:"
    log_info "  Blackwell:  blackwell, rtx5090, rtxpro6000, b100, b200"
    log_info "  Hopper:     hopper, h100, h200"
    log_info "  Ada:        ada, rtx4090"
    log_info "  Ampere:     ampere, rtx3090, a100"
    log_info "  Multi:      all, multi"
    exit 1
    ;;
esac

# Construct image name
if [[ -n "${REGISTRY}" ]]; then
  FULL_IMAGE="${REGISTRY}/${IMAGE_NAME}:${TAG}"
else
  FULL_IMAGE="${IMAGE_NAME}:${TAG}"
fi

log_info "Image: ${FULL_IMAGE}"
log_info "GPU Architecture: ${GPU_ARCH}"

# Build the image
log_info "Starting Docker build..."
docker build \
  ${NO_CACHE} \
  --build-arg GPU_ARCH="${GPU_ARCH}" \
  -f Dockerfile.wan-worker \
  -t "${FULL_IMAGE}" \
  .

log_success "Build complete: ${FULL_IMAGE}"

# Also tag as latest for this architecture
docker tag "${FULL_IMAGE}" "${IMAGE_NAME}:${TAG}-latest"

# Push if requested
if [[ "${PUSH}" == "true" ]]; then
  if [[ -z "${REGISTRY}" ]]; then
    log_warn "No registry specified, skipping push"
  else
    log_info "Pushing to registry..."
    docker push "${FULL_IMAGE}"
    log_success "Pushed: ${FULL_IMAGE}"
  fi
fi

# Run quick test if requested
if [[ "${RUN_TEST}" == "true" ]]; then
  log_info "Running quick test..."
  
  # Start container
  CONTAINER_ID=$(docker run -d --rm \
    --gpus all \
    -p 8188:8188 \
    -e WAN_SKIP_DOWNLOAD=1 \
    "${FULL_IMAGE}")
  
  log_info "Container started: ${CONTAINER_ID}"
  log_info "Waiting for ComfyUI to become ready (max 120s)..."
  
  # Wait for health check
  for i in $(seq 1 60); do
    if curl -sf http://localhost:8188/system_stats >/dev/null 2>&1; then
      log_success "ComfyUI is ready!"
      
      # Get system info
      SYSTEM_INFO=$(curl -sf http://localhost:8188/system_stats | jq -r '.devices[0] // "unknown"' 2>/dev/null || echo "unknown")
      log_info "GPU detected: ${SYSTEM_INFO}"
      
      # Cleanup
      docker stop "${CONTAINER_ID}" >/dev/null 2>&1 || true
      log_success "Quick test passed!"
      exit 0
    fi
    sleep 2
  done
  
  log_error "Timeout waiting for ComfyUI"
  docker logs "${CONTAINER_ID}" 2>&1 | tail -50
  docker stop "${CONTAINER_ID}" >/dev/null 2>&1 || true
  exit 1
fi

# Print usage instructions
echo ""
log_info "To run the container:"
echo "  docker run --gpus all -p 8188:8188 ${FULL_IMAGE}"
echo ""
log_info "To run with docker-compose:"
echo "  docker compose -f docker-compose.wan-worker.yml --profile ${TAG} up"
echo ""
log_info "To run with custom model directory:"
echo "  docker run --gpus all -p 8188:8188 -v /path/to/models:/opt/wan/models ${FULL_IMAGE}"

