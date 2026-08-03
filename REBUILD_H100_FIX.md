# H100 FlashAttention ABI Fix - Rebuild Instructions

> **Historical incident procedure — do not execute as the current runbook.**
> The current Dockerfile obtains an exact upstream FlashAttention
> Torch-2.7/Python-3.11/CUDA-12/CXX11 wheel and fails its ABI guard when the base
> tuple changes; it does not use the source-build flow described below. Release
> images must retain FlashAttention, use unique versioned tags and the matching
> external fingerprint, and require explicit approval before publication or
> deployment. See [`docs/DOCKER_BUILD.md`](docs/DOCKER_BUILD.md).

## Issue
H100 workers are showing:
```
WARNING: FlashAttention not available! H100 will use PyTorch SDPA (slower)
ImportError: undefined symbol: _ZNK3c106SymInt6sym_neERKS0_
```

This is caused by using an **old Docker image** that has the PyPI pre-built FlashAttention wheel (wrong ABI).

## Solution
You MUST rebuild the Docker image with the latest code that builds FlashAttention from source.

### Step 1: Verify you have the latest code
```bash
cd /path/to/ComfyUI
git pull origin master
git log --oneline -1 Dockerfile.wan-worker
# Should show: 9754a02a fix: Build FlashAttention from source to fix H100 ABI mismatch
```

### Step 2: Force clean rebuild (CRITICAL)
Docker layer caching can cause the old FlashAttention to persist. Use `--no-cache` for the flash-build stage:

```bash
# Option A: Complete clean rebuild (safest, takes longest)
docker build --no-cache -f Dockerfile.wan-worker -t sogni/comfy-worker:latest .

# Option B: Selective rebuild (faster, still forces FlashAttention rebuild)
docker build --no-cache-filter flash-build -f Dockerfile.wan-worker -t sogni/comfy-worker:latest .
```

**Build time**: ~30-40 minutes (FlashAttention compilation from source takes 20-30 min)

### Step 3: Verify the build
During build, you should see:
```
Building FlashAttention from source for PyTorch 2.7.0 ABI compatibility...
Cloning into '/opt/flash-attention'...
[compilation messages]
FlashAttention build successful
```

### Step 4: Push to registry
```bash
docker push sogni/comfy-worker:latest
```

### Step 5: Deploy and verify
After workers pull the new image, you should see:
```
FlashAttention available
GPU-optimized COMFY_EXTRA_ARGS: --gpu-only --cuda-malloc --use-flash-attention
```

**NO MORE:** "WARNING: FlashAttention not available!"

## Troubleshooting

### Still getting the error?
1. **Check image age**: `docker inspect sogni/comfy-worker:latest | grep Created`
2. **Verify FlashAttention in container**:
   ```bash
   docker run --rm sogni/comfy-worker:latest python -c "import flash_attn; print(flash_attn.__version__, flash_attn.__file__)"
   ```
3. **Check build logs**: Look for "Building FlashAttention from source"

### Build fails?
If FlashAttention build fails:
- Check you have enough disk space (~15GB needed for build)
- Check you have enough RAM (~16GB+ recommended)
- Build will gracefully fall back to PyTorch SDPA if it fails

## Why this happened

**Old approach** (broken):
```dockerfile
pip wheel flash-attn --no-build-isolation -w /tmp/wheels
```
- Downloaded pre-built wheel from PyPI
- Compiled against PyTorch 2.8+ or newer
- Wrong ABI for our PyTorch 2.7.0 base image

**New approach** (fixed):
```dockerfile
git clone https://github.com/Dao-AILab/flash-attention.git
python setup.py bdist_wheel
```
- Builds from source against exact PyTorch 2.7.0 in container
- Perfect ABI match
- No symbol mismatch errors
