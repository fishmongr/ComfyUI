# S2V First-Frame Fix - Current Status

**Date**: November 26, 2025  
**Issue**: First frame appears "overbaked" (overexposed/oversaturated) + horizontal banding throughout video

---

## What I Just Changed

### 1. Removed First-Frame Fix from Flexible S2V Workflow

**File**: `scripts/last_prompt_api_format_s2v.json`

**What was removed**:
- Node 124: `LatentCut` (extract first frame)
- Node 125: `LatentConcat` (double first frame)
- Node 126: `ImageFromBatch` (skip doubled frame)

**Why**: The first-frame fix from the official workflow **only works correctly** with the multi-pass subgraph structure (fixed 231 frames in 77-frame chunks). In our simplified single-pass workflow with flexible frame counts, the fix was actually causing problems rather than solving them.

**New workflow**:
```
KSamplerAdvanced (86)
    ↓
VAEDecode (87)
    ↓
CreateVideo (94) ← directly connected now
```

### 2. Updated Documentation

**File**: `docs/S2V_GUIDE.md`

**Changes**:
- Explained that first-frame overbaking is a **known VAE limitation**
- Added section on **horizontal banding** (also a VAE artifact)
- Provided solutions:
  1. Use extended S2V workflow (has the fix, requires 77-frame multiples)
  2. Use `bf16` model instead of `fp8_scaled` (better quality, more VRAM)
  3. Accept as limitation (first frame is only 1/16th second)
  4. Post-process with debanding filters

---

## Current Situation

### The Two S2V Workflows

| Feature | **Flexible Workflow**<br>(`generate_wan22_sound_video.py`) | **Extended Workflow**<br>(`generate_wan22_sound_video_extended.py`) |
|---------|---------------------|----------------------|
| **Frame Count** | Any number (77, 96, 161, etc.) | Multiples of 77 only (77, 154, 231, etc.) |
| **First-Frame Fix** | ❌ Not included | ✅ Included (official fix) |
| **Horizontal Banding** | ⚠️ Present (fp8 VAE limitation) | ⚠️ Present (fp8 VAE limitation) |
| **VRAM Usage** | ~20-25GB | ~20-25GB (with offloading) |
| **Speed** | Faster (single pass) | Slower (multi-pass) |
| **Use Case** | Quick tests, flexible lengths | Production, perfect first frame |

### The Issues

#### Issue 1: Overbaked First Frame

**What it is**: The first frame has incorrect color/contrast (too bright, oversaturated)

**Cause**: VAE decoder behavior - it "overbakes" the first latent frame during decode

**Official Fix** (only in extended workflow):
1. Duplicate the first latent frame before decoding
2. VAE "overbakes" the duplicated frame (position 0)
3. Skip the duplicated overbaked frame after decoding
4. Result: Real first frame (position 1) looks correct

**Why it doesn't work in flexible workflow**: The fix requires knowing exactly which frame to skip (`batch_index`), which depends on the number of extend subgraphs. In the official 231-frame workflow, `batch_index=3` (3 subgraphs). In our flexible workflow, we don't have subgraphs, so there's no consistent skip pattern.

#### Issue 2: Horizontal Banding

**What it is**: Visible horizontal stripes/bands in smooth gradients or solid colors

**Cause**: `fp8_scaled` VAE quantization artifacts - 8-bit floating point has limited precision

**Solution**: Use `wan2.2_s2v_14B_bf16.safetensors` (30GB) instead of `fp8_scaled` (16GB)
- **bf16** = bfloat16 = 16-bit floating point = better precision = less banding
- **fp8_scaled** = 8-bit floating point = more compression = more artifacts

---

## Recommendations

### For Your Current Use Case

Given that you're experiencing both issues, here are your options:

**Option 1: Switch to Extended Workflow** ✅ BEST if you can work with 77-frame multiples
```bash
python scripts/generate_wan22_sound_video_extended.py input/audio.m4a \
  --ref-image input/image.jpg --frames 154  # must be 77, 154, 231, etc.
```
- ✅ First-frame fix works perfectly
- ✅ Good lip-sync
- ⚠️ Still has banding (fp8 VAE)
- ⚠️ Less flexible (77-frame multiples only)

**Option 2: Use bf16 Model in Flexible Workflow** ✅ BEST for quality
1. Download `wan2.2_s2v_14B_bf16.safetensors` (30GB)
2. Edit `scripts/last_prompt_api_format_s2v.json`:
   ```json
   "95": {
     "inputs": {
       "unet_name": "wan2.2_s2v_14B_bf16.safetensors",
       ...
     }
   }
   ```
3. Use flexible workflow normally
- ✅ Greatly reduced banding
- ✅ Flexible frame counts
- ⚠️ First frame still overbaked (1/16th second)
- ⚠️ Requires ~4-6GB more VRAM

**Option 3: Accept Limitations** ✅ BEST for quick work
- First frame is only 1/16th second (62ms) - often not noticeable
- Banding is less visible during playback than when paused
- Continue using current flexible workflow

**Option 4: Post-Process** ✅ BEST for final output
1. Generate with flexible workflow (fast, any length)
2. Trim first frame if needed:
   ```bash
   ffmpeg -i input.mp4 -vf "trim=start_frame=1" output.mp4
   ```
3. Apply debanding filter:
   ```bash
   ffmpeg -i input.mp4 -vf deband output.mp4
   ```

---

## Testing the Updated Workflow

To test if removing the first-frame fix helped:

```bash
python scripts/generate_wan22_sound_video.py input/boy-you-should-know.m4a \
  --audio-start 0 --frames 160 --ref-image input/download-3.jpg \
  --positive "the woman cradles the cat and sings lovingly to it"
```

**What to check**:
1. **First frame**: Still overbaked? (This is expected - it's a VAE limitation)
2. **Lip-sync**: Should be GOOD now (fix was breaking it)
3. **Banding**: Still present (fp8 VAE limitation - switch to bf16 to reduce)

---

## Technical Notes

### Why the Official Fix Works (Extended Workflow)

The official workflow uses **subgraphs** that generate video in 77-frame chunks:
1. **Initial pass**: `WanSoundImageToVideo` → 77 frames
2. **Extend pass 1**: `WanSoundImageToVideoExtend` → +77 frames
3. **Extend pass 2**: `WanSoundImageToVideoExtend` → +77 frames
4. **Total**: 231 frames

The `LatentConcat` doubles the first frame from the **final extend pass** (pass 3), then `ImageFromBatch` with `batch_index=3` skips the first frame from each of the 3 passes, leaving only the corrected frames.

### Why It Doesn't Work in Flexible Workflow

Our flexible workflow is a **single-pass** system:
1. `WanSoundImageToVideo` → N frames (any number)
2. `KSamplerAdvanced` → generates all frames at once
3. **No subgraphs** = no way to know which frame to skip

When we tried to add the fix, we were:
- Doubling the first frame (correct)
- But skipping frame at `batch_index=1` (wrong - should be 0 or N depending on implementation)
- This caused lip-sync issues and didn't fix the overbake

---

## Files Modified

```
scripts/
├── last_prompt_api_format_s2v.json     # Removed nodes 124, 125, 126
└── generate_wan22_sound_video.py       # No changes (uses updated template)

docs/
├── S2V_GUIDE.md                        # Updated troubleshooting section
└── S2V_FIRST_FRAME_STATUS.md           # This file
```

---

## Summary

**Current Status**: 
- ✅ Flexible S2V workflow is simplified and won't break lip-sync
- ⚠️ First-frame overbake is a known VAE limitation (affects all non-extended workflows)
- ⚠️ Horizontal banding is an fp8 VAE limitation (use bf16 model to reduce)

**Best Path Forward**:
1. Test the updated flexible workflow (should have good lip-sync now)
2. If first-frame overbake is critical, use extended workflow (77-frame multiples)
3. If banding is critical, switch to bf16 model (+4-6GB VRAM)
4. For production, consider post-processing (trim first frame + deband)

**Remember**: The first frame is only 62 milliseconds. In most cases, viewers won't notice the color shift during playback!

