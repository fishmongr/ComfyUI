# ruff: noqa: T201

import argparse
import json
import time
import urllib.request
import uuid
from pathlib import Path


def request_json(url, payload=None):
    data = None if payload is None else json.dumps(payload).encode()
    request = urllib.request.Request(
        url,
        data=data,
        headers={"Content-Type": "application/json"},
    )
    with urllib.request.urlopen(request, timeout=30) as response:
        return json.load(response)


parser = argparse.ArgumentParser()
parser.add_argument("--port", type=int, default=8190)
parser.add_argument("--runs", type=int, default=3)
parser.add_argument("--label", required=True)
parser.add_argument("--seed-base", type=int, default=1250528366)
args = parser.parse_args()

root = Path(__file__).resolve().parents[1]
workflow_path = root / "workflows" / "image" / "krea2_turbo_t2i.json"
base_url = f"http://127.0.0.1:{args.port}"
prompt_text = (
    "Low angle ringside sports photograph of an exhausted female boxer seated "
    "on a stool in the corner after a brutal match, red gloves, black athletic "
    "uniform, arena spotlights, realistic sweat and blood, cinematic documentary "
    "photography, highly detailed"
)
results = []

for run_index in range(args.runs):
    workflow = json.loads(workflow_path.read_text(encoding="utf-8"))
    workflow["41"]["inputs"].update(width=896, height=1152)
    workflow["44"]["inputs"]["seed"] = args.seed_base + run_index
    workflow["45"]["inputs"]["text"] = prompt_text
    workflow["9"]["inputs"]["filename_prefix"] = (
        f"blackwell-attention/{args.label}-{run_index + 1}"
    )
    client_id = str(uuid.uuid4())
    started = time.perf_counter()
    queued = request_json(
        f"{base_url}/prompt", {"prompt": workflow, "client_id": client_id}
    )
    prompt_id = queued["prompt_id"]
    while True:
        history = request_json(f"{base_url}/history/{prompt_id}")
        if prompt_id in history:
            break
        time.sleep(0.5)
    elapsed = time.perf_counter() - started
    status = history[prompt_id].get("status", {})
    outputs = history[prompt_id].get("outputs", {})
    images = outputs.get("9", {}).get("images", [])
    results.append(
        {
            "run": run_index + 1,
            "seconds": elapsed,
            "completed": status.get("completed"),
            "status": status.get("status_str"),
            "images": images,
        }
    )
    print(json.dumps(results[-1]), flush=True)

print(json.dumps({"label": args.label, "results": results}, indent=2))
