# Wan 2.2 Text-to-Video (T2V) Guide

## Overview

The Wan 2.2 T2V system generates high-quality videos directly from text descriptions. It uses a **2-pass sampling process** (high noise + low noise) with **4-step LoRA** for fast generation.

## Quick Start

```bash
# Basic generation (640x640, 81 frames, ~5 seconds)
python scripts/generate_wan22_text_video.py "A cat playing piano"

# HD portrait with interpolation
python scripts/generate_wan22_text_video.py \
  "Beautiful woman with flowing hair, cinematic lighting" \
  --width 832 --height 1216 --frames 161 --interpolate film
```

## Features

- ✅ **Pure text-to-video**: No reference image required
- ✅ **2-pass sampling**: High noise (steps 0-2) + Low noise (steps 2-4)
- ✅ **4-step LoRA**: Fast generation (~2-4 minutes for 81 frames)
- ✅ **Flexible resolution**: Any dimensions supported
- ✅ **FILM interpolation**: Optional 16fps → 32fps upsampling
- ✅ **Reproducible**: Seed support for consistent results

## Usage

### Basic Command Structure

```bash
python scripts/generate_wan22_text_video.py POSITIVE_PROMPT [OPTIONS]
```

### Required Arguments

- **Positive prompt**: Text description of the video to generate

### Optional Arguments

| Argument | Default | Description |
|----------|---------|-------------|
| `--negative` | Chinese/English mix | Things to avoid in the video |
| `--width` | 640 | Video width in pixels |
| `--height` | 640 | Video height in pixels |
| `--frames` | 81 | Number of frames (~5s @ 16fps) |
| `--seed` | Random | Random seed for reproducibility |
| `--interpolate` | None | Use `film` to double framerate to 32fps |
| `--crf` | 18 | Video quality (lower = better, 18 recommended) |
| `--url` | http://localhost:8188 | ComfyUI server URL |
| `--timeout` | 1800 | Generation timeout in seconds |

## Examples

### 1. Basic Square Video (640x640)

```bash
python scripts/generate_wan22_text_video.py \
  "A robot dancing in a futuristic city at night"
```

**Output**: `output/video/t2v_640x640_81f_XXXXX_00001.mp4` (~5 seconds @ 16fps)

### 2. HD Portrait Video (832x1216)

```bash
python scripts/generate_wan22_text_video.py \
  "Young woman with blonde hair turning to camera, smiling, golden hour lighting" \
  --width 832 --height 1216 --frames 161
```

**Output**: ~10 seconds @ 16fps

### 3. With FILM Interpolation (32fps)

```bash
python scripts/generate_wan22_text_video.py \
  "Ocean waves crashing on a rocky shore at sunset" \
  --frames 81 --interpolate film
```

**Output**: 
- `output/video/t2v_640x640_81f_XXXXX_00001.mp4` (16fps)
- `output/video/t2v_640x640_81f_XXXXX_00001_32fps.mp4` (32fps)

### 4. Reproducible Generation (Fixed Seed)

```bash
python scripts/generate_wan22_text_video.py \
  "Astronaut floating in space with Earth in background" \
  --seed 42 --frames 81
```

### 5. Custom Negative Prompt

```bash
python scripts/generate_wan22_text_video.py \
  "Cute puppy playing in a garden" \
  --negative "static, blurry, low quality, deformed, ugly"
```

## Resolution Recommendations

| Use Case | Resolution | Frames | Duration @ 16fps | VRAM (RTX 4090) |
|----------|-----------|--------|------------------|-----------------|
| **Quick test** | 640×640 | 81 | ~5s | ~21GB |
| **Standard square** | 768×768 | 81 | ~5s | ~23GB |
| **Portrait** | 832×1216 | 81 | ~5s | ~24GB |
| **Landscape** | 1216×832 | 81 | ~5s | ~24GB |
| **Longer video** | 640×640 | 161 | ~10s | ~22GB |

**Note**: The official template uses **fp8_scaled** quantization, making it very VRAM-efficient.

## Frame Count Guidelines

| Frames | Duration @ 16fps | Duration @ 32fps (interpolated) | Typical Use |
|--------|------------------|--------------------------------|-------------|
| **81** | ~5 seconds | ~10 seconds | Default, quick preview |
| **161** | ~10 seconds | ~20 seconds | Standard video |
| **241** | ~15 seconds | ~30 seconds | Longer sequences |

**Tip**: Start with 81 frames for testing, then increase for final renders.

## Prompt Writing Tips

### Good Prompts

✅ **Be descriptive and specific**:
```
"A young woman with flowing red hair walks through a cherry blossom garden at sunset, 
petals falling around her, cinematic slow-motion, warm golden lighting"
```

✅ **Include motion descriptions**:
```
"Ocean waves rolling onto a sandy beach, sea foam spreading across the shore, 
seagulls flying overhead, late afternoon light"
```

✅ **Specify style and mood**:
```
"Cyberpunk city street at night, neon signs reflecting on wet pavement, 
people walking with umbrellas, cinematic sci-fi atmosphere"
```

### Avoid

❌ **Too vague**: "A person"  
✅ **Better**: "A young man with dark hair wearing a leather jacket"

❌ **Static descriptions**: "A mountain"  
✅ **Better**: "Clouds moving over a snow-capped mountain peak at sunrise"

❌ **Conflicting elements**: "Day and night scene"  
✅ **Better**: "Twilight scene transitioning from day to night"

### Default Negative Prompt

The script uses a comprehensive negative prompt by default (Chinese + English):

```
色调艳丽，过曝，静态，细节模糊不清，字幕，风格，作品，画作，画面，静止，整体发灰，
最差质量，低质量，JPEG压缩残留，丑陋的，残缺的，多余的手指，画得不好的手部，
画得不好的脸部，畸形的，毁容的，形态畸形的肢体，手指融合，静止不动的画面，
杂乱的背景，三条腿，背景人很多，倒着走，裸露，NSFW
```

You can override it with `--negative "your custom negative prompt"`.

## Technical Details

### Workflow Structure

The T2V workflow uses a **2-pass sampling** approach:

1. **High Noise Pass (Steps 0-2)**:
   - Model: `wan2.2_t2v_high_noise_14B_fp8_scaled.safetensors`
   - LoRA: `wan2.2_t2v_lightx2v_4steps_lora_v1.1_high_noise.safetensors`
   - Sampler: Euler, 4 steps, CFG 1.0, shift 5.0
   - Purpose: Generate overall structure and motion

2. **Low Noise Pass (Steps 2-4)**:
   - Model: `wan2.2_t2v_low_noise_14B_fp8_scaled.safetensors`
   - LoRA: `wan2.2_t2v_lightx2v_4steps_lora_v1.1_low_noise.safetensors`
   - Sampler: Euler, 4 steps, CFG 1.0, shift 5.0
   - Purpose: Refine details and coherence

### Key Components

```
Text Prompt
    ↓
CLIP Text Encoder (umt5_xxl_fp8)
    ↓
Empty Latent (width × height × frames)
    ↓
High Noise KSampler (steps 0-2)
    ↓
Low Noise KSampler (steps 2-4)
    ↓
VAE Decode (wan_2.1_vae)
    ↓
Video Output (16fps MP4)
```

### Required Models

All models are downloaded automatically by ComfyUI when you load the workflow:

- **Diffusion Models** (~16GB each, fp8_scaled):
  - `wan2.2_t2v_high_noise_14B_fp8_scaled.safetensors`
  - `wan2.2_t2v_low_noise_14B_fp8_scaled.safetensors`

- **4-Step LoRAs** (~1.5GB each):
  - `wan2.2_t2v_lightx2v_4steps_lora_v1.1_high_noise.safetensors`
  - `wan2.2_t2v_lightx2v_4steps_lora_v1.1_low_noise.safetensors`

- **Text Encoder** (~4.8GB):
  - `umt5_xxl_fp8_e4m3fn_scaled.safetensors`

- **VAE** (~159MB):
  - `wan_2.1_vae.safetensors`

**Total**: ~40GB of models

## Generation Speed

Benchmarks on **RTX 4090 24GB**:

| Configuration | Resolution | Frames | Time | Speed |
|---------------|-----------|--------|------|-------|
| fp8 + 4-step LoRA | 640×640 | 81 | ~108s | **Default** |
| fp8 + 4-step LoRA | 832×1216 | 81 | ~150s | HD portrait |
| fp8 + 4-step LoRA | 640×640 | 161 | ~210s | Long video |

**Note**: Without the 4-step LoRA, generation would take ~500-600s for 81 frames.

## FILM Interpolation

The script supports FILM (Frame Interpolation for Large Motion) to double the framerate:

```bash
python scripts/generate_wan22_text_video.py \
  "Your prompt here" \
  --interpolate film --crf 18
```

- **Input**: 16fps MP4
- **Output**: 32fps MP4 (smoother motion)
- **CRF**: 18 recommended (lower = higher quality, larger file)
- **Time**: ~30-60 seconds for 81 frames

## Troubleshooting

### Out of Memory (OOM)

**Symptoms**: ComfyUI crashes or shows CUDA OOM error

**Solutions**:
1. Reduce resolution: Try 640×640 or 512×512
2. Reduce frame count: Start with 81 frames
3. Enable model offloading in ComfyUI settings
4. Close other GPU-intensive applications

### Generation Too Slow

**Check**:
1. Ensure 4-step LoRAs are loaded (template should have them by default)
2. Verify fp8_scaled models are being used (not fp16)
3. Check GPU utilization (should be near 100%)

### Poor Quality Output

**Try**:
1. Improve your prompt: Be more descriptive and specific
2. Add motion descriptions: "flowing", "moving", "turning"
3. Adjust negative prompt: Add unwanted elements
4. Try different seeds: Results can vary significantly

### Static or Low-Motion Video

**Tips**:
1. Use motion verbs: "walking", "flying", "flowing", "dancing"
2. Describe transitions: "turning to camera", "zooming out"
3. Avoid static descriptions: "standing still", "frozen"
4. The 4-step LoRA can reduce motion compared to 20-step sampling

### Video Not Found After Generation

**Check**:
1. Look in `output/video/` directory
2. Check ComfyUI logs for errors
3. Ensure `SaveVideo` node (80) is active
4. Try increasing `--timeout` for complex generations

## Comparison: T2V vs I2V vs S2V

| Feature | T2V | I2V | S2V |
|---------|-----|-----|-----|
| **Input** | Text prompt | Image + text | Image + audio |
| **Control** | Low | Medium | High (lip-sync) |
| **Speed** | Fast (~2-4 min) | Medium (~2-3 min) | Medium (~3-5 min) |
| **Use Case** | Creative generation | Image animation | Audio-driven video |
| **Quality** | High variation | Controlled | Speech-aligned |
| **Models** | 2 UNETs (high/low noise) | 2 UNETs (high/low noise) | 1 UNET + audio encoder |

## Integration with Other Tools

### Export for Editing

The generated videos are standard MP4 files compatible with:
- Adobe Premiere Pro
- DaVinci Resolve
- Final Cut Pro
- FFmpeg for further processing

### Upscaling

For higher resolution, consider using video upscaling tools:
```bash
# Example with FFmpeg (basic)
ffmpeg -i input.mp4 -vf scale=1920:1080:flags=lanczos output.mp4

# For AI upscaling, use tools like:
# - Topaz Video AI
# - Real-ESRGAN (open-source)
```

### Batch Processing

To generate multiple videos, use a shell script:

```bash
#!/bin/bash
prompts=(
  "A cat playing piano"
  "Ocean waves at sunset"
  "Astronaut in space"
)

for prompt in "${prompts[@]}"; do
  python scripts/generate_wan22_text_video.py "$prompt" \
    --seed 42 --frames 81
done
```

## API Template

The script uses `scripts/last_prompt_api_format_t2v.json`, which contains:

- **21 active nodes** (4-step LoRA workflow)
- **2 KSamplerAdvanced**: High noise (0-2) + Low noise (2-4)
- **2 LoraLoaderModelOnly**: Speed optimization
- **Fixed parameters**: 4 steps, CFG 1.0, Euler sampler, shift 5.0

### Key Node IDs

- `71`: CLIPLoader
- `73`: VAELoader
- `75`: UNETLoader (High Noise)
- `76`: UNETLoader (Low Noise)
- `83`: LoRA (High Noise)
- `85`: LoRA (Low Noise)
- `82`: ModelSampling (High Noise)
- `86`: ModelSampling (Low Noise)
- `89`: Positive Prompt
- `72`: Negative Prompt
- `74`: Empty Latent
- `81`: KSampler (High Noise)
- `78`: KSampler (Low Noise)
- `87`: VAE Decode
- `88`: Create Video
- `80`: Save Video

## Advanced Usage

### Custom Workflow Template

To modify the workflow:

1. Open `user/default/workflows/video_wan2_2_14B_t2v.json` in ComfyUI
2. Make your changes
3. Export to API format
4. Save as `scripts/last_prompt_api_format_t2v_custom.json`
5. Update `API_PROMPT_TEMPLATE_PATH` in the script

### Programmatic Usage

```python
from pathlib import Path
import sys

# Add project to path
sys.path.insert(0, str(Path(__file__).parent.parent))

from scripts.generate_wan22_text_video import generate_text_video

# Generate video
output = generate_text_video(
    positive_prompt="A robot dancing in the rain",
    negative_prompt="static, blurry",
    width=832,
    height=1216,
    frames=161,
    seed=42,
    interpolate=True,
    crf=18
)

print(f"Generated: {output}")
```

## Resources

- **Official Wan 2.2 Docs**: https://docs.comfy.org/tutorials/video/wan/wan2_2
- **Model Downloads**: https://huggingface.co/Comfy-Org/Wan_2.2_ComfyUI_Repackaged
- **ComfyUI**: https://github.com/comfyanonymous/ComfyUI
- **FILM Interpolation**: https://github.com/google-research/frame-interpolation

## Related Documentation

- [Image-to-Video Guide](FIRST_LAST_FRAME_GUIDE.md)
- [Sound-to-Video Guide](S2V_GUIDE.md)
- [CLIP Vision Guide](CLIP_VISION_GUIDE.md)
- [FILM Interpolation Pipeline](../scripts/interpolate_pipeline.py)

---

**Need Help?** Check the [Troubleshooting](#troubleshooting) section or review ComfyUI logs for errors.

