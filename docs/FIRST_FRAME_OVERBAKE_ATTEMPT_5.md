# S2V First-Frame Fix: Attempt #5 - Simpler Approach

**Date**: November 26, 2025  
**Status**: Testing  
**Problem**: User reported that the overbaked first frame seems to influence/poison the rest of the video generation

---

## Key Insight from User

> "it seems like the background that is overbaked is influencing the rest of the generation"

This suggests the problem isn't just VAE decode - the overbaked information is affecting the **latent generation** itself.

## Previous Approach (Attempt #4) - FAILED

**What we did**:
1. Generate N latent frames
2. **Duplicate** first frame at latent level (LatentCut + LatentConcat)
3. VAEDecode N+1 frames
4. Skip first frame with ImageFromBatch

**Problem**: By duplicating frame 0 at the **latent level** before VAE decode, we're feeding the "bad" frame information back into the sequence. The VAE decoder sees the duplicated latent and this somehow poisons the subsequent frames.

---

## Official Workflow Analysis

The official multi-pass workflow does:
```
Pass 1 (77f) → LatentCut frame 0 → LatentConcat [frame0, all77] → 78 frames
Pass 2 (77f) → LatentCut frame 0 → LatentConcat [frame0, all77] → 78 frames  
Pass 3 (77f) → LatentCut frame 0 → LatentConcat [frame0, all77] → 78 frames
Total: 78+78+78 = 234 frames (231 requested + 3 doubled)
VAEDecode: All 234 frames (positions 0, 78, 156 are overbaked duplicates)
ImageFromBatch(batch_index=3): Skip first 3 frames → 231 clean frames
```

**Why this works for them**: Each pass has its own context. The duplicated frames are at **segment boundaries** (0, 78, 156), and skipping them doesn't affect temporal coherence within each segment.

---

## New Approach (Attempt #5)

**Simpler strategy**: Generate 1 extra "throwaway" frame at the start, skip it after decode.

**NO latent-level duplication** - just generate N+1 frames directly:

```
Request: 161 frames (user wants 160)
KSampler: Generate 161 latent frames directly
VAEDecode: Decode all 161 frames (position 0 gets overbaked)
ImageFromBatch(batch_index=1): Skip position 0 → frames 1-160 = 160 clean frames
```

**Key difference**: 
- ❌ **OLD**: Duplicate frame 0 → `[frame0, frame0, frame1, ..., frame159]` → Poison spreads
- ✅ **NEW**: Just generate 161 unique frames → `[throwaway, frame0, frame1, ..., frame159]` → Clean sequence

---

## Implementation

**Workflow template** (`scripts/last_prompt_api_format_s2v.json`):
- Removed LatentCut (node 124)
- Removed LatentConcat (node 125)
- VAEDecode (87) connects directly to KSampler (86)
- ImageFromBatch (126) with `batch_index=1` skips first frame

**Python script** (`scripts/generate_wan22_sound_video.py`):
- Still requests `frames + 1` to compensate for the skip
- No change needed to generation logic

---

## Why This Should Work

1. **No latent pollution**: We're not duplicating any frames at the latent level
2. **Clean generation**: Each of the 161 frames is independently generated
3. **Simple skip**: Just throw away the overbaked first frame after VAE decode
4. **Audio sync preserved**: 161 generated → skip 1 → 160 frames = 10 seconds ✅

---

## Expected Behavior

**Quality**:
- First frame: Should match the rest of the video (not overbaked)
- Background stars: Should be consistent, not "dark and jittery"
- Overall coherence: Better temporal consistency

**Frame count**:
- Input: 160 frames requested
- Generated: 161 latent frames
- Decoded: 161 image frames (position 0 overbaked)
- Output: 160 frames (position 0 skipped)
- Duration: 160/16fps = 10 seconds ✅

---

## Testing

```bash
python scripts/generate_wan22_sound_video.py input/boy-you-should-know.m4a \
  --audio-start 0 --frames 160 --ref-image input/download-12.jpg \
  --interpolate film --positive "the woman sings with emotion" \
  --width 640 --height 640
```

Check:
- ✅ First frame matches rest of video (not overbaked)
- ✅ Background stars are smooth and consistent
- ✅ No "jitter" or artifacts
- ✅ Lip-sync is accurate
- ✅ Video is exactly 10 seconds (160 frames @ 16fps)

---

## If This Still Fails

If the first frame is still problematic, it means the VAE overbake is **inherent to single-pass generation** and cannot be fixed without using the multi-pass subgraph approach.

In that case, users must choose:
- **Flexible workflow** (any frame count) = Accept slight first-frame issue
- **Extended workflow** (77-frame multiples) = Perfect first frame

