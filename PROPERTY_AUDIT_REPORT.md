# Property Audit Report: CSV vs Sogni Socket Validation

**Date**: 2025-01-XX  
**Audited Files**:
- `model_properties.csv` (ComfyUI)
- `helpers/comfyWorkerPayload.js` (Sogni Socket)
- `controllers/jobsController.js` (Sogni Socket)

---

## Summary

This audit compares the properties documented in `model_properties.csv` against the actual validation implementation in the Sogni Socket project. The audit identifies:
- Missing properties
- Properties with different names
- Different default values
- Different validation rules (min/max/step)
- Missing allowed values

---

## Critical Discrepancies

### 1. **Steps Parameter**

**Status**: ✅ **RESOLVED** - Validation now properly enforces model-specific ranges:
- **Regular models**: min 20, max 40, default 20
- **Speed lora (lightx2v)**: min 4, max 8, default 4 (6 for animate models)

**Location**: `jobsController.js:2248-2271`

**Node Supervisor Behavior**: For 2-pass workflows (T2V, I2V), steps are automatically split in half between high and low noise passes (`worker/src/workflows/builder.ts:171-200`).

**Recommendation**: Update CSV to document min/max ranges for steps.

---

### 2. **Shift Parameter**

**Status**: ✅ **RESOLVED** - Default logic updated with model-specific rules:
- **Regular models**: Default 8
- **Speed lora (lightx2v)**: Default 5, EXCEPT for s2v and animate models which use default 8
- Range: 1-8, step 0.1

**Location**: `jobsController.js:2234-2246`

**Recommendation**: Update CSV to reflect default logic.

---







---

### 3. **Guidance/CFG Parameter**

**Status**: ✅ **RESOLVED** - Validation now properly implemented with model-specific ranges and defaults:
- **Regular models**: Range 0.7-8.0, step 0.01, defaults vary by model type (t2v: 3.5, i2v: 4.0, s2v: 6.0, animate: 4.0)
- **LoRA version (lightx2v)**: Range 0.7-1.6, step 0.01, default 1.0
- Uses `guidanceScale` parameter name in Sogni Socket, maps to `cfg` in worker payload (not `guidance`)

**Location**: `jobsController.js:2367-2408`, `comfyWorkerPayload.js:170-172`

**Recommendation**: 
- Document that Sogni Socket accepts `guidanceScale` parameter
- Note that it maps to `cfg` in the worker (not `guidance`)
- Update CSV to reflect validation ranges and model-specific defaults

---

### 5. **FPS Parameter - Missing Allowed Value**

**CSV Documentation**: `fps` = `16` (typically 16)  
**Sogni Socket Validation**: `fps` allowedValues = `[16, 32]`, default = `16`

**Locations**:
- `comfyWorkerPayload.js:23`: `fps: { allowedValues: [16, 32], default: 16 }`
- `jobsController.js:2227-2228`: `const rawFps = Number(kf.fps) || 16; videoFps = rawFps === 32 ? 32 : 16;`

**Impact**: MEDIUM - Users can request fps=32, but CSV doesn't document this.

**Recommendation**: Update CSV to show allowedValues: `[16, 32]` for fps.

---

### 6. **Width/Height Default Values - Inconsistency**

**CSV Documentation**: 
- T2V: width=640, height=640
- I2V: width=640, height=640
- S2V: width=640, height=640
- Animate: width=640, height=640

**Sogni Socket Validation**: 
- Default width = `640` (if not provided or 0)
- Default height = `640` (if not provided or 0)

**Location**: `jobsController.js:2168-2194`
```javascript
if (!rawWidth) {
  width = 640;
} else {
  // validation...
}
if (!rawHeight) {
  height = 640;
} else {
  // validation...
}
```

**Impact**: MEDIUM - Default values differ between documentation and validation.

**Recommendation**: Document that Sogni Socket defaults to 640x640, but workflow manifests may have different defaults.

---


## Missing Properties

### 1. **guidanceScale Parameter Name**

**Status**: Missing from CSV  
**Sogni Socket**: Uses `guidanceScale` in request, maps to `cfg` in worker (not `guidance`)

**Location**: `jobsController.js:2333`, `comfyWorkerPayload.js:170-172`

**Recommendation**: Add note that Sogni Socket accepts `guidanceScale` parameter name, which maps to `cfg` in ComfyUI workflows.

---

### 4. **Sampler and Scheduler Parameters**

**Status**: Missing from CSV  
**Sogni Socket**: Validates and provides defaults for `sampler` and `scheduler` parameters

**Location**: `jobsController.js:2275-2323`

**Validation Rules**:
- **Sampler defaults**: `euler` for all models except S2V which uses `uni_pc`
- **Scheduler default**: `simple` for all models
- **Allowed samplers**: `euler`, `euler_ancestral`, `heun`, `lms`, `dpm_2`, `dpm_2_ancestral`, `dpm_fast`, `dpm_adaptive`, `dpmpp_2s_ancestral`, `dpmpp_sde`, `dpmpp_sde_gpu`, `dpmpp_2m`, `dpmpp_2m_sde`, `dpmpp_2m_sde_gpu`, `dpmpp_3m_sde`, `dpmpp_3m_sde_gpu`, `ddpm`, `uni_pc`, `lcm`
- **Allowed schedulers**: `simple`, `normal`, `karras`, `exponential`, `sgm_uniform`, `ddim_uniform`, `beta`

**Recommendation**: Add `sampler` and `scheduler` parameters to CSV with allowed values and defaults.

---

### 2. **audioStart/audioDuration Validation**

**Status**: ✅ **RESOLVED** - Now validated in Sogni Socket  
**Sogni Socket**: 
- `audioStart`: Must be >= 0, default 0.0 (for S2V models only)
- `audioDuration`: Must be > 0, no default (for S2V models only)

**Location**: `jobsController.js:2410-2430`

**Recommendation**: Update CSV to document validation rules for S2V models.

---

### 3. **sam2Coordinates Validation**

**Status**: ✅ **RESOLVED** - Now validated in Sogni Socket  
**Sogni Socket**: 
- Must be a valid JSON string
- Must be an array of objects with `{x, y}` coordinates
- Coordinates must be non-negative numbers
- Array must contain at least one coordinate object

**Location**: `jobsController.js:2432-2465`

**Recommendation**: Update CSV to document validation rules and expected format for animate-replace models.

---

## Parameter Name Mappings

### Sogni Socket → Worker Parameter Names

| Sogni Socket Parameter | Worker Parameter | Notes |
|------------------------|------------------|-------|
| `guidanceScale` | `cfg` | Mapped in `comfyWorkerPayload.js` (maps to `cfg`, not `guidance`) |
| `sampler` | `sampler` | Passed through directly, validated in `jobsController.js` |
| `scheduler` | `scheduler` | Passed through directly, validated in `jobsController.js` |
| `hasReferenceImage` | `referenceImage` (asset) | Boolean flag → asset reference |
| `hasReferenceImageEnd` | `referenceImageEnd` (asset) | Boolean flag → asset reference |
| `hasReferenceAudio` | `audio` (asset) | Boolean flag → asset reference |
| `hasReferenceVideo` | `video` (asset) | Boolean flag → asset reference |

**Location**: `comfyWorkerPayload.js:81-127`

---

## Validation Rules Summary

### Video Models (All WAN v2.2)

| Parameter | CSV Min | CSV Max | CSV Default | Validation Min | Validation Max | Validation Default | Status |
|-----------|---------|---------|-------------|---------------|----------------|---------------------|--------|
| width | 480 | 1536 | varies | 480 | 1536 | 640 | ⚠️ Default differs |
| height | 480 | 1536 | varies | 480 | 1536 | 640 | ⚠️ Default differs |
| frames | **1** | 161/321 | 81 | **17** | 161/321 | 81 | ❌ Min differs |
| fps | - | - | 16 | - | - | 16 | ⚠️ Missing allowedValues |
| steps (lightning) | - | - | 4 | **4** | **8** | 4 (6 for animate) | ✅ Updated |
| steps (full) | - | - | 20 | **20** | **40** | 20 | ✅ Updated |
| shift | - | **8.0** | varies | 1 | **8** | 8 | ✅ Updated |
| guidanceScale (regular) | - | - | varies | **0.7** | **8.0** | **1.0** | ✅ Updated |
| guidanceScale (lightx2v) | - | - | varies | **0.7** | **1.6** | **1.0** | ✅ Updated |
| sampler | - | - | - | - | - | euler (uni_pc for S2V) | ⚠️ Missing from CSV |
| scheduler | - | - | - | - | - | simple | ⚠️ Missing from CSV |

---

## Recommendations

### High Priority

1. **Update frames min value**: Change from `1` to `17` for all video models
2. **Update steps ranges**: Document min/max ranges:
   - Regular models: min 20, max 40, default 20
   - Speed lora (lightx2v): min 4, max 8, default 4 (6 for animate models)
3. **Update guidanceScale validation**: Document ranges and model-specific defaults:
   - Regular models: 0.7-8.0, step 0.01, defaults: t2v (3.5), i2v (4.0), s2v (6.0), animate (4.0)
   - LoRA version (lightx2v): 0.7-1.6, step 0.01, default 1.0
4. **Document guidanceScale parameter**: Add note about `guidanceScale` parameter name in Sogni Socket (maps to `cfg` in worker)
5. **Add sampler/scheduler parameters**: Document allowed values and defaults

### Medium Priority

6. **Document fps allowedValues**: Add `[16, 32]` to fps parameter documentation
7. **Clarify default dimensions**: Document that Sogni Socket defaults to 640x640, but workflow defaults may differ
8. **Update shift documentation**: Document default logic: 8 for regular models, 5 for speed lora (except s2v/animate which use 8)
9. **Document audioStart/audioDuration**: Add validation rules for S2V models
10. **Document sam2Coordinates**: Add validation rules and expected JSON format for animate-replace models

---

## Code References

### Sogni Socket Validation Code

1. **comfyWorkerPayload.js**:
   - Lines 19-27: `VIDEO_PARAM_CONSTRAINTS` definition
   - Lines 36-67: `validateParam` function
   - Lines 81-127: `buildAssetsArray` function
   - Lines 144-163: Parameter mapping in `buildComfyWorkerJobPayload`

2. **jobsController.js**:
   - Lines 2164-2194: Video width/height validation
   - Lines 2200-2224: Video frames validation
   - Lines 2229-2232: Video fps validation
   - Lines 2234-2246: Video shift validation (model-specific defaults)
   - Lines 2248-2271: Video steps validation (model-specific ranges)
   - Lines 2275-2323: Sampler and scheduler validation with defaults
   - Lines 2367-2408: Video guidanceScale validation (model-specific ranges and defaults)
   - Lines 2410-2430: audioStart and audioDuration validation (S2V models)
   - Lines 2432-2465: sam2Coordinates validation (animate-replace models)
   - Lines 2346-2349: Asset flag reading

---

## Notes

- The CSV appears to be based on workflow manifest defaults, while Sogni Socket has its own validation layer
- Some parameters have different names in Sogni Socket requests vs worker payloads (e.g., `guidanceScale` → `cfg`)
- Default values may differ between Sogni Socket validation and workflow manifests
- The validation code enforces stricter rules than what's documented in the CSV
- **Recent Updates (2025-01-XX)**:
  - ✅ Steps validation now properly enforces model-specific ranges
  - ✅ GuidanceScale validation updated with new ranges (0.7-8.0 for regular, 0.7-1.6 for LoRA) and model-specific defaults
  - ✅ Shift default logic updated with model-specific rules
  - ✅ Sampler and scheduler validation added with allowed values and defaults
  - ✅ audioStart and audioDuration validation added for S2V models
  - ✅ sam2Coordinates validation added for animate-replace models
  - ✅ Manifest defaults updated to match workflow JSON files
  - ✅ All parameters now properly validated and passed to Node Supervisor

---

## Next Steps

1. Update `model_properties.csv` with corrected values
2. Add a column or section documenting Sogni Socket-specific parameter names
3. Add validation rules column to CSV
4. Consider creating separate documentation for Sogni Socket API vs Worker API

