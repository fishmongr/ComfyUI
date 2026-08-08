# ruff: noqa: T201

"""Run a bundled MiniMax H3 diagnostic and report time plus peak CUDA memory.

ComfyUI must already be running on the same NVIDIA test host. This script only
submits the prompt and observes it; model downloads and worker lifecycle remain
explicit operator steps. Because it bypasses the distributed worker and normal
installer lifecycle, its results are always diagnostic/non-parity and must not
support release, eligibility, pricing, OOM, or ETA conclusions.
"""

import argparse
import hashlib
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
parser.add_argument("--variant", choices=("t2v", "i2v", "flf2v"))
parser.add_argument(
    "--turbo",
    action="store_true",
    default=None,
    help="use the LightX2V v0.1 Turbo LoRA graph (4-step sampling with native AV scheduling)",
)
parser.add_argument(
    "--graph",
    choices=("t2v", "i2v", "flf2v", "t2v_turbo", "i2v_turbo", "flf2v_turbo"),
    help="exact workflow stem under workflows/minimax-h3; it must agree with "
    "--variant and --turbo when those selectors are also supplied",
)
parser.add_argument("--steps", type=int, help="override the scheduler step count")
parser.add_argument(
    "--sampler", help="override node 31 sampler for diagnostic comparison"
)
parser.add_argument("--lora", help="override the turbo LoRA filename")
parser.add_argument("--lora-strength", type=float, help="override the LoRA strength")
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
graph_variant = args.graph.removesuffix("_turbo") if args.graph else None
graph_turbo = bool(args.graph and args.graph.endswith("_turbo"))
if args.graph and args.variant and args.variant != graph_variant:
    parser.error(f"--graph {args.graph} does not match --variant {args.variant}")
if args.graph and args.turbo is not None and args.turbo != graph_turbo:
    selector = "--turbo" if graph_turbo else "non-Turbo selection"
    parser.error(f"--graph {args.graph} does not match {selector}")

variant = graph_variant or args.variant or "t2v"
turbo = graph_turbo if args.graph else bool(args.turbo)
graph_name = args.graph or (f"{variant}_turbo" if turbo else variant)
workflow_path = root / "workflows" / "minimax-h3" / f"{graph_name}.json"
workflow_bytes = workflow_path.read_bytes()
workflow = json.loads(workflow_bytes)

if variant != "t2v" and not args.input_image:
    parser.error(f"--input-image is required for {variant}")
if variant == "flf2v" and not args.end_image:
    parser.error("--end-image is required for flf2v")
if not turbo and (args.lora is not None or args.lora_strength is not None):
    parser.error("LoRA overrides are valid only with a Turbo graph")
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
if args.steps is not None:
    workflow["30"]["inputs"]["steps"] = args.steps
if args.sampler is not None:
    workflow["31"]["inputs"]["sampler_name"] = args.sampler
if args.lora is not None:
    workflow["15"]["inputs"]["lora_name"] = args.lora
if args.lora_strength is not None:
    workflow["15"]["inputs"]["strength_model"] = args.lora_strength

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
        "validation_class": "diagnostic_non_parity",
        "production_parity": False,
        "release_claims_permitted": False,
        "warning": (
            "Direct ComfyUI prompt submission bypasses the production worker and "
            "installer lifecycle. Retest through the deploy candidate's normal "
            "--workers= path before making release, ETA, VRAM, or eligibility claims."
        ),
        "label": args.label,
        "variant": variant,
        "turbo": turbo,
        "graph": graph_name,
        "workflow_source": str(workflow_path.relative_to(root)),
        "workflow_sha256": hashlib.sha256(workflow_bytes).hexdigest(),
        "effective_workflow": {
            "steps": workflow["30"]["inputs"]["steps"],
            "sampler": workflow["31"]["inputs"]["sampler_name"],
            "scheduler": workflow["30"]["inputs"]["scheduler"],
            "fps": workflow["50"]["inputs"]["fps"],
            "lora": workflow.get("15", {}).get("inputs", {}).get("lora_name"),
            "lora_strength": workflow.get("15", {})
            .get("inputs", {})
            .get("strength_model"),
        },
        "prompt_id": prompt_id,
        "seconds": round(elapsed, 3),
        "peak_compute_vram_mib": peak_vram_mib,
        "status": status.get("status_str"),
        "completed": status.get("completed"),
        "width": args.width,
        "height": args.height,
        "frames": args.frames,
        "fps": workflow["50"]["inputs"]["fps"],
        "seed": args.seed,
        "outputs": outputs,
    }
    if args.report:
        args.report.parent.mkdir(parents=True, exist_ok=True)
        args.report.write_text(json.dumps(result, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(result, indent=2), flush=True)
    raise SystemExit(0 if status.get("completed") else 2)

raise SystemExit("Timed out")
