# Sogni Comfy Worker - Docker GPU Optimization Guide

This guide covers building and running the Docker worker with GPU-specific optimizations for maximum performance.

## Quick Start (End Users)

For most users, download the installer package and run:

```bash
# Windows
worker-install.bat
worker-start.bat

# Linux
./worker-install.sh
./worker-start.sh
```

The installer handles Docker setup, GPU detection, and configuration automatically.

---

## Building from Source (Developers)

## Supported GPUs

| GPU | Architecture | Compute Cap | VRAM | Recommended Profile |
|-----|--------------|-------------|------|---------------------|
| **RTX 5090** | Blackwell | SM100 | 32GB | `--profile blackwell` |
| **RTX Pro 6000** | Blackwell | SM100 | 96GB | `--profile rtxpro6000` |
| **B100** | Blackwell | SM100 | 180GB | `--profile b100` |
| **B200** | Blackwell | SM100 | 192GB | `--profile b200` |
| **H100** | Hopper | SM90 | 80-94GB | `--profile hopper` |
| **H200** | Hopper | SM90 | 141GB | `--profile h200` |
| **RTX 4090** | Ada Lovelace | SM89 | 24GB | `--profile ada` |
| **RTX 4080** | Ada Lovelace | SM89 | 16GB | `--profile ada` |
| **RTX 3090** | Ampere | SM86 | 24GB | `--profile ampere` |
| **A100** | Ampere | SM80 | 40/80GB | `--profile a100` |

## Quick Start

### Building for Your GPU

```bash
# RTX 5090 / Blackwell (recommended for latest GPUs)
./scripts/docker-build.sh blackwell

# H100 / Hopper (datacenter GPUs)
./scripts/docker-build.sh hopper

# RTX 4090 / Ada Lovelace
./scripts/docker-build.sh ada

# RTX 3090 / Ampere consumer
./scripts/docker-build.sh ampere

# A100 / Ampere datacenter
./scripts/docker-build.sh a100

# Multi-architecture (supports all GPUs, larger image)
./scripts/docker-build.sh all
```

### Running with Docker Compose

```bash
# RTX 5090 / Blackwell
docker compose -f docker-compose.wan-worker.yml --profile blackwell up

# H100 / Hopper
docker compose -f docker-compose.wan-worker.yml --profile hopper up

# RTX 4090 / Ada
docker compose -f docker-compose.wan-worker.yml --profile ada up

# RTX 3090 / Ampere
docker compose -f docker-compose.wan-worker.yml --profile ampere up
```

### Running with Docker CLI

```bash
# Basic run
docker run --gpus all -p 8188:8188 -p 8000:8000 sogni/comfy-worker:latest

# With persistent model storage (recommended)
docker run --gpus all -p 8188:8188 -p 8000:8000 \
  -v ./data:/data \
  -v ./data-models:/data-models \
  --env-file .env \
  sogni/comfy-worker:latest

# With full configuration (example for RTX 4090)
docker run --gpus all -p 8188:8188 -p 8000:8000 \
  --shm-size=8g \
  -v ./data:/data \
  -v ./data-models:/data-models \
  -e API_KEY=your_api_key \
  -e NFT_TOKEN_ID=your_nft_token \
  -e PYTORCH_CUDA_ALLOC_CONF="max_split_size_mb:256,expandable_segments:True" \
  -e COMFY_EXTRA_ARGS="--normalvram --reserve-vram 4 --use-sage-attention" \
  sogni/comfy-worker:ada
```

## GPU-Specific Optimizations

### RTX 5090 (Blackwell SM100) - 32GB VRAM

**⚠️ CRITICAL: Do NOT use `--highvram` on RTX 5090!**

The `--highvram` flag causes OOM errors on Blackwell architecture due to pinned memory incompatibilities. Always use `--normalvram` with `--disable-pinned-memory`.

**Key Features:**
- 32GB GDDR7 VRAM - good for most workflows
- Native FP8 tensor cores with improved throughput
- PyTorch SDPA for attention (SageAttention2 kernels not yet compiled for Blackwell SM 12.0)
- Requires `--disable-pinned-memory` flag for stability

**Recommended Settings:**
```bash
PYTORCH_CUDA_ALLOC_CONF=max_split_size_mb:1024,expandable_segments:True
TORCH_COMPILE=0  # Disable until PyTorch Blackwell support matures
OMP_NUM_THREADS=16
# CRITICAL: --normalvram + --disable-pinned-memory required for stability
# Uses PyTorch SDPA - SageAttention kernels not compiled for Blackwell (SM 12.0)
COMFY_EXTRA_ARGS=--normalvram --reserve-vram 2 --cuda-malloc --disable-pinned-memory --use-pytorch-cross-attention
```

**Notes:**
- **NEVER** use `--highvram` - causes OOM on Blackwell
- Always include `--disable-pinned-memory`
- `--normalvram` provides stable memory management
- Uses PyTorch SDPA (SageAttention2 kernels not compiled for Blackwell SM 12.0)

---

### RTX Pro 6000 (Blackwell SM100) - 96GB VRAM

**Key Features:**
- 96GB GDDR7 VRAM - can run any model configuration
- Supports MIG (Multi-Instance GPU): 4×24GB, 2×48GB, or 1×96GB
- Native FP8 tensor cores
- Safe to use `--gpu-only` with this much VRAM

**Recommended Settings:**
```bash
PYTORCH_CUDA_ALLOC_CONF=max_split_size_mb:2048,expandable_segments:True
TORCH_COMPILE=1
TORCH_COMPILE_MODE=max-autotune
OMP_NUM_THREADS=32
# --gpu-only is safe with 96GB, still need --disable-pinned-memory for Blackwell
# Uses PyTorch SDPA - SageAttention kernels not compiled for Blackwell (SM 12.0)
COMFY_EXTRA_ARGS=--gpu-only --cuda-malloc --disable-pinned-memory --use-pytorch-cross-attention
```

**Notes:**
- `--gpu-only` is safe with 96GB VRAM
- Still requires `--disable-pinned-memory` (Blackwell architecture)
- torch.compile can be enabled with this much headroom

---

### B100 / B200 (Blackwell Datacenter) - 180-192GB VRAM

**Key Features:**
- B100: 180GB HBM3e | B200: 192GB HBM3e
- Datacenter-grade with NVLink support
- Maximum performance configurations possible

**Recommended Settings:**
```bash
PYTORCH_CUDA_ALLOC_CONF=max_split_size_mb:4096,expandable_segments:True
TORCH_COMPILE=1
TORCH_COMPILE_MODE=max-autotune
OMP_NUM_THREADS=64
# Uses PyTorch SDPA - SageAttention kernels not compiled for Blackwell (SM 12.0)
COMFY_EXTRA_ARGS=--gpu-only --cuda-malloc --disable-pinned-memory --use-pytorch-cross-attention

# Multi-GPU / NVLink optimizations
NCCL_P2P_LEVEL=NVL
NCCL_SHM_DISABLE=0
```

**Notes:**
- Maximum memory allocator settings
- Full torch.compile optimization enabled
- NVLink optimizations for multi-GPU setups

### H100 (Hopper SM90) - 80-94GB VRAM

**Key Features:**
- 80GB (PCIe) or 94GB (SXM) HBM3 VRAM
- FlashAttention 3 provides best performance
- Native FP8 with transformer engine support
- torch.compile works well

**Recommended Settings:**
```bash
PYTORCH_CUDA_ALLOC_CONF=max_split_size_mb:2048,expandable_segments:True
TORCH_COMPILE=1
TORCH_COMPILE_MODE=max-autotune
OMP_NUM_THREADS=32
COMFY_EXTRA_ARGS=--gpu-only --cuda-malloc --use-flash-attention
```

**Notes:**
- Use `--gpu-only` - plenty of VRAM
- FlashAttention 3 is optimal for H100
- Enable torch.compile for maximum performance

---

### H200 (Hopper SM90) - 141GB VRAM

**Key Features:**
- 141GB HBM3e VRAM - enhanced Hopper
- Same architecture as H100 with more memory
- FlashAttention 3 optimal

**Recommended Settings:**
```bash
PYTORCH_CUDA_ALLOC_CONF=max_split_size_mb:4096,expandable_segments:True
TORCH_COMPILE=1
TORCH_COMPILE_MODE=max-autotune
OMP_NUM_THREADS=64
COMFY_EXTRA_ARGS=--gpu-only --cuda-malloc --use-flash-attention
```

### RTX 4090 (Ada Lovelace SM89)

**Key Features:**
- 24GB VRAM - requires careful memory management
- SageAttention provides best performance
- FP8 compute supported
- May need model offloading for 81+ frame generations

**Recommended Settings:**
```bash
PYTORCH_CUDA_ALLOC_CONF=max_split_size_mb:256,expandable_segments:True
TORCH_COMPILE=1
TORCH_COMPILE_MODE=max-autotune
OMP_NUM_THREADS=8
COMFY_EXTRA_ARGS=--normalvram --reserve-vram 4 --cuda-malloc --use-sage-attention
```

**Notes:**
- Use `--normalvram` instead of `--highvram`
- 61 frames is optimal (no offloading), 81+ may require offloading
- Lower `--reserve-vram` if you need more model memory

---

### RTX 3090 (Ampere SM86) - 24GB VRAM

**Key Features:**
- 24GB VRAM - same as RTX 4090 but older architecture
- SageAttention provides best performance
- FP8 not natively supported (emulated, slower than Ada)
- Slightly slower than RTX 4090 due to older architecture

**Recommended Settings:**
```bash
PYTORCH_CUDA_ALLOC_CONF=max_split_size_mb:256,expandable_segments:True
TORCH_COMPILE=0  # Disabled - slower compilation on Ampere
OMP_NUM_THREADS=8
COMFY_EXTRA_ARGS=--normalvram --reserve-vram 4 --cuda-malloc --use-sage-attention
```

**Notes:**
- Use `--normalvram` with `--reserve-vram 4` for stability
- 61 frames optimal, 81+ frames may require offloading
- SageAttention provides significant speedup over PyTorch SDPA
- Consider using FP16 instead of FP8 for better quality/speed tradeoff

---

### A100 (Ampere SM80) - 40/80GB VRAM

**Key Features:**
- 40GB (PCIe) or 80GB (SXM) VRAM
- Datacenter-grade with NVLink support
- SageAttention provides best performance

**Recommended Settings:**
```bash
PYTORCH_CUDA_ALLOC_CONF=max_split_size_mb:512,expandable_segments:True
TORCH_COMPILE=1
TORCH_COMPILE_MODE=max-autotune
OMP_NUM_THREADS=16
COMFY_EXTRA_ARGS=--gpu-only --cuda-malloc --use-sage-attention
```

**Notes:**
- Use `--gpu-only` with 80GB models
- 40GB models may need `--normalvram` for larger workflows
- SageAttention optimal for A100

## Environment Variables

### Core Settings

| Variable | Description | Default |
|----------|-------------|---------|
| `WAN_WORKFLOW_GROUP` | Workflows to enable: `all`, `t2v`, `i2v`, `s2v`, `animate` | `all` |
| `WAN_SKIP_DOWNLOAD` | Skip model download on startup | `0` |
| `COMFY_PORT` | ComfyUI HTTP port | `8188` |
| `COMFY_EXTRA_ARGS` | Additional ComfyUI launch arguments | `` |

### GPU Optimization

| Variable | Description | Example |
|----------|-------------|---------|
| `PYTORCH_CUDA_ALLOC_CONF` | CUDA memory allocator settings | `max_split_size_mb:512,expandable_segments:True` |
| `TORCH_COMPILE` | Enable torch.compile | `0` or `1` |
| `TORCH_COMPILE_MODE` | Compile optimization level | `reduce-overhead`, `max-autotune` |
| `OMP_NUM_THREADS` | OpenMP thread count | `8` |
| `COMFY_ATTENTION` | Attention backend | `sage`, `flash`, `pytorch` |

### Model Storage

| Variable | Description | Default |
|----------|-------------|---------|
| `HF_TOKEN` | Hugging Face token for downloads | `` |
| `WAN_MODELS_DIR` | Custom models directory | `` |

## Attention Backends

The attention backend is auto-configured by GPU detection:

| GPU Architecture | Backend | Reason |
|-----------------|---------|--------|
| Blackwell (RTX 5090, RTX Pro 6000, B100, B200) | PyTorch SDPA | SageAttention2 kernels not compiled for SM 12.0 |
| Ada (RTX 4090, RTX 4080) | SageAttention | Optimal performance |
| Ampere Consumer (RTX 3090) | SageAttention | Optimal performance |
| Ampere Datacenter (A100) | SageAttention | Optimal performance |
| Hopper (H100, H200) | FlashAttention | Native support |

### SageAttention (Ada, Ampere)

Optimized INT8/FP8 attention with minimal quality loss. **Recommended for RTX 4090, RTX 3090, A100.**

```bash
COMFY_EXTRA_ARGS=--use-sage-attention
# or
COMFY_ATTENTION=sage
```

### FlashAttention (Hopper)

Optimized for Hopper architecture with native FP8 support. **Recommended for H100, H200.**

```bash
COMFY_EXTRA_ARGS=--use-flash-attention
# or
COMFY_ATTENTION=flash
```

### PyTorch SDPA (Blackwell, Fallback)

Built-in PyTorch scaled dot product attention. **Used for Blackwell GPUs** (RTX 5090, RTX Pro 6000) since SageAttention2 kernels are not compiled for SM 12.0.

```bash
COMFY_EXTRA_ARGS=--use-pytorch-cross-attention
# or
COMFY_ATTENTION=pytorch
```

## Troubleshooting

### Blackwell (RTX 5090) OOM with --highvram

**Problem:** Using `--highvram` flag causes immediate OOM errors on RTX 5090/Blackwell GPUs.

**Cause:** Pinned memory incompatibility with Blackwell architecture.

**Solution:**
```bash
# Use --normalvram instead of --highvram
# Add --disable-pinned-memory flag
COMFY_EXTRA_ARGS=--normalvram --reserve-vram 2 --cuda-malloc --disable-pinned-memory --use-sage-attention
```

This is a known issue tracked at: https://github.com/Comfy-Org/ComfyUI-Manager/issues/2290

---

### CUDA Out of Memory (General)

1. Reduce `max_split_size_mb` in `PYTORCH_CUDA_ALLOC_CONF`
2. Use `--normalvram` or `--lowvram` flags
3. Increase `--reserve-vram` value
4. Reduce frame count or resolution
5. On Blackwell GPUs, ensure `--disable-pinned-memory` is set

### Slow First Run

This is expected - PyTorch compiles CUDA kernels on first run. Subsequent runs will be faster.

### SageAttention Build Failed

If building from source on a non-matching GPU:
- SageAttention3 requires Blackwell GPU to compile
- Use pre-built wheels or build on matching hardware

### Container Exits Immediately

Check logs:
```bash
docker logs <container_id>
```

Common issues:
- GPU not accessible (check `--gpus all`)
- Missing NVIDIA Container Toolkit
- Incompatible CUDA driver version

## CUDA Version Requirements

| GPU Architecture | Minimum CUDA | Recommended CUDA |
|-----------------|--------------|------------------|
| Ada (SM89) | 12.4 | 12.8 |
| Hopper (SM90) | 12.3 | 12.8 |
| Blackwell (SM100) | 12.8 | 12.8+ |

The Docker images use CUDA 12.8 to ensure compatibility with all supported GPUs.

## Building Custom Images

For advanced users who want to customize the build:

```bash
# Build with specific architecture
docker build \
  --build-arg GPU_ARCH=sm100 \
  -f Dockerfile.wan-worker \
  -t my-wan-worker:custom .

# Build with no cache (fresh build)
./scripts/docker-build.sh blackwell --no-cache

# Build and push to registry
DOCKER_REGISTRY=myregistry.io ./scripts/docker-build.sh blackwell --push
```

## Performance Benchmarks

Expected generation times for 720p I2V (61 frames):

| GPU | Time per Pass | Notes |
|-----|---------------|-------|
| RTX 5090 | ~45-55s | No offloading |
| H100 | ~40-50s | No offloading |
| RTX 4090 | ~70-85s | No offloading at 61 frames |

*Times are approximate and depend on specific workflow and settings.*

