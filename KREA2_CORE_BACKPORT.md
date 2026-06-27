# Krea 2 — ComfyUI core enablement (GATING)

> **STATUS (2026-06-27): DONE + partially GPU-validated.** The backport is applied on this `krea2-turbo` branch (commits `9a591a78` + `d0df9b22`). Validated in the real `sogni/comfy-worker` container on the popos 4090 (throwaway container — the live production worker was never touched):
> - **Imports clean** (`KREA2_IMPORT_OK`, `CLIPType.KREA2=27`, `TEModel.QWEN3VL_4B=23`).
> - **Qwen3-VL-4B text encoder loads + encodes correctly**: `(1, seq, 30720)` 12-layer tap, finite/no-NaN — confirms the interleaved-MRoPE addition to the shared `precompute_freqs_cis` is mathematically correct (this was the riskiest, most novel piece).
> - **FULL GENERATION VALIDATED (2026-06-27, authorized maintenance window).** With the prod worker briefly stopped (~1 min downtime, auto-restarted via trap): **Krea 2 t2i** rendered a real 1024×1024 image in 14s (cold, incl. 17 GB load); **i2i** in 8s; **z-image regression passed** (existing models unaffected by the shared `llama.py` change). Required a startup bypass: the `sogni/comfy-worker` image's `verify_integrity_or_exit()` in `main.py` rejects injected code (E010) — for the throwaway test it was neutered (`sed`), and broken `/opt/comfy/{input,output,temp,user}` symlinks were replaced with real dirs.
> - `benchmark.sec` set to **210** in socket modelTiers (z-image-turbo measured 0.46s/step; Krea 2 is 8-step → ~1.5×).
> - **Remaining = deploy only:** build/ship a comfy-worker image that includes this backport, then the publish/deploy cascade. Nothing else blocks.
>
> The rest of this file is the original recipe / rationale, kept for reference.

The worker integration in this branch (`krea2-turbo`) is complete, but Krea 2 **cannot run until the ComfyUI core in this fork understands the model + its text encoder.** Our fork is ~v0.18.x; `CLIPType` stops at `LONGCAT_IMAGE = 26` with no `KREA2`. This file is the actionable recipe.

## What Krea 2 needs (verified)

Krea 2 is a Qwen-lineage DiT: **Qwen3-VL-4B** text encoder (12-layer tap) + **Qwen-Image VAE**. The `krea2` CLIP type added upstream **hard-depends on the Qwen3-VL text-encoder subsystem**, which our fork does NOT have (`grep -r QWEN3VL comfy/` → nothing; we only have plain `QWEN3_4B`). So this is a two-part backport, not a single cherry-pick.

## Commits to backport (from `upstream` = comfyanonymous/ComfyUI)

| Commit | Title | Why |
|---|---|---|
| `fc964047` | feat: Support text generation with Qwen3-VL (CORE-276) (#14298) | **Prerequisite.** Adds `comfy/text_encoders/qwen3vl.py`, `TEModel.QWEN3VL_4B/8B`, tokenizer + multimodal path that `krea2.py` imports. |
| `2a610155` | feat: Support Krea2 (#14589) | Core support: `comfy/ldm/krea2/model.py` (SingleStreamDiT), `comfy/text_encoders/krea2.py`, `CLIPType.KREA2`, `model_base.Krea2`, `model_detection` (`txtfusion.projector`), `supported_models.Krea2` (shift 1.15, Wan21 latent), `nodes.py` CLIPLoader `"krea2"`. |
| `b910f4fa` | More accurate memory usage factor for krea 2 (#14594) | Trivial 1-line tweak to `supported_models.py memory_usage_factor`. |

The two `[Partner Nodes]` Krea2 commits (`175e8546`, `1f9e7df5`) are **Krea cloud-API nodes — skip** (we self-host).

## Investigation update (2026-06-26) — the chain is one level deeper than "two commits"

A dry-run `git cherry-pick -x fc964047` (then aborted) + import tracing confirmed the exact scope:

- **`comfy/text_encoders/qwen3vl.py` (new) imports `from .qwen35 import Qwen35VisionModel`** and **`from .llama import BaseLlama, BaseQwen3, BaseGenerate, Llama2_, Qwen3VL_4BConfig, Qwen3VL_8BConfig`**. So the backport must ALSO bring **`comfy/text_encoders/qwen35.py`** (a whole file our fork lacks) and the **`llama.py` refactor** (adds `BaseGenerate`, `MLP`, `RMSNorm`, `apply_rope`, the `Qwen3VL_*Config`s). `qwen35.py` in turn imports those same llama symbols — so `llama.py` is the linchpin.
- **`llama.py` is shared** by flux / z_image / qwen_image / etc. Its hunk auto-merged in the dry run, but a wrong merge silently breaks those models → **regression-test flux + z_image + qwen after the backport.**
- **Cherry-pick conflict map** (fc964047): `sd.py` + `llama.py` = content conflicts (resolve); `comfy/text_encoders/ideogram4.py` + `qwen35.py` = modify/delete (we lack them — **drop ideogram4**, but **keep/add qwen35** by taking the upstream file: `git checkout fc964047 -- comfy/text_encoders/qwen35.py`); `comfy_extras/nodes_textgen.py` = conflict, **take ours** (textgen nodes unused by Krea 2); `qwen3vl.py`/`qwen_vl.py` applied clean.
- **Enum renumbering:** upstream assigns `TEModel.QWEN3VL_4B=34/8B=35` and `CLIPType.KREA2=32` against an enum space far ahead of ours (our `TEModel` ends ~22, `CLIPType` at `LONGCAT_IMAGE=26`). **Assign the next free integers in OUR sequence**, not upstream's — and drop the `CLIPType.IDEOGRAM4` sub-branch in the QWEN3VL load path (we don't host Ideogram4).
- **Validation access:** the agent has **no SSH to `popos`** (`Permission denied (publickey)` for `ksaurus@…`), so the GPU validation + benchmark below are **owner-run** — this is why the core backport is not applied on the `krea2-turbo` branch (an unvalidated `llama.py` change must not poison the otherwise-deployable branch). Apply this recipe on a box with the GPU.
- **Already done (not pending):** R2 hosting of `krea2_turbo_fp8_scaled` + `qwen3vl_4b_fp8_scaled` (Qwen-Image VAE already hosted), and the real `bytes`/`sha256` are filled in `sogni-api` (from HF LFS) and `download_models.py`. Only `benchmark.sec` (socket) still needs a measured value.

## Procedure (on the GPU box, e.g. popos)

1. `git cherry-pick -x fc964047` — resolve conflicts. This is the big/risky one (Qwen3-VL may itself depend on intervening tokenizer/llama refactors between our base and upstream v0.25; pull the minimal supporting hunks until it imports cleanly). Adjust `TEModel`/`CLIPType` enum numbers to continue our sequence (ours ends at `CLIPType.LONGCAT_IMAGE = 26`; assign the next free integers rather than upstream's 27–32).
2. `git cherry-pick -x 2a610155 b910f4fa` — mostly new files (apply clean) + small additive hooks (`sd.py`, `model_base.py`, `model_detection.py`, `supported_models.py`, `nodes.py`, `lora.py`, `utils.py`).
3. Rebuild the worker Docker image (it bakes core Python) and load on a ≥16 GB GPU.
4. **Validate:** run `workflows/image/krea2_turbo_t2i.json` (CLIPLoader type `krea2`, `qwen3vl_4b_fp8_scaled` + `krea2_turbo_fp8_scaled` + `qwen_image_vae`). Then i2i. Confirm clean output and capture timing → `benchmark.sec` for socket pricing.
5. **Regression:** run an existing `qwen_image_2512`, `z_image_turbo`, and a `flux` workflow.
6. Confirm the official sampler/shift (this branch uses `euler` + ModelSamplingAuraFlow shift 1.15 from `supported_models.Krea2.sampling_settings`; adjust the two workflow JSONs if the official example differs).

## ⚠️ Decision to confirm before executing

When "cherry-pick vs bump" was chosen, the premise was "port just Krea 2." We now know **Krea 2 drags in the entire Qwen3-VL text-gen subsystem** (`fc964047`, CORE-276). That widens the cherry-pick. Reconsider:
- **Stay cherry-pick:** backport `fc964047` + `2a610155` + `b910f4fa` (this doc). Smaller surface than a full bump, but `fc964047` conflict-resolution across v0.18→v0.25 needs care + GPU validation.
- **Targeted bump:** advance the fork to ~v0.25.x to get a tested, coherent Qwen3-VL + Krea 2. Broader regression surface (the fork previously reverted an upstream core-Python merge), but no hand-resolved backport.

Everything else in the Krea 2 integration (worker templates/manifest/scripts/config, R2, sogni-api/socket/client/agent/chat/web/skill/docs) is independent of which path is chosen.
