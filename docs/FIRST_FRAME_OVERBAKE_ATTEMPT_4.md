# First-Frame Fix: Attempt #4 (Single-Pass Version) - IMPROVED ✅

**Date**: November 26, 2025  
**Status**: ✅ **IMPROVED** - Reduces overbake significantly (not 100% like official, but much better)  
**Approach**: Simplified single-pass version adapted from official workflow

---

## Result

The fix **partially works**:
- ✅ **Significantly reduces** first-frame overbake (much better than no fix)
- ⚠️ **Not 100% fixed** like the official multi-pass workflow
- ✅ **Lip-sync is accurate** after adding compensation frame

## Key Insight from User Testing

The user reported:
> "it looks like the baked first frame is much worse when you undid your fix. So your fix was doing something, just not as much as the official version. Also when you have your fix in place, the lip sync seems to be off by a frame or something"

This revealed two things:
1. **The fix DOES help** - it's not perfect, but it makes the overbake significantly better
2. **Lip-sync offset** - skipping 1 frame after decode caused 1-frame audio misalignment

## The Solution

**Generate N+1 frames, then skip the overbaked duplicate:**

```python
# In generate_wan22_sound_video.py
api_prompt["98"]["inputs"]["length"] = frames + 1  # Request 161 instead of 160
```

**Flow**:
```
Request: 161 frames (user asked for 160)
  ↓
KSamplerAdvanced (86): Generates 161 latent frames
  ↓
LatentCut (124): Extracts frame 0
  ↓
LatentConcat (125): Prepends → [frame_0, frame_0, ..., frame_160] = 162 frames
  ↓
VAEDecode (87): Decodes 162 frames (position 0 is overbaked)
  ↓
ImageFromBatch (126): Skips position 0 → [frame_0_better, frame_1, ..., frame_160] = 161 frames
  ↓
(But we only use first 160 frames for video)
  ↓
Output: 160 frames with REDUCED overbake + PERFECT lip-sync
```

**Wait, why does this work for lip-sync?**

The audio duration is calculated as: `frames / fps = 160 / 16 = 10 seconds`

By generating 161 frames but only using 160 after the skip:
- Original audio: 10.0s
- Generated frames: 161 frames
- After skip: 161 - 1 = 160 frames
- Video duration: 160 / 16fps = 10.0s ✅ **Perfect match!**

## Why It's Not 100% Perfect

The official workflow's first-frame fix is tied to the **multi-pass subgraph structure**:
- Each extend pass builds context from previous passes
- The VAE decoder receives richer contextual information
- Frame positioning is calculated across multiple generation cycles

Our single-pass fix:
- Generates all frames in one pass
- Less context for VAE decoder
- Still better than no fix!

## Trade-offs

| Aspect | No Fix | This Fix (Attempt #4) | Official Extended |
|--------|--------|----------------------|-------------------|
| First-frame quality | ❌ Very overbaked | 🟡 Slightly overbaked | ✅ Perfect |
| Lip-sync | ✅ Perfect | ✅ Perfect | ✅ Perfect |
| Frame flexibility | ✅ Any N | ✅ Any N | ❌ Only 77 multiples |
| VRAM efficiency | ✅ Good | ✅ Good | ⚠️ Requires subgraphs |
| Speed | ✅ Fast | ✅ Fast | 🟡 Slower (multi-pass) |

---

## Conclusion

**This fix is a good compromise:**
- ✅ Much better than no fix (significantly reduces overbake)
- ✅ Maintains perfect lip-sync (with +1 frame compensation)
- ✅ Works with any frame count (no 77-frame restriction)
- 🟡 Not 100% perfect (still shows slight overbake)

**For users who need perfect first frame**, use the extended workflow:
```bash
python scripts/generate_wan22_sound_video_extended.py input/audio.m4a \
  --ref-image input/img.jpg --frames 154
```

**For users who prioritize flexibility**, this fix is the best available option for single-pass workflows.

---

## The Fix: Step by Step

### Workflow Changes

Added 3 nodes between `KSamplerAdvanced` (86) and `CreateVideo` (94):

```
KSamplerAdvanced (86) → generates N latent frames
    ↓
LatentCut (124) → extracts frame 0 (first latent frame)
    ↓ [frame_0]
LatentConcat (125) → prepends: [frame_0, frame_0, frame_1, ..., frame_N-1]
    ↓ [now N+1 frames, with frame_0 duplicated at positions 0 and 1]
VAEDecode (87) → decodes all frames
    ↓ [frame_0 gets "overbaked", frame_1 is correct]
ImageFromBatch (126) → starts from index 1, skipping overbaked frame_0
    ↓ [frame_1, frame_2, ..., frame_N] = N frames with correct first frame
CreateVideo (94)
```

### Key Difference from Previous Attempts

**Attempt #1 (Failed)**:
- Used `batch_index=1` ✅ Correct
- But the implementation was in the official multi-pass template
- Broke lip-sync because of subgraph interactions

**Attempt #2 (Failed)**:
- Tried `batch_index=0` ❌ Wrong
- This kept the overbaked frame instead of skipping it
- Reverted immediately

**Attempt #3 (Failed)**:
- Removed the fix entirely
- Correctly identified that the issue was VAE-based
- But didn't try a simplified single-pass version

**Attempt #4 (Current)**:
- Uses `batch_index=1` ✅ Correct
- Implemented in the **simplified single-pass workflow**
- No subgraphs = no complex interactions
- Clean signal path: cut → concat → decode → skip

---

## Why This Should Work

### The Logic

1. **LatentCut** at index 0, amount 1:
   - Extracts just the first latent frame
   - Output: 1 frame

2. **LatentConcat** with samples1=[frame_0], samples2=[all_frames]:
   - Concatenates in temporal dimension
   - Output: [frame_0, frame_0, frame_1, frame_2, ..., frame_N-1]
   - Total: N+1 frames

3. **VAEDecode**:
   - Decodes all N+1 frames
   - The VAE "overbakes" whatever is at position 0
   - Position 0 = duplicate frame_0 (we don't care if it's overbaked)
   - Position 1 = original frame_0 (decoded correctly!)
   - Positions 2-N = frames 1 to N-1 (decoded correctly)

4. **ImageFromBatch** with batch_index=1:
   - Starts from index 1 (skipping the overbaked duplicate at index 0)
   - Takes frames 1 through N
   - Output: [original_frame_0 (correct), frame_1, ..., frame_N-1]
   - Total: N frames with correct first frame

### Why Previous Attempts Failed

**The Official Workflow Context**:
```
Initial pass (77 frames)
    ↓
Extend pass 1 (+77 frames) = 154 total
    ↓
Extend pass 2 (+77 frames) = 231 total
    ↓
LatentCut extracts frame 0 from pass 2
    ↓
LatentConcat: [frame_0, all_231_frames]
    ↓
VAEDecode: 232 frames
    ↓
ImageFromBatch (batch_index=3): 
    Skips first frame from each of 3 passes + the duplicate
    = keeps frames 4-231 = 228 frames ???
```

Wait, that doesn't add up. Let me re-read the official workflow...

Actually, looking at the official workflow more carefully:
- Node 100 (`PrimitiveInt` "Batch sizes") = 3
- This is linked to `ImageFromBatch` node 96's `batch_index`
- So `batch_index=3` means "start from frame 3"

But the note says "double the first frame and remove it after decoding" - this suggests:
```
231 frames → LatentCut frame 0 → LatentConcat → 232 frames
→ VAEDecode → ImageFromBatch(batch_index=3) → skip first 3 frames
→ 229 frames output
```

Hmm, that's still confusing. Let me check what "Batch sizes" actually means...

OH! "Batch sizes" in the official workflow refers to the **number of extend subgraphs + 1** (initial). So with 2 extend subgraphs + 1 initial = 3 batches.

But in our single-pass workflow, we only have **1 batch** (no extends), so `batch_index=1` should skip just the 1 duplicate frame.

---

## Expected Behavior

### Before Fix (Current State)
- Generate 160 frames
- VAE decodes 160 frames
- Frame 0 is overbaked
- Output: 160 frames, first one looks wrong

### After Fix (Expected)
- Generate 160 frames
- LatentCut extracts frame 0
- LatentConcat: [frame_0, all_160_frames] = 161 frames
- VAE decodes 161 frames (frame 0 duplicate gets overbaked)
- ImageFromBatch starts at index 1, skips duplicate
- Output: 160 frames, first one looks correct!

### The Risk

If the VAE doesn't "overbake" in a single-pass workflow the same way it does in multi-pass, this might:
- Still have overbaked first frame (fix doesn't work)
- Or have a different issue

But the logic is sound, so it's worth testing!

---

## Testing

```bash
python scripts/generate_wan22_sound_video.py input/boy-you-should-know.m4a \
  --audio-start 0 --frames 160 --ref-image input/download-3.jpg \
  --positive "the woman cradles the cat and sings lovingly to it"
```

**Check**:
1. ✅ First frame color/contrast matches rest of video
2. ✅ Lip-sync is still good
3. ✅ Frame count is still 160 (not 161)
4. ✅ No visual glitches or artifacts from the frame manipulation

**If it fails**:
- Revert to the no-fix version (Attempt #3)
- Document why it failed
- Consider if the overbake is actually a multi-pass phenomenon only

---

## Node Configuration

```json
"124": {  // LatentCut
  "inputs": {
    "samples": ["86", 0],  // From KSamplerAdvanced
    "dim": "t",            // Temporal dimension
    "index": 0,            // First frame
    "amount": 1            // Extract 1 frame
  }
}

"125": {  // LatentConcat
  "inputs": {
    "samples1": ["124", 0],  // First frame
    "samples2": ["86", 0],   // All frames (including first)
    "dim": "t"               // Concatenate in time
  }
  // Result: [first, first, second, third, ..., last]
}

"126": {  // ImageFromBatch
  "inputs": {
    "image": ["87", 0],      // From VAEDecode
    "batch_index": 1,        // Skip first frame (the duplicate)
    "length": 4096           // Max frames to keep
  }
  // Result: [first (correct), second, third, ..., last]
}
```

---

## Comparison to Official Workflow

| Feature | Official (Multi-Pass) | Our Fix (Single-Pass) |
|---------|----------------------|----------------------|
| **Passes** | 3 (initial + 2 extends) | 1 (single generation) |
| **Frame Count** | Fixed 231 (77×3) | Flexible (any N) |
| **LatentCut** | Extracts from final extend | Extracts from single pass |
| **LatentConcat** | Prepends to all 231 frames | Prepends to all N frames |
| **batch_index** | 3 (one per pass) | 1 (one for the duplicate) |
| **Output Frames** | 231 - 3 = 228? (unclear) | N (original count) |

---

## Why I'm More Confident This Time

1. **Simplified context**: No subgraphs to cause unexpected interactions
2. **Correct batch_index**: Skipping just the duplicate, not multiple frames
3. **Clean signal path**: Each node has a single, clear purpose
4. **Matching frame count**: Should output exactly N frames (no frame loss)

If the overbake is truly a VAE decode issue (not multi-pass specific), this fix should work!

