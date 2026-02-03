# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

ComfyUI is a modular visual AI engine using a node/graph-based interface for generative AI workflows. Supports image generation (SD, SDXL, Flux, Qwen), video generation (Wan 2.2, LTX-Video, Hunyuan Video), audio, and 3D models. This is a fork (Sogni-AI) that maintains upstream compatibility while adding video processing features.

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

## Git Workflow

- **Main branch**: `master`
- **Remotes**: `origin` (Sogni-AI fork), `upstream` (comfyanonymous/ComfyUI)
- Upstream releases weekly; this fork syncs while adding video features
- **IMPORTANT**: Never git commit without explicit user request. Always assume the user wants to test changes before committing.

## Adding Models and LoRAs

When adding new models or LoRAs to the platform, follow this process:

1. **Add to download scripts** in this repo:
   - `download_models.py` - Add download entry with HuggingFace source URL
   - `sync_models_to_r2.sh` - Add sync entry to upload to Cloudflare R2

2. **Run scripts on test machine**:
   - Run `download_models.py` to fetch assets from HuggingFace
   - Run `sync_models_to_r2.sh` to upload to Cloudflare R2

3. **Update Sogni API config** (`../sogni-api/src/data/`):
   - Models: `comfy-worker-config.json` - Use R2 URLs, never HuggingFace
   - LoRAs: `comfy-loras-config.json` - Runtime downloadable LoRAs with R2 URLs

**R2 URL format**: `https://models.sogni.ai/{path}` (always use this, never HuggingFace URLs in production configs)

## Model Paths

Models go in subdirectories of `models/`:
- `checkpoints/` - Main model files (.ckpt, .safetensors)
- `vae/` - VAE models
- `loras/` - LoRA adapters
- `clip/` - CLIP text encoders

Configure additional paths in `extra_model_paths.yaml` (copy from `extra_model_paths.yaml.example`).
