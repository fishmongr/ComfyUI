# Krea 2 — ComfyUI core enablement (GATING, GPU-validated)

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
