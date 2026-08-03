# ruff: noqa: T201

"""Run a bundled MiniMax H3 prompt and report time plus peak CUDA memory.

ComfyUI must already be running on the same NVIDIA test host. This script only
submits the prompt and observes it; model downloads and worker lifecycle remain
explicit operator steps.
"""

import argparse
import json
import subprocess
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


def used_vram_mib():
    try:
        output = subprocess.check_output(
            [
                "nvidia-smi",
                "--query-compute-apps=used_memory",
                "--format=csv,noheader,nounits",
            ],
            text=True,
            timeout=5,
        )
    except (FileNotFoundError, subprocess.SubprocessError):
        return None
    values = [
        int(line.strip()) for line in output.splitlines() if line.strip().isdigit()
    ]
    return sum(values) if values else 0


parser = argparse.ArgumentParser()
parser.add_argument("--port", type=int, default=8190)
parser.add_argument("--variant", choices=("t2v", "i2v", "flf2v"), default="t2v")
parser.add_argument("--label", required=True)
parser.add_argument("--prompt", required=True)
parser.add_argument("--input-image")
parser.add_argument("--end-image")
parser.add_argument("--frames", type=int, default=124)
parser.add_argument("--width", type=int, default=1344)
parser.add_argument("--height", type=int, default=768)
parser.add_argument("--seed", type=int, default=42)
parser.add_argument("--timeout", type=int, default=7200)
parser.add_argument("--report", type=Path)
args = parser.parse_args()

root = Path(__file__).resolve().parents[1]
workflow = json.loads(
    (root / "workflows" / "minimax-h3" / f"{args.variant}.json").read_text(
        encoding="utf-8"
    )
)
if args.variant != "t2v" and not args.input_image:
    parser.error(f"--input-image is required for {args.variant}")
if args.variant == "flf2v" and not args.end_image:
    parser.error("--end-image is required for flf2v")
if args.input_image:
    workflow["5"]["inputs"]["image"] = args.input_image
if args.end_image:
    workflow["6"]["inputs"]["image"] = args.end_image
workflow["20"]["inputs"].update(
    prompt=args.prompt,
    width=args.width,
    height=args.height,
    length=args.frames,
)
workflow["32"]["inputs"]["noise_seed"] = args.seed
workflow["60"]["inputs"]["filename_prefix"] = f"video/{args.label}"

base_url = f"http://127.0.0.1:{args.port}"
started = time.perf_counter()
queued = request_json(
    base_url, "/prompt", {"prompt": workflow, "client_id": str(uuid.uuid4())}
)
prompt_id = queued["prompt_id"]
peak_vram_mib = used_vram_mib()

while time.perf_counter() - started < args.timeout:
    current_vram_mib = used_vram_mib()
    if current_vram_mib is not None:
        peak_vram_mib = max(peak_vram_mib or 0, current_vram_mib)

    history = request_json(base_url, f"/history/{prompt_id}")
    if prompt_id not in history:
        time.sleep(1)
        continue

    entry = history[prompt_id]
    elapsed = time.perf_counter() - started
    status = entry.get("status", {})
    outputs = []
    for node_output in entry.get("outputs", {}).values():
        for key in ("images", "video", "videos", "gifs", "audio"):
            for item in node_output.get(key, []):
                outputs.append(item.get("filename"))
    result = {
        "label": args.label,
        "variant": args.variant,
        "prompt_id": prompt_id,
        "seconds": round(elapsed, 3),
        "peak_compute_vram_mib": peak_vram_mib,
        "status": status.get("status_str"),
        "completed": status.get("completed"),
        "width": args.width,
        "height": args.height,
        "frames": args.frames,
        "fps": 24,
        "seed": args.seed,
        "outputs": outputs,
    }
    if args.report:
        args.report.parent.mkdir(parents=True, exist_ok=True)
        args.report.write_text(json.dumps(result, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(result, indent=2), flush=True)
    raise SystemExit(0 if status.get("completed") else 2)

raise SystemExit("Timed out")
