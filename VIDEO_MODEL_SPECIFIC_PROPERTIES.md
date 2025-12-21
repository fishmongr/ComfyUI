# Video Model-Specific Properties in Sogni Socket

This document lists properties that Sogni Socket parses from `projectRequest` that are unique to specific types of video models.

## Asset Flags (Boolean Properties)

These are parsed from `keyFrames[0]` and converted to asset references:

### I2V (Image-to-Video) Models
- **`hasReferenceImage`** (boolean)
  - Maps to: `referenceImage` asset
  - Required: At least ONE of `hasReferenceImage` OR `hasReferenceImageEnd` must be present for non-test jobs
  - Location: `jobsController.js:2354, 2362-2372`
  - Asset mapping: `comfyWorkerPayload.js:94-102`

- **`hasReferenceImageEnd`** (boolean)
  - Maps to: `referenceImageEnd` asset
  - Required: At least ONE of `hasReferenceImage` OR `hasReferenceImageEnd` must be present for non-test jobs
  - Location: `jobsController.js:2355, 2362-2372`
  - Asset mapping: `comfyWorkerPayload.js:105-112`
  - Note: Used for interpolation between two images

### S2V (Sound-to-Video) Models
- **`hasReferenceImage`** (boolean)
  - Maps to: `referenceImage` asset
  - Required: BOTH `hasReferenceImage` AND `hasReferenceAudio` must be present (or both missing for test jobs)
  - Location: `jobsController.js:2354, 2386-2397`
  - Asset mapping: `comfyWorkerPayload.js:94-102`

- **`hasReferenceAudio`** (boolean)
  - Maps to: `audio` asset
  - Required: BOTH `hasReferenceImage` AND `hasReferenceAudio` must be present (or both missing for test jobs)
  - Location: `jobsController.js:2356, 2386-2397`
  - Asset mapping: `comfyWorkerPayload.js:114-122`

### Animate Models (animate-move, animate-replace)
- **`hasReferenceImage`** (boolean)
  - Maps to: `referenceImage` asset (character image)
  - Required: BOTH `hasReferenceImage` AND `hasReferenceVideo` must be present (or both missing for test jobs)
  - Location: `jobsController.js:2354, 2373-2385`
  - Asset mapping: `comfyWorkerPayload.js:94-102`

- **`hasReferenceVideo`** (boolean)
  - Maps to: `video` asset (driving video for animate-move, source video for animate-replace)
  - Required: BOTH `hasReferenceImage` AND `hasReferenceVideo` must be present (or both missing for test jobs)
  - Location: `jobsController.js:2357, 2373-2385`
  - Asset mapping: `comfyWorkerPayload.js:125-132`

### T2V (Text-to-Video) Models
- **No required assets** - T2V models don't require any asset flags

---

## Model-Specific Parameters

### S2V Models Only
- **`audioStart`** (float)
  - Description: Audio start time in seconds (where to begin reading audio)
  - Default: 0.0
  - Location: `workflows/wan2.2/manifest.json` (s2v workflows only)
  - Node mapping: `{ "node": "121", "path": "inputs.start_index" }`
  - Passed through: Worker builder automatically applies this from `clientParams` if present

- **`audioDuration`** (float)
  - Description: Duration of audio to use in seconds
  - Default: Calculated from frames/fps if not provided
  - Location: `workflows/wan2.2/manifest.json` (s2v workflows only)
  - Node mapping: `{ "node": "121", "path": "inputs.duration" }`
  - Passed through: Worker builder automatically applies this from `clientParams` if present
  - Note: For batch workflows, default is 14.4375 seconds

### Animate Replace Models Only
- **`sam2Coordinates`** (string)
  - Description: SAM2 click coordinates for character detection (JSON array of {x, y} objects)
  - Default: `[{"x": 416, "y": 608}]` (typically center of frame)
  - Format: JSON string, e.g., `[{"x": 416, "y": 608}]`
  - Location: `workflows/wan2.2/manifest.json` (animate-replace workflows only)
  - Node mapping: `{ "node": "95", "path": "inputs.coordinates_positive" }`
  - Passed through: Worker builder automatically applies this from `clientParams` if present
  - Note: Used to identify which character in the source video to replace

---

## Model-Specific Validation Rules

### Frames Max Value
- **Extended frames models** (s2v, animate-move, animate-replace): max 321 frames
- **Standard models** (t2v, i2v): max 161 frames
- Location: `jobsController.js:2212-2215`

### Steps Defaults
- **Animate models** (even lightx2v): default 6 (but still min 4, max 8 for lightx2v)
- **Other lightx2v models**: default 4
- **Regular models**: default 20
- Location: `jobsController.js:2255-2270`

### Shift Defaults
- **Regular models**: default 8
- **Speed lora (lightx2v)**: default 5, EXCEPT:
  - S2V speed models: default 8
  - Animate speed models: default 8
- Location: `jobsController.js:2234-2253`

### GuidanceScale Ranges
- **Regular models**: range 0.7-8.0, step 0.01, default 1.0
- **LoRA version (lightx2v)**: range 0.7-1.6, step 0.01, default 1.0
- Location: `jobsController.js:2325-2351`

### Sampler Defaults
- **S2V models**: default `uni_pc`
- **All other models**: default `euler`
- Location: `jobsController.js:2282-2315`

---

## Code References

### Sogni Socket
- **Asset validation**: `controllers/jobsController.js:2353-2399`
- **Asset mapping**: `helpers/comfyWorkerPayload.js:88-136`
- **Parameter passing**: `helpers/comfyWorkerPayload.js:142-192`

### Node Supervisor (Worker)
- **Asset requirements**: `worker/src/jobRunner.ts:65-71`
- **Test job detection**: `worker/src/jobRunner.ts:85-150`
- **Parameter application**: `worker/src/workflows/builder.ts:208-224`

### Workflow Manifests
- **Parameter definitions**: `workflows/wan2.2/manifest.json`
- **Asset definitions**: `workflows/wan2.2/manifest.json` (assets section)

---

## Summary Table

| Model Type | Required Assets | Optional Parameters | Special Validation |
|------------|----------------|-------------------|-------------------|
| **T2V** | None | - | - |
| **I2V** | At least ONE of:<br/>- `hasReferenceImage`<br/>- `hasReferenceImageEnd` | - | - |
| **S2V** | BOTH required:<br/>- `hasReferenceImage`<br/>- `hasReferenceAudio` | `audioStart`, `audioDuration` | Max frames: 321 |
| **animate-move** | BOTH required:<br/>- `hasReferenceImage`<br/>- `hasReferenceVideo` | - | Max frames: 321<br/>Steps default: 6 (lightx2v) |
| **animate-replace** | BOTH required:<br/>- `hasReferenceImage`<br/>- `hasReferenceVideo` | `sam2Coordinates` | Max frames: 321<br/>Steps default: 6 (lightx2v) |

---

## Notes

1. **Test Jobs**: If ALL required assets are missing, the job is treated as a test job and Node Supervisor substitutes placeholder assets. If only SOME required assets are present (partial), the job is invalid and will fail.

2. **Asset Flags vs Assets**: The SDK sets boolean flags (`hasReferenceImage`, etc.) in `keyFrames[0]`, which Sogni Socket converts to asset references in the worker payload.

3. **Parameter Passing**: Model-specific parameters like `audioStart`, `audioDuration`, and `sam2Coordinates` are passed through from `clientParams` to the workflow nodes automatically by the worker builder if they're defined in the manifest.

4. **Parameter Name Mapping**: Sogni Socket uses `guidanceScale` in requests, which maps to `cfg` in the worker payload (not `guidance`).

