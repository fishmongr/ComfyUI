# 🎬 Wan 2.2 Complete Guide - All Workflows

**Version**: 2.2  
**Date**: November 28, 2025  
**Status**: Production-Ready  

---

## 📋 **QUICK NAVIGATION**

- [Overview](#overview)
- [Workflow Comparison](#workflow-comparison)
- [Text-to-Video (T2V)](#text-to-video-t2v)
- [Sound-to-Video (S2V)](#sound-to-video-s2v)
- [Image-to-Video (I2V)](#image-to-video-i2v)
- [Wan Animate](#wan-animate-character-animation)
- [Common Parameters](#common-parameters)
- [Troubleshooting](#troubleshooting)
- [Performance](#performance)

---

## 🎯 **OVERVIEW**

Wan 2.2 provides four distinct workflows for video generation:

| Workflow | Input | Output | Best For |
|----------|-------|--------|----------|
| **T2V** | Text | Video | Creating videos from scratch |
| **S2V** | Audio + Image | Video | Music videos, lip-sync |
| **I2V** | Image | Video | Animating photos |
| **Animate** | Image + Video | Video | Character replacement/motion transfer |

All three workflows:
- ✅ Support 16fps native generation
- ✅ Support FILM interpolation (16fps → 32fps)
- ✅ Use Wan 2.2 14B FP8 models
- ✅ Support full parameter control
- ✅ Include comprehensive error handling

---

## 📊 **WORKFLOW COMPARISON**

### When to Use Each Workflow

```
Need to create from scratch? → T2V
Have audio to sync with? → S2V
Have a photo to animate? → I2V
Want to replace/transfer character? → Animate
```

### Feature Matrix

| Feature | T2V | S2V | I2V | Animate |
|---------|:---:|:---:|:---:|:-------:|
| **Inputs** |
| Text prompt | ✅ | ✅ | ❌ | ✅ |
| Image input | ❌ | ✅ (ref) | ✅ | ✅ |
| Video input | ❌ | ❌ | ❌ | ✅ |
| Audio input | ❌ | ✅ | ❌ | ❌ |
| **Parameters** |
| Width/Height | ✅ | ✅ | ✅ | ✅ |
| Frame count | ✅ | ✅ | ✅ | ✅ |
| Seed control | ✅ | ✅ | ✅ | ✅ |
| **Advanced** |
| FILM interpolation | ✅ | ❌ | ✅ | ❌ |
| DWPose detection | ❌ | ❌ | ❌ | ✅ |
| SAM2 segmentation | ❌ | ❌ | ❌ | ✅ (Mix) |
| Two-pass workflow | ❌ | ❌ | ✅ | ❌ |
| **Output** |
| Frame rate | 16fps | 16fps | 32fps | 16fps |
| Max duration | 10s | 10s | 10s | ~3s |

---

## 🎥 **TEXT-TO-VIDEO (T2V)**

### Overview
Generate videos purely from text descriptions. No input images required.

### Script
```bash
scripts/generate_wan22_text_video.py
```

### Quick Example
```bash
python scripts/generate_wan22_text_video.py \
  "A serene lake at sunset with mountains in the background" \
  --width 832 --height 1216 \
  --frames 81 \
  --seed 42
```

### Full Command Reference
```bash
python scripts/generate_wan22_text_video.py <PROMPT> [OPTIONS]

Required:
  PROMPT                Positive text prompt describing the video

Options:
  --negative TEXT       Negative prompt (things to avoid)
  --width INT           Video width (default: 832)
  --height INT          Video height (default: 1216)
  --frames INT          Number of frames (default: 81 = 5s)
  --seed INT            Random seed for reproducibility
  --shift FLOAT         ModelSamplingSD3 shift value (default: 8.0)
  --interpolate METHOD  FILM interpolation (16fps → 32fps)
  --crf INT             Video quality (default: 18, lower=better)
  --comfy-url URL       ComfyUI server URL
  --timeout INT         Max wait time in seconds
```

### Example Use Cases

**Landscape Scene:**
```bash
python scripts/generate_wan22_text_video.py \
  "Majestic waterfall cascading down moss-covered rocks" \
  --width 1216 --height 832 \
  --frames 81
```

**Portrait Scene:**
```bash
python scripts/generate_wan22_text_video.py \
  "Close-up of a woman smiling, gentle breeze in her hair" \
  --width 832 --height 1216 \
  --frames 81
```

**With Interpolation:**
```bash
python scripts/generate_wan22_text_video.py \
  "Dynamic city street with cars and pedestrians" \
  --frames 161 \
  --interpolate film
```

### Best Practices
1. Be descriptive but concise
2. Specify movement/motion in prompt
3. Use negative prompt to avoid unwanted elements
4. Start with 81 frames (5s) for testing
5. Use consistent seeds for iterations

---

## 🎵 **SOUND-TO-VIDEO (S2V)**

### Overview
Generate videos synchronized to audio, with optional reference image for style/appearance.

### Script
```bash
scripts/generate_wan22_sound_video.py
```

### Quick Example
```bash
python scripts/generate_wan22_sound_video.py input/music.mp3 \
  --positive "Energetic dance performance" \
  --reference input/dancer.jpg \
  --frames 81
```

### Full Command Reference
```bash
python scripts/generate_wan22_sound_video.py <AUDIO_FILE> [OPTIONS]

Required:
  AUDIO_FILE            Input audio file (MP3, WAV, etc.)

Options:
  --positive TEXT       Positive text prompt
  --negative TEXT       Negative prompt
  --reference IMAGE     Reference image for style/appearance
  --width INT           Video width (default: 832)
  --height INT          Video height (default: 1216)
  --frames INT          Number of frames (default: auto from audio)
  --seed INT            Random seed
  --shift FLOAT         ModelSamplingSD3 shift value (default: 8.0)
  --comfy-url URL       ComfyUI server URL
  --timeout INT         Max wait time
```

### Example Use Cases

**Music Video:**
```bash
python scripts/generate_wan22_sound_video.py input/song.mp3 \
  --positive "Singer performing on stage with colorful lights" \
  --reference input/singer_photo.jpg \
  --frames 161
```

**Lip-Sync Portrait:**
```bash
python scripts/generate_wan22_sound_video.py input/speech.wav \
  --positive "Person speaking naturally, clear lip movements" \
  --reference input/portrait.jpg
```

**Dance Video:**
```bash
python scripts/generate_wan22_sound_video.py input/dance_music.mp3 \
  --positive "Dynamic dance movements, energetic choreography" \
  --frames 121
```

### Best Practices
1. Audio duration determines video length
2. Use reference image for consistent appearance
3. Prompt should describe movement matching audio
4. For lip-sync, use high-quality portrait photo
5. Audio quality affects generation quality

### Frame Calculation
- 5 seconds = 81 frames
- 7.5 seconds = 121 frames
- 10 seconds = 161 frames
- Formula: `frames = (duration_seconds * 16) + 1`

---

## 🖼️ **IMAGE-TO-VIDEO (I2V)**

### Overview
Animate static images with realistic motion. Uses two-pass generation with automatic FILM interpolation.

### Script
```bash
scripts/generate_wan22_video_film.py
```

### Quick Example
```bash
python scripts/generate_wan22_video_film.py input/photo.jpg --frames 25
```

### Full Command Reference
```bash
python scripts/generate_wan22_video_film.py <IMAGE_FILE> [OPTIONS]

Required:
  IMAGE_FILE            Input image to animate

Options:
  --frames INT          Number of frames (default: 25)
  --seed INT            Random seed for reproducibility
  --comfy-url URL       ComfyUI server URL
```

### Example Use Cases

**Portrait Animation:**
```bash
python scripts/generate_wan22_video_film.py input/portrait.jpg --frames 49
```

**Quick Test:**
```bash
python scripts/generate_wan22_video_film.py input/test.jpg --frames 25
```

### Technical Details
- Uses two-pass generation (high_noise → low_noise)
- Automatic FILM interpolation (16fps → 32fps)
- PNG frame output for maximum quality
- High quality encoding (CRF 18)

---

## 🎭 **WAN ANIMATE (Character Animation)**

### Overview
Advanced character animation with two modes:
- **Mix Mode**: Replace a character in a video with a new character
- **Move Mode**: Transfer motion from a video to a character image

### Scripts
```bash
scripts/generate_animate_mix.py   # Character replacement
scripts/generate_animate_move.py  # Motion transfer
```

### Mix Mode - Character Replacement
Replace a character in a video while preserving the scene.

```bash
python scripts/generate_animate_mix.py \
  --character input/new_character.jpg \
  --video input/scene_video.mp4 \
  --output-prefix MY_MIX \
  --mask-x 416 --mask-y 608
```

**Options:**
- `--character` - Image of the new character to insert
- `--video` - Video containing character to replace
- `--mask-x/--mask-y` - SAM2 click coordinates for character detection
- `--width/--height` - Output resolution (default: 832x1216)
- `--frames` - Number of frames (default: 49)

### Move Mode - Motion Transfer
Make a character perform movements from a reference video.

```bash
python scripts/generate_animate_move.py \
  --character input/my_character.jpg \
  --video input/dance_video.mp4 \
  --output-prefix MY_MOVE
```

**Options:**
- `--character` - Image of the character to animate
- `--video` - Video with movements to copy
- `--width/--height` - Output resolution (default: 832x1216)
- `--frames` - Number of frames (default: 49)

### Technical Details
- Uses DWPose for pose/face detection
- Uses SAM2 for character segmentation (Mix mode)
- Requires `Wan2_2-Animate-14B` model
- Templates: `wan_animate_mix_WORKING.json`, `wan_animate_move_WORKING.json`

---

## ⚙️ **COMMON PARAMETERS**

### Resolution Guidelines

**Portrait (9:16)**:
- 832x1216 (recommended)
- 720x1280 (alternative)

**Landscape (16:9)**:
- 1216x832 (recommended)
- 1280x720 (alternative)

**Square**:
- 1024x1024
- 832x832

### Frame Counts

| Duration | Frames | Formula |
|----------|--------|---------|
| 2.5s | 41 | (2.5 * 16) + 1 |
| 5s | 81 | (5 * 16) + 1 |
| 7.5s | 121 | (7.5 * 16) + 1 |
| 10s | 161 | (10 * 16) + 1 |

### Seed Management
- Seed range: 0 to 2^48
- Same seed = reproducible results
- Different seed = variation
- No seed = random (not reproducible)

### FILM Interpolation
- Doubles frame rate (16fps → 32fps)
- Smoother motion
- Larger file size
- Adds ~2-3 minutes processing time
- Recommended for final output

### Shift Parameter
- Controls sampling behavior
- Default: 8.0
- Range: 1.0-15.0
- Lower = more creative
- Higher = more faithful to prompt

---

## 🔧 **TROUBLESHOOTING**

### Common Issues

#### ComfyUI Not Running
```
Error: Connection refused at http://localhost:8188
Solution: Start ComfyUI first, then run scripts
```

#### CUDA Out of Memory
```
Solution 1: Reduce frame count (161 → 81)
Solution 2: Reduce resolution (1216x832 → 832x640)
Solution 3: Restart ComfyUI to clear GPU memory
```

#### File Not Found
```
Error: Cannot find template/workflow
Solution: Ensure you're in the project root directory
Check: scripts/last_prompt_api_format_*.json exists
```

#### Generation Timeout
```
Error: Timeout after 1800s
Solution 1: Increase --timeout value
Solution 2: Check ComfyUI is actually processing
Solution 3: Check GPU utilization
```

#### Wrong Output
```
Issue: Video doesn't match prompt
Solution 1: Try different seed
Solution 2: Adjust prompt to be more specific
Solution 3: Check negative prompt isn't too restrictive
```

### Debug Mode
All scripts include debug output showing:
- Which nodes were updated
- Parameter values set
- Prompt submission status
- Generation progress

### Getting Help
1. Check the script's help: `python script.py --help`
2. Read docs/WAN_COMPLETE_AUDIT.md
3. Check ComfyUI logs for errors
4. Verify models are downloaded

---

## 📈 **PERFORMANCE**

### Expected Generation Times (RTX 5090)

| Workflow | Frames | Resolution | Time |
|----------|--------|------------|------|
| T2V | 81 | 832x1216 | ~4min |
| S2V | 81 | 832x1216 | ~4min |
| I2V | 25 | 832x1216 | ~8min (with FILM) |
| Animate | 49 | 832x1216 | ~5min |

**Note**: I2V includes automatic FILM interpolation

### Optimization Tips
1. **Batch Processing**: Generate multiple videos sequentially
2. **Resolution**: Start with lower resolution for testing
3. **Frame Count**: Use 41 frames for quick tests
4. **FILM**: Only use for final output (adds time)
5. **GPU**: Ensure no other GPU processes running

### Model Requirements

**Shared (all workflows):**
- `umt5_xxl_fp8_e4m3fn_scaled.safetensors` (6.3GB)
- `wan_2.1_vae.safetensors` (242MB)

**T2V:**
- `wan2.2_t2v_high_noise_14B_fp8_scaled.safetensors` (13.3GB)
- `wan2.2_t2v_low_noise_14B_fp8_scaled.safetensors` (13.3GB)

**I2V:**
- `wan2.2_i2v_high_noise_14B_fp8_scaled.safetensors` (13.3GB)
- `wan2.2_i2v_low_noise_14B_fp8_scaled.safetensors` (13.3GB)
- `clip_vision_h.safetensors` (1.2GB)

**S2V:**
- `wan2.2_s2v_14B_fp8_scaled.safetensors` (15.3GB)
- `clip_vision_h.safetensors` (1.2GB)

**Animate:**
- `Wan2_2-Animate-14B_fp8_e4m3fn_scaled_KJ.safetensors` (17.1GB)
- `clip_vision_h.safetensors` (1.2GB)
- `sam2_hiera_base_plus.safetensors` (308MB) - Mix mode only
- DWPose models (~335MB)

### VRAM Usage
- T2V: ~18GB
- S2V: ~20GB
- I2V: ~22GB
- Animate: ~22GB

**Minimum**: 24GB VRAM recommended (RTX 4090/5090)

---

## 🎯 **QUICK REFERENCE**

### Most Common Commands

**Test Generation (Fast)**:
```bash
# T2V - 2.5s
python scripts/generate_wan22_text_video.py "test scene" --frames 41 --width 640 --height 640

# S2V - Auto duration
python scripts/generate_wan22_sound_video.py input/audio.mp3 --positive "test" --frames 41

# I2V - 2.5s
python scripts/generate_wan22_animate.py input/test.jpg "test motion" --frames 41 --width 640 --height 640
```

**Production Quality (5s)**:
```bash
# T2V
python scripts/generate_wan22_text_video.py "beautiful scene" --frames 81 --interpolate film

# S2V
python scripts/generate_wan22_sound_video.py input/song.mp3 --positive "music video" --frames 81

# I2V
python scripts/generate_wan22_animate.py input/photo.jpg "natural motion" --frames 81 --interpolate film
```

### File Locations
- **Scripts**: `scripts/generate_*.py`
- **Animate Templates**: `scripts/wan_animate_*_WORKING.json`
- **Workflows**: `user/default/workflows/video_wan2_2_14B_*.json`
- **Output**: `output/video/*.mp4`
- **Models**: `models/diffusion_models/`, `models/text_encoders/`, `models/vae/`

---

## 📝 **SUMMARY**

### Choose Your Workflow

```
Text only? → T2V
Audio + optional image → S2V
Image to animate? → I2V
Replace/transfer character? → Animate
```

### All workflows support:
- ✅ Full parameter control
- ✅ Reproducible results (seeds)
- ✅ Custom resolutions
- ✅ Variable durations
- ✅ Error handling
- ✅ Progress monitoring

### Production-Ready Features:
- UTF-8 Windows support
- Comprehensive logging
- Output detection
- FILM interpolation (T2V, I2V)
- Two-pass generation (I2V)

---

**Last Updated**: November 28, 2025  
**Version**: 2.2  
**Status**: Production-Ready ✅  
**Documentation**: Complete ⭐⭐⭐⭐⭐




