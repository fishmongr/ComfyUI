"""Benchmark stock LTX-2.3 and PrunaVAED decoders against the same cached latent."""

import argparse
import json
import sys
import time
import urllib.request
import uuid
from copy import deepcopy
from pathlib import Path


def request_json(base_url, path, payload=None):
    request = urllib.request.Request(
        base_url + path,
        data=None if payload is None else json.dumps(payload).encode(),
        headers={"Content-Type": "application/json"},
    )
    with urllib.request.urlopen(request, timeout=30) as response:
        return json.load(response)


def run(base_url, workflow, timeout):
    started = time.perf_counter()
    queued = request_json(
        base_url,
        "/prompt",
        {"prompt": workflow, "client_id": str(uuid.uuid4())},
    )
    prompt_id = queued["prompt_id"]
    while time.perf_counter() - started < timeout:
        history = request_json(base_url, f"/history/{prompt_id}")
        if prompt_id not in history:
            time.sleep(0.25)
            continue
        entry = history[prompt_id]
        status = entry.get("status", {})
        outputs = [
            item.get("filename")
            for node_output in entry.get("outputs", {}).values()
            for key in ("images", "video", "videos", "gifs")
            for item in node_output.get(key, [])
        ]
        result = {
            "prompt_id": prompt_id,
            "seconds": time.perf_counter() - started,
            "completed": status.get("completed"),
            "outputs": outputs,
        }
        sys.stdout.write(f"{json.dumps(result)}\n")
        sys.stdout.flush()
        if not status.get("completed"):
            raise RuntimeError(json.dumps(entry, indent=2))
        return result
    raise TimeoutError(prompt_id)


def decoder_workflow(base, vae_name, loader_id, label):
    workflow = deepcopy(base)
    workflow[loader_id] = {
        "inputs": {"vae_name": vae_name},
        "class_type": "VAELoader",
        "_meta": {"title": label},
    }
    workflow["50"]["inputs"]["vae"] = [loader_id, 0]
    workflow["70"]["inputs"]["filename_prefix"] = f"video/{label}"
    return workflow


parser = argparse.ArgumentParser()
parser.add_argument("--port", type=int, default=8190)
parser.add_argument("--frames", type=int, default=97)
parser.add_argument("--width", type=int, default=640)
parser.add_argument("--height", type=int, default=352)
parser.add_argument("--seed", type=int, default=392459563371087)
parser.add_argument("--timeout", type=int, default=3600)
args = parser.parse_args()

root = Path(__file__).resolve().parents[1]
base = json.loads((root / "workflows/ltx23/t2v.json").read_text())
base["30"]["inputs"].update(
    width=args.width,
    height=args.height,
    length=args.frames,
)
base["34"]["inputs"]["frames_number"] = args.frames
base["41"]["inputs"]["noise_seed"] = args.seed
base_url = f"http://127.0.0.1:{args.port}"

# Populate ComfyUI's execution cache once. Both measured decodes then consume the
# identical cached stage-2 latent, while distinct loader node IDs force decoding.
warmup = deepcopy(base)
warmup["70"]["inputs"]["filename_prefix"] = "video/prunavae-warmup"
sys.stdout.write("warmup\n")
sys.stdout.flush()
run(base_url, warmup, args.timeout)

tests = [
    (
        "stock",
        decoder_workflow(
            base,
            "LTX23_video_vae_bf16.safetensors",
            "112",
            "prunavae-stock",
        ),
    ),
    (
        "pruna",
        decoder_workflow(
            base,
            "pruna_ltx2.3_vae_comfy_bf16.safetensors",
            "113",
            "prunavae-pruna",
        ),
    ),
]
for name, workflow in tests:
    sys.stdout.write(f"{name}\n")
    sys.stdout.flush()
    result = run(base_url, workflow, args.timeout)
    result["name"] = name
