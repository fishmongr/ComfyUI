# LTX-2.3 V2V In/Outpaint — Frontend Hookup Guide

How to drive the official LTX-2.3 video-to-video **outpaint** (canvas extension) and
**inpaint** (region regeneration) workflows from `@sogni-ai/sogni-client`.

Both are control types on the LTX-2.3 V2V model. They are exposed the same way as the
existing `canny` / `pose` / `depth` / `detailer` control types: through
`VideoProjectParams.controlNet.name`. The new pieces are an optional `referenceMask`
IMAGE and an `outpaintPosition` anchor.

- SDK control type union: `src/Projects/types/ControlNetParams.ts:26`
  (`VideoControlNetName = 'canny' | 'pose' | 'depth' | 'detailer' | 'outpaint' | 'inpaint'`)
- New params: `src/Projects/types/index.ts` — `referenceMask?` (`VideoProjectParams`, line 259),
  `outpaintPosition?` (line 340).

---

## Model

Use an LTX-2.3 V2V model that advertises `supportsControlNet: true` and lists
`outpaint`/`inpaint` in `controlNetTypes` (see `examples/workflow-helpers.mjs` `MODELS`):

- `ltx23-22b-fp8_v2v_distilled` (key `ltx23-v2v` / `ltx23-v2v-distilled`) — recommended (fast, distilled).
- `ltx23-22b-fp8_v2v_dev` (key `ltx23-v2v-dev`).

The worker auto-selects the in/outpaint manifest variant from `controlNet.name` — you do
**not** pass a separate model id for in/outpaint.

---

## Outpaint — extend the canvas

Expands the source video onto a larger target canvas and generates the new margins with
the official Outpaint IC-LoRA. The kept region is composited back from the original frames
in-graph.

**Params**
- `controlNet.name = 'outpaint'`
- `referenceVideo` — the source video (required for all V2V).
- `outpaintPosition` — where the source is anchored inside the expanded canvas:
  `'center' | 'top' | 'bottom' | 'left' | 'right'`. Default `'center'`. The new content
  fills the **opposite** side(s): e.g. `'left'` pins the source to the left and generates
  the right margin.
- `width` / `height` — the **target** canvas (the source is padded to fit; only the new
  margins are generated). Manifest limits: 512–2048, step 32, default 1536×1536.
- `frames` — manifest limits 25–505, step 8, default 97.
- Prompt-free. If you prompt, describe ONLY the new margin region, not the full scene.
- `cfg` default 1.0 (range 1–6).

```ts
import { SogniClient } from '@sogni-ai/sogni-client';

const project = await client.projects.create({
  modelId: 'ltx23-22b-fp8_v2v_distilled',
  positivePrompt: '',                 // prompt-free; describe only the margin if you must
  referenceVideo: sourceVideoFile,    // File | Buffer | Blob
  controlNet: { name: 'outpaint' },
  outpaintPosition: 'right',          // source pinned left, new content on the right
  width: 1536,
  height: 1536,
  frames: 97
});
```

> **GOTCHA — do NOT send a `referenceMask` for outpaint.** The outpaint mask is generated
> in-graph from the pad geometry (driven by `width`/`height` + `outpaintPosition`). The
> outpaint manifest variant maps only `referenceVideo`; any uploaded `referenceMask` is
> **silently ignored** by the backend. (The bundled CLI example currently *requires*
> `--mask` for outpaint — that requirement is spurious; it has no backend effect. See
> "Known issues" below.) For outpaint, control the result with `outpaintPosition` +
> `width`/`height` only.

---

## Inpaint — regenerate a masked region

Regenerates the masked region of the source video; the unmasked region is composited back
from the original frames pixel-faithfully.

**Params**
- `controlNet.name = 'inpaint'`
- `referenceVideo` — the source video (required).
- `referenceMask` — a single **IMAGE** (PNG), sized to the source. **White pixels (red
  channel) = the region to regenerate.** The mask is repeated across all frames and
  dilated in-graph. This asset is **required** for inpaint.
- `frames` — manifest limits 25–505, step 8, default 97.
- `width` / `height` — **not used** by the inpaint graph; canvas resolution is inherited
  from the source video. (Passing them does no harm; they're dropped.)
- Output fps is inherited from the source video.
- Prompt-free, but a prompt describing the desired masked-region content helps.
- `cfg` default 1.0 (range 1–6).

```ts
const project = await client.projects.create({
  modelId: 'ltx23-22b-fp8_v2v_distilled',
  positivePrompt: 'a red sports car',  // describe the content of the masked region
  referenceVideo: sourceVideoFile,     // File | Buffer | Blob
  referenceMask: maskImageFile,        // File | Buffer | Blob — white = regenerate
  controlNet: { name: 'inpaint' },
  frames: 97
});
```

The SDK uploads `referenceMask` over the **image** upload path (presigned
`/v1/image/uploadUrl`, `type: 'referenceMask'`) — same path as `referenceImage`, NOT the
video/media path. You just pass a `File | Buffer | Blob`; the SDK
(`uploadReferenceMask`, `src/Projects/index.ts:968`) handles the upload. Don't pre-upload
to the media bucket.

---

## SDK param reference (exact names, from source)

In `VideoProjectParams` (`src/Projects/types/index.ts`):

| Param | Type | Notes |
|---|---|---|
| `controlNet.name` | `'outpaint' \| 'inpaint'` (plus canny/pose/depth/detailer) | `ControlNetParams.ts:26` |
| `referenceVideo` | `InputMedia` (`File \| Buffer \| Blob \| true`) | required for all V2V |
| `referenceMask` | `InputMedia` | inpaint: required; outpaint: ignored |
| `outpaintPosition` | `'center' \| 'top' \| 'bottom' \| 'left' \| 'right'` | outpaint only; default `'center'` |
| `width`, `height`, `frames` | `number` | outpaint uses width/height; inpaint ignores them |

These map onto the keyframe in `applyVideoParams`
(`src/Projects/createJobRequestMessage.ts`): `referenceMask` → `hasReferenceMask`
(line 417), `outpaintPosition` → `keyFrame.outpaintPosition` (line 516),
`controlNet.name` → `keyFrame.currentControlNetsJob[0].name` (verbatim, via
`getVideoControlNet`, line 308).

---

## Wire path (for reference / debugging)

```
SDK controlNet.name ('outpaint'|'inpaint')
  -> keyFrame.currentControlNetsJob[0].name
  -> sogni-socket comfyWorkerPayload.js: lowercases name, sets clientParams.controlNetType
     (LTX_V2V_CONTROL_TYPES whitelist includes outpaint/inpaint)
  -> worker jobRunner.ts: auto-selects manifest variant === controlNetType
  -> ComfyUI workflows/ltx23/manifest.json:
       outpaint -> v2v_outpaint.json   (outpaintPosition -> nodes 5363/5363m inputs.crop_position)
       inpaint  -> v2v_inpaint.json    (referenceMask -> node 7000 inputs.image, repeated per frame)
```

`referenceMask` rides as an `image` asset (`signedDownloadType: 'referenceMask'`,
`jobField: 'referenceMask'`), gated on `hasReferenceMask`.

---

## Known issues / gotchas

1. **Outpaint mask is a no-op.** The SDK/types and the CLI example accept `referenceMask`
   for outpaint, but the outpaint manifest variant only consumes `referenceVideo`. The
   margin mask is computed in-graph from `width`/`height` + `outpaintPosition`. Frontend
   should NOT collect a mask for outpaint; collect it only for inpaint. (The CLI example's
   hard `--mask` requirement for outpaint is overly strict and should be treated as
   inpaint-only.)
2. **Inpaint ignores width/height.** Output resolution = source video resolution. Don't
   surface width/height controls for inpaint; they're silently dropped.
3. **Inpaint mask is required.** Omitting `referenceMask` for `name: 'inpaint'` will fail
   at the worker (manifest marks the asset `optional: false`). Validate client-side.
4. **Mask format.** White = regenerate, black = keep. The graph reads the **red channel**
   and dilates the mask. A standard black/white PNG works.
5. **Both are prompt-free by default**, `cfg` default 1.0 (distilled schedule; steps/sampler
   are fixed in-graph and not exposed). Raise `cfg` toward 4–6 only for stronger prompt
   control over the generated region.
6. **Audio is carried through** from the source video and re-muxed in-graph for both.
