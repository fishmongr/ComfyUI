"""
Workflow integration utilities for adding new ComfyUI models and workflows.

This package provides tools for:
- Parsing ComfyUI workflow JSON files
- Looking up HuggingFace repositories for models
- Generating config entries for download_models.py, sync_models_to_r2.sh,
  comfy-worker-config.json, and modelTiers.json
"""

from .parser import parse_workflow, WorkflowAnalysis, LoaderNode, ModelFile
from .hf_lookup import lookup_huggingface_repo, KNOWN_REPOS
from .generators import (
    generate_download_models_entry,
    generate_sync_r2_function,
    generate_comfy_worker_config,
    generate_model_tier,
    generate_full_config_preview,
)
from .templates import MODEL_TIER_TEMPLATES

__all__ = [
    "parse_workflow",
    "WorkflowAnalysis",
    "LoaderNode",
    "ModelFile",
    "lookup_huggingface_repo",
    "KNOWN_REPOS",
    "generate_download_models_entry",
    "generate_sync_r2_function",
    "generate_comfy_worker_config",
    "generate_model_tier",
    "generate_full_config_preview",
    "MODEL_TIER_TEMPLATES",
]
