#!/usr/bin/env python3
"""
Download all required models for Wan 2.2 workflows from Hugging Face.

This script downloads all models needed for T2V, I2V, S2V, and Animate modes.
Requires: huggingface_hub package and HF_TOKEN environment variable or login.

Usage:
    # First time setup - login to Hugging Face
    huggingface-cli login

    # Download all models
    python scripts/download_models.py

    # Download specific workflow models only
    python scripts/download_models.py --workflow t2v
    python scripts/download_models.py --workflow i2v
    python scripts/download_models.py --workflow s2v
    python scripts/download_models.py --workflow animate

    # Download to custom directory
    python scripts/download_models.py --models-dir /path/to/models
"""

import argparse
import os
import sys
from pathlib import Path
from typing import List, Dict, Optional

try:
    from huggingface_hub import hf_hub_download, snapshot_download
    HF_AVAILABLE = True
except ImportError:
    HF_AVAILABLE = False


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
}

# Workflow to model group mapping
WORKFLOW_MODELS = {
    "t2v": ["shared", "t2v"],
    "i2v": ["shared", "i2v"],
    "s2v": ["shared", "s2v"],
    "animate": ["shared", "animate", "dwpose"],
    "all": ["shared", "t2v", "i2v", "s2v", "animate", "dwpose"],
}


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


def main():
    parser = argparse.ArgumentParser(
        description="Download Wan 2.2 models from Hugging Face",
        formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog="""
Examples:
    python scripts/download_models.py                    # Download all models
    python scripts/download_models.py --workflow t2v     # T2V models only
    python scripts/download_models.py --workflow animate # Animate models only
    python scripts/download_models.py --list             # List all models
        """
    )
    parser.add_argument(
        "--workflow",
        choices=["all", "t2v", "i2v", "s2v", "animate"],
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
    args = parser.parse_args()

    # Check for huggingface_hub
    if not HF_AVAILABLE:
        print("Error: huggingface_hub package not installed.")
        print("Install with: pip install huggingface_hub")
        return 1

    # Determine base directory
    if args.models_dir:
        base_dir = args.models_dir.resolve()
    else:
        # Default to ComfyUI root (parent of scripts/)
        base_dir = Path(__file__).parent.parent.resolve()

    print(f"ComfyUI directory: {base_dir}")
    print(f"Workflow: {args.workflow}")
    print()

    # Get models for workflow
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
    print(f"\nYou can now run Wan 2.2 {args.workflow.upper()} workflows.")
    return 0


if __name__ == "__main__":
    sys.exit(main())

