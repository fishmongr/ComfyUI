# MiniMax H3 Prompting — Measured Findings, 2026-08-03

Dated note. H3 was released 2026-08-01/03; guidance and community practice are
changing fast. Re-verify before relying on this after August 2026.

## The experiment (Sogni, first known public control)

Question: does MiniMax's documented dialogue markup change output quality on the
**local open-weights H3-Base** checkpoint?

Method: three renders, identical seed (77), identical scene, identical spoken
words, only the dialogue formatting differed. `minimax-h3-fl2va-fp8_t2v`,
768x1344, 243 frames (10.13s), 20 steps, RTX 5090, worker image 1.0.155.

| Leg | Dialogue formatting | Wall time |
| --- | --- | ---: |
| v1 | `<d>[English](S1) ...</d>` (tags, speaker ID inside) | 19.6 min |
| v2 | MiniMax IR: `integrated_multimodal_description` / `overall_soundscape` / `non_diegetic_music`, speaker IDs outside tags | 19.6 min |
| v3 | Plain quoted prose, no markup at all | 23.5 min |

**Result: no perceptible difference** in visual quality, speech intelligibility,
or lip sync across the three (assessed by the product owner, 2026-08-03).

Artifacts: `~/Downloads/agent-results/ComfyUI-minimax-h3-meme-20260803/`.

## Corroborating external evidence

- **fal.ai** (MiniMax day-0 launch partner) documents H3 prompting as plain
  natural language across 44 worked examples, with **zero** occurrences of
  `<d>`, `(S1)`, `<scenetrans>`, `<cutoff>`, or the IR field names.
- fal's live OpenAPI schemas for `minimax/h3/{text-to-video,image-to-video,
  reference-to-video}` expose **no `prompt_optimizer` / `expand_prompt`**,
  while their older `fal-ai/minimax/video-01` and `hailuo-2.3` endpoints do.
  So the natural-language advice is not hiding a documented rewrite flag.
- MiniMax's tagged constructs are real but documented in
  `docs/VIDEO_PROMPT_WRITING_GUIDE_ref_en.md` — a *reference/rewrite* schema,
  i.e. the output format of their internal context-processing layer, not
  something an end user is expected to hand-write.

Caveat: absence of a user-facing optimizer flag does not prove MiniMax performs
no always-on upstream rewriting in the hosted product; it proves only that no
control is exposed or documented.

## What Sogni teaches (canonical)

1. Natural cinematic prose. No required structure, no tags.
2. Timed shot lists for anything longer than one beat: `[0-2 seconds] ...`,
   `[2-5 seconds] ...`. Highest-leverage technique; prevents slideshow pacing.
3. Direct the audio as deliberately as the picture — native 32 kHz stereo is
   generated jointly. Name ambience, specific SFX, and music instrumentation
   with timing. Say explicitly when you want no music.
4. Dialogue as ordinary quoted prose. The `<d>[Language] ...</d>` + `(S1)`
   markup (IDs outside the tag) is **optional**; never required, never stripped
   if a user supplies it.
5. State what you do not want, in the prompt text — negative direction is
   effective. There is **no negative-prompt field**: the checkpoint is
   CFG-distilled with guidance locked at 1, so `negativePrompt` is ignored.
6. Give every reference image an explicit job; lock identity by naming concrete
   features.
7. Real camera/film vocabulary; describe transitions as physical events.
8. Constraints: 24 fps; frames = 124 + n*17 in [124, 362] (5.17-15.08 s);
   1344x768 or 768x1344 (32 px grid, <= 1,032,192 px); 20 steps; 32 GB VRAM.
   The open weights are **768p-class** — the 2K stage (H3-Regenerate-2K) is
   hosted-only and not part of the open release, so do not claim native 2K.
9. Prompt length: fal documents up to 7,000 characters for H3. Timed shot lists
   get long; verify our own caps accommodate them.

## Where this guidance is implemented

Prompt expertise belongs to sogni-creative-agent
(`src/prompts/video/minimax.ts`, planning profiles, and knowledge JSON). The
managed sogni-api flow consumes that shared prompt shaping, while sogni-chat
routes typed tool arguments into it. sogni-socket owns only model capabilities,
constraints, validation, ETA/pricing, and prompt passthrough; it deliberately
does not carry a prompt guide in `modelTiers.json`. Likewise,
`comfy-worker-config.json` contains worker configuration rather than authoring
guidance.

The public SDK contract and runnable usage live in sogni-client JSDoc and
`examples/workflow_minimax_h3_video.mjs`. This repo keeps concise operational
tips in `workflows/minimax-h3/manifest.json` and natural default prompts in the
three typed workflows. All audio-capable worker paths preserve
`generateAudio=false`, allowing the completed video to be returned without an
audio track.
