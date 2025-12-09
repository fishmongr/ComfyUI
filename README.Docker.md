# ComfyUI Wan Worker - Docker Edition

This Docker image packages **ComfyUI** with the **Sogni Wan 2.2 NodeJS Worker** for video generation. It's optimized for Nvidia GPUs and designed for deployment on platforms like **Salad.com**, **Nosana**, or local bare-metal installations via `docker-compose`.

Latest published images are available on Docker Hub: [Sogni's Docker Hub Repository](https://hub.docker.com/r/sogni/comfy-worker)

- **`sogni/comfy-worker:latest`** - Universal build that auto-detects your GPU at runtime

## Runtime GPU Detection

The worker automatically detects your GPU at startup and configures optimal settings:

| GPU | Auto-configured Settings |
|-----|-------------------------|
| RTX 5090 | `--normalvram --reserve-vram 2 --disable-pinned-memory --use-pytorch-cross-attention` |
| RTX Pro 6000 | `--gpu-only --disable-pinned-memory --use-pytorch-cross-attention` |
| H100/H200 | `--gpu-only --use-flash-attention` |
| RTX 4090 | `--normalvram --reserve-vram 4 --use-sage-attention` |
| RTX 3090 | `--normalvram --reserve-vram 4 --use-sage-attention` |
| A100 | `--gpu-only --use-sage-attention` |

> **Note:** Blackwell GPUs (RTX 5090, RTX Pro 6000, B100, B200) use PyTorch SDPA for attention because SageAttention2 kernels are not currently compiled for SM 12.0 architecture.

All optimization settings are automatic and cannot be overridden by users.

---

## Running (For End Users)

See `installer/README.md` for end-user installation instructions, or download the pre-packaged installer:
- Windows: https://api.sogni.ai/v1/download/worker/comfy/windows
- Linux: https://api.sogni.ai/v1/download/worker/comfy/linux

---

## Development and Testing

### Prerequisites

1. **Docker** with BuildKit support
2. **NVIDIA Container Toolkit** properly configured
3. **Git** configured to avoid line-ending issues:
   ```shell
   git config --global core.autocrlf input
   ```

### Building and Testing Locally

```shell
# Build the universal image (supports all GPUs via runtime detection)
docker build -f Dockerfile.wan-worker -t sogni/comfy-worker:dev .

# Test with docker-compose
docker compose -f docker-compose.wan-worker.yml up
```

The image uses runtime GPU detection, so you don't need separate builds for different GPUs.

### Building with FlashAttention for Hopper (H100/H200)

For optimal performance on Hopper GPUs, build with FlashAttention support:

```shell
# Build with FlashAttention for Hopper (adds ~20-30 min build time)
docker build -f Dockerfile.wan-worker --build-arg BUILD_FLASH_ATTN=1 -t sogni/comfy-worker:hopper .
```

FlashAttention provides ~2x attention speedup over PyTorch SDPA on H100/H200. Without this flag, Hopper GPUs will fall back to PyTorch SDPA at runtime (still functional, just slower).

### Testing with Custom Configuration

Create a `.env` file:
```shell
API_KEY=your_api_key
NFT_TOKEN_ID=your_nft_token
SOGNI_ENV=staging  # or production
```

Run:
```shell
docker compose -f docker-compose.wan-worker.yml up
```

### Debugging with Interactive Shell

```shell
# Start container with bash instead of boot script
docker run -it --gpus all --entrypoint /bin/bash sogni/comfy-worker:dev

# Inside container, run boot script manually
./scripts/wan_worker_boot.sh
```

---

## Publishing Docker Images

**⚠️ Only publish after explicit approval from project owner.**

### Prerequisites

```shell
docker login
```

### Build and Push (Standard Flow)

```shell
VERSION=1.0.0

# Build universal image (works on all supported GPUs)
docker build -f Dockerfile.wan-worker -t sogni/comfy-worker:${VERSION} -t sogni/comfy-worker:latest .

# Push both tags
docker push sogni/comfy-worker:${VERSION}
docker push sogni/comfy-worker:latest
```

### Quick Latest Push

```shell
# Build and push latest
docker build -f Dockerfile.wan-worker -t sogni/comfy-worker:latest .
docker push sogni/comfy-worker:latest
```

**Note**: GPU-specific images (`:blackwell`, `:hopper`, etc.) are not needed. The universal image uses runtime detection to configure optimal settings for any supported GPU.

---

## Creating Installer Distribution

The installer is a zip file containing everything end-users need:

```shell
# Generate the installer zip
cd worker
npm run pack-installer

# Output: ../dist/sogni-comfy-worker-{platform}-{version}.zip
```

The zip includes:
- `docker-compose.yaml` - Pre-configured compose file
- `README.md` - User documentation
- `worker-*.sh` / `worker-*.bat` - All control scripts
- `comfy-data/` - Placeholder for config/cache
- `comfy-data-models/` - Placeholder for models

---

## Deployment to Cloud Platforms

The universal image (`sogni/comfy-worker:latest`) works on all platforms. No docker-compose needed - just the image URL and environment variables.

### Salad.com

Configure your Salad container:

1. **Image**: `sogni/comfy-worker:latest`
2. **Environment Variables** (required):
   - `API_KEY` - Your Sogni API key
   - `NFT_TOKEN_ID` - Your Fast Worker NFT token
3. **Environment Variables** (optional):
   - `SOGNI_ENV` - `production` (default), `staging`, or `local`
   - `WAN_WORKFLOW_GROUP` - `all` (default), `t2v`, `i2v`, `s2v`, or `animate`
4. **GPU**: Any NVIDIA GPU with CUDA support (auto-configured at runtime)
5. **Storage**: Mount persistent volume to `/data-models` for model caching (~50GB)

The worker automatically detects the GPU type and configures optimal settings.

### Nosana

Same configuration as Salad:

```
Image: sogni/comfy-worker:latest
Environment:
  - API_KEY=your_key
  - NFT_TOKEN_ID=your_token
```

Models download automatically on first run and persist in the volume.

---

## Volume Strategy

The worker uses two persistent volumes:

| Volume | Mount Point | Contents | Size |
|--------|-------------|----------|------|
| `/data` | Config + Cache | HuggingFace, Torch, pip caches | ~5GB |
| `/data-models` | Models | VAE, text encoders, diffusion models, custom node ckpts | 50GB+ |

The boot script (`scripts/wan_worker_boot.sh`) creates symlinks:
- `${COMFY_ROOT}/models` → `/data-models`
- `/root/.cache` → `/data/.cache`
- Custom node checkpoint dirs → `/data-models/custom_nodes/*/ckpts`

---

## Architecture

```
┌─────────────────────────────────────────────────────────────────┐
│                    Docker Container                              │
│                                                                  │
│  ┌─────────────────────┐     ┌─────────────────────────────┐   │
│  │   ComfyUI Server    │◄────│   wan_worker_boot.sh        │   │
│  │   (Python)          │     │   - Volume init             │   │
│  │   :8188             │     │   - GPU detection           │   │
│  └─────────┬───────────┘     │   - Process management      │   │
│            │                  └─────────────────────────────┘   │
│            │ WebSocket                                          │
│            ▼                                                    │
│  ┌─────────────────────┐     ┌─────────────────────────────┐   │
│  │   Node.js Worker    │◄────│   Health Server             │   │
│  │   (TypeScript)      │     │   :8000                     │   │
│  │   - Job queue       │     └─────────────────────────────┘   │
│  │   - Sogni API       │                                        │
│  │   - Model download  │                                        │
│  └─────────────────────┘                                        │
│                                                                  │
└─────────────────────────────────────────────────────────────────┘
         │                              │
         ▼                              ▼
    /data-models                   Sogni API
    (Persistent)                   (wss://socket.sogni.ai)
```

---

## Troubleshooting

### RTX 5090 OOM Errors

The RTX 5090 has known issues with `--highvram` due to pinned memory incompatibility with Blackwell architecture. The boot script automatically uses:
```
--normalvram --reserve-vram 2 --cuda-malloc --disable-pinned-memory --use-pytorch-cross-attention
```

### SageAttention CUDA Kernel Errors on Blackwell

If you see errors like "no kernel image is available for execution on the device" when using SageAttention on RTX 5090/Blackwell GPUs, this is because the SageAttention2 kernels are not compiled for SM 12.0 (Blackwell) architecture. The boot script now uses PyTorch SDPA for Blackwell GPUs to avoid these errors.

### H100/H200 Using PyTorch SDPA Instead of FlashAttention

If you see "FlashAttention not available, using PyTorch SDPA" on Hopper GPUs, the image was built without FlashAttention. For optimal H100/H200 performance, rebuild with:

```shell
docker build -f Dockerfile.wan-worker --build-arg BUILD_FLASH_ATTN=1 -t sogni/comfy-worker:hopper .
```

FlashAttention provides ~2x attention speedup on Hopper. The default build omits FlashAttention because:
- Compilation adds 20-30+ minutes to build time
- Only benefits Hopper GPUs (H100/H200)
- Ada/Ampere GPUs use SageAttention (already included)

### Docker GPU Not Detected

```shell
# Verify NVIDIA Container Toolkit
docker run --rm --gpus all nvidia/cuda:12.8.0-base-ubuntu22.04 nvidia-smi

# If this fails, reinstall the toolkit
# https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/install-guide.html
```

### Build Cache Issues

```shell
# Clear Docker build cache
docker builder prune -af

# Rebuild without cache
docker build --no-cache -f Dockerfile.wan-worker -t sogni/comfy-worker:dev .
```

### Slow Model Downloads

First run downloads ~50GB of models. To speed up subsequent deployments:
1. Pre-populate the `/data-models` volume
2. Use a local registry mirror
3. Build a custom image with models baked in (larger image, faster startup)

---

## Notes

- **tcmalloc**: The container uses tcmalloc (`LD_PRELOAD=libtcmalloc.so`) to prevent memory leaks during long-running video generation.
- **SageAttention**: Built from source for GPU-specific optimizations (SM 8.0, 8.6, 8.9). Provides significant speedup for attention operations on Ada and Ampere GPUs. Blackwell GPUs use PyTorch SDPA instead.
- **FlashAttention**: Optional build for Hopper GPUs (H100/H200). Build with `--build-arg BUILD_FLASH_ATTN=1` for ~2x attention speedup over PyTorch SDPA.
- **Health Checks**: The health endpoint at `:8000/health` returns worker status including model availability and job queue state.

---

## Support

- **Discord**: https://discord.com/invite/2JjzA2zrrc
- **Email**: app@sogni.ai
- **Documentation**: https://docs.sogni.ai

*Last updated: December 2025*

