#!/usr/bin/env python3
"""
Download all required models for ComfyUI workflows from Hugging Face.

This script downloads models for:
- Wan 2.2 video workflows (T2V, I2V, S2V, Animate)
- LTX-2 19B video workflows (T2V, I2V, 23GB+ VRAM)
- Z-Image Turbo (fast text-to-image, 16GB+ VRAM)
- Z-Image (high-quality text-to-image, 16GB+ VRAM)
- Flux.2 Dev (high-quality text/image-to-image, 32GB+ VRAM)
- Qwen Image 2512 (text-to-image, 16GB+ VRAM)
- Qwen Image Edit 2511 (image editing, 16GB+ VRAM)
- ACE-Step 1.5 SFT/Turbo (music generation, 8GB+ VRAM)
- LTX-2.3 22B video workflows (T2V, I2V, 24GB+ VRAM)

Requires: huggingface_hub package and HF_TOKEN environment variable or login.

Usage:
    # First time setup - login to Hugging Face
    huggingface-cli login

    # Download all models (respects VRAM limits)
    python scripts/download_models.py

    # Download specific workflow models only
    python scripts/download_models.py --workflow t2v
    python scripts/download_models.py --workflow ltx2
    python scripts/download_models.py --workflow ltx23
    python scripts/download_models.py --workflow z-image-turbo
    python scripts/download_models.py --workflow z-image
    python scripts/download_models.py --workflow flux2-dev
    python scripts/download_models.py --workflow qwen-image-2512
    python scripts/download_models.py --workflow qwen-image-edit-2511
    python scripts/download_models.py --workflow ace-step-1.5
    python scripts/download_models.py --workflow ace-step-1.5-turbo

    # Download to custom directory
    python scripts/download_models.py --models-dir /path/to/models

    # Ignore VRAM requirements (force download even if GPU doesn't meet requirements)
    python scripts/download_models.py --workflow flux2-dev --ignore-vram
"""

import argparse
import subprocess
import sys
from pathlib import Path
from typing import List, Dict, Optional, Tuple

try:
    from huggingface_hub import hf_hub_download

    HF_AVAILABLE = True
except ImportError:
    HF_AVAILABLE = False


# VRAM requirements per workflow (in GB)
# Workflows not listed here use the default minimum of 16GB
# Note: Use 23GB instead of 24GB since ~1GB is typically reserved by the OS/driver
WORKFLOW_VRAM_REQUIREMENTS: Dict[str, int] = {
    "flux2-dev": 32,  # Flux.2 Dev requires 32GB+ VRAM (RTX 5090 level)
    "ltx2": 23,  # LTX-2 19B requires 24GB GPU (23GB usable)
    "ltx2-distilled": 23,  # LTX-2 19B distilled also requires 24GB GPU (23GB usable)
    "ltx2-all": 23,  # LTX-2 all workflows require 24GB GPU (23GB usable)
    "ltx23": 23,  # LTX-2.3 22B requires 24GB GPU (23GB usable)
    "ltx23-all": 23,  # LTX-2.3 all workflows require 24GB GPU (23GB usable)
    "ltx23-dev": 32,  # LTX-2.3 22B Dev requires 32GB+ VRAM (5090+)
    "ltx23-dev-all": 32,  # LTX-2.3 22B Dev all workflows require 32GB+ VRAM
}

DEFAULT_MIN_VRAM_GB = 16


def get_gpu_vram_gb() -> Optional[int]:
    """Detect GPU VRAM using nvidia-smi. Returns None if detection fails."""
    try:
        result = subprocess.run(
            ["nvidia-smi", "--query-gpu=memory.total", "--format=csv,noheader,nounits"],
            capture_output=True,
            text=True,
            timeout=10,
        )
        if result.returncode == 0 and result.stdout.strip():
            # Get first GPU's VRAM in MB, convert to GB
            vram_mb = int(result.stdout.strip().split("\n")[0])
            vram_gb = vram_mb // 1024
            return vram_gb
    except (subprocess.TimeoutExpired, FileNotFoundError, ValueError):
        pass
    return None


def check_vram_requirement(workflow: str, vram_gb: Optional[int]) -> Tuple[bool, str]:
    """
    Check if the system meets the VRAM requirement for a workflow.
    Returns (meets_requirement, reason_message).
    """
    required_vram = WORKFLOW_VRAM_REQUIREMENTS.get(workflow, DEFAULT_MIN_VRAM_GB)

    if vram_gb is None:
        return True, "VRAM detection unavailable, skipping check"

    if vram_gb < required_vram:
        return False, f"Requires {required_vram}GB VRAM, but only {vram_gb}GB detected"

    return True, f"VRAM requirement met ({vram_gb}GB >= {required_vram}GB)"


# Model definitions with HuggingFace paths
MODELS = {
    # Shared models (used by all workflows)
    "shared": [
        {
            "name": "VAE",
            "repo": "Comfy-Org/Wan_2.2_ComfyUI_repackaged",
            "filename": "split_files/vae/wan_2.1_vae.safetensors",
            "local_path": "models/vae/wan_2.1_vae.safetensors",
            "size": "242 MB",
        },
        {
            "name": "Text Encoder (UMT5-XXL)",
            "repo": "Comfy-Org/Wan_2.2_ComfyUI_repackaged",
            "filename": "split_files/text_encoders/umt5_xxl_fp8_e4m3fn_scaled.safetensors",
            "local_path": "models/text_encoders/umt5_xxl_fp8_e4m3fn_scaled.safetensors",
            "size": "6.27 GB",
        },
    ],
    # T2V models
    "t2v": [
        {
            "name": "T2V High Noise",
            "repo": "Comfy-Org/Wan_2.2_ComfyUI_repackaged",
            "filename": "split_files/diffusion_models/wan2.2_t2v_high_noise_14B_fp8_scaled.safetensors",
            "local_path": "models/diffusion_models/wan2.2_t2v_high_noise_14B_fp8_scaled.safetensors",
            "size": "13.31 GB",
        },
        {
            "name": "T2V Low Noise",
            "repo": "Comfy-Org/Wan_2.2_ComfyUI_repackaged",
            "filename": "split_files/diffusion_models/wan2.2_t2v_low_noise_14B_fp8_scaled.safetensors",
            "local_path": "models/diffusion_models/wan2.2_t2v_low_noise_14B_fp8_scaled.safetensors",
            "size": "13.31 GB",
        },
        {
            "name": "T2V 4-Step Speed LoRA High Noise",
            "repo": "Comfy-Org/Wan_2.2_ComfyUI_repackaged",
            "filename": "split_files/loras/wan2.2_t2v_lightx2v_4steps_lora_v1.1_high_noise.safetensors",
            "local_path": "models/loras/wan2.2_t2v_lightx2v_4steps_lora_v1.1_high_noise.safetensors",
            "size": "1.42 GB",
        },
        {
            "name": "T2V 4-Step Speed LoRA Low Noise",
            "repo": "Comfy-Org/Wan_2.2_ComfyUI_repackaged",
            "filename": "split_files/loras/wan2.2_t2v_lightx2v_4steps_lora_v1.1_low_noise.safetensors",
            "local_path": "models/loras/wan2.2_t2v_lightx2v_4steps_lora_v1.1_low_noise.safetensors",
            "size": "1.42 GB",
        },
    ],
    # I2V models
    "i2v": [
        {
            "name": "I2V High Noise",
            "repo": "Comfy-Org/Wan_2.2_ComfyUI_repackaged",
            "filename": "split_files/diffusion_models/wan2.2_i2v_high_noise_14B_fp8_scaled.safetensors",
            "local_path": "models/diffusion_models/wan2.2_i2v_high_noise_14B_fp8_scaled.safetensors",
            "size": "13.31 GB",
        },
        {
            "name": "I2V Low Noise",
            "repo": "Comfy-Org/Wan_2.2_ComfyUI_repackaged",
            "filename": "split_files/diffusion_models/wan2.2_i2v_low_noise_14B_fp8_scaled.safetensors",
            "local_path": "models/diffusion_models/wan2.2_i2v_low_noise_14B_fp8_scaled.safetensors",
            "size": "13.31 GB",
        },
        {
            "name": "CLIP Vision H",
            "repo": "Comfy-Org/Wan_2.1_ComfyUI_repackaged",
            "filename": "split_files/clip_vision/clip_vision_h.safetensors",
            "local_path": "models/clip_vision/clip_vision_h.safetensors",
            "size": "1.21 GB",
        },
        {
            "name": "I2V 4-Step Speed LoRA High Noise",
            "repo": "Comfy-Org/Wan_2.2_ComfyUI_repackaged",
            "filename": "split_files/loras/wan2.2_i2v_lightx2v_4steps_lora_v1_high_noise.safetensors",
            "local_path": "models/loras/wan2.2_i2v_lightx2v_4steps_lora_v1_high_noise.safetensors",
            "size": "1.42 GB",
        },
        {
            "name": "I2V 4-Step Speed LoRA Low Noise",
            "repo": "Comfy-Org/Wan_2.2_ComfyUI_repackaged",
            "filename": "split_files/loras/wan2.2_i2v_lightx2v_4steps_lora_v1_low_noise.safetensors",
            "local_path": "models/loras/wan2.2_i2v_lightx2v_4steps_lora_v1_low_noise.safetensors",
            "size": "1.42 GB",
        },
    ],
    # S2V models
    "s2v": [
        {
            "name": "S2V",
            "repo": "Comfy-Org/Wan_2.2_ComfyUI_repackaged",
            "filename": "split_files/diffusion_models/wan2.2_s2v_14B_fp8_scaled.safetensors",
            "local_path": "models/diffusion_models/wan2.2_s2v_14B_fp8_scaled.safetensors",
            "size": "15.27 GB",
        },
        {
            "name": "CLIP Vision H",
            "repo": "Comfy-Org/Wan_2.1_ComfyUI_repackaged",
            "filename": "split_files/clip_vision/clip_vision_h.safetensors",
            "local_path": "models/clip_vision/clip_vision_h.safetensors",
            "size": "1.21 GB",
        },
        {
            "name": "S2V 4-Step Speed LoRA",
            "repo": "Comfy-Org/Wan_2.2_ComfyUI_repackaged",
            "filename": "split_files/loras/wan2.2_t2v_lightx2v_4steps_lora_v1.1_high_noise.safetensors",
            "local_path": "models/loras/wan2.2_t2v_lightx2v_4steps_lora_v1.1_high_noise.safetensors",
            "size": "1.42 GB",
        },
        {
            "name": "Audio Encoder (Wav2Vec2)",
            "repo": "Comfy-Org/Wan_2.2_ComfyUI_repackaged",
            "filename": "split_files/audio_encoders/wav2vec2_large_english_fp16.safetensors",
            "local_path": "models/audio_encoders/wav2vec2_large_english_fp16.safetensors",
            "size": "630 MB",
        },
    ],
    # Animate models
    "animate": [
        {
            "name": "Animate 14B (fp8)",
            "repo": "Kijai/WanVideo_comfy_fp8_scaled",
            "filename": "Wan22Animate/Wan2_2-Animate-14B_fp8_e4m3fn_scaled_KJ.safetensors",
            "local_path": "models/diffusion_models/Wan2_2-Animate-14B_fp8_e4m3fn_scaled_KJ.safetensors",
            "size": "18.4 GB",
        },
        {
            "name": "Animate Lightx2v Speed LoRA",
            "repo": "Kijai/WanVideo_comfy",
            "filename": "Lightx2v/lightx2v_I2V_14B_480p_cfg_step_distill_rank64_bf16.safetensors",
            "local_path": "models/loras/lightx2v_I2V_14B_480p_cfg_step_distill_rank64_bf16.safetensors",
            "size": "1.2 GB",
        },
        {
            "name": "Animate Relight LoRA",
            "repo": "Kijai/WanVideo_comfy",
            "filename": "LoRAs/Wan22_relight/WanAnimate_relight_lora_fp16.safetensors",
            "local_path": "models/loras/WanAnimate_relight_lora_fp16.safetensors",
            "size": "600 MB",
        },
        {
            "name": "CLIP Vision H",
            "repo": "Comfy-Org/Wan_2.1_ComfyUI_repackaged",
            "filename": "split_files/clip_vision/clip_vision_h.safetensors",
            "local_path": "models/clip_vision/clip_vision_h.safetensors",
            "size": "1.21 GB",
        },
        {
            "name": "SAM2 Base Plus",
            "repo": "Kijai/sam2-safetensors",
            "filename": "sam2_hiera_base_plus.safetensors",
            "local_path": "models/sam2/sam2_hiera_base_plus.safetensors",
            "size": "308 MB",
        },
    ],
    # DWPose models (for Animate)
    "dwpose": [
        {
            "name": "YOLOX-L",
            "repo": "yzd-v/DWPose",
            "filename": "yolox_l.onnx",
            "local_path": "custom_nodes/comfyui_controlnet_aux/ckpts/yzd-v/DWPose/yolox_l.onnx",
            "size": "207 MB",
        },
        {
            "name": "DWPose TorchScript",
            "repo": "hr16/DWPose-TorchScript-BatchSize5",
            "filename": "dw-ll_ucoco_384_bs5.torchscript.pt",
            "local_path": "custom_nodes/comfyui_controlnet_aux/ckpts/yzd-v/DWPose/dw-ll_ucoco_384_bs5.torchscript.pt",
            "size": "129 MB",
        },
    ],
    # ==========================================================================
    # IMAGE WORKFLOWS
    # ==========================================================================
    # Z-Image models (text-to-image, 16GB+ VRAM)
    # Z-Image Turbo - fast 4-step generation
    "z-image-turbo": [
        {
            "name": "Z-Image Turbo Diffusion Model",
            "repo": "Comfy-Org/z_image_turbo",
            "filename": "split_files/diffusion_models/z_image_turbo_bf16.safetensors",
            "local_path": "models/diffusion_models/z_image_turbo_bf16.safetensors",
            "size": "12.4 GB",
        },
        {
            "name": "Z-Image Turbo Text Encoder (Qwen 3 4B)",
            "repo": "Comfy-Org/z_image_turbo",
            "filename": "split_files/text_encoders/qwen_3_4b.safetensors",
            "local_path": "models/text_encoders/qwen_3_4b.safetensors",
            "size": "9.4 GB",
        },
        {
            "name": "Z-Image Turbo VAE",
            "repo": "Comfy-Org/z_image_turbo",
            "filename": "split_files/vae/ae.safetensors",
            "local_path": "models/vae/ae.safetensors",
            "size": "168 MB",
        },
    ],
    # Z-Image (non-turbo) - higher quality, more steps
    # Note: Shares text encoder (qwen_3_4b) and VAE (ae) with z-image-turbo
    # Workflow templates: workflows/image/z_image_t2i.json, z_image_i2i.json
    "z-image": [
        {
            "name": "Z-Image Diffusion Model",
            "repo": "Comfy-Org/z_image",
            "filename": "split_files/diffusion_models/z_image_bf16.safetensors",
            "local_path": "models/diffusion_models/z_image_bf16.safetensors",
            "size": "12.3 GB",
            "size_bytes": 13206016000,
            "sha256": "996a67d3ff666946b1c25cbc16d1b1918b6cc0ac166309e23fe3b3d830263dee",
        },
    ],
    # Shared Z-Image models (used by both turbo and non-turbo)
    "z-image-shared": [
        {
            "name": "Z-Image Text Encoder (Qwen 3 4B)",
            "repo": "Comfy-Org/z_image_turbo",
            "filename": "split_files/text_encoders/qwen_3_4b.safetensors",
            "local_path": "models/text_encoders/qwen_3_4b.safetensors",
            "size": "9.4 GB",
        },
        {
            "name": "Z-Image VAE",
            "repo": "Comfy-Org/z_image_turbo",
            "filename": "split_files/vae/ae.safetensors",
            "local_path": "models/vae/ae.safetensors",
            "size": "168 MB",
        },
    ],
    # Flux.2 Dev models (high-quality text/image-to-image, 32GB+ VRAM)
    "flux2-dev": [
        {
            "name": "Flux.2 Dev Diffusion Model (FP8 Mixed)",
            "repo": "Comfy-Org/flux2-dev",
            "filename": "split_files/diffusion_models/flux2_dev_fp8mixed.safetensors",
            "local_path": "models/diffusion_models/flux2_dev_fp8mixed.safetensors",
            "size": "35.5 GB",
            "size_bytes": 38117244928,
            "sha256": "863a82e4ff950a42a6b0e80bea824828f129eb1a8fbbdbd9e8cb29859127b486",
        },
        {
            "name": "Flux.2 Dev Text Encoder (Mistral 3 Small FP8)",
            "repo": "Comfy-Org/flux2-dev",
            "filename": "split_files/text_encoders/mistral_3_small_flux2_fp8.safetensors",
            "local_path": "models/text_encoders/mistral_3_small_flux2_fp8.safetensors",
            "size": "18 GB",
            "size_bytes": 19327352832,
            "sha256": "e3467b7d912a234fb929cdf215dc08efdb011810b44bc21081c4234cc75b370e",
        },
        {
            "name": "Flux.2 Dev VAE",
            "repo": "Comfy-Org/flux2-dev",
            "filename": "split_files/vae/flux2-vae.safetensors",
            "local_path": "models/vae/flux2-vae.safetensors",
            "size": "336 MB",
            "size_bytes": 352321536,
            "sha256": "d64f3a68e1cc4f9f4e29b6e0da38a0204fe9a49f2d4053f0ec1fa1ca02f9c4b5",
        },
    ],
    # Qwen Image Edit 2511 models (image editing, 24GB+ VRAM)
    "qwen-image-edit-2511": [
        {
            "name": "Qwen Image Edit 2511 Diffusion Model (FP8 Mixed)",
            "repo": "Comfy-Org/Qwen-Image-Edit_ComfyUI",
            "filename": "split_files/diffusion_models/qwen_image_edit_2511_fp8mixed.safetensors",
            "local_path": "models/diffusion_models/qwen_image_edit_2511_fp8mixed.safetensors",
            "size": "20.5 GB",
            "size_bytes": 22011121672,
            "sha256": "c9fdc158e46d3b61ef75f21ae866ca2fe808bf4a53643120d1c1e87c19280a4e",
        },
        {
            "name": "Qwen Image Edit 2511 Lightning 4-Step LoRA",
            "repo": "lightx2v/Qwen-Image-Edit-2511-Lightning",
            "filename": "Qwen-Image-Edit-2511-Lightning-4steps-V1.0-bf16.safetensors",
            "local_path": "models/loras/Qwen-Image-Edit-2511-Lightning-4steps-V1.0-bf16.safetensors",
            "size": "810 MB",
            "size_bytes": 849608296,
            "sha256": "22226e8d05d354bb356627d428809f5afd7819399b077238a2b70a82883a904f",
        },
    ],
    # Note: We use LoRA-based lightning instead of baked-in models for better switching efficiency
    # This allows fast switching between standard and lightning quality on the same base model
    # Shared Qwen Image models (used by both 2512 and Edit 2511)
    # Note: Text encoder and VAE are shared between Qwen Image 2512 and Qwen Image Edit 2511
    "qwen-image-edit-shared": [
        {
            "name": "Qwen Image Text Encoder (Qwen 2.5 VL 7B FP8)",
            "repo": "Comfy-Org/Qwen-Image_ComfyUI",
            "filename": "split_files/text_encoders/qwen_2.5_vl_7b_fp8_scaled.safetensors",
            "local_path": "models/text_encoders/qwen_2.5_vl_7b_fp8_scaled.safetensors",
            "size": "8.74 GB",
            "size_bytes": 9384670680,
            "sha256": "cb5636d852a0ea6a9075ab1bef496c0db7aef13c02350571e388aea959c5c0b4",
        },
        {
            "name": "Qwen Image VAE",
            "repo": "Comfy-Org/Qwen-Image_ComfyUI",
            "filename": "split_files/vae/qwen_image_vae.safetensors",
            "local_path": "models/vae/qwen_image_vae.safetensors",
            "size": "242 MB",
            "size_bytes": 253806246,
            "sha256": "a70580f0213e67967ee9c95f05bb400e8fb08307e017a924bf3441223e023d1f",
        },
    ],
    # ==========================================================================
    # LTX-2 VIDEO WORKFLOWS (19B parameter model, 23GB+ VRAM)
    # ==========================================================================
    # LTX-2 shared models (VAE, text encoder, and embeddings connectors)
    # NOTE: The original ltx-video-2b-v0.9.1.safetensors VAE was INCORRECT for LTX-2.
    # The correct VAE is LTX2_video_vae_bf16.safetensors from Kijai's repo.
    # See: https://huggingface.co/Kijai/LTXV2_comfy/tree/main/VAE
    #
    # IMPORTANT: LTX-2 requires SEPARATE embeddings_connector files from Kijai's repo.
    # These are required for the text encoder to work properly.
    # See: https://github.com/Comfy-Org/ComfyUI/issues/11720
    "ltx2-shared": [
        {
            "name": "LTX-2 Video VAE (CORRECT)",
            "repo": "Kijai/LTXV2_comfy",
            "filename": "VAE/LTX2_video_vae_bf16.safetensors",
            "local_path": "models/vae/ltx-2-vae.safetensors",
            "size": "2.45 GB",
            "size_bytes": 2450000000,
            # Cleanup: delete old incorrect VAE if present
            "cleanup_files": ["models/vae/ltx-video-2b-v0.9.1.safetensors"],
        },
        {
            # Using FP4 version as per official Comfy-Org workflow template
            "name": "LTX-2 Text Encoder (Gemma 3 12B FP4)",
            "repo": "Comfy-Org/ltx-2",
            "filename": "split_files/text_encoders/gemma_3_12B_it_fp4_mixed.safetensors",
            "local_path": "models/text_encoders/gemma_3_12B_it_fp4_mixed.safetensors",
            "size": "6.5 GB",
            "size_bytes": 6735906897,
        },
        {
            # Embeddings connector for dev/base model (t2v.json, i2v.json)
            # Required for LTXAVTextEncoderLoader to work properly
            "name": "LTX-2 Embeddings Connector (Dev)",
            "repo": "Kijai/LTXV2_comfy",
            "filename": "text_encoders/ltx-2-19b-embeddings_connector_dev_bf16.safetensors",
            "local_path": "models/text_encoders/ltx-2-19b-embeddings_connector_dev_bf16.safetensors",
            "size": "2.86 GB",
            "size_bytes": 3070000000,
        },
        {
            # Embeddings connector for distilled model (t2v_distilled.json, i2v_distilled.json)
            # Required for LTXAVTextEncoderLoader to work properly with distilled LoRA
            "name": "LTX-2 Embeddings Connector (Distilled)",
            "repo": "Kijai/LTXV2_comfy",
            "filename": "text_encoders/ltx-2-19b-embeddings_connector_distill_bf16.safetensors",
            "local_path": "models/text_encoders/ltx-2-19b-embeddings_connector_distill_bf16.safetensors",
            "size": "2.86 GB",
            "size_bytes": 3070000000,
        },
        {
            # Audio VAE for LTX-2 audio generation
            # Enables synchronized audio (dialogue, SFX, music) alongside video
            "name": "LTX-2 Audio VAE",
            "repo": "Kijai/LTXV2_comfy",
            "filename": "VAE/LTX2_audio_vae_bf16.safetensors",
            "local_path": "models/checkpoints/LTX2_audio_vae_bf16.safetensors",
            "size": "218 MB",
            "size_bytes": 228000000,
        },
    ],
    # LTX-2 19B diffusion model
    "ltx2": [
        {
            "name": "LTX-2 19B Diffusion Model (FP8)",
            "repo": "Lightricks/LTX-2",
            "filename": "ltx-2-19b-dev-fp8.safetensors",
            "local_path": "models/diffusion_models/ltx-2-19b-dev-fp8.safetensors",
            "size": "19 GB",
        },
    ],
    # LTX-2 distilled LoRA for fast generation
    "ltx2-distilled": [
        {
            "name": "LTX-2 19B Distilled LoRA (8-step)",
            "repo": "Lightricks/LTX-2",
            "filename": "ltx-2-19b-distilled-lora-384.safetensors",
            "local_path": "models/loras/ltx-2-19b-distilled-lora-384.safetensors",
            "size": "1.5 GB",
        },
    ],
    # LTX-2 IC-LoRAs for video-to-video control
    "ltx2-ic-loras": [
        {
            "name": "LTX-2 19B Canny Control IC-LoRA",
            "repo": "Lightricks/LTX-2-19b-IC-LoRA-Canny-Control",
            "filename": "ltx-2-19b-ic-lora-canny-control.safetensors",
            "local_path": "models/loras/ltx-2-19b-ic-lora-canny-control.safetensors",
            "size": "686 MB",
        },
        {
            "name": "LTX-2 19B Pose Control IC-LoRA",
            "repo": "Lightricks/LTX-2-19b-IC-LoRA-Pose-Control",
            "filename": "ltx-2-19b-ic-lora-pose-control.safetensors",
            "local_path": "models/loras/ltx-2-19b-ic-lora-pose-control.safetensors",
            "size": "686 MB",
        },
        {
            "name": "LTX-2 19B Depth Control IC-LoRA",
            "repo": "Lightricks/LTX-2-19b-IC-LoRA-Depth-Control",
            "filename": "ltx-2-19b-ic-lora-depth-control.safetensors",
            "local_path": "models/loras/ltx-2-19b-ic-lora-depth-control.safetensors",
            "size": "686 MB",
        },
        {
            "name": "LTX-2 19B Detailer IC-LoRA",
            "repo": "Lightricks/LTX-2-19b-IC-LoRA-Detailer",
            "filename": "ltx-2-19b-ic-lora-detailer.safetensors",
            "local_path": "models/loras/ltx-2-19b-ic-lora-detailer.safetensors",
            "size": "686 MB",
        },
    ],
    # LTX-2 spatial upscaler for 2-stage generation
    "ltx2-upscaler": [
        {
            # 2x spatial upscaler for LTX-2 latent upscaling
            # Required for official 2-stage pipeline: generate at half res, upscale, refine
            "name": "LTX-2 Spatial Upscaler (2x)",
            "repo": "Lightricks/LTX-2",
            "filename": "ltx-2-spatial-upscaler-x2-1.0.safetensors",
            "local_path": "models/latent_upscale_models/ltx-2-spatial-upscaler-x2-1.0.safetensors",
            "size": "996 MB",
            "size_bytes": 1044000000,
        },
    ],
    # LTX-2 Camera Control Static LoRA for audio-to-video workflows
    "ltx2-camera-static": [
        {
            "name": "LTX-2 19B Camera Control Static LoRA",
            "repo": "Lightricks/LTX-2-19b-LoRA-Camera-Control-Static",
            "filename": "ltx-2-19b-lora-camera-control-static.safetensors",
            "local_path": "models/loras/ltx-2-19b-lora-camera-control-static.safetensors",
            "size": "2.21 GB",
        },
    ],
    # ==========================================================================
    # LTX-2.3 22B VIDEO (text-to-video, image-to-video with audio, 24GB+ VRAM)
    # Distilled variant: baked-in distillation, no LoRA needed
    # Dev variant: uses distilled LoRA for Stage 2 refinement after spatial upscale
    # Shares Gemma 3 text encoder with LTX-2
    # ==========================================================================
    "ltx23-shared": [
        {
            # Gemma 3 text encoder - shared with LTX-2
            "name": "LTX-2.3 Text Encoder (Gemma 3 12B FP4, shared)",
            "repo": "Comfy-Org/ltx-2",
            "filename": "split_files/text_encoders/gemma_3_12B_it_fp4_mixed.safetensors",
            "local_path": "models/text_encoders/gemma_3_12B_it_fp4_mixed.safetensors",
            "size": "6.5 GB",
            "size_bytes": 6735906897,
        },
        {
            # DualLinearProjection text projection for 2.3
            "name": "LTX-2.3 Text Projection",
            "repo": "Kijai/LTX2.3_comfy",
            "filename": "text_encoders/ltx-2.3_text_projection_bf16.safetensors",
            "local_path": "models/text_encoders/ltx-2.3_text_projection_bf16.safetensors",
            "size": "2.31 GB",
            "size_bytes": 2480000000,
        },
        {
            "name": "LTX-2.3 Video VAE",
            "repo": "Kijai/LTX2.3_comfy",
            "filename": "vae/LTX23_video_vae_bf16.safetensors",
            "local_path": "models/vae/LTX23_video_vae_bf16.safetensors",
            "size": "1.45 GB",
            "size_bytes": 1557000000,
        },
        {
            "name": "LTX-2.3 Audio VAE",
            "repo": "Kijai/LTX2.3_comfy",
            "filename": "vae/LTX23_audio_vae_bf16.safetensors",
            "local_path": "models/checkpoints/LTX23_audio_vae_bf16.safetensors",
            "size": "365 MB",
            "size_bytes": 383000000,
        },
    ],
    "ltx23": [
        {
            "name": "LTX-2.3 22B Distilled Diffusion Model (FP8)",
            "repo": "Kijai/LTX2.3_comfy",
            "filename": "diffusion_models/ltx-2.3-22b-distilled_transformer_only_fp8_scaled.safetensors",
            "local_path": "models/diffusion_models/ltx-2.3-22b-distilled_transformer_only_fp8_scaled.safetensors",
            "size": "23.5 GB",
            "size_bytes": 25200000000,
        },
    ],
    "ltx23-dev": [
        {
            "name": "LTX-2.3 22B Dev Diffusion Model (FP8)",
            "repo": "Kijai/LTX2.3_comfy",
            "filename": "diffusion_models/ltx-2.3-22b-dev_transformer_only_fp8_scaled.safetensors",
            "local_path": "models/diffusion_models/ltx-2.3-22b-dev_transformer_only_fp8_scaled.safetensors",
            "size": "23.5 GB",
            "size_bytes": 25200000000,
        },
    ],
    "ltx23-distilled-lora": [
        {
            "name": "LTX-2.3 22B Distilled LoRA (Stage 2 refinement)",
            "repo": "Kijai/LTX2.3_comfy",
            "filename": "loras/ltx-2.3-22b-distilled-lora-dynamic_fro09_avg_rank_105_bf16.safetensors",
            "local_path": "models/loras/ltx-2.3-22b-distilled-lora-dynamic_fro09_avg_rank_105_bf16.safetensors",
            "size": "2.59 GB",
        },
    ],
    "ltx23-id-lora": [
        {
            "name": "LTX-2.3 ID-LoRA TalkVid-3K (speaker identity transfer)",
            "repo": "AviadDahan/LTX-2.3-ID-LoRA-TalkVid-3K",
            "filename": "lora_weights.safetensors",
            "local_path": "models/loras/LTX-2.3-ID-LoRA-TalkVid-3K.safetensors",
            "size": "1.16 GB",
            "size_bytes": 1246000000,
        },
    ],
    "ltx23-ic-lora-union": [
        {
            "name": "LTX-2.3 IC-LoRA Union Control (canny+depth+pose)",
            "repo": "Lightricks/LTX-2.3-22b-IC-LoRA-Union-Control",
            "filename": "ltx-2.3-22b-ic-lora-union-control-ref0.5.safetensors",
            "local_path": "models/loras/ltx-2.3-22b-ic-lora-union-control-ref0.5.safetensors",
            "size": "654 MB",
            "size_bytes": 686000000,
        },
    ],
    "ltx23-upscaler": [
        {
            "name": "LTX-2.3 Spatial Upscaler (2x)",
            "repo": "Lightricks/LTX-2.3",
            "filename": "ltx-2.3-spatial-upscaler-x2-1.1.safetensors",
            "local_path": "models/latent_upscale_models/ltx-2.3-spatial-upscaler-x2-1.1.safetensors",
            "size": "996 MB",
            "size_bytes": 1044000000,
        },
    ],
    # ==========================================================================
    # QWEN IMAGE 2512 (text-to-image, 16GB+ VRAM)
    # ==========================================================================
    # Qwen Image 2512 diffusion model
    "qwen-image-2512": [
        {
            "name": "Qwen Image 2512 Diffusion Model (FP8)",
            "repo": "Comfy-Org/Qwen-Image_ComfyUI",
            "filename": "split_files/diffusion_models/qwen_image_2512_fp8_e4m3fn.safetensors",
            "local_path": "models/diffusion_models/qwen_image_2512_fp8_e4m3fn.safetensors",
            "size": "13 GB",
        },
    ],
    # Qwen Image 2512 Lightning LoRA for fast generation
    "qwen-image-2512-lightning": [
        {
            "name": "Qwen Image 2512 Lightning 4-Step LoRA",
            "repo": "lightx2v/Qwen-Image-Lightning",
            "filename": "Qwen-Image-Lightning-4steps-V1.0.safetensors",
            "local_path": "models/loras/Qwen-Image-Lightning-4steps-V1.0.safetensors",
            "size": "810 MB",
        },
    ],
    # ==========================================================================
    # ACE-STEP 1.5 AUDIO/MUSIC GENERATION (Split Files with 4B LM)
    # ==========================================================================
    # ACE-Step 1.5 shared models (used by both SFT and Turbo variants)
    # DualCLIPLoader: clip_name1=0.6B (caption encoder), clip_name2=4B (LM/composer)
    # The 0.6B model is ALWAYS required as the caption encoder (dim=1024).
    # The 4B model is the LM that generates audio codes.
    # Text encoders + VAE: https://huggingface.co/Comfy-Org/ace_step_1.5_ComfyUI_files
    "ace-step-1.5-shared": [
        {
            "name": "ACE-Step 1.5 Caption Encoder (0.6B - Qwen3)",
            "repo": "Comfy-Org/ace_step_1.5_ComfyUI_files",
            "filename": "split_files/text_encoders/qwen_0.6b_ace15.safetensors",
            "local_path": "models/clip/qwen_0.6b_ace15.safetensors",
            "size": "1.19 GB",
            "size_bytes": 1191588248,
        },
        {
            "name": "ACE-Step 1.5 Language Model (4B - Qwen3)",
            "repo": "Comfy-Org/ace_step_1.5_ComfyUI_files",
            "filename": "split_files/text_encoders/qwen_4b_ace15.safetensors",
            "local_path": "models/clip/qwen_4b_ace15.safetensors",
            "size": "8.38 GB",
            "size_bytes": 8379154232,
            "cleanup_files": [
                "models/clip/qwen_1.7b_ace15.safetensors",
            ],
        },
        {
            "name": "ACE-Step 1.5 VAE (Audio Decoder)",
            "repo": "Comfy-Org/ace_step_1.5_ComfyUI_files",
            "filename": "split_files/vae/ace_1.5_vae.safetensors",
            "local_path": "models/vae/ace_1.5_vae.safetensors",
            "size": "337 MB",
            "size_bytes": 337431732,
        },
    ],
    # ACE-Step 1.5 SFT DiT only
    # DiT: https://huggingface.co/ACE-Step/acestep-v15-sft (SFT fine-tuned variant)
    # SFT model supports CFG guidance (default 5.0) and uses 50+ steps
    # Workflow templates: workflows/audio/ace_step_1.5_t2a.json
    "ace-step-1.5": [
        {
            "name": "ACE-Step 1.5 SFT DiT (Diffusion Model)",
            "repo": "ACE-Step/acestep-v15-sft",
            "filename": "model.safetensors",
            "local_path": "models/diffusion_models/acestep_v1.5_sft.safetensors",
            "size": "4.79 GB",
            "size_bytes": 4787825604,
            "sha256": "d4dd3a93870f06720027965b90771f529ab02094b3d29e2518f1d5e097e1af7e",
            "cleanup_files": [
                "models/diffusion_models/acestep_v1.5_base.safetensors",
                "models/checkpoints/ace_step_1.5_turbo_aio.safetensors",
            ],
        },
    ],
    # ACE-Step 1.5 Turbo DiT - fast generation in 4-16 steps, no CFG support
    # DiT: https://huggingface.co/Comfy-Org/ace_step_1.5_ComfyUI_files
    # Workflow templates: workflows/audio/ace_step_1.5_turbo_t2a.json
    "ace-step-1.5-turbo": [
        {
            "name": "ACE-Step 1.5 Turbo DiT (Diffusion Model)",
            "repo": "Comfy-Org/ace_step_1.5_ComfyUI_files",
            "filename": "split_files/diffusion_models/acestep_v1.5_turbo.safetensors",
            "local_path": "models/diffusion_models/acestep_v1.5_turbo.safetensors",
            "size": "4.79 GB",
        },
    ],
    # ==========================================================================
    # QWEN IMAGE EDIT 2511 ADDITIONAL LORAS
    # ==========================================================================
    # Multiple Angles LoRA for Qwen Image Edit 2511
    # Generates character turnarounds and multi-angle views
    # Activation: <sks> [azimuth] [elevation] [distance]
    # Example: "<sks> front view eye-level shot medium shot"
    "qwen-image-edit-2511-loras": [
        {
            "name": "Qwen Image Edit 2511 Multiple Angles LoRA",
            "repo": "fal/Qwen-Image-Edit-2511-Multiple-Angles-LoRA",
            "filename": "qwen-image-edit-2511-multiple-angles-lora.safetensors",
            "local_path": "models/loras/qwen-image-edit-2511-multiple-angles-lora.safetensors",
            "size": "850 MB",
        },
    ],
}

# Workflow to model group mapping
WORKFLOW_MODELS = {
    # Video workflows (Wan 2.2)
    "t2v": ["shared", "t2v"],
    "i2v": ["shared", "i2v"],
    "s2v": ["shared", "s2v"],
    "animate": ["shared", "animate", "dwpose"],
    # Video workflows (LTX-2 19B)
    "ltx2": ["ltx2-shared", "ltx2"],
    "ltx2-distilled": ["ltx2-shared", "ltx2", "ltx2-distilled"],
    "ltx2-ic-loras": ["ltx2-ic-loras"],
    "ltx2-a2v": [
        "ltx2-shared",
        "ltx2",
        "ltx2-distilled",
        "ltx2-camera-static",
        "ltx2-ic-loras",
    ],
    "ltx2-ia2v": [
        "ltx2-shared",
        "ltx2",
        "ltx2-distilled",
        "ltx2-camera-static",
        "ltx2-ic-loras",
    ],
    "ltx2-all": [
        "ltx2-shared",
        "ltx2",
        "ltx2-distilled",
        "ltx2-upscaler",
        "ltx2-ic-loras",
        "ltx2-camera-static",
    ],
    # Video workflows (LTX-2.3 22B)
    "ltx23": ["ltx23-shared", "ltx23", "ltx23-upscaler"],
    "ltx23-a2v": ["ltx23-shared", "ltx23", "ltx23-upscaler"],
    "ltx23-ia2v": ["ltx23-shared", "ltx23", "ltx23-upscaler"],
    "ltx23-v2v": ["ltx23-shared", "ltx23", "ltx23-upscaler", "ltx23-ic-lora-union"],
    "ltx23-id-lora": ["ltx23-shared", "ltx23", "ltx23-upscaler", "ltx23-id-lora"],
    "ltx23-all": [
        "ltx23-shared",
        "ltx23",
        "ltx23-upscaler",
        "ltx23-id-lora",
        "ltx23-ic-lora-union",
    ],
    # Video workflows (LTX-2.3 22B Dev - non-distilled, uses distilled LoRA for Stage 2)
    "ltx23-dev": [
        "ltx23-shared",
        "ltx23-dev",
        "ltx23-distilled-lora",
        "ltx23-upscaler",
    ],
    "ltx23-dev-a2v": [
        "ltx23-shared",
        "ltx23-dev",
        "ltx23-distilled-lora",
        "ltx23-upscaler",
    ],
    "ltx23-dev-ia2v": [
        "ltx23-shared",
        "ltx23-dev",
        "ltx23-distilled-lora",
        "ltx23-upscaler",
    ],
    "ltx23-dev-v2v": [
        "ltx23-shared",
        "ltx23-dev",
        "ltx23-distilled-lora",
        "ltx23-upscaler",
        "ltx23-ic-lora-union",
    ],
    "ltx23-dev-id-lora": [
        "ltx23-shared",
        "ltx23-dev",
        "ltx23-distilled-lora",
        "ltx23-upscaler",
        "ltx23-id-lora",
    ],
    "ltx23-dev-all": [
        "ltx23-shared",
        "ltx23-dev",
        "ltx23-distilled-lora",
        "ltx23-upscaler",
        "ltx23-id-lora",
        "ltx23-ic-lora-union",
    ],
    # Image workflows
    "z-image-turbo": ["z-image-turbo"],
    "z-image": ["z-image-shared", "z-image"],  # Shares text encoder and VAE with turbo
    "flux2-dev": ["flux2-dev"],
    # Qwen Image 2512 (text-to-image)
    # Note: Shares text encoder and VAE with Qwen Image Edit 2511
    "qwen-image-2512": ["qwen-image-edit-shared", "qwen-image-2512"],
    "qwen-image-2512-lightning": [
        "qwen-image-edit-shared",
        "qwen-image-2512",
        "qwen-image-2512-lightning",
    ],
    "qwen-image-2512-all": [
        "qwen-image-edit-shared",
        "qwen-image-2512",
        "qwen-image-2512-lightning",
    ],
    # Qwen Image Edit 2511 (image editing)
    # Note: Shares text encoder and VAE with Qwen Image 2512
    "qwen-image-edit": [
        "qwen-image-edit-shared",
        "qwen-image-edit-2511",
    ],  # Alias for 2511
    "qwen-image-edit-2511": ["qwen-image-edit-shared", "qwen-image-edit-2511"],
    "qwen-image-edit-2511-all": [
        "qwen-image-edit-shared",
        "qwen-image-edit-2511",
        "qwen-image-edit-2511-loras",
    ],
    # All Qwen models (both 2512 and Edit 2511 with all LoRAs)
    "qwen-all": [
        "qwen-image-edit-shared",
        "qwen-image-2512",
        "qwen-image-2512-lightning",
        "qwen-image-edit-2511",
        "qwen-image-edit-2511-loras",
    ],
    # Audio workflows
    "ace-step-1.5": ["ace-step-1.5-shared", "ace-step-1.5"],
    "ace-step-1.5-turbo": ["ace-step-1.5-shared", "ace-step-1.5-turbo"],
    # Aggregate workflows
    "all-video": [
        "shared",
        "t2v",
        "i2v",
        "s2v",
        "animate",
        "dwpose",
        "ltx2-shared",
        "ltx2",
        "ltx2-distilled",
        "ltx2-upscaler",
        "ltx2-ic-loras",
        "ltx2-camera-static",
        "ltx23-shared",
        "ltx23",
        "ltx23-upscaler",
        "ltx23-dev",
        "ltx23-distilled-lora",
    ],
    "all-image": [
        "z-image-turbo",
        "z-image-shared",
        "z-image",
        "flux2-dev",
        "qwen-image-edit-shared",
        "qwen-image-2512",
        "qwen-image-2512-lightning",
        "qwen-image-edit-2511",
        "qwen-image-edit-2511-loras",
    ],
    "all-audio": [
        "ace-step-1.5-shared",
        "ace-step-1.5",
        "ace-step-1.5-turbo",
    ],
    "all": [
        "shared",
        "t2v",
        "i2v",
        "s2v",
        "animate",
        "dwpose",
        "ltx2-shared",
        "ltx2",
        "ltx2-distilled",
        "ltx2-upscaler",
        "ltx2-ic-loras",
        "ltx2-camera-static",
        "ltx23-shared",
        "ltx23",
        "ltx23-upscaler",
        "ltx23-dev",
        "ltx23-distilled-lora",
        "z-image-turbo",
        "z-image-shared",
        "z-image",
        "flux2-dev",
        "qwen-image-edit-shared",
        "qwen-image-2512",
        "qwen-image-2512-lightning",
        "qwen-image-edit-2511",
        "qwen-image-edit-2511-loras",
        "ace-step-1.5-shared",
        "ace-step-1.5",
        "ace-step-1.5-turbo",
    ],
}

# Workflows that should be auto-downloaded on all workers
AUTO_DOWNLOAD_WORKFLOWS = ["z-image-turbo"]

# Workflows that require explicit opt-in or sufficient VRAM
VRAM_GATED_WORKFLOWS = [
    "flux2-dev",
    "ltx2",
    "ltx2-distilled",
    "ltx2-all",
    "ltx23",
    "ltx23-all",
    "ltx23-dev",
    "ltx23-dev-all",
]


def get_models_for_workflow(workflow: str) -> List[Dict]:
    """Get list of models needed for a specific workflow."""
    if workflow not in WORKFLOW_MODELS:
        raise ValueError(
            f"Unknown workflow: {workflow}. Choose from: {list(WORKFLOW_MODELS.keys())}"
        )

    groups = WORKFLOW_MODELS[workflow]
    models = []
    seen_paths = set()

    for group in groups:
        for model in MODELS.get(group, []):
            # Avoid duplicates (e.g., CLIP Vision used by multiple workflows)
            if model["local_path"] not in seen_paths:
                models.append(model)
                seen_paths.add(model["local_path"])

    return models


def download_model(model: Dict, base_dir: Path, force: bool = False) -> bool:
    """Download a single model from Hugging Face."""
    local_path = base_dir / model["local_path"]

    # Cleanup old/incorrect files if specified
    cleanup_files = model.get("cleanup_files", [])
    for cleanup_path in cleanup_files:
        old_file = base_dir / cleanup_path
        if old_file.exists():
            print(f"  🗑 Removing old/incorrect file: {cleanup_path}")
            try:
                old_file.unlink()
            except Exception as e:
                print(f"    Warning: Failed to remove {cleanup_path}: {e}")

    # Check if already exists
    if local_path.exists() and not force:
        print(f"  ✓ {model['name']} already exists, skipping")
        return True

    # Create parent directory
    local_path.parent.mkdir(parents=True, exist_ok=True)

    print(f"  ↓ Downloading {model['name']} ({model['size']})...")
    print(f"    From: {model['repo']}/{model['filename']}")

    try:
        downloaded_path = hf_hub_download(
            repo_id=model["repo"],
            filename=model["filename"],
            local_dir=local_path.parent,
            local_dir_use_symlinks=False,
        )

        # Move to correct location if needed
        downloaded = Path(downloaded_path)
        if downloaded != local_path:
            if local_path.exists():
                local_path.unlink()
            downloaded.rename(local_path)

        print(f"  ✓ {model['name']} downloaded successfully")
        return True

    except Exception as e:
        print(f"  ✗ Failed to download {model['name']}: {e}")
        return False


def get_available_workflows_for_vram(vram_gb: Optional[int]) -> List[str]:
    """Get list of workflows that can run with the available VRAM."""
    available = []
    for workflow in WORKFLOW_MODELS.keys():
        if workflow.startswith("all"):
            continue  # Skip aggregate workflows
        meets_req, _ = check_vram_requirement(workflow, vram_gb)
        if meets_req:
            available.append(workflow)
    return available


def main():
    parser = argparse.ArgumentParser(
        description="Download ComfyUI models from Hugging Face",
        formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog="""
Examples:
    python scripts/download_models.py                           # Download all models (VRAM-aware)
    python scripts/download_models.py --workflow t2v            # Wan 2.2 T2V models
    python scripts/download_models.py --workflow ltx2           # LTX-2 19B models (23GB+ VRAM)
    python scripts/download_models.py --workflow ltx2-distilled # LTX-2 with distilled LoRA
    python scripts/download_models.py --workflow z-image-turbo  # Z-Image Turbo models
    python scripts/download_models.py --workflow flux2-dev      # Flux.2 Dev (32GB+ VRAM)
    python scripts/download_models.py --workflow qwen-image-2512       # Qwen Image 2512 (t2i)
    python scripts/download_models.py --workflow qwen-image-2512-all   # With Lightning LoRA
    python scripts/download_models.py --workflow qwen-image-edit-2511  # Qwen Image Edit 2511
    python scripts/download_models.py --workflow qwen-image-edit-2511-all  # With all LoRAs
    python scripts/download_models.py --workflow qwen-all       # All Qwen models (shared deps)
    python scripts/download_models.py --workflow all-video      # All video models
    python scripts/download_models.py --workflow all-image      # All image models
    python scripts/download_models.py --list                    # List all models
    python scripts/download_models.py --check-vram              # Check VRAM and show compatible workflows
    python scripts/download_models.py --ignore-vram             # Download regardless of VRAM
        """,
    )
    parser.add_argument(
        "--workflow",
        choices=list(WORKFLOW_MODELS.keys()),
        default="all",
        help="Which workflow's models to download (default: all)",
    )
    parser.add_argument(
        "--models-dir",
        type=Path,
        default=None,
        help="Base directory for models (default: ComfyUI root)",
    )
    parser.add_argument(
        "--force", action="store_true", help="Re-download even if files exist"
    )
    parser.add_argument(
        "--list", action="store_true", help="List models without downloading"
    )
    parser.add_argument(
        "--ignore-vram",
        action="store_true",
        help="Ignore VRAM requirements and download anyway",
    )
    parser.add_argument(
        "--check-vram",
        action="store_true",
        help="Check GPU VRAM and show compatible workflows",
    )
    args = parser.parse_args()

    # Check for huggingface_hub (only required for actual downloads)
    if not HF_AVAILABLE and not args.check_vram and not args.list:
        print("Error: huggingface_hub package not installed.")
        print("Install with: pip install huggingface_hub")
        return 1

    # Detect VRAM
    vram_gb = get_gpu_vram_gb()
    if vram_gb is not None:
        print(f"Detected GPU VRAM: {vram_gb}GB")
    else:
        print("GPU VRAM detection: unavailable (nvidia-smi not found)")
    print()

    # VRAM check mode
    if args.check_vram:
        print("Workflow VRAM Requirements:")
        print("-" * 60)
        for workflow in WORKFLOW_MODELS.keys():
            if workflow.startswith("all"):
                continue
            required = WORKFLOW_VRAM_REQUIREMENTS.get(workflow, DEFAULT_MIN_VRAM_GB)
            meets_req, reason = check_vram_requirement(workflow, vram_gb)
            status = "✓" if meets_req else "✗"
            print(f"  {status} {workflow}: requires {required}GB")
            if not meets_req:
                print(f"      {reason}")
        print()
        available = get_available_workflows_for_vram(vram_gb)
        print(f"Compatible workflows: {', '.join(available) if available else 'none'}")
        return 0

    # Determine base directory
    if args.models_dir:
        base_dir = args.models_dir.resolve()
    else:
        # Default to ComfyUI root (parent of scripts/)
        base_dir = Path(__file__).parent.parent.resolve()

    print(f"ComfyUI directory: {base_dir}")
    print(f"Workflow: {args.workflow}")
    print()

    # Check VRAM requirement for the requested workflow
    if not args.ignore_vram and args.workflow in VRAM_GATED_WORKFLOWS:
        meets_req, reason = check_vram_requirement(args.workflow, vram_gb)
        if not meets_req:
            print(f"⚠ VRAM requirement not met for '{args.workflow}':")
            print(f"  {reason}")
            print()
            print("Options:")
            print("  1. Use --ignore-vram to download anyway")
            print("  2. Choose a different workflow")
            print()
            available = get_available_workflows_for_vram(vram_gb)
            print(
                f"Compatible workflows for your GPU: {', '.join(available) if available else 'none'}"
            )
            return 1
        else:
            print(f"✓ {reason}")
            print()

    # For 'all' workflow, filter out VRAM-gated workflows if VRAM is insufficient
    if args.workflow == "all" and not args.ignore_vram:
        skipped_workflows = []
        for gated in VRAM_GATED_WORKFLOWS:
            meets_req, reason = check_vram_requirement(gated, vram_gb)
            if not meets_req:
                skipped_workflows.append((gated, reason))

        if skipped_workflows:
            print("⚠ Skipping workflows due to VRAM requirements:")
            for wf, reason in skipped_workflows:
                print(f"  - {wf}: {reason}")
            print()
            print("Use --ignore-vram to include these workflows anyway.")
            print()

    # Get models for workflow, filtering by VRAM if needed
    if args.workflow == "all" and not args.ignore_vram:
        # Build filtered model list
        models = []
        seen_paths = set()
        for wf in WORKFLOW_MODELS.keys():
            if wf.startswith("all"):
                continue
            meets_req, _ = check_vram_requirement(wf, vram_gb)
            if meets_req:
                for model in get_models_for_workflow(wf):
                    if model["local_path"] not in seen_paths:
                        models.append(model)
                        seen_paths.add(model["local_path"])
    else:
        models = get_models_for_workflow(args.workflow)

    # Calculate total size
    total_size = sum(
        float(m["size"].replace(" GB", "").replace(" MB", ""))
        * (1024 if "GB" in m["size"] else 1)
        for m in models
    )

    print(f"Models to download: {len(models)}")
    print(f"Total size: ~{total_size / 1024:.1f} GB")
    print()

    # List mode
    if args.list:
        print("Models:")
        for model in models:
            local_path = base_dir / model["local_path"]
            status = "✓" if local_path.exists() else "✗"
            print(f"  {status} {model['name']} ({model['size']})")
            print(f"      {model['local_path']}")
        return 0

    if not models:
        print("No models to download for the selected workflow(s).")
        return 0

    # Download models
    print("Downloading models...")
    print("-" * 60)

    success_count = 0
    fail_count = 0

    for model in models:
        if download_model(model, base_dir, args.force):
            success_count += 1
        else:
            fail_count += 1

    print("-" * 60)
    print(f"Complete: {success_count} succeeded, {fail_count} failed")

    if fail_count > 0:
        print("\nSome downloads failed. You may need to:")
        print("  1. Run 'huggingface-cli login' to authenticate")
        print("  2. Check your internet connection")
        print("  3. Try again with --force flag")
        return 1

    print("\n✓ All models downloaded successfully!")
    return 0


if __name__ == "__main__":
    sys.exit(main())
