# ruff: noqa: T201

import argparse
import json
import time
import urllib.request
import uuid
from pathlib import Path


def request_json(base_url, path, payload=None):
    request = urllib.request.Request(
        base_url + path,
        data=None if payload is None else json.dumps(payload).encode(),
        headers={"Content-Type": "application/json"},
    )
    with urllib.request.urlopen(request, timeout=30) as response:
        return json.load(response)


parser = argparse.ArgumentParser()
parser.add_argument("--port", type=int, default=8190)
parser.add_argument("--label", required=True)
parser.add_argument("--image", default="ref_couple_1.png")
parser.add_argument("--frames", type=int, default=97)
parser.add_argument("--width", type=int, default=768)
parser.add_argument("--height", type=int, default=512)
parser.add_argument("--fps", type=int, default=24)
parser.add_argument("--seed", type=int, default=42)
parser.add_argument("--timeout", type=int, default=3600)
args = parser.parse_args()

root = Path(__file__).resolve().parents[1]
workflow = json.loads(
    (root / "workflows" / "ltx23" / "i2v_10eros.json").read_text(encoding="utf-8")
)
workflow["15"]["inputs"]["image"] = args.image
workflow["30"]["inputs"].update(
    width=args.width, height=args.height, length=args.frames
)
workflow["34"]["inputs"]["frames_number"] = args.frames
workflow["41"]["inputs"]["noise_seed"] = args.seed
workflow["60"]["inputs"]["fps"] = args.fps
workflow["70"]["inputs"]["filename_prefix"] = f"video/{args.label}"

base_url = f"http://127.0.0.1:{args.port}"
started = time.perf_counter()
queued = request_json(
    base_url,
    "/prompt",
    {"prompt": workflow, "client_id": str(uuid.uuid4())},
)
prompt_id = queued["prompt_id"]

while time.perf_counter() - started < args.timeout:
    history = request_json(base_url, f"/history/{prompt_id}")
    if prompt_id not in history:
        time.sleep(1)
        continue
    entry = history[prompt_id]
    elapsed = time.perf_counter() - started
    status = entry.get("status", {})
    outputs = []
    for node_output in entry.get("outputs", {}).values():
        for key in ("images", "video", "videos", "gifs"):
            for item in node_output.get(key, []):
                outputs.append(item.get("filename"))
    result = {
        "label": args.label,
        "seconds": elapsed,
        "status": status.get("status_str"),
        "completed": status.get("completed"),
        "outputs": outputs,
    }
    print(json.dumps(result, indent=2), flush=True)
    raise SystemExit(0 if status.get("completed") else 2)

raise SystemExit("Timed out")
