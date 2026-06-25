import json
from pathlib import Path


ROOT = Path(__file__).resolve().parents[2]
KEYFRAME_WORKFLOWS = [
    ROOT / "workflows" / "ltx23" / "i2v_keyframes.json",
    ROOT / "workflows" / "ltx23" / "i2v_keyframes_dev.json",
]
LTX23_MANIFEST = ROOT / "workflows" / "ltx23" / "manifest.json"


def load_json(path: Path):
    return json.loads(path.read_text())


def iter_node_references(workflow):
    for node_id, node in workflow.items():
        for input_name, value in node.get("inputs", {}).items():
            if (
                isinstance(value, list)
                and len(value) == 2
                and isinstance(value[0], str)
            ):
                yield node_id, input_name, value[0]


def test_ltx23_keyframe_workflows_use_ltx_tiled_vae_without_last_frame_fix():
    for path in KEYFRAME_WORKFLOWS:
        workflow = load_json(path)
        decoder = workflow["50"]

        assert decoder["class_type"] == "LTXVTiledVAEDecode"
        assert decoder["inputs"]["latents"] == ["89", 2]
        assert decoder["inputs"]["vae"] == ["12", 0]
        assert decoder["inputs"]["last_frame_fix"] is False
        assert workflow["60"]["inputs"]["images"] == ["50", 0]


def test_ltx23_keyframe_workflows_use_stage_2_guide_tokens_for_endpoints():
    for path in KEYFRAME_WORKFLOWS:
        workflow = load_json(path)
        first_scale = workflow["85"]
        last_scale = workflow["86"]
        first_guide = workflow["87"]
        last_guide = workflow["88"]
        crop_guides = workflow["89"]

        assert workflow["25"]["inputs"]["last_strength"] == 0.7
        assert first_scale["class_type"] == "ImageScaleBy"
        assert first_scale["inputs"]["image"] == ["15", 0]
        assert first_scale["inputs"]["scale_by"] == 2.0
        assert last_scale["class_type"] == "ImageScaleBy"
        assert last_scale["inputs"]["image"] == ["16", 0]
        assert last_scale["inputs"]["scale_by"] == 2.0
        assert "90" not in workflow

        assert first_guide["class_type"] == "LTXVAddGuideAdvanced"
        assert first_guide["inputs"]["positive"] == ["81", 0]
        assert first_guide["inputs"]["negative"] == ["81", 1]
        assert first_guide["inputs"]["latent"] == ["84", 0]
        assert first_guide["inputs"]["image"] == ["85", 0]
        assert first_guide["inputs"]["frame_idx"] == 0
        assert first_guide["inputs"]["strength"] == 1.0
        assert first_guide["inputs"]["crf"] == 0
        assert first_guide["inputs"]["blur_radius"] == 0
        assert first_guide["inputs"]["interpolation"] == "lanczos"
        assert first_guide["inputs"]["crop"] == "center"

        assert last_guide["class_type"] == "LTXVAddGuideAdvanced"
        assert last_guide["inputs"]["positive"] == ["87", 0]
        assert last_guide["inputs"]["negative"] == ["87", 1]
        assert last_guide["inputs"]["latent"] == ["87", 2]
        assert last_guide["inputs"]["image"] == ["86", 0]
        assert last_guide["inputs"]["frame_idx"] == -1
        assert last_guide["inputs"]["strength"] == 1.0
        assert last_guide["inputs"]["crf"] == 0
        assert last_guide["inputs"]["blur_radius"] == 0
        assert last_guide["inputs"]["interpolation"] == "lanczos"
        assert last_guide["inputs"]["crop"] == "center"

        assert workflow["82"]["inputs"]["positive"] == ["88", 0]
        assert workflow["82"]["inputs"]["negative"] == ["88", 1]
        assert workflow["83"]["inputs"]["video_latent"] == ["88", 2]

        assert crop_guides["class_type"] == "LTXVCropGuides"
        assert crop_guides["inputs"]["positive"] == ["88", 0]
        assert crop_guides["inputs"]["negative"] == ["88", 1]
        assert crop_guides["inputs"]["latent"] == ["80", 0]
        assert workflow["50"]["inputs"]["latents"] == ["89", 2]


def test_ltx23_keyframe_workflows_reference_existing_nodes():
    missing = []

    for path in KEYFRAME_WORKFLOWS:
        workflow = load_json(path)
        node_ids = set(workflow)
        missing.extend(
            f"{path.name}:{node_id}.{input_name} -> {referenced_id}"
            for node_id, input_name, referenced_id in iter_node_references(workflow)
            if referenced_id not in node_ids
        )

    assert missing == []


def test_ltx23_keyframe_manifest_requires_ltxvideo_custom_node():
    manifest = load_json(LTX23_MANIFEST)
    templates = {
        item["id"]: item
        for item in manifest["templates"]
        if item.get("id") in {"ltx23-i2v-keyframes", "ltx23-dev-i2v-keyframes"}
    }

    assert set(templates) == {"ltx23-i2v-keyframes", "ltx23-dev-i2v-keyframes"}

    for template in templates.values():
        assert "Comfyui_TTP_Toolset" in template["metadata"]["requiresCustomNodes"]
        assert "ComfyUI-LTXVideo" in template["metadata"]["requiresCustomNodes"]
        assert template["parameters"]["firstFrameStrength"] == [
            {"node": "25", "path": "inputs.first_strength"},
            {"node": "87", "path": "inputs.strength"},
        ]
        assert template["parameters"]["lastFrameStrength"] == [
            {"node": "25", "path": "inputs.last_strength"}
        ]
        assert template["assets"]["referenceImage"]["defaultOverrides"] == [
            {"node": "25", "path": "inputs.first_strength", "value": 0.0},
            {"node": "87", "path": "inputs.strength", "value": 0.0},
        ]
        assert template["assets"]["referenceAudio"] == {
            "node": "__dynamic_ltx_reference_audio__",
            "path": "injectLTXVReferenceAudio",
            "jobKey": "referenceAudio",
            "optional": True,
            "dynamicInjection": True,
        }
        assert template["limits"]["lastFrameStrength"]["default"] == 0.7
        assert template["metadata"]["defaults"]["lastFrameStrength"] == 0.7


def test_ltx23_keyframe_manifest_uses_grid_snapped_near_1080p_defaults():
    manifest = load_json(LTX23_MANIFEST)
    templates = [
        item
        for item in manifest["templates"]
        if item.get("id") in {"ltx23-i2v-keyframes", "ltx23-dev-i2v-keyframes"}
    ]

    assert len(templates) == 2

    for template in templates:
        assert template["limits"]["width"]["default"] == 1920
        assert template["limits"]["width"]["step"] == 64
        assert template["limits"]["height"]["default"] == 1088
        assert template["limits"]["height"]["step"] == 64
        assert template["metadata"]["defaults"]["width"] == 1920
        assert template["metadata"]["defaults"]["height"] == 1088
