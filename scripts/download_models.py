#!/usr/bin/env python3
"""
Download all required models for ComfyUI workflows from Hugging Face and Civitai.

This script downloads models for:
- Wan 2.2 video workflows (T2V, I2V, S2V, Animate)
- Z-Image Turbo (fast text-to-image, 16GB+ VRAM)
- Z-Image (high-quality text-to-image, 16GB+ VRAM)
- Dark Beast Z-Image Turbo v9 (community fine-tune, 16GB+ VRAM)
- Dark Beast KREA 2 黑兽 (community fine-tune, 16GB+ VRAM)
- One Obsession v22 (Illustrious checkpoint, 16GB+ VRAM)
- Chroma1-HD (final high-resolution Chroma image model, 16GB+ VRAM)
- Qwen Image 2512 (text-to-image, 16GB+ VRAM)
- Qwen Image Edit 2511 (image editing, 16GB+ VRAM)
- ACE-Step 1.5 SFT/Turbo (music generation, 8GB+ VRAM)
- ACE-Step 1.5 XL SFT/Turbo (music generation, 24GB+ VRAM)
- LTX-2.3 and LTX-2.5 22B video workflows (T2V, I2V, A2V, IA2V)

Requires: huggingface_hub package and HF_TOKEN environment variable or login for
Hugging Face models. Civitai downloads use CIVITAI_API_TOKEN when a model
requires authentication.

Usage:
    # First time setup - login to Hugging Face
    huggingface-cli login

    # Download all models (respects VRAM limits)
    python scripts/download_models.py

    # Download specific workflow models only
    python scripts/download_models.py --workflow t2v
    python scripts/download_models.py --workflow ltx23
    python scripts/download_models.py --workflow ltx25
    python scripts/download_models.py --workflow minimax-h3
    python scripts/download_models.py --workflow z-image-turbo
    python scripts/download_models.py --workflow z-image
    python scripts/download_models.py --workflow dark-beast-z-image-turbo
    python scripts/download_models.py --workflow dark-beast-krea2
    python scripts/download_models.py --workflow one-obsession-v22
    python scripts/download_models.py --workflow chroma1-hd
    python scripts/download_models.py --workflow qwen-image-2512
    python scripts/download_models.py --workflow qwen-image-edit-2511
    python scripts/download_models.py --workflow ace-step-1.5
    python scripts/download_models.py --workflow ace-step-1.5-turbo
    python scripts/download_models.py --workflow ace-step-1.5-xl-sft
    python scripts/download_models.py --workflow ace-step-1.5-xl-turbo
    python scripts/download_models.py --workflow minimax-music3

    # Download to custom directory
    python scripts/download_models.py --models-dir /path/to/models

    # Ignore VRAM requirements (force download even if GPU doesn't meet requirements)
"""

import argparse
import hashlib
import os
import subprocess
import sys
import tempfile
from pathlib import Path
from typing import List, Dict, Optional, Tuple
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode, urlparse, urlunparse, parse_qsl
from urllib.request import Request, urlopen

try:
    from huggingface_hub import hf_hub_download

    HF_AVAILABLE = True
except ImportError:
    hf_hub_download = None
    HF_AVAILABLE = False


# VRAM requirements per workflow (in GB)
# Workflows not listed here use the default minimum of 16GB
# Note: Use 23GB instead of 24GB since ~1GB is typically reserved by the OS/driver
WORKFLOW_VRAM_REQUIREMENTS: Dict[str, int] = {
    "ltx23": 23,  # LTX-2.3 22B requires 24GB GPU (23GB usable)
    "ltx23-all": 23,  # LTX-2.3 all workflows require 24GB GPU (23GB usable)
    "ltx23-dev": 32,  # LTX-2.3 22B Dev requires 32GB+ VRAM (5090+)
    "ltx23-dev-all": 32,  # LTX-2.3 22B Dev all workflows require 32GB+ VRAM
    "ltx25": 23,  # LTX-2.5 22B Distilled requires 24GB GPU (23GB usable)
    "ltx25-a2v": 23,
    "ltx25-ia2v": 23,
    "ltx25-v2v": 23,
    "ltx25-all": 23,  # LTX-2.5 all distilled workflows require 24GB GPU
    "ltx25-dev": 32,  # LTX-2.5 22B Dev requires 32GB+ VRAM (5090+)
    "ltx25-dev-a2v": 32,
    "ltx25-dev-ia2v": 32,
    "ltx25-dev-v2v": 32,
    "ltx25-dev-all": 32,  # LTX-2.5 all dev workflows require 32GB+ VRAM
    "ltx23-10eros": 32,  # 10Eros v1.4 full fp8mixed checkpoint (~27GB) requires 32GB+ VRAM
    "minimax-h3": 32,  # Initial Sogni release is limited to 32GB workers pending fleet-runtime validation
    "ace-step-1.5-xl-sft": 23,  # ACE-Step XL full-quality path requires a 24GB-class GPU
    "ace-step-1.5-xl-turbo": 23,  # ACE-Step XL full-quality path requires a 24GB-class GPU
    "ace-step-1.5-xl": 23,
    "minimax-music3": 23,  # int8_convrot planner (9.2GB) + fp16 DiT need a 24GB-class GPU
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
            "size_bytes": 253815318,
            "sha256": "2fc39d31359a4b0a64f55876d8ff7fa8d780956ae2cb13463b0223e15148976b",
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
            "revision": "1a7144101628d69ee7a3768d1ee3a094070dc388",
            "filename": "yolox_l.onnx",
            "local_path": "custom_nodes/comfyui_controlnet_aux/ckpts/yzd-v/DWPose/yolox_l.onnx",
            "size": "207 MB",
            "size_bytes": 216746733,
            "sha256": "7860ae79de6c89a3c1eb72ae9a2756c0ccfbe04b7791bb5880afabd97855a411",
            "license": "Apache-2.0",
        },
        {
            "name": "DWPose TorchScript",
            "repo": "hr16/DWPose-TorchScript-BatchSize5",
            "revision": "359d662a9b33b73f6d0f21732baf8845f17bb4be",
            "filename": "dw-ll_ucoco_384_bs5.torchscript.pt",
            "local_path": "custom_nodes/comfyui_controlnet_aux/ckpts/hr16/DWPose-TorchScript-BatchSize5/dw-ll_ucoco_384_bs5.torchscript.pt",
            "size": "129 MB",
            "size_bytes": 135059124,
            "sha256": "d86a0b2b59fddc0901a7076e9f59c9f8602602133ed72511c693fd11eea23d91",
            "license": "Apache-2.0",
        },
    ],
    # Commercially usable, offline-pinned preprocessors for LTX-2.3/2.5
    # depth and pose control. The pinned controlnet_aux node resolves each file
    # under the Hugging Face repo ID shown in these canonical paths.
    "ltx-control-aux": [
        {
            "name": "Depth Anything V2 Small",
            "repo": "depth-anything/Depth-Anything-V2-Small",
            "revision": "03876f8651c73a60fe4c2c48294e09fcb6838fcf",
            "filename": "depth_anything_v2_vits.pth",
            "local_path": "custom_nodes/comfyui_controlnet_aux/ckpts/depth-anything/Depth-Anything-V2-Small/depth_anything_v2_vits.pth",
            "size": "94.6 MB",
            "size_bytes": 99218434,
            "sha256": "715fade13be8f229f8a70cc02066f656f2423a59effd0579197bbf57860e1378",
            "license": "Apache-2.0",
        },
        {
            "name": "YOLOX-L TorchScript",
            "repo": "hr16/yolox-onnx",
            "revision": "a124b32c3b7c5cebda1c7cd96178f0f9d2050125",
            "filename": "yolox_l.torchscript.pt",
            "local_path": "custom_nodes/comfyui_controlnet_aux/ckpts/hr16/yolox-onnx/yolox_l.torchscript.pt",
            "size": "207.6 MB",
            "size_bytes": 217697649,
            "sha256": "80bc14b13c260c24b3014cd42c02994bf52296ab8fa2d80a60b6afe08c93ef42",
            "license": "Apache-2.0",
        },
        {
            "name": "DWPose TorchScript Batch Size 5",
            "repo": "hr16/DWPose-TorchScript-BatchSize5",
            "revision": "359d662a9b33b73f6d0f21732baf8845f17bb4be",
            "filename": "dw-ll_ucoco_384_bs5.torchscript.pt",
            "local_path": "custom_nodes/comfyui_controlnet_aux/ckpts/hr16/DWPose-TorchScript-BatchSize5/dw-ll_ucoco_384_bs5.torchscript.pt",
            "size": "128.8 MB",
            "size_bytes": 135059124,
            "sha256": "d86a0b2b59fddc0901a7076e9f59c9f8602602133ed72511c693fd11eea23d91",
            "license": "Apache-2.0",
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
    # Krea 2 Turbo (distilled text-to-image, 16GB+ VRAM)
    # Qwen-lineage: Qwen3-VL-4B text encoder + selectable Qwen Image / Krea 2 Real VAEs.
    # Requires ComfyUI core Krea 2 support (krea2 CLIP type) - see KREA2_CORE_BACKPORT.md.
    # NOTE: confirm exact HF paths/sizes against the Comfy-Org/Krea-2 file tree before download.
    "krea2-turbo": [
        {
            "name": "Krea 2 Turbo Diffusion Model (FP8 scaled)",
            "repo": "Comfy-Org/Krea-2",
            "filename": "diffusion_models/krea2_turbo_fp8_scaled.safetensors",
            "local_path": "models/diffusion_models/krea2_turbo_fp8_scaled.safetensors",
            "size": "12.2 GB",
            "size_bytes": 13141730784,
            "sha256": "eb4dd8c612cfd10f64f25b057e6e6bbcb5737c94a7372177e456dbf7579502f1",
        },
        {
            "name": "Krea 2 Text Encoder (Qwen3-VL-4B FP8 scaled)",
            "repo": "Comfy-Org/Krea-2",
            "filename": "text_encoders/qwen3vl_4b_fp8_scaled.safetensors",
            "local_path": "models/text_encoders/qwen3vl_4b_fp8_scaled.safetensors",
            "size": "4.9 GB",
            "size_bytes": 5242467968,
            "sha256": "54bd5144df0bbc25dd6ccadfcb826b521445a1b06ae5a42570bdd2974ca87094",
        },
        {
            "name": "Krea 2 VAE (Qwen Image VAE - shared with Qwen Image workflows)",
            "repo": "Comfy-Org/Krea-2",
            "filename": "vae/qwen_image_vae.safetensors",
            "local_path": "models/vae/qwen_image_vae.safetensors",
            "size": "242 MB",
            "size_bytes": 253806246,
            "sha256": "a70580f0213e67967ee9c95f05bb400e8fb08307e017a924bf3441223e023d1f",
        },
        {
            "name": "Krea 2 Real VAE v1.0",
            "repo": "martineux/altkreas",
            "filename": "krea2RealVae_v10.safetensors",
            "local_path": "models/vae/krea2RealVae_v10.safetensors",
            "size": "508 MB",
            "size_bytes": 507591212,
            "sha256": "0dbbe0baeca04c2b98d2f3809c6f595608939809c88b695ba971368f17c874b8",
        },
        {
            "name": "WAN 2.1 VAE (popular alternate Krea 2 VAE)",
            "repo": "Comfy-Org/Wan_2.2_ComfyUI_repackaged",
            "filename": "split_files/vae/wan_2.1_vae.safetensors",
            "local_path": "models/vae/wan_2.1_vae.safetensors",
            "size": "242 MB",
            "size_bytes": 253815318,
            "sha256": "2fc39d31359a4b0a64f55876d8ff7fa8d780956ae2cb13463b0223e15148976b",
        },
    ],
    # Shared Krea 2 text encoder for community Krea 2 fine-tunes.
    "krea2-shared": [
        {
            "name": "Krea 2 Text Encoder (Qwen3-VL-4B FP8 scaled)",
            "repo": "Comfy-Org/Krea-2",
            "filename": "text_encoders/qwen3vl_4b_fp8_scaled.safetensors",
            "local_path": "models/text_encoders/qwen3vl_4b_fp8_scaled.safetensors",
            "size": "4.9 GB",
            "size_bytes": 5242467968,
            "sha256": "54bd5144df0bbc25dd6ccadfcb826b521445a1b06ae5a42570bdd2974ca87094",
        },
    ],
    # Krea 2 Identity Edit v1.2 LoRA.
    # Requires the ComfyUI-Krea2Edit v1.2 nodes for grounded Qwen3-VL + VAE reference conditioning.
    "krea2-identity-edit": [
        {
            "name": "Krea 2 Identity Edit v1.2 LoRA",
            "repo": "conradlocke/krea2-identity-edit",
            "filename": "krea2_identity_edit_v1_2.safetensors",
            "local_path": "models/loras/krea2_identity_edit_v1_2.safetensors",
            "size": "1.83 GB",
            "size_bytes": 1828256432,
            "sha256": "6adf9a69cc9502d286db7b69964d37da7e9cfe4b05b4d004bc275f087d3fd3cf",
        },
    ],
    # Sogni Krea 2 Identity Edit v0.3 Alpha LoRA.
    # Sogni-trained on top of the community krea2-identity-edit v1.2; uses the same
    # ComfyUI-Krea2Edit nodes and the krea2-turbo base. Hosted on our own R2.
    "sogni-krea2-identity-edit-v0-3-alpha": [
        {
            "name": "Sogni Krea 2 Identity Edit v0.3 Alpha LoRA",
            "url": "https://cdn.sogni.ai/ComfyUI/models/loras/krea2_identity_edit_sogni_v0_3_alpha.safetensors",
            "filename": "krea2_identity_edit_sogni_v0_3_alpha.safetensors",
            "local_path": "models/loras/krea2_identity_edit_sogni_v0_3_alpha.safetensors",
            "size": "436 MB",
            "size_bytes": 457111488,
            "sha256": "e7202aca20ccce17c6302449a5981bc1dbaa3fa45e0ba6801e21641ee06e0135",
        },
    ],
    # Community fine-tune of Z-Image Turbo.
    # Recommended settings from the author: Euler or ER_SDE + Simple, 8 steps, CFG 1.
    # Uses the existing Z-Image text encoder and VAE from z-image-shared.
    "dark-beast-z-image-turbo": [
        {
            "name": "Dark Beast Z-Image Turbo v9 Diffusion Model (BF16)",
            "url": "https://civitai.com/api/download/models/2788849",
            "local_path": "models/diffusion_models/dark_beast_z_image_turbo_bf16.safetensors",
            "size": "11.46 GB",
            "size_bytes": 12309878456,
            "sha256": "bf2937ae4edc0183ebfe180834208ea7ac0624cd933aafa6cda05a21fdb8e927",
            "source": "civitai",
        },
    ],
    # Community fine-tune of Krea 2. The primary Civitai file is the smaller
    # 11.94 GiB FP8 diffusion-model download, not the larger full model entry.
    # Uses the stock Krea 2 Qwen3-VL FP8 text encoder with selectable real/native VAEs.
    "dark-beast-krea2": [
        {
            "name": "Dark Beast KREA 2 黑兽 Diffusion Model (FP8)",
            "url": "https://civitai.com/api/download/models/3078453",
            "local_path": "models/diffusion_models/dark_beast_krea2_fp8.safetensors",
            "size": "11.94 GB",
            "size_bytes": 12820167396,
            "sha256": "0c005bb2da4aa249ceb4e9a90c3914da9280660cf480f780c7386b92a8cffc1b",
            "source": "civitai",
        },
        {
            "name": "Krea 2 Text Encoder (Qwen3-VL-4B FP8 scaled)",
            "repo": "Comfy-Org/Krea-2",
            "filename": "text_encoders/qwen3vl_4b_fp8_scaled.safetensors",
            "local_path": "models/text_encoders/qwen3vl_4b_fp8_scaled.safetensors",
            "size": "4.9 GB",
            "size_bytes": 5242467968,
            "sha256": "54bd5144df0bbc25dd6ccadfcb826b521445a1b06ae5a42570bdd2974ca87094",
        },
        {
            "name": "Krea 2 Real VAE v1.0",
            "repo": "martineux/altkreas",
            "filename": "krea2RealVae_v10.safetensors",
            "local_path": "models/vae/krea2RealVae_v10.safetensors",
            "size": "508 MB",
            "size_bytes": 507591212,
            "sha256": "0dbbe0baeca04c2b98d2f3809c6f595608939809c88b695ba971368f17c874b8",
        },
        {
            "name": "Krea 2 VAE (Qwen Image VAE - native Krea 2 option)",
            "repo": "Comfy-Org/Krea-2",
            "filename": "vae/qwen_image_vae.safetensors",
            "local_path": "models/vae/qwen_image_vae.safetensors",
            "size": "242 MB",
            "size_bytes": 253806246,
            "sha256": "a70580f0213e67967ee9c95f05bb400e8fb08307e017a924bf3441223e023d1f",
        },
        {
            "name": "WAN 2.1 VAE (popular alternate Krea 2 VAE)",
            "repo": "Comfy-Org/Wan_2.2_ComfyUI_repackaged",
            "filename": "split_files/vae/wan_2.1_vae.safetensors",
            "local_path": "models/vae/wan_2.1_vae.safetensors",
            "size": "242 MB",
            "size_bytes": 253815318,
            "sha256": "2fc39d31359a4b0a64f55876d8ff7fa8d780956ae2cb13463b0223e15148976b",
        },
    ],
    # Krea 2 user-attachable community LoRAs
    # available on every Krea 2 workflow (turbo, Dark Beast, and both Identity
    # Edit variants). These are bipolar sliders: a negative strength applies the
    # inverse effect, so the worker clamps to -100..100 rather than 0..100.
    # Positive-only concept LoRAs declare their usable ranges in the API catalog.
    # Per-LoRA usable ranges live in sogni-api comfy-lora-catalog.json ("ui" block).
    "krea2-loras": [
        {
            "name": "Krea 2 Detail Enhancer LoRA (alcaitiff)",
            "url": "https://civitai.com/api/download/models/3068874",
            "local_path": "models/loras/krea2_detail_enhancer.safetensors",
            "size": "11.5 MB",
            "size_bytes": 11524152,
            "sha256": "5ec8728156b6c2c21d8d3bcfb6c09e010b9552c68d7b95c47589aa61cc727433",
            "source": "civitai",
        },
        {
            "name": "Krea 2 Scene Complexity LoRA (Loraholic)",
            "url": "https://civitai.com/api/download/models/3121642",
            "local_path": "models/loras/krea2_scene_complexity.safetensors",
            "size": "21.5 MB",
            "size_bytes": 21486992,
            "sha256": "0a2f68b45d4eba11b47e6381bf44446d561e70510cbdd6454365304c0881aa3b",
            "source": "civitai",
        },
        {
            "name": "Krea 2 Realism LoRA (alcaitiff)",
            "url": "https://civitai.com/api/download/models/3132956",
            "local_path": "models/loras/krea2_realism.safetensors",
            "size": "6.7 MB",
            "size_bytes": 6719408,
            "sha256": "89744898461de18d91f26c6b368872526df462a74a9243e70253f40a677950b8",
            "source": "civitai",
        },
        {
            "name": "Krea 2 Afterlight LoRA (alcaitiff)",
            "url": "https://civitai.com/api/download/models/3126819",
            "local_path": "models/loras/krea2_afterlight.safetensors",
            "size": "114.3 MB",
            "size_bytes": 114324824,
            "sha256": "41459be6c41d5e06ae244c3eaba5d7a37a1b6148fb496356d35e21ab3389633e",
            "source": "civitai",
        },
        {
            "name": "Krea 2 Warm Light LoRA (alcaitiff)",
            "url": "https://civitai.com/api/download/models/3111233",
            "local_path": "models/loras/krea2_warm_light.safetensors",
            "size": "7.2 MB",
            "size_bytes": 7202400,
            "sha256": "3b5c0b3dc13fd2b8c706991c9b1a710024f80cb0390bece552c32e8e5bc5c777",
            "source": "civitai",
        },
        {
            "name": "Krea 2 Amateur LoRA (alcaitiff)",
            "url": "https://civitai.com/api/download/models/3122721",
            "local_path": "models/loras/krea2_amateur.safetensors",
            "size": "6.7 MB",
            "size_bytes": 6696848,
            "sha256": "424be9cab885fdeac74652b627a1104c8717b6ca0834553044c6cd4eb3dfe0a1",
            "source": "civitai",
        },
        {
            "name": "Krea 2 Breast Size LoRA (alcaitiff)",
            "url": "https://civitai.com/api/download/models/3071726",
            "local_path": "models/loras/krea2_breast.safetensors",
            "size": "10.1 MB",
            "size_bytes": 10088216,
            "sha256": "77b789ba95e24ccd450c535cc395d0a2120ca1ec9264b75d4bfc376155694dd6",
            "source": "civitai",
        },
        {
            "name": "Krea 2 Chest Firmness LoRA (Loraholic)",
            "url": "https://civitai.com/api/download/models/3192618",
            "local_path": "models/loras/breast_fake_real_krea2_loraholic.safetensors",
            "size": "28.6 MB",
            "size_bytes": 28627832,
            "sha256": "348108a717193a6846d053cbd26368b5b0d37be6aa72af57ff62a428f37d25fc",
            "source": "civitai",
        },
        {
            "name": "Krea 2 Nipple Projection LoRA (Loraholic)",
            "url": "https://civitai.com/api/download/models/3191856",
            "local_path": "models/loras/nipples_protruding_krea2_loraholic.safetensors",
            "size": "35.8 MB",
            "size_bytes": 35769184,
            "sha256": "395312cd80224462b051df9be2d2c9ba95e9d388d60f6ef7dcd073db9418b10b",
            "source": "civitai",
        },
        {
            "name": "Krea 2 Height LoRA (Loraholic)",
            "url": "https://civitai.com/api/download/models/3111503",
            "local_path": "models/loras/height_krea2_loraholic.safetensors",
            "size": "7.2 MB",
            "size_bytes": 7202984,
            "sha256": "44e7763466e3fa69ed104deb127d421183a00b1ac89ba8821beade6a9992ea4a",
            "source": "civitai",
        },
        {
            "name": "Krea 2 Weight LoRA (alcaitiff)",
            "url": "https://civitai.com/api/download/models/3110226",
            "local_path": "models/loras/krea2_weight.safetensors",
            "size": "7.2 MB",
            "size_bytes": 7202400,
            "sha256": "8145f7315b5eb789bdca76665a5c1ace1f4f9883a1b41c7a02fc574be7234296",
            "source": "civitai",
        },
        {
            "name": "Krea 2 Skin Tone LoRA (Loraholic)",
            "url": "https://civitai.com/api/download/models/3090199",
            "local_path": "models/loras/krea2_skin_tone.safetensors",
            "size": "7.2 MB",
            "size_bytes": 7202992,
            "sha256": "46b0313266c206490cee95c74b12b7d87860b01c9d2c8684ede9643bbe6f09e3",
            "source": "civitai",
        },
        {
            "name": "Krea 2 Wetness LoRA (Loraholic)",
            "url": "https://civitai.com/api/download/models/3079282",
            "local_path": "models/loras/krea2_wetness.safetensors",
            "size": "7.2 MB",
            "size_bytes": 7202984,
            "sha256": "6cde29e21668aa10a60bcc1ed44b3f92ca2c07026b3fa6715200a670bee11880",
            "source": "civitai",
        },
        {
            "name": "Krea 2 Age LoRA (Loraholic)",
            "url": "https://civitai.com/api/download/models/3067659",
            "local_path": "models/loras/krea2_age.safetensors",
            "size": "7.2 MB",
            "size_bytes": 7202976,
            "sha256": "43fb1a7dc734f99df01add68c15a1bddb9bfdbca0a8773afa9b4968c03f60a9c",
            "source": "civitai",
        },
        {
            "name": "Krea 2 Skin Detail LoRA (Loraholic)",
            "url": "https://civitai.com/api/download/models/3097834",
            "local_path": "models/loras/krea2_skin_detail.safetensors",
            "size": "7.2 MB",
            "size_bytes": 7203000,
            "sha256": "9c8537c435fade7e2251c817d5d66512af0203a1496161a4d9e65af05874148b",
            "source": "civitai",
        },
        {
            "name": "Krea 2 Candid LoRA (Loraholic)",
            "url": "https://civitai.com/api/download/models/3123867",
            "local_path": "models/loras/krea2_candid.safetensors",
            "size": "14.3 MB",
            "size_bytes": 14344792,
            "sha256": "4537a669dea7d6cb316e453684f1e84e9b5c6e5f19b14f588e8b73086d7c848b",
            "source": "civitai",
        },
        {
            "name": "Krea 2 Zoom LoRA (Loraholic)",
            "url": "https://civitai.com/api/download/models/3153611",
            "local_path": "models/loras/krea2_zoom.safetensors",
            "size": "57.2 MB",
            "size_bytes": 57193888,
            "sha256": "65404882e6c41d23219bac2894a0916d4b02fd61d6a16ff25174258ca1f6f1dc",
            "source": "civitai",
        },
        {
            "name": "Krea 2 Aberrant LoRA (alcaitiff)",
            "url": "https://civitai.com/api/download/models/3141297",
            "local_path": "models/loras/krea2_aberrant.safetensors",
            "size": "221.7 MB",
            "size_bytes": 221672808,
            "sha256": "81160a2e767e7b9aae5719656299ceb6eaff2a996772244e3140ba9d154ff12e",
            "source": "civitai",
        },
        {
            "name": "Krea 2 Mystic X LoRA (alcaitiff)",
            "url": "https://civitai.com/api/download/models/3116175",
            "local_path": "models/loras/krea2_mystic_x.safetensors",
            "size": "228.6 MB",
            "size_bytes": 228587304,
            "sha256": "3437fb03a86c0a3be180b3da67f6a042a13d928d79d46b8835c3d04be6ec4382",
            "source": "civitai",
        },
        {
            "name": "Krea 2 Prompt Fidelity (2-vector) LoRA (S1LV3RC01N)",
            "url": "https://civitai.com/api/download/models/3066812",
            "local_path": "models/loras/krea2filterbypass.safetensors",
            "size": "0.0 MB",
            "size_bytes": 160,
            "sha256": "ac6114d7112ae2397eb26b9e6e9623aad059d346fc285ea050ffb042c7c6748e",
            "source": "civitai",
        },
        # Not a slider like the rest of this group: a full concept/realism
        # finetune, which is why it is ~100x their size. Adult content.
        {
            "name": "Krea 2 Realism Engine v3.1 LoRA (razzz)",
            "url": "https://civitai.com/api/download/models/3109006",
            "local_path": "models/loras/realism_engine_krea2_v3.1.safetensors",
            "size": "1490.0 MB",
            "size_bytes": 1562410296,
            "sha256": "a6712629445a2e91a616568e82befa8c8c7518e891a0f7c9918138634b5b54a5",
            "source": "civitai",
        },
        # Body-shape concept LoRA with a useful inverse effect at negative weights.
        # The body characteristic itself is not NSFW; the public UX is slider-only
        # because tests found no reliable benefit from the optional trigger phrases.
        {
            "name": "Krea 2 Hourglass Figure v1.0 LoRA (NoiseWriggler)",
            "url": "https://civitai.com/api/download/models/3071384",
            "local_path": "models/loras/pawg_krea2.safetensors",
            "size": "109.0 MB",
            "size_bytes": 114325232,
            "sha256": "6df1ae992e4ac7ae2e5576b01074f31cc6ba20c442711d9b87e920996c24c30d",
            "source": "civitai",
        },
        # Photographic grade rather than a slider: film grain, edge blur, and the
        # muted moody color grading the author would otherwise apply in post.
        {
            "name": "Krea 2 Purple Grainy Photography v1.0 LoRA (purplelady)",
            "url": "https://civitai.com/api/download/models/3110766",
            "local_path": "models/loras/Purple_Grainy_Kr2_AM.safetensors",
            "size": "218.0 MB",
            "size_bytes": 228588856,
            "sha256": "ce0672fe6e44c2aecb1acedd89150d8490e27ba279b9392257bdf4a6853952e4",
            "source": "civitai",
        },
        # Realism finetune for polished lifestyle/influencer output, trigger
        # word "bl00m". Civitai only offers an fp32 file, but the metadata
        # records bf16 mixed-precision training, so the extra 234 MB carries no
        # trained precision. We host the bf16 cast produced by
        # scripts/cast_safetensors_bf16.py from
        # krea2-bloomgirls-realism-step00004000.safetensors
        # (civitai version 3191538,
        # sha256 7ff5ed79d0350c7360b1861829257cbd82b7ca0a75adb97c8716dd1327516c72).
        {
            "name": "Krea 2 BloomGirls UltraRealism v1.0 LoRA (coolstrad, bf16 cast)",
            "url": "https://cdn.sogni.ai/ComfyUI/models/loras/krea2-bloomgirls-realism-step00004000-bf16.safetensors",
            "local_path": "models/loras/krea2-bloomgirls-realism-step00004000-bf16.safetensors",
            "size": "223.8 MB",
            "size_bytes": 234701304,
            "sha256": "557682cc2c1566e097b34619ca99ceb2b5511a8374b4f7ebc59c447c99bda360",
        },
    ],
    # One Obsession v22 (Illustrious/SDXL-style fp16 checkpoint).
    "one-obsession-v22": [
        {
            "name": "One Obsession v22 Checkpoint (FP16)",
            "url": "https://civitai.com/api/download/models/3016651",
            "local_path": "models/checkpoints/oneObsession_v22.safetensors",
            "size": "6.46 GB",
            "size_bytes": 6938041144,
            "sha256": "42cba375d474febcdbea5422624121c295142ac1b0feaa153271ca2cd387ed10",
            "source": "civitai",
        },
    ],
    # Chroma shared models (used by Chroma1-HD and already present in worker flux1_shared downloads)
    "chroma-shared": [
        {
            "name": "Chroma T5-XXL Text Encoder (FP8)",
            "repo": "comfyanonymous/flux_text_encoders",
            "filename": "t5xxl_fp8_e4m3fn_scaled.safetensors",
            "local_path": "models/text_encoders/t5xxl_fp8_e4m3fn_scaled.safetensors",
            "size": "5.16 GB",
        },
        {
            "name": "Chroma/FLUX VAE",
            "repo": "Comfy-Org/Lumina_Image_2.0_Repackaged",
            "filename": "split_files/vae/ae.safetensors",
            "local_path": "models/vae/ae.safetensors",
            "size": "335 MB",
            "size_bytes": 335304388,
            "sha256": "afc8e28272cd15db3919bacdb6918ce9c1ed22e96cb12c4d5ed0fba823529e38",
        },
    ],
    # Chroma1-HD final high-resolution Chroma release.
    # The older original_hybrid files are kept under do_not_use upstream and require
    # a custom loader; use the top-level default-loader hybrid large rev2 file.
    "chroma1-hd": [
        {
            "name": "Chroma1-HD Diffusion Model (FP8 scaled default-loader hybrid large rev2)",
            "repo": "silveroxides/Chroma1-HD-fp8-scaled",
            "filename": "Chroma1-HD-fp8_scaled_defaultloader_hybrid_large_rev2.safetensors",
            "local_path": "models/diffusion_models/Chroma1-HD-fp8_scaled_defaultloader_hybrid_large_rev2.safetensors",
            "size": "9.19 GB",
            "size_bytes": 9193371409,
            "sha256": "f8df6efac8f9c4e778ec07b9c9362d43612cd6874271d602df90b34f72552931",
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
            "size_bytes": 20533762817,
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
    # MINIMAX H3 VIDEO+AUDIO WORKFLOWS (pruned FP8 checkpoints, 32GB+ VRAM)
    # Two task checkpoints (fl2va for t2v/i2v/flf2v, ref2va for r2v) sharing one
    # text encoder and both VAEs.
    # ==========================================================================
    "minimax-h3": [
        {
            "name": "MiniMax H3 FL2VA Pruned FP8 Scaled",
            "repo": "Comfy-Org/MiniMax-H3",
            "filename": "diffusion_models/minimax_h3_fl2va_pruned_fp8_scaled.safetensors",
            "local_path": "models/diffusion_models/minimax_h3_fl2va_pruned_fp8_scaled.safetensors",
            "size": "19.53 GB",
            "size_bytes": 20958205608,
            "sha256": "12944c1f7791637e7de12208aef04da82bd26b95271b1b47d817364315ade993",
        },
        {
            # ref2va: reference-to-video (1-9 reference images / videos / audio).
            # Separate checkpoint from fl2va; shares the text encoder and both VAEs below.
            "name": "MiniMax H3 REF2VA Pruned FP8 Scaled",
            "repo": "Comfy-Org/MiniMax-H3",
            "filename": "diffusion_models/minimax_h3_ref2va_pruned_fp8_scaled.safetensors",
            "local_path": "models/diffusion_models/minimax_h3_ref2va_pruned_fp8_scaled.safetensors",
            "size": "19.53 GB",
            "size_bytes": 20958205608,
            "sha256": "f86f2f79ebd2d76eb8eeb46091e83982e6ff51d255747e7b16e92834b392b8e9",
        },
        {
            "name": "MiniMax H3 Qwen3-VL-32B NVFP4 AWQ Text Encoder",
            "repo": "Comfy-Org/MiniMax-H3",
            "filename": "text_encoders/qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors",
            "local_path": "models/text_encoders/qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors",
            "size": "14.61 GB",
            "size_bytes": 15687142551,
            "sha256": "35a88d51044231fe332301d7a62aa81e3f2cba62febeb446e2c1e3e0ef76f2c6",
        },
        {
            "name": "MiniMax H3 Video VAE FP16",
            "repo": "Comfy-Org/MiniMax-H3",
            "filename": "vae/minimax_h3_video_vae_fp16.safetensors",
            "local_path": "models/vae/minimax_h3_video_vae_fp16.safetensors",
            "size": "4.85 GB",
            "size_bytes": 5207808496,
            "sha256": "7c1f131492e7eddacaac9069a61b81bdd39de5cc96561e677c5eab1cdce5e522",
        },
        {
            "name": "MiniMax H3 Audio VAE FP32",
            "repo": "Comfy-Org/MiniMax-H3",
            "filename": "vae/minimax_h3_audio_vae_fp32.safetensors",
            "local_path": "models/vae/minimax_h3_audio_vae_fp32.safetensors",
            "size": "577 MB",
            "size_bytes": 605254808,
            "sha256": "8e505d95dd1561d47abd43d4238fd40d9bb1ae9e147ed0a4cba778d76ae4db48",
        },
        {
            # Ollin's official TAEH3 weights, pinned to the commit that added
            # them. Used only to encode reference videos; output decoding and
            # image references stay on MiniMax's full video VAE.
            "name": "TAEH3 MiniMax H3 Approximate Video Encoder",
            "url": "https://raw.githubusercontent.com/madebyollin/taehv/62f7591f59dfbb4c3c02b7a621d180a9eeaba26c/safetensors/taeh3.safetensors",
            "local_path": "models/vae_approx/taeh3.safetensors",
            "size": "21.66 MB",
            "size_bytes": 22709752,
            "sha256": "4fd022bfcab08772fe0536b17ea1a3bbb5625be11e397868d1c5d891863d4c13",
        },
        {
            # Official full-rank ComfyUI BF16 release of LightX2V's v1.0
            # 4-step 768p distillation LoRA. This checkpoint is distilled at
            # the native 1344x768 Turbo output size and requires 6/3 video and
            # audio sigma shifts; the 544p 8-step LoRA it replaces was being
            # driven above its training resolution.
            "name": "MiniMax H3 LightX2V FL2V Turbo 4-Step 768p LoRA v1.0",
            "repo": "lightx2v/Minimax-h3-Turbo",
            "revision": "56961dfe1e808ff02cbda58e61157141bff3938d",
            "filename": "minimax_h3_fl2v_turbo_4step_v1.0_768p_comfyui_bf16.safetensors",
            "local_path": "models/loras/minimax_h3_fl2v_turbo_4step_v1.0_768p_comfyui_bf16.safetensors",
            "size": "1.82 GiB",
            "size_bytes": 1956192992,
            "sha256": "c396a9a06f58399e9df9754b18299818d84a2ddd371724ba48fe4a41221437dc",
        },
        {
            # Dedicated Ref2VA/R2V v0.1 Turbo LoRA. Keep this separate from
            # the FL2VA LoRA: the target transformer checkpoint and tensors differ.
            "name": "MiniMax H3 LightX2V Ref2VA Turbo 4-Step LoRA v0.1",
            "repo": "lightx2v/Minimax-h3-Turbo",
            "revision": "fca60accbee65193a4f6aeeb3fb9d87fd62d6b99",
            "filename": "minimax_h3_ref2v_turbo_4step_v0.1_comfyui_bf16.safetensors",
            "local_path": "models/loras/minimax_h3_ref2v_turbo_4step_v0.1_comfyui_bf16.safetensors",
            "size": "1.82 GiB",
            "size_bytes": 1956193000,
            "sha256": "5b9ab5ade15d0775676d01a907268a69a1468dc6033b3b0d3ded5502f3ebb84c",
        },
    ],
    # User-attachable MiniMax H3 LoRAs, shared by every H3 mode. Kept as its own
    # target so a worker or dev box can seed just the LoRAs without re-downloading
    # the 19.5 GB transformers. Per-LoRA usable ranges live in sogni-api
    # comfy-lora-catalog.json ("ui" block); production workers fetch these from our
    # CDN at job time via the API LoRA config, not from here.
    "minimax-h3-loras": [
        {
            # fal's Realism People LoRA: rank 32, 1500 steps, 176 live-action
            # people clips at the high-resolution bucket. Patches only
            # blocks.*.attn.{qkv_proj,out_proj} (104 modules), which both the
            # fl2va and ref2va checkpoints carry, so one file covers t2v, i2v,
            # flf2v and r2v. Trigger word: r34l1sm.
            "name": "MiniMax H3 Realism People LoRA (fal)",
            "repo": "fal/MiniMax-H3-Realism-People-LoRA",
            "revision": "039cc8579d7aa357a882d7f4111b25da4f72dccc",
            "filename": "h3-realism-people-t2v-i2v-r2v.safetensors",
            "local_path": "models/loras/h3-realism-people-t2v-i2v-r2v.safetensors",
            "size": "125 MiB",
            "size_bytes": 131229656,
            "sha256": "acc529601d2da117fb81179e76c56e488a3beab1171659d305f04fa3655b787e",
        },
        {
            # MisticRain69's H3 V1 attention-only Video-Behavior/Video-
            # Reasoning adapter. The author documents T2V and I2V; do not
            # expose it on FLF2V or Ref2VA/R2V until those modes are validated.
            # Civitai requires an authenticated download for this version, so
            # use the byte-identical public mirror pinned below.
            "name": "MiniMax H3 VBVR Video Reasoning LoRA V1",
            "repo": "lynaNSFW/MMh3_VBVR",
            "revision": "e04074b1b447b11dce36c7c69bcde1d26c903321",
            "filename": "VBVR_H3_attn_only.safetensors",
            "local_path": "models/loras/VBVR_H3_attn_only.safetensors",
            "size": "31.31 MiB",
            "size_bytes": 32826752,
            "sha256": "372597997f646301dea204bf00e899b0f470254d7b9ac345e7b7417cc2140b34",
        },
        {
            # alcaitiff's V4 H3 mature-content adapter. The published artifact
            # is FP32; this is our canonical pinned BF16 cast, with all 104 alpha
            # tensors retained as FP32 scale metadata. The author documents
            # T2V, I2V and FLF2V, but not Ref2VA/R2V.
            "name": "MiniMax H3 Mystic XXX LoRA V4 (BF16)",
            "url": "https://cdn.sogni.ai/ComfyUI/models/loras/MysticXXX_MMH3-V4-bf16.safetensors",
            "filename": "MysticXXX_MMH3-V4-bf16.safetensors",
            "local_path": "models/loras/MysticXXX_MMH3-V4-bf16.safetensors",
            "size": "73.97 MiB",
            "size_bytes": 77565792,
            "sha256": "27f06130a05710981b3c790252b8c55aa5f92bd2f5df8657eadd437bdf30044d",
        },
    ],
    # LTX-2 shared models (VAE, text encoder, and embeddings connectors)
    # NOTE: The original ltx-video-2b-v0.9.1.safetensors VAE was INCORRECT for LTX-2.
    # The correct VAE is LTX2_video_vae_bf16.safetensors from Kijai's repo.
    # See: https://huggingface.co/Kijai/LTXV2_comfy/tree/main/VAE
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
            "name": "LTX-2.3 PrunaVAED",
            "repo": "Kijai/LTX2.3_comfy",
            "filename": "vae/pruna_ltx2.3_vae_comfy_bf16.safetensors",
            "local_path": "models/vae/pruna_ltx2.3_vae_comfy_bf16.safetensors",
            "size": "1.33 GB",
            "size_bytes": 1327910922,
            "sha256": "04690af9832b1fa1ec9bd2118e5870b858fbc526998b41cfec9b0017d309edfc",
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
    "ltx23-10eros": [
        # 10Eros v1.4 (uncensored i2v finetune). Full checkpoint carries DiT + video/audio
        # VAEs + text projection; only the Gemma TE loads from a separate file.
        {
            "name": "LTX-2.3 10Eros v1.4 Checkpoint (fp8mixed learned)",
            "repo": "TenStrip/LTX2.3-10Eros",
            "filename": "10Eros_v1.4_fp8mixed_learned.safetensors",
            "local_path": "models/checkpoints/10Eros_v1.4_fp8mixed_learned.safetensors",
            "size": "27.2 GB",
            "size_bytes": 29161843630,
            "sha256": "54bcb40427ff1a3e54cfa6087df765b617bee238d58aa49947c517a727722ad2",
        },
        {
            "name": "10Eros Abliterated Gemma-3-12B Text Encoder (fp8mixed)",
            "repo": "TenStrip/LTX2.3-10Eros",
            "filename": "text_encoders/gemma-3-12b-it-ablit-norms-biproj-fp8mixed.safetensors",
            "local_path": "models/text_encoders/gemma-3-12b-it-ablit-norms-biproj-fp8mixed.safetensors",
            "size": "11.9 GB",
            "size_bytes": 12778566778,
            "sha256": "0d76ceae7c1e8cb87dc88c29f37f171819e3bda0d605f196cd5daa1d3cdfd008",
        },
        {
            "name": "LTX-2.3 DMD Distillation LoRA (reshaped r256)",
            "repo": "TenStrip/LTX2.3_DMD_Lora",
            "filename": "LTX2.3_DMD_reshaped_r256.safetensors",
            "local_path": "models/loras/LTX2.3_DMD_reshaped_r256.safetensors",
            "size": "5.1 GB",
            "size_bytes": 5095405082,
            "sha256": "4543ac32e5a3d1b28dac62a956987cced24311a54710d6e175f6fd607a59c46d",
        },
        {
            # Same file as in ltx23-shared (embeddings connector for LTXAVTextEncoderLoader);
            # duplicated here so --workflow ltx23-10eros is self-contained without pulling
            # the stock Gemma fp4 + standalone VAEs from ltx23-shared.
            "name": "LTX-2.3 Text Projection",
            "repo": "Kijai/LTX2.3_comfy",
            "filename": "text_encoders/ltx-2.3_text_projection_bf16.safetensors",
            "local_path": "models/text_encoders/ltx-2.3_text_projection_bf16.safetensors",
            "size": "2.31 GB",
            "size_bytes": 2480000000,
        },
        {
            # Keep 10Eros self-contained while using the faster standalone video decoder.
            "name": "LTX-2.3 PrunaVAED",
            "repo": "Kijai/LTX2.3_comfy",
            "filename": "vae/pruna_ltx2.3_vae_comfy_bf16.safetensors",
            "local_path": "models/vae/pruna_ltx2.3_vae_comfy_bf16.safetensors",
            "size": "1.33 GB",
            "size_bytes": 1327910922,
            "sha256": "04690af9832b1fa1ec9bd2118e5870b858fbc526998b41cfec9b0017d309edfc",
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
    # ==========================================================================
    # LTX-2.5 22B VIDEO + AUDIO
    # Official Lightricks ComfyUI weights are license-gated. The pinned revision
    # and author-provided filenames are part of the deployment contract. Sizes
    # and SHA-256 digests are pinned to the authenticated official LFS objects.
    # ==========================================================================
    "ltx25-shared": [
        {
            "name": "LTX-2.5 Text Encoder (Gemma 4 12B with projection, INT8 convrot)",
            "repo": "Lightricks/LTX-2.5",
            "revision": "28dac7acdc1f78a70e98687db261a949754f8941",
            "filename": "text_encoders/gemma4-12b-with-proj-ltx-2.5-comfy-int8-convrot.safetensors",
            "local_path": "models/text_encoders/gemma4-12b-with-proj-ltx-2.5-comfy-int8-convrot.safetensors",
            "size": "15.37 GB",
            "size_bytes": 15372971786,
            "sha256": "09a89e084de1a149c3de60cfe9dfd3e5161967eb09eea39e806fcdeffdd568de",
        },
        {
            "name": "LTX-2.5 Video VAE (BF16)",
            "repo": "Lightricks/LTX-2.5",
            "revision": "28dac7acdc1f78a70e98687db261a949754f8941",
            "filename": "vae/ltx-2.5-video-vae-bf16.safetensors",
            "local_path": "models/vae/ltx-2.5-video-vae-bf16.safetensors",
            "size": "1.47 GB",
            "size_bytes": 1472223346,
            "sha256": "847e14ca7f3355debca0cea4eaa24ac0fbcdf0061da054ac89ca638a869ddba3",
        },
        {
            "name": "LTX-2.5 Audio VAE (BF16)",
            "repo": "Lightricks/LTX-2.5",
            "revision": "28dac7acdc1f78a70e98687db261a949754f8941",
            "filename": "vae/ltx-2.5-audio-vae-bf16.safetensors",
            "local_path": "models/vae/ltx-2.5-audio-vae-bf16.safetensors",
            "size": "364.87 MB",
            "size_bytes": 364866540,
            "sha256": "c52733d37f6a7fb7949c3dc0fb468c6cb2169e4d836983a73babb9f0d54837a5",
        },
    ],
    "ltx25-distilled": [
        {
            "name": "LTX-2.5 22B Distilled Transformer (INT8 convrot)",
            "repo": "Lightricks/LTX-2.5",
            "revision": "28dac7acdc1f78a70e98687db261a949754f8941",
            "filename": "diffusion_models/ltx-2.5-22b-distilled-transformer-comfy-int8-convrot.safetensors",
            "local_path": "models/diffusion_models/ltx-2.5-22b-distilled-transformer-comfy-int8-convrot.safetensors",
            "size": "21.50 GB",
            "size_bytes": 21504034224,
            "sha256": "c4279eeff115cbeaca494bd2183e7d768c38fe85a184dc6afbb7159157c44334",
        },
    ],
    "ltx25-dev": [
        {
            "name": "LTX-2.5 22B Dev Transformer (INT8 convrot)",
            "repo": "Lightricks/LTX-2.5",
            "revision": "28dac7acdc1f78a70e98687db261a949754f8941",
            "filename": "diffusion_models/ltx-2.5-22b-dev-transformer-comfy-int8-convrot.safetensors",
            "local_path": "models/diffusion_models/ltx-2.5-22b-dev-transformer-comfy-int8-convrot.safetensors",
            "size": "21.50 GB",
            "size_bytes": 21504034224,
            "sha256": "2edbdb4465cd6c3b532cd67a31ddb38a63e97dcad20be3729675e2a4e8caf92b",
        },
    ],
    "ltx25-distilled-lora": [
        {
            "name": "LTX-2.5 22B Official Distilled LoRA (Stage 2)",
            "repo": "Lightricks/LTX-2.5",
            "revision": "28dac7acdc1f78a70e98687db261a949754f8941",
            "filename": "loras/ltx-2.5-22b-distilled-lora-450-bf16.safetensors",
            "local_path": "models/loras/ltx-2.5-22b-distilled-lora-450-bf16.safetensors",
            "size": "8.90 GB",
            "size_bytes": 8899889568,
            "sha256": "86370bbf79a9eb4edaa158907e2b48a5188fe4c5dc8ce30c7eb8f2f131a9bbf5",
        },
    ],
    "ltx25-upscaler": [
        {
            "name": "LTX-2.5 Latent Spatial Upscaler x2 (BF16 1.0)",
            "repo": "Lightricks/LTX-2.5",
            "revision": "28dac7acdc1f78a70e98687db261a949754f8941",
            "filename": "latent_upscale_models/ltx-2.5-latent-spatial-upscaler-x2-bf16-1.0.safetensors",
            "local_path": "models/latent_upscale_models/ltx-2.5-latent-spatial-upscaler-x2-bf16-1.0.safetensors",
            "size": "995.78 MB",
            "size_bytes": 995778752,
            "sha256": "eb5a71fe4068ee87ccdb1c3aa635e547ca76bd2d30ae20ae889f2c325c0677e8",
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
    "ltx23-ic-lora-outpaint": [
        {
            # Official Lightricks In/Outpainting IC-LoRA (replaces the community
            # oumoumad outpaint LoRA). Does BOTH inpaint and outpaint. Repo is
            # GATED on HF — requires accepting the LTX-2-community-license and an
            # authorized token; once synced to R2 the workers pull from CDN.
            "name": "LTX-2.3 IC-LoRA In/Outpainting (official: inpaint + outpaint)",
            "repo": "Lightricks/LTX-2.3-22b-IC-LoRA-In-Outpainting",
            "filename": "ltx-2.3-22b-ic-lora-in-outpainting-0.9.safetensors",
            "local_path": "models/loras/ltx-2.3-22b-ic-lora-in-outpainting-0.9.safetensors",
            "size": "1.31 GB",
            "size_bytes": 1308778338,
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
    # ACE-Step 1.5 XL SFT DiT - 4B DiT, CFG support, 50-step generation
    # DiT: https://huggingface.co/Comfy-Org/ace_step_1.5_ComfyUI_files
    # Official template: https://github.com/Comfy-Org/workflow_templates/blob/main/templates/audio_ace_step1_5_xl_sft.json
    "ace-step-1.5-xl-sft": [
        {
            "name": "ACE-Step 1.5 XL SFT DiT (BF16 Diffusion Model)",
            "repo": "Comfy-Org/ace_step_1.5_ComfyUI_files",
            "filename": "split_files/diffusion_models/acestep_v1.5_xl_sft_bf16.safetensors",
            "local_path": "models/diffusion_models/acestep_v1.5_xl_sft_bf16.safetensors",
            "size": "9.97 GB",
            "size_bytes": 9974719930,
            "sha256": "3c05ae268353b3540fb1fd7db4fd77ffbda9802ec641b624e15648e030ecf3ce",
        },
    ],
    # ACE-Step 1.5 XL Turbo DiT - 4B DiT, distilled 8-step generation, no CFG support
    # DiT: https://huggingface.co/Comfy-Org/ace_step_1.5_ComfyUI_files
    # Official template: https://github.com/Comfy-Org/workflow_templates/blob/main/templates/audio_ace_step1_5_xl_turbo.json
    "ace-step-1.5-xl-turbo": [
        {
            "name": "ACE-Step 1.5 XL Turbo DiT (BF16 Diffusion Model)",
            "repo": "Comfy-Org/ace_step_1.5_ComfyUI_files",
            "filename": "split_files/diffusion_models/acestep_v1.5_xl_turbo_bf16.safetensors",
            "local_path": "models/diffusion_models/acestep_v1.5_xl_turbo_bf16.safetensors",
            "size": "9.97 GB",
            "size_bytes": 9974719892,
            "sha256": "86a1afb0a1f711f0e3304ff65d874df3ae6783db683dcf982513fb9b6d14ae71",
        },
    ],
    # MiniMax Music 3 - hierarchical AR music model (8B planner + RVQ depth decoder
    # + 2.4B flow-matching DiT + Flow-VAE "DAV" decoder), 32kHz stereo, up to 5 min.
    # Files: https://huggingface.co/Comfy-Org/MiniMax-Music-3
    # Official template: https://github.com/Comfy-Org/workflow_templates/blob/main/templates/audio_minimax_music_3.json
    # Workflow template: workflows/audio/minimax_music3_t2a.json
    "minimax-music3": [
        {
            "name": "MiniMax Music 3 DiT (FP16 Diffusion Model)",
            "repo": "Comfy-Org/MiniMax-Music-3",
            "filename": "diffusion_models/minimax_music3_dit_fp16.safetensors",
            "local_path": "models/diffusion_models/minimax_music3_dit_fp16.safetensors",
            "size": "4.91 GB",
            "size_bytes": 4914197682,
            "sha256": "45494a2b6b69af115902ff28eaf54118d19067aa54da01000f3e3efce7ba0e34",
        },
        {
            "name": "MiniMax Music 3 Text Encoder (Pruned INT8 ConvRot - 8B planner + RVQ decoder)",
            "repo": "Comfy-Org/MiniMax-Music-3",
            "filename": "text_encoders/minimax_music3_text_encoder_pruned_int8_convrot.safetensors",
            "local_path": "models/text_encoders/minimax_music3_text_encoder_pruned_int8_convrot.safetensors",
            "size": "9.20 GB",
            "size_bytes": 9196611886,
            "sha256": "010b7416d2336a08c711bc22ee65849c9623069ddb7d89bec011a75699e52014",
        },
        {
            "name": "MiniMax Music 3 DAV (Flow-VAE Audio Decoder)",
            "repo": "Comfy-Org/MiniMax-Music-3",
            "filename": "vae/minimax_music3_dav.safetensors",
            "local_path": "models/vae/minimax_music3_dav.safetensors",
            "size": "217 MB",
            "size_bytes": 216696128,
            "sha256": "2a32155b769be01445fcc2a8663b910fc9e1751e18dc1c3ec528064512d9ef0c",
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
    "minimax-h3": ["minimax-h3"],
    # User-attachable H3 LoRAs, independent of the base checkpoints.
    "minimax-h3-loras": ["minimax-h3-loras"],
    # Video workflows (LTX-2.3 22B)
    "ltx23": ["ltx23-shared", "ltx23", "ltx23-upscaler"],
    "ltx23-a2v": ["ltx23-shared", "ltx23", "ltx23-upscaler"],
    "ltx23-ia2v": ["ltx23-shared", "ltx23", "ltx23-upscaler"],
    "ltx23-v2v": [
        "ltx23-shared",
        "ltx23",
        "ltx23-upscaler",
        "ltx23-ic-lora-union",
        "ltx23-ic-lora-outpaint",
        "ltx-control-aux",
    ],
    "ltx23-id-lora": ["ltx23-shared", "ltx23", "ltx23-upscaler", "ltx23-id-lora"],
    "ltx23-all": [
        "ltx23-shared",
        "ltx23",
        "ltx23-upscaler",
        "ltx23-id-lora",
        "ltx23-ic-lora-union",
        "ltx23-ic-lora-outpaint",
        "ltx-control-aux",
    ],
    # Video workflow (LTX-2.3 10Eros v1.4 - uncensored i2v finetune, 32GB+ VRAM)
    "ltx23-10eros": ["ltx23-10eros", "ltx23-upscaler"],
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
        "ltx23-ic-lora-outpaint",
        "ltx-control-aux",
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
        "ltx23-ic-lora-outpaint",
        "ltx-control-aux",
    ],
    # Video workflows (LTX-2.5 22B official INT8 convrot weights)
    "ltx25": ["ltx25-shared", "ltx25-distilled", "ltx25-upscaler"],
    "ltx25-a2v": ["ltx25-shared", "ltx25-distilled", "ltx25-upscaler"],
    "ltx25-ia2v": ["ltx25-shared", "ltx25-distilled", "ltx25-upscaler"],
    "ltx25-v2v": [
        "ltx25-shared",
        "ltx25-distilled",
        "ltx25-upscaler",
        "ltx23-ic-lora-union",
        "ltx23-ic-lora-outpaint",
        "ltx-control-aux",
    ],
    "ltx25-all": [
        "ltx25-shared",
        "ltx25-distilled",
        "ltx25-upscaler",
        "ltx23-ic-lora-union",
        "ltx23-ic-lora-outpaint",
        "ltx-control-aux",
    ],
    # The dev base uses Lightricks' official distilled LoRA only for Stage 2.
    "ltx25-dev": [
        "ltx25-shared",
        "ltx25-dev",
        "ltx25-distilled-lora",
        "ltx25-upscaler",
    ],
    "ltx25-dev-a2v": [
        "ltx25-shared",
        "ltx25-dev",
        "ltx25-distilled-lora",
        "ltx25-upscaler",
    ],
    "ltx25-dev-ia2v": [
        "ltx25-shared",
        "ltx25-dev",
        "ltx25-distilled-lora",
        "ltx25-upscaler",
    ],
    "ltx25-dev-v2v": [
        "ltx25-shared",
        "ltx25-dev",
        "ltx25-distilled-lora",
        "ltx25-upscaler",
        "ltx23-ic-lora-union",
        "ltx-control-aux",
    ],
    "ltx25-dev-all": [
        "ltx25-shared",
        "ltx25-dev",
        "ltx25-distilled-lora",
        "ltx25-upscaler",
        "ltx23-ic-lora-union",
        "ltx-control-aux",
    ],
    # Image workflows
    "z-image-turbo": ["z-image-turbo"],
    "z-image": ["z-image-shared", "z-image"],  # Shares text encoder and VAE with turbo
    "krea2-turbo": [
        "krea2-turbo"
    ],  # Self-contained: diffusion + Qwen3-VL-4B encoder + Qwen-Image VAE
    "krea2-identity-edit": [
        "krea2-turbo",
        "krea2-identity-edit",
    ],
    "sogni-krea2-identity-edit-v0-3-alpha": [
        "krea2-turbo",
        "sogni-krea2-identity-edit-v0-3-alpha",
    ],
    # User-attachable slider LoRAs, shared by all four Krea 2 workflows. Kept as
    # its own target so a worker/dev box can seed just the LoRAs without
    # re-downloading the 12 GB base checkpoints.
    "krea2-loras": ["krea2-loras"],
    "dark-beast-z-image-turbo": [
        "z-image-shared",
        "dark-beast-z-image-turbo",
    ],
    "dark-beast-krea2": [
        "dark-beast-krea2",
    ],
    "dark-beast-krea2-identity-edit": [
        "dark-beast-krea2",
        "krea2-identity-edit",
    ],
    "one-obsession-v22": ["one-obsession-v22"],
    "chroma1-hd": ["chroma-shared", "chroma1-hd"],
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
    "minimax-music3": ["minimax-music3"],
    "ace-step-1.5": ["ace-step-1.5-shared", "ace-step-1.5"],
    "ace-step-1.5-turbo": ["ace-step-1.5-shared", "ace-step-1.5-turbo"],
    "ace-step-1.5-xl-sft": ["ace-step-1.5-shared", "ace-step-1.5-xl-sft"],
    "ace-step-1.5-xl-turbo": [
        "ace-step-1.5-shared",
        "ace-step-1.5-xl-turbo",
    ],
    "ace-step-1.5-xl": [
        "ace-step-1.5-shared",
        "ace-step-1.5-xl-sft",
        "ace-step-1.5-xl-turbo",
    ],
    # Aggregate workflows
    "all-video": [
        "shared",
        "t2v",
        "i2v",
        "s2v",
        "animate",
        "dwpose",
        "ltx23-shared",
        "ltx23",
        "ltx23-upscaler",
        "ltx23-dev",
        "ltx23-distilled-lora",
        "ltx23-ic-lora-union",
        "ltx23-ic-lora-outpaint",
        "ltx-control-aux",
        "ltx25-shared",
        "ltx25-distilled",
        "ltx25-dev",
        "ltx25-distilled-lora",
        "ltx25-upscaler",
    ],
    "all-image": [
        "z-image-turbo",
        "z-image-shared",
        "z-image",
        "krea2-turbo",
        "krea2-identity-edit",
        "sogni-krea2-identity-edit-v0-3-alpha",
        "krea2-shared",
        "krea2-loras",
        "dark-beast-z-image-turbo",
        "dark-beast-krea2",
        "dark-beast-krea2-identity-edit",
        "one-obsession-v22",
        "chroma-shared",
        "chroma1-hd",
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
        "ace-step-1.5-xl-sft",
        "ace-step-1.5-xl-turbo",
        "minimax-music3",
    ],
    "all": [
        "shared",
        "t2v",
        "i2v",
        "s2v",
        "animate",
        "dwpose",
        "ltx23-shared",
        "ltx23",
        "ltx23-upscaler",
        "ltx23-dev",
        "ltx23-distilled-lora",
        "ltx23-ic-lora-union",
        "ltx23-ic-lora-outpaint",
        "ltx-control-aux",
        "ltx25-shared",
        "ltx25-distilled",
        "ltx25-dev",
        "ltx25-distilled-lora",
        "ltx25-upscaler",
        "z-image-turbo",
        "z-image-shared",
        "z-image",
        "krea2-turbo",
        "krea2-identity-edit",
        "sogni-krea2-identity-edit-v0-3-alpha",
        "krea2-shared",
        "krea2-loras",
        "dark-beast-z-image-turbo",
        "dark-beast-krea2",
        "dark-beast-krea2-identity-edit",
        "one-obsession-v22",
        "chroma-shared",
        "chroma1-hd",
        "qwen-image-edit-shared",
        "qwen-image-2512",
        "qwen-image-2512-lightning",
        "qwen-image-edit-2511",
        "qwen-image-edit-2511-loras",
        "ace-step-1.5-shared",
        "ace-step-1.5",
        "ace-step-1.5-turbo",
        "ace-step-1.5-xl-sft",
        "ace-step-1.5-xl-turbo",
        "minimax-music3",
    ],
}

# Workflows that should be auto-downloaded on all workers
AUTO_DOWNLOAD_WORKFLOWS = ["z-image-turbo"]

# Workflows that require explicit opt-in or sufficient VRAM
VRAM_GATED_WORKFLOWS = [
    "ltx23",
    "ltx23-all",
    "ltx23-dev",
    "ltx23-dev-all",
    "ltx23-10eros",
    "ltx25",
    "ltx25-a2v",
    "ltx25-ia2v",
    "ltx25-v2v",
    "ltx25-all",
    "ltx25-dev",
    "ltx25-dev-a2v",
    "ltx25-dev-ia2v",
    "ltx25-dev-v2v",
    "ltx25-dev-all",
    "minimax-h3",
    "minimax-h3-loras",
    "ace-step-1.5-xl",
    "ace-step-1.5-xl-sft",
    "ace-step-1.5-xl-turbo",
    "minimax-music3",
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


def _url_with_civitai_token(url: str) -> Tuple[str, Optional[str]]:
    """Attach CIVITAI_API_TOKEN to Civitai URLs without storing it in config."""
    token = os.environ.get("CIVITAI_API_TOKEN")
    if not token or "civitai." not in url:
        return url, token

    parsed = urlparse(url)
    query = dict(parse_qsl(parsed.query, keep_blank_values=True))
    query.setdefault("token", token)
    return urlunparse(parsed._replace(query=urlencode(query))), token


def verify_declared_sha256(model: Dict, path: Path) -> bool:
    """Verify a downloaded or existing file whenever its model entry declares a SHA-256."""
    expected = model.get("sha256")
    if not expected:
        return True

    digest = hashlib.sha256()
    with path.open("rb") as model_file:
        for chunk in iter(lambda: model_file.read(8 * 1024 * 1024), b""):
            digest.update(chunk)
    actual = digest.hexdigest()
    if actual.lower() != str(expected).lower():
        print(f"    SHA-256 mismatch for {path}: expected {expected}, got {actual}")
        return False
    return True


def download_http_model(model: Dict, local_path: Path) -> bool:
    """Download a model from an HTTP URL, supporting authenticated Civitai URLs."""
    url, token = _url_with_civitai_token(model["url"])
    temp_path = local_path.with_suffix(local_path.suffix + ".part")

    headers = {
        "User-Agent": "Sogni-ComfyUI-model-downloader/1.0",
    }
    if token and "civitai." in model["url"]:
        headers["Authorization"] = f"Bearer {token}"

    request = Request(url, headers=headers)
    try:
        with urlopen(request, timeout=60) as response:
            expected = int(response.headers.get("Content-Length") or 0)
            downloaded = 0
            next_progress = 1024 * 1024 * 1024
            with temp_path.open("wb") as out:
                while True:
                    chunk = response.read(8 * 1024 * 1024)
                    if not chunk:
                        break
                    out.write(chunk)
                    downloaded += len(chunk)
                    if downloaded >= next_progress:
                        if expected:
                            pct = downloaded / expected * 100
                            print(
                                f"    ... {downloaded / (1024**3):.1f} GiB / {expected / (1024**3):.1f} GiB ({pct:.0f}%)"
                            )
                        else:
                            print(f"    ... {downloaded / (1024**3):.1f} GiB")
                        next_progress += 1024 * 1024 * 1024

        if not verify_declared_sha256(model, temp_path):
            raise ValueError("downloaded file failed SHA-256 verification")

        os.replace(temp_path, local_path)
        return True
    except HTTPError as e:
        if e.code == 401 and "civitai." in model["url"] and not token:
            print("    Civitai returned 401. Set CIVITAI_API_TOKEN and retry.")
        else:
            print(f"    HTTP error {e.code}: {e.reason}")
    except (URLError, TimeoutError, OSError, ValueError) as e:
        print(f"    Download error: {e}")

    if temp_path.exists():
        temp_path.unlink()
    return False


def download_model(model: Dict, base_dir: Path, force: bool = False) -> bool:
    """Download a single model."""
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
        if verify_declared_sha256(model, local_path):
            print(f"  ✓ {model['name']} already exists and is verified, skipping")
            return True
        print(f"  ✗ Existing {model['name']} failed verification; rerun with --force")
        return False

    # Create parent directory
    local_path.parent.mkdir(parents=True, exist_ok=True)

    print(f"  ↓ Downloading {model['name']} ({model['size']})...")
    if "url" in model:
        print(f"    From: {model['url']}")
        try:
            if download_http_model(model, local_path):
                print(f"  ✓ {model['name']} downloaded successfully")
                return True
            print(f"  ✗ Failed to download {model['name']}")
            return False
        except Exception as e:
            print(f"  ✗ Failed to download {model['name']}: {e}")
            return False

    if not HF_AVAILABLE:
        print("  ✗ huggingface_hub package not installed.")
        print("    Install with: pip install huggingface_hub")
        return False

    print(f"    From: {model['repo']}/{model['filename']}")

    try:
        # Download into a same-filesystem temporary directory, verify there, then
        # atomically replace the requested destination. A hash mismatch therefore
        # cannot poison the final path or be silently reused on the next attempt.
        with tempfile.TemporaryDirectory(
            prefix=f".{local_path.name}.", dir=local_path.parent
        ) as download_dir:
            downloaded_path = hf_hub_download(
                repo_id=model["repo"],
                filename=model["filename"],
                revision=model.get("revision"),
                local_dir=download_dir,
                local_dir_use_symlinks=False,
                force_download=force,
            )
            downloaded = Path(downloaded_path)
            if not verify_declared_sha256(model, downloaded):
                print(f"  ✗ Downloaded {model['name']} failed verification")
                return False
            os.replace(downloaded, local_path)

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
    python scripts/download_models.py --workflow z-image-turbo  # Z-Image Turbo models
    python scripts/download_models.py --workflow krea2-identity-edit  # Krea 2 Identity Edit v1.2
    python scripts/download_models.py --workflow chroma1-hd     # Chroma1-HD final release
    python scripts/download_models.py --workflow dark-beast-z-image-turbo  # Dark Beast Z-Image Turbo v9
    python scripts/download_models.py --workflow dark-beast-krea2          # Dark Beast KREA 2 黑兽
    python scripts/download_models.py --workflow one-obsession-v22         # One Obsession v22
    python scripts/download_models.py --workflow qwen-image-2512       # Qwen Image 2512 (t2i)
    python scripts/download_models.py --workflow qwen-image-2512-all   # With Lightning LoRA
    python scripts/download_models.py --workflow qwen-image-edit-2511  # Qwen Image Edit 2511
    python scripts/download_models.py --workflow qwen-image-edit-2511-all  # With all LoRAs
    python scripts/download_models.py --workflow ace-step-1.5-xl-sft       # ACE-Step XL SFT (24GB+)
    python scripts/download_models.py --workflow ace-step-1.5-xl-turbo     # ACE-Step XL Turbo (24GB+)
    python scripts/download_models.py --workflow minimax-music3            # MiniMax Music 3 (24GB+)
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
