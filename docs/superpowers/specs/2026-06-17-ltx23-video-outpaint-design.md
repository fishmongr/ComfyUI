# LTX-2.3 Video Outpaint (IC-LoRA) — Design Spec

**Date:** 2026-06-17
**Status:** Approved (design), implementation in progress
**Author:** Mark Ledford + Claude (Opus 4.8)
**Target worker version:** 1.0.121 (build prepped, **not** published to Docker Hub until tested & confirmed)

## 1. Goal

Add **LTX-2.3 22B video outpainting** ("expand any video") to the Sogni ComfyUI worker
using the `oumoumad/LTX-2.3-22b-IC-LoRA-Outpaint` IC-LoRA as the default outpaint LoRA.
The feature must be fully automated, bug-free, and **as flexible as the KJNode/RuneXX
reference workflow** (arbitrary expand direction/amount). Reference implementations:

- `oumoumad/LTX-2.3-22b-IC-LoRA-Outpaint` → `outpaint_LTX-IC.json` (author's own, fp8)
- `RuneXX/LTX-2.3-Workflows` → `V2V_Expand_Any_Video_IC-Lora-Outpaint.json` (GGUF+fp8, NAG, super-res)

Outpaint nodes ship with the **already-installed** `Lightricks/ComfyUI-LTXVideo`
(`LTXICLoRALoaderModelOnly`, `LTXAddVideoICLoRAGuide`). No Kijai *wrapper* is required.

## 2. Decisions (from brainstorming)

| Decision | Choice |
|---|---|
| Input modality | **Video-to-video** outpaint (not image) |
| Product surface | **Control-variant** `outpaint` under existing `ltx23-22b-fp8_v2v_distilled` / `_dev` (no new model id) |
| Quality tiers | **Distilled + Dev** (both, matching existing canny/depth/pose pattern) |
| Framing UX | **Target dims + optional top-left anchor** (auto-center default) |
| Optimizations (NAG / `euler_ancestral_cfg_pp` / `ModelSamplingSD3` shift) | **A/B on popos**, keep only if they beat our proven v2v defaults |
| Dark-scene gamma fix | Land via installed node if available; else a small local `custom_nodes` node; else documented follow-up. Default **OFF** |
| Docker publish | Prep 1.0.121, **do not publish** until visually confirmed |

## 3. Mechanic

The outpaint IC-LoRA uses **pure-black RGB(0,0,0) pixels as a sentinel** for "generate here."
The source video is composited into a larger canvas; new regions are filled solid black.
There is **no mask channel and no preprocessor** — the geometry of the black region *is* the
control signal. This reuses our existing v2v IC-LoRA skeleton (closest base: `v2v_detailer.json`,
which already feeds reference frames straight to `LTXAddVideoICLoRAGuide` with no structural
extraction).

## 4. Workflow JSON deltas (vs `workflows/ltx23/v2v_detailer.json`)

Base skeleton (unchanged): node `11` UNETLoader, `10` LTXAVTextEncoderLoader, `20/21`
CLIPTextEncode, `12` video VAE, `14` audio VAE, `16/16a/16b/16s/16p` video load→frames→scale→
preprocess, `24` EmptyLTXVLatentVideo, `32` LTXVConditioning, `25` LTXAddVideoICLoRAGuide,
`34/35` audio-latent concat, `31/40/41/42/43` Stage-1 sampler, `36`/`76/81/84/83`/`66/67/73/75/82`
Stage-2 2× upscale + sampler, `80/50` decode, `16vs/16vc` audio, `60` CreateVideo, `70` SaveVideo.

Outpaint changes:

1. **`11a LTXICLoRALoaderModelOnly`** → `lora_name = "ltx-2.3-22b-ic-lora-outpaint.safetensors"`, `strength_model = 1.0`. `_meta.title = "Outpaint IC-LoRA"`.
2. **New `ImagePadKJ`** (KJNodes) between scaled source frames and `25.image`: black pad (`pad_color = '0,0,0'`, mode `color`), pads to the target canvas. Followed by a `/32` snap (`ResizeImageMaskNode` "scale to multiple" 32) so padded dims satisfy the LTX latent constraint.
3. **New `GetImageSize` + `ComfyMathExpression`** (both installed): read scaled-source size (`sw,sh`) and compute pads from target `(W,H)` + anchor `(ax,ay)`:
   - `pad_left = ax>=0 ? ax : (W - sw)//2`
   - `pad_top  = ay>=0 ? ay : (H - sh)//2`
   - `pad_right = W - sw - pad_left`
   - `pad_bottom = H - sh - pad_top`
   - These feed `ImagePadKJ`. **Fallback** if `ImagePadKJ` int inputs cannot be link-driven: the worker computes the four pads from probed source dims and injects literals via manifest param paths.
4. **`24 EmptyLTXVLatentVideo`** width/height = **target canvas dims** (`W,H`), not source dims. Must equal the padded image dims.
5. **New `LTXVImgToVideoConditionOnly`** (strength ≈ `0.7`) anchoring the kept (non-black) pixels so only the black region is generated. Wired per the oumoumad reference graph.
6. Everything downstream of `25` (sampler, Stage-2 2× upscale, decode, audio, SaveVideo) is **unchanged**.

**Distilled** (`v2v_outpaint.json`): fp8 distilled transformer, 8-step ManualSigmas
`1.0,0.99375,0.9875,0.98125,0.975,0.909375,0.725,0.421875,0.0`, cfg `1.0`, IC-LoRA `1.0`,
default `960×544×121`, 24 GB. **Dev** (`v2v_outpaint_dev.json`): dev transformer + existing
`ltx23-22b-fp8_distilled_lora` dep, 30 steps, cfg ≈ `3.0`, 32 GB.

Authoring grafts the outpaint front-end from `/tmp/outpaint_LTX-IC.json` and
`/tmp/runexx_outpaint.json`, reconciled to our node-ID convention. NAG /
`euler_ancestral_cfg_pp` / `ModelSamplingSD3 shift=13` are added **only if** A/B testing on
popos shows they improve the cfg=1 distilled output vs our current v2v defaults.

## 5. ComfyUI repo changes

- `workflows/ltx23/v2v_outpaint.json` (distilled), `workflows/ltx23/v2v_outpaint_dev.json` (dev)
- `workflows/ltx23/manifest.json`: 2 template entries — `id: ltx23-v2v-outpaint` /
  `ltx23-dev-v2v-outpaint`, `workflowId: ltx23-22b-fp8_v2v_distilled` / `_dev`,
  `variant: "outpaint"`, `isDefault: false`, `metadata.controlNetType: "outpaint"`,
  `requiresCustomNodes: ["ComfyUI-LTXVideo","ComfyUI-KJNodes"]`, new params
  `outpaintAnchorX` / `outpaintAnchorY` (limits: min `-1`, default `-1` = auto-center) mapped to
  the pad-math nodes (or `ImagePadKJ` if literal injection). Reuse existing
  `width/height/frames/steps/cfg/strength/seed/...` param mappings.
- `scripts/download_models.py`: new group
  ```python
  "ltx23-ic-lora-outpaint": [{
      "name": "LTX-2.3 IC-LoRA Outpaint",
      "repo": "oumoumad/LTX-2.3-22b-IC-LoRA-Outpaint",
      "filename": "ltx-2.3-22b-ic-lora-outpaint.safetensors",
      "local_path": "models/loras/ltx-2.3-22b-ic-lora-outpaint.safetensors",
      "size": "1.31 GB",
      "size_bytes": 1310000000,  # confirm exact on popos
  }],
  ```
  Add `ltx23-ic-lora-outpaint` to the `ltx23-v2v`, `ltx23-dev-v2v`, `ltx23-all`, `ltx23-dev-all`
  WORKFLOW_MODELS groups.
- `scripts/sync_models_to_r2.sh`: `sync_ltx23_ic_lora_outpaint()` (syncs
  `models/loras/ltx-2.3-22b-ic-lora-outpaint.safetensors`), `--ltx23-ic-lora-outpaint` CLI flag,
  add to `--all`, update usage text.

## 6. Cross-repo changes

**worker (`worker/`, own git):**
- `src/jobRunner.ts` (~L807): add `'outpaint'` to the v2v controlNetType allow-list.
- `src/eta.ts`: no new IDs (reuses `_v2v_distilled` / `_v2v_dev`); update the variant comment.
- `package.json`: `1.0.120` → `1.0.121`.
- Confirm Docker image installs the outpaint-required nodes (it already clones
  `ComfyUI-LTXVideo`, `ComfyUI-KJNodes`). If the gamma-fix needs a local node, add to
  `custom_nodes/*.py`.

**sogni-api** (`src/data/comfy-worker-config.json`):
- New dependency group `ltx23-22b-fp8_ic-lora-outpaint` (the LoRA file, CDN URL, bytes, sha256).
- Append it to the `ltx23-22b-fp8_v2v_distilled` and `ltx23-22b-fp8_v2v_dev` dependency arrays.

**sogni-socket** (`data/modelTiers.json`):
- Add `"outpaint"` to the `controlNetType` arrays of `ltx23-22b-fp8_v2v_distilled` and `_dev`.
- No `appModel.js` change (same model ids).

**sogni-client** (`examples/workflow_video_to_video.mjs`):
- Accept `--control-type outpaint` plus `--target-width` / `--target-height` and optional
  `--anchor-x` / `--anchor-y`; pass via `controlNet.name = 'outpaint'` and the
  target/anchor params.

## 7. Execution plan

1. **Mac:** author + self-validate the 2 JSONs, manifest, download script, sync script. Lint JSON. Commit.
2. **Mac:** push to `master`.
3. **popos:** `git pull`; `python scripts/download_models.py --group ltx23-ic-lora-outpaint`
   (confirm exact size/sha); `bash scripts/sync_models_to_r2.sh --ltx23-ic-lora-outpaint`.
4. **popos:** launch ComfyUI + worker; resolve `ImagePadKJ` linked-int question; run real
   generations and A/B the optimizations.
5. **popos tests (download MP4s locally for review):**
   - square video → 9:16 (auto-center **and** anchor-top)
   - 9:16 → 16:9
   - 16:9 → 9:16
   Source test clips cropped from existing sample assets.
6. **Wire** sogni-api / sogni-socket / sogni-client; end-to-end smoke test through the worker.
7. **Bump** worker to 1.0.121 and prep the Docker build. **Do not publish** until visually confirmed.

## 8. Acceptance criteria

- `ltx23-v2v-outpaint` and `ltx23-dev-v2v-outpaint` resolve, download deps, and run on popos.
- square→9:16, 9:16→16:9, 16:9→9:16 produce coherent expanded video; black regions are filled
  with content consistent with the source and prompt; the kept region is preserved.
- Optional top-left anchor positions the source correctly (e.g., square pinned to top of a 9:16).
- Worker reports 1.0.121; no Docker Hub publish until sign-off.
- LTX-2 Community License noted for commercial-use awareness.

## 9. Risks

- `ImagePadKJ` linked-int support → graph-dynamic vs worker-computed pads (resolved on popos).
- NAG/cfg_pp/shift divergence from proven defaults → gated on A/B evidence.
- Gamma dark-scene fix node gap (`mtb`/Crystools absent) → fallback above.
- Source-aspect placement/scale policy edge cases (very small source in large canvas → mostly generated).
- Need real square/9:16/16:9 source videos on popos.

## 10. VALIDATION FINDINGS (2026-06-17, empirical + research) — READ THIS

This is the hard-won truth from extensive testing on popos. The fallback recipe below works.

### Validated production recipe (community oumoumad LoRA)
1. **Generate raw outpaint** with **cfg=4 on Stage 1 only** (CFGGuider node 42 = 4; node 82 stays 1).
   - cfg=1 (distilled default) **ignores the text prompt** → bland gray margins on plain/tight scenes.
   - cfg>1 is REQUIRED for prompt-controlled margins. cfg=3 works but cfg=4 is more reliable.
   - **NAG is NOT a substitute** — it is Normalized Attention *Negative* Guidance (arXiv 2505.21179);
     it cannot give positive-prompt control. Confirmed by paper title + LTX2_NAG node math + official JSON.
   - **Stage-1-only CFG is valid** (Stage 2 is a partial-denoise refine from sigma ~0.9 that preserves
     Stage-1 structure). Keeps the expensive upscaled Stage-2 at cfg=1 → ~1.6x cost (not 2x) and dodges OOM.
2. **Prompt: describe ONLY the new margin region** (e.g. 'warm beige studio backdrop'), NOT the full scene/subject. Full-scene prompts cause duplication/instability (Lightricks IC-LoRA guidance + verified 2-seed test); can run prompt-free. THIS was the cause of the earlier gray/unstable margins, not seed variance.
3. **Composite the source back** over the kept region → `scripts/ltx23_outpaint_composite.py` (ffmpeg,
   linear-alpha feather on seam edges only, clamps to generated frame count). The kept region is otherwise
   reconstructed/drifts — the IC-LoRA guide does NOT lock the output latent.

### Cost / pricing
Outpaint needs cfg>1 → ~1.5-2x a cfg=1 v2v pass. Do NOT price like the cfg=1 control LoRAs.
Update `worker/src/eta.ts`. cfg limit must allow >2 (shared v2v tier currently caps at 2 → needs raising
or a dedicated outpaint tier).

### In-graph composite vs ffmpeg
The committed in-graph `ImageCompositeMasked` adds a faint seam halo (ComfyUI compositing quirk). The ffmpeg
`ltx23_outpaint_composite.py` is clean (same-seed A/B + pixel diff confirmed). Production composite = ffmpeg
worker post-step (unwritten) OR adopt the official `LTXVLaplacianPyramidBlend` (needs LTXVideo node bump).

### OFFICIAL Lightricks alternative (audited 2026-06-17 — released same day)
- `Lightricks/LTX-2.3-22b-IC-LoRA-In-Outpainting` (LoRA `...0.9.safetensors`) + official two-stage workflow
  `LTX-2.3_ICLoRA_Outpaint_Two_Stage_Distilled.json` — combined IN+OUT painting, mask-based.
- **The LoRA repo is GATED** (request access on HF; our token is not authorized).
- Official pipeline = `ImagePadForOutpaintTargetSize` + `LTXVInpaintPreprocess` (mask) + I2V anchor
  (`LTXVImgToVideoConditionOnly` 0.7/1.0) + **`LTXVLaplacianPyramidBlend`** composite-back (vindicates our
  composite approach) + `LTXAddVideoICLoRAGuideAdvanced`, cfg=1 both stages, `euler_ancestral_cfg_pp`→`euler_cfg_pp`.
- Needs: Docker `ComfyUI-LTXVideo` pin bump to the 2026-06-17 commit (our image lacks
  `LTXVLaplacianPyramidBlend` + `LTXVSetAudioRefTokens` + cfg_pp samplers), the gated LoRA + `distilled-lora-384-1.1`
  (also not on public HF), and possibly the full `ltx-2.3-22b-dev.safetensors` checkpoint.
- Plan: adopt official once HF access granted; prune the community LoRA if it wins for both in+out.
