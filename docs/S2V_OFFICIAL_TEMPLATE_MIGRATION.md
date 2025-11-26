# S2V Workflow Migration - Official Template Integration

## Summary

Successfully migrated from custom S2V workflow to **official Wan 2.2 S2V template**, fixing the first-frame overbake issue while preserving excellent lip-sync quality.

## What Changed

### Before (v1): Custom Template
- **File**: `scripts/last_prompt_api_format_s2v.json`
- **Structure**: Simplified single-pass workflow
- **Pros**: Easy to understand, fast development
- **Cons**: First-frame overbake issue, attempted fixes broke lip-sync

### After (v2): Official Template
- **File**: `scripts/last_prompt_api_format_s2v_official.json`
- **Source**: Extracted from `user/default/workflows/video_wan2_2_14B_s2v.json`
- **Structure**: Full production workflow with extend subgraphs
- **Pros**: ✅ First-frame fix works, ✅ lip-sync perfect, ✅ tested by Wan team
- **Cons**: More complex (26 nodes vs 18), generates 231 frames by default

## Key Components

### First-Frame Fix (Nodes 94, 95, 80, 96, 100)
```
Final Extend Subgraph → LatentCut (extract F0) → LatentConcat (double F0) →
VAEDecode → ImageFromBatch (batch_index=3, skip doubled frames) → CreateVideo
```

**Why batch_index=3?**
- Initial KSampler: 77 frames
- Extend Subgraph 1: +77 frames (doubles last frame)
- Extend Subgraph 2: +77 frames (doubles last frame)
- Total: 231 frames with 3 doubled frames to skip

### Extend Subgraphs (Nodes 79, 85)
- **Purpose**: Generate longer videos in chunks
- **Type**: `ad3f1d6b-f6de-4f22-abcf-caeed4bf8ce4` and `866cdb67-cb97-4a54-8738-e9ece4f5f25f`
- **Each adds**: 77 frames
- **Default**: 2 subgraphs = 231 total frames (14.4 seconds @ 16fps)

### 4-Step LoRA (Node 107)
- **File**: `wan2.2_t2v_lightx2v_4steps_lora_v1.1_high_noise.safetensors`
- **Settings**: Steps=4, CFG=1.0, sampler=uni_pc, shift=8.0
- **Speed**: ~5-6x faster than 20-step workflow

### Audio Pipeline (Nodes 58, 119, 56)
- **Node 58**: LoadAudio - loads any audio format via PyAV
- **Node 119**: TrimAudioDuration - trims to exact length needed
- **Node 56**: AudioEncoderEncode - wav2vec2 encoding for conditioning

## Script Changes

### `generate_wan22_sound_video.py`
1. **Template path**: Changed to `last_prompt_api_format_s2v_official.json`
2. **`update_api_prompt()` rewrite**: Updated all node IDs to match official template
   - Node 58: LoadAudio (was 119)
   - Node 119: TrimAudioDuration (was 121)
   - Node 52: LoadImage (was 97)
   - Node 6/7: Prompts (was 93/89)
   - Node 93: WanSoundImageToVideo (was 98)
   - Node 113: SaveVideo (was 108)

3. **Seed generation**: Updated to match official workflow's seed pattern

## Testing

### Basic Test
```bash
python scripts/generate_wan22_sound_video.py ^
  "input/your-audio.mp3" ^
  --ref-image input/your-image.jpg ^
  --frames 231 ^
  --positive "woman dances and sings"
```

**Expected output**: 231 frames (14.4s) with perfect first frame and lip-sync

### With Vocal Separation
```bash
python scripts/s2v_with_vocal_separation.py ^
  "input/your-audio.mp3" ^
  --ref-image input/your-image.jpg ^
  --frames 231 ^
  --positive "woman singing emotionally"
```

### With Interpolation
```bash
python scripts/generate_wan22_sound_video.py ^
  "input/your-audio.mp3" ^
  --ref-image input/your-image.jpg ^
  --frames 231 ^
  --interpolate
```

**Expected output**: 462 frames @ 32fps (14.4s) with audio preserved

## Documentation Updates

### Modified Files
1. **`docs/FIRST_FRAME_OVERBAKE_ATTEMPTS.md`**
   - Added "Attempt #3: Use Official Workflow Template (SUCCESS)"
   - Updated conclusion with lessons learned

2. **`docs/S2V_GUIDE.md`**
   - Updated troubleshooting section: "First Frame Has Wrong Color/Contrast ✅ FIXED (v2)"
   - Added explanation of official workflow fix

3. **`scripts/generate_wan22_sound_video.py`**
   - Updated docstring and node ID references
   - Simplified logic (no dynamic audio node creation)

## Future Work

### Flexible Frame Counts
The official template uses fixed 77-frame chunks. To support arbitrary frame counts, we could:
1. **Add/remove extend subgraphs dynamically** based on target frame count
2. **Adjust batch_index** in ImageFromBatch (node 96) accordingly
3. **Update chunk length** (node 104) if needed

### Custom Extensions
Now that we're using the official template, we can safely add:
- Control video support (reference motion)
- Multiple reference images
- Custom LoRA selection
- Different sampler settings

All while preserving the tested, working first-frame fix! 🎯

## Lessons Learned

### ❌ Don't Do This
- Try to retrofit complex fixes into simplified custom workflows
- Guess at node interactions without full context
- Ignore working official templates

### ✅ Do This Instead
- Start with official working templates when available
- Adapt and simplify incrementally while testing
- Preserve tested, production-ready logic
- Document why official approaches work better

**Key insight**: When Comfy provides official templates, use them! They're tested, optimized, and contain hidden wisdom that's hard to reverse-engineer. 🧠

