# BFS Best Face Swap V3 — Integration Plan

## Overview

BFS V3 is a LoRA-based face/head swap for LTX-2.3 video generation. It uses a "persistent template" approach where a reference face is embedded in a green chroma-key strip on every frame of the guide video, providing strong identity conditioning throughout generation.

**Status:** Deferred (2026-03-26). Two blockers need resolution before implementation.

## Blockers

### 1. UNET Model Mismatch

BFS V3 was trained on Kijai's `ltx-2.3-22b-distilled_transformer_only_fp8_input_scaled_v3.safetensors` (25 GB), not our current `ltx-2.3-22b-distilled_transformer_only_fp8_scaled.safetensors` (21.86 GB). These are different FP8 quantization approaches:

- `fp8_scaled` (ours): static weight scales, NOT set to run FP8 matmuls
- `fp8_input_scaled_v3` (BFS needs): activation scaling included, runs FP8 matmuls on RTX 40xx+, keeps blocks 0-1 and 46-47 in bf16, fixes audio input artifacts

**Options:**
- **A) Add v3 as separate download** (~25 GB extra per worker). BFS workflows use it; other workflows keep current model.
- **B) Test with our existing model first.** May work, may degrade. Quick to try.
- **C) Switch ALL LTX-2.3 to `input_scaled_v3`.** Kijai recommends it. Better audio quality across the board. But requires re-downloading 25 GB on every worker and re-testing all workflows.

**Recommendation:** Option C. The v3 model is strictly better (fixes audio artifacts, better calibrated). Do the model upgrade as a separate task, then BFS integration becomes straightforward.

### 2. GPL-3.0 License on ComfyUI-BFSNodes

The 3 custom nodes (`ReservedRegionFrameComposer`, `FrameRangedFaceLoader`, `FaceSequenceBatch`) are GPL-3.0. The nodes are simple Python (torch/numpy/Pillow only) and run server-side in the worker Docker container.

**Options:**
- Accept GPL-3.0 for server-side worker usage (not distributed to users)
- Rewrite the ~400 lines of node code under a permissive license (the algorithm is straightforward: resize video, create green strip, place face image)
- Contact author (Alissonerdx) about dual licensing

## Model Files Needed

| File | Source | Size | Already Have? |
|------|--------|------|---------------|
| `head_swap_v3_rank_64.safetensors` | `Alissonerdx/BFS-Best-Face-Swap-Video` ltx-2.3/ | 624 MB | No |
| `head_swap_v3_rank_adaptive_fro_098.safetensors` | Same repo, ltx-2.3/ | 1.27 GB | No |
| `ltx-2.3-22b-distilled_transformer_only_fp8_input_scaled_v3.safetensors` | `Kijai/LTX2.3_comfy` | 25 GB | No (blocker #1) |
| `ltx-2.3-22b-distilled-lora-dynamic_fro09_avg_rank_105_bf16.safetensors` | `Kijai/LTX2.3_comfy` | 2.47 GB | Yes |
| `gemma_3_12B_it_fp4_mixed.safetensors` | `Comfy-Org/ltx-2` | 6.5 GB | Yes |
| `ltx-2.3_text_projection_bf16.safetensors` | `Kijai/LTX2.3_comfy` | 2.31 GB | Yes |
| `LTX23_video_vae_bf16.safetensors` | `Kijai/LTX2.3_comfy` | 1.45 GB | Yes |
| `LTX23_audio_vae_bf16.safetensors` | `Kijai/LTX2.3_comfy` | 365 MB | Yes |
| `ltx-2.3-spatial-upscaler-x2-1.1.safetensors` | `Lightricks/LTX-2.3` | 996 MB | Yes |

**New downloads:** ~1.9 GB (2 BFS LoRAs) if model blocker resolved, or ~26.9 GB if v3 UNET also needed.

## How BFS V3 Works

1. User provides: reference face image + guide/performance video + structured prompt
2. `ReservedRegionFrameComposer` creates composite: video content shrunk to fit, 256px green chroma strip on left side with reference face on EVERY frame
3. Composite is VAE-encoded and used as guide conditioning via `LTXVAddGuideMulti`
4. Model generates with 2 stacked BFS LoRAs (rank_64 @ strength 0.8 + rank_adaptive @ strength 1.0) plus the distilled LoRA
5. `LTXVCropGuides` removes the strip region from output
6. Result: video with the guide's motion/performance but the reference face's identity

## Prompt Format (Required)

```
head_swap:

FACE:
[objective identity description: gender, ethnicity, skin tone, age, head shape, hair, eyes, facial hair, distinctive traits]

ACTION:
[performance description: clothing, body position, movement, environment — describe performer as "a person", NO face/hair details from guide video]
```

The original workflow uses Ollama (qwen3.5:9b) for automatic prompt generation from the composite video. For our worker, we'd use manual prompts from job params.

## Workflow Architecture

```
LoadImage (face) ─────────────────────────────────┐
                                                   ▼
VHS_LoadVideo (body) → ImageResize → ReservedRegionFrameComposer
                                                   │
                                                   ▼ composite frames
UNETLoader ──→ DistilledLoRA ──→ BFS_rank64 ──→ BFS_rank_adaptive
                                                   │
CLIPTextEncode (structured prompt)                 │
                                                   ▼
VAEEncode(composite) → LTXVAddGuideMulti → CFGGuider → SamplerCustomAdvanced
                                                              │
                                                              ▼
LTXVCropGuides → VAEDecode → CreateVideo → SaveVideo
```

**Generation params:** 1024x1024, 24fps, 8 steps, CFG 1.0, euler_ancestral_cfg_pp, bong_tangent scheduler

## Custom Node Dependencies

| Node Pack | Nodes Used | Required? | License |
|-----------|-----------|-----------|---------|
| **ComfyUI-BFSNodes** | ReservedRegionFrameComposer, FrameRangedFaceLoader, FaceSequenceBatch | Yes | GPL-3.0 |
| **ComfyUI-LTXVideo** | LTXVAddGuideMulti, LTXVCropGuides, etc. | Yes | Already installed |
| **ComfyUI-KJNodes** | ImageResizeKJv2, VAELoaderKJ | Yes | Already installed |
| **VideoHelperSuite** | VHS_LoadVideo | Maybe (can use native LoadVideo instead) | MIT |
| **ComfyUI-Ollama-Describer** | OllamaVideoDescriber | No (manual prompts instead) | — |

## Implementation Steps

### Prerequisites
- [ ] Resolve blocker #1: upgrade to `fp8_input_scaled_v3` UNET or test with current model
- [ ] Resolve blocker #2: GPL-3.0 license decision

### ComfyUI Repo
- [ ] Add `bfs-v3` model group to `scripts/download_models.py` (2 LoRA files)
- [ ] Add sync function to `scripts/sync_models_to_r2.sh`
- [ ] Install ComfyUI-BFSNodes in Docker build (`Dockerfile.wan-worker`)
- [ ] Create `workflows/ltx23/v2v_faceswap.json` (simplified from 126-node original to ~35 nodes)
- [ ] Add manifest entry in `workflows/ltx23/manifest.json` with:
  - Assets: `referenceImage` (face photo), `referenceVideo` (body/performance video)
  - Parameters: `positivePrompt` (structured), `negativePrompt`, `width`, `height`, `frames`, `seed`, `steps`, `fps`, `bfsStrength` (LoRA strength, default 0.8)
- [ ] Add `identityGuidanceScale` and `bfsStrength` to `worker/src/types.ts`
- [ ] Add ETA config to `worker/src/eta.ts`
- [ ] Builder.ts: may need face-swap-specific handling (structured prompt enforcement, composite resolution logic)

### sogni-api Repo
- [ ] Add download entries for both BFS LoRAs to `comfy-worker-config.json`
- [ ] Add `workflowDependencies` entry for the faceswap workflow
- [ ] Download models, sync to R2, calculate SHA256 hashes

### sogni-socket Repo
- [ ] Add `ltx23-22b-fp8_faceswap_distilled` to `modelTiers.json` with:
  - `bfsStrength` parameter (0.3-1.0, default 0.8)
  - Benchmark timing
- [ ] Register in `appModel.js` (MODELS_WITH_VIDEO_LTX2_SIZES, ltx23ModelIds, models.push)
- [ ] Add to `LTX23_MODEL_IDS` in `jobsController.js`
- [ ] Update `comfyWorkerPayload.js` to handle face swap assets (referenceImage + referenceVideo)

### sogni-client Repo
- [ ] Add faceswap workflow type to SDK types
- [ ] Add `bfsStrength` parameter
- [ ] Ensure structured prompt format is documented/enforced

## Key Differences from Other v2v Workflows

| Aspect | IC-LoRA Union Control v2v | BFS V3 Face Swap |
|--------|--------------------------|-------------------|
| Purpose | Style/motion transfer | Face identity replacement |
| Control signal | Canny edges / depth / pose | Chroma-key face strip |
| LoRA count | 1 (Union Control) | 2 (rank_64 + rank_adaptive) |
| Preprocessing | CannyEdgePreprocessor etc. | ReservedRegionFrameComposer |
| Resolution | Any (ref0.5 downscale) | 1024x1024 (fixed for strip layout) |
| Prompt format | Free-form | Structured `head_swap: FACE: ... ACTION: ...` |
| Assets | referenceVideo only | referenceImage (face) + referenceVideo (body) |
| Custom nodes | ComfyUI-LTXVideo | ComfyUI-BFSNodes (GPL-3.0) |

## References

- HuggingFace: https://huggingface.co/Alissonerdx/BFS-Best-Face-Swap-Video
- BFS Nodes: https://github.com/alisson-anjos/ComfyUI-BFSNodes
- Official workflow: https://huggingface.co/Alissonerdx/BFS-Best-Face-Swap-Video/blob/main/workflows/workflow_ltx2_head_swap_drag_and_drop_v3.0.json
- Kijai fp8_input_scaled_v3: https://huggingface.co/Kijai/LTX2.3_comfy/tree/main/diffusion_models
- CivitAI: https://civitai.com/models/2027766/bfs-best-face-swap
