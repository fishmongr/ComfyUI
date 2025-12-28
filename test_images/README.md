# Test Images for ComfyUI Workflows

This folder contains test images generated from important workflows to verify functionality.

## Qwen Image Edit (2509)

Located in `qwen_image_edit/`:

| File | Workflow | Description |
|------|----------|-------------|
| `source_image.jpg` | N/A | Original input image (unicorn sloth) |
| `2509_robot_transform.png` | qwen_image_edit_2511.json | Robot transformation with metallic pink fur |
| `2509_lightning_winter.png` | qwen_image_edit_2511_lightning.json | 4-step winter scene with aurora borealis |
| `2509_2ref_dancing.png` | qwen_image_edit_2511.json (edit-2ref) | 2-reference image combination - dancing |
| `2509_watercolor_style.png` | qwen_image_edit_2511.json | Watercolor painting style transfer |
| `2509_3ref_fusion.png` | qwen_image_edit_2511.json (edit-3ref) | 3-reference image fusion |
| `2509_lightning_3ref.png` | qwen_image_edit_2511_lightning.json (edit-3ref) | 4-step 3-ref lightning fusion |

## Qwen Image Edit (2511)

The 2511 model provides improved consistency over 2509. Workflows available:
- `qwen_image_edit_2511.json` - Standard single image edit
- `qwen_image_edit_2511_lightning.json` - Fast 4-step edit
- `qwen_image_edit_2511_2ref.json` - 2 reference images
- `qwen_image_edit_2511_3ref.json` - 3 reference images
- `qwen_image_edit_2511_lightning_2ref.json` - Fast 2-ref
- `qwen_image_edit_2511_lightning_3ref.json` - Fast 3-ref

## Required Models for Qwen Image Edit

### 2509 Models
- `diffusion_models/qwen_image_edit_2511_fp8mixed.safetensors`
- `text_encoders/qwen_2.5_vl_7b_fp8_scaled.safetensors`
- `vae/qwen_image_vae.safetensors`
- `loras/Qwen-Image-Edit-2509-Lightning-4steps-V1.0-bf16.safetensors` (for Lightning)

### 2511 Models
- `diffusion_models/qwen_image_edit_2511_fp8mixed.safetensors`
- `text_encoders/qwen_2.5_vl_7b_fp8_scaled.safetensors` (shared with all Qwen models)
- `vae/qwen_image_vae.safetensors` (shared with all Qwen models)
- `loras/Qwen-Image-Edit-2511-Lightning-4steps-V1.0-bf16.safetensors` (for Lightning)

## Other Workflow Folders

- `flux2/` - Flux 2 Dev Context workflows
- `wan2.2/` - WAN 2.2 video workflows
- `z_image/` - Z Image Turbo workflows

Generated: December 24, 2025

