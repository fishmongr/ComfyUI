"""
Config file generators for workflow integration.

Generates entries for:
- download_models.py (MODELS dict)
- sync_models_to_r2.sh (sync functions)
- comfy-worker-config.json (download entries)
- modelTiers.json (model parameters)
"""

import json
from typing import Optional

from .hf_lookup import get_r2_url, lookup_huggingface_repo
from .parser import ModelFile
from .templates import get_template


def generate_download_models_entry(
    workflow_id: str,
    models: list[ModelFile],
    description: str = "",
) -> str:
    """
    Generate a MODELS dict entry for download_models.py.

    Args:
        workflow_id: The workflow identifier (e.g., "ace-step-1.5")
        models: List of ModelFile objects
        description: Optional description comment

    Returns:
        Python code string for the MODELS dict entry
    """
    lines = []

    if description:
        lines.append(f"    # {description}")

    lines.append(f'    "{workflow_id}": [')

    for model in models:
        # Try to look up HuggingFace repo
        hf_info = lookup_huggingface_repo(model.filename)

        repo = model.huggingface_repo or (hf_info[0] if hf_info else "UNKNOWN_REPO")
        hf_path = model.huggingface_path or (hf_info[1] if hf_info else model.filename)

        # Format size
        if model.size_bytes > 0:
            if model.size_bytes >= 1024 * 1024 * 1024:
                size_str = f"{model.size_bytes / (1024**3):.2f} GB"
            else:
                size_str = f"{model.size_bytes / (1024**2):.0f} MB"
        else:
            size_str = "UNKNOWN"

        lines.append("        {")
        lines.append(
            f'            "name": "{model.filename.replace(".safetensors", "").replace("_", " ").title()}",'
        )
        lines.append(f'            "repo": "{repo}",')
        lines.append(f'            "filename": "{hf_path}",')
        lines.append(f'            "local_path": "{model.local_path}",')
        lines.append(f'            "size": "{size_str}",')

        if model.size_bytes > 0:
            lines.append(f'            "size_bytes": {model.size_bytes},')

        if model.sha256:
            lines.append(f'            "sha256": "{model.sha256}",')

        lines.append("        },")

    lines.append("    ],")

    return "\n".join(lines)


def generate_workflow_models_entry(
    workflow_id: str,
    model_groups: list[str],
) -> str:
    """
    Generate a WORKFLOW_MODELS dict entry.

    Args:
        workflow_id: The workflow identifier
        model_groups: List of model group names to include

    Returns:
        Python code string for the WORKFLOW_MODELS entry
    """
    groups_str = ", ".join(f'"{g}"' for g in model_groups)
    return f'    "{workflow_id}": [{groups_str}],'


def generate_sync_r2_function(
    workflow_id: str,
    models: list[ModelFile],
    description: str = "",
) -> str:
    """
    Generate a sync function for sync_models_to_r2.sh.

    Args:
        workflow_id: The workflow identifier (e.g., "ace-step-1.5")
        models: List of ModelFile objects
        description: Optional description

    Returns:
        Bash function code string
    """
    # Convert workflow ID to function name (e.g., "ace-step-1.5" -> "sync_ace_step_1_5")
    func_name = "sync_" + workflow_id.replace("-", "_").replace(".", "_")

    lines = [
        "# " + "=" * 77,
        f"# {description or workflow_id.upper() + ' Models'}",
        "# " + "=" * 77,
        f"{func_name}() {{",
        '    echo ""',
        '    echo "=========================================="',
        f'    echo "Syncing {workflow_id.upper()} Models"',
        '    echo "=========================================="',
        "",
    ]

    for model in models:
        # Extract the subdirectory from local_path
        if model.local_path.startswith("models/"):
            parts = model.local_path.split("/")
            if len(parts) >= 2:
                subdir = "/".join(parts[:-1])  # e.g., "models/diffusion_models"
            else:
                subdir = "models"
        else:
            subdir = "models"

        lines.append(f'    sync_file "{model.local_path}" "{subdir}"')

    lines.append("}")
    lines.append("")

    return "\n".join(lines)


def generate_comfy_worker_config(
    group_id: str,
    models: list[ModelFile],
    description: str = "",
) -> dict:
    """
    Generate a download group entry for comfy-worker-config.json.

    Args:
        group_id: The download group identifier (e.g., "ace_step_1.5_turbo")
        models: List of ModelFile objects
        description: Description of the model group

    Returns:
        Dict representing the download group entry
    """
    files = []

    for model in models:
        # Extract destination folder
        if model.local_path.startswith("models/"):
            parts = model.local_path.split("/")
            dest_folder = "/".join(parts[:-1])
        else:
            dest_folder = model.inferred_dir or "models/checkpoints"

        file_entry = {
            "tensorFile": model.filename,
            "destinationFolder": dest_folder,
            "tensorDownload": get_r2_url(model.local_path),
        }

        if model.size_bytes > 0:
            file_entry["bytes"] = model.size_bytes

        if model.sha256:
            file_entry["sha256"] = model.sha256

        files.append(file_entry)

    return {
        "description": description or f"{group_id} models",
        "files": files,
    }


def generate_workflow_dependency(
    workflow_id: str,
    download_groups: list[str],
) -> dict:
    """
    Generate a workflowDependencies entry.

    Args:
        workflow_id: The workflow identifier
        download_groups: List of download group IDs required

    Returns:
        Dict entry for workflowDependencies
    """
    return {workflow_id: download_groups}


def generate_model_tier(
    workflow_id: str,
    model_type: str,
    custom_params: Optional[dict] = None,
) -> dict:
    """
    Generate a modelTiers.json entry.

    Args:
        workflow_id: The workflow identifier
        model_type: Type of model ("audio", "audio_turbo", "image",
                   "image_turbo", "video", "video_distilled")
        custom_params: Optional dict of custom parameter overrides

    Returns:
        Dict representing the model tier entry
    """
    template = get_template(model_type)

    if custom_params:
        # Deep merge custom params
        for key, value in custom_params.items():
            if (
                key in template
                and isinstance(value, dict)
                and isinstance(template[key], dict)
            ):
                template[key].update(value)
            else:
                template[key] = value

    return {workflow_id: template}


def format_json_entry(data: dict, indent: int = 2) -> str:
    """Format a dict as a JSON string with proper indentation."""
    return json.dumps(data, indent=indent)


def generate_full_config_preview(
    workflow_id: str,
    models: list[ModelFile],
    model_type: str,
    description: str = "",
    model_groups: Optional[list[str]] = None,
    custom_tier_params: Optional[dict] = None,
) -> dict:
    """
    Generate a full preview of all config entries needed.

    Args:
        workflow_id: The workflow identifier
        models: List of ModelFile objects
        model_type: Type of model for tier template
        description: Description of the workflow
        model_groups: Model groups for WORKFLOW_MODELS (defaults to [workflow_id])
        custom_tier_params: Custom parameters for model tier

    Returns:
        Dict with all generated config entries
    """
    if model_groups is None:
        model_groups = [workflow_id]

    # Convert workflow_id to config-style ID (underscores)
    config_id = workflow_id.replace("-", "_")

    return {
        "download_models.py": {
            "MODELS": generate_download_models_entry(workflow_id, models, description),
            "WORKFLOW_MODELS": generate_workflow_models_entry(
                workflow_id, model_groups
            ),
        },
        "sync_models_to_r2.sh": generate_sync_r2_function(
            workflow_id, models, description
        ),
        "comfy-worker-config.json": {
            "downloads": generate_comfy_worker_config(config_id, models, description),
            "workflowDependencies": generate_workflow_dependency(
                config_id, [config_id]
            ),
        },
        "modelTiers.json": generate_model_tier(
            config_id, model_type, custom_tier_params
        ),
    }
