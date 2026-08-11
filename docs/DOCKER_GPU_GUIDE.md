# Sogni Comfy Worker Docker GPU Reference

This is the operator/developer reference for the runtime policy implemented by
[`scripts/wan_worker_boot.sh`](../scripts/wan_worker_boot.sh). End users should
start the worker through the installer; GPU detection and backend selection are
automatic.

For image build, release, and PyTorch 2.11/cu128 upgrade requirements, use
[`DOCKER_BUILD.md`](DOCKER_BUILD.md).

## Supported Runtime Routes

| GPU | Architecture | Attention route | Memory/allocator highlights | `torch.compile` |
| --- | --- | --- | --- | --- |
| RTX 3090 | Ampere SM86 | SageAttention 2/2++ | normal VRAM, 4 GB reserve, CUDA async allocator | off |
| A100/A800 | Ampere SM80 | SageAttention 2/2++ | GPU-only, CUDA async allocator | off |
| RTX 4090 | Ada SM89 | SageAttention 2/2++ | normal VRAM, 4 GB reserve, CUDA async allocator | off |
| RTX 4080 | Ada SM89 | SageAttention 2/2++ | normal VRAM, 2 GB reserve, CUDA async allocator | off |
| RTX 6000 Ada | Ada SM89 | SageAttention 2/2++ | normal VRAM, 4 GB reserve | off |
| RTX 5090 | Blackwell SM120 | SageAttention 2++ | normal VRAM, 2 GB reserve, native allocator, pinned memory off | off |
| RTX PRO 6000 Blackwell | Blackwell SM120 | SageAttention 2++ | normal VRAM, 4 GB reserve, CUDA async allocator, pinned memory off | on |
| H100/H200 | Hopper SM90 | FlashAttention 2 | normal VRAM, 4 GB reserve, CUDA async allocator | on |
| B100/B200 | Blackwell SM100 | PyTorch SDPA | GPU-only, 1 GB reserve, CUDA async allocator, pinned memory off | on |
| DGX Spark (GB10) | Blackwell SM121, ARM64 | SageAttention 2++ (SM121 build) | normal VRAM, 16 GB reserve, CUDA async allocator, pinned memory off, unified memory | off |
| Unknown/future GPU | unknown | PyTorch SDPA | conservative generic policy | off |

RTX 5090 and RTX PRO 6000 are SM120, not SM100. B100/B200 are the distinct
SM100 datacenter route. DGX Spark/GB10 is SM121 Linux ARM64: it is not
supported by the universal x86-64 CUDA 12.8 image and instead uses the
dedicated `Dockerfile.wan-worker.spark` image (CUDA 13.0, PyTorch 2.11 cu130
aarch64). See [DGX Spark (GB10)](#dgx-spark-gb10) below.

## Backend Safety Checks

The image contains a pinned SageAttention CUDA wheel compiled for SM80, SM86,
SM89, and SM120. Each Sage route runs a representative BF16 CUDA kernel at
startup, requires finite output, and checks cosine similarity of at least
`0.98` against PyTorch SDPA. Failure automatically replaces the Sage flag with
`--use-pytorch-cross-attention`.

H100/H200 request FlashAttention. If the package import fails, startup falls
back to SDPA. Release images must contain FlashAttention; a build made with
`BUILD_FLASH_ATTN=0` is diagnostic-only and cannot be released. When changing
the Flash artifact, qualification must include a real SM90 kernel test rather
than relying only on the runtime import check.

The image intentionally does not install xFormers.

## Exact Notable Launch Policies

RTX 5090:

```text
--normalvram --reserve-vram 2 --disable-cuda-malloc --disable-pinned-memory --use-sage-attention --preview-method none
```

RTX PRO 6000 Blackwell:

```text
--normalvram --reserve-vram 4 --cuda-malloc --disable-pinned-memory --use-sage-attention
```

H100/H200 with FlashAttention available:

```text
--normalvram --reserve-vram 4 --cuda-malloc --use-flash-attention
```

B100/B200:

```text
--gpu-only --reserve-vram 1 --cuda-malloc --disable-pinned-memory --use-pytorch-cross-attention
```

DGX Spark (GB10):

```text
--normalvram --reserve-vram 16 --cuda-malloc --disable-pinned-memory --use-sage-attention --preview-method none
```

Do not infer a GPU's behavior from VRAM size alone. The boot script uses model
and architecture classification because RTX PRO 6000, H100/H200, and B100/B200
need different policies despite all having large memory.

## DGX Spark (GB10)

DGX Spark cannot run the universal image: it is Linux ARM64 (aarch64) with a
Blackwell SM121 GPU behind a CUDA 13/R580 driver, and it exposes one 128 GB
LPDDR5x unified pool instead of dedicated VRAM. It has its own deploy image:

```bash
# Build natively on the Spark (never cross-build from macOS or x86):
docker build -f Dockerfile.wan-worker.spark -t sogni/comfy-worker:spark-dev .
docker compose -f docker-compose.spark-worker.yml up -d
```

Spark-specific behavior:

- **Runtime stack**: CUDA 13.0 base, Python 3.12, `torch 2.11.0+cu130`
  aarch64 with matching torchvision/torchaudio, `comfy-kitchen 0.2.28`
  (aarch64 wheels; the CUDA-13 optimized quantization backend is eligible on
  this image, unlike the cu128 fleet image).
- **Attention**: SageAttention 2++ built for SM121 in the image (SM120 SASS
  does not load on SM121 — verified `cudaErrorNoKernelImageForDevice` on
  GB10). Measured per-op vs the SDPA flash kernel at MiniMax H3 sequence
  lengths: 1.46x (8k) to 1.89x (64k) at cosine 0.99923. The standard startup
  kernel + cosine check applies, with automatic SDPA fallback. cuDNN SDPA is
  available behind `COMFY_PREFER_CUDNN_SDPA=1` but measured ~45% slower
  end-to-end on H3 despite winning synthetic microbenchmarks — do not enable
  it without an end-to-end measurement.
- **Unified memory**: `nvidia-smi` reports `memory.total` as `[N/A]`; PyTorch
  sees the full ~120 GB pool as device memory. The worker reports total system
  RAM as effective VRAM (see `worker/src/hardware.ts`), which satisfies the
  32 GB MiniMax H3 gate. The boot script reserves 16 GB for the OS, Node
  worker, and encodes sharing the pool.
- **Workflow scope**: `comfyui_controlnet_aux` is not installed because
  `onnxruntime-gpu` publishes no Linux aarch64 wheels, so Wan Animate
  (move/replace) is unsupported. `docker-compose.spark-worker.yml` pins
  `PREFERRED_WORKFLOW_IDS` to the MiniMax H3 family (t2v/i2v/flf2v/r2v plus
  Turbo variants); widen it only with workflows validated on GB10.

## Running

Use the normal installer lifecycle for production and production-parity tests:

```bash
# Windows
worker-install.bat
worker-start.bat

# Linux
./worker-install.sh
./worker-start.sh
```

Or use the repository Compose configuration for a deliberately local run:

```bash
docker compose -f docker-compose.wan-worker.yml up -d
```

Before a compatibility, memory, or performance conclusion, capture the exact
image version/digest, normal entrypoint, environment, launch arguments,
selected backend, allocator/VRAM policy, dependencies, and model mounts. An ad
hoc `python main.py`, dependency overlay, manually selected backend, or alternate
memory flag is diagnostic and must not be represented as release-parity data.

## Diagnostic Builds

Build only on a designated Linux NVIDIA host, never on macOS. Inspect current
build/compiler processes first and run only one native Docker build per host.

```bash
docker build -f Dockerfile.wan-worker -t sogni/comfy-worker:dev .
```

The following is permitted only to isolate a local build problem; it removes
the required Hopper artifact and cannot become a release image:

```bash
docker build -f Dockerfile.wan-worker --build-arg BUILD_FLASH_ATTN=0 -t sogni/comfy-worker:no-flash-diagnostic .
```

Do not build, qualify, or push directly to `latest`. Release candidates use a
unique versioned tag, the matching worker version, and an externally registered
fingerprint. Publishing or moving an alias requires separate explicit approval.

## Troubleshooting

### SageAttention kernel failure on RTX 5090 or RTX PRO 6000

The current wheel has an SM120 path. A missing-kernel error indicates a stale
or incorrectly built artifact, not an expected Blackwell limitation. Confirm
that startup logged the SDPA fallback, capture the image digest and logs, and
qualify a new versioned image. Do not patch a running worker with a different
wheel.

### H100/H200 uses SDPA

An import failure causes the safe SDPA fallback. Check whether the image was a
diagnostic no-Flash build or contains an ABI-incompatible Flash artifact. A
release candidate must be rebuilt with the reviewed artifact and tested with a
real SM90 kernel.

### RTX 5090 OOM or allocator instability

Confirm that the effective arguments exactly match the RTX 5090 policy above.
`--highvram`, pinned memory, or the CUDA async allocator are not the current
production route. Do not draw conclusions from a launch with different flags.

### H100/H200 OOM despite large VRAM

The current route deliberately uses `--normalvram --reserve-vram 4`, not
`--gpu-only`, so LTX audio/video workflows retain CPU-offload headroom.

### GPU is not detected in Docker

On the target host, verify that an NVIDIA CUDA 12.8 container can run
`nvidia-smi` and then inspect NVIDIA Container Toolkit and host-driver setup.
Do not run this validation on macOS.

## Planned Runtime Upgrade

The source image remains PyTorch 2.7.0/CUDA 12.8. PyTorch 2.11.0/CUDA 12.8 is a
planned tactical canary with an estimated 4–6 focused engineering days plus a
48–72 hour soak for a release-quality x86 image, or 7–10 days for the complete
Linux/WSL2/Salad/GPU qualification. The base-tag edit is not the hard part: the
Sage and Hopper Flash native artifacts and Python 3.12/custom-node stack must be
rebuilt and verified. See
[`DOCKER_BUILD.md#pytorch-211cu128-tactical-bridge`](DOCKER_BUILD.md#pytorch-211cu128-tactical-bridge).
