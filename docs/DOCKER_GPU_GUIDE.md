# Sogni Comfy Worker - Docker GPU Reference

Internal reference for GPU-specific optimizations. **End users do not need this guide** - the Docker image auto-detects GPU and configures everything automatically.

---

## For End Users

Just run the installer:

```bash
# Windows
worker-install.bat
worker-start.bat

# Linux
./worker-install.sh
./worker-start.sh
```

Or with Docker Compose:

```bash
docker compose -f docker-compose.wan-worker.yml up -d
```

**That's it.** GPU detection and optimization happens automatically at runtime.

---

## Supported GPUs (Auto-Detected)

| GPU | Architecture | VRAM | Status |
|-----|--------------|------|--------|
| RTX 5090 | Blackwell | 32GB | ✅ Supported |
| RTX Pro 6000 | Blackwell | 96GB | ✅ Supported |
| B100 / B200 | Blackwell | 180-192GB | ✅ Supported |
| H100 / H200 | Hopper | 80-141GB | ✅ Supported |
| RTX 4090 | Ada | 24GB | ✅ Supported |
| RTX 4080 | Ada | 16GB | ✅ Supported |
| RTX 3090 | Ampere | 24GB | ✅ Supported |
| A100 | Ampere | 40/80GB | ✅ Supported |

---

## Developer Reference

### How GPU Detection Works

The boot script (`scripts/wan_worker_boot.sh`) auto-detects GPU at container startup and configures:
- Memory management flags (`--normalvram`, `--gpu-only`, etc.)
- Attention backend (SageAttention, FlashAttention, or PyTorch SDPA)
- CUDA allocator settings
- Thread counts

### Attention Backend Selection (Automatic)

| GPU Architecture | Backend | Reason |
|-----------------|---------|--------|
| Blackwell (SM 12.0) | PyTorch SDPA | SageAttention kernels not compiled for SM 12.0 |
| Ada (SM 8.9) | SageAttention | Optimal performance |
| Ampere (SM 8.0/8.6) | SageAttention | Optimal performance |
| Hopper (SM 9.0) | FlashAttention | Built by default (~2x speedup) |

FlashAttention is now built by default since SageAttention doesn't support SM90 (Hopper). To skip FlashAttention for faster builds (if you don't have H100/H200), use `--build-arg BUILD_FLASH_ATTN=0`.

### Key Implementation Details

**Blackwell GPUs require:**
- `--disable-pinned-memory` (pinned memory causes OOM)
- `--normalvram` (not `--highvram`)
- PyTorch SDPA for attention

**Memory Settings by GPU:**
- 24GB GPUs: `--normalvram --reserve-vram 4`
- 32GB GPUs: `--normalvram --reserve-vram 2`
- 80GB+ GPUs: `--gpu-only`

### Troubleshooting

**Blackwell OOM with --highvram:**
This is a known Blackwell architecture issue. The boot script uses `--normalvram` automatically.

**SageAttention CUDA errors on Blackwell:**
Expected - kernels not compiled for SM 12.0. Boot script uses PyTorch SDPA instead.

**H100/H200 "FlashAttention not available":**
FlashAttention is built by default, so this shouldn't happen with a fresh build. If you see this warning, rebuild the image without `BUILD_FLASH_ATTN=0`. Without FlashAttention, Hopper falls back to PyTorch SDPA (functional but slower).

**Container exits immediately:**
```bash
docker logs <container_id>
```
Usually: missing NVIDIA Container Toolkit or driver mismatch.

---

## Building (Developers Only)

```bash
# Build universal image (includes FlashAttention for Hopper, ~25 min build)
# Ada/Ampere use SageAttention, Hopper uses FlashAttention, Blackwell uses PyTorch SDPA
docker build -f Dockerfile.wan-worker -t sogni/comfy-worker:latest .

# Build without FlashAttention (faster, no Hopper support)
docker build -f Dockerfile.wan-worker --build-arg BUILD_FLASH_ATTN=0 -t sogni/comfy-worker:latest .

# Push to registry
docker push sogni/comfy-worker:latest
```

The single image works on all supported GPUs via runtime detection.

### Why FlashAttention is Built by Default

- **Required for Hopper**: SageAttention doesn't support SM90 (Hopper architecture)
- **Significant speedup**: FlashAttention provides ~2x attention speedup over PyTorch SDPA on H100/H200
- **Universal image**: One image works optimally on all GPU architectures
- **Opt-out available**: Use `BUILD_FLASH_ATTN=0` for faster builds if you don't have Hopper GPUs
