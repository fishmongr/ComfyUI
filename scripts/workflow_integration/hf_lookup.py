"""
HuggingFace repository lookup utilities.

Maps known model filenames to their HuggingFace repositories.
"""

from typing import Optional

# Known model filename patterns to HuggingFace repos
# Format: prefix -> (repo_id, path_in_repo_prefix)
KNOWN_REPOS: dict[str, tuple[str, str]] = {
    # ACE-Step 1.5 Turbo model (all-in-one checkpoint from Comfy-Org)
    "ace_step_1.5_turbo_aio": (
        "Comfy-Org/ace_step_1.5_ComfyUI_files",
        "checkpoints/ace_step_1.5_turbo_aio.safetensors",
    ),
    # ACE-Step 1.5 models (split files from Comfy-Org with 4B LM)
    "acestep_v1.5_turbo": (
        "Comfy-Org/ace_step_1.5_ComfyUI_files",
        "split_files/diffusion_models/acestep_v1.5_turbo.safetensors",
    ),
    "qwen_4b_ace15": (
        "Comfy-Org/ace_step_1.5_ComfyUI_files",
        "split_files/text_encoders/qwen_4b_ace15.safetensors",
    ),
    "ace_1.5_vae": (
        "Comfy-Org/ace_step_1.5_ComfyUI_files",
        "split_files/vae/ace_1.5_vae.safetensors",
    ),
    "ace_step_": ("Comfy-Org/ace_step_1.5_ComfyUI_files", "split_files/"),
    "acestep_": ("Comfy-Org/ace_step_1.5_ComfyUI_files", "split_files/"),
    # Z-Image models
    "z_image_turbo": ("Comfy-Org/z_image_turbo", "split_files/diffusion_models/"),
    "z_image_bf16": ("Comfy-Org/z_image", "split_files/diffusion_models/"),
    "z_image_": ("Comfy-Org/z_image", "split_files/"),
    "qwen_3_4b": ("Comfy-Org/z_image_turbo", "split_files/text_encoders/"),
    "ae.safetensors": ("Comfy-Org/z_image_turbo", "split_files/vae/"),
    # Wan 2.2 models
    "wan2.2_": ("Comfy-Org/Wan_2.2_ComfyUI_repackaged", "split_files/"),
    "wan2.1_": ("Comfy-Org/Wan_2.2_ComfyUI_repackaged", "split_files/"),
    "wan_2.1_vae": ("Comfy-Org/Wan_2.2_ComfyUI_repackaged", "split_files/vae/"),
    "umt5_xxl": ("Comfy-Org/Wan_2.2_ComfyUI_repackaged", "split_files/text_encoders/"),
    "clip_vision_h": (
        "Comfy-Org/Wan_2.1_ComfyUI_repackaged",
        "split_files/clip_vision/",
    ),
    # LTX-2 models
    "ltx-2-19b": ("Lightricks/LTX-2", ""),
    "ltx-2-spatial": ("Lightricks/LTX-2", ""),
    "ltx2_": ("Kijai/LTXV2_comfy", ""),
    "LTX2_": ("Kijai/LTXV2_comfy", ""),
    "gemma_3_12B": ("Comfy-Org/ltx-2", "split_files/text_encoders/"),
    # Flux models
    "flux1-": ("black-forest-labs/FLUX.1-schnell", ""),
    "flux2_": ("Comfy-Org/flux2-dev", "split_files/"),
    "mistral_3_small": ("Comfy-Org/flux2-dev", "split_files/text_encoders/"),
    # Qwen Image models
    "qwen_image_": ("Comfy-Org/Qwen-Image_ComfyUI", "split_files/"),
    "qwen_2.5_vl": ("Comfy-Org/Qwen-Image_ComfyUI", "split_files/text_encoders/"),
    "qwen_image_edit": ("Comfy-Org/Qwen-Image-Edit_ComfyUI", "split_files/"),
    "Qwen-Image-Lightning": ("lightx2v/Qwen-Image-Lightning", ""),
    "Qwen-Image-Edit-2511-Lightning": ("lightx2v/Qwen-Image-Edit-2511-Lightning", ""),
    # CLIP models
    "clip_l.safetensors": ("comfyanonymous/flux_text_encoders", ""),
    "t5xxl": ("comfyanonymous/flux_text_encoders", ""),
    # Chroma models
    "chroma-": ("lodestone-rock/chroma", ""),
    # Audio encoders
    "wav2vec2": ("Comfy-Org/Wan_2.2_ComfyUI_repackaged", "split_files/audio_encoders/"),
    # SAM models
    "sam2_": ("Kijai/sam2-safetensors", ""),
    # DWPose
    "yolox_": ("yzd-v/DWPose", ""),
    "dw-ll_": ("hr16/DWPose-TorchScript-BatchSize5", ""),
}


def lookup_huggingface_repo(filename: str) -> Optional[tuple[str, str]]:
    """
    Look up the HuggingFace repository for a model filename.

    Args:
        filename: The model filename (e.g., "z_image_bf16.safetensors")

    Returns:
        Tuple of (repo_id, path_in_repo) or None if not found
    """
    filename_lower = filename.lower()

    # Try exact match first
    if filename in KNOWN_REPOS:
        return KNOWN_REPOS[filename]

    # Try prefix matching
    for prefix, (repo, path_prefix) in KNOWN_REPOS.items():
        if filename_lower.startswith(prefix.lower()):
            # Construct the full path in repo
            full_path = path_prefix + filename if path_prefix else filename
            return (repo, full_path)

    return None


def get_r2_url(local_path: str) -> str:
    """
    Generate the R2 CDN URL for a model file.

    Args:
        local_path: Local path like "models/diffusion_models/file.safetensors"

    Returns:
        R2 URL like "https://pub-5bc58981af9f42659ff8ada57bfea92c.r2.dev/ComfyUI/models/..."
    """
    base_url = "https://pub-5bc58981af9f42659ff8ada57bfea92c.r2.dev/ComfyUI"
    return f"{base_url}/{local_path}"


def suggest_repos_for_unknown(filename: str) -> list[str]:
    """
    Suggest possible HuggingFace repositories for an unknown model.

    Args:
        filename: The model filename

    Returns:
        List of suggested repository URLs to check
    """
    suggestions = []

    # Common organization prefixes
    orgs = ["Comfy-Org", "Kijai", "Lightricks", "black-forest-labs"]

    # Extract potential model name from filename
    base_name = filename.replace(".safetensors", "").replace(".ckpt", "")
    base_name = base_name.replace("_", "-").replace(".", "-")

    for org in orgs:
        suggestions.append(f"https://huggingface.co/{org}/{base_name}")

    return suggestions
