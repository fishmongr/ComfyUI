# Model Properties Reference

This document provides a comprehensive list of all properties supported by each model, including default values, required/optional status, min/max/step values, allowed options, and descriptions.

**Last Updated**: 2025-01-XX

---

## Table of Contents

1. [WAN v2.2 Models](#wan-v22-models)
   - [Text-to-Video (T2V)](#text-to-video-t2v)
   - [Image-to-Video (I2V)](#image-to-video-i2v)
   - [Sound-to-Video (S2V)](#sound-to-video-s2v)
   - [Animate Move](#animate-move)
   - [Animate Replace](#animate-replace)
2. [Z-Image Turbo BF16](#z-image-turbo-bf16)
3. [Qwen Image Edit Plus FP8](#qwen-image-edit-plus-fp8)
4. [Flux.2 Dev FP8](#flux2-dev-fp8)

---

## WAN v2.2 Models

### Text-to-Video (T2V)

#### `wan_v2.2-14b-fp8_t2v_lightx2v` (Lightning - 4 steps)

**Description**: Fast text-to-video generation using 4-step LoRA distillation. Generates videos from text prompts.

**Properties**:

| Property | Type | Required | Default | Min | Max | Step | Description |
|----------|------|----------|---------|-----|-----|------|-------------|
| `positivePrompt` | string | Yes | - | - | - | - | Text description of what to generate |
| `negativePrompt` | string | No | - | - | - | - | Text description of what to avoid |
| `width` | integer | Yes | 640 | 480 | 1536 | 16 | Output video width in pixels |
| `height` | integer | Yes | 640 | 480 | 1536 | 16 | Output video height in pixels |
| `frames` | integer | Yes | 81 | 1 | 161 | 1 | Number of frames to generate |
| `fps` | integer | No | 16 | - | - | - | Frames per second (typically 16) |
| `seed` | integer | No | 0 | 0 | 2^48 | 1 | Random seed for reproducibility |
| `steps` | integer | No | 4 | - | - | - | Number of denoising steps (fixed at 4 for lightning) |
| `shift` | float | No | 5.0 | - | - | - | Motion shift parameter (controls motion intensity). Typical range: 1.0-8.0 |
| `cfg` | float | No | 1.0 | - | - | - | Classifier-free guidance scale (fixed at 1.0 for lightning) |
| `filenamePrefix` | string | No | - | - | - | - | Prefix for output filename |

**Assets**: None required

---

#### `wan_v2.2-14b-fp8_t2v` (Full - 20 steps)

**Description**: High-quality text-to-video generation using full 20-step sampling. Better quality than lightning version.

**Properties**:

| Property | Type | Required | Default | Min | Max | Step | Description |
|----------|------|----------|---------|-----|-----|------|-------------|
| `positivePrompt` | string | Yes | - | - | - | - | Text description of what to generate |
| `negativePrompt` | string | No | - | - | - | - | Text description of what to avoid |
| `width` | integer | Yes | 640 | 480 | 1536 | 16 | Output video width in pixels |
| `height` | integer | Yes | 640 | 480 | 1536 | 16 | Output video height in pixels |
| `frames` | integer | Yes | 81 | 1 | 161 | 1 | Number of frames to generate |
| `fps` | integer | No | 16 | - | - | - | Frames per second (typically 16) |
| `seed` | integer | No | 0 | 0 | 2^48 | 1 | Random seed for reproducibility |
| `steps` | integer | No | 20 | - | - | - | Number of denoising steps (fixed at 20 for full) |
| `shift` | float | No | 8.0 | - | - | - | Motion shift parameter (controls motion intensity). Typical range: 1.0-8.0 |
| `cfg` | float | No | 3.5 | - | - | - | Classifier-free guidance scale |
| `filenamePrefix` | string | No | - | - | - | - | Prefix for output filename |

**Assets**: None required

---

### Image-to-Video (I2V)

#### `wan_v2.2-14b-fp8_i2v_lightx2v` (Lightning - 4 steps)

**Description**: Fast image-to-video generation using 4-step LoRA distillation. Animates a starting image or transitions between start and end images.

**Properties**:

| Property | Type | Required | Default | Min | Max | Step | Description |
|----------|------|----------|---------|-----|-----|------|-------------|
| `positivePrompt` | string | Yes | - | - | - | - | Text description of what to generate |
| `negativePrompt` | string | No | - | - | - | - | Text description of what to avoid |
| `width` | integer | Yes | 640 | 480 | 1536 | 16 | Output video width in pixels |
| `height` | integer | Yes | 640 | 480 | 1536 | 16 | Output video height in pixels |
| `frames` | integer | Yes | 81 | 1 | 161 | 1 | Number of frames to generate |
| `fps` | integer | No | 16 | - | - | - | Frames per second (typically 16) |
| `seed` | integer | No | 0 | 0 | 2^48 | 1 | Random seed for reproducibility |
| `steps` | integer | No | 4 | - | - | - | Number of denoising steps (fixed at 4 for lightning) |
| `shift` | float | No | 5.0 | - | - | - | Motion shift parameter (controls motion intensity) |
| `cfg` | float | No | 1.0 | - | - | - | Classifier-free guidance scale (fixed at 1.0 for lightning) |
| `filenamePrefix` | string | No | - | - | - | - | Prefix for output filename |

**Assets**:

| Asset | Job Key | Required | Description |
|-------|---------|----------|-------------|
| `start_image` | `referenceImage` | No* | Starting image to animate. At least one of referenceImage or referenceImageEnd must be provided. |
| `end_image` | `referenceImageEnd` | No* | Ending image for transition. Optional if referenceImage is provided. |

*Note: At least one of `referenceImage` or `referenceImageEnd` must be provided. Either can be used alone.

---

#### `wan_v2.2-14b-fp8_i2v` (Full - 20 steps)

**Description**: High-quality image-to-video generation using full 20-step sampling. Animates a starting image or transitions between start and end images.

**Properties**:

| Property | Type | Required | Default | Min | Max | Step | Description |
|----------|------|----------|---------|-----|-----|------|-------------|
| `positivePrompt` | string | Yes | - | - | - | - | Text description of what to generate |
| `negativePrompt` | string | No | - | - | - | - | Text description of what to avoid |
| `width` | integer | Yes | 640 | 480 | 1536 | 16 | Output video width in pixels |
| `height` | integer | Yes | 640 | 480 | 1536 | 16 | Output video height in pixels |
| `frames` | integer | Yes | 81 | 1 | 161 | 1 | Number of frames to generate |
| `fps` | integer | No | 16 | - | - | - | Frames per second (typically 16) |
| `seed` | integer | No | 0 | 0 | 2^48 | 1 | Random seed for reproducibility |
| `steps` | integer | No | 20 | - | - | - | Number of denoising steps (fixed at 20 for full) |
| `shift` | float | No | 8.0 | - | - | - | Motion shift parameter (controls motion intensity). Typical range: 1.0-8.0 |
| `cfg` | float | No | 4.0 | - | - | - | Classifier-free guidance scale |
| `filenamePrefix` | string | No | - | - | - | - | Prefix for output filename |

**Assets**:

| Asset | Job Key | Required | Description |
|-------|---------|----------|-------------|
| `start_image` | `referenceImage` | No* | Starting image to animate. At least one of referenceImage or referenceImageEnd must be provided. |
| `end_image` | `referenceImageEnd` | No* | Ending image for transition. Optional if referenceImage is provided. |

*Note: At least one of `referenceImage` or `referenceImageEnd` must be provided. Either can be used alone.

---

### Sound-to-Video (S2V)

#### `wan_v2.2-14b-fp8_s2v_lightx2v` (Lightning - 4 steps)

**Description**: Fast sound-to-video generation using 4-step LoRA distillation. Generates video synchronized to audio input.

**Properties**:

| Property | Type | Required | Default | Min | Max | Step | Description |
|----------|------|----------|---------|-----|-----|------|-------------|
| `positivePrompt` | string | Yes | - | - | - | - | Text description of what to generate |
| `negativePrompt` | string | No | - | - | - | - | Text description of what to avoid |
| `width` | integer | Yes | 640 | 480 | 1536 | 16 | Output video width in pixels |
| `height` | integer | Yes | 640 | 480 | 1536 | 16 | Output video height in pixels |
| `frames` | integer | Yes | 77 | 1 | 321 | 1 | Number of frames to generate |
| `fps` | integer | No | 16 | - | - | - | Frames per second (typically 16) |
| `seed` | integer | No | 0 | 0 | 2^48 | 1 | Random seed for reproducibility |
| `steps` | integer | No | 4 | - | - | - | Number of denoising steps (fixed at 4 for lightning) |
| `shift` | float | No | 8.0 | - | - | - | Motion shift parameter (controls motion intensity). Typical range: 1.0-8.0 |
| `cfg` | float | No | 1.0 | - | - | - | Classifier-free guidance scale (fixed at 1.0 for lightning) |
| `audioStart` | float | No | 0.0 | 0.0 | - | - | Audio start time in seconds (where to begin reading audio). Must be >= 0.0 |
| `audioDuration` | float | No | 5.0 | - | - | - | Duration of audio to use in seconds. If not provided, calculated from frames/fps |
| `filenamePrefix` | string | No | - | - | - | - | Prefix for output filename |

**Assets**:

| Asset | Job Key | Required | Description |
|-------|---------|----------|-------------|
| `audio` | `audio` | No* | Audio file to synchronize video to. Optional but recommended. |
| `reference_image` | `referenceImage` | No* | Reference image to guide generation. Optional but recommended. |

*Note: Assets are optional but at least one is recommended for best results.

---

#### `wan_v2.2-14b-fp8_s2v` (Full - 20 steps)

**Description**: High-quality sound-to-video generation using full 20-step sampling. Generates video synchronized to audio input.

**Properties**:

| Property | Type | Required | Default | Min | Max | Step | Description |
|----------|------|----------|---------|-----|-----|------|-------------|
| `positivePrompt` | string | Yes | - | - | - | - | Text description of what to generate |
| `negativePrompt` | string | No | - | - | - | - | Text description of what to avoid |
| `width` | integer | Yes | 640 | 480 | 1536 | 16 | Output video width in pixels |
| `height` | integer | Yes | 640 | 480 | 1536 | 16 | Output video height in pixels |
| `frames` | integer | Yes | 77 | 1 | 321 | 1 | Number of frames to generate |
| `fps` | integer | No | 16 | - | - | - | Frames per second (typically 16) |
| `seed` | integer | No | 0 | 0 | 2^48 | 1 | Random seed for reproducibility |
| `steps` | integer | No | 20 | - | - | - | Number of denoising steps (fixed at 20 for full) |
| `shift` | float | No | 8.0 | - | - | - | Motion shift parameter (controls motion intensity). Typical range: 1.0-8.0 |
| `cfg` | float | No | 6.0 | - | - | - | Classifier-free guidance scale |
| `audioStart` | float | No | 0.0 | 0.0 | - | - | Audio start time in seconds (where to begin reading audio). Must be >= 0.0 |
| `audioDuration` | float | No | 5.0 | - | - | - | Duration of audio to use in seconds. If not provided, calculated from frames/fps |
| `filenamePrefix` | string | No | - | - | - | - | Prefix for output filename |

**Assets**:

| Asset | Job Key | Required | Description |
|-------|---------|----------|-------------|
| `audio` | `audio` | No* | Audio file to synchronize video to. Optional but recommended. |
| `reference_image` | `referenceImage` | No* | Reference image to guide generation. Optional but recommended. |

*Note: Assets are optional but at least one is recommended for best results.

---

### Animate Move

#### `wan_v2.2-14b-fp8_animate-move_lightx2v` (Lightning - 6 steps)

**Description**: Fast character animation using 6-step LoRA distillation. Makes a character perform movements from a reference video.

**Properties**:

| Property | Type | Required | Default | Min | Max | Step | Description |
|----------|------|----------|---------|-----|-----|------|-------------|
| `positivePrompt` | string | Yes | - | - | - | - | Text description of the animation |
| `negativePrompt` | string | No | - | - | - | - | Text description of what to avoid |
| `width` | integer | Yes | 640 | 480 | 1536 | 16 | Output video width in pixels |
| `height` | integer | Yes | 640 | 480 | 1536 | 16 | Output video height in pixels |
| `frames` | integer | Yes | 49 | 1 | 321 | 1 | Number of frames to generate |
| `fps` | integer | No | 16 | - | - | - | Frames per second (typically 16) |
| `seed` | integer | No | 0 | 0 | 2^48 | 1 | Random seed for reproducibility |
| `steps` | integer | No | 6 | - | - | - | Number of denoising steps (fixed at 6 for lightning) |
| `shift` | float | No | 8.0 | - | - | - | Motion shift parameter (controls motion intensity). Typical range: 1.0-8.0 |
| `cfg` | float | No | 1.0 | - | - | - | Classifier-free guidance scale (fixed at 1.0 for lightning) |
| `filenamePrefix` | string | No | - | - | - | - | Prefix for output filename |

**Assets**:

| Asset | Job Key | Required | Description |
|-------|---------|----------|-------------|
| `character_image` | `referenceImage` | No* | Image of the character to animate. Optional but recommended. |
| `driving_video` | `video` | No* | Video with movements to copy. Optional but recommended. |

*Note: Assets are optional but at least one is recommended for best results.

---

#### `wan_v2.2-14b-fp8_animate-move` (Full - 20 steps)

**Description**: High-quality character animation using full 20-step sampling. Makes a character perform movements from a reference video.

**Properties**:

| Property | Type | Required | Default | Min | Max | Step | Description |
|----------|------|----------|---------|-----|-----|------|-------------|
| `positivePrompt` | string | Yes | - | - | - | - | Text description of the animation |
| `negativePrompt` | string | No | - | - | - | - | Text description of what to avoid |
| `width` | integer | Yes | 640 | 480 | 1536 | 16 | Output video width in pixels |
| `height` | integer | Yes | 640 | 480 | 1536 | 16 | Output video height in pixels |
| `frames` | integer | Yes | 49 | 1 | 321 | 1 | Number of frames to generate |
| `fps` | integer | No | 16 | - | - | - | Frames per second (typically 16) |
| `seed` | integer | No | 0 | 0 | 2^48 | 1 | Random seed for reproducibility |
| `steps` | integer | No | 20 | - | - | - | Number of denoising steps (fixed at 20 for full) |
| `shift` | float | No | 8.0 | - | - | - | Motion shift parameter (controls motion intensity). Typical range: 1.0-8.0 |
| `cfg` | float | No | 4.0 | - | - | - | Classifier-free guidance scale |
| `filenamePrefix` | string | No | - | - | - | - | Prefix for output filename |

**Assets**:

| Asset | Job Key | Required | Description |
|-------|---------|----------|-------------|
| `character_image` | `referenceImage` | No* | Image of the character to animate. Optional but recommended. |
| `driving_video` | `video` | No* | Video with movements to copy. Optional but recommended. |

*Note: Assets are optional but at least one is recommended for best results.

---

### Animate Replace

#### `wan_v2.2-14b-fp8_animate-replace_lightx2v` (Lightning - 6 steps)

**Description**: Fast character replacement using 6-step LoRA distillation. Replaces a character in a video while preserving scene lighting and color tone.

**Properties**:

| Property | Type | Required | Default | Min | Max | Step | Description |
|----------|------|----------|---------|-----|-----|------|-------------|
| `positivePrompt` | string | Yes | - | - | - | - | Text description of the replacement |
| `negativePrompt` | string | No | - | - | - | - | Text description of what to avoid |
| `width` | integer | Yes | 640 | 480 | 1536 | 16 | Output video width in pixels |
| `height` | integer | Yes | 640 | 480 | 1536 | 16 | Output video height in pixels |
| `frames` | integer | Yes | 49 | 1 | 321 | 1 | Number of frames to generate |
| `fps` | integer | No | 16 | - | - | - | Frames per second (typically 16) |
| `seed` | integer | No | 0 | 0 | 2^48 | 1 | Random seed for reproducibility |
| `steps` | integer | No | 6 | - | - | - | Number of denoising steps (fixed at 6 for lightning) |
| `shift` | float | No | 8.0 | - | - | - | Motion shift parameter (controls motion intensity). Typical range: 1.0-8.0 |
| `cfg` | float | No | 1.0 | - | - | - | Classifier-free guidance scale (fixed at 1.0 for lightning) |
| `sam2Coordinates` | string | No | `[{"x": 416, "y": 608}]` | - | - | - | SAM2 click coordinates for character detection (JSON array of {x, y} objects). Typically center of frame: `[{"x": width/2, "y": height/2}]` |
| `filenamePrefix` | string | No | - | - | - | - | Prefix for output filename |

**Assets**:

| Asset | Job Key | Required | Description |
|-------|---------|----------|-------------|
| `character_image` | `referenceImage` | No* | Image of the new character to insert. Optional but recommended. |
| `source_video` | `video` | No* | Video containing character to replace. Optional but recommended. |

*Note: Assets are optional but at least one is recommended for best results. `sam2Coordinates` should point to the character location in the source video (typically center of frame).

---

#### `wan_v2.2-14b-fp8_animate-replace` (Full - 20 steps)

**Description**: High-quality character replacement using full 20-step sampling. Replaces a character in a video while preserving scene lighting and color tone.

**Properties**:

| Property | Type | Required | Default | Min | Max | Step | Description |
|----------|------|----------|---------|-----|-----|------|-------------|
| `positivePrompt` | string | Yes | - | - | - | - | Text description of the replacement |
| `negativePrompt` | string | No | - | - | - | - | Text description of what to avoid |
| `width` | integer | Yes | 640 | 480 | 1536 | 16 | Output video width in pixels |
| `height` | integer | Yes | 640 | 480 | 1536 | 16 | Output video height in pixels |
| `frames` | integer | Yes | 49 | 1 | 321 | 1 | Number of frames to generate |
| `fps` | integer | No | 16 | - | - | - | Frames per second (typically 16) |
| `seed` | integer | No | 0 | 0 | 2^48 | 1 | Random seed for reproducibility |
| `steps` | integer | No | 20 | - | - | - | Number of denoising steps (fixed at 20 for full) |
| `shift` | float | No | 8.0 | - | - | - | Motion shift parameter (controls motion intensity). Typical range: 1.0-8.0 |
| `cfg` | float | No | 4.0 | - | - | - | Classifier-free guidance scale |
| `sam2Coordinates` | string | No | `[{"x": 416, "y": 608}]` | - | - | - | SAM2 click coordinates for character detection (JSON array of {x, y} objects). Typically center of frame: `[{"x": width/2, "y": height/2}]` |
| `filenamePrefix` | string | No | - | - | - | - | Prefix for output filename |

**Assets**:

| Asset | Job Key | Required | Description |
|-------|---------|----------|-------------|
| `character_image` | `referenceImage` | No* | Image of the new character to insert. Optional but recommended. |
| `source_video` | `video` | No* | Video containing character to replace. Optional but recommended. |

*Note: Assets are optional but at least one is recommended for best results. `sam2Coordinates` should point to the character location in the source video (typically center of frame).

---

## Z-Image Turbo BF16

### `z_image_turbo_bf16` (Text-to-Image)

**Description**: Fast text-to-image generation. Supports both English and Chinese prompts. Uses variant `t2i` for text-to-image.

**Properties**:

| Property | Type | Required | Default | Min | Max | Step | Description |
|----------|------|----------|---------|-----|-----|------|-------------|
| `positivePrompt` | string | Yes | - | - | - | - | Text description of what to generate |
| `width` | integer | Yes | 1024 | 512 | 2048 | 16 | Output image width in pixels |
| `height` | integer | Yes | 1024 | 512 | 2048 | 16 | Output image height in pixels |
| `seed` | integer | No | 0 | 0 | 2^48 | 1 | Random seed for reproducibility |
| `steps` | integer | No | 9 | 4 | 16 | 1 | Number of denoising steps |
| `cfg` | float | No | 1.0 | 1.0 | 3.0 | 0.1 | Classifier-free guidance scale |
| `sampler` | string | No | `res_multistep` | - | - | - | Sampler algorithm (see allowed values below) |
| `scheduler` | string | No | `simple` | - | - | - | Scheduler algorithm (see allowed values below) |
| `shift` | float | No | 3.0 | 1.0 | 6.0 | 0.5 | Shift parameter for generation |
| `filenamePrefix` | string | No | - | - | - | - | Prefix for output filename |

**Allowed Values**:
- `sampler`: `["res_multistep", "res_multistep_cfg_pp", "euler", "dpmpp_2m", "dpmpp_2m_sde"]`
- `scheduler`: `["simple", "normal", "sgm_uniform", "beta"]`

**Assets**: None required

---

### `z_image_turbo_bf16` (Image-to-Image)

**Description**: Fast image-to-image generation with guide image. Uses variant `i2i` for image-to-image. Lower denoise preserves more of the original.

**Properties**:

| Property | Type | Required | Default | Min | Max | Step | Description |
|----------|------|----------|---------|-----|-----|------|-------------|
| `positivePrompt` | string | Yes | - | - | - | - | Text description of what to generate |
| `seed` | integer | No | 0 | 0 | 2^48 | 1 | Random seed for reproducibility |
| `steps` | integer | No | 9 | 4 | 16 | 1 | Number of denoising steps |
| `cfg` | float | No | 1.0 | 1.0 | 3.0 | 0.1 | Classifier-free guidance scale |
| `sampler` | string | No | `res_multistep` | - | - | - | Sampler algorithm (see allowed values below) |
| `scheduler` | string | No | `simple` | - | - | - | Scheduler algorithm (see allowed values below) |
| `denoise` | float | No | 0.7 | 0.1 | 1.0 | 0.05 | Denoising strength (0.0-1.0). Lower values preserve more of original image |
| `strength` | float | No | 0.7 | 0.1 | 1.0 | 0.05 | Alias for denoise |
| `shift` | float | No | 3.0 | 1.0 | 6.0 | 0.5 | Shift parameter for generation |
| `filenamePrefix` | string | No | - | - | - | - | Prefix for output filename |

**Allowed Values**:
- `sampler`: `["res_multistep", "res_multistep_cfg_pp", "euler", "dpmpp_2m", "dpmpp_2m_sde"]`
- `scheduler`: `["simple", "normal", "sgm_uniform", "beta"]`

**Assets**:

| Asset | Job Key | Required | Description |
|-------|---------|----------|-------------|
| `startingImage` | `["startingImage", "guideImage", "referenceImage"]` | Yes | Input image to transform |

**Denoise Guidelines**:
- `0.3-0.5`: Subtle changes, preserve most of original
- `0.5-0.7`: Moderate transformation (default)
- `0.7-0.9`: Major changes, less of original preserved
- `1.0`: Ignore guide image completely (same as t2i)

---

## Qwen Image Edit Plus FP8

### `qwen_image_edit_plus_fp8` (Single Image Edit)

**Description**: AI-powered image editing with natural language prompts. Edit, transform, or replace elements in images. Uses variant `edit` for single image editing.

**Properties**:

| Property | Type | Required | Default | Min | Max | Step | Description |
|----------|------|----------|---------|-----|-----|------|-------------|
| `positivePrompt` | string | Yes | - | - | - | - | Natural language description of the edit to perform |
| `seed` | integer | No | 0 | 0 | 2^48 | 1 | Random seed for reproducibility |
| `steps` | integer | No | 20 | 4 | 50 | 1 | Number of denoising steps |
| `cfg` | float | No | 2.5 | 1.0 | 4.0 | 0.1 | Classifier-free guidance scale |
| `sampler` | string | No | `euler` | - | - | - | Sampler algorithm (see allowed values below) |
| `scheduler` | string | No | `simple` | - | - | - | Scheduler algorithm (see allowed values below) |
| `shift` | float | No | 3.0 | 1.0 | 6.0 | 0.5 | Shift parameter for generation |
| `cfgNormStrength` | float | No | 1.0 | 0.0 | 2.0 | 0.1 | CFG normalization strength |
| `filenamePrefix` | string | No | - | - | - | - | Prefix for output filename |

**Allowed Values**:
- `sampler`: `["euler", "dpmpp_2m", "dpmpp_2m_sde", "ddim", "uni_pc"]`
- `scheduler`: `["simple", "normal", "sgm_uniform", "beta"]`

**Assets**:

| Asset | Job Key | Required | Description |
|-------|---------|----------|-------------|
| `contextImage1` | `["contextImage1", "sourceImage", "startingImage", "inputImage", "guideImage"]` | Yes | Source image to edit |

---

### `qwen_image_edit_plus_fp8` (Two Image Edit)

**Description**: Multi-image editing with 2 context images. Combine or transform elements across images. Uses variant `edit-2ref` for two image editing.

**Properties**: Same as single image edit above.

**Assets**:

| Asset | Job Key | Required | Description |
|-------|---------|----------|-------------|
| `contextImage1` | `["contextImage1", "sourceImage"]` | Yes | First source image |
| `contextImage2` | `["contextImage2"]` | Yes | Second source image |

---

### `qwen_image_edit_plus_fp8` (Three Image Edit)

**Description**: Multi-image editing with 3 context images. Combine or transform elements across images. Uses variant `edit-3ref` for three image editing.

**Properties**: Same as single image edit above.

**Assets**:

| Asset | Job Key | Required | Description |
|-------|---------|----------|-------------|
| `contextImage1` | `["contextImage1", "sourceImage"]` | Yes | First source image |
| `contextImage2` | `["contextImage2"]` | Yes | Second source image |
| `contextImage3` | `["contextImage3"]` | Yes | Third source image |

---

### `qwen_image_edit_plus_fp8_lightning` (Single Image Edit - Lightning)

**Description**: Fast 4-step image editing with LoRA acceleration. Uses variant `edit` for single image editing.

**Properties**:

| Property | Type | Required | Default | Min | Max | Step | Description |
|----------|------|----------|---------|-----|-----|------|-------------|
| `positivePrompt` | string | Yes | - | - | - | - | Natural language description of the edit to perform |
| `seed` | integer | No | 0 | 0 | 2^48 | 1 | Random seed for reproducibility |
| `steps` | integer | No | 4 | 4 | 8 | 1 | Number of denoising steps (fixed at 4-8 for lightning) |
| `cfg` | float | No | 1.0 | 1.0 | 2.0 | 0.1 | Classifier-free guidance scale (lower range for lightning) |
| `sampler` | string | No | `euler` | - | - | - | Sampler algorithm (see allowed values below) |
| `scheduler` | string | No | `simple` | - | - | - | Scheduler algorithm (see allowed values below) |
| `shift` | float | No | 3.0 | 1.0 | 6.0 | 0.5 | Shift parameter for generation |
| `cfgNormStrength` | float | No | 1.0 | 0.0 | 2.0 | 0.1 | CFG normalization strength |
| `filenamePrefix` | string | No | - | - | - | - | Prefix for output filename |

**Allowed Values**:
- `sampler`: `["euler", "dpmpp_2m", "dpmpp_2m_sde", "ddim", "uni_pc"]`
- `scheduler`: `["simple", "normal", "sgm_uniform", "beta"]`

**Assets**:

| Asset | Job Key | Required | Description |
|-------|---------|----------|-------------|
| `contextImage1` | `["contextImage1", "sourceImage", "startingImage", "inputImage", "guideImage"]` | Yes | Source image to edit |

---

### `qwen_image_edit_plus_fp8_lightning` (Two Image Edit - Lightning)

**Description**: Fast 4-step multi-image editing with 2 context images. Uses variant `edit-2ref` for two image editing.

**Properties**: Same as single image edit lightning above.

**Assets**:

| Asset | Job Key | Required | Description |
|-------|---------|----------|-------------|
| `contextImage1` | `["contextImage1", "sourceImage"]` | Yes | First source image |
| `contextImage2` | `["contextImage2"]` | Yes | Second source image |

---

### `qwen_image_edit_plus_fp8_lightning` (Three Image Edit - Lightning)

**Description**: Fast 4-step multi-image editing with 3 context images. Uses variant `edit-3ref` for three image editing.

**Properties**: Same as single image edit lightning above.

**Assets**:

| Asset | Job Key | Required | Description |
|-------|---------|----------|-------------|
| `contextImage1` | `["contextImage1", "sourceImage"]` | Yes | First source image |
| `contextImage2` | `["contextImage2"]` | Yes | Second source image |
| `contextImage3` | `["contextImage3"]` | Yes | Third source image |

---

## Flux.2 Dev FP8

### `flux2_dev_fp8` (Text-to-Image)

**Description**: High-quality text-to-image generation. Best-in-class prompt adherence and image quality. Uses variant `t2i` for text-to-image.

**Properties**:

| Property | Type | Required | Default | Min | Max | Step | Description |
|----------|------|----------|---------|-----|-----|------|-------------|
| `positivePrompt` | string | Yes | - | - | - | - | Text description of what to generate |
| `width` | integer | Yes | 1248 | 512 | 2048 | 16 | Output image width in pixels |
| `height` | integer | Yes | 832 | 512 | 2048 | 16 | Output image height in pixels |
| `seed` | integer | No | 0 | 0 | 2^48 | 1 | Random seed for reproducibility |
| `steps` | integer | No | 25 | 15 | 50 | 1 | Number of denoising steps |
| `guidance` | float | No | 4.0 | 2.0 | 10.0 | 0.5 | Guidance scale (Flux uses "guidance" instead of "cfg") |
| `filenamePrefix` | string | No | - | - | - | - | Prefix for output filename |

**Assets**: None required

**Notes**:
- Flux uses `guidance` instead of `cfg` for classifier-free guidance
- Guidance 3.5-5.0 works best for most prompts
- Higher guidance (6-8) for more literal prompt following
- Flux excels at text rendering, complex scenes, and photorealism

---

### `flux2_dev_fp8` (Context Single Reference)

**Description**: Flux.2 Dev with 1 reference image to guide generation. Uses variant `context-1ref` for single reference image.

**Properties**: Same as text-to-image above.

**Assets**:

| Asset | Job Key | Required | Description |
|-------|---------|----------|-------------|
| `contextImage1` | `["contextImage1"]` | Yes | Reference image to guide generation |

---

### `flux2_dev_fp8` (Context Dual Reference)

**Description**: Flux.2 Dev with 2 reference images to guide generation. Uses variant `context-2ref` for two reference images.

**Properties**:

| Property | Type | Required | Default | Min | Max | Step | Description |
|----------|------|----------|---------|-----|-----|------|-------------|
| `positivePrompt` | string | Yes | - | - | - | - | Text description of what to generate |
| `width` | integer | Yes | 1248 | 512 | 2048 | 16 | Output image width in pixels |
| `height` | integer | Yes | 832 | 512 | 2048 | 16 | Output image height in pixels |
| `seed` | integer | No | 0 | 0 | 2^48 | 1 | Random seed for reproducibility |
| `steps` | integer | No | 25 | 15 | 50 | 1 | Number of denoising steps |
| `guidance` | float | No | 4.0 | 2.0 | 10.0 | 0.5 | Guidance scale (Flux uses "guidance" instead of "cfg") |
| `contextMethod` | string | No | `offset` | - | - | - | Multi-reference blending method (see allowed values below) |
| `filenamePrefix` | string | No | - | - | - | - | Prefix for output filename |

**Allowed Values**:
- `contextMethod`: `["offset", "index", "uxo/uno"]`

**Assets**:

| Asset | Job Key | Required | Description |
|-------|---------|----------|-------------|
| `contextImage1` | `["contextImage1"]` | Yes | First reference image |
| `contextImage2` | `["contextImage2"]` | Yes | Second reference image |

**Notes**:
- `contextMethod` "offset" works well for most use cases
- Use "uxo/uno" method for style transfer between subjects

---

### `flux2_dev_fp8` (Context Triple Reference)

**Description**: Flux.2 Dev with 3 reference images to guide generation. Uses variant `context-3ref` for three reference images.

**Properties**:

| Property | Type | Required | Default | Min | Max | Step | Description |
|----------|------|----------|---------|-----|-----|------|-------------|
| `positivePrompt` | string | Yes | - | - | - | - | Text description of what to generate |
| `width` | integer | Yes | 1248 | 512 | 2048 | 16 | Output image width in pixels |
| `height` | integer | Yes | 832 | 512 | 2048 | 16 | Output image height in pixels |
| `seed` | integer | No | 0 | 0 | 2^48 | 1 | Random seed for reproducibility |
| `steps` | integer | No | 25 | 15 | 50 | 1 | Number of denoising steps |
| `guidance` | float | No | 4.0 | 2.0 | 10.0 | 0.5 | Guidance scale (Flux uses "guidance" instead of "cfg") |
| `contextMethod` | string | No | `index` | - | - | - | Multi-reference blending method (see allowed values below) |
| `filenamePrefix` | string | No | - | - | - | - | Prefix for output filename |

**Allowed Values**:
- `contextMethod`: `["offset", "index", "uxo/uno"]`

**Assets**:

| Asset | Job Key | Required | Description |
|-------|---------|----------|-------------|
| `contextImage1` | `["contextImage1"]` | Yes | First reference image |
| `contextImage2` | `["contextImage2"]` | Yes | Second reference image |
| `contextImage3` | `["contextImage3"]` | Yes | Third reference image |

**Notes**:
- Uses "index" method for multi-reference by default
- Works best with complementary reference images

---

## Common Notes

### Guidance vs CFG
- **WAN models** and **Z-Image Turbo** use `cfg` (Classifier-Free Guidance)
- **Flux.2 Dev** uses `guidance` (same concept, different parameter name)
- **Qwen Image Edit** uses `cfg` plus `cfgNormStrength` for additional control

### Shift Parameter
- Controls motion intensity in video models
- Higher values = more motion
- Lower values = less motion
- Range typically 1.0-6.0 or 5.0-8.0 depending on model

### Steps
- Lightning/LightX2V variants use fewer steps (4-6) for faster generation
- Full variants use more steps (20) for higher quality
- Z-Image Turbo uses 9 steps by default (optimal speed/quality balance)
- Flux.2 Dev uses 25 steps by default (high quality)

### Seed
- Range: 0 to 2^48 (281,474,976,710,656)
- Same seed = reproducible results
- Different seed = variation

### Frame Calculations
For video models, frame count can be calculated from duration:
- **Formula**: `frames = (duration_seconds * fps) + 1`
- **Common durations**:
  - 2.5s = 41 frames (at 16 fps)
  - 5s = 81 frames (at 16 fps)
  - 7.5s = 121 frames (at 16 fps)
  - 10s = 161 frames (at 16 fps)

### Resolution Guidelines
**Portrait (9:16)**:
- 576x1024 (recommended, both divisible by 16)
- 720x1280 (alternative)

**Landscape (16:9)**:
- 1024x576 (recommended, both divisible by 16)
- 1280x720 (alternative)

**Square**:
- 640x640 (default)
- 1024x1024

---

## Property Status Notes

### Fully Integrated Properties
All properties listed above are fully integrated and supported.

### Partially Integrated Properties
The following properties may be supported but may not be fully exposed in all interfaces:
- `guidance` (Flux.2 Dev) - fully integrated
- `shift` (all WAN models) - fully integrated
- `cfgNormStrength` (Qwen Image Edit) - fully integrated
- `contextMethod` (Flux.2 Dev multi-reference) - fully integrated
- `sam2Coordinates` (Animate Replace) - fully integrated

### Future Properties
Properties that may be added in the future but are not yet fully integrated:
- Additional guidance controls
- Advanced motion controls
- Style transfer parameters

---

## Version History

- **2025-01-XX**: Initial documentation created
- Based on workflow manifests and API definitions from ComfyUI repository

