import inspect
import json
from pathlib import Path

from comfy_extras.nodes_video import SaveVideo


def test_save_video_crf_preserves_existing_workflows():
    schema = SaveVideo.define_schema()
    crf = next(node_input for node_input in schema.inputs if node_input.id == "crf")

    assert crf.optional is True
    assert crf.default == 18
    assert inspect.signature(SaveVideo.execute).parameters["crf"].default is None


def test_all_bundled_video_workflows_explicitly_use_crf_18():
    repo_root = Path(__file__).resolve().parents[2]
    failures = []
    save_video_nodes = 0

    workflow_paths = sorted((repo_root / "workflows").rglob("*.json"))
    workflow_paths += sorted((repo_root / "scripts").glob("*.json"))

    def walk_json(value):
        if isinstance(value, dict):
            yield value
            for child in value.values():
                yield from walk_json(child)
        elif isinstance(value, list):
            for child in value:
                yield from walk_json(child)

    for workflow_path in workflow_paths:
        workflow = json.loads(workflow_path.read_text(encoding="utf-8"))
        for node in walk_json(workflow):
            if node.get("class_type") != "SaveVideo":
                continue

            save_video_nodes += 1
            crf = node.get("inputs", {}).get("crf")
            if crf != 18:
                failures.append(f"{workflow_path.relative_to(repo_root)}: crf={crf!r}")

    assert save_video_nodes > 0
    assert failures == []
