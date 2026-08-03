# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

ComfyUI is a modular visual AI engine using a node/graph-based interface for generative AI workflows. Supports image generation (SD, SDXL, Flux, Qwen), video generation (Wan 2.2, LTX-Video, Hunyuan Video), audio, and 3D models. This is a fork (Sogni-AI) that maintains upstream compatibility while adding video processing features.

## Development Host Policy (CRITICAL)

Sogni does **not** have a macOS distribution of the Comfy worker Docker image.
Primary engineering Macs keep local checkouts only for source inspection,
editing, diffs, and explicitly requested git operations. Never run ComfyUI, the
worker, Python or TypeScript builds, tests, benchmarks, model downloads, Docker
builds, runtime imports, or validation commands on a Mac.

All building and testing must run on a designated NVIDIA RTX 3090/4090/5090
worker/test machine. Known hosts include the Linux RTX 4090 machines (`ssh
allen` or `ssh popos`) and the Windows RTX 4090/5090 machines (`ssh
nvidia-4090` or `ssh nvidia-5090`). Stage the local changes onto the selected
remote host or a disposable container there, then run the commands in that
environment.

Never download model weights, LoRAs, VAEs, text encoders, or other model assets
to a Mac, including temporary downloads for inspection or hashing. Download
them directly into the persistent model storage on the designated
3090/4090/5090 test worker where they will be tested and retained. Run size,
metadata, and checksum verification on that remote machine as well; do not
download locally and transfer the assets afterward.

Assume Comfy imports and tests require a working CUDA runtime even when the test
looks CPU-only. A CPU-only container is not a valid substitute and can fail
during module import before the test runs. Follow the production-worker stop,
VRAM verification, and restart rules below whenever using a shared GPU host.

Before executing a build or test command, check the host OS. If `uname -s`
returns `Darwin`, stop and move the work to a designated 4090/5090 machine.

## Remote Test Result Downloads (CRITICAL)

Whenever a remote build, test, benchmark, or generation produces result files,
always download a copy to the primary Mac under
`~/Downloads/agent-results/`. Create a new, uniquely named subfolder for every
task or test run, preferably using the repository, task, and timestamp, for
example `~/Downloads/agent-results/ComfyUI-krea2-reference-20260731-195500/`.

Copy all generated images, videos, audio, benchmark reports, test reports, and
other result artifacts needed to verify the run into that new subfolder. Never
reuse or overwrite an earlier results folder. Repository `output/` directories,
the current working directory, and `/tmp` may be used as intermediate staging
locations, but they are not the final local destination. Report the resulting
`~/Downloads/agent-results/<subfolder>/` path in the handoff.

## Production-Parity GPU Validation (CRITICAL)

Never benchmark, render, diagnose memory, or declare compatibility using an
ad hoc Comfy launch or a runtime configuration that differs from the candidate
that will be deployed. Before every GPU runtime test, capture and verify the
target image digest/version, normal installer entrypoint, environment,
Comfy arguments, attention backend, allocator/VRAM settings, dependency
versions, and model mounts. Start the test through that production path, or
build the exact candidate image when source/dependencies have changed.

Direct `python main.py` launches, manually selected attention backends,
one-off memory flags, dependency overlays, and unsigned-source harnesses are
diagnostics only. Do not use their output for performance, pricing, hardware
eligibility, regression, or release conclusions. If an unavoidable test-only
difference exists, state it before running, label every result non-parity, and
follow it with the exact deploy configuration. Abort the validation when
production parity cannot be established; never substitute a convenient
configuration.

## Common Commands

### Running ComfyUI
```bash
pip install -r requirements.txt
python main.py                          # Start server at http://localhost:8188
python main.py --preview-method auto    # Enable quality previews
python main.py --cuda-device 0          # Specify GPU
python main.py --cpu                    # CPU-only mode
python main.py --enable-manager         # Enable ComfyUI-Manager (requires pip install -r manager_requirements.txt)
```

### Testing
```bash
pip install pytest websocket-client opencv-python scikit-image
pytest tests/inference                     # Run inference tests
pytest tests/inference --output_dir baseline  # Generate baseline images
pytest                                     # Quality comparison against baseline
```

### Linting
Ruff is configured in pyproject.toml. Checks: F (Pyflakes), E/W (style), N805, S307/S102 (security), T (print usage).

### Worker (TypeScript)
```bash
cd worker
npm install
npm run build       # Compile TypeScript
npm run dev         # Development with watch
npm run start       # Run compiled worker
```

## Architecture

### Core Components

- **`comfy/`** - ML engine core: model loading, inference, memory management
  - `model_management.py` - GPU/VRAM allocation, smart offloading
  - `samplers.py`, `sample.py` - Diffusion sampling implementations
  - `sd.py` - Stable Diffusion model handling

- **`comfy_execution/`** - Graph execution engine
  - `graph.py` - Validation, dependency tracking
  - `caching.py` - LRU, RAM pressure, hierarchical caching strategies
  - Only re-executes changed parts of the workflow

- **`nodes.py`** - Core node definitions (CLIP encode, sampling, VAE, etc.)

- **`comfy_api_nodes/`** - External API integrations (Stability, OpenAI, Runway, etc.)
  - Auto-generated from OpenAPI specs
  - Staging/production environment support

- **`api_server/`** - aiohttp REST/WebSocket server

- **`worker/`** - TypeScript Node.js worker for distributed video processing

- **`web/`** - Pre-compiled frontend (from Comfy-Org/ComfyUI_frontend repo)

### Key Files

- `main.py` - Application entry point
- `execution.py` - Node execution orchestrator
- `protocol.py` - WebSocket event types and binary formats
- `folder_paths.py` - Model path configuration and discovery

## Node Development

Nodes inherit from `ComfyNodeABC` (from `comfy.comfy_types`):

```python
from comfy.comfy_types import IO, ComfyNodeABC, InputTypeDict

class MyNode(ComfyNodeABC):
    @classmethod
    def INPUT_TYPES(cls) -> InputTypeDict:
        return {
            "required": {
                "image": (IO.IMAGE,),
                "amount": (IO.FLOAT, {"default": 1.0, "min": 0.0, "max": 10.0}),
            }
        }

    RETURN_TYPES = (IO.IMAGE,)
    RETURN_NAMES = ("image",)
    FUNCTION = "process"
    CATEGORY = "image/transform"

    def process(self, image, amount):
        # Process and return tuple
        return (result,)
```

Register nodes in `NODE_CLASS_MAPPINGS` dict in `nodes.py` or create a custom node module.

## Data Types (IO enum)

Common types defined in `comfy/comfy_types/node_typing.py`:
- `IO.IMAGE`, `IO.MASK`, `IO.LATENT` - Tensor data
- `IO.MODEL`, `IO.VAE`, `IO.CLIP` - Model objects
- `IO.CONDITIONING` - Text embeddings for guidance
- `IO.STRING`, `IO.INT`, `IO.FLOAT`, `IO.BOOLEAN` - Primitives
- `IO.ANY` ("*") - Matches any type (use sparingly)

## Sogni Infrastructure

Related codebases are available for reference when building features and integration points:

- **`../sogni-socket`** - Real-time WebSocket server for job orchestration
  - Routes generation jobs from artists to GPU workers
  - Handles pricing calculation, worker assignment, and connection management
  - Transforms Sogni job format to ComfyUI workflow format via `buildComfyWorkerJobPayload()`
  - Identifies ComfyUI workers by docker image (`comfy/`) or user agent (`comfy-worker/`)

- **`../sogni-api`** - Central backend REST API (Node.js/Express/TypeScript)
  - Serves model download configurations at `/worker/comfy-config`
  - Provides model manifests with download URLs, SHA-256 checksums, and dependencies
  - Tracks job records in MongoDB (artist, workflow, completion status)
  - Config defined in `/src/data/comfy-worker-config.json`

The worker in this repo (`worker/`) connects to Sogni Socket to receive jobs and reports results back. It queries Sogni API for model configurations on startup.

## Local GPU Testing on Sogni Worker Nodes (CRITICAL)

Every Sogni GPU node ALWAYS runs the production worker in Docker (via WSL2 on Windows hosts). That container holds most of the VRAM. Before doing ANY local GPU testing on a worker node, you MUST take it offline, and you MUST bring it back when done:

1. Find it: `docker ps` (works from Windows PowerShell via Docker Desktop). Typical container: `installer-server-1`.
2. Stop it: the installer folder's `worker-stop.bat`, or `docker stop <container>`. Verify VRAM freed with `nvidia-smi`.
3. Run your tests.
4. Restart it: `worker-start.bat` or `docker start <container>` — never leave a production node offline.

If you skip this, your renders get starved into the WDDM system-RAM spill path (renders take 20-40 min instead of ~90s; a python process balloons to 50-60 GB RAM; VRAM stays pinned even after killing your own process).

**Always test video at 720p, not 1080p, unless 1080p is specifically required** (final quality confirmation or the pricing benchmark). 1080p is ~2-3x slower.

## Comfy Worker Docker Releases (CRITICAL)

Sogni publishes a single production Comfy worker Docker image that must support
the full GPU fleet: RTX 3090/Ampere, RTX 4090/Ada, RTX 5090/Blackwell, RTX Pro
6000/Blackwell, and H100/Hopper. Do not tag, push, or deploy a production
release built with
`BUILD_FLASH_ATTN=0`; that build arg is only for local debugging. Release builds
must keep FlashAttention enabled so Hopper remains supported, and must preserve
the base image PyTorch/CUDA ABI used by SageAttention and FlashAttention.

Remote GPU development and testing hosts are available through the local SSH
config:

- `ssh allen` and `ssh popos`: Linux RTX 4090 hosts with established
  Docker/Comfy worker layouts and shared-worker precautions. Prefer these hosts
  for Docker builds and production release work because they have substantially
  faster network connections than the local Windows GPU machines.
- `ssh nvidia-4090`: Local-network Windows 11 RTX 4090 host (24 GB VRAM) at
  `192.168.1.73`, reached through the dedicated administrator account
  `codex-ssh`. Key authentication, protected Windows event-log access, Docker,
  the NVIDIA container runtime, and remote reboot privileges are configured.
  This host normally runs the current production `sogni/comfy-worker:latest`
  and is useful as a 4090 control/validation machine, but do not interrupt its
  active worker without checking first.
- `ssh nvidia-5090`: Windows 11 RTX 5090 host (32 GB VRAM), reached through the
  dedicated administrator account `codex-ssh` on the local network. Native
  PowerShell, protected Windows logs, Docker/NVIDIA containers, `nvidia-smi`,
  system-setting changes, and controlled remote reboots are in scope. Do not
  assume Linux paths, the 4090 Docker layout, WSL availability, or an existing
  ComfyUI checkout; inspect and bootstrap the Windows/WSL environment
  deliberately for each task.

The local Windows 4090/5090 hosts have slower network connections than
`allen`/`popos`. Use them primarily for architecture-specific runtime,
image/video quality, driver, Windows, and GPU compatibility validation. The
local RTX 5090 is currently the only easily accessible SM120/5090 test machine,
so preserve its test environment and use it for Blackwell validation rather
than routine builds or large image pulls whenever practical.

On remote build hosts such as `allen` or `popos`, run only one Docker build for a
given release tag at a time. Before starting or restarting a release build,
check for existing `docker build`,
`buildx build`, `nvcc`, and `flash-attention` processes. Duplicate interrupted
builds can stack expensive native compilation jobs and destabilize the machine.

When building on `allen`, take the production worker offline first with
`~/repos/ComfyUI/installer/worker-stop.sh`. After pushing the versioned and
`latest` tags, bring it back with `~/repos/ComfyUI/installer/worker-start.sh`
so it pulls the freshly published `latest` image.

On remote Linux worker hosts such as `allen` or `popos`, treat `~/repos/ComfyUI/installer/` as
protected state, not disposable source checkout clutter. The installer compose
file mounts `./data` and `./data-models`; these directories can contain hundreds
of gigabytes of downloaded model files. Never run broad cleanup/reset commands
that remove or overwrite `installer/`, `installer/data/`, or
`installer/data-models/`. If the checkout needs to be reset for a release build,
limit cleanup to known temporary test directories and preserve the installer
tree unless the user explicitly asks to delete it.

## Video Model FPS Handling (IMPORTANT)

WAN and LTX-2 video models handle fps completely differently in `worker/src/workflows/builder.ts`:

**WAN 2.2 models** (native 16fps):
- `getNativeFps()` returns 16 for `wan_*` workflow IDs
- When `requestedFps > nativeFps` (e.g., 32 > 16), auto-enables FILM interpolation
- Generates at 16fps, then `injectFrameInterpolation()` adds FILM VFI node to double framerate
- Video duration preserved: 81 frames @ 16fps = 5s → ~161 frames @ 32fps = 5s

**LTX-2 models** (native 25fps):
- `getNativeFps()` returns 25 for `ltx2-*` workflow IDs
- `isLtx2Workflow()` check explicitly disables interpolation
- fps passed directly to workflow; natively supports 25fps and 50fps
- `frames / fps = duration` (e.g., 97 frames / 25fps = ~4s)

**Key Code Locations:**
- `builder.ts:70-83` - `getNativeFps()` and `isLtx2Workflow()` functions
- `builder.ts:157-197` - Interpolation decision logic
- `builder.ts:844-888` - `injectFrameInterpolation()` for FILM/RIFE injection

**Sogni Socket Dependency:**
- fps comes from `job.clientParams.fps` (set by Sogni Socket's `buildComfyWorkerJobPayload()`)
- Sogni Socket validates fps using `allowedValues` for WAN (array) or `min/max` for LTX-2 (range)
- If Sogni Socket sends invalid fps (e.g., NaN), the `requestedFps > nativeFps` check fails silently

## LTX-2 Output Dimensions (IMPORTANT)

Callers request **output** dimensions; the graph is configured with **stage-1**
dimensions. LTX-2 renders stage 1 at half size and stage 2 upscales it 2x, so
`builder.ts` halves the request before writing it to `EmptyLTXVLatentVideo`.

**The grid is 64, not 32 and not 128.** The LTX-2 VAE is 32x spatial
(`EmptyLTXVLatentVideo` allocates `[.., height // 32, width // 32]`), and halving
doubles that to a 64px output grid. This matches Lightricks' own reference
pipeline, whose `assert_resolution()` uses divisor 64 for two-stage and 32 for
one-stage, and whose LTX-2.3 default is literally `stage_1_height = 1088 // 2`.
So **1920x1088 and 1088x1920 are the correct "1080p" sizes**, generated at
960x544 and 544x960. ComfyUI's own `video_ltx2_t2v_distilled` template — the
closest official analogue to our distilled graphs — hardcodes
`EmptyLTXVLatentVideo = 960x544` feeding an `LTXVLatentUpsampler`.

Note that the official LTX-2.3 templates wire `Width/Height -> "a/2" ->
EmptyLTXVLatentVideo` with **no rounding at all**, so their own 1280x720 default
silently delivers 1280x704 (`360 // 32 = 11 -> 352 -> x2`). Do not copy that
behaviour; align to the grid explicitly and crop back.

**Exception — union-control v2v (canny/depth/pose/detailer) is 128.** That
IC-LoRA's safetensors metadata declares `reference_downscale_factor=2`, and
`LTXAddVideoICLoRAGuide` raises *"Latent spatial size WxH must be divisible by
latent_downscale_factor"* unless the stage-1 latent dims are even. It is a hard
crash, not a silent rounding.

Never hardcode the grid in the builder — it is declared per template as
`limits.<axis>.step` in `workflows/ltx23/manifest.json` so the advertised
constraint and the enforced one cannot drift apart. Flooring to a hardcoded 64
*after* halving is what silently made the real grid 128 and generated 1088x1920
as 1024x1920 (fixed July 2026).

Off-grid requests (a true 1080x1920) are rendered one grid cell larger and
center-cropped back by an injected `ImageCrop` node before `CreateVideo`. LTX-2
removed the pad-then-crop that LTX-Video 0.9.x had, so the caller must do it —
which is what hosted LTX providers advertising 1080x1920 are also doing.

**Key Code Locations:**
- `builder.ts` - `ltx2OutputGrid()`, `alignOutputToGrid()`, `injectOutputCrop()`
- `worker/test/ltx-dimensions.ts` - `npm run test:ltx-dimensions`, derives the
  required grid from each graph's own IC-LoRA so a mis-declared step fails here
  rather than at render time

**Sogni Socket Dependency:**
- `data/modelTiers.json` `width.step`/`height.step` is the *request* granularity
  (8 for non-v2v LTX so 1080 survives; 128 for v2v). The manifest step is the
  *decode* grid. They are related but not the same number.
- `jobsController.js` `ltx23RenderedMegapixels()` gates VRAM on the grid-aligned
  size the worker actually renders, not the smaller size that was requested.

## Git Workflow

- **Main branch**: `master`
- **Remotes**: `origin` (Sogni-AI fork), `upstream` (comfyanonymous/ComfyUI)
- Upstream releases weekly; this fork syncs while adding video features
- **IMPORTANT**: Never git commit without explicit user request. Always assume the user wants to test changes before committing.

## Adding Models and LoRAs

When adding new models or LoRAs to the platform, update **4 files across 3 repos**:

| Repository | File | Purpose |
|------------|------|---------|
| ComfyUI | `scripts/download_models.py` | MODELS dict, WORKFLOW_MODELS mapping |
| ComfyUI | `scripts/sync_models_to_r2.sh` | R2 sync functions |
| sogni-api | `src/data/comfy-worker-config.json` | Worker download config with R2 URLs |
| sogni-socket | `data/modelTiers.json` | Model generation parameters |

### Automation Script

Use `scripts/add_workflow.py` to generate config entries:
```bash
# Interactive mode
python scripts/add_workflow.py

# Manual mode for known models
python scripts/add_workflow.py --manual --id z-image --type image

# Parse a workflow JSON
python scripts/add_workflow.py --workflow /path/to/workflow.json --type audio
```

### Critical Research Steps (DO NOT SKIP)

Before adding any model, **verify from official sources**:

1. **File structure**: Check HuggingFace repo for exact filenames, paths, and sizes
2. **Model parameters**: Look up recommended steps, guidance, sampler from official docs
3. **CFG support**: Some models (e.g., ACE-Step turbo) have NO CFG/guidance support
4. **Turbo vs Full**: Turbo/distilled models have VERY different parameters than full models

#### NEVER strip the version from a model/LoRA filename

Publish files to R2 under the **author's original filename, version string and
all** — `realism_engine_krea2_v3.1.safetensors`, not `krea2_realism_engine.safetensors`.
Take `files[].name` from the Civitai/HF API response and use it verbatim as
`tensorFile`, `local_path`, and the R2 object key. Do not slugify it into a house
naming convention, do not drop `_v3.1`, do not normalize case.

These files sit on worker disks for months and authors publish new versions
constantly. With the version stripped there is no way to tell which build a
worker is actually holding — just a folder of indistinguishable `.safetensors`.
If a family needs a house prefix, keep the version anyway
(`krea2_realism_engine_v3.1.safetensors`); never drop it. Put the version in the
artist-facing display name too ("Realism Engine v3") so it is visible in the app
and not only on disk.

Renaming after publish is expensive — every worker re-downloads the file, which
for a 1.5 GB LoRA is a real cost. To recover: `rclone copyto` the object to the
correct name server-side (no re-upload), update `comfy-loras-config.json`,
`download_models.py` and `sync_models_to_r2.sh`, push sogni-api urgently, then
delete the wrongly-named object once the deploy has propagated.

### Model Tier Parameters by Type

**Image models** (`modelTiers.json`):
- `steps`: min/max/default (turbo: 4-10, full: 10-50)
- `guidance`: min/max/default (turbo: 0.6-1.6, full: 1-10)
- `comfySampler`, `comfyScheduler`: allowed values and defaults
- `shift`: For Z-Image models (default: 3.0)

**Video models**:
- All image params plus: `width`, `height`, `frames`, `fps`, `strength`
- WAN uses `fps.allowed` array, LTX-2 uses `fps.min/max` range

**Audio models** (ACE-Step):
- `steps`: 4-16 for turbo (default 8)
- `duration`: 10-600 seconds
- `sampleRate`: [44100, 48000]
- `lyricsStrength`: 0.0-10.0
- **NO guidance/CFG** for turbo models (model handles this internally)
- **NO bpm parameter** (generated by model's language component)

### Shared Model Handling

For models shared across workflows (e.g., text encoders, VAEs):
- Create a `*-shared` group in `download_models.py`
- `get_models_for_workflow()` deduplicates by `local_path`
- Worker config uses `destinationFolder + tensorFile` as full path (allows same filename in different folders)

### Step-by-Step Process

1. **Research** model on HuggingFace, official docs, and ComfyUI integration
2. **Add to `download_models.py`**:
   - Add model group to `MODELS` dict with HF repo, filename, local_path, size
   - Add workflow mapping to `WORKFLOW_MODELS` dict
   - Update aggregate workflows (`all-image`, `all-video`, `all-audio`, `all`)
3. **Add to `sync_models_to_r2.sh`**:
   - Create `sync_<model>()` function
   - Add to case statement and `--all` option
4. **Create workflow templates** in `workflows/<type>/`:
   - Create workflow JSON file(s) (e.g., `model_t2i.json`, `model_i2i.json`)
   - Update `workflows/<type>/manifest.json` with parameter mappings
5. **Run on a persistent NVIDIA test worker (never on a Mac)**:
   - SSH to the designated 3090/4090/5090 host first; model files must be downloaded, retained, hashed, and tested there
   - `python scripts/download_models.py --workflow <name>` to download from HF
   - `./scripts/sync_models_to_r2.sh --<model>` to upload to R2
   - Calculate SHA256: `sha256sum models/path/to/model.safetensors`
6. **Update `comfy-worker-config.json`** in sogni-api:
   - Add download group with R2 URLs (never HuggingFace URLs)
   - Add workflowDependencies entry
   - **Add SHA256 hash** after download/sync
7. **Update `modelTiers.json`** in sogni-socket with verified parameters
8. **CRITICAL: Update `appModel.js`** in sogni-socket (see Gotchas below)
9. **Validate**: Run syntax checks and audit all connections

**R2 URL format**: `https://pub-5bc58981af9f42659ff8ada57bfea92c.r2.dev/ComfyUI/{path}`

### GOTCHAS - Common Mistakes When Adding Models

#### 1. Missing sogni-socket appModel.js Registration (CRITICAL!)

**Problem**: Models in `modelTiers.json` are NOT automatically available to users. They must be registered in `sogni-socket/models/appModel.js`.

**Files to update in appModel.js**:
```javascript
// For IMAGE models, add to these arrays:
const MODELS_WITH_EXTENDED_SIZES = ['existing...', 'new_model_id'];
const comfyImageModelIds = ['existing...', 'new_model_id'];

// For ALL models (image, video, audio), add to models.push():
models.push(
  ...[
    {
      modelId: 'new_model_id',
      modelShortName: 'Display Name',
      type: 'image',  // or 'video' or 'audio'
      tier: modelTiers.new_model_id,  // or modelTiers['new_model_id'] for IDs with dots
      fastOnly: true,
    },
  ]
);
```

#### 2. Workflow Template Files Required

**Problem**: Config entries alone don't create working workflows. You need actual JSON files.

**Required files for each model**:
- `workflows/<type>/<model>_t2i.json` - Text-to-image/video/audio
- `workflows/<type>/<model>_i2i.json` - Image-to-image (if applicable)
- `workflows/<type>/manifest.json` - Parameter mappings entry

**Manifest entry must include**:
- `id`, `workflowId`, `variant`, `path`, `version`
- `parameters` - Maps job params to workflow node IDs
- `limits` - Min/max/default for each parameter
- `allowedValues` - Arrays for sampler/scheduler choices

#### 3. AIO vs Split Files Decision

**Use AIO (All-In-One) checkpoint when**:
- Only ONE variant of the model exists (no turbo/non-turbo split)
- Official source provides AIO format (e.g., Comfy-Org repackaged)
- Simpler is better - fewer files to manage

**Use split files when**:
- Multiple variants share components (e.g., Z-Image turbo + non-turbo share text encoder + VAE)
- Significant storage savings (>5GB shared)
- Components may be updated independently

#### 4. Cross-File Consistency

**Model filenames must match exactly across**:
- Workflow JSON: `"unet_name": "model.safetensors"`
- download_models.py: `"local_path": "models/folder/model.safetensors"`
- comfy-worker-config.json: `"destinationFolder" + "tensorFile"`

**Audit command**:
```python
# Workflow expects: models/checkpoints/model.safetensors
# Config provides: destinationFolder/tensorFile
# These must match!
```

#### 5. SHA256 Hashes

**Problem**: `comfy-worker-config.json` should have SHA256 hashes for integrity verification.

**When to add**: After downloading and syncing to R2 (not before, since sizes may differ slightly).

```bash
sha256sum models/checkpoints/model.safetensors
# Add to comfy-worker-config.json: "sha256": "abc123..."
```

#### 6. Node Class Type Verification

**Problem**: Workflows reference node class types that may not exist in your ComfyUI version.

**Verify before using**:
```bash
grep -r '"NodeClassName"' --include="*.py" comfy/ comfy_extras/
```

**Common audio nodes** (ACE-Step):
- `CheckpointLoaderSimple` - Standard, works for AIO checkpoints
- `TextEncodeAceStepAudio` - ACE-specific text encoder
- `EmptyAceStepLatentAudio` - ACE-specific latent
- `VAEDecodeAudio` - Audio VAE decoder
- `SaveAudio` - Audio output

#### 7. Workflow Connection Audit

**Every workflow must be audited for**:
- All node references exist: `["node_id", output_index]`
- Output indices are valid for the node type
- No orphaned nodes or missing connections

**Quick audit script**:
```python
import json
with open('workflow.json') as f:
    wf = json.load(f)
nodes = set(wf.keys())
for node_id, node in wf.items():
    for input_name, value in node.get('inputs', {}).items():
        if isinstance(value, list) and len(value) == 2:
            if value[0] not in nodes:
                print(f"ERROR: {node_id}.{input_name} -> missing node {value[0]}")
```

#### 8. Model Tier Required Fields

**All models require**:
- `benchmark.sec` - Base pricing calculation
- `steps.min`, `steps.max`, `steps.default`
- `comfySampler.allowed`, `comfySampler.default`
- `comfyScheduler.allowed`, `comfyScheduler.default`

**Image models also require**:
- `guidance.min`, `guidance.max`, `guidance.default`, `guidance.decimals`
- `defaultSize` (optional but recommended)

**Audio models require**:
- `type: "audio"` (explicit)
- `duration.min`, `duration.max`, `duration.default`
- `sampleRate.allowed`, `sampleRate.default`
- May have NO guidance (turbo models)

### Pre-Testing Checklist

Run this checklist before testing new models:

```bash
# 1. Validate all JSON files
python3 -c "import json; json.load(open('file.json'))"

# 2. Check workflow connections (see audit script above)

# 3. Verify model filenames match across all configs

# 4. Confirm sogni-socket appModel.js has:
#    - Model in comfyImageModelIds (for image) or equivalent
#    - Model in MODELS_WITH_EXTENDED_SIZES (if applicable)
#    - Model entry in models.push()

# 5. Verify modelTiers.json has all required fields

# 6. Check comfy-worker-config.json workflowDependencies
```

## Model Paths

Models go in subdirectories of `models/`:
- `checkpoints/` - Main model files (.ckpt, .safetensors)
- `vae/` - VAE models
- `loras/` - LoRA adapters
- `clip/` - CLIP text encoders

Configure additional paths in `extra_model_paths.yaml` (copy from `extra_model_paths.yaml.example`).

<!-- BEGIN SOGNI-CODE-GRAPH (generated by sogni-agent-knowledge/scripts/stamp-footer.mjs — safe to re-run) -->
## Cross-repo context

Use `sogni repo ComfyUI` and `sogni graphify query ComfyUI "<question>"` before broad scans.
<!-- END SOGNI-CODE-GRAPH -->
