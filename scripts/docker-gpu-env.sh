#!/usr/bin/env bash
# ==============================================================================
# GPU-Specific Environment Configuration for ComfyUI Wan 2.2 Worker
# ==============================================================================
# This script outputs environment variables optimized for specific GPU types.
# Usage:
#   source scripts/docker-gpu-env.sh rtx5090
#   source scripts/docker-gpu-env.sh h100
#   source scripts/docker-gpu-env.sh rtx4090
#
# Or use in docker-compose:
#   env_file: scripts/docker-gpu-env.sh rtx5090
# ==============================================================================

set -euo pipefail

GPU_TYPE="${1:-auto}"

# Auto-detect GPU if not specified
if [[ "${GPU_TYPE}" == "auto" ]]; then
  if command -v nvidia-smi >/dev/null 2>&1; then
    GPU_NAME=$(nvidia-smi --query-gpu=name --format=csv,noheader | head -1 | tr '[:upper:]' '[:lower:]')
    case "${GPU_NAME}" in
      *5090*|*"rtx 50"*) GPU_TYPE="rtx5090" ;;
      *"pro 6000"*) GPU_TYPE="rtx_pro_6000" ;;
      *b200*) GPU_TYPE="b200" ;;
      *b100*) GPU_TYPE="b100" ;;
      *h200*) GPU_TYPE="h200" ;;
      *h100*) GPU_TYPE="h100" ;;
      *4090*) GPU_TYPE="rtx4090" ;;
      *4080*) GPU_TYPE="rtx4080" ;;
      *a100*) GPU_TYPE="a100" ;;
      *gb10*|*"dgx spark"*) GPU_TYPE="gb10" ;;
      *) GPU_TYPE="generic" ;;
    esac
  else
    GPU_TYPE="generic"
  fi
fi

echo "# GPU-optimized environment for: ${GPU_TYPE}"

# Detect WSL2. Mirrors is_wsl2() in scripts/wan_worker_boot.sh, which is the
# runtime authority; kept in sync so this helper never emits a value the boot
# script would immediately override.
is_wsl2() {
  local release
  release=$(uname -r 2>/dev/null | tr '[:upper:]' '[:lower:]')
  [[ "${release}" == *microsoft* || "${release}" == *wsl* ]]
}

emit_gpu_env() {
case "${GPU_TYPE}" in
  # ===========================================================================
  # BLACKWELL ARCHITECTURE (SM100) - RTX 5090
  # ===========================================================================
  rtx5090|blackwell)
    cat << 'EOF'
# RTX 5090 (Blackwell SM120) Optimizations
# 32GB VRAM - Use normalvram with aggressive cleanup

# CUDA Memory Allocator - for 32GB VRAM
# Using native PyTorch allocator (not cudaMallocAsync) - performance is same on Blackwell
PYTORCH_CUDA_ALLOC_CONF=max_split_size_mb:256,garbage_collection_threshold:0.8,expandable_segments:False

# Disable torch.compile for now (may cause issues with new arch)
TORCH_COMPILE=0
TORCH_COMPILE_MODE=reduce-overhead

# Thread optimization (16 P-cores typical on Blackwell systems)
OMP_NUM_THREADS=16
MKL_NUM_THREADS=16

# CUDA optimizations
CUDA_LAUNCH_BLOCKING=0
CUDA_MODULE_LOADING=0

#ComfyUI launch flags
# --normalvram: Only mode that works (--gpu-only/--highvram OOM during model load)
# Worker does aggressive post-job cleanup to prevent lowvram mode
# --reserve-vram 2: Minimal reserve so ComfyUI sees ~30GB available
# --disable-pinned-memory: Required for Blackwell stability
# Native allocation prevents cudaMallocAsync from exhausting the 32GB pool
# during Wan Animate LoRA patching and decoding.
COMFY_EXTRA_ARGS=--normalvram --reserve-vram 2 --disable-cuda-malloc --disable-pinned-memory --use-sage-attention

# Attention backend - SageAttention2++ SM120 CUDA kernel
COMFY_ATTENTION=sage

# FP8 compute is natively supported on Blackwell
COMFY_FP8_COMPUTE=1
EOF
    ;;

  # ===========================================================================
  # BLACKWELL ARCHITECTURE (SM100) - RTX Pro 6000 (96GB VRAM)
  # ===========================================================================
  rtx_pro_6000|"rtx pro 6000"|rtxpro6000)
    cat << 'EOF'
# RTX PRO 6000 (Blackwell SM120) Optimizations
# 96GB GDDR7 VRAM - Massive headroom, can run anything
# Supports MIG: 4x24GB, 2x48GB, or 1x96GB instances

# CUDA Memory Allocator - generous for 96GB
# NO expandable_segments - causes allocator corruption (!handles_.at(i)) on Blackwell after OOM
PYTORCH_CUDA_ALLOC_CONF=max_split_size_mb:2048,garbage_collection_threshold:0.8,expandable_segments:False

# Enable torch.compile - 96GB can handle the overhead
TORCH_COMPILE=1
TORCH_COMPILE_MODE=max-autotune

# Thread optimization for workstation (high core count)
OMP_NUM_THREADS=32
MKL_NUM_THREADS=32

# CUDA optimizations
CUDA_LAUNCH_BLOCKING=0
CUDA_MODULE_LOADING=LAZY

# ComfyUI launch flags
# Use --normalvram to allow CPU offloading during memory spikes (e.g., LTX-2 audio_to_video_attn)
# --gpu-only disables this and causes OOM even with 96GB VRAM
# Still use --disable-pinned-memory for Blackwell stability
# Uses the SageAttention2++ SM120 CUDA kernel
COMFY_EXTRA_ARGS=--normalvram --reserve-vram 4 --cuda-malloc --disable-pinned-memory --use-sage-attention

# SageAttention2++ SM120 CUDA kernel
COMFY_ATTENTION=sage

COMFY_FP8_COMPUTE=1
EOF
    ;;

  # ===========================================================================
  # BLACKWELL DATACENTER (SM100) - B100, B200
  # ===========================================================================
  b100)
    cat << 'EOF'
# NVIDIA B100 (Blackwell SM100) Optimizations
# 180GB HBM3e VRAM - Datacenter GPU, massive capacity

# CUDA Memory Allocator - maximum for 180GB
# NO expandable_segments - causes allocator corruption on Blackwell after OOM
PYTORCH_CUDA_ALLOC_CONF=max_split_size_mb:4096,garbage_collection_threshold:0.8,expandable_segments:False

# Enable torch.compile - plenty of headroom
TORCH_COMPILE=1
TORCH_COMPILE_MODE=max-autotune

# Thread optimization for datacenter (very high core count)
OMP_NUM_THREADS=64
MKL_NUM_THREADS=64

# CUDA optimizations
CUDA_LAUNCH_BLOCKING=0
CUDA_MODULE_LOADING=LAZY

# ComfyUI launch flags
# --gpu-only: 180GB VRAM is sufficient to keep everything on GPU
# Uses PyTorch SDPA - SageAttention kernels not compiled for Blackwell (SM 12.0)
COMFY_EXTRA_ARGS=--gpu-only --reserve-vram 1 --cuda-malloc --disable-pinned-memory --use-pytorch-cross-attention

COMFY_ATTENTION=pytorch
COMFY_FP8_COMPUTE=1

# Multi-GPU / NVLink optimizations
NCCL_P2P_LEVEL=NVL
NCCL_SHM_DISABLE=0
EOF
    ;;

  b200)
    cat << 'EOF'
# NVIDIA B200 (Blackwell SM100) Optimizations
# 192GB HBM3e VRAM - Flagship datacenter GPU

# CUDA Memory Allocator - maximum for 192GB
# NO expandable_segments - causes allocator corruption on Blackwell after OOM
PYTORCH_CUDA_ALLOC_CONF=max_split_size_mb:4096,garbage_collection_threshold:0.8,expandable_segments:False

# Enable torch.compile - plenty of headroom
TORCH_COMPILE=1
TORCH_COMPILE_MODE=max-autotune

# Thread optimization for datacenter
OMP_NUM_THREADS=64
MKL_NUM_THREADS=64

# CUDA optimizations
CUDA_LAUNCH_BLOCKING=0
CUDA_MODULE_LOADING=LAZY

# ComfyUI launch flags
# --gpu-only: 192GB VRAM is sufficient to keep everything on GPU
# Uses PyTorch SDPA - SageAttention kernels not compiled for Blackwell (SM 12.0)
COMFY_EXTRA_ARGS=--gpu-only --reserve-vram 1 --cuda-malloc --disable-pinned-memory --use-pytorch-cross-attention

COMFY_ATTENTION=pytorch
COMFY_FP8_COMPUTE=1

# Multi-GPU / NVLink optimizations
NCCL_P2P_LEVEL=NVL
NCCL_SHM_DISABLE=0
EOF
    ;;

  # ===========================================================================
  # HOPPER ARCHITECTURE (SM90) - H100, H200
  # ===========================================================================
  h100|hopper)
    cat << 'EOF'
# H100 (Hopper SM90) Optimizations
# 80GB VRAM (PCIe) or 94GB (SXM) - Plenty of headroom

# CUDA Memory Allocator - very generous for datacenter GPU
PYTORCH_CUDA_ALLOC_CONF=max_split_size_mb:2048,expandable_segments:True

# Enable torch.compile with max-autotune for H100
TORCH_COMPILE=1
TORCH_COMPILE_MODE=max-autotune

# Thread optimization (high core count systems)
OMP_NUM_THREADS=32
MKL_NUM_THREADS=32

# CUDA optimizations
CUDA_LAUNCH_BLOCKING=0
CUDA_MODULE_LOADING=LAZY

# ComfyUI launch flags
# Use --normalvram to allow CPU offloading during memory spikes (e.g., LTX-2 audio_to_video_attn)
# --gpu-only disables this and causes OOM even with 80GB+ VRAM
COMFY_EXTRA_ARGS=--normalvram --reserve-vram 4 --cuda-malloc --use-flash-attention

# FlashAttention is optimal for H100 (Hopper has native FP8 tensor cores)
COMFY_ATTENTION=flash

# Enable FP8 compute - H100 has excellent FP8 support
COMFY_FP8_COMPUTE=1

# NVLink/NVSwitch optimizations (if multi-GPU)
NCCL_P2P_LEVEL=NVL
NCCL_SHM_DISABLE=0
EOF
    ;;

  h200)
    cat << 'EOF'
# H200 (Hopper SM90) Optimizations
# 141GB HBM3e VRAM - Enhanced Hopper with more memory

# CUDA Memory Allocator - very generous for 141GB
PYTORCH_CUDA_ALLOC_CONF=max_split_size_mb:4096,expandable_segments:True

# Enable torch.compile
TORCH_COMPILE=1
TORCH_COMPILE_MODE=max-autotune

# Thread optimization for datacenter
OMP_NUM_THREADS=64
MKL_NUM_THREADS=64

# CUDA optimizations
CUDA_LAUNCH_BLOCKING=0
CUDA_MODULE_LOADING=LAZY

# ComfyUI launch flags
# Use --normalvram to allow CPU offloading during memory spikes (e.g., LTX-2 audio_to_video_attn)
COMFY_EXTRA_ARGS=--normalvram --reserve-vram 4 --cuda-malloc --use-flash-attention

COMFY_ATTENTION=flash
COMFY_FP8_COMPUTE=1

# Multi-GPU optimizations
NCCL_P2P_LEVEL=NVL
NCCL_SHM_DISABLE=0
EOF
    ;;

  # ===========================================================================
  # ADA LOVELACE ARCHITECTURE (SM89) - RTX 4090, RTX 4080
  # ===========================================================================
  rtx4090|ada)
    cat << 'EOF'
# RTX 4090 (Ada Lovelace SM89) Optimizations
# 24GB VRAM - Requires careful memory management for large models

# CUDA Memory Allocator - retained for native-allocator diagnostics. ComfyUI's
# cudaMallocAsync backend ignores these native allocator tuning values.
PYTORCH_CUDA_ALLOC_CONF=max_split_size_mb:256,garbage_collection_threshold:0.8,expandable_segments:True

# Enable torch.compile for Ada
TORCH_COMPILE=1
TORCH_COMPILE_MODE=max-autotune

# Thread optimization
OMP_NUM_THREADS=8
MKL_NUM_THREADS=8

# CUDA optimizations
CUDA_LAUNCH_BLOCKING=0
CUDA_MODULE_LOADING=LAZY

# ComfyUI launch flags
# cudaMallocAsync provides the best throughput and avoids native allocator
# corruption after memory pressure.
COMFY_EXTRA_ARGS=--normalvram --reserve-vram 4 --cuda-malloc --use-sage-attention

# SageAttention is optimal for RTX 4090
COMFY_ATTENTION=sage

# FP8 compute supported on Ada
COMFY_FP8_COMPUTE=1
EOF
    ;;

  rtx4080)
    cat << 'EOF'
# RTX 4080 (Ada Lovelace SM89) Optimizations
# 16GB VRAM - More aggressive memory management needed

# CUDA Memory Allocator - very conservative for 16GB
PYTORCH_CUDA_ALLOC_CONF=max_split_size_mb:128,expandable_segments:True

# Disable torch.compile to save VRAM
TORCH_COMPILE=0

# Thread optimization
OMP_NUM_THREADS=8
MKL_NUM_THREADS=8

# CUDA optimizations
CUDA_LAUNCH_BLOCKING=0
CUDA_MODULE_LOADING=LAZY

# ComfyUI launch flags
# lowvram may be needed for 14B models
COMFY_EXTRA_ARGS=--normalvram --reserve-vram 2 --cuda-malloc --use-sage-attention

COMFY_ATTENTION=sage
COMFY_FP8_COMPUTE=1
EOF
    ;;

  # ===========================================================================
  # AMPERE ARCHITECTURE (SM86) - RTX 3090
  # ===========================================================================
  rtx3090|"rtx 3090"|3090)
    cat << 'EOF'
# RTX 3090 (Ampere SM86) Optimizations
# 24GB VRAM - same as RTX 4090 but older architecture

# CUDA Memory Allocator - conservative for 24GB
PYTORCH_CUDA_ALLOC_CONF=max_split_size_mb:256,expandable_segments:True

# Disable torch.compile (older architecture, slower compilation)
TORCH_COMPILE=0
TORCH_COMPILE_MODE=reduce-overhead

# Thread optimization
OMP_NUM_THREADS=8
MKL_NUM_THREADS=8

# CUDA optimizations
CUDA_LAUNCH_BLOCKING=0
CUDA_MODULE_LOADING=LAZY

# ComfyUI launch flags
# --normalvram + --reserve-vram 4 for 24GB VRAM management
COMFY_EXTRA_ARGS=--normalvram --reserve-vram 4 --cuda-malloc --use-sage-attention

COMFY_ATTENTION=sage
# FP8 not natively supported on Ampere (emulated, slower)
COMFY_FP8_COMPUTE=0
EOF
    ;;

  # ===========================================================================
  # AMPERE DATACENTER (SM80) - A100
  # ===========================================================================
  a100|ampere)
    cat << 'EOF'
# A100 (Ampere SM80) Optimizations
# 40GB or 80GB VRAM

# CUDA Memory Allocator
PYTORCH_CUDA_ALLOC_CONF=max_split_size_mb:512,expandable_segments:True

# Enable torch.compile
TORCH_COMPILE=1
TORCH_COMPILE_MODE=max-autotune

# Thread optimization for datacenter
OMP_NUM_THREADS=16
MKL_NUM_THREADS=16

# CUDA optimizations
CUDA_LAUNCH_BLOCKING=0
CUDA_MODULE_LOADING=LAZY

# ComfyUI launch flags
COMFY_EXTRA_ARGS=--gpu-only --cuda-malloc --use-sage-attention

COMFY_ATTENTION=sage
COMFY_FP8_COMPUTE=0
EOF
    ;;

  # ===========================================================================
  # DGX SPARK (SM121, Linux ARM64) - GB10 Grace Blackwell, 128GB unified memory
  # ===========================================================================
  gb10|spark)
    cat << 'EOF'
# DGX Spark (GB10, Blackwell SM121) Optimizations
# 128GB LPDDR5x unified memory shared by CPU and GPU; nvidia-smi reports no
# dedicated VRAM. Requires the Linux ARM64 CUDA 13 image
# (Dockerfile.wan-worker.spark).

# CUDA Memory Allocator - cudaMallocAsync active, values below are the
# documented fallback should the allocator route change.
PYTORCH_CUDA_ALLOC_CONF=max_split_size_mb:512,expandable_segments:False

# Disable torch.compile until qualified on SM121
TORCH_COMPILE=0
TORCH_COMPILE_MODE=reduce-overhead

# Thread optimization (20 ARM cores; CPU threads share memory bandwidth with
# the GPU on unified memory, so stay modest)
OMP_NUM_THREADS=8
MKL_NUM_THREADS=8

# CUDA optimizations
CUDA_LAUNCH_BLOCKING=0
CUDA_MODULE_LOADING=LAZY

# ComfyUI launch flags
# --normalvram + --reserve-vram 16: the GPU pool is also the system's only
# RAM; the reserve protects the OS, Node worker, and ffmpeg encodes.
# --disable-pinned-memory: pinned host memory is meaningless on unified memory
# SageAttention: real SM121 build (1.46-1.89x vs SDPA at H3 sequence lengths,
# cosine 0.99923); boot falls back to SDPA if the kernel check fails
COMFY_EXTRA_ARGS=--normalvram --reserve-vram 16 --cuda-malloc --disable-pinned-memory --use-sage-attention --preview-method none

COMFY_ATTENTION=sage
COMFY_FP8_COMPUTE=0
EOF
    ;;

  # ===========================================================================
  # GENERIC / FALLBACK
  # ===========================================================================
  generic|*)
    cat << 'EOF'
# Generic GPU Configuration
# Conservative settings for unknown GPU types

PYTORCH_CUDA_ALLOC_CONF=max_split_size_mb:256,expandable_segments:True
TORCH_COMPILE=0
OMP_NUM_THREADS=8
MKL_NUM_THREADS=8
CUDA_LAUNCH_BLOCKING=0
CUDA_MODULE_LOADING=LAZY

COMFY_EXTRA_ARGS=--normalvram --cuda-malloc

COMFY_ATTENTION=pytorch
COMFY_FP8_COMPUTE=0
EOF
    ;;
esac
}

# WSL2 override — platform trumps GPU class. expandable_segments depends on the
# CUDA VMM APIs, which WSL2 does not properly support; leaving it on there aborts
# jobs with an INTERNAL ASSERT in CUDACachingAllocator.cpp. See the longer note
# in scripts/wan_worker_boot.sh.
if is_wsl2; then
  echo "# WSL2 detected: expandable_segments forced off (CUDA VMM unsupported)"
  emit_gpu_env | sed 's/expandable_segments:True/expandable_segments:False/'
else
  emit_gpu_env
fi
