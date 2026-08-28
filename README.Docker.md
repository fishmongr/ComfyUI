# ComfyUI Sogni Worker - Docker Edition

This Docker image packages **ComfyUI** with the **Sogni Worker** for video and image generation. It's optimized for Nvidia GPUs and designed for deployment on platforms like **Salad.com**, **Nosana**, or local bare-metal installations via `docker-compose`.

Latest published images are available on Docker Hub:
- **`sogni/comfy-worker:latest`** - Wan 2.2 video + Newer Image Models like Flux.1 (18.93GB, 100-200GB models)
- **`sogni/sogni-flux-worker:latest`** - Select Flux and Chroma image generation only (17.29GB, ~20GB models)
- **`sogni/sogni-stable-diffusion-worker:latest`** - 95+ SD models + Controlnets (16.45GB, 300GB+ models)

## Worker Comparison

| Feature | Comfy Worker | Flux Worker | SD Worker |
|---------|-------------|-------------|-----------|
| **Image Size** | 18.93GB | 17.29GB | 16.45GB |
| **Model Size** | 100-200GB | ~20GB | 50GB+ |
| **Video (Wan 2.2)** | ✅ T2V, I2V, S2V, Animate | ❌ | ❌ |
| **Flux Images** | ✅ | ✅ | ❌ |
| **SD 1.5/SDXL** | ❌ | ❌ | ✅ 95+ models |
| **Controlnets** | ❌ | ❌ | ✅ Advanced |
| **Min VRAM** | 24GB (video), 16GB (image) | 16GB | 16GB |
| **Best For** | Latest AI tech, video gen | Fast setup, single models | Large collection of popular communtiy Stable Diffusion models |

## Runtime GPU Detection

All Sogni workers automatically detect your GPU at startup and configure optimal settings.

> **Note:** RTX 5090 and RTX PRO 6000 Blackwell (SM120) request the compiled
> SageAttention2++ SM120 path, verify it with a real CUDA kernel and SDPA cosine
> check at startup, and fall back to SDPA on failure. B100/B200 datacenter
> Blackwell (SM100) remain on PyTorch SDPA.

> **NVIDIA DGX Spark (GB10, 128GB unified memory):** supported via the
> dedicated Linux ARM64 image `Dockerfile.wan-worker.spark` (CUDA 13.0,
> PyTorch 2.11 cu130, SageAttention 2++ built for SM121 with the standard
> startup kernel/cosine check and SDPA fallback). The universal x86-64 image
> does not run on Spark. Build natively on the Spark and start it with
> `docker-compose.spark-worker.yml`; the compose file advertises the
> MiniMax H3 video workflows by default. See
> [docs/DOCKER_GPU_GUIDE.md](docs/DOCKER_GPU_GUIDE.md#dgx-spark-gb10).

All optimization settings are automatic and cannot be overridden by users.

---

## Running (For End Users)

See `installer/README.md` for end-user installation instructions, or download the pre-packaged installer:
- Windows: https://api.sogni.ai/v1/download/worker/windows
- Linux: https://api.sogni.ai/v1/download/worker/linux

The installer allows you to choose between Comfy Worker, Flux Worker, or Stable Diffusion Worker during installation.

---

## Development and Testing

### Prerequisites

1. **Docker** with BuildKit support
2. **NVIDIA Container Toolkit** properly configured
3. **Git** configured to avoid line-ending issues:
   ```shell
   git config --global core.autocrlf input
   ```

Worker images must be built and validated on a designated Linux NVIDIA host,
not on macOS. See [the build specification](docs/DOCKER_BUILD.md) for build-host,
production-parity, release fingerprint, and GPU-matrix requirements.

### Runtime Stack Upgrade Planning

The current source image remains pinned to PyTorch 2.7.0/CUDA 12.8. A proposed
PyTorch 2.11.0/CUDA 12.8 image is a tactical canary, not a shipped fact. Changing
the three base tags is easy; rebuilding the pinned SageAttention and Hopper
FlashAttention artifacts, qualifying Python 3.12/Ubuntu 24.04 dependencies, and
testing Linux, WSL2, Salad, and the GPU matrix make it a medium-effort change.
See [PyTorch 2.11/cu128 Tactical Bridge](docs/DOCKER_BUILD.md#pytorch-211cu128-tactical-bridge)
for the estimate and exact gates.

### Building and Testing Locally

```shell
# Build the Comfy worker image
docker build -f Dockerfile.wan-worker -t sogni/comfy-worker:dev .

# Test with docker-compose
docker compose -f docker-compose.wan-worker.yml up
```

For Flux or Stable Diffusion workers, use the images from Docker Hub or build from the respective repositories.

### FlashAttention for Hopper (H100/H200)

FlashAttention is built by default to ensure H100/H200 GPUs work optimally out of the box. This adds ~20-30 minutes to the build time but is required since SageAttention doesn't support SM90 (Hopper architecture).

```shell
# Standard build (includes FlashAttention for Hopper support)
docker build -f Dockerfile.wan-worker -t sogni/comfy-worker:local .

# Local diagnostics only; this output is not release-eligible
docker build -f Dockerfile.wan-worker --build-arg BUILD_FLASH_ATTN=0 -t sogni/comfy-worker:local .
```

FlashAttention is the selected Hopper performance backend; measure its actual
gain with the release candidate and representative workflows.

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

# Build a uniquely versioned universal candidate (works on supported x86-64 GPUs)
docker build -f Dockerfile.wan-worker -t sogni/comfy-worker:${VERSION} .

# Inspect the atomic, version-specific integrity registration command. It
# contains both the critical-code and custom-node fingerprints generated from
# the final image. Register it externally before any worker rollout.
docker run --rm --entrypoint cat sogni/comfy-worker:${VERSION} /etc/comfy-redis-cmd

# After candidate qualification, both fingerprint fields are registered and
# verified, and explicit publication approval has been given
docker push sogni/comfy-worker:${VERSION}
```

The socket verifier deliberately has no handwritten custom-node allowlist. A
release registration is incomplete unless both `comfy-worker-${VERSION}` and
`comfy-worker-${VERSION}:custom-nodes` match the values in the candidate image.
Apply the emitted `HSET` as one operation, verify both fields, and only then
start workers on that version. Missing registration is a server configuration
failure; a custom-node fingerprint mismatch is a worker integrity failure.

Do not build, qualify, or publish directly to the floating `latest` tag. Moving
that alias is a separate approved release operation after the versioned image
and external fingerprint have been verified.

**Note**: GPU-specific x86-64 images (`:blackwell`, `:hopper`, etc.) are not
needed for production. The universal x86-64 image uses runtime detection for
supported GPUs. DGX Spark is the architecture exception: its ARM64/SM121 stack
requires the dedicated Spark image documented above.

---

## Creating Installer Distribution

The installer is a zip file containing everything end-users need:

```shell
# Generate the installer zip
cd worker
npm run pack-installer

# Output: ../dist/sogni-fast-worker-{platform}-{version}.zip
```

The zip includes:
- `docker-compose.yaml` - Pre-configured compose file
- `README.md` - User documentation
- `worker-*.sh` / `worker-*.bat` - All control scripts
- `data/` - Placeholder for config/cache
- `data-models/` - Placeholder for models

---

## Deployment to Cloud Platforms

All Sogni workers work on cloud platforms. No docker-compose needed - just the image URL and environment variables.

### Salad.com

Configure your Salad container with ONE of these worker images:

**Option 1: Comfy Worker (Video + Image)**
1. **Image**: `sogni/comfy-worker:latest`
2. **Environment Variables** (required):
   - `API_KEY` - Your Sogni API key
   - `NFT_TOKEN_ID` - Your Fast Worker NFT token
3. **Environment Variables** (optional):
   - `SOGNI_ENV` - `production` (default), `staging`, or `local`
   - `MAX_MODEL_FOLDER_SIZE_GB` - **Set this on Salad.** See below.
   - `DISABLE_AUTOMATIC_DOWNLOADS=1` - Serve only preinstalled workflows and cached user LoRAs unless `DISABLE_LORA_DOWNLOADS=0` is explicit.
   - `DISABLE_LORA_DOWNLOADS=1` - Serve only cached user LoRAs; workflow-model downloads retain their own policy.
4. **GPU**: RTX 4090/5090, H100, or A100 recommended (24GB+ VRAM for video)
5. **Storage**: Request 100-200GB via the Disk Space option in the Portal, or
   `"storage_amount"` (in MB) on the `resources` object via the API.

> **Salad has no persistent volumes.** Everything written to the container
> filesystem is ephemeral and is lost when the instance is terminated, so
> models re-download on every placement. `storage_amount` is a *node selection
> filter*, not a reservation: it picks nodes that currently have at least that
> much free, and nothing stops the node's owner from consuming it afterwards.
>
> Salad also runs Linux containers on Windows nodes through WSL2, so with no
> bind mount the model directory lands inside a virtual disk. `df`/`statfs`
> then report that virtual disk's headroom rather than the node's real free
> space — measured at 870GiB reported against 129GiB actually free. The
> worker's free-space gate cannot see through that, so **set
> `MAX_MODEL_FOLDER_SIZE_GB` to match the `storage_amount` you requested**;
> it is the only ceiling that holds in this deployment shape.

**Option 2: Flux Worker (Image Only)**
1. **Image**: `sogni/sogni-flux-worker:latest`
2. **GPU**: 16GB+ VRAM
3. **Storage**: ~20GB

**Option 3: Stable Diffusion Worker (Image Only)**
1. **Image**: `sogni/sogni-stable-diffusion-worker:latest`
2. **Environment Variables** (optional for SD):
   - `MAX_MODEL_FOLDER_SIZE_GB` - Maximum disk space for models (default: 999)
   - `AUTO_DOWNLOAD_TO_MIN_MODEL_COUNT` - Number of models to auto-download (default: 9999)
3. **GPU**: 16GB+ VRAM
4. **Storage**: 50GB+

The worker automatically detects the GPU type and configures optimal settings.

### Nosana

Same configuration as Salad. Example for Comfy Worker:

```
Image: sogni/comfy-worker:latest
Environment:
  - API_KEY=your_key
  - NFT_TOKEN_ID=your_token
```

The presence of Nosana's `NOSANA_GROUP_ID` environment variable automatically
defaults `DISABLE_AUTOMATIC_DOWNLOADS=1` and `DISABLE_LORA_DOWNLOADS=0`. That
keeps the deployment's pre-staged workflow catalog cached-only while allowing
user-requested LoRAs to download at runtime. An explicitly supplied value for
either variable takes precedence. Downloads only persist where a real volume is
mounted, so enabling them with ephemeral container storage causes assets to be
re-fetched on each placement.

`DISABLE_AUTOMATIC_DOWNLOADS=1` keeps its backward-compatible cached-only
meaning when no LoRA policy is supplied: the worker serves only complete local
workflows and cached user LoRAs. Explicit `DISABLE_LORA_DOWNLOADS=0` separates
the policies, allowing user-requested LoRAs while workflow-model downloads stay
off; `DISABLE_LORA_DOWNLOADS=1` keeps LoRAs cached-only. The worker reports both
policies and its local inventory to the Supernet so missing assets are routed
only to workers allowed to fetch them. LoRAs that are fixed dependencies of a
workflow remain workflow model files and are governed by
`DISABLE_AUTOMATIC_DOWNLOADS`.

On a multi-GPU host, set the chosen opt-out in every generated `.envN` file.
All instances share the model volume, so leaving runtime LoRA downloads enabled
on any one instance still allows that instance to add LoRAs to the shared disk.
When manually seeding a LoRA while workers are running, copy it with a temporary
extension such as `.part` and rename it to `.safetensors` only after the copy is
complete. The final rename prevents inventory scans from advertising a partial
file.

If a persistent `/data-models` volume was previously used by the retired
Automatic1111 or Stable Forge workers, the primary local Comfy worker removes
their old `Stable-diffusion`, `ControlNet`, `VAE`, `VAE-approx`, and `karlo`
directories automatically the first time a model download is refused for lack
of disk space. `Stable-diffusion` is removed in its entirety; it is not a
ComfyUI model path and also contains the sunset Forge Flux checkpoint. On
case-insensitive volumes, `ControlNet` and `VAE` are preserved when they alias
ComfyUI's active lowercase directories. Set `PURGE_LEGACY_A1111_MODELS=0` only
when the volume is intentionally shared with a still-running legacy worker.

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

### Rootless Docker UID/GID Mapping Errors

If you encounter errors like:
```
failed to register layer: failed to Lchown ... invalid argument
```

This occurs when using rootless Docker with subordinate UID/GID ranges that are too small. Solutions:

**Option 1: Use the Installer (Automatic)**
The `worker-install.sh` script now automatically detects rootless Docker and offers to expand your subordinate ID ranges. Simply run:
```bash
./worker-install.sh
```

**Option 2: Manual Range Expansion**
1. Stop Docker: `systemctl --user stop docker`
2. Edit `/etc/subuid` and `/etc/subgid` (requires sudo)
3. Increase the range to at least 1300000 (e.g., `username:100000:1200000`)
4. Restart Docker: `systemctl --user start docker`

**Option 3: Switch to Rootful Docker**
Rootful Docker doesn't have these limitations. See installation instructions below.

The latest Docker images (built after Dec 2024) have normalized file ownership to minimize these issues, but older cached layers may still trigger the error.

### RTX 5090 OOM Errors

The RTX 5090 has known issues with `--highvram` due to pinned memory incompatibility with Blackwell architecture. The boot script automatically uses:
```
--normalvram --reserve-vram 2 --disable-cuda-malloc --disable-pinned-memory --use-sage-attention --preview-method none
```

### SageAttention CUDA Kernel Errors on Blackwell

The current image compiles pinned SageAttention2/2++ for SM120. If an RTX 5090
or RTX PRO 6000 reports "no kernel image is available," treat the image or wheel
as stale or incorrectly built. The startup real-kernel check should fall back
to PyTorch SDPA; capture the image digest and logs, then rebuild and qualify a
new versioned image rather than replacing the package inside a running worker.

### H100/H200 Using PyTorch SDPA Instead of FlashAttention

If you see "FlashAttention not available" warnings on Hopper GPUs, the image may
have been built with `BUILD_FLASH_ATTN=0` or may contain an incompatible
artifact. FlashAttention is required in release images because SageAttention
doesn't support SM90 (Hopper).

To fix, rebuild with the default settings (FlashAttention enabled):

```shell
docker build -f Dockerfile.wan-worker -t sogni/comfy-worker:local .
```

Confirm the performance delta against SDPA with the exact release candidate.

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
- **SageAttention**: The pinned CUDA wheel is built for SM80, SM86, SM89, and SM120. Ampere, Ada, RTX 5090, and RTX PRO 6000 routes run a startup kernel/cosine check and fall back to SDPA if it fails.
- **FlashAttention**: Required in release images for Hopper GPUs (H100/H200), because SageAttention doesn't support SM90. Keep SDPA as the failure fallback and benchmark the exact candidate.
- **Health Checks**: The health endpoint at `:8000/health` returns worker status including model availability and job queue state.

---

## Support

- **Discord**: https://discord.com/invite/2JjzA2zrrc
- **Email**: app@sogni.ai
- **Documentation**: https://docs.sogni.ai

*Last updated: August 3, 2026*
