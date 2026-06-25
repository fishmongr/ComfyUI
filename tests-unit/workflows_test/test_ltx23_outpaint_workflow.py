import json
from pathlib import Path


ROOT = Path(__file__).resolve().parents[2]
OUTPAINT_WORKFLOW = ROOT / "workflows" / "ltx23" / "v2v_outpaint.json"
INPAINT_WORKFLOW = ROOT / "workflows" / "ltx23" / "v2v_inpaint.json"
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


def test_ltx23_outpaint_uses_video_frame_instead_of_example_image():
    workflow = load_json(OUTPAINT_WORKFLOW)

    assert workflow_has_no_example_image_loader(workflow)
    assert workflow["5188"]["inputs"]["input"] == ["5363m", 0]
    assert workflow["5363m"]["inputs"]["image"] == ["5363f", 0]
    assert workflow["5363f"]["inputs"]["image"] == ["5371", 0]


def test_ltx23_inpaint_uses_video_frame_instead_of_example_image():
    workflow = load_json(INPAINT_WORKFLOW)

    assert workflow_has_no_example_image_loader(workflow)
    assert workflow["5188"]["inputs"]["input"] == ["5363f", 0]
    assert workflow["5363f"]["inputs"]["image"] == ["5371", 0]
    assert workflow["5363f"]["inputs"]["batch_index"] == 0
    assert workflow["5363f"]["inputs"]["length"] == 1
    assert workflow["7000"]["inputs"]["image"] == "inpaint_mask.png"


def test_ltx23_inpaint_mask_is_bound_and_composited_with_source_frames():
    workflow = load_json(INPAINT_WORKFLOW)

    assert workflow["7000"]["class_type"] == "LoadImage"
    assert workflow["7002"]["class_type"] == "RepeatImageBatch"
    assert workflow["7002"]["inputs"]["image"] == ["7000", 0]
    assert workflow["7002"]["inputs"]["amount"] == ["7001", 2]

    assert workflow["7003"]["class_type"] == "ImageToMask"
    assert workflow["7003"]["inputs"]["image"] == ["7002", 0]
    assert workflow["7003"]["inputs"]["channel"] == "red"

    assert workflow["7010"]["class_type"] == "ResizeImageMaskNode"
    assert workflow["7010"]["inputs"]["input"] == ["7003", 0]
    assert workflow["7010"]["inputs"]["resize_type.match"] == ["5360", 0]
    assert workflow["7010"]["inputs"]["resize_type"] == "match size"

    assert workflow["7011"]["class_type"] == "LTXVDilateVideoMask"
    assert workflow["7011"]["inputs"]["mask"] == ["7010", 0]

    assert workflow["5358"]["class_type"] == "LTXVInpaintPreprocess"
    assert workflow["5358"]["inputs"]["images"] == ["5357", 0]
    assert workflow["5358"]["inputs"]["mask"] == ["5364", 0]

    assert workflow["5226"]["class_type"] == "LTXVLaplacianPyramidBlend"
    assert workflow["5226"]["inputs"]["image_a"] == ["5380", 0]
    assert workflow["5226"]["inputs"]["image_b"] == ["5360", 0]
    assert workflow["5226"]["inputs"]["mask"] == ["7011", 0]


def workflow_has_no_example_image_loader(workflow):
    return all(
        node.get("inputs", {}).get("image") != "example.png"
        for node in workflow.values()
    )


def test_ltx23_inoutpaint_workflows_reference_existing_nodes():
    workflows = {
        "outpaint": load_json(OUTPAINT_WORKFLOW),
        "inpaint": load_json(INPAINT_WORKFLOW),
    }
    missing = []

    for workflow_name, workflow in workflows.items():
        node_ids = set(workflow)
        missing.extend(
            f"{workflow_name}:{node_id}.{input_name} -> {referenced_id}"
            for node_id, input_name, referenced_id in iter_node_references(workflow)
            if referenced_id not in node_ids
        )

    assert missing == []


def test_ltx23_outpaint_manifest_only_requires_reference_video():
    manifest = load_json(LTX23_MANIFEST)
    template = next(
        item for item in manifest["templates"] if item.get("id") == "ltx23-v2v-outpaint"
    )

    assert template["assets"] == {
        "referenceVideo": {
            "node": "5368",
            "path": "inputs.file",
            "jobKey": "referenceVideo",
            "optional": False,
            "defaultAsset": "video",
        }
    }


def test_ltx23_inpaint_manifest_requires_reference_video_and_mask():
    manifest = load_json(LTX23_MANIFEST)
    template = next(
        item for item in manifest["templates"] if item.get("id") == "ltx23-v2v-inpaint"
    )

    assert template["assets"] == {
        "referenceVideo": {
            "node": "5368",
            "path": "inputs.file",
            "jobKey": "referenceVideo",
            "optional": False,
            "defaultAsset": "video",
        },
        "referenceMask": {
            "node": "7000",
            "path": "inputs.image",
            "jobKey": "referenceMask",
            "optional": False,
        },
    }
