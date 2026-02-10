#!/usr/bin/env python3
"""
Add new ComfyUI workflows and models to the platform configuration.

This script automates the process of adding new workflows by:
1. Parsing ComfyUI workflow JSON files to extract model requirements
2. Looking up HuggingFace repositories for model files
3. Generating config entries for all required files:
   - download_models.py (MODELS and WORKFLOW_MODELS dicts)
   - sync_models_to_r2.sh (sync functions)
   - comfy-worker-config.json (download entries)
   - modelTiers.json (generation parameters)

Usage:
    # Interactive mode - guided prompts
    python scripts/add_workflow.py

    # Parse workflow JSON
    python scripts/add_workflow.py --workflow /path/to/workflow.json

    # Dry-run preview
    python scripts/add_workflow.py --workflow workflow.json --dry-run

    # Specify model type explicitly
    python scripts/add_workflow.py --workflow workflow.json --type audio

    # Manual mode - specify models directly
    python scripts/add_workflow.py --manual --id ace-step-1.5 --type audio

Examples:
    # Add ACE-Step music generation
    python scripts/add_workflow.py --manual --id ace-step-1.5 --type audio_turbo

    # Add Z-Image non-turbo
    python scripts/add_workflow.py --manual --id z-image --type image
"""

import argparse
import hashlib
import json
import sys
from pathlib import Path

# Add scripts directory to path for imports
SCRIPT_DIR = Path(__file__).parent
sys.path.insert(0, str(SCRIPT_DIR))

from workflow_integration import (
    KNOWN_REPOS,
    ModelFile,
    generate_full_config_preview,
    lookup_huggingface_repo,
    parse_workflow,
)
from workflow_integration.templates import MODEL_TIER_TEMPLATES


def calculate_sha256(file_path: Path) -> str:
    """Calculate SHA256 hash of a file."""
    sha256_hash = hashlib.sha256()
    with open(file_path, "rb") as f:
        for chunk in iter(lambda: f.read(8192), b""):
            sha256_hash.update(chunk)
    return sha256_hash.hexdigest()


def get_file_size(file_path: Path) -> int:
    """Get file size in bytes."""
    return file_path.stat().st_size


def interactive_add_model() -> ModelFile:
    """Interactively add a model file."""
    print("\n--- Add Model File ---")

    filename = input(
        "Model filename (e.g., ace_step_1.5_turbo_aio.safetensors): "
    ).strip()
    if not filename:
        raise ValueError("Filename is required")

    # Try to auto-detect HuggingFace repo
    hf_info = lookup_huggingface_repo(filename)
    if hf_info:
        print(f"  Auto-detected HuggingFace repo: {hf_info[0]}")
        use_auto = input("  Use this repo? [Y/n]: ").strip().lower()
        if use_auto != "n":
            repo = hf_info[0]
            hf_path = hf_info[1]
        else:
            repo = input("  HuggingFace repo (e.g., ACE-Step/Ace-Step1.5): ").strip()
            hf_path = (
                input("  Path in repo (e.g., model.safetensors): ").strip() or filename
            )
    else:
        repo = input("  HuggingFace repo (e.g., ACE-Step/Ace-Step1.5): ").strip()
        hf_path = (
            input("  Path in repo (leave empty to use filename): ").strip() or filename
        )

    # Determine local path
    print("\n  Model types: diffusion_models, text_encoders, vae, loras, checkpoints")
    model_type = input("  Model type (default: checkpoints): ").strip() or "checkpoints"
    local_path = f"models/{model_type}/{filename}"

    # Optional: file size and hash
    size_bytes = 0
    sha256 = ""

    local_file = SCRIPT_DIR.parent / local_path
    if local_file.exists():
        print(f"  Found local file: {local_file}")
        calc_hash = input("  Calculate SHA256? [y/N]: ").strip().lower()
        if calc_hash == "y":
            print("  Calculating SHA256...")
            sha256 = calculate_sha256(local_file)
            size_bytes = get_file_size(local_file)
            print(f"  SHA256: {sha256}")
            print(f"  Size: {size_bytes:,} bytes")
    else:
        size_input = input("  Size in GB (optional, e.g., 5.2): ").strip()
        if size_input:
            size_bytes = int(float(size_input) * 1024 * 1024 * 1024)

    return ModelFile(
        filename=filename,
        node_type="Manual",
        input_name="manual",
        inferred_dir=model_type,
        huggingface_repo=repo,
        huggingface_path=hf_path,
        local_path=local_path,
        size_bytes=size_bytes,
        sha256=sha256,
    )


def interactive_mode():
    """Run the script in interactive mode."""
    print("=" * 60)
    print("ComfyUI Workflow Integration Tool")
    print("=" * 60)

    # Get workflow ID
    workflow_id = input("\nWorkflow ID (e.g., ace-step-1.5, z-image): ").strip()
    if not workflow_id:
        print("Error: Workflow ID is required")
        return 1

    # Get description
    description = input("Description (e.g., ACE-Step 1.5 music generation): ").strip()

    # Get model type
    print("\nAvailable model types:")
    for i, t in enumerate(MODEL_TIER_TEMPLATES.keys(), 1):
        print(f"  {i}. {t}")

    type_input = input(f"Model type [1-{len(MODEL_TIER_TEMPLATES)}]: ").strip()
    try:
        type_idx = int(type_input) - 1
        model_type = list(MODEL_TIER_TEMPLATES.keys())[type_idx]
    except (ValueError, IndexError):
        model_type = type_input if type_input in MODEL_TIER_TEMPLATES else "image"

    print(f"Selected model type: {model_type}")

    # Add models
    models: list[ModelFile] = []
    print("\nAdd model files (enter empty filename to finish):")

    while True:
        try:
            model = interactive_add_model()
            models.append(model)
            print(f"  Added: {model.filename}")

            more = input("\nAdd another model? [y/N]: ").strip().lower()
            if more != "y":
                break
        except ValueError as e:
            print(f"  Skipping: {e}")
            break
        except KeyboardInterrupt:
            print("\n  Cancelled")
            break

    if not models:
        print("Error: At least one model is required")
        return 1

    # Generate preview
    print("\n" + "=" * 60)
    print("Generated Configuration Preview")
    print("=" * 60)

    preview = generate_full_config_preview(
        workflow_id=workflow_id,
        models=models,
        model_type=model_type,
        description=description,
    )

    print("\n--- download_models.py MODELS entry ---")
    print(preview["download_models.py"]["MODELS"])

    print("\n--- download_models.py WORKFLOW_MODELS entry ---")
    print(preview["download_models.py"]["WORKFLOW_MODELS"])

    print("\n--- sync_models_to_r2.sh function ---")
    print(preview["sync_models_to_r2.sh"])

    print("\n--- comfy-worker-config.json downloads entry ---")
    print(json.dumps(preview["comfy-worker-config.json"]["downloads"], indent=2))

    print("\n--- comfy-worker-config.json workflowDependencies entry ---")
    print(
        json.dumps(
            preview["comfy-worker-config.json"]["workflowDependencies"], indent=2
        )
    )

    print("\n--- modelTiers.json entry ---")
    print(json.dumps(preview["modelTiers.json"], indent=2))

    return 0


def manual_mode(args):
    """Generate configs for manually specified models."""
    if not args.id:
        print("Error: --id is required in manual mode")
        return 1

    model_type = args.type or "image"
    if model_type not in MODEL_TIER_TEMPLATES:
        print(f"Error: Unknown model type '{model_type}'")
        print(f"Available types: {list(MODEL_TIER_TEMPLATES.keys())}")
        return 1

    # Define known model configurations
    MANUAL_CONFIGS = {
        "ace-step-1.5": {
            "description": "ACE-Step 1.5 music generation model",
            "models": [
                ModelFile(
                    filename="ace_step_transformer/diffusion_pytorch_model.safetensors",
                    node_type="ACEStepModelLoader",
                    input_name="model_name",
                    inferred_dir="checkpoints",
                    huggingface_repo="ACE-Step/Ace-Step1.5",
                    huggingface_path="ACE-Step-v1-3.5B/ace_step_transformer/diffusion_pytorch_model.safetensors",
                    local_path="models/checkpoints/ACE-Step-v1-3.5B/ace_step_transformer/diffusion_pytorch_model.safetensors",
                    size_bytes=0,  # To be determined after download
                ),
                ModelFile(
                    filename="music_dcae_f8c8/diffusion_pytorch_model.safetensors",
                    node_type="ACEStepModelLoader",
                    input_name="vae",
                    inferred_dir="checkpoints",
                    huggingface_repo="ACE-Step/Ace-Step1.5",
                    huggingface_path="ACE-Step-v1-3.5B/music_dcae_f8c8/diffusion_pytorch_model.safetensors",
                    local_path="models/checkpoints/ACE-Step-v1-3.5B/music_dcae_f8c8/diffusion_pytorch_model.safetensors",
                    size_bytes=0,
                ),
                ModelFile(
                    filename="music_vocoder/diffusion_pytorch_model.safetensors",
                    node_type="ACEStepModelLoader",
                    input_name="vocoder",
                    inferred_dir="checkpoints",
                    huggingface_repo="ACE-Step/Ace-Step1.5",
                    huggingface_path="ACE-Step-v1-3.5B/music_vocoder/diffusion_pytorch_model.safetensors",
                    local_path="models/checkpoints/ACE-Step-v1-3.5B/music_vocoder/diffusion_pytorch_model.safetensors",
                    size_bytes=0,
                ),
                ModelFile(
                    filename="umt5-base/model.safetensors",
                    node_type="ACEStepModelLoader",
                    input_name="text_encoder",
                    inferred_dir="checkpoints",
                    huggingface_repo="ACE-Step/Ace-Step1.5",
                    huggingface_path="ACE-Step-v1-3.5B/umt5-base/model.safetensors",
                    local_path="models/checkpoints/ACE-Step-v1-3.5B/umt5-base/model.safetensors",
                    size_bytes=0,
                ),
            ],
        },
        "z-image": {
            "description": "Z-Image text-to-image model (non-turbo, higher quality)",
            "models": [
                ModelFile(
                    filename="z_image_bf16.safetensors",
                    node_type="UNETLoader",
                    input_name="unet_name",
                    inferred_dir="diffusion_models",
                    huggingface_repo="Comfy-Org/z_image",
                    huggingface_path="split_files/diffusion_models/z_image_bf16.safetensors",
                    local_path="models/diffusion_models/z_image_bf16.safetensors",
                    size_bytes=13206016000,  # ~12.3 GB
                    sha256="996a67d3ff666946b1c25cbc16d1b1918b6cc0ac166309e23fe3b3d830263dee",
                ),
            ],
            # Note: Shares qwen_3_4b and ae.safetensors with z-image-turbo
        },
    }

    if args.id not in MANUAL_CONFIGS:
        print(f"Error: No manual config for '{args.id}'")
        print(f"Available: {list(MANUAL_CONFIGS.keys())}")
        print("\nUse interactive mode for custom workflows:")
        print("  python scripts/add_workflow.py")
        return 1

    config = MANUAL_CONFIGS[args.id]

    # Generate preview
    print("=" * 60)
    print(f"Configuration for: {args.id}")
    print("=" * 60)

    preview = generate_full_config_preview(
        workflow_id=args.id,
        models=config["models"],
        model_type=model_type,
        description=config["description"],
    )

    print("\n--- download_models.py MODELS entry ---")
    print(preview["download_models.py"]["MODELS"])

    print("\n--- download_models.py WORKFLOW_MODELS entry ---")
    print(preview["download_models.py"]["WORKFLOW_MODELS"])

    print("\n--- sync_models_to_r2.sh function ---")
    print(preview["sync_models_to_r2.sh"])

    print("\n--- comfy-worker-config.json downloads entry ---")
    print(json.dumps(preview["comfy-worker-config.json"]["downloads"], indent=2))

    print("\n--- comfy-worker-config.json workflowDependencies entry ---")
    print(
        json.dumps(
            preview["comfy-worker-config.json"]["workflowDependencies"], indent=2
        )
    )

    print("\n--- modelTiers.json entry ---")
    print(json.dumps(preview["modelTiers.json"], indent=2))

    return 0


def workflow_mode(args):
    """Parse a workflow JSON file and generate configs."""
    workflow_path = Path(args.workflow)

    if not workflow_path.exists():
        print(f"Error: Workflow file not found: {workflow_path}")
        return 1

    print(f"Parsing workflow: {workflow_path}")

    analysis = parse_workflow(workflow_path)

    print(f"\nFound {len(analysis.loader_nodes)} loader nodes")
    print(f"Found {len(analysis.model_files)} model file references")

    if analysis.warnings:
        print("\nWarnings:")
        for warning in analysis.warnings:
            print(f"  - {warning}")

    if not analysis.model_files:
        print("\nNo model files found to configure.")
        return 1

    # Display found models
    print("\nModel files found:")
    for mf in analysis.get_unique_files():
        hf_info = lookup_huggingface_repo(mf.filename)
        repo_status = f"-> {hf_info[0]}" if hf_info else "(unknown repo)"
        print(f"  - {mf.filename} {repo_status}")

    # Prompt for workflow ID and type
    workflow_id = args.id or input("\nWorkflow ID: ").strip()
    if not workflow_id:
        workflow_id = workflow_path.stem

    model_type = args.type
    if not model_type:
        print(f"\nAvailable types: {list(MODEL_TIER_TEMPLATES.keys())}")
        model_type = input("Model type [image]: ").strip() or "image"

    description = args.description or input("Description: ").strip()

    # Generate preview
    if args.dry_run:
        print("\n[DRY RUN] Would generate the following configs:\n")

    preview = generate_full_config_preview(
        workflow_id=workflow_id,
        models=analysis.model_files,
        model_type=model_type,
        description=description,
    )

    print("\n--- download_models.py MODELS entry ---")
    print(preview["download_models.py"]["MODELS"])

    print("\n--- download_models.py WORKFLOW_MODELS entry ---")
    print(preview["download_models.py"]["WORKFLOW_MODELS"])

    print("\n--- sync_models_to_r2.sh function ---")
    print(preview["sync_models_to_r2.sh"])

    print("\n--- comfy-worker-config.json downloads entry ---")
    print(json.dumps(preview["comfy-worker-config.json"]["downloads"], indent=2))

    print("\n--- comfy-worker-config.json workflowDependencies entry ---")
    print(
        json.dumps(
            preview["comfy-worker-config.json"]["workflowDependencies"], indent=2
        )
    )

    print("\n--- modelTiers.json entry ---")
    print(json.dumps(preview["modelTiers.json"], indent=2))

    return 0


def main():
    parser = argparse.ArgumentParser(
        description="Add new ComfyUI workflows and models",
        formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog=__doc__,
    )

    parser.add_argument(
        "--workflow",
        type=str,
        help="Path to ComfyUI workflow JSON file",
    )
    parser.add_argument(
        "--manual",
        action="store_true",
        help="Use manual mode with predefined configs",
    )
    parser.add_argument(
        "--id",
        type=str,
        help="Workflow ID (e.g., ace-step-1.5, z-image)",
    )
    parser.add_argument(
        "--type",
        type=str,
        choices=list(MODEL_TIER_TEMPLATES.keys()),
        help="Model type for tier template",
    )
    parser.add_argument(
        "--description",
        type=str,
        help="Description of the workflow",
    )
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="Preview generated configs without making changes",
    )
    parser.add_argument(
        "--list-repos",
        action="store_true",
        help="List known HuggingFace repository mappings",
    )

    args = parser.parse_args()

    # List repos mode
    if args.list_repos:
        print("Known HuggingFace Repository Mappings:")
        print("-" * 60)
        for prefix, (repo, path) in sorted(KNOWN_REPOS.items()):
            print(f"  {prefix:30} -> {repo}")
        return 0

    # Select mode
    if args.workflow:
        return workflow_mode(args)
    elif args.manual:
        return manual_mode(args)
    else:
        return interactive_mode()


if __name__ == "__main__":
    sys.exit(main())
