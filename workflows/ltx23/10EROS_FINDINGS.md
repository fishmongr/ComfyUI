# LTX2.3-10Eros v1.4 — Integration Research Findings

Compiled 2026-07 during integration planning. Sources: primary-artifact analysis (HF repos, raw workflow JSONs, safetensors header forensics) plus a 100-agent adversarial deep-research pass (18 sources fetched, 89 claims extracted, 25 verified by 3-vote adversarial panels, 18 confirmed / 7 refuted).

## 1. Model identity

- **Model**: [TenStrip/LTX2.3-10Eros](https://huggingface.co/TenStrip/LTX2.3-10Eros) — uncensored, i2v-only community finetune of LTX-2.3 22B (Sulphur-2 lineage; quant metadata shows `selective_base: ltx-2.3-22b-dev.safetensors`, i.e. built from the **dev** weights; DMD LoRA supplies few-step sampling).
- **Versioning**: v1 → v1.4. v1.3 = "complete redesign… significantly reduces ghost anatomy and subtitles". v1.4 = rebuilt from v1.3, "brings back explicit prompting and motion without anatomy redraw"; author calls it "set up to be trained on to fix it into a real base" and says it is "fully designed for use with the DMD lora". The author's canonical V5 workflow still pins v1.3-named weights; v1.4 + DMD recipe is the supported pairing.
- **Merge method**: layer-scaled merges of different steps (not a straight weight merge).
- **Prompting**: model has "very little self reasoning" — requires heavy directive prompting (first frame + all motion/evolution/audio explicitly commanded). The author's positive-prompt scaffold begins "Use the provided start image exactly as the first frame…". Author ships a long anti-subtitle/censor-artifact negative prompt.

## 2. Verified file inventory

| File | Size | Notes |
|---|---|---|
| `10Eros_v1.4_fp8mixed_learned.safetensors` | 27.16 GiB (29,161,842,398 B) | **Launch weights.** Full checkpoint minus TE (see §3) |
| `10Eros_v1.4_bf16.safetensors` | ~43 GB | Author-preferred quality reference |
| `INT8 diffusion_models/10Eros_v1.4_DMD_int8_convrot.safetensors` | 27.15 GiB | INT8 with baked DMD; "convrot" custom scheme; not pursued |
| `text_encoders/gemma-3-12b-it-ablit-norms-biproj-fp8mixed.safetensors` | 11.90 GiB (12,778,566,778 B) | **Required TE** (abliterated Gemma-3-12B) |
| `LTX2.3_DMD_reshaped_r256.safetensors` ([repo](https://huggingface.co/TenStrip/LTX2.3_DMD_Lora)) | 5.1 GB, rank 256 | **Required LoRA @1.0** — DMD distillation deltas extracted from JoyAI-Echo, reshaped for LTX-2.3; "no custom loading or sampling needed" |
| `JoyAI-Echo-content_r256.safetensors` ([repo](https://huggingface.co/TenStrip/LTX2.3_JoyAI_Lora_Extracted)) | 5.1 GB | NOT used in DMD config (see §6) |
| `ltx-2.3-spatial-upscaler-x2-1.1.safetensors` (Lightricks/LTX-2.3) | 996 MB | Already on our R2 (shared with base ltx23) |

### Header forensics of `10Eros_v1.4_fp8mixed_learned.safetensors` (parsed via HTTP range request)

| Key prefix | Tensors | Size | Dtypes |
|---|---|---|---|
| `model.diffusion_model` | 6,908 | **25.03 GB** | 1,232 F8_E4M3 + 1,232 F32 `weight_scale` + 1,232 U8 (outlier data) + 3,212 BF16 |
| `text_embedding_projection` | 4 | 2.31 GB | BF16 |
| `vae` (video) | 170 | 1.45 GB | BF16 |
| `vocoder` + `audio_vae` | 1,329 | 0.37 GB | BF16 |

- **No Gemma TE inside the checkpoint** — TE loads separately.
- Quant metadata: outlier-aware learned mixed precision (`reshape_max_scale: 100.0`, `outlier_n_top: 4`, `outlier_tail_damp: 0.61`, `selective_tendency: style`, reference `ltx-2.3-22b-dev.safetensors`, hi template `10Eros_v1.2_bf16.safetensors`).
- ⚠️ The `weight_scale` + U8 format is **NOT** the Kijai `fp8_scaled` convention our prod LTX-2.3 files use. The author's workflow loads it through stock `CheckpointLoaderSimple` on current upstream ComfyUI — **our fork's checkpoint-loading support for this format is the G1 fork-readiness gate** (backport path per runbook §12.12 if needed).

## 3. Author-canonical recipe (adversarially verified 3-0; verbatim in the V5 workflow AND the DMD LoRA README)

Source of truth: [`10Eros_10SNodes_I2V_Basic_DMD_V5.json`](https://huggingface.co/TenStrip/LTX2.3-10Eros_Workflows).

- Load: `CheckpointLoaderSimple` → fp8mixed ckpt (supplies DiT + video VAE + audio VAE + text projection). `LTXAVTextEncoderLoader` → [ablit Gemma, ckpt as `embeddings_connector`, "default"]. `LTXVAudioVAELoader` → ckpt.
- DMD LoRA @ **1.0** via `LoraLoaderModelOnly`.
- Stage 1: `euler_ancestral`, cfg 1, manual sigmas `1.000, 0.955, 0.893, 0.812, 0.715, 0.603, 0.482, 0.241, 0.121, 0.0` (9 steps).
- Stage 2 (after `ltx-2.3-spatial-upscaler-x2-1.1` 2x latent upscale): `euler_ancestral_cfg_pp`, cfg 1, sigmas `0.92, 0.725, 0.421875, 0.0`.
- Conditioning: strength **0.75 first pass / 1.0 upscale pass** (link-traced); `LTXVPreprocess` img_compression **35**. The author uses `LTXVImgToVideoInplaceKJ` (comfyui-kjnodes; present at our Docker pin 1fb3017) — verified by source comparison that for a single image at index 0 its math is byte-identical to core `LTXVImgToVideoInplace` (encode → replace leading latent frames → `noise_mask = 1 − strength`); the KJ variant only adds multi-image/index features plus a DynamicCombo API format requiring ComfyUI ≥0.8.1. **Our template uses the core node with the author's strengths** — author-exact math, no API-format fragility, prod manifest `inputs.strength` mapping preserved.
- 24 fps native; half-res stage 1 → 2x upscale (same architecture as our prod i2v.json).
- 10S custom nodes: optional only (FaceID/reference machinery ships **disabled**); the DMD path runs on stock ComfyUI-LTXVideo nodes.

**Recipe decision — SHIP DMD (confirmed by Mark, 2026-07-24).** A/B'd the author's non-DMD STG "quality path" (I2VBasic v4: per-step CFG 2.0→1.5 early, STG guidance blocks 14/19, JoyAI @0.6) against the DMD path at identical prompts/seed/dims. **Timing was a wash** (STG 75–80s vs DMD 75–90s hot — guidance passes confined to the first ~3 steps, so ~zero added cost). Decided on QUALITY: the DMD set was more consistent; **the STG set showed mid-clip content/scene drift** (guidance perturbation pushing the sample off its initial trajectory on the few-step schedule). This matches the author's own statement that v1.4 is "fully designed for use with the DMD lora." DMD also needs zero new Docker deps (STG requires the 10S node pack). Shipped templates already use DMD @1.0 — no change needed.

**Creator's hand-tune knobs** (Civitai, verified 2-1 — pre-authorized adjustments only if validation shows too-static motion or identity drift): img_compression 15–20 ("as low as it will go until it just stops animating") with conditioning strength 1.0; DMD strengths 0.9 (s1) / 0.7 (s2); ~13 first-pass steps.

## 4. Deep-research verdict (the "24GB community consensus" question)

**There is no community-derived 24GB configuration.** Every claim that survived adversarial verification traces to the author's own artifacts; ALL community-channel specifics (Reddit, kombitz, YouTube, tutorial blogs, Civitai comments) were refuted or unverifiable. Targeted follow-up searches for 10Eros + 4090/24GB found zero indexed discussion; the GGUF repo's community tab holds one thread (a request). The author: runs a 5090 "with no real optimizations", says "I'm not knowledgable about optimizing and low memory use", **disrecommends plain FP8** ("will blend limbs and details" — prefers BF16 or INT8), ships no GGUF, endorses no quant level. The model's Civitai page survives only via archive (civarchive), consistent with discussion living in unindexed channels.

## 5. 24GB / GGUF path (SHELVED — recorded for future revival)

- Third-party GGUFs exist: [vantagewithai/LTX2.3-10Eros-1.4-GGUF](https://huggingface.co/vantagewithai/LTX2.3-10Eros-1.4-GGUF) (diffusion-only; VAE/TE loaded separately — GGUF-author-confirmed compatible with standard LTX-2.3 VAEs/TEs).
- Size bracketing (byte-exact from same-architecture base LTX-2.3 GGUF): Q5_K_M 19.4 GB, Q6_K 21.0 GB (both resident on 24GB), Q8_0 25.5 GB (does not fit). (The 10Eros card lists Q6_K "17.8 GB" — discrepancy unresolved; verify exact bytes before any revival.)
- Would require: pinned ComfyUI-GGUF Docker layer + `gguf` pip dep; `UnetLoaderGGUF` template root; `injectLtxLoras` root-node widening; LoRA-on-GGUF dequant-patching validation; quality certification vs fp8mixed (author never endorsed GGUF).
- Why shelved: no field data anywhere on quality/VRAM behavior; author disrecommends aggressive quantization of this model family; 32GB launch uses his exact tested stack instead.

## 6. Platform decisions log

| Decision | Value |
|---|---|
| Version | v1.4 (locked) |
| Launch VRAM floor | **32 GB (5090-class)** — "for now"; 24GB expansion possible later via §5 |
| Weights | fp8mixed_learned full ckpt via CheckpointLoaderSimple (author wiring; VAEs + projection from ckpt) |
| TE | Abliterated Gemma fp8mixed — **requirement**, not optional (aligned TE sanitizes explicit embeddings) |
| LoRA | DMD r256 @1.0 baked; JoyAI-Echo omitted (author ships it off in the DMD config; it belongs to the non-DMD path where it runs @0.6) |
| Modes | i2v + keyframes only (model is i2v-only by design) |
| Ids | public `ltx23-10eros-i2v` / `ltx23-10eros-i2v-keyframes`; workflowId `ltx23-22b-fp8mixed_i2v_10eros`; short key `10eros` |
| fps | 24 (author native; platform LTX2_NATIVE_FPS=25 is interpolation-bypass only) |
| Deviations from author graph | our `LTXVTiledVAEDecode` (2x2, overlap 6) instead of plain VAEDecode; our CreateVideo/SaveVideo output path. Both infra/memory-motivated; everything else author-faithful |
| Test rig | `ssh nvidia-5090` (Windows 11, RTX 5090 32GB, non-admin, native PowerShell; NOT the popos Docker env) |
| Negative prompt | author's anti-subtitle/censor list as model default |

## 7. Integration wiring notes (traps)

- **Quant format confirmed ComfyUI-native**: each quantized layer carries a U8 `comfy_quant` descriptor whose payload is exactly `{"format": "float8_e4m3fn"}` (verified by ranged fetch of the tensor bytes) + scalar F32 `weight_scale`. Our fork's `comfy/quant_ops.py` `QUANT_ALGOS` registers `float8_e4m3fn` with `weight_scale` — fork-readiness on paper PASS; G1 smoke render confirms end-to-end.
- **Fork fix required (found at G1, 2026-07-23): text-only Gemma TE crashes the dynamic-offload path.** The ablit TE file is text-only (comfy_quant fp8 Linears + bf16 norms/embeddings, no `vision_model.*` keys), but ComfyUI's Gemma-3-12B TE model builds the multimodal vision tower with `disable_weights=True` — 162 vision Linears end up with NO `.weight` attribute. `model_patcher._load_list(for_dynamic=True)` fabricates `<module>.weight` keys for every cast-weight module and `get_key_weight`'s bare `getattr` raised `AttributeError: 'Linear' object has no attribute 'weight'` at CLIPTextEncode.
  - **This is a documented upstream bug FAMILY** (weightless Linears from `disable_weight_init`/MixedPrecisionOps × LTX-2 mixed/quantized TEs): [Comfy-Org/ComfyUI#12592](https://github.com/Comfy-Org/ComfyUI/issues/12592) (OPEN, Feb 2026; crashes via `ops.py state_dict` at `module_size`), predecessors #11963 and #11128. Different entry points, same root cause.
  - Our fork ALREADY guards the `ops.py state_dict` entry point (`if not hasattr(self, "weight"): warn+return` — the "state dict on uninitialized op" log lines are that guard). Our fix adds the sibling guard on the `get_key_weight` path (unguarded on upstream master as fetched 2026-07-23): catch AttributeError → return `None`; the None contract is already honored by every fabricated-key caller (`check_module_offload_mem`, `setup_param`, `force_load_param`). **Candidate for upstreaming to #12592.**
  - Stock `gemma_3_12B_it_fp4_mixed.safetensors` evidently ships vision keys, which is why prod never hit this path.
- **Long-video decode: the official path is `LTXVSpatioTemporalTiledVAEDecode`** (present at our LTXVideo pin 4f45fd6c) — spatial tiles + temporal tiling (default 16 latent frames/chunk, 1-frame overlap). Our i2v templates decode the whole clip in one `LTXVTiledVAEDecode` call (spatial tiles only), which is what prod ships for ≤505f on Linux; the Windows rig's native crashes all occurred in that single-shot decode at ≥241f. Long-cell benchmarks on the rig use the spatiotemporal node; consider it as the template decode for long-frame jobs if Linux canary shows any decode-related tails (author's own long-video defaults: 360-960 frames on a 5090).
- **Windows-host decode instability — TRIANGULATED AND RESOLVED on the rig (2026-07-24):** three native faults (2x access violation, 1x heap corruption 0xc0000374), all at the same site: decode-phase start right after AudioVAE dynamic load, on 1080p+241f cells. Diagnostics: 241f low-res WITH audio = clean (225s); 241f 1080p WITHOUT audio decode = clean (290s); 241f 1080p with audio via **`LTXVSpatioTemporalTiledVAEDecode`** = clean AND faster (175s). Trigger = large single-shot video-decode footprint coexisting with the resident AudioVAE under WDDM. Rig fix = official spatiotemporal decode for long/big cells. Related observation: 3x3 spatial tiling cut hot 1080p-landscape renders 130s→90s (portrait <1920-wide unchanged at 90s — clean causal control); candidate prod template optimization, canary-test before adopting. Linux canary checklist: watch concurrent AudioVAE + large-decode residency on long jobs and decode-phase tail latencies.
- **RESOLVED (2026-07-23): stage-2 performance cliff on the 5090 was Windows memory pressure, fixed by launch flags.** First full smoke (768x512x97f → stage-2 1536x1024): stage 1 = 2.3 s/step but **stage-2 step 2 = 46 min** with VRAM pinned at 32.0/32.6GB — WDDM sysmem spill / allocator fragmentation. With `--fast --reserve-vram 2.0` + `PYTORCH_CUDA_ALLOC_CONF=expandable_segments:True`: same size runs stage 1 at 3.2 s/step, stage 2 at **~10.6 s/step** (~260x on the cliff step); 640x352x49f end-to-end = 195s. **These flags are REQUIRED on the Windows 5090 host**; prod Linux workers have no WDDM but the reserve-vram sizing lesson (leave ≥2GB headroom with the 27GB ckpt) carries into worker rollout validation. comfy_kitchen CUDA backend stays disabled on cu128 (wants cu130) — fp8 dequant uses the fallback path on this rig; a torch cu130 build is a possible future speedup, not a launch need.
- **`LTXAVTextEncoderLoader.embeddings_connector` only scans `models/text_encoders/`** (comfy_extras/nodes_lt_audio.py) — the author's "ckpt as connector" wiring implies his ckpt sat in text_encoders/. We wire the stock `ltx-2.3_text_projection_bf16.safetensors` instead, pending the projection hash-compare (§8.2).
- **`referenceAudio` (ID-LoRA speaker transfer) omitted from both 10Eros manifest entries**: its injector also assumes a UNETLoader root, and TalkVid ID-LoRA behavior on this finetune is untested. Revisit post-launch if requested.
- **Half-res mapping rounds down to 64-multiples**: 1920x1088 output → 960x512 stage-1 latent (matches existing prod LTX behavior; covered by worker/test/10eros-build.ts).
- **DR34ML4Y v3 LoRA trigger vocabulary (INTERNAL — keep out of public/worker-facing surfaces)**: `m15510n4ry`, `bl0wj0b`, `d0ubl3_bj`, `d0gg1e`, `c0wg1rl`, `r3v3rs3_c0wg1rl` (one action keyword per prompt). Canonical machine-readable copy: sogni-api `src/data/comfy-loras-internal.json` (not wired to any endpoint by design). All six tokens are registered in `nsfw-text-vocab.json` so the prompt-safety classifier (socket + worker both consume `/v1/worker/config/prompt-safety`) treats prompts using them as NSFW. Public `comfy-loras-config.json` descriptions deliberately omit them; surfacing to artists is allowed only for filter-OFF users who explicitly attached the LoRA (future work).
- **Spatial tile-seam banding FIXED (2026-07-25): `spatial_overlap` 1 → 4 in both templates (official Lightricks pairing).** First user renders showed faint light seam lines dividing the frame into a 4x4 grid (16 rectangles) — `LTXVSpatioTemporalTiledVAEDecode` delegates each temporal chunk to the spatial tiled decode with `overlap=spatial_overlap`; the LTX VAE is 32x spatial, so the node's widget default of 1 latent px = only ~32 output px of linear blend, too thin to hide tile boundaries. Verified against upstream (2026-07-25): Lightricks NEVER ships the widget default in their own workflows — the only official workflow using this node (`example_workflows/2.0/LTX-2_V2V_Detailer.json`, upstream master) sets `spatial_tiles=4, spatial_overlap=4, temporal_overlap=4`, and every official 2.3 workflow using the plain `LTXVTiledVAEDecode` ships `2x2 tiles, overlap=6` (= our base templates). White-grid tile seams are a documented LTX tiled-decode artifact (HF Lightricks/LTX-2 discussion #19). We adopt the official spatiotemporal pairing `spatial_overlap=4` (~128 px blend); decode-only cost ~ +21% VAE-decode compute vs overlap 1 (a few seconds on long clips; sampling unaffected; ≤121f clips use the worker's `optimizeLtxDecode` swap to 2x2/3x3 overlap-6 and never hit this path). `tiled_vae_decode.py` is unchanged upstream since our 4f45fd6c pin, so no upstream fix exists to pick up. NOTE: official also sets `temporal_overlap=4` (ours stays 1) — deliberate: raising it adds ~27% more temporal chunks (real decode-time cost) and no temporal chunk-boundary artifact has been observed; revisit only if long-clip flicker appears at ~121-frame boundaries.

- **VRAM binding must agree in 3 places**: manifest `metadata.minVramGB: 32`; worker `configLoader.ts` explicit `/10eros/i → 32` entry (generic `/22b/i → 23` pattern must not win); socket `jobsController.js` ≥32GB routing for this id (do NOT touch the global ≥23GB LTX gate).
- **`injectLtxLoras` (builder.ts ≈2132) roots the user-LoRA chain at a `UNETLoader` node** — this template's root is `CheckpointLoaderSimple`; lookup must be widened + tested (user LoRA must compose with the baked DMD node).
- Id strings must be byte-identical across ~17 surfaces (runbook §12.1); grep before declaring done.
- NSFW: paid tiers only, mature-content flag in socket, 18+ gate in web — launch blockers.
- Ablit-TE licensing: Gemma Terms prohibited-use vs explicit content — legal check in flight; engineering proceeds in parallel.
- Trailing-frame burn-in: our validated LTX-2.3 fix (stage-2 first sigma 0.85 + tiled-decode last_frame_fix) is the pre-authorized remedy IF artifacts appear with the author's 0.92; do not apply preemptively.

## 8. Open questions

1. Does our fork load the learned-fp8 `weight_scale`+U8 checkpoint format? (G1 — the only launch-critical unknown.)
2. ~~`embeddings_connector` provenance~~ **RESOLVED (2026-07-23)**: tensor-level comparison on the 5090 shows the ckpt's `text_embedding_projection.{video,audio}_aggregate_embed` tensors (4096/2048 x 188160, bf16) are **byte-identical** to stock `ltx-2.3_text_projection_bf16.safetensors` — the finetune did not retrain the dual projection. Wiring the stock file as `embeddings_connector` is exactly equivalent to the author's ckpt-as-connector wiring; nothing new to ship.
3. Real VRAM peak / residency behavior on 32GB at our gate cells (Phase 2 measures).
4. Audio branch quality of the finetune (unverified anywhere; Phase 2 sets `hasAudio`).

## 9. Sources (primary)

- https://huggingface.co/TenStrip/LTX2.3-10Eros (+ /tree/main, text_encoders, INT8 diffusion_models)
- https://huggingface.co/TenStrip/LTX2.3-10Eros_Workflows (V5 DMD + FaceID workflows, README)
- https://huggingface.co/TenStrip/LTX2.3_DMD_Lora · https://huggingface.co/TenStrip/LTX2.3_JoyAI_Lora_Extracted
- https://github.com/TenStrip/10S-Comfy-nodes (MIT; optional nodes; earlier DMD v1 workflow)
- https://civarchive.com/models/2447875?modelVersionId=2752410 (creator's Civitai guidance, archived)
- https://huggingface.co/vantagewithai/LTX2.3-10Eros-1.4-GGUF (+ v1.2/v1.3 siblings, discussions)
- https://huggingface.co/QuantStack/LTX-2.3-GGUF (byte-exact quant size bracketing)
- https://arxiv.org/html/2601.03233v1 (LTX-2 tech report — all-layer TE feature extraction)
- Refuted-source note: kombitz, stablediffusiontutorials.com, YouTube walkthroughs, Reddit — no claim survived verification.
