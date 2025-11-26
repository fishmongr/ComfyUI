# Default Negative Prompts Updated

**Date**: November 26, 2025  
**Change**: Standardized all workflows to use the comprehensive Chinese negative prompt

---

## Updated Templates

All three workflow templates now use the **same Chinese negative prompt** from the official Wan 2.2 templates:

```
色调艳丽，过曝，静态，细节模糊不清，字幕，风格，作品，画作，画面，静止，整体发灰，最差质量，低质量，JPEG压缩残留，丑陋的，残缺的，多余的手指，画得不好的手部，画得不好的脸部，畸形的，毁容的，形态畸形的肢体，手指融合，静止不动的画面，杂乱的背景，三条腿，背景人很多，倒着走，裸露，NSFW
```

### Translation

**Chinese → English**:
- 色调艳丽 = Overly vivid colors
- 过曝 = Overexposed
- 静态 = Static
- 细节模糊不清 = Blurry details
- 字幕 = Subtitles
- 风格，作品，画作，画面 = Style, artwork, painting, frame
- 静止 = Still/frozen
- 整体发灰 = Overall grayish
- 最差质量，低质量 = Worst quality, low quality
- JPEG压缩残留 = JPEG compression artifacts
- 丑陋的，残缺的 = Ugly, deformed
- 多余的手指 = Extra fingers
- 画得不好的手部，画得不好的脸部 = Badly drawn hands, badly drawn face
- 畸形的，毁容的 = Malformed, disfigured
- 形态畸形的肢体 = Malformed limbs
- 手指融合 = Fused fingers
- 静止不动的画面 = Static/frozen frame
- 杂乱的背景 = Messy background
- 三条腿 = Three legs
- 背景人很多 = Many people in background
- 倒着走 = Walking backwards
- 裸露 = Nudity
- NSFW = Not safe for work

---

## Files Updated

### 1. S2V Template (`scripts/last_prompt_api_format_s2v.json`)

**Before**:
```
"low quality, blurry, distorted, morphing, inconsistent motion, artifacting, glitchy"
```

**After**:
```
"色调艳丽，过曝，静态，细节模糊不清，字幕，风格，作品，画作，画面，静止，整体发灰，最差质量，低质量，JPEG压缩残留，丑陋的，残缺的，多余的手指，画得不好的手部，画得不好的脸部，畸形的，毁容的，形态畸形的肢体，手指融合，静止不动的画面，杂乱的背景，三条腿，背景人很多，倒着走，裸露，NSFW"
```

**Impact**: Much more comprehensive - covers anatomy issues, color problems, static frames, and quality issues

### 2. I2V Template (`scripts/last_prompt_api_format_firstlast.json`)

**Before**:
```
"distortion, blurry textures, morphing, inconsistent proportions, extra limbs, duplicated features, stretched frames, flicker, jitter, camera shake, warped shapes, low detail, oversharpen, extreme motion blur, artifacting, color banding"
```

**After**:
```
"色调艳丽，过曝，静态，细节模糊不清，字幕，风格，作品，画作，画面，静止，整体发灰，最差质量，低质量，JPEG压缩残留，丑陋的，残缺的，多余的手指，画得不好的手部，画得不好的脸部，畸形的，毁容的，形态畸形的肢体，手指融合，静止不动的画面，杂乱的背景，三条腿，背景人很多，倒着走，裸露，NSFW"
```

**Impact**: Switched from English video-specific terms to comprehensive Chinese prompt covering more issues

### 3. T2V Template (`scripts/last_prompt_api_format_t2v.json`)

**Status**: ✅ **Already had the correct Chinese negative prompt** - no changes needed

---

## Why This Matters

### Better Quality Control

The comprehensive Chinese negative prompt helps avoid:

1. **Anatomy Issues**:
   - Extra/fused fingers
   - Badly drawn hands/faces
   - Malformed limbs
   - Extra body parts (three legs, etc.)

2. **Quality Issues**:
   - Low quality, worst quality
   - JPEG compression artifacts
   - Blurry details
   - Overexposed colors

3. **Motion Issues**:
   - Static/frozen frames
   - Walking backwards

4. **Style Issues**:
   - Overly vivid colors
   - Overall grayish tone
   - Painting/artwork style (when you want photorealistic)

5. **Content Filtering**:
   - NSFW content
   - Nudity

### Chinese vs English

While the CLIP model (umt5_xxl) is multilingual and understands both Chinese and English, the official Wan 2.2 templates use Chinese negative prompts. This suggests the model may have been trained with Chinese prompts or that Chinese terms are more effective for these specific quality controls.

---

## Customization

Users can still override the default negative prompt with `--negative`:

```bash
# S2V with custom English negative
python scripts/generate_wan22_sound_video.py input/audio.m4a \
  --ref-image input/img.jpg \
  --negative "blurry, low quality, distorted"

# I2V with custom negative
python scripts/generate_wan22_video.py input/image.jpg \
  --negative "static, frozen, bad anatomy"

# T2V with custom negative
python scripts/generate_wan22_text_video.py "A cat playing piano" \
  --negative "blurry, low motion, artifacts"
```

---

## Testing Impact

To test if the new negative prompt improves quality, compare:

**Before** (old English prompt):
```bash
# Generate with old template (would need to revert)
```

**After** (new Chinese prompt):
```bash
# S2V
python scripts/generate_wan22_sound_video.py input/audio.m4a \
  --ref-image input/img.jpg --frames 160

# I2V
python scripts/generate_wan22_video.py input/image.jpg --frames 161

# T2V
python scripts/generate_wan22_text_video.py "Beautiful woman turning head" \
  --frames 81
```

**Expected improvements**:
- Fewer deformed hands/faces
- Better motion quality
- Fewer static/frozen frames
- Better overall image quality

---

## Compatibility

✅ **Fully backward compatible** - Users who were already using custom `--negative` prompts will continue to work exactly as before. Only the *default* prompt has changed.

---

## Summary

All three Wan 2.2 workflow templates now use the **comprehensive Chinese negative prompt** from the official ComfyUI templates. This provides:

- ✅ Consistency across all workflows (I2V, S2V, T2V)
- ✅ More comprehensive quality control
- ✅ Matches official Wan 2.2 standards
- ✅ Better anatomy/quality/motion handling
- ✅ Still fully customizable via `--negative` flag

The change should result in **higher quality outputs with fewer common artifacts** like bad hands, static frames, and quality issues.

