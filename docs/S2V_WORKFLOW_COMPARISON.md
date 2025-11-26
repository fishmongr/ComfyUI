# Wan 2.2 S2V: Two Workflow Approaches

ComfyUI now has **two scripts** for generating sound-to-video:

## Quick Comparison

| Feature | **Standard** (`generate_wan22_sound_video.py`) | **Extended** (`generate_wan22_sound_video_extended.py`) |
|---------|-----------------------------------------------|-------------------------------------------------------|
| **Frame Flexibility** | ✅ Any frame count (73+) | ❌ Must be multiple of 77 |
| **Default Frames** | 77 (4.8s) | 231 (14.4s) |
| **VRAM Usage** | Higher (~14GB for 231 frames) | Lower (~8-10GB for 231 frames) |
| **Speed** | ✅ Faster (single-pass) | ⚠️ Slower (multi-pass) |
| **First-Frame Fix** | ✅ Included | ✅ Included |
| **Max Length (32GB)** | ~200 frames (12.5s) | ~1,920 frames (120s / 2 min) |
| **Best For** | Flexible lengths, high VRAM | Long videos, limited VRAM |

---

## Standard Workflow

**File**: `scripts/generate_wan22_sound_video.py`  
**Template**: `scripts/last_prompt_api_format_s2v.json`

### How It Works
- **Single-pass generation**: All frames generated at once
- **Flexible frame counts**: Any number from 73+ (77, 81, 100, 150, 231, etc.)
- **Simple workflow**: No subgraphs, easy to understand
- **First-frame fix**: LatentCut + LatentConcat + ImageFromBatch

### When to Use
✅ You have plenty of VRAM (>14GB)  
✅ You want flexible frame counts  
✅ Generating shorter videos (<200 frames / ~12s)  
✅ Speed is priority

### Examples

```bash
# 77 frames (4.8s) - standard
python scripts/generate_wan22_sound_video.py input/music.mp3 --frames 77

# 100 frames (6.25s) - custom length!
python scripts/generate_wan22_sound_video.py input/music.mp3 --frames 100

# 161 frames (10s) - custom length!
python scripts/generate_wan22_sound_video.py input/music.mp3 --frames 161 --ref-image input/portrait.jpg

# With interpolation (doubles to 32fps)
python scripts/generate_wan22_sound_video.py input/music.mp3 --frames 150 --interpolate film
```

### Technical Details
```
Workflow: WanSoundImageToVideo → KSampler → LatentCut → LatentConcat → 
          VAEDecode → ImageFromBatch → CreateVideo

VRAM: All latents in memory at once
  - 77 frames: ~8GB
  - 150 frames: ~12GB
  - 200 frames: ~14GB
```

---

## Extended Workflow

**File**: `scripts/generate_wan22_sound_video_extended.py`  
**Template**: `scripts/last_prompt_api_format_s2v_official.json`

### How It Works
- **Multi-pass generation**: Video generated in 77-frame chunks
- **Fixed increments**: Frame count must be 77, 154, 231, 308, 385, etc.
- **Extend subgraphs**: Each chunk conditions on previous frames
- **Memory efficient**: Releases intermediate results between chunks

### When to Use
✅ Limited VRAM (<14GB)  
✅ Generating longer videos (1-2 minutes)  
✅ Need better temporal coherence across long sequences  
✅ Willing to sacrifice flexibility for VRAM efficiency

### Examples

```bash
# 231 frames (14.4s) - default, 2 extend subgraphs
python scripts/generate_wan22_sound_video_extended.py input/music.mp3 --frames 231

# 77 frames (4.8s) - no extend subgraphs
python scripts/generate_wan22_sound_video_extended.py input/music.mp3 --frames 77

# 154 frames (9.6s) - 1 extend subgraph
python scripts/generate_wan22_sound_video_extended.py input/music.mp3 --frames 154

# 385 frames (24s) - 4 extend subgraphs
python scripts/generate_wan22_sound_video_extended.py input/music.mp3 --frames 385 --ref-image input/portrait.jpg

# ERROR: Won't work (not multiple of 77)
python scripts/generate_wan22_sound_video_extended.py input/music.mp3 --frames 100
# > [ERROR] Frame count must be a multiple of 77
```

### Technical Details
```
Workflow: WanSoundImageToVideo → KSampler (77 frames) →
          Extend Subgraph 1 (WanSoundImageToVideoExtend → KSampler +77) →
          Extend Subgraph 2 (WanSoundImageToVideoExtend → KSampler +77) →
          LatentCut → LatentConcat → VAEDecode → ImageFromBatch → CreateVideo

VRAM: Chunks processed sequentially, memory released between
  - Per chunk: ~5-6GB
  - Peak total: ~8-10GB (regardless of total frame count)
  - Scales better for long videos
```

### Frame Count Formula
```
total_frames = 77 + (N × 77)

Where N = number of extend subgraphs

Examples:
  77 frames  = 77 + (0 × 77) = no extend subgraphs
  154 frames = 77 + (1 × 77) = 1 extend subgraph  
  231 frames = 77 + (2 × 77) = 2 extend subgraphs (default)
  308 frames = 77 + (3 × 77) = 3 extend subgraphs
  385 frames = 77 + (4 × 77) = 4 extend subgraphs
  etc.
```

---

## Which Should I Use?

### Choose **Standard** if:
- ✅ You have a GPU with 16GB+ VRAM (RTX 3090, 4090, A6000, etc.)
- ✅ You want videos with custom lengths (e.g., exactly 10 seconds = 160 frames)
- ✅ You're generating shorter content (<15 seconds)
- ✅ You prioritize generation speed

### Choose **Extended** if:
- ✅ You have limited VRAM (12GB or less)
- ✅ You're generating longer videos (20+ seconds)
- ✅ You don't mind working in 77-frame increments
- ✅ You prioritize VRAM efficiency over speed

### Both Support:
- ✅ First-frame overbake fix
- ✅ Audio trimming and start time
- ✅ FILM interpolation (16→32fps)
- ✅ Reference images
- ✅ Custom prompts
- ✅ Vocal separation (via `s2v_with_vocal_separation.py`)

---

## VRAM Usage Examples

### RTX 3060 (12GB VRAM)
- ❌ Standard: 77 frames only, may OOM
- ✅ Extended: Up to 385 frames (24s) safely

### RTX 3080/3090 (16-24GB VRAM)
- ✅ Standard: Up to 200 frames (12.5s)
- ✅ Extended: Up to 960 frames (60s)

### RTX 4090 (24GB VRAM)
- ✅ Standard: Up to 250 frames (15.6s)
- ✅ Extended: Up to 1,440 frames (90s)

### Professional Cards (32GB+ VRAM)
- ✅ Standard: Up to 300 frames (18.75s)
- ✅ Extended: Up to 1,920 frames (120s / 2 min)

---

## Common Patterns

### Standard Workflow Pattern
```bash
# Flexible frame counts for creative freedom
python scripts/generate_wan22_sound_video.py audio.mp3 --frames 88   # 5.5s
python scripts/generate_wan22_sound_video.py audio.mp3 --frames 120  # 7.5s
python scripts/generate_wan22_sound_video.py audio.mp3 --frames 176  # 11s
```

### Extended Workflow Pattern
```bash
# Increments of 77 for VRAM efficiency
python scripts/generate_wan22_sound_video_extended.py audio.mp3 --frames 77   # 4.8s
python scripts/generate_wan22_sound_video_extended.py audio.mp3 --frames 154  # 9.6s
python scripts/generate_wan22_sound_video_extended.py audio.mp3 --frames 231  # 14.4s
python scripts/generate_wan22_sound_video_extended.py audio.mp3 --frames 308  # 19.2s
```

---

## Migration Guide

If you were using the old script and want to switch:

### Migrating TO Standard (for flexibility)
```bash
# Old (pointed to official template)
python scripts/generate_wan22_sound_video.py audio.mp3 --frames 231

# New (use standard for flexibility)
python scripts/generate_wan22_sound_video.py audio.mp3 --frames 240  # Now you can use ANY count!
```

### Migrating TO Extended (for VRAM efficiency)
```bash
# Old (flexible counts)
python scripts/generate_wan22_sound_video.py audio.mp3 --frames 240

# New (use extended, round to nearest 77)
python scripts/generate_wan22_sound_video_extended.py audio.mp3 --frames 231  # or 308
```

---

## Troubleshooting

### "Frame count must be a multiple of 77"
**Solution**: You're using the extended script. Use 77, 154, 231, 308, etc.

Or switch to standard script:
```bash
python scripts/generate_wan22_sound_video.py audio.mp3 --frames 240  # Any count works!
```

### "CUDA out of memory"
**Solution 1**: Use extended workflow:
```bash
python scripts/generate_wan22_sound_video_extended.py audio.mp3 --frames 231  # Uses ~40% less VRAM
```

**Solution 2**: Reduce frame count:
```bash
python scripts/generate_wan22_sound_video.py audio.mp3 --frames 77  # Shorter video
```

### "Overbaked first frame"
**Solution**: Both scripts now include the first-frame fix! Just update your templates.

---

## See Also

- `docs/S2V_GUIDE.md` - Full S2V guide
- `docs/VOCAL_SEPARATION_GUIDE.md` - Improve lip-sync
- `docs/FIRST_FRAME_OVERBAKE_ATTEMPTS.md` - History of first-frame fix
- `scripts/s2v_with_vocal_separation.py` - Auto vocal separation wrapper

