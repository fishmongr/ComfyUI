# DGX Spark (GB10) Worker Bring-Up — 2026-08-08

This note records the initial bring-up of the dedicated DGX Spark worker image
(`Dockerfile.wan-worker.spark`) on the Sogni Spark hosts, with MiniMax H3 as
the headline workload. It is dated; revalidate against current source before
reusing conclusions.

## Platform

- Host: DGX Spark (`spark-6559`), NVIDIA GB10 Grace Blackwell, SM121
  (`compute_cap 12.1`), Linux ARM64 (aarch64), driver 580.173.02, CUDA 13.0,
  Docker with NVIDIA Container Toolkit (CDI device reservation; the legacy
  `runtime: nvidia` name is NOT registered on DGX OS).
- Memory: 128 GB LPDDR5x unified, shared by CPU and GPU. `nvidia-smi` reports
  `memory.total` as `[N/A]`; PyTorch reports ~121.7 GiB device memory
  (`torch.cuda.get_device_properties(0).total_memory`).
- Coordination: the Spark hosts are shared, exclusive GPU resources with a
  mandatory host-local lease CLI. Acquire before any GPU-affecting work:
  see `sogni-agent-knowledge/conventions/spark-workload-coordination.md`.

## Image

`sogni/comfy-worker:spark-dev` built natively on the Spark from
`Dockerfile.wan-worker.spark` (11.1 GB vs 18.9 GB for the x86 image):

- Base `nvidia/cuda:13.0.1-cudnn-runtime-ubuntu24.04` (arm64), Python 3.12
  venv at `/opt/venv`.
- `torch 2.11.0+cu130 / torchvision 0.26.0+cu130 / torchaudio 2.11.0+cu130`
  official aarch64 wheels, pinned through every later pip layer via
  `PIP_CONSTRAINT`; final invariant layer re-asserts the tuple, CUDA 13.0, and
  `comfy-kitchen==0.2.30` after all custom-node installs.
- Attention: SageAttention 2++ built specifically for SM121 and selected with
  `--use-sage-attention`. Startup runs the standard real-kernel and SDPA cosine
  check and falls back to PyTorch SDPA if it fails. FlashAttention remains
  excluded because its worker route is Hopper/SM90-specific.
- Custom nodes: same pins as the x86 image except `comfyui_controlnet_aux`,
  which is dropped because `onnxruntime-gpu` publishes no Linux aarch64
  wheels. Consequence: DWPose/ControlNet preprocessing (Wan Animate
  move/replace and LTX V2V canny/depth/pose) is unsupported on Spark; the Spark
  compose file therefore pins `PREFERRED_WORKFLOW_IDS` to the MiniMax H3 family.
  Because LTX exposes all V2V variants through one aggregate public ID whose
  default is a preprocessor graph, Spark workers filter both LTX-2.3 and LTX-2.5
  V2V IDs from advertised availability and reject them if an older router sends
  one anyway. Detailer/inpaint/outpaint cannot be advertised separately today.
- Build probes: LTXVideo and krea2edit probes as on x86, plus a MiniMax H3
  probe that enumerates `comfy_entrypoint()`/`get_node_list()` (the module
  uses the v3 extension API, so `NODE_CLASS_MAPPINGS` does not exist).

## Boot/runtime integration

- `scripts/wan_worker_boot.sh`: new `spark_unified` GPU class (`*gb10*`,
  `*"dgx spark"*`) with
  `--normalvram --reserve-vram 16 --cuda-malloc --disable-pinned-memory
  --use-sage-attention --preview-method none`.
  The 16 GB reserve protects the OS/Node worker/ffmpeg, which share the
  unified pool with CUDA.
- Boot-script fix shipped with this work: under `set -e`, the bare
  `flash_error=$(python -c 'import flash_attn')` assignment killed boot on any
  image without FlashAttention; the Spark image was the first such image. The
  assignment now lives inside the `if` condition.
- `worker/src/hardware.ts`: when nvidia-smi returns `[N/A]` memory for a
  positively identified GB10/DGX Spark, the worker reports total system RAM as
  effective VRAM. Other NVIDIA GPUs with unparseable memory stay unknown rather
  than inheriting system RAM. On spark2 this reports 122 GB, satisfying the
  MiniMax `minVramGB: 32` gate and Supernet routing.
- `scripts/docker-gpu-env.sh`: matching `gb10|spark` block;
  `scripts/test-gpu-allocator-config.sh` asserts boot/env parity for the
  Spark launch policy.

## Verified at bring-up (2026-08-08)

- GB10 smoke (container, torch 2.11.0+cu130 aarch64): bf16 matmul, SDPA
  attention, fp8 `torch._scaled_mm` (the H3 fp8_scaled DiT fast path), and
  `torchaudio.functional.resample` all pass; device reports (12,1) and
  121.7 GiB.
- Container boots through the normal compose entrypoint with a read-only
  root filesystem; GPU class `spark_unified` detected; ComfyUI 0.16.3 starts
  with `Total VRAM 124610 MB`, `cudaMallocAsync`, "Using pytorch attention".
- Worker connects to `SOGNI_ENV=staging`, loads the workflow config, accepts
  the four base MiniMax H3 workflows (`t2v`, `i2v`, `flf2v`, `r2v`; the Turbo
  IDs exist only in the production config as of this date), reports 122 GB
  effective VRAM, and downloads the 59 GB MiniMax model set.
- MiniMax H3 render results on GB10 (production-shaped container, normal
  compose entrypoint and launch args; jobs submitted directly to ComfyUI with
  the image's own workflow templates — job delivery is the only non-Supernet
  element):
  - i2v 768x1344, 124 frames, 20 steps, cold (model load + NVFP4 text encode
    included): **980 s** end to end.
  - t2v 1344x768, 124 frames, 20 steps, warm: **800 s** end to end.
  - Sampling rate: **40.7 s/it** at ~1.03 MP x 124 frames — about 4.1x the
    RTX 5090's measured 9.9 s/it on the same fp8_scaled DiT, consistent with
    GB10's memory bandwidth (273 GB/s vs 1.79 TB/s).
  - i2v Turbo (4-step LightX2V LoRA @0.75), warm: **260 s** end to end.
  - With the SM121 SageAttention route (now the image default; same-day
    follow-up): 20-step t2v warm **620 s** end to end at **27.3 s/it**
    (1.49x sampling over SDPA), 4-step turbo warm **190 s** (~30 s/it).
    Boot kernel + cosine gate passed (cosine 0.99923 vs SDPA at H3 shapes).
  - Like-for-like warm Sage matrix (2026-08-08, all 124f/5.17s output):
    t2v 20-step 620 s, i2v 20-step 660 s, flf2v 20-step 720 s, t2v Turbo
    180 s, i2v Turbo 190 s. Long form: 362f (15.08s) t2v Turbo 800 s.
    Soak: 3x consecutive Turbo 200/180/180 s, no leaks or OOM.
  - NVFP4 DiT probe (community conversion, diagnostic): loads via the nvfp4
    QUANT_ALGOS layout with the comfy-kitchen CUDA backend active (CUDA 13
    only): **25.05 s/it vs fp8's 27.3** (~8% faster) with a 39% smaller
    resident model (11.9 vs 19.5 GB). Worth an official conversion +
    quality-gated evaluation as a Spark-preferred format; irrelevant for Ada.
  - Negative results recorded for future tuners: cuDNN SDPA wins a synthetic
    self-attention microbench by ~6% but measures ~45% SLOWER end-to-end on
    H3 (79.7 s/it) — microbenchmarks do not transfer; and plain SM120 SASS
    does not load on SM121 (cudaErrorNoKernelImageForDevice), so Sage must be
    compiled for compute capability 12.1 explicitly.
  - GPU utilization ~96% at ~93 W during sampling; ~56 GB of the unified pool
    in use with fl2va resident.
  - Outputs are 24fps H.264 with jointly generated 2-channel AAC audio, spoken
    dialogue present and lip-synced.
  - Final visual/audio quality remains a manual user-review gate.

The historical bring-up record does not preserve the provenance of its I2V and
FLF input stills, so those runs are diagnostic evidence only. Release-quality
validation must be rerun with original still images generated directly by an
image model (never screenshots or extracted video frames), copy inputs and
outputs into a unique `~/Downloads/agent-results/` directory, and record the
user's manual quality approval.

## Known limitations / follow-ups

- Wan Animate (move/replace) and LTX V2V aggregate IDs unsupported (no aarch64
  GPU ONNX Runtime for canny/depth/pose preprocessing).
  Revisit if onnxruntime publishes aarch64 CUDA wheels.
- SageAttention3 (FP4 attention, SM100/SM120/SM121) is a further candidate
  beyond the shipped Sage2++ SM121 route; it requires its own qualification
  pass per the CUDA 13 investigation doc.
- torch.compile is unblocked (TRITON_CACHE_DIR now on /data; the tmpfs at
  /root/.triton is noexec) but not wired: nothing consumes TORCH_COMPILE, and
  compiling the 33B DiT per shape needs its own latency/quality evaluation.
  The x86 fleet compose uses the same noexec tmpfs for /root/.triton — audit
  whether any production Triton JIT path silently fails there.
- `comfy-kitchen` 0.2.30 CUDA backend is eligible on this CUDA 13 image
  (unlike the cu128 fleet image); quantized-format enablement beyond
  fp8_scaled still depends on the Release C quantization backport.
- Turbo variants: templates ship in the image; the Turbo LoRA is present in
  the production config only. Staging needs the `minimax-h3-fl2va-turbo-lora`
  group before Turbo can be advertised there.
- Publishing: this is a dev image. A release needs a versioned
  `sogni/comfy-worker:<version>-spark` style tag, external fingerprint
  registration (`/etc/comfy-redis-cmd` is generated with a `-spark` suffixed
  version), and explicit approval, per README.Docker.md.
