# NVIDIA FastGen-PDD — Future Comfy Worker Integration

## Overview

Parallel Decoding Distillation (PDD) is NVIDIA's trajectory-distillation method
for generating images and videos with a variable, small number of network
evaluations. Instead of using an existing denoiser to advance one solver step at
a time, a PDD-trained student predicts the updates for several consecutive time
intervals in one backbone evaluation.

**Status:** Pending external release.

**Last checked:** 2026-08-03.

**Current decision:** Track the project, but do not begin worker integration or
GPU testing until NVIDIA publishes usable PDD inference code and student
checkpoints with production-compatible licenses.

This document is the durable reference for future PDD-related updates. Update
the status and append to the update log when any release condition changes.

## Current External Status

| Item | Status as of 2026-08-03 | Evidence |
| --- | --- | --- |
| PDD paper | Public, arXiv v1 dated 2026-07-28 | [arXiv 2607.26004](https://arxiv.org/abs/2607.26004) |
| Project page | Public; code link still says `Code (coming soon)` | [NVIDIA PDD project](https://research.nvidia.com/labs/genair/pdd/) |
| PDD implementation | Not present on FastGen `main` | [NVlabs/FastGen](https://github.com/NVlabs/FastGen) |
| Official checkpoints | Not released or linked to the paper | [Hugging Face paper page](https://huggingface.co/papers/2607.26004) |
| Checkpoint release discussion | Open request from Hugging Face; no NVIDIA response yet | [FastGen issue #39](https://github.com/NVlabs/FastGen/issues/39) |
| FastGen LTX support | An older general LTX2 implementation PR was closed unmerged; it is not PDD | [FastGen PR #8](https://github.com/NVlabs/FastGen/pull/8) |
| Upstream ComfyUI support | No PDD implementation, PR, or issue found | [ComfyUI](https://github.com/Comfy-Org/ComfyUI) |

FastGen `main` had no commits after 2026-07-24 when this status was checked.
Only the `main` branch was public, and no PDD paths were present in its file
tree.

## What PDD Changes

PDD is not a training-free sampler and does not accelerate existing ComfyUI
checkpoints by changing only the sigma schedule.

The paper's student architecture:

1. Starts from the teacher backbone.
2. Repeats the final linear output layer once per time-grid interval during
   training.
3. Trains the student backbone and time-indexed output layers against teacher
   trajectory updates.
4. Fuses the relevant output layers into one block-specific linear layer for
   inference.
5. Advances several time intervals per network evaluation using a PDD-specific
   block update.

Consequently, worker support requires a PDD-trained student checkpoint plus
model-loading and sampling support. Existing base, Lightning, LightX2V, or
official distilled weights cannot be labeled PDD or used with a PDD sampler.

## Published Results Relevant to Sogni

| Family in the paper | PDD setting | Sogni worker baseline | Near-term value |
| --- | --- | --- | --- |
| LTX-2.3 22B text-to-video/audio | 4 or 8 NFE; demos use 8 NFE plus the official upscaler and refiner | Official distilled FP8 model, 8-step stage 1 plus 4-step refiner | Best first candidate. Expected value is improved motion/diversity or dev-like quality at distilled-model latency, not a guaranteed speedup over the current 8-step production path. |
| Wan2.1 14B text-to-video | 4 or 8 NFE | Wan2.2 high/low experts with LightX2V, 4 total denoising steps | The published Wan2.1 student would not replace the current Wan2.2 workflows. Prefer a future Wan2.2 PDD release. |
| Qwen-Image 20B | 2, 4, or 8 NFE | Qwen Image 2512 FP8 with a 4-step Lightning LoRA | The published model generation does not match Qwen Image 2512. PDD may preserve more diversity, but is not a direct replacement. |

The paper reports NFE and quality metrics, not end-to-end wall-clock latency on
the Sogni GPU fleet. Text encoding, model loading, VAE decoding, LTX upscaling,
and refinement must be included in any production benchmark.

## Current Worker Compatibility

The base runtime is likely compatible with the eventual inference code:

- Worker image: PyTorch `2.7.0+cu128`, CUDA `12.8`, Python 3.11.
- Current FastGen requirement: PyTorch `>=2.6.0`.
- PDD does not describe a required custom CUDA kernel.

This is only a preliminary compatibility signal. Recheck the released code's
exact PyTorch, Transformers, Diffusers, attention-backend, and checkpoint-format
requirements before changing the worker image.

Existing ComfyUI model implementations assume a single output prediction per
network call:

- LTX video: `comfy/ldm/lightricks/model.py` (`proj_out`)
- LTX audio-video: `comfy/ldm/lightricks/av_model.py` (`proj_out` and
  `audio_proj_out`)
- Wan: `comfy/ldm/wan/model.py` (`Head`)
- Qwen Image: `comfy/ldm/qwen_image/model.py` (`proj_out`)
- Sampling: `comfy/samplers.py` and `comfy_extras/nodes_custom_sampler.py`

The exact implementation surface depends on how NVIDIA packages inference
checkpoints. A release may store all time-indexed heads and fuse them at load
time, or provide pre-fused heads for specific NFE settings.

## Release Conditions Before Implementation

All of the following are required for a production-oriented proof of concept:

- [ ] NVIDIA publishes PDD inference code.
- [ ] At least one official student checkpoint is available.
- [ ] The checkpoint format and time grid are documented.
- [ ] The code license permits use and redistribution in the worker image.
- [ ] The checkpoint/model license permits Sogni's intended production use.
- [ ] Required upstream model licenses remain compatible.
- [ ] Checkpoint file size, precision, and minimum VRAM are known.
- [ ] The release documents whether output-head fusion happens offline, at
      load time, or during sampling.

Do not download speculative community conversions to worker model storage until
an official checkpoint can be identified and checksummed. Community ComfyUI
nodes may be used for architectural reference, but production should not depend
on an unaudited conversion of unreleased NVIDIA weights.

## Recommended First Proof of Concept

Start with **LTX-2.3 text-to-video/audio only**. It is the closest match to an
existing production family and gives a direct comparison with the official
8-step distilled baseline used in `workflows/ltx23/t2v.json`.

Initial comparison matrix:

| Candidate | Stage-1 NFE | Purpose |
| --- | ---: | --- |
| Current official distilled LTX-2.3 | 8 | Production control |
| PDD LTX-2.3 | 8 | Same-NFE quality, motion, and diversity comparison |
| PDD LTX-2.3 | 4 | Speed/quality trade-off if supported by the released checkpoint |
| Current LTX-2.3 dev | 30 with real guidance | Quality reference, not price-equivalent |

Keep the current LTX spatial upscaler, stage-2 refiner, VAE, text encoder, output
dimensions, duration, and prompts fixed so the comparison isolates the PDD
student and sampler.

## Expected ComfyUI Work

### Model loading

- [ ] Add PDD checkpoint detection without weakening existing model detection.
- [ ] Map the released output-head tensors into the LTX model implementation.
- [ ] Implement documented head fusion or load released pre-fused heads.
- [ ] Preserve ComfyUI model offloading, manual casting, and FP8 behavior.
- [ ] Reject incompatible PDD grids or NFE settings with an explicit error.

### Sampling

- [ ] Add a PDD sampler/model wrapper implementing NVIDIA's block-step update.
- [ ] Use the checkpoint's exact time reparameterization and grid metadata.
- [ ] Expose only NFE values supported by that checkpoint.
- [ ] Preserve deterministic seed behavior where the upstream implementation
      permits it.
- [ ] Verify progress reporting and cancellation during PDD sampling.

### Workflows

- [ ] Create a separate PDD template or workflow ID during evaluation; do not
      silently replace the existing distilled workflow.
- [ ] Keep upscaler/refiner behavior identical to the paper and production
      control unless testing shows a reason to diverge.
- [ ] Record PDD NFE separately from stage-2 refiner steps in metadata and logs.
- [ ] Do not assume I2V, keyframes, reference audio, ID-LoRA, IC-LoRA, outpaint,
      or other control workflows are compatible with a T2V PDD checkpoint.

### Model distribution

- [ ] Add the original released filename and version to
      `scripts/download_models.py`.
- [ ] Add the model to `scripts/sync_models_to_r2.sh` without renaming away its
      version.
- [ ] Download, retain, size, and hash the checkpoint on a designated NVIDIA
      worker, never on the Mac.
- [ ] Add the R2 URL, exact byte size, and SHA-256 to
      `sogni-api/src/data/comfy-worker-config.json`.

## Expected Cross-Repo Work

### sogni-api

- [ ] Add the PDD checkpoint and any companion files to the worker model config.
- [ ] Add workflow dependencies with R2 URLs, sizes, and SHA-256 hashes.
- [ ] Keep the existing official distilled workflow dependencies intact during
      evaluation.

### sogni-socket

- [ ] Add a separate experimental model/workflow tier.
- [ ] Advertise only the PDD-supported NFE values.
- [ ] Benchmark and update pricing from measured total render time, not the
      paper's NFE ratio.
- [ ] Register any new public model ID in `models/appModel.js`.

### sogni-client and product surfaces

- [ ] Add types or capability metadata only after the worker and socket contract
      is stable.
- [ ] Describe PDD as a model variant, not as a sampler applicable to arbitrary
      checkpoints.
- [ ] Keep quality/speed choices understandable without exposing PDD internals.

## Remote Validation Plan

All builds, imports, tests, and generations must run on a designated NVIDIA
worker. Do not run ComfyUI, Python validation, TypeScript validation, or model
downloads on the Mac.

1. Validate the official release unmodified in its supported environment.
2. Prototype ComfyUI loading and PDD sampling on `nvidia-5090` or a Linux GPU
   host with sufficient VRAM.
3. Validate FP8 or another production-suitable precision before fleet testing.
4. Compare RTX 4090 and RTX 5090 wall time, peak VRAM, and output quality.
5. Validate at least one fleet architecture outside the consumer GPU pair if
   the universal worker image will ship the feature.
6. Download every generated image, video, metric file, and report to a unique
   `~/Downloads/agent-results/ComfyUI-pdd-<timestamp>/` folder.
7. Keep production workers offline only for the duration of testing and restart
   them immediately afterward.

## Acceptance Criteria

- An official checkpoint loads without silently dropping or reshaping weights.
- The implemented sampler matches NVIDIA's reference output within expected
  precision differences for fixed inputs and seeds.
- PDD 8 NFE provides a measurable quality, diversity, price, or operational
  benefit over the current official LTX-2.3 distilled workflow.
- PDD 4 NFE, if supported, provides a useful end-to-end latency reduction with
  an acceptable quality trade-off.
- Peak VRAM fits the intended worker tier without system-RAM spill.
- The universal Docker image retains Ampere, Ada, Hopper, and Blackwell support.
- Existing LTX-2.3 workflows remain unchanged and pass regression testing.
- Model and code licensing are documented before production release.

If PDD does not beat the existing distilled workflow on a production-relevant
dimension, retain this as research only and do not add another fleet-wide model
download.

## Risks and Open Questions

- NVIDIA may release training code before inference checkpoints.
- Official checkpoints may be BF16 and too large for the 24 GB worker tier
  without a quality-preserving conversion.
- PDD head fusion may couple a checkpoint to one time grid or scheduler.
- LoRAs and control adapters trained against the teacher may degrade on the
  fine-tuned PDD backbone.
- The paper covers Wan2.1 and original Qwen-Image, while production uses Wan2.2
  and Qwen Image 2512.
- LTX demos include the upscaler and refiner, so headline NFE does not represent
  the entire workflow cost.
- Checkpoint licensing may differ from the Apache-2.0 FastGen code license.
- A full self-trained 14B/22B PDD student would require training infrastructure
  beyond a normal worker-node experiment. The paper uses teacher and student
  models with large effective batch sizes.

## Monitoring Checklist

When asked to check for PDD movement, review these sources in order:

1. [NVIDIA PDD project page](https://research.nvidia.com/labs/genair/pdd/)
   for removal of `coming soon` and new model links.
2. [FastGen commits](https://github.com/NVlabs/FastGen/commits/main/), branches,
   PRs, issues, and repository tree for `pdd`, `parallel`, and `ltx`.
3. [FastGen issue #39](https://github.com/NVlabs/FastGen/issues/39) for an
   official checkpoint response.
4. [Hugging Face paper page](https://huggingface.co/papers/2607.26004) for linked
   models, datasets, or Spaces.
5. NVIDIA's Hugging Face organization for models named like `PDD-LTX-2.3`,
   `PDD-Wan2.1-14B`, `PDD-Qwen-Image`, or `FastGen-PDD`.
6. [arXiv](https://arxiv.org/abs/2607.26004) for a new paper version.
7. [Upstream ComfyUI](https://github.com/Comfy-Org/ComfyUI) for PDD loader,
   sampler, node, issue, or PR activity.

Treat the project as **actionable** only when code plus a checkpoint exist. A
new article, demo, issue, or model announcement without downloadable artifacts
does not unblock implementation.

## Update Log

### 2026-08-03

- Created this integration plan.
- NVIDIA project page still says `Code (coming soon)`.
- FastGen `main` contains no PDD implementation and had no commit after
  2026-07-24.
- Hugging Face reports zero linked models, datasets, or Spaces.
- FastGen issue #39 requests future checkpoint hosting but has no response.
- No upstream ComfyUI PDD support was found.

## References

- NVIDIA project: https://research.nvidia.com/labs/genair/pdd/
- Paper: https://arxiv.org/abs/2607.26004
- FastGen: https://github.com/NVlabs/FastGen
- Checkpoint request: https://github.com/NVlabs/FastGen/issues/39
- Hugging Face paper page: https://huggingface.co/papers/2607.26004
- Closed FastGen LTX2 PR: https://github.com/NVlabs/FastGen/pull/8
- Upstream ComfyUI: https://github.com/Comfy-Org/ComfyUI
