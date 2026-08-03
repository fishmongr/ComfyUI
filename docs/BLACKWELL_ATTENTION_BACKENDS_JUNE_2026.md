# NVIDIA Attention Backend Research - June 2026

This note captures the production decision for the Sogni Comfy worker attention
backends as of June 2026. The worker is a single Docker image that must support
the GPU fleet from RTX 3090 through RTX 4090, RTX PRO 6000 Blackwell, H100/H200,
and B200-class Blackwell systems.

## Current Worker Baseline

The current production worker image is based on:

- PyTorch `2.7.0+cu128`
- CUDA `12.8`
- Python `3.11`
- ComfyUI attention dispatch through `--use-sage-attention`,
  `--use-flash-attention`, or `--use-pytorch-cross-attention`

Current runtime policy:

> **Historical baseline:** This table records the June policy. The July SM120
> experiment below and the current boot script supersede its consumer/workstation
> Blackwell row: RTX 5090 and RTX PRO 6000 now request SageAttention2++ SM120,
> run a real startup kernel/cosine check, and fall back to SDPA on failure.

| GPU class | Examples | Attention backend |
| --- | --- | --- |
| Ampere | RTX 3090, A100/A800 | SageAttention2 |
| Ada | RTX 4090, RTX 6000 Ada | SageAttention2 |
| Hopper | H100, H200 | FlashAttention through ComfyUI `--use-flash-attention` |
| Blackwell workstation/consumer | RTX 5090, RTX PRO 6000 Blackwell | PyTorch SDPA |
| Blackwell datacenter | B200, GB200 | PyTorch SDPA |
| Unknown/future | Any unclassified GPU | PyTorch SDPA |

## FlashAttention Build Scope

FlashAttention's upstream `setup.py` currently defaults to a broad architecture
matrix:

```text
80;90;100;110;120
```

That default is appropriate for a generic upstream source build, but it is not
appropriate for the Sogni worker. The worker only routes Hopper GPUs to
FlashAttention. Ampere and Ada route to SageAttention2, and Blackwell routes to
PyTorch SDPA while Blackwell-specific backends are evaluated separately.

Therefore the worker release build should include FlashAttention only for:

```text
FLASH_ATTN_CUDA_ARCHS=90
```

This preserves H100/H200 support without spending hours compiling unused SM80,
SM100, SM101/SM110, and SM120 FlashAttention kernels.

The release Dockerfile should prefer the official FlashAttention release wheel
for the pinned base stack instead of building FlashAttention from source:

```text
flash_attn-2.8.3+cu12torch2.7cxx11abiTRUE-cp311-cp311-linux_x86_64.whl
```

That wheel matches the worker base image's Python 3.11, PyTorch 2.7, CUDA 12.x,
and CXX11 ABI true stack. The Dockerfile verifies those properties inside the
build image before downloading the wheel. If the base image changes, the build
must fail loudly or be updated to a matching upstream wheel; it must not silently
fall back to source compilation because the final SM90 `ptxas` units can take
multiple hours.

The FlashAttention builder defaults to:

```text
FLASH_ATTN_MAX_JOBS=8
```

This concurrency is intentionally scoped to the SM90-only FlashAttention build.
Do not raise the SageAttention builder to match it: SageAttention's int8/fp8
kernel compilation has OOM-killed 128 GB hosts at 8 jobs, so that stage remains
at `MAX_JOBS=4`.

## Blackwell Backend Research

### FlashAttention-2

FlashAttention-2 is not the Blackwell production backend for this worker.
FlashAttention's README describes FlashAttention-2 CUDA support for Ampere, Ada,
and Hopper GPUs, with examples such as A100, RTX 3090, RTX 4090, and H100. Our
ComfyUI `--use-flash-attention` path imports the `flash_attn` package API:

```python
from flash_attn import flash_attn_func
```

Compiling that package for SM100 or SM120 does not make it the right Blackwell
runtime path. It also expands build time substantially and does not match the
worker's current Blackwell routing.

### FlashAttention-4

FlashAttention-4 is the correct performance direction for B200/GB200-class
datacenter Blackwell, but it is not a drop-in replacement for the worker's
current FlashAttention path.

Upstream FlashAttention-4 is a separate CuTeDSL package/API:

```bash
pip install flash-attn-4
```

```python
from flash_attn.cute import flash_attn_func
```

PyTorch's March 2026 FlashAttention-4 integration is exposed through
FlexAttention. The current ComfyUI attention path in this worker primarily calls
`torch.nn.functional.scaled_dot_product_attention` through `comfy.ops`, and the
existing `--use-flash-attention` flag does not select FlashAttention-4.

FlashAttention-4 should be evaluated as a separate B200/GB200 performance branch
after the worker moves to a CUDA 13.x/PyTorch 2.11+ or newer base and after
ComfyUI has an explicit integration path we can test.

### SageAttention3

SageAttention3 is the serious candidate for SM120 Blackwell GPUs such as RTX
5090, RTX 5080, and RTX PRO 6000 Blackwell, but it is not suitable as a universal
default in the current worker image.

The upstream SageAttention3 instructions require:

```text
python>=3.13
torch>=2.8.0
CUDA>=12.8
```

That is the upstream-supported environment, but it is no longer the only
practical installation path. Comfy-Org publishes patched SageAttention3 wheels
for CUDA 12.8, PyTorch 2.7, and Python 3.10 through 3.13 on Linux and Windows.
The exact current worker tuple therefore has an available
`cu128torch2.7-cp311` wheel and does **not** require CUDA 13, PyTorch 2.8, or
Python 3.13 merely to run a Blackwell canary. This compatibility path is outside
upstream's documented base environment and must be treated as a separately
qualified artifact.

SageAttention3 also warns that it does not guarantee lossless acceleration for
all video models, and it recommends selective/hybrid use for some video
workloads.

The official build script chooses a target based on the visible build GPU:

- SM100: `compute_100a,code=sm_100a`
- SM120: `compute_120a,code=sm_120a`
- SM121: `compute_121a,code=sm_121a`

Comfy-Org's wheel build patches this GPU-local detection to consume
`TORCH_CUDA_ARCH_LIST` and currently builds SM100 and SM120 together. That makes
cross-compilation on the preferred RTX 4090 build hosts feasible. It does not
make SageAttention3 portable to Ampere, Ada, or Hopper at runtime; the universal
image must dispatch it only on a validated Blackwell architecture.

ComfyUI has a registered `"sage3"` attention function if `sageattn3` imports.
Its adapter falls back to PyTorch for masks, unsupported dtypes, head dimensions
of 256 or greater, sequences of 1024 tokens or fewer, and runtime exceptions.
The existing `--use-sage-attention` flag still selects SageAttention2, not
SageAttention3. Using SageAttention3 requires an explicit Blackwell-only backend
selection or workflow/model override policy plus quality gates.

## Production Recommendation

For the current worker line:

| GPU category | Recommended backend | Notes |
| --- | --- | --- |
| RTX 3090 / A100 / A800 | SageAttention2 | Existing stable path |
| RTX 4090 / RTX 6000 Ada | SageAttention2 | Existing stable path |
| H100 / H200 | FlashAttention-2, SM90 only | Keep `FLASH_ATTN_CUDA_ARCHS=90` |
| RTX 5090 / RTX PRO 6000 Blackwell | SageAttention2++ SM120 | Validated on RTX 5090; retain automatic SDPA fallback |
| B200 / GB200 | PyTorch SDPA | Evaluate FlashAttention-4 separately |

For Blackwell attention experiments and the eventual CUDA 13 performance
branch:

1. Evaluate SageAttention3 independently in the current CUDA 12.8/PyTorch 2.7
   image using the exact Comfy-Org compatibility wheel; CUDA 13 is not a
   prerequisite.
2. Validate it against both SageAttention2++ and PyTorch SDPA on SM120 with
   quality gates for Qwen, Krea, Wan, LTX, and other video/image workloads.
3. Move the separate platform image to stable CUDA 13.0 and a matching supported
   PyTorch release. A PyTorch 2.11/cu128 bridge remains a separate platform
   canary, not the CUDA 13 end state.
4. Re-establish PyTorch SDPA/cuDNN attention results on SM120 and SM100 after
   any platform change.
5. Evaluate FlashAttention-4 on SM100/SM103 through a real ComfyUI integration
   path, not through the existing FlashAttention-2 flag.
6. Do not ship a new Blackwell attention backend in the universal worker until it
   passes startup, import, synthetic attention, and representative workflow
   generation tests on both Linux and WSL2.

## July 2026 SM120 Experiment

The pinned SageAttention commit (`d1a57a5`) now contains an explicit SM120 path
in SageAttention 2.2/2++. Its `sageattn()` dispatcher selects
`sageattn_qk_int8_pv_fp8_cuda` with per-warp quantization on RTX 5090 and RTX PRO
6000 Blackwell GPUs. This path was already built and exercised on the worker's
Python 3.11, PyTorch 2.7, and CUDA 12.8 base; the separate Comfy-Org Sage3
compatibility artifact had not yet been qualified there.

The `codex/blackwell-attention` experiment therefore evaluates SageAttention2++
before adding SageAttention3 and its more aggressive FP4 attention policy:

1. Compile the existing SageAttention wheel for SM80, SM86, SM89, and SM120.
2. Route only SM120 consumer/workstation GPUs to `--use-sage-attention`.
3. Keep SM100 datacenter Blackwell on PyTorch SDPA.
4. Run a real CUDA kernel and compare its output with SDPA at worker startup.
5. Fall back to SDPA when the kernel is unavailable, non-finite, or diverges.
6. Benchmark identical tensor shapes and identical-seed workflows before
   considering production use.

### RTX 5090 Results

The exact pinned wheel was compiled for SM120 with CUDA 12.8 and loaded beside
ComfyUI 0.16.3, Python 3.12, and PyTorch 2.11.0+cu128 on a 32 GB RTX 5090.
Synthetic BF16 HND attention produced finite output with approximately 0.9992
cosine similarity to PyTorch SDPA:

| Shape (B,H,N,D) | SDPA | SageAttention2++ | Speedup |
| --- | ---: | ---: | ---: |
| 1,8,1024,128 | 0.0750 ms | 0.1349 ms | 0.56x |
| 1,8,2048,128 | 0.2498 ms | 0.1501 ms | 1.66x |
| 1,16,4096,128 | 1.6505 ms | 0.4794 ms | 3.44x |
| 1,16,8192,128 | 6.1996 ms | 1.1389 ms | 5.44x |

Krea 2 Turbo was then tested end to end at 896x1152, eight Euler/simple steps,
CFG 1, and no LoRA. Three matched-seed warm SDPA jobs completed in 4.60-4.74
seconds. SageAttention completed the corresponding warm jobs in 4.55-4.56
seconds. Ten additional SageAttention seeds completed in 4.08-4.59 seconds;
all thirteen Sage outputs were visually clean, with none of the repeated,
posterized, or tiled corruption under investigation.

This validates SageAttention2++ as the immediate SM120 candidate without adding
SageAttention3's more aggressive FP4 attention path or new routing policy. A
Comfy-Org SageAttention3 compatibility wheel can now be evaluated on this same
Python 3.11/PyTorch 2.7/CUDA 12.8 base, but that does not remove the numerical
quality requirement. Qwen, Krea, Wan, and LTX workflow coverage remains required
before a production image is published. RTX PRO 6000 uses the same SM120 kernel
path but still needs a direct hardware smoke test.

The measurements above establish extension feasibility and useful performance
context. They are not release qualification: the record does not establish an
exact candidate image version/digest started through the normal installer and
production entrypoint with its complete environment, allocator policy, runtime
arguments, dependency set, and model mounts. Treat them as diagnostic,
non-parity evidence until reproduced through that path.

## August 2026 PyTorch 2.11/cu128 Bridge Assessment

PyTorch `2.11.0+cu128` is a practical tactical bridge if CUDA 13 deployment is
not imminent. Keeping CUDA 12.8 avoids a new fleet driver floor and preserves
the ONNX Runtime GPU 1.26 CUDA line, while moving the official image to Python
3.12, Ubuntu 24.04, cuDNN 9.17.1, and Triton 3.6. It does not enable the
CUDA-13-only `comfy-kitchen` backend or support DGX Spark/GB10.

The RTX 5090 result above reduces the risk of rebuilding pinned SageAttention
for SM120, but a universal image must still rebuild and run real kernels on
SM86, SM89, and SM120. Hopper is the critical artifact gap: the checked
official FlashAttention 2.8.3.post1 CUDA-12 wheels stop at Torch 2.8, so there
is no official Torch 2.11 wheel to substitute for the current exact
Torch-2.7/Python-3.11 wheel. A release image needs a reviewed, immutable,
SM90-only source-built wheel or another explicitly validated artifact, plus a
real H100/H200 kernel test.

Estimated effort is 1–2 engineering days for a bootable single-GPU canary,
4–6 focused engineering days plus a 48–72 hour soak for a release-quality x86
image, and 7–10 engineering days (about two calendar weeks) for native Linux,
WSL2, Salad, and the full GPU matrix. DGX Spark is a separate 5–10 day
ARM64/SM121/cu130 project. See
[`CUDA13_WORKER_QUANTIZATION_AND_ATTENTION_AUGUST_2026.md`](CUDA13_WORKER_QUANTIZATION_AND_ATTENTION_AUGUST_2026.md)
for the exact tuple, dependency gotchas, validation gates, Salad guidance, and
the decision boundary between this bridge and the eventual CUDA 13 migration.

## Sources

- FlashAttention README:
  https://github.com/Dao-AILab/flash-attention
- FlashAttention `setup.py` architecture defaults:
  https://github.com/Dao-AILab/flash-attention/blob/main/setup.py
- FlashAttention-4 PyPI package:
  https://pypi.org/project/flash-attn-4/
- PyTorch FlexAttention + FlashAttention-4 announcement:
  https://pytorch.org/blog/flexattention-flashattention-4-fast-and-flexible/
- SageAttention3 README:
  https://github.com/thu-ml/SageAttention/tree/main/sageattention3_blackwell
- Comfy-Org SageAttention3 wheel build matrix and cross-compilation patch:
  https://github.com/Comfy-Org/wheels/blob/main/packages/sageattn3.yml
  https://github.com/Comfy-Org/wheels/blob/main/patches/sageattn3.py
- Comfy-Org SageAttention3 wheel index:
  https://comfy-org.github.io/wheels/sageattn3/
- SageAttention3 Hugging Face model card:
  https://huggingface.co/jt-zhang/SageAttention3
- ComfyUI Blackwell support thread:
  https://github.com/Comfy-Org/ComfyUI/discussions/6643
- ComfyUI Blackwell startup note:
  https://blog.comfy.org/p/how-to-get-comfyui-running-on-your
- ComfyUI NVIDIA optimization note:
  https://blog.comfy.org/p/new-comfyui-optimizations-for-nvidia
- NVIDIA CUDA GPU compute capability table:
  https://developer.nvidia.com/cuda/gpus
- NVIDIA NVCC architecture compatibility documentation:
  https://docs.nvidia.com/cuda/cuda-compiler-driver-nvcc/index.html
