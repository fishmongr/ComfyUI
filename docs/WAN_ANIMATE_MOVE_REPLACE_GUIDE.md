# 🎬 Wan 2.2 Animate Move & Replace - Complete Implementation Guide

**Date**: November 28, 2025  
**Reference**: [fal.ai Wan Animate Move](https://fal.ai/models/fal-ai/wan/v2.2-14b/animate/move) | [Animate Replace](https://fal.ai/models/fal-ai/wan/v2.2-14b/animate/replace)

---

## ✅ **UNDERSTANDING CONFIRMED**

According to the [fal.ai documentation](https://fal.ai/models/fal-ai/wan/v2.2-14b/animate/move):

### 1. **Wan-2.2 Animate Move**
> "Generates high-fidelity character videos by replicating the expressions and movements of characters from reference videos."

**Inputs**:
- Video URL (driving video with movements to copy)
- Image URL (character to animate)

**Output**: Character performing the movements from the video

### 2. **Wan-2.2 Animate Replace**  
> "Integrates animated characters into reference videos, replacing the original character while preserving the scene's lighting and color tone."

**Inputs**:
- Video URL (scene with character to replace)
- Image URL (new character to insert)

**Output**: New character in the scene with preserved lighting/environment

---

## 🔍 **COMFYUI IMPLEMENTATION**

### Available Node: `WanAnimateToVideo`

Located in `comfy_extras/nodes_wan.py`, this node has all the inputs we need:

```python
class WanAnimateToVideo(io.ComfyNode):
    inputs=[
        io.Image.Input("reference_image", optional=True),      # Character
        io.Image.Input("face_video", optional=True),            # Facial expressions
        io.Image.Input("pose_video", optional=True),            # Body movements  
        io.Image.Input("background_video", optional=True),      # Scene
        io.Mask.Input("character_mask", optional=True),         # Isolation mask
        io.Image.Input("continue_motion", optional=True),       # Motion continuation
        # ... plus standard video params (width, height, length)
    ]
```

### Mapping to fal.ai workflows:

**Animate Move** uses:
- `reference_image` ← Character image
- `pose_video` ← Driving video (movements to copy)
- `face_video` ← Driving video (facial expressions)

**Animate Replace** uses:
- `reference_image` ← New character
- `background_video` ← Scene video
- `character_mask` ← Optional mask for better blending

---

## 📋 **IMPLEMENTATION PLAN**

### Phase 1: Create Workflow Templates ✅

1. Build ComfyUI workflow for Animate Move
2. Build ComfyUI workflow for Animate Replace
3. Test both workflows in ComfyUI UI
4. Export and extract to API format

### Phase 2: Create Python Scripts ✅

**Script 1: `generate_wan22_animate_move.py`**
```bash
python scripts/generate_wan22_animate_move.py \
  --character input/sogni-photobooth-my-polar-bear-baby-raw.jpg \
  --driving-video output/video/boy-you-should-know_832x1216_160f_10.0s_with_ref_s2v_20251126_112759_00001_.mp4 \
  --frames 161 \
  --width 832 --height 1216
```

**Script 2: `generate_wan22_animate_replace.py`**
```bash
python scripts/generate_wan22_animate_replace.py \
  --character input/sogni-photobooth-forest-elf-raw.jpg \
  --scene-video output/video/boy-you-should-know_832x1216_160f_10.0s_with_ref_s2v_20251126_112759_00001_.mp4 \
  --frames 161 \
  --width 832 --height 1216
```

### Phase 3: Test & Verify ✅

Use existing S2V videos as driving/scene videos:
- `boy-you-should-know` videos
- `ghosttown-djs` videos  
- Various character animations

---

## 🎯 **KEY DIFFERENCES**

| Feature | Animate Move | Animate Replace |
|---------|--------------|-----------------|
| **Purpose** | Motion transfer | Character swap |
| **Primary Input** | Pose/face video | Background video |
| **Output Focus** | Character mimics motion | Character in scene |
| **Use Case** | Dance, expressions | Environment integration |
| **Preserves** | Character appearance | Scene lighting/color |

---

## 🚀 **IMPLEMENTATION STATUS**

### Current Progress:
- ✅ Identified correct ComfyUI node (`WanAnimateToVideo`)
- ✅ Understand input/output mapping
- ✅ Have test videos available
- 🔄 Need to create workflow templates
- 🔄 Need to create Python scripts
- 🔄 Need to test end-to-end

### Next Steps:
1. Create ComfyUI workflows manually or programmatically
2. Extract to API format
3. Implement Python scripts
4. Test with your existing videos/images
5. Document usage

---

## 📊 **COMPLETE WORKFLOW COMPARISON**

| Workflow | Input 1 | Input 2 | Node | Purpose |
|----------|---------|---------|------|---------|
| **T2V** | Text | - | WanTextToVideo | Create from scratch |
| **S2V** | Audio | Image (ref) | WanSoundImageToVideo | Music sync |
| **I2V** | Image | Text | WanImageToVideo | Basic animation |
| **Animate Move** | Image | Video | WanAnimateToVideo | Motion transfer |
| **Animate Replace** | Image | Video | WanAnimateToVideo | Character swap |

---

## 💡 **USE CASES**

### Animate Move Examples:
- Make character perform a dance from a video
- Transfer facial expressions to character
- Replicate body movements from reference
- Create lip-sync from video

### Animate Replace Examples:
- Put character in a music video scene
- Replace person in video with animated character
- Maintain scene lighting/atmosphere
- Character in real-world footage

---

## 🎬 **TESTING PLAN**

### Test 1: Animate Move (Simple)
```bash
Character: sogni-photobooth-my-polar-bear-baby-raw.jpg
Driving Video: boy-you-should-know (first 5 seconds)
Expected: Character performs the dance movements
```

### Test 2: Animate Replace (Simple)
```bash
Character: sogni-photobooth-forest-elf-raw.jpg  
Scene Video: boy-you-should-know (full video)
Expected: Forest elf character in the scene
```

### Test 3: Animate Move (Complex)
```bash
Character: Multiple characters
Driving Video: Various dance/movement videos
Expected: Different characters all performing same moves
```

---

## 🛠️ **IMPLEMENTATION REQUIREMENTS**

### Models Needed:
- Wan 2.2 i2v models (high_noise + low_noise)
- VAE (wan_2.1_vae.safetensors)
- Text encoder (umt5_xxl_fp8_e4m3fn_scaled.safetensors)

### Compute Requirements:
- VRAM: ~24GB (similar to I2V)
- Processing time: ~4-8 minutes per video
- Input video: MP4, MOV, WebM supported

### Software Requirements:
- ComfyUI with Wan nodes
- Python 3.8+
- Video codec support (ffmpeg)

---

## 📖 **DOCUMENTATION TO CREATE**

1. **User Guide**: How to use Move & Replace
2. **API Reference**: Script parameters and options
3. **Examples**: Common use cases with samples
4. **Troubleshooting**: Common issues and fixes
5. **Comparison**: When to use which workflow

---

**Status**: Implementation in progress  
**ETA**: 1-2 hours for complete implementation  
**Priority**: High (user requested)  
**Complexity**: Medium (have node, need workflow + script)

---

**Next Action**: Create workflow templates and begin script implementation.




