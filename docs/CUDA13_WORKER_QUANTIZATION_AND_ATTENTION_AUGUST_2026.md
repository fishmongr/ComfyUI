# CUDA 13 Worker, Quantization, and Attention Investigation — 2026-08-03

This note records the Sogni Comfy worker runtime investigation as of
**August 3, 2026**. It is deliberately dated because CUDA, PyTorch, cuDNN,
ComfyUI quantization, SageAttention, and FlashAttention are changing quickly.

This is an engineering investigation and rollout recommendation, not approval
to publish or deploy an image.

## Accuracy Snapshot

- Sogni ComfyUI checkout: commit `ca7e6fe8`
- Branch: `master`
- `origin/master`: matched the checkout when this note was written
- Code graph: generated from `ca7e6fe8` on 2026-08-03 and reported non-stale
- External sources: checked on 2026-08-03
- Existing measured results: retained from
  [`BLACKWELL_ATTENTION_BACKENDS_JUNE_2026.md`](BLACKWELL_ATTENTION_BACKENDS_JUNE_2026.md)

Before acting on this note, repeat the checks in
[Future Revalidation Checklist](#future-revalidation-checklist).

## Scope and Fleet Constraint

Sogni publishes one production Comfy worker image for native Linux and Docker
under WSL2. The primary fleet is 16 GB VRAM and larger, with emphasis on:

- RTX 3090, Ampere, SM86
- RTX 4090, Ada, SM89
- RTX 5090, Blackwell consumer, SM120
- RTX PRO 6000 Blackwell, SM120

The universal image also has explicit runtime handling for A100/A800,
RTX 6000 Ada, H100/H200, and B100/B200. A CUDA or attention upgrade must not
silently remove those paths. Release builds must retain FlashAttention support
for Hopper; `BUILD_FLASH_ATTN=0` remains a local-debug-only option.

## Current Production Baseline

### Runtime and ABI

At the snapshot commit, [`Dockerfile.wan-worker`](../Dockerfile.wan-worker)
uses the following exact stack:

- `pytorch/pytorch:2.7.0-cuda12.8-cudnn9-devel` for native builds
- `pytorch/pytorch:2.7.0-cuda12.8-cudnn9-runtime` for the worker
- Python 3.11 from the PyTorch base image
- Explicit runtime verification of:
  - `torch==2.7.0+cu128`
  - `torchvision==0.22.0+cu128`
  - `torchaudio==2.7.0+cu128`

Two ABI-bound CUDA artifacts are part of the image:

1. SageAttention is built from pinned commit `d1a57a5` with
   `TORCH_CUDA_ARCH_LIST="8.0;8.6;8.9;12.0"` and `MAX_JOBS=4`.
2. FlashAttention `2.8.3` is fetched as an exact upstream wheel for CUDA 12,
   PyTorch 2.7, Python 3.11, and CXX11 ABI true. The builder targets SM90 only.

The FlashAttention wheel-name generator asserts the current Torch and Python
versions. Any base-image change will fail that stage until a new artifact path
is deliberately selected. This is desirable: an unreviewed source build must
not silently replace the production Hopper artifact.

### Current Attention Routing

[`scripts/wan_worker_boot.sh`](../scripts/wan_worker_boot.sh) currently routes:

| GPU class | Examples | Current backend |
| --- | --- | --- |
| Ampere consumer/datacenter | RTX 3090, A100, A800 | SageAttention 2/2++ |
| Ada consumer/workstation | RTX 4090, RTX 6000 Ada | SageAttention 2/2++ |
| Hopper | H100, H200 | FlashAttention 2; SDPA fallback |
| Blackwell consumer | RTX 5090 | SageAttention 2++ SM120; SDPA fallback |
| Blackwell workstation | RTX PRO 6000 | SageAttention 2++ SM120; SDPA fallback |
| Blackwell datacenter | B100, B200 | PyTorch SDPA |
| Unknown/future | Unclassified GPU | PyTorch SDPA |

For SageAttention routes, startup runs an actual BF16 CUDA kernel, checks for
finite output, and requires cosine similarity of at least `0.98` against
PyTorch SDPA. Failure automatically switches to SDPA. Preserve or strengthen
this behavior for every new backend.

### Current Quantization and Auxiliary CUDA Packages

- [`requirements.txt`](../requirements.txt) declares
  `comfy-kitchen>=0.2.7`, so the production dependency is not reproducibly
  pinned.
- [`comfy/quant_ops.py`](../comfy/quant_ops.py) disables the optimized
  `comfy-kitchen` CUDA backend when `torch.version.cuda < 13`.
- The current branch registers FP8 E4M3, FP8 E5M2, and NVFP4 layouts. It does
  not yet contain the complete current-upstream INT8/MXFP8 implementation.
- `comfyui_controlnet_aux` installs `onnxruntime-gpu==1.26.0`, which targets
  CUDA 12.8 rather than CUDA 13.

## PyTorch 2.11 + CUDA 12.8 Tactical Bridge

PyTorch `2.11.0+cu128` is a reasonable tactical bridge if the CUDA 13/R580
fleet rollout will be delayed. It modernizes PyTorch, cuDNN, and Triton while
keeping CUDA 12.8, so it does not add the CUDA 13 host-driver gate and it keeps
the current `onnxruntime-gpu==1.26.0` CUDA line. It should be treated as a
versioned canary, not combined with CUDA 13, SageAttention3, FlashAttention-4,
or new checkpoint formats.

The intended bridge tuple is:

- `pytorch/pytorch:2.11.0-cuda12.8-cudnn9-{devel,runtime}`
- `torch==2.11.0+cu128`
- `torchvision==0.26.0+cu128`
- `torchaudio==2.11.0+cu128`
- Python 3.12, cuDNN 9.17.1, and Triton 3.6 from the official base image

This is not only a Torch wheel change. The official image moves from Ubuntu
22.04 to 24.04, Python 3.11 to 3.12, and the current `/opt/conda` layout to
Python/pip under `/usr/local`. Audit system packages, cleanup paths, custom-node
wheels, and every binary dependency. Ordinary PyPI resolution for PyTorch 2.11
defaults to CUDA 13.0, so a late unconstrained dependency can also move the
image across CUDA lines unless the final invariant check requires
`torch.version.cuda == "12.8"`.

The three base-stage tags and Torch-family assertions are mechanical changes.
The release work is native-extension and dependency qualification:

1. Rebuild the exact pinned SageAttention commit for
   `SM80;SM86;SM89;SM120` against the new Torch/Python/Triton ABI. Run a real
   kernel and SDPA cosine check on each routed architecture; an import is not a
   sufficient test.
2. Replace the current FlashAttention `2.8.3` artifact deliberately. Its wheel
   resolver hard-asserts Torch 2.7/Python 3.11, and upstream does not publish a
   matching official Torch 2.11 wheel. A release candidate therefore needs a
   pinned SM90-only source build or a Sogni-controlled, provenance-recorded
   wheel, followed by a real H100/H200 kernel smoke test. An arbitrary community
   wheel is not a release artifact.
3. Qualify the official image's Ubuntu 24.04/Python 3.12 environment across all
   custom nodes and binary packages. In particular, verify
   `CUDAExecutionProvider` rather than only importing ONNX Runtime.
4. Add a final invariant check *after* custom-node dependency installation for
   Torch, torchvision, torchaudio, CUDA, cuDNN, Triton, SageAttention,
   FlashAttention, and ONNX Runtime. The current Torch assertion occurs too
   early to catch a later dependency replacing the stack.
5. Bump the worker version and register the matching external release
   fingerprint/provenance before any approved publication.

The existing RTX 5090 experiment in
[`BLACKWELL_ATTENTION_BACKENDS_JUNE_2026.md`](BLACKWELL_ATTENTION_BACKENDS_JUNE_2026.md)
already proves that the pinned SageAttention SM120 path can compile and execute
with PyTorch 2.11/cu128. It removes one feasibility unknown; it does not qualify
the universal deploy image, the other GPU architectures, custom nodes, WSL2, or
Salad.

This bridge does **not** enable the `comfy-kitchen` CUDA backend, which the
current ComfyUI code disables below CUDA 13. It also does not solve DGX Spark:
GB10 requires a separate Linux ARM64, SM121, CUDA 13 image and validation path.
Audit for any Volta/V100 workers as well, because official PyTorch 2.11 CUDA
12.8 binaries no longer include Volta support.

Salad does not enforce PyTorch 2.11 as a framework minimum. Its RTX 5090/5080
guide identifies CUDA 12.8 as the container baseline, PyTorch 2.7 as the first
native SM120 release, and recommends the official PyTorch 2.11/cu128 images.
That makes 2.11 a current recommendation, not an admission requirement. Salad's
platform guidance advertises CUDA 12.8-or-later node support but also tells
latest-toolkit workloads to inspect the assigned node and reallocate when its
driver is unsuitable; it does not publish a uniform PyTorch-version check or
R580 floor. Keep runtime driver probing for any later cu130 image.

Expected effort:

| Deliverable | Expected effort |
| --- | --- |
| Bootable single-GPU canary | 1–2 engineering days |
| Release-quality x86 image | 4–6 focused engineering days plus a 48–72 hour soak |
| Full native Linux, WSL2, Salad, and GPU-matrix qualification | 7–10 engineering days; about two calendar weeks |
| DGX Spark support | Separate 5–10 engineering-day ARM64/cu130 project |

If a CUDA 13 migration will start immediately, the bridge may not repay its
cost: SageAttention, FlashAttention, Python packages, and representative
workflows would be qualified twice. If CUDA 13 is weeks or months away, the
bridge is the lower-operational-risk way to obtain the newer PyTorch/cuDNN
runtime without changing the fleet driver floor.

## CUDA 13 Platform State as of 2026-08-03

The newest NVIDIA toolkit documentation on the research date is CUDA 13.3
Update 1. That does **not** make CUDA 13.3 the correct first worker target.

Official PyTorch 2.12 and 2.13 support matrices classify:

- CUDA 13.0 as stable
- CUDA 13.2 as experimental
- CUDA 13.3 as not yet present in the official PyTorch image matrix

Official Docker tags exist for, among others:

- `pytorch/pytorch:2.12.1-cuda13.0-cudnn9-{devel,runtime}`
- `pytorch/pytorch:2.12.1-cuda13.2-cudnn9-{devel,runtime}`
- `pytorch/pytorch:2.13.0-cuda13.0-cudnn9-{devel,runtime}`
- `pytorch/pytorch:2.13.0-cuda13.2-cudnn9-{devel,runtime}`

The first production canary should therefore target **CUDA 13.0**, not merely
the newest available toolkit. Compare PyTorch 2.12.1 and 2.13.0 before choosing
the base:

- PyTorch 2.12.1 is the more conservative patch release.
- PyTorch 2.13.0 is the current stable minor and uses the same stable CUDA 13.0
  and cuDNN 9.20 family, but its C++20 extension toolchain requirement increases
  the need to validate source-built packages.

Do not combine the first CUDA 13 canary with CUDA 13.2, a new attention backend,
and new checkpoint formats. That would make regressions unnecessarily difficult
to attribute.

### Driver Gate

CUDA 13.x minor-version compatibility requires NVIDIA driver branch R580 or
newer. CUDA 13.0 GA corresponds to Linux driver `580.65.06`; newer 13.x toolkit
releases have higher corresponding driver versions.

Installer recommended baselines (raised to the CUDA 13 branch on 2026-08-14;
see the fleet-readiness addendum below):

- Linux: `580.65` recommended, `570.26` still the CUDA 12.8 minimum
- Windows: `580.88` recommended, `570.65` still the CUDA 12.8 minimum

The installers warn-and-prompt only below the CUDA 12.8 minimum. Between the
minimum and the recommended baseline they pass, then print an upgrade note
explaining that the driver cannot run the CUDA 13 images.

The compose files use `pull_policy: always`, so an existing worker can pull a
new `latest` without rerunning the installer checks. Publishing a CUDA 13 image
to `latest` before the fleet is ready could crash-loop R570/R575 workers.

Required rollout controls:

1. Inventory the fleet using the already reported `nvidiaDriverVersion`,
   `nvidiaCudaVersion`, GPU name, and WSL/native platform fields in
   [`worker/src/hardware.ts`](../worker/src/hardware.ts).
2. Upgrade the Windows host NVIDIA driver for WSL2 nodes. Do not install a
   separate Linux display driver inside WSL.
3. Add a hard CUDA-13 image startup gate for drivers below the selected
   baseline.
4. Gate scheduling or image eligibility server-side while old workers remain.
5. Publish a versioned canary tag and retain a CUDA 12.8 tag until ineligible
   nodes have been upgraded or drained.
6. Promote `latest` only after the fleet audit and canary soak.

CUDA 13 and current PyTorch CUDA 13 binaries cover Turing, Ampere, Hopper, and
Blackwell, so the primary fleet is supported. Audit for any Maxwell, Pascal, or
Volta nodes before removing the CUDA 12 image.

## Migration Hurdles

### 1. SageAttention Rebuild

The SageAttention wheel must be rebuilt against the exact new Torch, CUDA,
Python, and CXX11/C++ ABI stack. Preserve the explicit SM80/86/89/120 targets
and the `MAX_JOBS=4` cap; this repository records that eight Sage build jobs
OOM-killed a 128 GB build host.

The pinned commit may require patches for a newer Torch extension API or NVCC.
Success means more than importability: run the existing real-kernel and cosine
startup test on every routed architecture.

### 2. Hopper FlashAttention Artifact

The current exact FlashAttention 2 wheel fetch cannot survive the base-image
change unchanged. A CUDA 13 migration must do one of the following:

- select a matching reviewed upstream wheel for the chosen tuple;
- build and preserve a reviewed SM90-only FlashAttention 2 wheel; or
- move Hopper to a separately validated FlashAttention 3/4 integration.

Do not allow a release build to omit Hopper support or silently spend hours
building a different artifact.

### 3. `comfy-kitchen`

Current upstream ComfyUI pins `comfy-kitchen==0.2.26` at the research date,
while this branch still allows any version `>=0.2.7`. Version 0.2.26 publishes
compiled Linux wheels for Python 3.10, 3.11, and 3.12+, requires CUDA runtime
13 or newer for those wheels, and requires driver R580+.

Pin an exact tested version. Verify at startup that the CUDA backend is present
and selected for the intended operations; package installation alone is not
proof that ComfyUI is using it.

### 4. ONNX Runtime and Custom Nodes

ONNX Runtime GPU 1.27 and newer defaults to CUDA 13; older GPU packages default
to CUDA 12.8. Replace the current `onnxruntime-gpu==1.26.0` with a tested exact
CUDA 13 version and verify that `CUDAExecutionProvider` is active.

Smoke-test DWPose/ControlNet auxiliary preprocessors, frame interpolation,
SAM2, KJNodes, TeaCache, Krea edit nodes, LTX nodes, audio, and every other
package that ships native code or constrains Torch.

### 5. Python Version

CUDA 13 does not itself require a Python change. Keeping Python 3.11 or 3.12
would reduce the first migration's scope if the chosen PyTorch image permits it.
SageAttention3's upstream instructions require Python 3.13 and PyTorch 2.8, but
Comfy-Org now publishes patched CUDA 12.8/PyTorch 2.7 wheels for Python 3.10
through 3.13. A Sage3 canary can therefore remain on the current Python 3.11
worker base, although that artifact is outside upstream's documented base
environment and needs independent qualification.

## Krea 2 Turbo Checkpoint Formats

The Comfy-Org Krea 2 repository contained these Turbo diffusion model files on
2026-08-03:

| Format | Repository-reported size | Hardware/role | Investigation recommendation |
| --- | ---: | --- | --- |
| BF16 | 26.3 GB | Unquantized fidelity reference | Keep for RTX PRO 6000/reference testing; not a practical universal default |
| FP8 scaled | 13.1 GB | Native FP8 is best matched to Ada and newer | Current production format; retain as control |
| INT8 ConvRot | 13.5 GB | Strong INT8 path from Ampere onward | Highest-priority additional format, especially for RTX 3090 |
| MXFP8 | 13.5 GB | Blackwell block-scaled format | Blackwell-only benchmark candidate |
| NVFP4 | 7.67 GB | Blackwell FP4 format | Blackwell-only memory/capacity candidate; quality-gate carefully |

These are checkpoint file sizes, not complete peak-VRAM requirements. Text
encoders, VAE, activations, attention workspaces, LoRAs, and ComfyUI caching add
to runtime memory.

### Expected Fleet Fit

| GPU | Expected value from adding formats after CUDA 13 | Notes |
| --- | --- | --- |
| RTX 3090 | INT8 ConvRot is the leading candidate | Ampere has useful INT8 Tensor Cores but lacks Ada-class native FP8 Tensor Cores; compare against current FP8 fallback/dequant behavior |
| RTX 4090 | Compare INT8 ConvRot with current FP8 scaled | Ada already handles FP8 well, so INT8 is not automatically faster |
| RTX 5090 | Compare INT8, MXFP8, NVFP4, and FP8 | Blackwell receives the broadest kernel enablement; do not assume the smallest format is fastest |
| RTX PRO 6000 Blackwell | Same comparison plus BF16 reference | Large VRAM permits reference-quality and residency tests |
| 16 GB cards | NVFP4 may improve model fit only on Blackwell | Check full workflow peak VRAM rather than checkpoint size alone |

CUDA 13 alone does not make every workflow faster. Its main value here is
enabling current optimized quantization kernels and newer Blackwell library
paths. Ordinary BF16/FP16 workflows on 3090/4090 may be neutral or may regress
slightly with a new Torch allocator or kernel heuristic.

### ComfyUI Integration Gap for INT8

The current branch does not contain the full upstream INT8 implementation.
Do not cherry-pick only the first INT8 commit. The upstream sequence includes:

- `1a510f04` — initial INT8 model support
- `7cb784e0` — faster INT8
- `470ac36a` — LoRA requantization quality fix
- `a95e4619` — Turing support
- `79c555ce` — offloaded LoRA-weight handling
- `78514105` — faster INT8 LoRA application
- `d395813b` — INT8 memory-leak fix
- later Turing, ConvRot embedding, and `comfy-kitchen` optimization commits

Integrate a coherent current upstream quantization series or upgrade the core
base that already contains it. Then test Krea LoRAs, model offloading, repeated
loads, and output fidelity.

## Attention Backend Options Before and After CUDA 13

### PyTorch SDPA and cuDNN — First Blackwell Baseline

Modern PyTorch SDPA/cuDNN should be tested before adding a third-party backend.
Recent cuDNN releases report Blackwell SDPA improvements of 5–10% in several
attention configurations, optimizations inspired by FlashAttention 4, specific
RTX 5090 FP8 improvements, and RTX PRO 6000 attention support.

Advantages:

- no extra compiled extension;
- exact attention;
- automatic PyTorch fallback and shape coverage;
- lower build and ABI risk;
- improving rapidly with current cuDNN releases.

It may beat a third-party kernel end to end even when that kernel wins a
synthetic attention-only benchmark.

### SageAttention 2/2++ — Established Fleet Backend

Retain the existing pinned implementation as the first fallback for Ampere,
Ada, and SM120. The July RTX 5090 experiment found large speedups only at larger
synthetic sequence shapes, while the warm Krea 2 Turbo end-to-end improvement
was small:

- SDPA: approximately 4.60–4.74 seconds
- SageAttention 2++: approximately 4.55–4.56 seconds

This is evidence against assuming attention-only speedups translate across the
whole generation pipeline.

### FlashAttention 3 — Hopper, Not Blackwell

FlashAttention 3 is a beta optimized for Hopper H100/H800-class hardware. It is
not the RTX 5090 or RTX PRO 6000 backend. It can be evaluated against the
current FlashAttention 2 path on H100/H200 after the platform migration.

### FlashAttention 4 — Promising Exact Blackwell/Hopper Experiment

FlashAttention 4 is a separate CuTeDSL package optimized for Hopper and
Blackwell. Under CUDA 13, upstream recommends:

```bash
pip install "flash-attn-4[cu13]"
```

It uses a different API from the current ComfyUI FlashAttention 2 path:

```python
from flash_attn.cute import flash_attn_func
```

Advantages:

- exact rather than quantized attention;
- explicit Hopper and Blackwell direction;
- Python 3.10+ package metadata within its upstream-supported installation path.

Risks and work:

- package maturity was alpha at the research date;
- requires a ComfyUI adapter and separate backend selection;
- CuTeDSL/JIT dependencies and caches must work with the worker's read-only
  root filesystem and persisted writable cache paths;
- installation must not pull or replace the pinned Torch stack;
- real RTX 5090/RTX PRO 6000 diffusion performance remains to be measured.

### SageAttention 3 — Blackwell-Specific but Quality-Sensitive

SageAttention3 is a Blackwell FP4 attention implementation for SM100, SM120,
and SM121. Its upstream instructions currently require:

- Python 3.13 or newer
- PyTorch 2.8 or newer
- CUDA 12.8 or newer
- source compilation

Comfy-Org now supplies a second, practical compatibility path. Its published
wheel matrix includes CUDA 12.8, PyTorch 2.7, and Python 3.11 for Linux and
Windows, including the exact `cu128torch2.7-cp311` tuple used by this worker.
The build patch replaces build-host GPU detection with explicit
`TORCH_CUDA_ARCH_LIST` parsing and builds SM100 and SM120 artifacts. Therefore:

- SageAttention3 can be tested in the current PyTorch 2.7/CUDA 12.8 image;
- CUDA 13, PyTorch 2.8, and Python 3.13 are not prerequisites for that canary;
- the wheel remains a Comfy-Org compatibility artifact outside upstream's
  documented base environment and needs exact-version runtime qualification;
- SageAttention3 is still Blackwell-only and must never be dispatched on the
  image's Ampere, Ada, or Hopper workers.

Upstream explicitly warns that it does not guarantee lossless acceleration for
all models and suggests hybrid SageAttention2++/SageAttention3 use for some
video models. Wan and LTX are not in its stated validated-video list, so global
activation would require strong matched-seed and temporal-quality gates.

Current ComfyUI already imports SageAttention3 when installed and registers a
`"sage3"` attention function. Its adapter falls back to PyTorch for masks,
non-CUDA or unsupported dtypes, head dimensions of 256 or greater, sequences of
1024 tokens or fewer, and runtime exceptions. The existing
`--use-sage-attention` flag and worker boot routing still select SageAttention2,
so production use needs an explicit Blackwell-only selection policy. The old
`feature/sage-attention-3` branch is no longer the integration authority and
must not be merged wholesale.

## Recommended Eventual Backend Matrix

This is a test priority, not a predetermined performance result:

| GPU category | Baseline | Candidate experiment | Required fallback |
| --- | --- | --- | --- |
| RTX 3090 / A100 / A800 | SageAttention 2/2++ | Current PyTorch SDPA comparison | SDPA |
| RTX 4090 / RTX 6000 Ada | SageAttention 2/2++ | Current PyTorch SDPA comparison | SDPA |
| RTX 5090 / RTX PRO 6000 | Current cuDNN SDPA first | FlashAttention 4, Sage2++; Sage3 only per validated workflow | SDPA |
| H100 / H200 | Existing FlashAttention 2 | FlashAttention 3 versus 4 | SDPA |
| B100 / B200 | Current cuDNN SDPA | FlashAttention 4 | SDPA |

Every candidate must run a real startup kernel, finite-output test, numerical
comparison, and automatic SDPA fallback. Import-only smoke tests are
insufficient.

## Recommended Migration Sequence

### Release A — Platform Only

1. Audit and upgrade fleet drivers.
2. Build a versioned CUDA 13.0 canary; do not move `latest`.
3. Compare PyTorch 2.12.1 and 2.13.0 CUDA 13.0 images.
4. Preserve existing checkpoint routing and attention policy.
5. Rebuild SageAttention and preserve Hopper FlashAttention support.
6. Pin `comfy-kitchen` and CUDA-13-compatible ONNX Runtime exactly.
7. Validate the full hardware and workflow matrix.
8. Soak for 48–72 hours before any promotion.

### Release B — Attention Experiments

1. Establish current cuDNN SDPA results on Blackwell.
2. Evaluate SageAttention3 on the existing CUDA 12.8/PyTorch 2.7 image using the
   exact Comfy-Org Python 3.11 wheel; do not couple this canary to CUDA 13.
3. Compare SageAttention3 with SageAttention2++ and SDPA on RTX 5090 and RTX PRO
   6000 using per-workflow quality gates and automatic fallback.
4. Add FlashAttention 4 as an explicit canary backend with fallback.
5. Compare FlashAttention 3/4 on Hopper without affecting Blackwell routes.
6. Change one GPU-class route at a time.

### Release C — Quantized Checkpoint Expansion

1. Integrate the coherent upstream INT8/MXFP8 quantization series.
2. Add Krea 2 Turbo INT8 ConvRot first.
3. Benchmark MXFP8 and NVFP4 only on compatible Blackwell workers.
4. Keep FP8 scaled as the control and BF16 as the quality reference.
5. Route formats by measured GPU-class results, not filename bit width.

Keeping these releases separate makes ABI, numerical, memory, and throughput
regressions attributable.

## Validation Matrix

Only tests from the exact versioned or digest-pinned candidate image, started
through the normal installer and image entrypoint with production environment,
arguments, backend routing, allocator/VRAM policy, dependency versions, and
model mounts captured, support compatibility or performance conclusions.
One-off Python launches, dependency overlays, and alternate entrypoints are
diagnostic and must be labeled non-parity.

### Hardware and Host Coverage

- native Linux RTX 3090
- native Linux RTX 4090
- WSL2 RTX 4090
- WSL2 RTX 5090
- RTX PRO 6000 Blackwell
- H100/H200 when changing the Hopper artifact
- B100/B200 when changing datacenter Blackwell routing
- at least one representative 16 GB worker

Follow the worker-host rule: take the production container offline before local
GPU tests, verify VRAM is free, and restart the production worker afterward.
Use 720p for routine video validation.

### Startup and Dependency Checks

- exact Torch, torchvision, torchaudio, CUDA, cuDNN, Python, and CXX11 ABI
- driver meets image requirement
- no pip dependency replaced the base Torch stack
- for a CUDA 13 candidate, `comfy-kitchen` CUDA backend is listed and used; for
  the PyTorch 2.11/cu128 bridge, verify that it remains deliberately disabled
- SageAttention import, real kernel, finite output, and cosine threshold
- FlashAttention/FA4 import and real routed kernel
- ONNX Runtime reports `CUDAExecutionProvider`
- CuTeDSL and Triton caches use writable/persisted paths
- fallback changes the actual ComfyUI launch arguments

### Representative Workflows

- Krea 2 Turbo FP8 control and each candidate format
- Krea LoRAs, including repeated apply/unapply and offloaded weights
- Flux and Qwen image generation
- Wan video at 720p
- LTX-2/LTX-2.3 video at 720p, including audio paths where applicable
- ControlNet/DWPose preprocessing
- FILM/RIFE interpolation
- repeated mixed-workflow jobs to expose allocator leaks and fragmentation

### Metrics and Quality Gates

- cold and warm latency
- images or video frames per minute
- peak VRAM and host RAM
- model-load/offload time
- startup/JIT time
- output finiteness and seed-matched image metrics
- visual inspection for posterization, tiling, repeated patterns, and detail loss
- temporal stability for video
- LoRA fidelity
- repeated-job memory stability
- crash-free 48–72 hour canary soak

## Effort Estimate Recorded on 2026-08-03

| Scope | Expected effort |
| --- | --- |
| PyTorch 2.11/cu128 bootable canary | 1–2 engineering days |
| PyTorch 2.11/cu128 release-quality x86 image | 4–6 focused engineering days plus 48–72 hour soak |
| PyTorch 2.11/cu128 full Linux/WSL2/Salad/GPU qualification | 7–10 engineering days; about two calendar weeks |
| DGX Spark PyTorch/cu130 image | separate 5–10 engineering-day ARM64/SM121 project |
| CUDA 13 single-GPU proof-of-concept image | 1–3 engineering days |
| CUDA 13 base tuple, dependency pins, and installer/driver gates | 2–3 days |
| CUDA 13 Sage and Hopper attention artifact rebuild | 1–3 days |
| CUDA 13 cross-GPU Linux/WSL workflow validation | 2–4 days |
| Production-safe CUDA 13 migration | 5–8 focused engineering days plus 48–72 hour soak |
| FlashAttention 4 integration after platform migration | approximately 2–4 additional days plus validation |
| SageAttention3 CUDA 12.8/PyTorch 2.7 canary | approximately 1–2 days using the exact Comfy-Org wheel |
| SageAttention3 production qualification | approximately 3–6 additional days plus Blackwell workflow-quality validation |

Fleet driver remediation or difficult native-extension failures can extend the
elapsed schedule to two or three weeks.

## Conclusions at This Snapshot

1. CUDA 13 is worth pursuing primarily for current quantization kernels,
   Blackwell enablement, and a supported modern PyTorch/cuDNN base.
2. It is not an across-the-board speed upgrade. Measure each GPU/workflow pair.
3. CUDA 13.0 is the first production candidate; CUDA 13.2 was experimental in
   current PyTorch, and CUDA 13.3 had no official PyTorch image.
4. The driver audit and `pull_policy: always` rollout behavior are the largest
   outage risk.
5. INT8 ConvRot is the highest-priority additional Krea format, particularly for
   RTX 3090. NVFP4 and MXFP8 are Blackwell-specific experiments.
6. Modern PyTorch SDPA/cuDNN is the first Blackwell attention baseline.
7. FlashAttention 3 is Hopper-only. FlashAttention 4 is the more relevant exact
   Blackwell/Hopper experiment.
8. SageAttention3 can run on the current PyTorch 2.7/CUDA 12.8/Python 3.11 base
   through Comfy-Org's compatibility wheel. It remains an opt-in Blackwell
   canary, not a universal default, because its FP4 attention path has greater
   numerical-quality and workflow-coverage risk than exact SDPA or FA4.
9. Platform, attention, and checkpoint-format changes should ship separately.
10. PyTorch 2.11/cu128 is a lower-driver-risk bridge, but it duplicates
    native-extension qualification if CUDA 13 follows soon.

## Addendum 2026-08-03 (evening): Measured Eager-Fallback Penalty and Fleet Audit

The MiniMax H3 bring-up produced the first hard measurement of the CUDA-13
kernel gate's cost on the current cu128 image (RTX 5090, 33B DiT,
1344x768/124f, 20 steps, production flags, diagnostic container):

- int8_convrot DiT: **45.5 s/it** (comfy-kitchen CUDA backend disabled below
  CUDA 13 → eager fallback)
- fp8_scaled DiT: **9.9 s/it** via native `torch._scaled_mm` — **4.6x faster**,
  same ~20.0 GB VRAM residency.

This confirms conclusion 5's caution empirically: on the current runtime,
int8/nvfp4-class formats are not merely unoptimized — they are slow enough to
be product-breaking, while fp8_scaled remains the only fast quantized path.

A fleet-wide format audit followed; findings, follow-ups, and the deployable
fixes (notably the LTX-2.3 `gemma_3_12B_it_fp4_mixed` text encoder running the
same eager path on every LTX job) are recorded in
[`BLACKWELL_MODEL_FORMAT_AUDIT_AUGUST_2026.md`](BLACKWELL_MODEL_FORMAT_AUDIT_AUGUST_2026.md).
That audit also confirmed int8_convrot/mxfp8/gguf files are unloadable on
master (missing QUANT_ALGOS entries) — publishing them requires the Release C
quantization backport described above.

## Addendum 2026-08-08: SageAttention3 H3 canary on RTX 5090 and SM121 results

A diagnostic canary on the `nvidia-5090` host (production `latest` image,
production launch flags/env, models via the installer mounts, direct
`python main.py` — labeled non-parity) using the exact Comfy-Org
`sageattn3-1.0.0+cu128torch2.7-cp311` wheel, with the global sage route
patched to `attention3_sage`:

- MiniMax H3 t2v 960x544/124f/20 steps, seed-matched: SageAttention2++
  **4.19 s/it** vs SageAttention3 **4.16 s/it** (≈0.7%, within noise), zero
  adapter fallbacks. On the 5090, H3 step time is dominated by the fp8
  `_scaled_mm` GEMMs, not attention, so FP4 attention buys ~nothing at this
  scale. This matches the July finding that attention-only wins do not
  translate end-to-end on 5090. The remaining 5090 H3 levers are the
  quantization-kernel path (CUDA 13 + comfy-kitchen; Releases A/C) and
  torch.compile — not attention backends.
- Contrast: on DGX Spark (GB10, bandwidth-limited), the SM121 SageAttention2++
  route measured 1.49x end-to-end on the same workload — attention backend
  choice matters far more there (see DGX_SPARK_GB10_WORKER.md).
- Open anomaly on the `nvidia-5090` host in this diagnostic shape: at the
  production 1344x768/124f resolution, sampling collapsed to ~830-900 s/it
  with VRAM pinned at 32.1/32.6 GB (Windows WDDM sysmem spill; no throttling;
  512x288 runs at 1.07 s/it and 960x544 at 4.19 s/it in the same container).
  The 2026-08-03 addendum measured 9.9 s/it at full res in a comparable
  diagnostic. Production 5090 fleet jobs were verified healthy via Datadog at
  the time of this test (regular ~9-min job completions), so this is local to
  the current diagnostic/driver/image combination on that host and should be
  re-checked before the next full-res 5090 measurement is trusted.

## Addendum 2026-08-09: CUDA 13 x86 Blackwell canary results on RTX 5090

`Dockerfile.wan-worker.cu13` (CUDA 13.0 / torch 2.11.0+cu130 / Python 3.12 /
SM120 SageAttention rebuilt / comfy-kitchen 0.2.28 active) was built on allen
and run as a diagnostic canary on the `nvidia-5090` host (production launch
flags/env, installer mounts, direct main.py — non-parity), MiniMax H3 t2v
1344x768/124f/20 steps, seed 777:

- fp8_scaled: **5.84 s/it**, 330 s end-to-end cold — vs the 2026-08-03
  cu128 measurement of 9.9 s/it on the same rig: a **~1.7x platform-level
  speedup** from the torch 2.11/cuDNN/rebuilt-Sage stack. This materially
  strengthens the Release A (CUDA 13) case beyond quantization enablement.
- NVFP4 (community conversion, kitchen CUDA kernels): **5.81 s/it**, 180 s
  end-to-end cold. Step-time parity with fp8 on the 5090 (unlike GB10's ~8%
  win) — the 5090 is not weight-bandwidth-bound at this size — but the 39%
  smaller resident model loads much faster and frees ~7.6 GB of VRAM
  headroom on 32 GB cards.
- Same-seed fp8-vs-NVFP4: PSNR 15.4 dB — diverged trajectory as on GB10;
  quality gate is visual, matched frames show no degradation.
- The 2026-08-08 full-resolution WDDM-spill anomaly **did not reproduce on
  the cu13 stack** (same rig, same mounts, same flags): 1344x768 sampled
  normally. The anomaly appears specific to the cu128 image + current-driver
  combination in diagnostic shape; production remained healthy throughout.

Cross-model check on the same canary (same rig/seeds, cold, diagnostic):
Wan 2.2 t2v lightx2v 1.97 -> 1.755 s/it (~1.12x); LTX-2.3 t2v distilled
8.05 -> 8.03 s/it (parity). The H3 1.7x is workload-specific; both families
render correctly on torch 2.11.0+cu130 + rebuilt SM120 Sage.

Canary caveats stand: R580+ driver floor, SM120-only Sage, no FlashAttention,
diagnostic entrypoint. Release-grade numbers require the versioned-image
qualification path in this document.

## Addendum 2026-08-09 (night): cu13 image published and multi-GPU validated

`sogni/comfy-worker:1.0.165-cu13` published (fleet Sage arches SM80/86/89/120,
R580 boot gate via SOGNI_CUDA13_IMAGE=1, -cu13 fingerprint suffix; `latest`
untouched). Diagnostic A/B vs cu128 on the same hosts/seeds:

- RTX 5090: MiniMax H3 9.9 -> 5.84 s/it (1.70x); Wan 1.12x; LTX parity.
- RTX 4090 (allen): Wan 4.0 -> 2.42 s/it (1.65x); LTX 13.5 -> 10.2 (1.32x).
- RTX 4090 (winton, R590): Sage SM89 kernel + cosine 0.99965 from the
  freshly pulled published image - PASS.

Ada gains on both video families materially strengthen the Release A case.
Driver floors verified on the test hosts (R580.119 / R590.48); the fleet
driver audit remains mandatory before any broader rollout - R570 hosts must
never receive this image.

## Addendum 2026-08-14: fleet driver readiness audit and installer baseline

Audited 171 unique Fast Workers from 7 days of `worker_diagnostics` telemetry
(the integrity-challenge payload carries each worker's `nvidiaDriverVersion`).

| Cohort | R580+ ready |
| --- | --- |
| Whole audited fleet | 82 / 171 (48%) |
| RTX PRO 6000 Blackwell (Server) | 25 / 25 (100%) |
| RTX PRO 6000 (Workstation) | 2 / 2 (100%) |
| RTX PRO 5000 Blackwell | 6 / 6 (100%) |
| RTX 5090 | 16 / 17 (94%) |
| RTX 4090 | 32 / 117 (27%) |

Blackwell overall is 50/51 (98%) ready - it needs no upgrade campaign. The
blockage is Ada: 85 of the 89 non-ready workers are RTX 4090s, and 60 of those
sit on the single driver `570.172.08`, i.e. operators who followed the
installer's own `570.26` recommendation. That is why the installer baseline was
raised to the CUDA 13 branch rather than leaving the fleet to drift.

Reproduce with `fleet_audit.py` + `fleet_report.py` (Datadog US3 Logs API,
query `service:sogni-socket "Diagnostics collected for worker"`), noting the
7-day window and that counts are worker instances, not distinct operators.

## Future Revalidation Checklist

Before implementation or resuming this investigation:

1. Run `git log HEAD..@{u}` and refresh the code graph if stale.
2. Reinspect `Dockerfile.wan-worker`, `scripts/wan_worker_boot.sh`,
   `comfy/quant_ops.py`, `requirements.txt`, installer driver checks, and compose
   pull policy.
3. Recheck official PyTorch Docker tags and the release compatibility matrix.
4. Recheck NVIDIA's CUDA compatibility table and the exact driver requirement
   for the selected toolkit image.
5. Recheck the current PyTorch image's Python, cuDNN, NCCL, Torch family, and
   CXX11/C++ ABI values inside the image rather than inferring them from its tag.
6. Recheck `comfy-kitchen` releases, wheel tags, hardware capability matrix, and
   upstream ComfyUI's exact pin.
7. Recheck ONNX Runtime's CUDA/cuDNN compatibility and pin an exact package.
8. Recheck FlashAttention 2 wheel assets and FlashAttention 3/4 package maturity,
   supported architectures, API, and ComfyUI integration.
9. Recheck SageAttention requirements, build scripts, supported architectures,
   Comfy-Org wheel matrix/patches, and quality guidance.
10. Recheck current upstream ComfyUI INT8/MXFP8/ConvRot commits rather than using
    the historical list above as a cherry-pick plan.
11. Recheck the Comfy-Org Krea 2 repository for filenames, sizes, metadata, and
    newly published formats.
12. Query fleet hardware telemetry before choosing a driver or rollout gate.
13. For a PyTorch 2.11/cu128 bridge, recheck whether an official matching
    FlashAttention wheel has appeared; otherwise reproduce and attest the
    pinned SM90 source build.

## Source Map

### Repository Sources

- [`Dockerfile.wan-worker`](../Dockerfile.wan-worker) — base image, native builds,
  ABI checks, ONNX Runtime, custom nodes
- [`scripts/wan_worker_boot.sh`](../scripts/wan_worker_boot.sh) — GPU routing,
  allocator policy, attention startup checks and fallbacks
- [`comfy/quant_ops.py`](../comfy/quant_ops.py) — CUDA 13 backend gate and
  registered quantized layouts
- [`requirements.txt`](../requirements.txt) — current `comfy-kitchen` constraint
- [`docker-compose.wan-worker.yml`](../docker-compose.wan-worker.yml) — image tag
  and pull policy
- [`installer/worker-install.sh`](../installer/worker-install.sh) and
  [`installer/worker-install.bat`](../installer/worker-install.bat) — current
  driver baselines
- [`worker/src/hardware.ts`](../worker/src/hardware.ts) — reported GPU, driver,
  CUDA, and platform telemetry
- [`BLACKWELL_ATTENTION_BACKENDS_JUNE_2026.md`](BLACKWELL_ATTENTION_BACKENDS_JUNE_2026.md)
  — prior backend research and measured RTX 5090 results

### External Sources Checked on 2026-08-03

- NVIDIA CUDA release notes:
  https://docs.nvidia.com/cuda/cuda-toolkit-release-notes/index.html
- NVIDIA CUDA minor-version compatibility:
  https://docs.nvidia.com/deploy/cuda-compatibility/minor-version-compatibility.html
- PyTorch release compatibility and CUDA architecture matrix:
  https://github.com/pytorch/pytorch/blob/main/RELEASE.md
- PyTorch previous-version install matrix and exact 2.11 package tuples:
  https://pytorch.org/get-started/previous-versions/
- PyTorch 2.11 release announcement:
  https://pytorch.org/blog/pytorch-2-11/
- Official PyTorch Docker tags:
  https://hub.docker.com/r/pytorch/pytorch/tags
- NVIDIA cuDNN backend release notes:
  https://docs.nvidia.com/deeplearning/cudnn/backend/latest/release-notes.html
- Comfy Kitchen package and backend requirements:
  https://pypi.org/project/comfy-kitchen/
- ONNX Runtime CUDA execution-provider compatibility:
  https://onnxruntime.ai/docs/execution-providers/CUDA-ExecutionProvider.html
- Official FlashAttention repository, including FA3 and FA4:
  https://github.com/Dao-AILab/flash-attention
- FlashAttention 2.8.3.post1 official release assets:
  https://github.com/Dao-AILab/flash-attention/releases/tag/v2.8.3.post1
- FlashAttention tracking issue for PyTorch 2.11 wheel availability:
  https://github.com/Dao-AILab/flash-attention/issues/2425
- SageAttention repository and SageAttention3 README/build script:
  https://github.com/thu-ml/SageAttention/tree/main/sageattention3_blackwell
- Comfy-Org SageAttention3 wheel matrix, build patch, and published index:
  https://github.com/Comfy-Org/wheels/blob/main/packages/sageattn3.yml
  https://github.com/Comfy-Org/wheels/blob/main/patches/sageattn3.py
  https://comfy-org.github.io/wheels/sageattn3/
- Comfy-Org Krea 2 model files:
  https://huggingface.co/Comfy-Org/Krea-2/tree/main/diffusion_models
- Official Krea 2 repository and inference guidance:
  https://github.com/krea-ai/krea-2
- Salad RTX 5090/5080 PyTorch container guidance:
  https://docs.salad.com/container-engine/tutorials/machine-learning/pytorch-rtx5090
- Salad high-performance workload and node-driver guidance:
  https://docs.salad.com/container-engine/tutorials/performance/high-performance-apps
