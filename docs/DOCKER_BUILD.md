# ComfyUI Worker Docker Build Specification

## Overview

Single Docker image for ComfyUI + Node.js Supervisor that:
- Runs on any supported GPU (auto-detects and optimizes at runtime)
- Deploys to dePIN platforms (Salad.com, Nosana) with zero configuration
- Prevents user manipulation of quality-affecting settings

## Supported GPUs

| GPU | Architecture | Compute Capability |
|-----|--------------|-------------------|
| RTX 4090 | Ada Lovelace | SM89 (8.9) |
| RTX 4080, 4070 | Ada Lovelace | SM89 (8.9) |
| H100 | Hopper | SM90 (9.0) |
| RTX 5090 | Blackwell | SM100 (10.0) |
| RTX Pro 6000 | Blackwell | SM100 (10.0) |

## Architecture

```
┌─────────────────────────────────────────────────────────┐
│                    Docker Container                      │
├─────────────────────────────────────────────────────────┤
│  wan_worker_boot.sh (Entrypoint)                        │
│    ├── Detects GPU model                                │
│    ├── Sets optimal PYTORCH_CUDA_ALLOC_CONF            │
│    ├── Sets COMFY_EXTRA_ARGS (--use-sage-attention)    │
│    ├── Sets OMP_NUM_THREADS, TORCH_COMPILE             │
│    ├── Syncs baked data to volumes                     │
│    └── Starts Node.js Supervisor                       │
├─────────────────────────────────────────────────────────┤
│  Node.js Supervisor (worker/)                           │
│    ├── Health server on port 8000                      │
│    ├── Job queue management                            │
│    ├── Model downloads via Sogni API                   │
│    └── Starts/manages ComfyUI process                  │
├─────────────────────────────────────────────────────────┤
│  ComfyUI (Python) on port 8188                         │
│    ├── SageAttention (Triton fallback, no CUDA build)  │
│    ├── xformers                                        │
│    └── tcmalloc for memory leak prevention             │
└─────────────────────────────────────────────────────────┘
```

## Critical Requirements

### 1. Runtime GPU Auto-Detection
The boot script MUST detect the GPU and configure optimal settings automatically.
Users CANNOT override performance settings (prevents gaming the dePIN system).

Settings configured by boot script (`scripts/wan_worker_boot.sh`):
- `PYTORCH_CUDA_ALLOC_CONF` - Memory allocation strategy
- `TORCH_COMPILE` - Whether to use torch.compile
- `OMP_NUM_THREADS` - CPU thread count
- `COMFY_EXTRA_ARGS` - ComfyUI launch args including `--use-sage-attention`

### 2. SageAttention (Triton Fallback)
- CUDA compilation had conflicts on Windows with nightly builds
- Solution: Install with `SAGEATTN_SKIP_CUDA_BUILD=1`
- Uses Triton kernels instead of compiled CUDA kernels
- ~5-10% slower but works reliably on all GPUs

### 3. FlashAttention for Hopper (H100)
- Optional optimization for H100 GPUs
- Install at build time, enabled at runtime if H100 detected
- Falls back gracefully if not available

### 4. Health Checks
- Port 8000: Node.js health server
  - `/startup` - Returns 200 when ready to accept jobs
  - `/liveness` - Returns 200 if process is alive
  - `/health` - General health status
- Used by docker-compose and dePIN platforms

### 5. Volume Strategy
- `/data` - Cache directory (HF_HOME, TORCH_HOME, XDG_CACHE_HOME)
- `/data-models` - Models downloaded by Sogni API
- Boot script symlinks: `${COMFY_ROOT}/models -> /data-models`

### 6. Environment Variables (User-Configurable)
These are the ONLY settings users can configure:
- `API_KEY` - Sogni API key
- `NFT_TOKEN_ID` - Fast Worker NFT token
- `WAN_WORKFLOW_GROUP` - Which workflows to support (default: all)
- `COMFY_PORT` - Internal port (default: 8188)
- `GPU_INDEX` - Which GPU to use in multi-GPU setups

### 7. dePIN Platform Compatibility
Must work when deployed directly to:
- Salad.com
- Nosana
- Other dePIN providers

These platforms:
- Only allow Docker Hub image URL
- Do NOT support docker-compose files
- Require all config via environment variables
- Use their own health check configuration

## Build Process

### Local Build
```bash
docker build -f Dockerfile.wan-worker -t sogni/comfy-worker:local .
```

### Production Build & Push
```bash
docker build -f Dockerfile.wan-worker -t sogni/comfy-worker:latest .
docker push sogni/comfy-worker:latest
```

## Installer Distribution

The `installer/` directory contains:
- `install.sh` / `install.bat` - Setup scripts for end users
- `worker-generator.sh` / `worker-generator.bat` - Multi-GPU setup
- `.env.example` - Template environment file
- `docker-compose.wan-worker.yml` - For local/self-hosted deployments

Pack for distribution:
```bash
cd worker && npm run pack-installer
```

## Checklist Before Build

- [ ] Boot script has GPU detection for all supported GPUs
- [ ] SageAttention installed with SAGEATTN_SKIP_CUDA_BUILD=1
- [ ] FlashAttention available for H100
- [ ] Health check endpoints working
- [ ] Volume mounts configured
- [ ] tcmalloc enabled (LD_PRELOAD)
- [ ] No user-overridable performance settings exposed

