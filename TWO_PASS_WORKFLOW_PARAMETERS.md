# Two-Pass Workflow Parameters: cfg, sampler, and scheduler

## Overview

WAN 2.2 **T2V** (text-to-video) and **I2V** (image-to-video) workflows use a **2-pass sampling** approach:

1. **High Noise Pass**: Generates overall structure and motion (steps 0 to steps/2)
2. **Low Noise Pass**: Refines details and coherence (steps steps/2 to steps)

## Parameter Application Strategy

### Research Findings

Based on analysis of the default workflow files and best practices:

**Both passes should use the SAME values** for `cfg`, `sampler`, and `scheduler`.

### Evidence from Default Workflows

#### T2V Default (Lightning)
- **High Noise Pass** (node 81): `cfg: 1.0`, `sampler_name: "euler"`, `scheduler: "simple"`
- **Low Noise Pass** (node 78): `cfg: 1.0`, `sampler_name: "euler"`, `scheduler: "simple"`
- ✅ **Same values for both passes**

#### T2V Full
- **High Noise Pass** (node 81): `cfg: 3.5`, `sampler_name: "euler"`, `scheduler: "simple"`
- **Low Noise Pass** (node 78): `cfg: 3.5`, `sampler_name: "euler"`, `scheduler: "simple"`
- ✅ **Same values for both passes**

#### I2V Full
- **High Noise Pass** (node 84): `cfg: 4.0`, `sampler_name: "euler"`, `scheduler: "simple"`
- **Low Noise Pass** (node 87): `cfg: 4.0`, `sampler_name: "euler"`, `scheduler: "simple"`
- ✅ **Same values for both passes**

### Why Same Values for Both Passes?

1. **Consistency**: Using the same sampler and scheduler ensures consistent denoising behavior across both passes
2. **Stability**: Different samplers/schedulers between passes can cause artifacts or inconsistencies
3. **CFG Alignment**: Same CFG value ensures consistent prompt adherence throughout the generation
4. **Workflow Design**: The 2-pass approach splits the **steps** (not the parameters), allowing the model to focus on structure first, then details

### What Changes Between Passes?

- **Steps**: Split in half (e.g., 20 steps = 10 high + 10 low)
- **Models**: Different UNet models (high_noise vs low_noise)
- **LoRAs**: Different LoRAs (high_noise vs low_noise)
- **Noise State**: High pass adds noise, low pass continues from high pass output

### What Stays the Same?

- **CFG**: Same value for both passes
- **Sampler**: Same sampler for both passes
- **Scheduler**: Same scheduler for both passes
- **Prompts**: Same positive/negative prompts
- **Seed**: Same seed (though noise_seed differs)

---

## Current Implementation

### Manifest Configuration

For 2-pass workflows (T2V, I2V), parameters are defined as **arrays** pointing to both nodes:

```json
{
  "cfg": [
    { "node": "84", "path": "inputs.cfg" },      // High noise pass
    { "node": "87", "path": "inputs.cfg" }       // Low noise pass
  ],
  "sampler": [
    { "node": "84", "path": "inputs.sampler_name" },  // High noise pass
    { "node": "87", "path": "inputs.sampler_name" }   // Low noise pass
  ],
  "scheduler": [
    { "node": "84", "path": "inputs.scheduler" },     // High noise pass
    { "node": "87", "path": "inputs.scheduler" }      // Low noise pass
  ]
}
```

### Node Supervisor Implementation

**Location**: `worker/src/workflows/builder.ts:336-354`

The `setParam` function automatically handles arrays:

```typescript
function setParam(
  graph: Record<string, unknown>,
  descriptor: WorkflowTemplateDescriptor,
  key: string,
  value: unknown,
) {
  if (value === undefined || value === null) {
    return;
  }
  const ref = descriptor.parameters?.[key] as NodeFieldRef | NodeFieldRef[] | undefined;
  if (!ref) {
    return;
  }
  if (Array.isArray(ref)) {
    // Apply same value to all nodes in array (both high and low noise passes)
    ref.forEach((r) => setNodeValue(graph, r, value));
    return;
  }
  setNodeValue(graph, ref, value);
}
```

**Result**: When `cfg`, `sampler`, or `scheduler` are provided in `clientParams`, they are automatically applied to **both** high and low noise passes with the **same value**.

### Parameter Application Flow

1. **Sogni Socket** validates and sets `cfg`, `sampler`, `scheduler` in `keyFrames[0]`
2. **Worker Payload** maps these to `clientParams.cfg`, `clientParams.sampler`, `clientParams.scheduler`
3. **Node Supervisor** reads from `clientParams` and calls `setParam()`
4. **setParam()** detects array refs and applies the same value to both nodes
5. **ComfyUI Workflow** receives the same values on both high and low noise samplers

---

## Verification

### Current Behavior

✅ **Correct**: The implementation applies the same `cfg`, `sampler`, and `scheduler` values to both high and low noise passes, which matches the default workflow configuration.

### Example

If an artist provides:
```javascript
{
  cfg: 2.5,
  sampler: "dpmpp_2m",
  scheduler: "karras"
}
```

**Result**:
- **High Noise Pass** (node 84): `cfg: 2.5`, `sampler_name: "dpmpp_2m"`, `scheduler: "karras"`
- **Low Noise Pass** (node 87): `cfg: 2.5`, `sampler_name: "dpmpp_2m"`, `scheduler: "karras"`

Both passes receive the **same values**, ensuring consistency and stability.

---

## Single-Pass Workflows

For **single-pass workflows** (S2V, Animate), these parameters are defined as single node references:

```json
{
  "cfg": { "node": "86", "path": "inputs.cfg" },
  "sampler": { "node": "86", "path": "inputs.sampler_name" },
  "scheduler": { "node": "86", "path": "inputs.scheduler" }
}
```

The same `setParam` function handles these correctly, applying the value to the single node.

---

## Summary

✅ **Current implementation is correct**: Both high and low noise passes receive the same `cfg`, `sampler`, and `scheduler` values.

✅ **Matches default workflows**: All default workflow files show identical values for both passes.

✅ **Best practice**: Using the same values ensures consistency and stability in 2-pass generation.

✅ **No changes needed**: The existing implementation in `builder.ts` already handles this correctly through the array parameter mechanism.

---

## Code References

- **Manifest**: `workflows/wan2.2/manifest.json` (cfg, sampler, scheduler as arrays for T2V/I2V)
- **Node Supervisor**: `worker/src/workflows/builder.ts:336-354` (`setParam` function)
- **Default Workflows**: 
  - `workflows/wan2.2/t2v_default.json` (nodes 81, 78)
  - `workflows/wan2.2/t2v_full.json` (nodes 81, 78)
  - `workflows/wan2.2/i2v_default.json` (nodes 84, 87)
  - `workflows/wan2.2/i2v_full.json` (nodes 84, 87)

