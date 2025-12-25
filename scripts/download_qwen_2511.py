"""
Script to download Qwen-Image-Edit-2511 models for ComfyUI

Run this script to download the 2511 models:
  python scripts/download_qwen_2511.py

Models will be downloaded to the correct locations in the models/ folder.
"""

import os
import shutil
from huggingface_hub import hf_hub_download

# Paths
COMFYUI_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DIFFUSION_MODELS_DIR = os.path.join(COMFYUI_ROOT, "models", "diffusion_models")
LORAS_DIR = os.path.join(COMFYUI_ROOT, "models", "loras")

def download_diffusion_model():
    """Download the Qwen-Image-Edit-2511 FP8 mixed precision model (20.5GB)"""
    print("Downloading Qwen-Image-Edit-2511 diffusion model (20.5GB)...")
    print("This may take a while depending on your internet connection.")

    filepath = hf_hub_download(
        repo_id="Comfy-Org/Qwen-Image-Edit_ComfyUI",
        filename="split_files/diffusion_models/qwen_image_edit_2511_fp8mixed.safetensors",
        local_dir=DIFFUSION_MODELS_DIR,
    )

    # Move file to correct location if needed
    expected_path = os.path.join(DIFFUSION_MODELS_DIR, "qwen_image_edit_2511_fp8mixed.safetensors")
    if os.path.exists(filepath) and filepath != expected_path:
        if not os.path.exists(expected_path):
            shutil.move(filepath, expected_path)
            print(f"Moved to: {expected_path}")

    print("Diffusion model download complete!")
    return expected_path

def download_lightning_lora():
    """Download the Qwen-Image-Edit-2511 Lightning LoRA (850MB)"""
    print("Downloading Qwen-Image-Edit-2511 Lightning LoRA (850MB)...")

    filepath = hf_hub_download(
        repo_id="lightx2v/Qwen-Image-Edit-2511-Lightning",
        filename="Qwen-Image-Edit-2511-Lightning-4steps-V1.0-bf16.safetensors",
        local_dir=LORAS_DIR,
    )

    print("Lightning LoRA download complete!")
    return filepath

def main():
    print("=" * 60)
    print("Qwen-Image-Edit-2511 Model Downloader")
    print("=" * 60)
    print()

    # Check if models already exist
    diffusion_path = os.path.join(DIFFUSION_MODELS_DIR, "qwen_image_edit_2511_fp8mixed.safetensors")
    lora_path = os.path.join(LORAS_DIR, "Qwen-Image-Edit-2511-Lightning-4steps-V1.0-bf16.safetensors")

    if os.path.exists(diffusion_path):
        size_gb = os.path.getsize(diffusion_path) / (1024**3)
        print(f"✓ Diffusion model already exists ({size_gb:.2f} GB)")
    else:
        download_diffusion_model()

    print()

    if os.path.exists(lora_path):
        size_mb = os.path.getsize(lora_path) / (1024**2)
        print(f"✓ Lightning LoRA already exists ({size_mb:.0f} MB)")
    else:
        download_lightning_lora()

    print()
    print("=" * 60)
    print("All Qwen-Image-Edit-2511 models are ready!")
    print("=" * 60)

if __name__ == "__main__":
    main()

