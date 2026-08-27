#!/usr/bin/env bash
# ==============================================================================
# ComfyUI Wan Worker Boot Script
# ==============================================================================
# Starts ComfyUI server and NodeJS supervisor for processing Wan workflows.
# Handles volume initialization, GPU detection, and process management.
#
# All GPU-specific settings are auto-configured based on hardware detection.
# Required environment variables (from .env file):
#   API_KEY        - Sogni API key
#   NFT_TOKEN_ID   - Fast Worker NFT token
# ==============================================================================

set -Eeuo pipefail

# Stamp when this container actually began booting, before the startup delay and
# before any GPU work. The supervisor reports boot duration from here, so the
# figure covers volume init, ComfyUI startup, and model checks rather than only
# the few seconds of Node startup it can observe by itself.
export COMFY_BOOT_STARTED_AT_MS="$(($(date +%s) * 1000))"

# Apply startup delay to prevent race conditions when multiple workers start simultaneously
if [ -n "${STARTUP_DELAY:-}" ] && [ "${STARTUP_DELAY}" -gt 0 ]; then
    echo "🕐 Applying startup delay of ${STARTUP_DELAY} seconds..."
    sleep "${STARTUP_DELAY}"
    echo "✅ Startup delay complete"
fi

COMFY_BIN="${COMFY_BIN:-python}"
COMFY_HOST="${COMFY_HOST:-0.0.0.0}"
COMFY_PORT="${COMFY_PORT:-8188}"
# COMFY_EXTRA_ARGS is set by GPU auto-detection, not user-configurable
COMFY_EXTRA_ARGS=""
COMFY_ROOT="${COMFY_ROOT:-/opt/comfy}"
WAN_CLIENT_ID="${WAN_CLIENT_ID:-comfy-worker}"
WAN_WORKFLOW_GROUP="${WAN_WORKFLOW_GROUP:-all}"
WAN_SUPERVISOR_ENTRY="${WAN_SUPERVISOR_ENTRY:-worker/dist/worker.js}"
WAN_SKIP_DOWNLOAD="${WAN_SKIP_DOWNLOAD:-1}"
WAN_HEALTH_TIMEOUT="${WAN_HEALTH_TIMEOUT:-300}"
WAN_READY_ENDPOINT="${WAN_READY_ENDPOINT:-/system_stats}"
WAN_PREWARM_HOOK="${WAN_PREWARM_HOOK:-}"
HEALTH_PORT="${HEALTH_PORT:-8000}"

log() {
  printf '[comfy-worker][%s] %s\n' "$(date -u '+%Y-%m-%dT%H:%M:%SZ')" "$*" >&2
}

die() {
  log "FATAL: $*"
  exit 1
}

# Detect WSL2. The WSL2 kernel release always carries a "microsoft"/"WSL" tag
# (e.g. 6.18.33.2-microsoft-standard-WSL2) and containers share the host kernel,
# so this is readable from inside Docker Desktop. Mirrors isRunningOnWSL2() in
# worker/src/hardware.ts, which drives the reported userAgent.
is_wsl2() {
  local release
  release=$(uname -r 2>/dev/null | tr '[:upper:]' '[:lower:]')
  [[ "${release}" == *microsoft* || "${release}" == *wsl* ]]
}

# ==============================================================================
# Volume and Data Initialization
# ==============================================================================
init_volumes() {
  log "Initializing persistent volumes..."

  # Create base directory structures on volumes (these are always writable)
  mkdir -p /data/config \
           /data/.cache/pip \
           /data/.cache/huggingface/transformers \
           /data/.cache/torch \
           /data/.config \
           /data/.local/share \
           /data/user/default/eta_benchmarks \
           /data/output \
           /data/input

  # Create model subdirectories (match Sogni API destinationFolder structure)
  mkdir -p /data-models/vae \
           /data-models/text_encoders \
           /data-models/diffusion_models \
           /data-models/loras \
           /data-models/clip_vision \
           /data-models/audio_encoders \
           /data-models/sam2

  # Create tmpfs directories for ephemeral data
  # These are on tmpfs and cleared on container restart
  mkdir -p /tmp/comfy-temp \
           /tmp/downloads

  # Model download temp directory - on volume to support large files (14GB+)
  # Cleaned up after each download completes
  mkdir -p /data/.tmp-downloads

  # CUDA JIT cache. The rootfs is read-only, so without this on the volume
  # every kernel recompiles on each job (RTX 5090: 0.79s -> 8.1s per upscale)
  # and nothing is retained across restarts.
  mkdir -p /data/.cache/nv-compute

  # Sync baked config data to volume (adds new files, preserves existing)
  if [ -d "/baked-data/config" ]; then
    rsync -a --ignore-existing /baked-data/config/ /data/config/ 2>/dev/null || true
  fi

  # ===========================================================================
  # Symlinks and Volume Mounts
  # ===========================================================================
  # Symlinks are created during Docker build for read-only filesystem support.
  # Users can also mount volumes directly to these paths (e.g., multi-GPU setup).
  # This section verifies the paths are accessible via symlink OR volume mount.
  log "Verifying directory access (symlinks or volume mounts)..."

  # Helper function to check directory access
  # Handles three cases: symlink (from build), volume mount (user config), or needs creation
  check_dir_access() {
    local path="$1"
    local target="$2"
    local name="$3"

    if [ -L "$path" ]; then
      # Symlink exists (from build time or fallback)
      log "  OK: $name -> $(readlink $path) (symlink)"
    elif [ -d "$path" ] && [ -w "$path" ]; then
      # Directory exists and is writable (likely a volume mount from user's docker-compose)
      log "  OK: $name (volume mount)"
    elif [ -w "$(dirname $path)" ]; then
      # Path doesn't exist but parent is writable - create symlink
      rm -rf "$path" 2>/dev/null || true
      ln -sfT "$target" "$path" 2>/dev/null && \
        log "  Created: $name -> $target" || \
        log "  WARN: Could not create $name symlink"
    else
      log "  WARN: $name not accessible (read-only filesystem, no symlink)"
    fi
  }

  # Models directory
  check_dir_access "${COMFY_ROOT}/models" "/data-models" "models"

  # User directory
  check_dir_access "${COMFY_ROOT}/user" "/data/user" "user"

  # Cache directory
  if [ -L "/root/.cache" ]; then
    log "  OK: cache -> $(readlink /root/.cache) (symlink)"
  elif [ -d "/root/.cache" ] && [ -w "/root/.cache" ]; then
    log "  OK: cache (volume mount)"
  elif [ -w "/root" ]; then
    rm -rf "/root/.cache" 2>/dev/null || true
    ln -sfT /data/.cache "/root/.cache" 2>/dev/null && \
      log "  Created: cache -> /data/.cache" || \
      log "  WARN: Could not create cache symlink"
  fi

  # Output directory (generated images/videos)
  check_dir_access "${COMFY_ROOT}/output" "/data/output" "output"

  # Input directory
  check_dir_access "${COMFY_ROOT}/input" "/data/input" "input"

  # Temp directory (ephemeral, on tmpfs)
  check_dir_access "${COMFY_ROOT}/temp" "/tmp/comfy-temp" "temp"

  # Worker downloads directory (job assets, ephemeral)
  if [ -L "${COMFY_ROOT}/downloads/comfy-assets" ]; then
    log "  OK: downloads/comfy-assets -> $(readlink ${COMFY_ROOT}/downloads/comfy-assets) (symlink)"
  elif [ -d "${COMFY_ROOT}/downloads/comfy-assets" ] && [ -w "${COMFY_ROOT}/downloads/comfy-assets" ]; then
    log "  OK: downloads/comfy-assets (volume mount)"
  elif [ -w "${COMFY_ROOT}" ]; then
    mkdir -p "${COMFY_ROOT}/downloads" 2>/dev/null || true
    ln -sfT /tmp/downloads "${COMFY_ROOT}/downloads/comfy-assets" 2>/dev/null && \
      log "  Created: downloads/comfy-assets -> /tmp/downloads" || \
      log "  WARN: Could not create downloads symlink"
  fi

  # Model download temp directory (on volume for large files)
  if [ -L "${COMFY_ROOT}/.tmp-downloads" ]; then
    log "  OK: .tmp-downloads -> $(readlink ${COMFY_ROOT}/.tmp-downloads) (symlink)"
  elif [ -d "${COMFY_ROOT}/.tmp-downloads" ] && [ -w "${COMFY_ROOT}/.tmp-downloads" ]; then
    log "  OK: .tmp-downloads (volume mount)"
  elif [ -w "${COMFY_ROOT}" ]; then
    ln -sfT /data/.tmp-downloads "${COMFY_ROOT}/.tmp-downloads" 2>/dev/null && \
      log "  Created: .tmp-downloads -> /data/.tmp-downloads" || \
      log "  WARN: Could not create .tmp-downloads symlink"
  fi

  # ===========================================================================
  # Custom Node Assets - sync baked content from /baked-data to volume
  # ===========================================================================
  # With read-only filesystem, baked assets are stored in /baked-data during
  # Docker build. We sync them to the volume here so they persist and can be
  # supplemented with runtime downloads.
  log "Setting up custom node asset persistence..."

  CUSTOM_NODE_ASSETS=(
    "comfyui_controlnet_aux/ckpts"
    "ComfyUI-Frame-Interpolation/ckpts"
    "ComfyUI-segment-anything-2/ckpts"
  )

  for asset_path in "${CUSTOM_NODE_ASSETS[@]}"; do
    src="${COMFY_ROOT}/custom_nodes/${asset_path}"
    dst="/data-models/custom_nodes/${asset_path}"
    baked="/baked-data/custom_nodes/${asset_path}"

    # Create destination directory on volume
    mkdir -p "$dst"

    # Sync baked assets from /baked-data to volume (if they exist)
    if [ -d "$baked" ]; then
      rsync -a --ignore-existing "$baked/" "$dst/" 2>/dev/null || true
    fi

    # Verify symlink exists (created at build time)
    if [ -L "$src" ]; then
      log "  OK: ${asset_path} -> volume ($(find "$dst" -type f 2>/dev/null | wc -l) files)"
    elif [ -w "$(dirname "$src")" ]; then
      # Fallback: create symlink if filesystem is writable
      rm -rf "$src" 2>/dev/null || true
      mkdir -p "$(dirname "$src")"
      ln -sfT "$dst" "$src" 2>/dev/null && \
        log "  Created: ${asset_path} -> volume" || \
        log "  WARN: Could not create ${asset_path} symlink"
    else
      log "  WARN: ${asset_path} symlink missing and filesystem is read-only"
    fi
  done

  # Log volume structure for debugging
  log "Volume structure summary:"
  log "  /data-models: $(du -sh /data-models 2>/dev/null | cut -f1) total"
  log "  /data: $(du -sh /data 2>/dev/null | cut -f1) total"

  # Set proper ownership and permissions on volume directories
  chown -R root:root /data/.cache /data/.config /data/.local 2>/dev/null || true
  chmod -R 755 /data/.cache /data/.config /data/.local 2>/dev/null || true

  log "Volume initialization complete"
}

# ==============================================================================
# Retired Model Cleanup
# ==============================================================================
retire_replaced_models() {
  local models_root="${1:-/data-models}"
  local retired_name retired_path size_bytes
  local -a retired_names=(
    "minimax_h3_turbo_4step_ckpt500.safetensors"
    "minimax_h3_fl2v_lightx2v_turbo_4step_v0.1_comfy.safetensors"
    "minimax_h3_fl2v_turbo_8step_v1.0_comfyui_bf16.safetensors"
    "minimax_h3_fl2v_turbo_4step_v1.0_768p_comfyui_bf16.safetensors"
  )

  for retired_name in "${retired_names[@]}"; do
    retired_path="${models_root}/loras/${retired_name}"
    if [[ ! -e "${retired_path}" && ! -L "${retired_path}" ]]; then
      continue
    fi
    if [[ -d "${retired_path}" && ! -L "${retired_path}" ]]; then
      die "Refusing to remove retired model path because it is a directory: ${retired_path}"
    fi

    size_bytes=$(stat -c '%s' -- "${retired_path}")
    log "Removing replaced MiniMax H3 Turbo asset: ${retired_path} (${size_bytes} bytes)"
    rm -- "${retired_path}"
    [[ ! -e "${retired_path}" && ! -L "${retired_path}" ]] || \
      die "Retired model removal did not complete: ${retired_path}"
  done
}

# ==============================================================================
# Bounded On-Node Support Log
# ==============================================================================
setup_support_logging() {
  mkdir -p /data/support
  chmod 700 /data/support 2>/dev/null || true
  touch /data/support/runtime.log
  chmod 600 /data/support/runtime.log 2>/dev/null || true

  # Keep stdout/stderr flowing to Docker while retaining only two fixed 1 MiB
  # local files. Logs remain on the worker until an authenticated support request
  # asks for a redacted page; they are never continuously shipped off the machine.
  exec > >(node "${COMFY_ROOT}/scripts/bounded-support-log.mjs") 2>&1
  log "On-demand support log enabled (2 x 1 MiB local retention)"
}

# ==============================================================================
# GPU Detection and Configuration
# ==============================================================================
ensure_gpu() {
  if ! command -v nvidia-smi >/dev/null 2>&1; then
    die "nvidia-smi not found; ensure NVIDIA Container Toolkit is configured"
  fi

  log "Validating GPU availability"
  nvidia-smi || die "GPU check failed"

  # CUDA 13 images require the R580+ driver branch. Fail fast with a clear
  # message instead of crash-looping on cryptic CUDA init errors — compose
  # uses restart:unless-stopped, so an unusable driver would loop forever.
  if [ "${SOGNI_CUDA13_IMAGE:-0}" = "1" ]; then
    local drv_major
    drv_major=$(nvidia-smi --id=0 --query-gpu=driver_version --format=csv,noheader 2>/dev/null | cut -d. -f1)
    if [ -n "${drv_major}" ] && [ "${drv_major}" -lt 580 ] 2>/dev/null; then
      die "This CUDA 13 worker image requires NVIDIA driver 580 or newer (found ${drv_major}.x). Upgrade the host driver or use the standard CUDA 12.8 image."
    fi
    log "CUDA 13 image driver gate passed (driver major ${drv_major})"
  fi

  # Detect GPU details
  # Use --id=0 to query only the first visible GPU, avoiding SIGPIPE with head
  # when multiple GPUs are visible (SIGPIPE + pipefail causes exit code 141)
  local gpu_name gpu_memory gpu_driver
  gpu_name=$(nvidia-smi --id=0 --query-gpu=name --format=csv,noheader 2>/dev/null || echo "unknown")
  gpu_memory=$(nvidia-smi --id=0 --query-gpu=memory.total --format=csv,noheader 2>/dev/null || echo "unknown")
  gpu_driver=$(nvidia-smi --id=0 --query-gpu=driver_version --format=csv,noheader 2>/dev/null || echo "unknown")

  log "GPU: ${gpu_name:-unknown} | VRAM: ${gpu_memory:-unknown} | Driver: ${gpu_driver:-unknown}"

  # Log CUDA info
  if command -v nvcc >/dev/null 2>&1; then
    local cuda_version
    cuda_version=$(nvcc --version 2>/dev/null | grep "release" | sed 's/.*release \([0-9.]*\).*/\1/')
    log "CUDA: ${cuda_version:-unknown}"
  fi

  # Auto-configure based on GPU type
  # These settings can all be overridden via environment variables
  local gpu_lower
  gpu_lower=$(echo "${gpu_name}" | tr '[:upper:]' '[:lower:]')

  # Determine GPU class for configuration
  local gpu_class="generic"
  case "${gpu_lower}" in
    *5090*|*"rtx 50"*)
      gpu_class="blackwell_consumer"
      ;;
    *"pro 6000"*|*"rtx pro"*)
      gpu_class="blackwell_workstation"
      ;;
    *b100*|*b200*)
      gpu_class="blackwell_datacenter"
      ;;
    *gb10*|*"dgx spark"*)
      # NVIDIA DGX Spark (GB10 Grace Blackwell, SM121, Linux ARM64).
      # 128GB LPDDR5x unified memory shared by CPU and GPU; nvidia-smi reports
      # memory.total as N/A on this platform.
      gpu_class="spark_unified"
      ;;
    *h100*|*h200*)
      gpu_class="hopper"
      ;;
    *"rtx 6000"*|*"6000 ada"*)
      # RTX 6000 Ada Generation - 48GB workstation GPU (Ada Lovelace, SM89)
      # NOT the RTX PRO 6000 (Blackwell) - that's matched above by "pro 6000"
      gpu_class="ada_workstation"
      ;;
    *4090*)
      gpu_class="ada_high"
      ;;
    *4080*)
      gpu_class="ada_mid"
      ;;
    *a800*)
      # A800 80GB - Ampere datacenter GPU (SM 8.0, similar to A100 but with reduced interconnect)
      gpu_class="ampere_datacenter"
      ;;
    *a100*)
      gpu_class="ampere_datacenter"
      ;;
    *3090*)
      gpu_class="ampere_consumer"
      ;;
  esac

  log "Detected GPU class: ${gpu_class}"

  # Check if FlashAttention is available (for H100/Hopper).
  # The assignment must stay inside the `if` condition: under `set -e`, a bare
  # `var=$(cmd)` line exits the script when cmd fails, which killed boot on
  # images that legitimately ship without flash_attn (e.g. DGX Spark).
  local has_flash_attn=false
  local flash_error=""
  if flash_error=$(python -c "import flash_attn" 2>&1); then
    has_flash_attn=true
    log "FlashAttention available"
  else
    log "FlashAttention import failed: ${flash_error}"
  fi

  # MANDATORY auto-configuration of COMFY_EXTRA_ARGS based on GPU
  # These settings are NOT user-overridable to prevent quality manipulation
  # NOTE: Blackwell GPUs (SM 12.0) use the SageAttention2++ CUDA path compiled
  # into the worker image. ensure_attention_backend() falls back to PyTorch
  # SDPA if the package or a synthetic kernel invocation fails.
  case "${gpu_class}" in
    blackwell_consumer)
      # RTX 5090 - Use normalvram with aggressive memory cleanup
      # --gpu-only caused OOM (no CPU offload during model load, v0.1.67)
      # --highvram caused OOM during FP8 quantization (v0.1.65)
      # --normalvram allows lowvram mode (9x slowdown) but is only mode that works
      # Solution: aggressive between-job memory cleanup to prevent lowvram mode
      # --disable-pinned-memory is required for Blackwell stability
      # Uses the SageAttention2++ SM120 CUDA kernel.
      # --preview-method none: Disable preview generation to reduce memory usage
      # Native allocation avoids the repeated Wan Animate OOMs observed with
      # cudaMallocAsync on 32GB workers without changing measured throughput.
      COMFY_EXTRA_ARGS="--normalvram --reserve-vram 2 --disable-cuda-malloc --disable-pinned-memory --use-sage-attention --preview-method none"
      ;;
    blackwell_workstation)
      # RTX Pro 6000 (96GB) - use --normalvram to allow CPU offloading during memory spikes
      # --gpu-only disables this and causes OOM during LTX-2 audio_to_video_attn even with 96GB
      # Uses the SageAttention2++ SM120 CUDA kernel.
      COMFY_EXTRA_ARGS="--normalvram --reserve-vram 4 --cuda-malloc --disable-pinned-memory --use-sage-attention"
      ;;
    blackwell_datacenter)
      # B100/B200 - 180-192GB VRAM is sufficient to keep everything on GPU
      # B100/B200 are not SM120. Keep the conservative SDPA backend until a
      # separate SM100 SageAttention3/FlashAttention4 path is validated.
      COMFY_EXTRA_ARGS="--gpu-only --reserve-vram 1 --cuda-malloc --disable-pinned-memory --use-pytorch-cross-attention"
      ;;
    spark_unified)
      # DGX Spark (GB10, SM121) - PyTorch sees the whole ~120GB unified pool as
      # device memory, but that pool is also the system's only RAM.
      # The Spark image ships a real SM121 SageAttention build (SM120 SASS does
      # not load on SM121). Measured on GB10 vs the SDPA flash kernel at
      # MiniMax H3 sequence lengths: 1.46-1.89x per attention op at cosine
      # 0.99923. ensure_attention_backend() still runs the kernel + cosine
      # startup check and falls back to SDPA on failure.
      # COMFY_PREFER_CUDNN_SDPA stays OFF: cuDNN won a synthetic microbench by
      # ~6% but measured ~45% SLOWER end-to-end on H3 (79.7 vs ~55 s/it).
      # --normalvram keeps offload headroom; --reserve-vram 16 protects the OS,
      # Node worker, and ffmpeg encodes that share the unified pool.
      # Pinned host memory is meaningless on unified memory; disable it.
      COMFY_EXTRA_ARGS="--normalvram --reserve-vram 16 --cuda-malloc --disable-pinned-memory --use-sage-attention --preview-method none"
      ;;
    hopper)
      # H100/H200 - use --normalvram to allow CPU offloading during memory spikes
      # --gpu-only disables this and causes OOM during LTX-2 audio_to_video_attn even with 80GB+
      if [ "$has_flash_attn" = true ]; then
        COMFY_EXTRA_ARGS="--normalvram --reserve-vram 4 --cuda-malloc --use-flash-attention"
      else
        # SageAttention doesn't have SM90 kernels - must use PyTorch SDPA as fallback
        COMFY_EXTRA_ARGS="--normalvram --reserve-vram 4 --cuda-malloc --use-pytorch-cross-attention"
        log "WARNING: FlashAttention not available! H100 will use PyTorch SDPA (slower)"
        log "Rebuild image with BUILD_FLASH_ATTN=1 for optimal Hopper performance"
      fi
      ;;
    ada_workstation)
      # RTX 6000 Ada Generation - 48GB workstation GPU
      # Keep the existing allocator behavior for this untested GPU class.
      COMFY_EXTRA_ARGS="--normalvram --reserve-vram 4 --use-sage-attention"
      ;;
    ada_high)
      # RTX 4090 - cudaMallocAsync provides the best throughput and avoids
      # native allocator corruption after memory pressure.
      COMFY_EXTRA_ARGS="--normalvram --reserve-vram 4 --cuda-malloc --use-sage-attention"
      ;;
    ada_mid)
      # RTX 4080 - 16GB
      COMFY_EXTRA_ARGS="--normalvram --reserve-vram 2 --cuda-malloc --use-sage-attention"
      ;;
    ampere_datacenter)
      # A100/A800 - datacenter Ampere GPUs with large VRAM
      COMFY_EXTRA_ARGS="--gpu-only --cuda-malloc --use-sage-attention"
      ;;
    ampere_consumer)
      # RTX 3090 - 24GB
      COMFY_EXTRA_ARGS="--normalvram --reserve-vram 4 --cuda-malloc --use-sage-attention"
      ;;
    *)
      # Generic fallback - use PyTorch SDPA (works on all architectures)
      # SageAttention v2 kernels only compiled for SM 8.0/8.6/8.9 — an unrecognized
      # GPU could be Blackwell (SM 12.0) or future arch, so SDPA is the safe default
      COMFY_EXTRA_ARGS="--normalvram --cuda-malloc --use-pytorch-cross-attention"
      ;;
  esac
  log "GPU class: ${gpu_class} | COMFY_EXTRA_ARGS: ${COMFY_EXTRA_ARGS}"

  # MANDATORY auto-configuration of PYTORCH_CUDA_ALLOC_CONF
  # NOT user-overridable to ensure optimal memory management
  #
  # CRITICAL: These settings only affect the native allocator. ComfyUI enables
  # cudaMallocAsync by default, so native allocation requires
  # --disable-cuda-malloc explicitly.
  # cudaMallocAsync (enabled by --cuda-malloc) IGNORES: max_split_size_mb,
  # garbage_collection_threshold, roundup_power2_divisions, expandable_segments
  # If a GPU class uses --cuda-malloc, these settings have NO EFFECT.
  #
  # RTX 5090 explicitly disables cudaMallocAsync for its current memory policy.
  # RTX 4090 uses cudaMallocAsync, so the ada_high values below are retained as
  # documentation and for controlled native-allocator diagnostics only.
  # Other GPU classes retain their existing allocator behavior.
  case "${gpu_class}" in
    blackwell_consumer)
      # NO expandable_segments - this was causing allocator corruption after OOM
      # Reduced split size to 256MB to reduce fragmentation and help prevent OOM
      # Higher GC threshold (0.8) triggers more aggressive garbage collection
      export PYTORCH_CUDA_ALLOC_CONF="max_split_size_mb:256,garbage_collection_threshold:0.8,expandable_segments:False"
      ;;
    blackwell_workstation|blackwell_datacenter)
      # Blackwell workstation/datacenter (RTX PRO 6000, B100, B200) - plenty of VRAM
      # NO expandable_segments - Blackwell has allocator issues with expandable_segments after OOM
      # Larger split size is fine with 96GB+ VRAM
      export PYTORCH_CUDA_ALLOC_CONF="max_split_size_mb:2048,garbage_collection_threshold:0.8,expandable_segments:False"
      ;;
    hopper)
      # H100/H200 - Hopper architecture doesn't have the Blackwell expandable_segments issue
      export PYTORCH_CUDA_ALLOC_CONF="max_split_size_mb:2048,expandable_segments:True"
      ;;
    spark_unified)
      # cudaMallocAsync is active (--cuda-malloc), so these values are inert;
      # kept as the documented fallback should the allocator route change.
      # No expandable_segments: Blackwell allocator issues after OOM.
      export PYTORCH_CUDA_ALLOC_CONF="max_split_size_mb:512,expandable_segments:False"
      ;;
    ada_workstation)
      # RTX 6000 Ada - 48GB, but use smaller splits to reduce fragmentation (same as 4090)
      export PYTORCH_CUDA_ALLOC_CONF="max_split_size_mb:256,expandable_segments:True"
      ;;
    ada_high)
      export PYTORCH_CUDA_ALLOC_CONF="max_split_size_mb:256,garbage_collection_threshold:0.8,expandable_segments:True"
      ;;
    ampere_consumer)
      export PYTORCH_CUDA_ALLOC_CONF="max_split_size_mb:256,expandable_segments:True"
      ;;
    ada_mid)
      export PYTORCH_CUDA_ALLOC_CONF="max_split_size_mb:128,expandable_segments:True"
      ;;
    ampere_datacenter)
      export PYTORCH_CUDA_ALLOC_CONF="max_split_size_mb:512,expandable_segments:True"
      ;;
    *)
      export PYTORCH_CUDA_ALLOC_CONF="max_split_size_mb:256,expandable_segments:True"
      ;;
  esac

  # WSL2 override — platform trumps GPU class.
  #
  # expandable_segments relies on the CUDA virtual-memory (VMM) APIs, which WSL2
  # does not properly support. When it is enabled there, PyTorch aborts mid-job
  # with:
  #   !handles_.at(i) INTERNAL ASSERT FAILED at
  #   "/pytorch/c10/cuda/CUDACachingAllocator.cpp":396
  #
  # Production evidence (Datadog, 15d window ending 2026-08-16): 1,151 such
  # aborts across exactly three workers — nftTokenId 68, 3 and 48 — every one of
  # them a WSL2 RTX 4090 (ada_high). Twelve-plus Linux RTX 4090 workers on the
  # same GPU class and the same allocator string produced none. The table above
  # only guards the Blackwell classes, because the failure was first diagnosed on
  # Blackwell; the real axis is the platform, so force it off for every WSL2
  # worker regardless of GPU class.
  if is_wsl2; then
    local alloc_before="${PYTORCH_CUDA_ALLOC_CONF}"
    export PYTORCH_CUDA_ALLOC_CONF="${PYTORCH_CUDA_ALLOC_CONF//expandable_segments:True/expandable_segments:False}"
    if [[ "${PYTORCH_CUDA_ALLOC_CONF}" != "${alloc_before}" ]]; then
      log "WSL2 detected: forced expandable_segments:False (CUDA VMM unsupported on WSL2)"
    else
      log "WSL2 detected: expandable_segments already disabled for class ${gpu_class}"
    fi
  fi

  log "GPU-optimized PYTORCH_CUDA_ALLOC_CONF: ${PYTORCH_CUDA_ALLOC_CONF}"

  # MANDATORY auto-configuration of OMP_NUM_THREADS
  # NOTE: RTX 5090 uses 8 threads (matches local .bat for consistency)
  case "${gpu_class}" in
    blackwell_datacenter|hopper)
      export OMP_NUM_THREADS=64
      ;;
    blackwell_workstation)
      export OMP_NUM_THREADS=32
      ;;
    blackwell_consumer)
      export OMP_NUM_THREADS=8
      ;;
    spark_unified)
      # GB10: 20 ARM cores (10x Cortex-X925 + 10x Cortex-A725); CPU threads
      # also compete with the GPU for unified-memory bandwidth, so stay modest.
      export OMP_NUM_THREADS=8
      ;;
    *)
      export OMP_NUM_THREADS=8
      ;;
  esac
  log "GPU-optimized OMP_NUM_THREADS: ${OMP_NUM_THREADS}"

  # MANDATORY auto-configuration of TORCH_COMPILE
  # Disabled for consumer GPUs (compilation overhead), enabled for datacenter
  case "${gpu_class}" in
    blackwell_workstation|blackwell_datacenter|hopper)
      export TORCH_COMPILE=1
      export TORCH_COMPILE_MODE="max-autotune"
      log "GPU-optimized TORCH_COMPILE=1 (datacenter GPU)"
      ;;
    *)
      export TORCH_COMPILE=0
      log "GPU-optimized TORCH_COMPILE=0 (consumer GPU - faster startup)"
      ;;
  esac

  # CUDA 12.8 natively supports SM120. A legacy workaround forced Blackwell
  # runtime compilation to Hopper's compute_90 virtual architecture. That can
  # select the wrong generated-code path and masks missing SM120 extensions.
  # Remove only the value previously injected by this launcher; preserve an
  # explicit operator override with a different value.
  if [[ "${gpu_class}" == blackwell_consumer || "${gpu_class}" == blackwell_workstation || "${gpu_class}" == blackwell_datacenter || "${gpu_class}" == spark_unified ]]; then
    if [[ "${PYTORCH_NVRTC_FLAGS:-}" == "--gpu-architecture=compute_90" ]]; then
      unset PYTORCH_NVRTC_FLAGS
      log "Removed legacy compute_90 NVRTC override on Blackwell"
    elif [ -n "${PYTORCH_NVRTC_FLAGS:-}" ]; then
      log "PYTORCH_NVRTC_FLAGS explicitly set (${PYTORCH_NVRTC_FLAGS}), leaving unchanged"
    else
      log "Using CUDA 12.8 native Blackwell NVRTC architecture selection"
    fi
  fi

  # Additional performance optimizations (matching local .bat script)
  # Disable CUDA launch blocking for async execution
  export CUDA_LAUNCH_BLOCKING=0
  # Disable ComfyUI Manager front-end for faster startup (worker doesn't need UI)
  export DISABLE_COMFYUI_MANAGER_FRONT=1
  log "Set CUDA_LAUNCH_BLOCKING=0, DISABLE_COMFYUI_MANAGER_FRONT=1"
}

# ==============================================================================
# Attention Backend Validation / Fallback
# ==============================================================================
ensure_attention_backend() {
  # If COMFY_EXTRA_ARGS requests FlashAttention, verify it imports; otherwise fall back
  if [[ "${COMFY_EXTRA_ARGS}" == *"--use-flash-attention"* ]]; then
    if python - <<'PY' >/dev/null 2>&1
import sys
try:
    import flash_attn  # noqa: F401
except Exception:
    sys.exit(1)
sys.exit(0)
PY
    then
      log "FlashAttention import check: OK"
    else
      log "FlashAttention import failed; falling back to PyTorch SDPA"
      COMFY_EXTRA_ARGS="${COMFY_EXTRA_ARGS/--use-flash-attention/--use-pytorch-cross-attention}"
      log "Updated COMFY_EXTRA_ARGS: ${COMFY_EXTRA_ARGS}"
    fi
  fi

  # If COMFY_EXTRA_ARGS requests SageAttention, verify both the import and a
  # representative CUDA kernel invocation; otherwise fall back. Import-only
  # checks do not detect wheels missing the active GPU architecture.
  if [[ "${COMFY_EXTRA_ARGS}" == *"--use-sage-attention"* ]]; then
    if python - <<'PY' >/dev/null 2>&1
import sys
try:
    import torch
    from sageattention import sageattn

    device = torch.device("cuda")
    dtype = torch.bfloat16 if torch.cuda.is_bf16_supported() else torch.float16
    generator = torch.Generator(device=device).manual_seed(0)
    q = torch.randn((1, 8, 2048, 128), device=device, dtype=dtype, generator=generator)
    k = torch.randn((1, 8, 2048, 128), device=device, dtype=dtype, generator=generator)
    v = torch.randn((1, 8, 2048, 128), device=device, dtype=dtype, generator=generator)
    out = sageattn(q, k, v, tensor_layout="HND", is_causal=False)
    if out.shape != q.shape or not torch.isfinite(out).all().item():
        raise RuntimeError("SageAttention smoke test returned invalid output")
    reference = torch.nn.functional.scaled_dot_product_attention(q, k, v)
    cosine = torch.nn.functional.cosine_similarity(
        out.float().flatten(), reference.float().flatten(), dim=0
    )
    if cosine.item() < 0.98:
        raise RuntimeError(
            f"SageAttention smoke test diverged from SDPA (cosine={cosine.item():.6f})"
        )
except Exception:
    sys.exit(1)
sys.exit(0)
PY
    then
      log "SageAttention CUDA kernel check: OK"
    else
      log "SageAttention CUDA kernel check failed; falling back to PyTorch SDPA"
      COMFY_EXTRA_ARGS="${COMFY_EXTRA_ARGS/--use-sage-attention/--use-pytorch-cross-attention}"
      log "Updated COMFY_EXTRA_ARGS: ${COMFY_EXTRA_ARGS}"
    fi
  fi
}

# ==============================================================================
# ComfyUI Launch
# ==============================================================================
build_comfy_args() {
  local args="--listen ${COMFY_HOST} --port ${COMFY_PORT} --disable-auto-launch"
  # Default to empty to avoid unbound variable if not provided
  local attention="${COMFY_ATTENTION:-}"

  # Add attention backend flag if specified
  case "${attention}" in
    sage)
      args="${args} --use-sage-attention"
      log "Attention backend: SageAttention"
      ;;
    flash)
      args="${args} --use-flash-attention"
      log "Attention backend: FlashAttention"
      ;;
    pytorch)
      args="${args} --use-pytorch-cross-attention"
      log "Attention backend: PyTorch SDPA"
      ;;
    xformers)
      log "Attention backend: xformers (if available)"
      ;;
    "")
      log "Attention backend: auto (will use best available)"
      ;;
    *)
      log "Unknown attention backend: ${attention}, using auto"
      ;;
  esac

  # Add extra args (may include attention override)
  if [[ -n "${COMFY_EXTRA_ARGS}" ]]; then
    args="${args} ${COMFY_EXTRA_ARGS}"
  fi

  echo "${args}"
}

start_comfy() {
  local comfy_args
  comfy_args=$(build_comfy_args)

  log "Starting ComfyUI server on ${COMFY_HOST}:${COMFY_PORT}"
  log "ComfyUI args: ${comfy_args}"

  # Log environment settings
  log "PYTORCH_CUDA_ALLOC_CONF: ${PYTORCH_CUDA_ALLOC_CONF:-not set}"
  log "TORCH_COMPILE: ${TORCH_COMPILE:-not set}"
  log "OMP_NUM_THREADS: ${OMP_NUM_THREADS:-not set}"
  log "LD_PRELOAD: ${LD_PRELOAD:-not set}"

  # Log allocator backend (helps confirm native vs cudaMallocAsync)
  local alloc_backend=""
  alloc_backend=$(python - <<'PY' 2>/dev/null || true
import torch
try:
    print(torch.cuda.memory.get_allocator_backend())
except Exception:
    print("unknown")
PY
)
  if [[ -n "${alloc_backend}" ]]; then
    log "PyTorch allocator backend: ${alloc_backend}"
  else
    log "PyTorch allocator backend: unknown"
  fi

  # Change to ComfyUI root directory
  cd "${COMFY_ROOT}"

  # shellcheck disable=SC2086
  "${COMFY_BIN}" main.py ${comfy_args} &
  COMFY_PID=$!
  log "ComfyUI PID ${COMFY_PID}"
}

wait_for_comfy() {
  local elapsed=0
  local url="http://127.0.0.1:${COMFY_PORT}${WAN_READY_ENDPOINT}?client_id=${WAN_CLIENT_ID}"

  log "Waiting for ComfyUI readiness (${WAN_HEALTH_TIMEOUT}s timeout)"
  until curl -fsS "${url}" >/dev/null 2>&1; do
    sleep 2
    elapsed=$((elapsed + 2))
    if [[ "${elapsed}" -ge "${WAN_HEALTH_TIMEOUT}" ]]; then
      die "ComfyUI failed to become ready within ${WAN_HEALTH_TIMEOUT}s"
    fi
    if ! kill -0 "${COMFY_PID}" >/dev/null 2>&1; then
      die "ComfyUI process exited unexpectedly"
    fi
  done
  export COMFY_READY_AT_MS="$(($(date +%s) * 1000))"
  log "ComfyUI is ready"
}

run_prewarm_hook() {
  if [[ -z "${WAN_PREWARM_HOOK}" ]]; then
    return
  fi
  log "Running prewarm hook: ${WAN_PREWARM_HOOK}"
  if ! bash -c "${WAN_PREWARM_HOOK}"; then
    die "Prewarm hook failed"
  fi
}

# ==============================================================================
# Node.js Supervisor
# ==============================================================================
start_supervisor() {
  if [[ ! -f "${WAN_SUPERVISOR_ENTRY}" ]]; then
    die "Supervisor entry '${WAN_SUPERVISOR_ENTRY}' not found"
  fi
  log "Starting NodeJS supervisor (${WAN_SUPERVISOR_ENTRY})"
  cd "${COMFY_ROOT}"
  node "${WAN_SUPERVISOR_ENTRY}" &
  SUPERVISOR_PID=$!
  log "Supervisor PID ${SUPERVISOR_PID}"
}

# ==============================================================================
# Shutdown Handler
# ==============================================================================
stop_child_bounded() {
  local pid="$1"
  local label="$2"
  local attempt

  if ! kill -0 "${pid}" >/dev/null 2>&1; then
    wait "${pid}" 2>/dev/null || true
    return
  fi

  log "Stopping ${label} (${pid})"
  kill "${pid}" 2>/dev/null || true
  for attempt in 1 2 3 4 5; do
    if ! kill -0 "${pid}" >/dev/null 2>&1; then
      wait "${pid}" 2>/dev/null || true
      return
    fi
    sleep 1
  done

  if ! kill -0 "${pid}" >/dev/null 2>&1; then
    wait "${pid}" 2>/dev/null || true
    return
  fi

  # A wedged inference child must not keep the container alive forever after
  # the supervisor deliberately exits to obtain a clean GPU lifecycle.
  log "${label} (${pid}) did not stop within 5s; sending SIGKILL"
  kill -KILL "${pid}" 2>/dev/null || true
  # Do not wait after KILL: an uninterruptible D-state child can remain visible
  # even then. Returning lets PID 1 exit so the container runtime tears down the
  # namespace and applies its normal restart policy.
}

shutdown() {
  local code=$?
  log "Received shutdown signal (code ${code})"
  if [[ -n "${SUPERVISOR_PID:-}" ]] && kill -0 "${SUPERVISOR_PID}" >/dev/null 2>&1; then
    stop_child_bounded "${SUPERVISOR_PID}" "supervisor"
  fi
  if [[ -n "${COMFY_PID:-}" ]] && kill -0 "${COMFY_PID}" >/dev/null 2>&1; then
    stop_child_bounded "${COMFY_PID}" "ComfyUI"
  fi
  exit "${code}"
}

# ==============================================================================
# Main Execution
# ==============================================================================
init_volumes
retire_replaced_models
setup_support_logging
ensure_gpu
ensure_attention_backend
start_comfy
trap shutdown EXIT INT TERM
wait_for_comfy
run_prewarm_hook
start_supervisor

# Wait for supervisor (primary process)
wait "${SUPERVISOR_PID}"
