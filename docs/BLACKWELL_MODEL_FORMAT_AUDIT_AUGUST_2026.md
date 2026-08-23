# Fleet Model-Format Audit — 2026-08-03

This note records the model-file format audit triggered by the MiniMax H3
finding that int8_convrot runs ~4.6x slower than fp8_scaled on the current
worker runtime. It is deliberately dated; re-verify formats, catalog bytes, and
published variants before acting after August 2026.

## Retired since this audit

- **Flux.2 Dev** and **FLUX.1 Krea [dev]** were removed from the Supernet catalog
  after the BFL license ended. Workers delete their files via
  `RETIRED_MODEL_FILES` (comfy-worker 1.0.176+); do not act on any Flux.2 /
  Krea-dev item below.

## Accuracy snapshot

- Runtime audited: production image, `torch 2.7.0+cu128`, comfy-kitchen 0.2.26
  with its CUDA/triton backends disabled below CUDA 13 (`comfy/quant_ops.py`).
- Catalog audited: `sogni-api/src/data/comfy-worker-config.json`
  (lastUpdated 2026-08-03, 45 download groups), workflow manifests, worker
  `configLoader.ts`/`eta.ts` gating.
- Measured trigger data (RTX 5090, MiniMax H3 33B DiT, 1344x768/124f/20 steps,
  diagnostic container with production flags): int8_convrot eager fallback
  **45.5 s/it**; fp8_scaled via native `torch._scaled_mm` **9.9 s/it**; both
  fully VRAM-resident (~20.0 GB).

## Runtime fast/slow matrix (current cu128 image)

| Format | SM86 (3090) | SM89 (4090) | SM120 (5090/PRO 6000) |
| --- | --- | --- | --- |
| bf16/fp16 | fast (native) | fast | fast |
| fp8_scaled / fp8mixed (comfy_quant) | degraded (dequant, no FP8 cores) | fast (`_scaled_mm`) | fast |
| plain fp8_e4m3fn (no scales) | degraded | degraded (no `--fast fp8_matrix_mult` in production) | degraded |
| nvfp4-class (incl. fp4_mixed) | slow eager LUT dequant | slow eager | slow/possibly broken on torch 2.7 |
| int8_convrot / mxfp8 / gguf | **unloadable** (QUANT_ALGOS KeyError on master) | unloadable | unloadable |

Never publish int8_convrot/mxfp8/gguf files to the current fleet; they hard-fail
to load on master. The MiniMax H3 branch carries its own int8 support and still
pays the eager penalty.

## Findings and follow-ups

### F1 — FIX NOW: LTX-2.3 Gemma TE is on the slow eager path fleet-wide

`gemma_3_12B_it_fp4_mixed.safetensors` (~9.4 GB) is nvfp4-class and used by
every non-10Eros LTX-2.3 workflow on every GPU class. Replacement published:
Comfy-Org/ltx-2 `split_files/text_encoders/gemma_3_12B_it_fp8_scaled` (13.2 GB),
fast on SM89+. 10Eros already ships an fp8mixed Gemma, proving the pipeline.
Follow-up: benchmark encode time fp4_mixed vs fp8_scaled on a 4090 and 5090,
then swap catalog + workflows + R2 if confirmed.

### F2 — Plain fp8 files never reach fp8 matmul

`qwen_image_2512_fp8_e4m3fn`, `flux1-schnell_fp8`, `dark_beast_krea2_fp8`
lack scale metadata; production passes neither `--fast fp8_matrix_mult` nor an
fp8-fast weight dtype, so they compute dequant-to-bf16 everywhere. Options:
republish as fp8_scaled/fp8mixed (none published yet for qwen_image **2512**),
or validate the `--fast fp8_matrix_mult` flag fleet-wide (behavior change —
matched-seed A/B required).

### F3 — Z-Image TE VRAM win (low urgency)

`qwen_3_4b.safetensors` (bf16, 8.0 GB) has a published fp8-mixed variant in
Comfy-Org/z_image_turbo (-2.4 GB, fp8 matmul on SM89+).

### F4 — Catalog hygiene bugs (sogni-api `comfy-worker-config.json`)

1. `gemma_3_12B_it_fp4_mixed` byte count is a copy-paste of
   `umt5_xxl_fp8_e4m3fn_scaled` (6,735,906,897). True size ≈ 9,447,702,218.
   This feeds download verification — fix with the F1 swap or sooner.
2. `ltx-2.3_text_projection_bf16.safetensors` appears with two different byte
   counts (2,480,000,000 vs 2,312,149,072) in two groups.
3. `download_models.py` comment for `qwen_3_4b` says 9.4 GB; actual ~7.5 GiB.

### F5 — Gating anomalies to confirm

1. ~~Flux.2 Dev DiT exceeds the 5090 per-file download cap~~ — moot. Flux.2 Dev
   and FLUX.1 Krea were retired from the Supernet catalog when the BFL license
   ended; `configLoader.ts` `RETIRED_MODEL_FILES` deletes their files from
   worker volumes (shipped in comfy-worker 1.0.176).
2. LTX-2.3 dev templates: manifest `minVramGB: 32` vs worker `/22b/` gate at
   23 GB — 24 GB workers will host dev workflows; enforcement is socket-side if
   anywhere.

### F6 — Post-CUDA-13 Blackwell menu (see CUDA-13 doc, Release C)

Once the CUDA 13 image ships and comfy-kitchen kernels enable:
`krea2_turbo_nvfp4` (7.7 GB, -5.5 GB), `z_image_turbo_nvfp4`, LTX-2.3 mxfp8/int8_convrot tiers, MiniMax H3
official 4-bit DiT (announced by Comfy, format TBD). Route by measured
GPU-class results, not filename bit width. Requires the ComfyUI-side
INT8/MXFP8 QUANT_ALGOS series backport (master lacks it).

### Already optimal — no action

Wan 2.2 (fp8_scaled DiTs + umt5 fp8_scaled), LTX-2.3 DiTs (fp8_scaled),
Krea 2 Turbo (fp8_scaled), Qwen-Edit 2511 (fp8mixed), Chroma/t5xxl
(fp8_scaled), ACE-Step (bf16; no quantized
variants exist anywhere), all VAEs.

## Source map

- Measured H3 numbers: 2026-08-03 diagnostic session on nvidia-5090
  (`~/Downloads/agent-results/ComfyUI-minimax-h3-*`).
- Fast/slow classification: `comfy/ops.py`, `comfy/quant_ops.py`,
  `comfy/model_management.py` (master), comfy-kitchen 0.2.26 wheel source.
- Variant availability: Comfy-Org HuggingFace repos via HF tree API,
  checked 2026-08-03.
- Full audit detail with per-file rows: session workflow output (Blackwell
  format audit, 2026-08-03) and
  `~/Downloads/agent-results/ComfyUI-blackwell-format-audit-20260803/`.
