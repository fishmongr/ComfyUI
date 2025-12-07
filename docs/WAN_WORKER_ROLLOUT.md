# Wan 2.2 Comfy Worker – Validation & Rollout Playbook

## Overview
- **Worker type**: `Wan2.2.Comfy.Video.FastWorker`
- **Entrypoint**: `scripts/wan_worker_boot.sh`
- **Supervisor**: `worker/src/wan2.2/index.ts` (compiled to `worker/dist/wan2.2/index.js`)
- **Templates**: `workflows/wan2.2/manifest.json`

## Boot & Prewarm Checklist
1. **Container ENV**
   - `API_KEY`, `NFT_TOKEN_ID`, `SOGNI_ENV`
   - `WAN_WORKFLOW_GROUP` (`t2v`, `s2v`, `animate` or `all`)
   - Optional: `WAN_MODELS_DIR`, `WAN_SKIP_DOWNLOAD=1`
2. **GPU validation**
   - `nvidia-smi` invoked inside `wan_worker_boot.sh`
   - Abort if device missing or driver unavailable.
3. **Model sync**
   - `python scripts/download_models.py --workflow <group>` (prewarm flag available via `WAN_PREWARM_HOOK`).
4. **Comfy server start**
   - `python main.py --listen 0.0.0.0 --port 8188 --disable-gui`
   - Readiness probe: `GET /system_stats?client_id=<UUID>`.
5. **Supervisor start**
   - Node process uses `@stable-canvas/comfyui-client` for HTTP+WS.
   - Registers with Sogni only after Comfy readiness confirmed.

## Workflow Template Management
- Canonical templates live in `workflows/wan2.2`.
- `manifest.json` maps:
  - Workflow type (`t2v`, `s2v`, `animate-move`, `animate-mix`)
  - Parameter hooks (width/height/frames/seed/fps/prompts).
  - Required assets (audio, character image, driving video).
- To add/update a template:
  1. Export API JSON from Comfy.
  2. Save under `workflows/wan2.2/<name>.json`.
  3. Update manifest with node/field mappings and defaults.
  4. Rebuild worker (`npm run build`) so `worker/dist` stays in sync.

## Test Matrix
| Scope | Goal | How |
|-------|------|-----|
| **Template smoke** | Ensure JSON is valid | `python scripts/generate_wan22_text_video.py` with `--comfy-url` hitting local server; confirm prompt queues. |
| **Supervisor unit** | Verify config & manifest parsing | `npm run build` (tsc) + `node --loader ts-node/esm worker/src/wan2.2/index.ts --dry-run` (todo) to ensure templates resolve. |
| **Integration – T2V** | End-to-end queue, progress, artifact upload | 1) Start Comfy headless, 2) run worker (`WAN_WORKFLOW_GROUP=t2v`), 3) submit mock Sogni job via ws replay script (to be ported from `automatic-query`). Capture `jobState`/`jobResult`. |
| **Integration – S2V** | Asset download (audio + ref image) | Provide signed URLs that return deterministic fixtures; assert `/history/<prompt_id>` contains video artifacts. |
| **Animate Mix/Move** | Multi-asset injection | Validate that `characterImage` + `drivingVideo` keys propagate into `LoadImage`/`LoadVideo` nodes. Confirm pose extraction nodes run (GPU VRAM > 24 GB required). |
| **Cancel flow** | Ensure `JobRunner.cancel` interrupts Comfy | Issue `jobCancel` via Sogni socket; verify `POST /interrupt` triggered and job transitions to `jobError`. |
| **Performance** | Baseline RTX 5090 throughput | Use docs/benchmarks schedule: 5s clip <= 160 s end-to-end. Record GPU util & memory. |

## Observability & Health
- **Logs**: Prefixed with `[wan-worker][ISO timestamp]`. Key messages:
  - `Starting job <id>`, `jobCompleted`, upload failures.
  - GPU or model download failures escalate to process exit.
- **Comfy telemetry**: session monitors `status.exec_info.queue_remaining`.
- **Metrics to capture** (pipe into existing logger/DD):
  - Queue latency, execution duration, artifact upload seconds.
  - GPU VRAM usage via `nvidia-smi --query-gpu=memory.used`.
- **Alerting triggers**:
  - Readiness probe > 60 s.
  - Consecutive job failures (>=3) with same template.
  - Upload failures >5 % per hour.

## Rollout Steps
1. **Local dry run**
   - Run `scripts/wan_worker_boot.sh` on dev box with dummy API creds + mocked Sogni server.
2. **Staging worker**
   - Build Docker image from `Dockerfile.wan-fast-worker`.
   - Push to staging registry, deploy with `WAN_SKIP_DOWNLOAD=1` if models baked into layer.
   - Register new capability `Wan2.2.Comfy.Video.FastWorker`.
3. **Canary jobs**
   - Route ≤5 % of Wan traffic (per workflow type) through Comfy worker.
   - Monitor job latency + GPU metrics vs Automatic1111 baseline.
4. **Production ramp**
   - Increase share per GPU flavor (5090 first, then 4090/RTX 6000) once success rate ≥99 %.
5. **Template governance**
   - Any Comfy/custom-node bump requires regenerating templates + manifest version bump.
   - Store template hashes in deployment metadata for drift detection.

## Future Work
- Add automated manifest validation (ts-node script).
- Port automatic-query’s job replay harness to exercise worker without Sogni socket.
- Explore dynamic template selection per GPU (resolution caps, frame ceilings).


