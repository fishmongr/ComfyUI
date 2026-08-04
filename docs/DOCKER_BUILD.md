# Comfy Worker Docker Build and Runtime Stack

This is the operational build specification for the universal Sogni Comfy
worker image. The executable sources of truth are
[`Dockerfile.wan-worker`](../Dockerfile.wan-worker) and
[`scripts/wan_worker_boot.sh`](../scripts/wan_worker_boot.sh). The research and
level-of-effort record for future CUDA work is
[`CUDA13_WORKER_QUANTIZATION_AND_ATTENTION_AUGUST_2026.md`](CUDA13_WORKER_QUANTIZATION_AND_ATTENTION_AUGUST_2026.md).

No image publication, production restart, or deployment is implied by this
document. Those operations require separate explicit approval.

## Release Invariants

- One versioned Linux x86-64 image serves Ampere, Ada, Hopper, and Blackwell.
- Build SageAttention and FlashAttention against the exact runtime Torch,
  Python, CUDA, and CXX11 ABI tuple.
- A release image includes FlashAttention. `BUILD_FLASH_ATTN=0` is for local
  diagnostics only and is not release-eligible.
- Do not install xFormers; runtime attention is SageAttention, FlashAttention,
  or PyTorch SDPA.
- Keep worker versioning in `worker/package.json` and register the matching
  external release fingerprint/provenance for externally verified changes.
- Test the exact versioned or digest-pinned candidate through the normal
  installer and container entrypoint. Alternate launches are diagnostic only.
- Never build or run the worker on macOS. Use a designated Linux NVIDIA build
  host, or the deliberate native-Windows procedure, and run only one native
  Docker build on a host at a time.
- Preserve `/data`, `/data-models`, and all installer/model volumes. Build and
  validation work does not authorize deleting persistent worker data.

## Current Source Baseline

The current Dockerfile uses:

| Component | Current value |
| --- | --- |
| Build/runtime images | `pytorch/pytorch:2.7.0-cuda12.8-cudnn9-{devel,runtime}` |
| Python | 3.11 |
| Torch family | `torch 2.7.0+cu128`, `torchvision 0.22.0+cu128`, `torchaudio 2.7.0+cu128` |
| SageAttention | pinned commit `d1a57a5`, compiled for SM80/86/89/120 with `MAX_JOBS=4` |
| FlashAttention | official `2.8.3` Torch-2.7/cp311/CUDA-12/CXX11 wheel, Hopper SM90 route |
| ONNX Runtime | `onnxruntime-gpu==1.26.0`, with `CUDAExecutionProvider` required |
| Node.js | 20 LTS |

The image has three stages:

1. `sage-build` produces one pinned CUDA wheel for Ampere, Ada, and SM120
   consumer/workstation Blackwell.
2. `flash-build` obtains the exact upstream FlashAttention wheel used by the
   SM90 Hopper path. Its ABI assertions intentionally fail when the base tuple
   changes.
3. The runtime installs ComfyUI dependencies, pinned custom nodes, the two
   attention artifacts, and the Node.js worker. The boot script detects the GPU
   and selects the runtime policy.

An optional `pip-packages/` wheel cache can help slow build links, but it is not
required for a normal online build.

## Current GPU Routing

| GPU class | Compute capability | Requested backend | Important runtime policy |
| --- | --- | --- | --- |
| RTX 3090 | SM86 | SageAttention 2/2++ | normal VRAM, 4 GB reserve |
| A100/A800 | SM80 | SageAttention 2/2++ | GPU-only |
| RTX 4090 | SM89 | SageAttention 2/2++ | normal VRAM, 4 GB reserve |
| RTX 6000 Ada | SM89 | SageAttention 2/2++ | normal VRAM, 4 GB reserve |
| RTX 5090 | SM120 | SageAttention 2++ | normal VRAM, 2 GB reserve, native allocator, pinned memory disabled |
| RTX PRO 6000 Blackwell | SM120 | SageAttention 2++ | normal VRAM, 4 GB reserve, pinned memory disabled |
| H100/H200 | SM90 | FlashAttention 2 | normal VRAM, 4 GB reserve; SDPA if Flash import fails |
| B100/B200 | SM100 | PyTorch SDPA | GPU-only, 1 GB reserve |
| Unknown/future GPU | unknown | PyTorch SDPA | conservative fallback |

Every Sage route performs a real BF16 CUDA invocation at startup, requires
finite output, and checks cosine similarity against SDPA. A failure replaces
the Sage flag with the SDPA flag. Flash currently has an import check and SDPA
fallback; a new Flash artifact must also pass a real SM90 kernel smoke test
during qualification.

DGX Spark/GB10 is not covered by this image. It requires Linux ARM64, SM121,
CUDA 13, ARM64 worker dependencies, and a separate image/validation track.

## PyTorch 2.11/cu128 Tactical Bridge

### Decision

PyTorch `2.11.0+cu128` is a sensible intermediate target when CUDA 13 rollout
is not imminent. PyTorch classifies cu128 as stable for 2.11, while it was
experimental for 2.7. The bridge keeps the CUDA 12.8 driver baseline and ONNX
Runtime GPU 1.26 line, while moving to a newer PyTorch, cuDNN, and Triton stack.

It is not a guaranteed end-to-end speedup. SageAttention and FlashAttention
continue to dominate their routed GPUs, so the largest likely gains are newer
PyTorch/cuDNN SDPA and compiler behavior on fallback paths and B100/B200.
Measure cold start, warm throughput, peak VRAM, output quality, and repeated-job
stability for every important GPU/workflow pair.

Expected performance and risk by platform:

| Platform | Expected effect | Primary risk |
| --- | --- | --- |
| RTX 3090 / RTX 4090 | Usually neutral to modest outside Torch-managed operations; keep Sage | Rebuilt Sage SM86/SM89 wheel and Python 3.12 dependencies |
| RTX 5090 / RTX PRO 6000 | Better-supported Blackwell-era Torch/cuDNN base; newer SDPA fallback | Universal-image qualification despite the existing successful SM120 experiment |
| H100 / H200 | Limited change while FlashAttention 2 remains the backend | No official FlashAttention Torch-2.11 wheel; new artifact is the critical path |
| B100 / B200 | Best chance of SDPA/cuDNN gains because SDPA remains the backend | Workflow numerics and memory regressions still require direct testing |
| Native Linux | Normal target path | Ubuntu/Python/system-package changes |
| Windows WSL2 | Same container ABI, but host driver and WSL integration remain separate variables | Must test the real installer/entrypoint path |
| Salad | No new cu128 driver floor; current docs recommend 2.11/cu128 for RTX 50-series | Assigned-node driver must still be probed for future cu130 images |
| DGX Spark | No benefit; unsupported by this x86-64 image | Separate ARM64/SM121/cu130 work |

### What Changes

The mechanical patch is less than one day:

- Change all three base stages to
  `pytorch/pytorch:2.11.0-cuda12.8-cudnn9-{devel,runtime}`.
- Require `torch==2.11.0+cu128`, `torchvision==0.26.0+cu128`,
  `torchaudio==2.11.0+cu128`, and `torch.version.cuda == "12.8"`.
- Update comments, package paths, and cleanup assumptions.

Release qualification is the actual work:

1. Rebuild pinned SageAttention for SM80/86/89/120 and run real-kernel tests on
   SM86, SM89, and SM120; include SM80 when A100/A800 remain supported.
2. Produce an immutable, reviewed SM90-only FlashAttention artifact against
   Torch 2.11, Python 3.12, and the exact CXX11 ABI. The official
   FlashAttention 2.8.3.post1 CUDA-12 assets stop at Torch 2.8; do not substitute
   an arbitrary community wheel or a silent release-time source fallback.
3. Audit the official image's Ubuntu 24.04, Python 3.12, `/usr/local` pip
   layout, system packages, custom-node wheels, and binary extensions. Current
   `/opt/conda` cleanup assumptions must not be copied forward blindly.
4. Add final post-custom-node assertions for the Torch family, CUDA 12.8,
   cuDNN, Triton, SageAttention, FlashAttention, ONNX Runtime 1.26, and
   `CUDAExecutionProvider`. PyTorch 2.11 defaults to cu130 on ordinary PyPI, so
   the current earlier Torch check cannot detect all late dependency drift.
5. Bump the worker version, build the TypeScript production bundle, and register
   the external fingerprint/provenance for the candidate.

This bridge does not enable the current `comfy-kitchen` CUDA backend, which the
source disables below CUDA 13. It does not make SageAttention3 production-ready
or make FlashAttention-4 a drop-in ComfyUI backend. Keep those as separate
experiments so regressions remain attributable.

### Level of Effort

| Deliverable | Engineering effort | Elapsed time |
| --- | ---: | ---: |
| Bootable 4090 or 5090 canary | 1–2 days | 1–3 days, depending on build-host access |
| Release-quality x86 image | 4–6 focused days | Add a 48–72 hour soak |
| Full Linux, WSL2, Salad, and GPU-matrix qualification | 7–10 focused days | About two calendar weeks |
| DGX Spark image | Separate 5–10 day project | Depends on ARM64 build/test access |

Indicative breakdown:

| Work item | Effort |
| --- | ---: |
| Base pins, paths, and final invariants | 0.5–1 day |
| Trusted FlashAttention artifact and Hopper kernel test | 0.5–1.5 days |
| SageAttention rebuild and routed-GPU kernel tests | 0.5–1 day |
| Python 3.12/custom-node/native dependency qualification | 0.5–1 day |
| Linux GPU/workflow matrix | 1–2 days |
| WSL2 and Salad production-path checks | 0.5–1 day |
| Version/fingerprint/release-candidate preparation | 0.25–0.5 day |
| Canary soak | 48–72 hours elapsed |

If CUDA 13/cu130 work will begin immediately, skip the bridge unless a specific
PyTorch 2.11 fix is required: otherwise the same native artifacts and workflows
will be qualified twice.

## Platform Minimums

Salad does not impose PyTorch 2.11 as a platform minimum. Its current RTX
5090/5080 guide identifies CUDA 12.8 as the container baseline, PyTorch 2.7 as
the first release with native SM120 support, and recommends the official
PyTorch 2.11/cu128 images. In other words, 2.11/cu128 is a recommendation, not
a framework admission check.

Salad advertises CUDA Toolkit 12.8-or-later node support while also documenting
that assigned-node drivers can differ and that workloads targeting the newest
toolkit should inspect and reallocate unsuitable nodes. It does not publish a
uniform PyTorch-version check or R580 driver floor. A cu128-to-cu128 bridge adds
no new documented Salad driver requirement; a later cu130 image must enforce
NVIDIA's compatible driver floor through startup/health eligibility checks.

## Build and Qualification Procedure

For a local diagnostic image on a designated Linux NVIDIA host:

```bash
docker build -f Dockerfile.wan-worker -t sogni/comfy-worker:dev .
```

Before a release-candidate build:

1. Confirm the checkout and dependencies are current, preserve unrelated
   changes, and inspect active build/compiler processes.
2. Confirm no shared-GPU workload or installer lifecycle operation will be
   displaced. A production worker may be stopped only when the requested test
   explicitly authorizes it.
3. Build with FlashAttention enabled and a unique versioned candidate tag. Do
   not qualify or publish a floating `latest` tag.
4. Extract `/etc/comfy-redis-cmd` from the final versioned image. Confirm its
   atomic `HSET` contains both the critical-code fingerprint field and the
   `:custom-nodes` fingerprint field for the exact worker version. Register and
   read back both values before rollout; do not reconstruct either value from a
   handwritten node list.
5. Start through the normal installer lifecycle, capture the image digest,
   entrypoint, environment, Comfy arguments, attention route, allocator/VRAM
   policy, dependency versions, and model mounts.

Before deploying the socket verifier that requires custom-node fingerprints,
backfill both fields for every worker version still admitted in production. For
an older immutable image that predates `/etc/comfy-custom-nodes-hash`, mount the
current generator into that exact image digest and emit the same atomic command:

```bash
docker run --rm \
  -v "$PWD/scripts/generate_remote_integrity_hash.py:/tmp/generate_remote_integrity_hash.py:ro" \
  --entrypoint python \
  sogni/comfy-worker@sha256:<digest> \
  /tmp/generate_remote_integrity_hash.py \
  --root /opt/comfy \
  --registration-command \
  --version <version>
```

Apply and read back the command before deploying the verifier. This migration
does not authorize publishing an image, moving `latest`, or restarting workers.

Minimum release matrix:

- Real Sage kernel, finite output, and SDPA cosine test on RTX 3090/SM86,
  RTX 4090/SM89, RTX 5090/SM120, and RTX PRO 6000/SM120; include A100/SM80 when
  it remains a release target.
- Real FlashAttention kernel on H100 or H200/SM90.
- SDPA coverage on B100/B200 when their route or base stack changes.
- Native Linux and Docker under WSL2 through the normal installer path.
- Salad RTX 4090 and RTX 5090 canaries, recording the assigned node driver.
- ONNX `CUDAExecutionProvider` with DWPose/ControlNet, RIFE frame interpolation,
  and representative Wan, LTX, Krea, Qwen, Flux, and LoRA workflows.
- Matched-seed quality comparisons, cold/warm latency, peak VRAM and host RAM,
  OOM recovery, repeated-job memory stability, and a 48–72 hour soak.

Copy remote reports and media to a new unique directory under
`~/Downloads/agent-results/` and record the candidate version/digest with them.
Publication, a `latest` alias, rollout, or production restart remains a separate
explicitly approved operation.

## Related References

- [CUDA 13 worker, quantization, attention, and PyTorch 2.11 bridge](CUDA13_WORKER_QUANTIZATION_AND_ATTENTION_AUGUST_2026.md)
- [Blackwell attention backend research and RTX 5090 measurements](BLACKWELL_ATTENTION_BACKENDS_JUNE_2026.md)
- [Docker GPU runtime reference](DOCKER_GPU_GUIDE.md)
- [End-user and developer Docker README](../README.Docker.md)
- [PyTorch release compatibility matrix](https://github.com/pytorch/pytorch/blob/main/RELEASE.md)
- [PyTorch previous-version package matrix](https://pytorch.org/get-started/previous-versions/)
- [FlashAttention 2.8.3.post1 release assets](https://github.com/Dao-AILab/flash-attention/releases/tag/v2.8.3.post1)
- [Salad RTX 5090/5080 PyTorch guide](https://docs.salad.com/container-engine/tutorials/machine-learning/pytorch-rtx5090)
- [Salad high-performance and node-driver guidance](https://docs.salad.com/container-engine/tutorials/performance/high-performance-apps)
