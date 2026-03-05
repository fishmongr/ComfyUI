# LTX-2 V2V Pose Control — Research & Decision Notes

Last updated: 2026-02-28

## Overview

This document captures research findings, architectural decisions, and community/official guidance
for the LTX-2 V2V pose control workflows (`v2v_pose.json` and `v2v_pose_distilled.json`).

---

## Official Lightricks Reference Template

**Source**: [`LTX-2_ICLoRA_All_Distilled.json`](https://github.com/Lightricks/ComfyUI-LTXVideo/blob/master/example_workflows/LTX-2_ICLoRA_All_Distilled.json)

This is the official Lightricks example workflow for all IC-LoRA control types (Canny, Depth, Pose).
It uses subgraph-based group nodes with a boolean switch to select ONE control mode at a time.

### Key Configuration (Pose section)

| Parameter | Value |
|---|---|
| Base model | `ltx-2-19b-distilled.safetensors` (full distilled checkpoint via `LowVRAMCheckpointLoader`) |
| Pose LoRA | `ltx-2-19b-ic-lora-pose-control.safetensors` at strength 1.0 |
| Detailer LoRA | **Not used** |
| Separate distilled LoRA | **Not used** (built into checkpoint) |
| Guidance | `BasicGuider` (positive only, no CFG/negative prompt) |
| Stage 1 sampler | `euler` |
| Stage 2 sampler | `euler` |
| Stage 1 sigmas | ManualSigmas: `1., 0.99375, 0.9875, 0.98125, 0.975, 0.909375, 0.725, 0.421875, 0.0` (8 steps) |
| Stage 2 sigmas | ManualSigmas: `0.909375, 0.725, 0.421875, 0.0` (3 steps) |
| LTXVPreprocess | **Not present** (no img_compression) |
| Base resolution | 768x512 |
| Upscale resolution | 1920x1088 (2x via LTXVLatentUpsampler) |
| VAE decode | `LTXVSpatioTemporalTiledVAEDecode` |
| DWPreprocessor | Same as ours: `detect_hand=enable, detect_body=enable, detect_face=enable, resolution=512` |
| Prompt enhancer | `LTXVGemmaEnhancePrompt` with pose-specific system prompt |

### Official Sigma Values (from LTX-2 source code `constants.py`)

```python
DISTILLED_SIGMA_VALUES = [1.0, 0.99375, 0.9875, 0.98125, 0.975, 0.909375, 0.725, 0.421875, 0.0]
STAGE_2_DISTILLED_SIGMA_VALUES = [0.909375, 0.725, 0.421875, 0.0]
DEFAULT_IMAGE_CRF = 33  # Used in I2V workflows, NOT in IC-LoRA workflows
```

---

## Community Reference: RuneXX / Kijai-endorsed Workflow

**Source**: [RuneXX/LTX-2-Workflows on HuggingFace](https://huggingface.co/RuneXX/LTX-2-Workflows)
(linked from [Kijai's Discussion #46](https://huggingface.co/Kijai/LTXV2_comfy/discussions/46))

Located at `older_comfy_pre_feb2026/LTX-2 - I2V IC-Control (pose).json`

### Key Configuration

| Parameter | Value |
|---|---|
| Base model | `ltx-2-19b-dev_Q8_0.gguf` (via UnetLoaderGGUF) |
| Pose LoRA | `ltx-2-19b-ic-lora-pose-control.safetensors` at strength 1.0 |
| Detailer LoRA | `ltxv-098-ic-lora-detailer-comfyui.safetensors` at strength **0.6** (ON) |
| Distilled LoRA | Strength 0.6 |
| DWPreprocessor | `detect_hand=enable, detect_body=enable, **detect_face=disable**` |
| Sampler | `euler_ancestral` |
| Stage 2 sigmas | `0.909375, 0.725, 0.421875, 0.0` |
| CFG | 1.0 |
| Resolution | 704x1280 |
| Frames | 241 (5 seconds at 24fps) |

**Notable**: This community workflow disables face detection in DWPose and uses the detailer at 0.6
(contradicting official docs but representing actual community practice).

---

## Our Workflow vs References

### Differences from Official Lightricks Template

| Aspect | Our v2v_pose_distilled | Official Lightricks |
|---|---|---|
| Base model | `ltx-2-19b-dev-fp8` + separate distilled LoRA | `ltx-2-19b-distilled` (full checkpoint) |
| Detailer LoRA | `ic-lora-detailer` at 0.6 | **None** |
| LTXVPreprocess | img_compression=23 | **Not present** |
| Stage 1 schedule | LTXVScheduler (8 steps) | ManualSigmas (8 steps, hand-tuned values) |
| Guidance | CFGGuider cfg=1.0 + negative prompt | BasicGuider (no negative) |
| DWPose face detect | ~~enable~~ → **disable** (changed 2026-02-28) | enable |
| VAE decode | VAEDecodeTiled | LTXVSpatioTemporalTiledVAEDecode |

**Note**: CFGGuider with cfg=1.0 is mathematically equivalent to BasicGuider — the negative prompt
has zero effect when cfg=1.0. So this is not a real difference for the distilled workflow.

### Differences from Community (RuneXX/Kijai) Workflow

Our workflow is actually closer to the community workflow than the official template:
- Both use dev model + separate distilled LoRA
- Both use detailer LoRA at 0.6
- Both use DWPose (we now match their face=disable setting)
- Main difference: community uses euler_ancestral, we use euler

---

## Detailer LoRA: Official vs Community Guidance

### Official Lightricks Position: Do NOT combine IC-LoRAs

Multiple official sources consistently say this:

- **docs.ltx.video IC-LoRA guide**: "Best used one control type at a time"
- **docs.ltx.video LoRA guide**: "Avoid mixing multiple IC-LoRA control types"
- **LTX blog**: "Running multiple IC-LoRA modes simultaneously will cause VRAM issues.
  Choose the mode that best fits your control needs and mute the other two groups."
- **CivitAI Detailer page**: "apply only one detail enhancement LoRA at a time"
- **Official ComfyUI workflow**: Uses boolean switch between modes, never combined

The docs do permit combining an IC-LoRA with a standard effect LoRA:
"Combine them (IC-LoRA 1.0 + effect LoRA 0.5-0.8)"
But the detailer IS an IC-LoRA, not a standard effect LoRA.

### Community Practice: Many DO combine them

- RuneXX/Kijai workflow uses Pose(1.0) + Detailer(0.6) together
- DeepWiki states: "Both LoRAs work cooperatively — pose defines motion while detailer
  improves appearance without disrupting movement"
- Phr00t/LTX2-Rapid-Merges: pre-merged models with detailer baked in at 0.4-0.5
- HuggingFace discussion (Kijai): "The LTX2 detailer Lora can help with quality but it
  can also make the anime style worse. Either don't use it or only use it on first sampler."

### History in Our Workflow

The detailer LoRA was NOT in the original pose workflow:
- **2026-01-27** (commit `a3fa8ee1`): v2v_pose.json created with only Pose + Distilled LoRAs
- **2026-02-15** (commit `2a5f8e05`): Detailer LoRA added at 0.6 to ALL v2v control workflows
  (canny, depth, pose) as a quality enhancement layer

### Current Decision (2026-02-28)

Keeping the detailer LoRA at 0.6 for now. The community workflow we're closest to also uses it.
If facial fidelity issues persist after the DWPose face detection fix, removing the detailer
is the next thing to try.

---

## DWPose Face Detection

### The Problem

With `detect_face: "enable"`, DWPose extracts face keypoints from the driving video's skeleton.
The model then tries to reshape the output face to match those keypoints, overriding the reference
image's facial features. This causes facial feature drift.

### The Fix (Applied 2026-02-28)

Changed `detect_face` from `"enable"` to `"disable"` in both `v2v_pose.json` and
`v2v_pose_distilled.json` (node `14c` DWPreprocessor).

This matches the RuneXX/Kijai community workflow which also disables face detection.

**Source**: Kijai's HuggingFace Discussion #46 tip:
> "Disable face detection in the pose skeleton if experiencing face distortion"

### Known DWPose Limitations

- Internal pose estimator resolution is fixed at 384x288 regardless of the node's `resolution` param
- Frame-to-frame jitter is a known issue — no temporal smoothing is applied
- The `resolution` parameter only affects output image size, not detection accuracy

---

## LTXVPreprocess (img_compression)

### What It Does

Applies an H.264 CRF round-trip to the reference image, intentionally degrading it to simulate
video compression artifacts. The theory is that the model was trained on compressed video frames,
so a too-clean image may cause static/frozen output.

### Official Guidance

- `DEFAULT_IMAGE_CRF = 33` in the LTX-2 source code
- Used in standard **Image-to-Video** workflows
- **NOT present in any official IC-LoRA workflow** — IC-LoRA workflows use video reference frames
  (which already have compression artifacts), not pristine still images

### Our History

- Originally: img_compression=33 (matched DEFAULT_IMAGE_CRF)
- Changed to: img_compression=23 (2026-02-28, lower CRF = better quality)
- **Potential further optimization**: Set to 0 (bypass) or remove the node entirely,
  since the official IC-LoRA workflow doesn't use it at all

---

## Stage 1 Sigma Schedule

### Current: LTXVScheduler

Our distilled workflow uses `LTXVScheduler` with 8 steps, which computes its own sigma values
dynamically. The generated values may differ from the official hand-tuned values.

### Official: ManualSigmas

The official Lightricks template and the LTX-2 source code both use:
```
Stage 1: 1., 0.99375, 0.9875, 0.98125, 0.975, 0.909375, 0.725, 0.421875, 0.0
Stage 2: 0.909375, 0.725, 0.421875, 0.0
```

Our Stage 2 already uses ManualSigmas with the correct values.
Stage 1 could be switched to ManualSigmas for exact match.

---

## Sampler Recommendations

| Source | Stage 1 | Stage 2 |
|---|---|---|
| Official Lightricks | euler | euler |
| RuneXX/Kijai community | euler_ancestral | (same sigmas) |
| Our workflow | euler | euler |
| Our other LTX-2 workflows (i2v, ia2v) | euler | gradient_estimation |

**Note on gradient_estimation**: Valid sampler in ComfyUI, used in 5 of our other LTX-2 workflows
and 3 official Lightricks blueprints. Specifically designed for distilled models. However, the
official `ICLoRA_All_Distilled` template uses euler for both stages.

---

## Other Useful References

### Official Documentation
- [IC-LoRA Usage Guide](https://docs.ltx.video/open-source-model/usage-guides/ic-lo-ra)
- [LoRA Documentation](https://docs.ltx.video/open-source-model/usage-guides/lo-ra)
- [Image-to-Video Guide](https://docs.ltx.video/open-source-model/usage-guides/image-to-video)
- [How to Use IC-LoRA in LTX-2 (Blog)](https://ltx.io/model/model-blog/how-to-use-ic-lora-in-ltx-2)

### GitHub
- [Lightricks/ComfyUI-LTXVideo](https://github.com/Lightricks/ComfyUI-LTXVideo) — Official ComfyUI nodes + example workflows
- [Lightricks/LTX-2](https://github.com/Lightricks/LTX-2) — Model source code (constants.py has sigma values)
- [kijai/ComfyUI-KJNodes](https://github.com/kijai/ComfyUI-KJNodes) — Kijai's custom nodes (`nodes/ltxv_nodes.py`)
- [wildminder/awesome-ltx2](https://github.com/wildminder/awesome-ltx2) — Curated resource list

### HuggingFace
- [Kijai/LTXV2_comfy Discussion #46](https://huggingface.co/Kijai/LTXV2_comfy/discussions/46) — IC Pose control discussion
- [Kijai/LTXV2_comfy Discussion #39](https://huggingface.co/Kijai/LTXV2_comfy/discussions/39) — LoRA chaining advice
- [Kijai/LTXV2_comfy Discussion #6](https://huggingface.co/Kijai/LTXV2_comfy/discussions/6) — Sampler/quality discussion
- [Kijai/LTXV2_comfy Discussion #2](https://huggingface.co/Kijai/LTXV2_comfy/discussions/2) — LTXVPreprocess rationale
- [RuneXX/LTX-2-Workflows](https://huggingface.co/RuneXX/LTX-2-Workflows) — Community workflow collection
- [Phr00t/LTX2-Rapid-Merges](https://huggingface.co/Phr00t/LTX2-Rapid-Merges) — Pre-merged models with detailer

### Model Cards
- [LTX-2-19b-IC-LoRA-Pose-Control](https://huggingface.co/Lightricks/LTX-2-19b-IC-LoRA-Pose-Control)
- [LTX-2-19b-IC-LoRA-Detailer](https://huggingface.co/Lightricks/LTX-2-19b-IC-LoRA-Detailer)
- [LTX-2-19b-IC-LoRA-Union-Control](https://huggingface.co/Lightricks/LTX-2-19b-IC-LoRA-Union-Control) — Combined Canny+Depth+Pose in one LoRA

### CivitAI
- [LTX2 IC LORA DETAILER](https://civitai.com/models/2293339/ltx2-ic-lora-detailer)
- [LTX-2 Pose Control + Z_Turbo](https://civitai.com/models/2359515/ltx-2-pose-control-zturbo)
- [LTX-2 Pose Helper I2V (community LoRA)](https://civitai.com/models/2402694/ltx-2-lora-pose-helper-i2v)

### Community Guides
- [CrePal: LTX-2 Best Settings 2026](https://crepal.ai/blog/aivideo/blog-ltx-2-best-settings-comfyui-2026/)
- [Nomadoor: LTX-2 Basic Workflows](https://comfyui.nomadoor.net/en/basic-workflows/ltx-2/)
- [WaveSpeedAI: ComfyUI LTXVideo Extension](https://wavespeed.ai/blog/posts/blog-comfyui-ltxvideo-extension/)
- [DeepWiki: IC-LoRA Workflows](https://deepwiki.com/Lightricks/ComfyUI-LTXVideo/6.4-ic-lora-workflows)

---

## Potential Future Improvements (Not Yet Applied)

1. **Remove detailer LoRA** — If face fidelity is still poor after the DWPose fix, try removing
   the detailer LoRA entirely to match the official Lightricks template.

2. **Remove LTXVPreprocess** — Set img_compression=0 or remove node 15b entirely. Official
   IC-LoRA workflows don't use it.

3. **Switch Stage 1 to ManualSigmas** — Use the official hand-tuned sigma values instead of
   LTXVScheduler-computed values.

4. **Union IC-LoRA** — Lightricks released `ltx-2-19b-ic-lora-union-control-ref0.5.safetensors`
   which combines Canny+Depth+Pose in a single LoRA. Uses `reference_downscale_factor=2` (0.5x
   reference resolution). Requires nodes `LTXICLoRALoaderModelOnly` and `LTXAddVideoICLoRAGuide`.

5. **Prompt enhancer** — The official template uses `LTXVGemmaEnhancePrompt` with a pose-specific
   system prompt that instructs the model to never describe character motion (since motion comes
   from the pose skeleton). This could improve prompt quality.

6. **Two-pass detailing** — Instead of stacking detailer LoRA with pose, run a separate V2V
   Detailer pass on the output video. This follows the official workflow architecture.
