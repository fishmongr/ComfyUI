"""
ComfyUI workflow JSON parser.

Extracts model file requirements from workflow definitions by identifying
loader nodes and their referenced model files.
"""

import json
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any


# Node types that load model files
LOADER_NODE_TYPES = {
    # Diffusion models
    "UNETLoader": ["unet_name"],
    "CheckpointLoaderSimple": ["ckpt_name"],
    "CheckpointLoader": ["ckpt_name"],
    "DiffusersLoader": ["model_path"],
    # Text encoders / CLIP
    "CLIPLoader": ["clip_name"],
    "DualCLIPLoader": ["clip_name1", "clip_name2"],
    "TripleCLIPLoader": ["clip_name1", "clip_name2", "clip_name3"],
    "CLIPVisionLoader": ["clip_name"],
    # VAE
    "VAELoader": ["vae_name"],
    # LoRA
    "LoraLoader": ["lora_name"],
    "LoraLoaderModelOnly": ["lora_name"],
    # ControlNet
    "ControlNetLoader": ["control_net_name"],
    # Upscalers
    "UpscaleModelLoader": ["model_name"],
    "LatentUpscaleModelLoader": ["model_name"],
    # Audio
    "AudioModelLoader": ["model_name"],
    # LTX-specific
    "LTXAVTextEncoderLoader": [
        "text_encoder",
        "embeddings_connector",
    ],
    "LTXVLoader": ["ckpt_name"],
    # ACE-Step specific
    "ACEStepModelLoader": ["model_name"],
    "ACEStepAudioModelLoader": ["model_name"],
    # Qwen specific
    "QwenImageTextEncoderLoader": ["text_encoder"],
    "QwenVLTextEncoderLoader": ["text_encoder"],
    # Z-Image specific
    "ZImageDiffusionLoader": ["diffusion_model"],
    "ZImageTextEncoderLoader": ["text_encoder"],
}

# File type to model directory mapping
FILE_TYPE_DIRS = {
    "diffusion_models": ["unet_name", "diffusion_model", "ckpt_name"],
    "text_encoders": [
        "clip_name",
        "clip_name1",
        "clip_name2",
        "clip_name3",
        "text_encoder",
        "embeddings_connector",
    ],
    "vae": ["vae_name"],
    "loras": ["lora_name"],
    "controlnet": ["control_net_name"],
    "clip_vision": [],  # Special handling for CLIP vision
    "checkpoints": [],  # Full checkpoints
    "latent_upscale_models": [],  # Latent upscalers
    "upscale_models": ["model_name"],  # Image upscalers
}


@dataclass
class ModelFile:
    """Represents a model file required by a workflow."""

    filename: str
    node_type: str
    input_name: str
    inferred_dir: str = ""
    huggingface_repo: str = ""
    huggingface_path: str = ""
    local_path: str = ""
    size_bytes: int = 0
    sha256: str = ""

    def __post_init__(self):
        if not self.inferred_dir:
            self.inferred_dir = self._infer_directory()
        if not self.local_path and self.inferred_dir:
            self.local_path = f"models/{self.inferred_dir}/{self.filename}"

    def _infer_directory(self) -> str:
        """Infer the model directory based on node type and input name."""
        # Check input name against known patterns
        for dir_name, inputs in FILE_TYPE_DIRS.items():
            if self.input_name in inputs:
                return dir_name

        # Fallback based on node type
        if "CLIP" in self.node_type or "TextEncoder" in self.node_type:
            return "text_encoders"
        if "VAE" in self.node_type:
            return "vae"
        if "Lora" in self.node_type:
            return "loras"
        if "ControlNet" in self.node_type:
            return "controlnet"
        if "UNET" in self.node_type or "Diffusion" in self.node_type:
            return "diffusion_models"
        if "Checkpoint" in self.node_type:
            return "checkpoints"
        if "Upscale" in self.node_type:
            if "Latent" in self.node_type:
                return "latent_upscale_models"
            return "upscale_models"

        return "checkpoints"  # Default fallback


@dataclass
class LoaderNode:
    """Represents a model loader node in a workflow."""

    node_id: str
    node_type: str
    title: str
    inputs: dict[str, Any] = field(default_factory=dict)
    model_files: list[ModelFile] = field(default_factory=list)


@dataclass
class WorkflowAnalysis:
    """Result of analyzing a ComfyUI workflow."""

    workflow_path: str
    loader_nodes: list[LoaderNode] = field(default_factory=list)
    model_files: list[ModelFile] = field(default_factory=list)
    warnings: list[str] = field(default_factory=list)

    def get_unique_files(self) -> list[ModelFile]:
        """Get deduplicated list of model files."""
        seen = set()
        unique = []
        for mf in self.model_files:
            if mf.filename not in seen:
                seen.add(mf.filename)
                unique.append(mf)
        return unique

    def get_files_by_directory(self) -> dict[str, list[ModelFile]]:
        """Group model files by their target directory."""
        by_dir: dict[str, list[ModelFile]] = {}
        for mf in self.get_unique_files():
            if mf.inferred_dir not in by_dir:
                by_dir[mf.inferred_dir] = []
            by_dir[mf.inferred_dir].append(mf)
        return by_dir


def identify_loader_nodes(workflow: dict) -> list[LoaderNode]:
    """Identify all model loader nodes in a workflow."""
    nodes = []

    # Handle both API format (list) and workflow format (dict with nodes key)
    if isinstance(workflow, list):
        node_list = workflow
    elif "nodes" in workflow:
        node_list = workflow["nodes"]
    else:
        # API format - dict with node IDs as keys
        node_list = [
            {
                "id": k,
                "type": v.get("class_type", ""),
                "inputs": v.get("inputs", {}),
                **v,
            }
            for k, v in workflow.items()
            if isinstance(v, dict) and "class_type" in v
        ]

    for node in node_list:
        node_type = node.get("type") or node.get("class_type", "")

        if node_type in LOADER_NODE_TYPES:
            loader = LoaderNode(
                node_id=str(node.get("id", "")),
                node_type=node_type,
                title=node.get("title", node_type),
                inputs=node.get("inputs", {}) or node.get("widgets_values", {}),
            )
            nodes.append(loader)

    return nodes


def extract_model_files(nodes: list[LoaderNode]) -> list[ModelFile]:
    """Extract model file references from loader nodes."""
    files = []

    for node in nodes:
        input_names = LOADER_NODE_TYPES.get(node.node_type, [])

        for input_name in input_names:
            # Try to get value from inputs dict
            value = node.inputs.get(input_name)

            # If inputs is a list (widgets_values format), try positional lookup
            if value is None and isinstance(node.inputs, list):
                # This is a simplified lookup - may need refinement
                for i, input_key in enumerate(input_names):
                    if input_key == input_name and i < len(node.inputs):
                        value = node.inputs[i]
                        break

            if value and isinstance(value, str) and value.strip():
                model_file = ModelFile(
                    filename=value,
                    node_type=node.node_type,
                    input_name=input_name,
                )
                files.append(model_file)
                node.model_files.append(model_file)

    return files


def parse_workflow(path: str | Path) -> WorkflowAnalysis:
    """
    Parse a ComfyUI workflow JSON file and extract model requirements.

    Args:
        path: Path to the workflow JSON file

    Returns:
        WorkflowAnalysis with extracted loader nodes and model files
    """
    path = Path(path)

    if not path.exists():
        raise FileNotFoundError(f"Workflow file not found: {path}")

    with open(path, "r", encoding="utf-8") as f:
        workflow = json.load(f)

    analysis = WorkflowAnalysis(workflow_path=str(path))

    # Identify loader nodes
    analysis.loader_nodes = identify_loader_nodes(workflow)

    if not analysis.loader_nodes:
        analysis.warnings.append("No model loader nodes found in workflow")

    # Extract model files
    analysis.model_files = extract_model_files(analysis.loader_nodes)

    if not analysis.model_files:
        analysis.warnings.append("No model file references found in loader nodes")

    return analysis


def parse_workflow_from_string(json_string: str) -> WorkflowAnalysis:
    """Parse a workflow from a JSON string."""
    workflow = json.loads(json_string)

    analysis = WorkflowAnalysis(workflow_path="<string>")
    analysis.loader_nodes = identify_loader_nodes(workflow)
    analysis.model_files = extract_model_files(analysis.loader_nodes)

    return analysis
