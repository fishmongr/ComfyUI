#!/usr/bin/env python3
"""
Download all required models for ComfyUI workflows from Hugging Face.

This script downloads models for:
- Wan 2.2 video workflows (T2V, I2V, S2V, Animate)
- Z-Image Turbo (fast text-to-image, 16GB+ VRAM)
- Flux.2 Dev (high-quality text/image-to-image, 32GB+ VRAM)
- Qwen Image Edit 2511 (image editing, 24GB+ VRAM)

Requires: huggingface_hub package and HF_TOKEN environment variable or login.

Usage:
    # First time setup - login to Hugging Face
    huggingface-cli login

    # Download all models (respects VRAM limits)
    python scripts/download_models.py

    # Download specific workflow models only
    python scripts/download_models.py --workflow t2v
    python scripts/download_models.py --workflow z-image-turbo
    python scripts/download_models.py --workflow flux2-dev
    python scripts/download_models.py --workflow qwen-image-edit-2511
    python scripts/download_models.py --workflow qwen-image-edit-2511-lightx2v

    # Download to custom directory
    python scripts/download_models.py --models-dir /path/to/models

    # Ignore VRAM requirements (force download even if GPU doesn't meet requirements)
    python scripts/download_models.py --workflow flux2-dev --ignore-vram
"""

import argparse
import os
import subprocess
import sys
from pathlib import Path
from typing import List, Dict, Optional, Tuple

try:
    from huggingface_hub import hf_hub_download, snapshot_download
    HF_AVAILABLE = True
except ImportError:
    HF_AVAILABLE = False


# VRAM requirements per workflow (in GB)
# Workflows not listed here use the default minimum of 16GB
WORKFLOW_VRAM_REQUIREMENTS: Dict[str, int] = {
    "flux2-dev": 32,  # Flux.2 Dev requires 32GB+ VRAM (RTX 5090 level)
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
            vram_mb = int(result.stdout.strip().split('\n')[0])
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
            "size": "242 MB"
        },
        {
            "name": "Text Encoder (UMT5-XXL)",
            "repo": "Comfy-Org/Wan_2.2_ComfyUI_repackaged",
            "filename": "split_files/text_encoders/umt5_xxl_fp8_e4m3fn_scaled.safetensors",
            "local_path": "models/text_encoders/umt5_xxl_fp8_e4m3fn_scaled.safetensors",
            "size": "6.27 GB"
        },
    ],

    # T2V models
    "t2v": [
        {
            "name": "T2V High Noise",
            "repo": "Comfy-Org/Wan_2.2_ComfyUI_repackaged",
            "filename": "split_files/diffusion_models/wan2.2_t2v_high_noise_14B_fp8_scaled.safetensors",
            "local_path": "models/diffusion_models/wan2.2_t2v_high_noise_14B_fp8_scaled.safetensors",
            "size": "13.31 GB"
        },
        {
            "name": "T2V Low Noise",
            "repo": "Comfy-Org/Wan_2.2_ComfyUI_repackaged",
            "filename": "split_files/diffusion_models/wan2.2_t2v_low_noise_14B_fp8_scaled.safetensors",
            "local_path": "models/diffusion_models/wan2.2_t2v_low_noise_14B_fp8_scaled.safetensors",
            "size": "13.31 GB"
        },
        {
            "name": "T2V 4-Step Speed LoRA High Noise",
            "repo": "Comfy-Org/Wan_2.2_ComfyUI_repackaged",
            "filename": "split_files/loras/wan2.2_t2v_lightx2v_4steps_lora_v1.1_high_noise.safetensors",
            "local_path": "models/loras/wan2.2_t2v_lightx2v_4steps_lora_v1.1_high_noise.safetensors",
            "size": "1.42 GB"
        },
        {
            "name": "T2V 4-Step Speed LoRA Low Noise",
            "repo": "Comfy-Org/Wan_2.2_ComfyUI_repackaged",
            "filename": "split_files/loras/wan2.2_t2v_lightx2v_4steps_lora_v1.1_low_noise.safetensors",
            "local_path": "models/loras/wan2.2_t2v_lightx2v_4steps_lora_v1.1_low_noise.safetensors",
            "size": "1.42 GB"
        },
    ],

    # I2V models
    "i2v": [
        {
            "name": "I2V High Noise",
            "repo": "Comfy-Org/Wan_2.2_ComfyUI_repackaged",
            "filename": "split_files/diffusion_models/wan2.2_i2v_high_noise_14B_fp8_scaled.safetensors",
            "local_path": "models/diffusion_models/wan2.2_i2v_high_noise_14B_fp8_scaled.safetensors",
            "size": "13.31 GB"
        },
        {
            "name": "I2V Low Noise",
            "repo": "Comfy-Org/Wan_2.2_ComfyUI_repackaged",
            "filename": "split_files/diffusion_models/wan2.2_i2v_low_noise_14B_fp8_scaled.safetensors",
            "local_path": "models/diffusion_models/wan2.2_i2v_low_noise_14B_fp8_scaled.safetensors",
            "size": "13.31 GB"
        },
        {
            "name": "CLIP Vision H",
            "repo": "Comfy-Org/Wan_2.1_ComfyUI_repackaged",
            "filename": "split_files/clip_vision/clip_vision_h.safetensors",
            "local_path": "models/clip_vision/clip_vision_h.safetensors",
            "size": "1.21 GB"
        },
        {
            "name": "I2V 4-Step Speed LoRA High Noise",
            "repo": "Comfy-Org/Wan_2.2_ComfyUI_repackaged",
            "filename": "split_files/loras/wan2.2_i2v_lightx2v_4steps_lora_v1_high_noise.safetensors",
            "local_path": "models/loras/wan2.2_i2v_lightx2v_4steps_lora_v1_high_noise.safetensors",
            "size": "1.42 GB"
        },
        {
            "name": "I2V 4-Step Speed LoRA Low Noise",
            "repo": "Comfy-Org/Wan_2.2_ComfyUI_repackaged",
            "filename": "split_files/loras/wan2.2_i2v_lightx2v_4steps_lora_v1_low_noise.safetensors",
            "local_path": "models/loras/wan2.2_i2v_lightx2v_4steps_lora_v1_low_noise.safetensors",
            "size": "1.42 GB"
        },
    ],

    # S2V models
    "s2v": [
        {
            "name": "S2V",
            "repo": "Comfy-Org/Wan_2.2_ComfyUI_repackaged",
            "filename": "split_files/diffusion_models/wan2.2_s2v_14B_fp8_scaled.safetensors",
            "local_path": "models/diffusion_models/wan2.2_s2v_14B_fp8_scaled.safetensors",
            "size": "15.27 GB"
        },
        {
            "name": "CLIP Vision H",
            "repo": "Comfy-Org/Wan_2.1_ComfyUI_repackaged",
            "filename": "split_files/clip_vision/clip_vision_h.safetensors",
            "local_path": "models/clip_vision/clip_vision_h.safetensors",
            "size": "1.21 GB"
        },
        {
            "name": "S2V 4-Step Speed LoRA",
            "repo": "Comfy-Org/Wan_2.2_ComfyUI_repackaged",
            "filename": "split_files/loras/wan2.2_t2v_lightx2v_4steps_lora_v1.1_high_noise.safetensors",
            "local_path": "models/loras/wan2.2_t2v_lightx2v_4steps_lora_v1.1_high_noise.safetensors",
            "size": "1.42 GB"
        },
        {
            "name": "Audio Encoder (Wav2Vec2)",
            "repo": "Comfy-Org/Wan_2.2_ComfyUI_repackaged",
            "filename": "split_files/audio_encoders/wav2vec2_large_english_fp16.safetensors",
            "local_path": "models/audio_encoders/wav2vec2_large_english_fp16.safetensors",
            "size": "630 MB"
        },
    ],

    # Animate models
    "animate": [
        {
            "name": "Animate 14B (fp8)",
            "repo": "Kijai/WanVideo_comfy_fp8_scaled",
            "filename": "Wan22Animate/Wan2_2-Animate-14B_fp8_e4m3fn_scaled_KJ.safetensors",
            "local_path": "models/diffusion_models/Wan2_2-Animate-14B_fp8_e4m3fn_scaled_KJ.safetensors",
            "size": "18.4 GB"
        },
        {
            "name": "Animate Lightx2v Speed LoRA",
            "repo": "Kijai/WanVideo_comfy",
            "filename": "Lightx2v/lightx2v_I2V_14B_480p_cfg_step_distill_rank64_bf16.safetensors",
            "local_path": "models/loras/lightx2v_I2V_14B_480p_cfg_step_distill_rank64_bf16.safetensors",
            "size": "1.2 GB"
        },
        {
            "name": "Animate Relight LoRA",
            "repo": "Kijai/WanVideo_comfy",
            "filename": "LoRAs/Wan22_relight/WanAnimate_relight_lora_fp16.safetensors",
            "local_path": "models/loras/WanAnimate_relight_lora_fp16.safetensors",
            "size": "600 MB"
        },
        {
            "name": "CLIP Vision H",
            "repo": "Comfy-Org/Wan_2.1_ComfyUI_repackaged",
            "filename": "split_files/clip_vision/clip_vision_h.safetensors",
            "local_path": "models/clip_vision/clip_vision_h.safetensors",
            "size": "1.21 GB"
        },
        {
            "name": "SAM2 Base Plus",
            "repo": "Kijai/sam2-safetensors",
            "filename": "sam2_hiera_base_plus.safetensors",
            "local_path": "models/sam2/sam2_hiera_base_plus.safetensors",
            "size": "308 MB"
        },
    ],

    # DWPose models (for Animate)
    "dwpose": [
        {
            "name": "YOLOX-L",
            "repo": "yzd-v/DWPose",
            "filename": "yolox_l.onnx",
            "local_path": "custom_nodes/comfyui_controlnet_aux/ckpts/yzd-v/DWPose/yolox_l.onnx",
            "size": "207 MB"
        },
        {
            "name": "DWPose TorchScript",
            "repo": "hr16/DWPose-TorchScript-BatchSize5",
            "filename": "dw-ll_ucoco_384_bs5.torchscript.pt",
            "local_path": "custom_nodes/comfyui_controlnet_aux/ckpts/yzd-v/DWPose/dw-ll_ucoco_384_bs5.torchscript.pt",
            "size": "129 MB"
        },
    ],

    # ==========================================================================
    # IMAGE WORKFLOWS
    # ==========================================================================

    # Z-Image Turbo models (fast text-to-image, 16GB+ VRAM)
    "z-image-turbo": [
        {
            "name": "Z-Image Turbo Diffusion Model",
            "repo": "Comfy-Org/z_image_turbo",
            "filename": "split_files/diffusion_models/z_image_turbo_bf16.safetensors",
            "local_path": "models/diffusion_models/z_image_turbo_bf16.safetensors",
            "size": "12.4 GB"
        },
        {
            "name": "Z-Image Turbo Text Encoder (Qwen 3 4B)",
            "repo": "Comfy-Org/z_image_turbo",
            "filename": "split_files/text_encoders/qwen_3_4b.safetensors",
            "local_path": "models/text_encoders/qwen_3_4b.safetensors",
            "size": "9.4 GB"
        },
        {
            "name": "Z-Image Turbo VAE",
            "repo": "Comfy-Org/z_image_turbo",
            "filename": "split_files/vae/ae.safetensors",
            "local_path": "models/vae/ae.safetensors",
            "size": "168 MB"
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
            "sha256": "863a82e4ff950a42a6b0e80bea824828f129eb1a8fbbdbd9e8cb29859127b486"
        },
        {
            "name": "Flux.2 Dev Text Encoder (Mistral 3 Small FP8)",
            "repo": "Comfy-Org/flux2-dev",
            "filename": "split_files/text_encoders/mistral_3_small_flux2_fp8.safetensors",
            "local_path": "models/text_encoders/mistral_3_small_flux2_fp8.safetensors",
            "size": "18 GB",
            "size_bytes": 19327352832,
            "sha256": "e3467b7d912a234fb929cdf215dc08efdb011810b44bc21081c4234cc75b370e"
        },
        {
            "name": "Flux.2 Dev VAE",
            "repo": "Comfy-Org/flux2-dev",
            "filename": "split_files/vae/flux2-vae.safetensors",
            "local_path": "models/vae/flux2-vae.safetensors",
            "size": "336 MB",
            "size_bytes": 352321536,
            "sha256": "d64f3a68e1cc4f9f4e29b6e0da38a0204fe9a49f2d4053f0ec1fa1ca02f9c4b5"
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
            "sha256": None  # TODO: Add SHA256 after download
        },
        {
            "name": "Qwen Image Edit 2511 Lightning 4-Step LoRA",
            "repo": "lightx2v/Qwen-Image-Edit-2511-Lightning",
            "filename": "Qwen-Image-Edit-2511-Lightning-4steps-V1.0-bf16.safetensors",
            "local_path": "models/loras/Qwen-Image-Edit-2511-Lightning-4steps-V1.0-bf16.safetensors",
            "size": "810 MB",
            "size_bytes": 849608296,
            "sha256": None  # TODO: Add SHA256 after download
        },
    ],

    # Qwen Image Edit 2511 LightX2V baked-in Lightning model (single file, no LoRA needed)
    # Day-0 support from LightX2V - uploaded 12/24/2024
    "qwen-image-edit-2511-lightx2v": [
        {
            "name": "Qwen Image Edit 2511 LightX2V Lightning ComfyUI (FP8 E4M3)",
            "repo": "lightx2v/Qwen-Image-Edit-2511-Lightning",
            "filename": "qwen_image_edit_2511_fp8_e4m3fn_scaled_lightning_comfyui.safetensors",
            "local_path": "models/diffusion_models/qwen_image_edit_2511_fp8_e4m3fn_scaled_lightning_comfyui.safetensors",
            "size": "20.4 GB",
            "size_bytes": 21902434368,
            "sha256": None,
            "description": "All-in-one Lightning model with 4-step distillation baked in. No separate LoRA needed."
        },
    ],

    # Shared Qwen Image Edit models (used by 2511 variants)
    "qwen-image-edit-shared": [
        {
            "name": "Qwen Image Edit Text Encoder (Qwen 2.5 VL 7B FP8)",
            "repo": "Comfy-Org/Qwen-Image_ComfyUI",
            "filename": "split_files/text_encoders/qwen_2.5_vl_7b_fp8_scaled.safetensors",
            "local_path": "models/text_encoders/qwen_2.5_vl_7b_fp8_scaled.safetensors",
            "size": "8.74 GB",
            "size_bytes": 9384670680,
            "sha256": "cb5636d852a0ea6a9075ab1bef496c0db7aef13c02350571e388aea959c5c0b4"
        },
        {
            "name": "Qwen Image VAE",
            "repo": "Comfy-Org/Qwen-Image_ComfyUI",
            "filename": "split_files/vae/qwen_image_vae.safetensors",
            "local_path": "models/vae/qwen_image_vae.safetensors",
            "size": "242 MB",
            "size_bytes": 253806246,
            "sha256": "a70580f0213e67967ee9c95f05bb400e8fb08307e017a924bf3441223e023d1f"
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
    # Image workflows
    "z-image-turbo": ["z-image-turbo"],
    "flux2-dev": ["flux2-dev"],
    # Qwen Image Edit 2511
    "qwen-image-edit": ["qwen-image-edit-shared", "qwen-image-edit-2511"],  # Alias for 2511
    "qwen-image-edit-2511": ["qwen-image-edit-shared", "qwen-image-edit-2511"],
    # LightX2V baked-in Lightning model (no LoRA needed, faster inference)
    "qwen-image-edit-2511-lightx2v": ["qwen-image-edit-shared", "qwen-image-edit-2511-lightx2v"],
    "qwen-image-edit-all": ["qwen-image-edit-shared", "qwen-image-edit-2511", "qwen-image-edit-2511-lightx2v"],
    # Aggregate workflows
    "all-video": ["shared", "t2v", "i2v", "s2v", "animate", "dwpose"],
    "all-image": ["z-image-turbo", "flux2-dev", "qwen-image-edit-shared", "qwen-image-edit-2511", "qwen-image-edit-2511-lightx2v"],
    "all": ["shared", "t2v", "i2v", "s2v", "animate", "dwpose", "z-image-turbo", "flux2-dev", "qwen-image-edit-shared", "qwen-image-edit-2511", "qwen-image-edit-2511-lightx2v"],
}

# Workflows that should be auto-downloaded on all workers
AUTO_DOWNLOAD_WORKFLOWS = ["z-image-turbo"]

# Workflows that require explicit opt-in or sufficient VRAM
VRAM_GATED_WORKFLOWS = ["flux2-dev"]


def get_models_for_workflow(workflow: str) -> List[Dict]:
    """Get list of models needed for a specific workflow."""
    if workflow not in WORKFLOW_MODELS:
        raise ValueError(f"Unknown workflow: {workflow}. Choose from: {list(WORKFLOW_MODELS.keys())}")
    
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
    python scripts/download_models.py --workflow t2v            # T2V models only
    python scripts/download_models.py --workflow z-image-turbo  # Z-Image Turbo models
    python scripts/download_models.py --workflow flux2-dev      # Flux.2 Dev (requires 32GB+ VRAM)
    python scripts/download_models.py --workflow qwen-image-edit-2511  # Qwen Image Edit 2511
    python scripts/download_models.py --workflow qwen-image-edit-2511-lightx2v  # LightX2V variant
    python scripts/download_models.py --workflow qwen-image-edit-all   # All Qwen variants
    python scripts/download_models.py --workflow all-video      # All video models
    python scripts/download_models.py --workflow all-image      # All image models
    python scripts/download_models.py --list                    # List all models
    python scripts/download_models.py --check-vram              # Check VRAM and show compatible workflows
    python scripts/download_models.py --ignore-vram             # Download regardless of VRAM
        """
    )
    parser.add_argument(
        "--workflow",
        choices=list(WORKFLOW_MODELS.keys()),
        default="all",
        help="Which workflow's models to download (default: all)"
    )
    parser.add_argument(
        "--models-dir",
        type=Path,
        default=None,
        help="Base directory for models (default: ComfyUI root)"
    )
    parser.add_argument(
        "--force",
        action="store_true",
        help="Re-download even if files exist"
    )
    parser.add_argument(
        "--list",
        action="store_true",
        help="List models without downloading"
    )
    parser.add_argument(
        "--ignore-vram",
        action="store_true",
        help="Ignore VRAM requirements and download anyway"
    )
    parser.add_argument(
        "--check-vram",
        action="store_true",
        help="Check GPU VRAM and show compatible workflows"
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
            print(f"Compatible workflows for your GPU: {', '.join(available) if available else 'none'}")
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
        float(m["size"].replace(" GB", "").replace(" MB", "")) *
        (1024 if "GB" in m["size"] else 1)
        for m in models
    )

    print(f"Models to download: {len(models)}")
    print(f"Total size: ~{total_size/1024:.1f} GB")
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

