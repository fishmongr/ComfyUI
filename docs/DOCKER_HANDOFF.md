# Handoff: ComfyUI Docker Worker Build

> **Historical snapshot — do not use as the current build runbook.** This file
> preserves an earlier handoff state. The current image compiles pinned
> SageAttention CUDA kernels for SM80/86/89/120, does not require a populated
> `pip-packages/` cache, excludes xFormers, and requires FlashAttention in
> release builds. Use [`DOCKER_BUILD.md`](DOCKER_BUILD.md),
> [`DOCKER_GPU_GUIDE.md`](DOCKER_GPU_GUIDE.md), the current Dockerfile, and the
> boot script for operational decisions.

## Project Goal
Build a Docker image for ComfyUI + Node.js Supervisor worker that:
- Automatically optimizes for any supported NVIDIA GPU (RTX 4090, 5090, H100, etc.)
- Uses SageAttention with Triton-only kernels (avoids CUDA compilation conflicts)
- Never re-downloads large dependencies (~2GB PyTorch, etc.)
- Works with existing installer scripts in `/installer` folder

## Current State
- **Commit pushed**: All Dockerfile, boot scripts, installer scripts, and docs are committed
- **NOT done**: `pip-packages/` cache is empty - needs to be populated before Docker build will work offline

## Key Files

| File | Purpose |
|------|---------|
| `Dockerfile.wan-worker` | Main Dockerfile with download-first caching strategy |
| `scripts/wan_worker_boot.sh` | Container entrypoint - GPU auto-detection, ComfyUI + Node supervisor launch |
| `docker-compose.wan-worker.yml` | Local deployment compose file |
| `docs/DOCKER_BUILD.md` | Build specification and instructions |
| `.env` | Contains `API_KEY` and `NFT_TOKEN_ID` for authentication (not committed) |

## Remaining Tasks

### 1. Populate pip-packages cache (one-time, ~30 min on slow internet)

```bash
cd /path/to/ComfyUI
docker run --rm -v "$PWD":/src -v "$PWD/pip-packages":/pip-packages \
  pytorch/pytorch:2.7.0-cuda12.8-cudnn9-runtime \
  /bin/bash -c "cd /src && pip install --upgrade pip==24.0 && \
    pip download -r requirements.txt -r requirements_interpolation.txt \
    torch torchvision torchaudio xformers accelerate \
    huggingface_hub==0.23.5 diffusers==0.25.0 hydra-core==1.3.2 \
    omegaconf==2.3.0 PyYAML==6.0.1 matplotlib antlr4-python3-runtime==4.9.3 \
    -d /pip-packages --only-binary=:all:"
```

### 2. Build Docker image

```bash
docker build -f Dockerfile.wan-worker -t sogni/comfy-worker:local .
```

### 3. Create .env file (if not present)

```
API_KEY=your_api_key_here
NFT_TOKEN_ID=your_nft_token_id_here
```

### 4. Run container

```bash
docker run -d --gpus all --name comfy-worker \
  -v ./models:/data-models \
  -v ./comfy-data:/data \
  -v ./input:/opt/comfy/input \
  -v ./output:/opt/comfy/output \
  --env-file .env \
  -p 8188:8188 \
  sogni/comfy-worker:local
```

## Critical Technical Details

### SageAttention
Built with `SAGEATTN_SKIP_CUDA_BUILD=1` to use Triton kernels only - avoids CUDA nightly conflicts on Windows.

### pip version pinned to 24.0
Newer versions have a bug causing `TypeError: string indices must be integers, not 'tuple'`.

### Custom nodes
`.dockerignore` excludes `ComfyUI-Manager/` but includes other custom nodes. They require these dependencies:
- `matplotlib`
- `hydra-core==1.3.2`
- `diffusers==0.25.0`
- `huggingface_hub==0.23.5`
- `antlr4-python3-runtime==4.9.3`

### GPU auto-detection
Boot script (`scripts/wan_worker_boot.sh`) detects GPU and sets:
- VRAM-based memory config (`PYTORCH_CUDA_ALLOC_CONF`)
- Attention backend (SageAttention with PyTorch SDPA fallback)
- `torch.compile` for Ampere+ GPUs
- `OMP_NUM_THREADS` based on CPU cores

### Volume mounts
| Container Path | Purpose |
|----------------|---------|
| `/data-models` | Models (102GB+ already downloaded locally) |
| `/data` | Config/cache |
| `/opt/comfy/input` | Input files |
| `/opt/comfy/output` | Output files |

### Authentication
Uses `API_KEY` and `NFT_TOKEN_ID` environment variables (NOT username/password).

## Known Issues Fixed

| Issue | Fix |
|-------|-----|
| Segfaults during pip install | Split into separate Docker layers |
| `tsc: not found` | Install all npm deps, build, then prune dev deps |
| Custom node import failures | Removed `custom_nodes/` from .dockerignore |
| Test media not found | Added `COPY worker/test/fixtures` to Dockerfile |
| Double torch requirement error | Download requirements separately with `--no-deps` |

## Supported GPUs

| GPU | VRAM | Attention | torch.compile |
|-----|------|-----------|---------------|
| RTX 5090 | 32GB | PyTorch SDPA | No |
| RTX 4090 | 24GB | SageAttention | Yes |
| RTX 3090 | 24GB | SageAttention | No |
| H100 | 80GB | FlashAttention | Yes |
| A100 | 40/80GB | SageAttention | Yes |
