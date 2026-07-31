# ruff: noqa: T201
"""Compare a trigger-word LoRA with and without each advertised phrase.

The matrix separates ordinary prompt response from LoRA response: every trigger
phrase is rendered once without the LoRA and once with it, alongside matched
baseline and LoRA-only cases. All cases for a seed use the same Krea 2 workflow
settings, so the prompt suffix and LoRA attachment are the only changes.

Usage:
    python scripts/test_krea2_lora_triggers.py --port 8189 \
        --out-dir /tmp/krea2-hourglass-trigger-test
"""

import argparse
import json
import urllib.parse
import urllib.request
from pathlib import Path

from test_krea2_loras import ROOT, build_case, run_case

COMMON_PROMPT = (
    "Full-body studio reference photograph of an adult woman in her thirties, "
    "centered in frame from head to bare feet, wearing a fitted long-sleeve gray "
    "athletic top and full-length high-waisted gray leggings, arms relaxed straight "
    "at her sides, neutral upright posture, plain light gray seamless backdrop, even "
    "softbox lighting, 85mm lens, realistic anatomy"
)

VIEW_PROMPTS = {
    "three-quarter": (
        "standing in a neutral front three-quarter view, shoulders and pelvis rotated "
        "45 degrees from the camera"
    ),
    "front": (
        "standing square to the camera in a strict straight-on front view, shoulders "
        "and pelvis facing the camera, feet parallel, no torso twist"
    ),
    "side": (
        "standing in a strict left-facing side profile, shoulders and pelvis exactly "
        "perpendicular to the camera, feet together, no torso twist"
    ),
    "rear": (
        "standing with her back square to the camera in a strict straight-on rear view, "
        "shoulders and pelvis facing directly away, feet parallel, no torso twist"
    ),
    "rear-three-quarter": (
        "standing in a rear three-quarter view, shoulders and pelvis rotated exactly 45 "
        "degrees away from the camera, looking slightly over one shoulder, no torso twist"
    ),
}

DEFAULT_TRIGGERS = (
    "wide hips and narrow waist",
    "big ass and narrow waist",
)


def parse_seeds(value):
    try:
        seeds = [int(seed.strip()) for seed in value.split(",") if seed.strip()]
    except ValueError as exc:
        raise argparse.ArgumentTypeError(
            "seeds must be comma-separated integers"
        ) from exc
    if not seeds:
        raise argparse.ArgumentTypeError("at least one seed is required")
    return seeds


def parse_views(value):
    views = [view.strip() for view in value.split(",") if view.strip()]
    invalid = [view for view in views if view not in VIEW_PROMPTS]
    if invalid:
        raise argparse.ArgumentTypeError(
            f"unknown views: {', '.join(invalid)}; choose from {', '.join(VIEW_PROMPTS)}"
        )
    if not views:
        raise argparse.ArgumentTypeError("at least one view is required")
    return views


def download_image(base_url, image, destination):
    query = urllib.parse.urlencode(
        {
            "filename": image["filename"],
            "subfolder": image.get("subfolder", ""),
            "type": image.get("type", "output"),
        }
    )
    with urllib.request.urlopen(f"{base_url}/view?{query}", timeout=120) as response:
        destination.write_bytes(response.read())


def matrix(trigger_a, trigger_b, tensor_file, strength):
    both = f"{trigger_a}, {trigger_b}"
    lora = [(tensor_file, strength)]
    return (
        ("baseline", "", []),
        ("lora-only", "", lora),
        ("trigger-a-only", trigger_a, []),
        ("lora-trigger-a", trigger_a, lora),
        ("trigger-b-only", trigger_b, []),
        ("lora-trigger-b", trigger_b, lora),
        ("both-triggers-only", both, []),
        ("lora-both-triggers", both, lora),
    )


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", type=int, default=8189)
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--out-dir", default="/tmp/krea2-hourglass-trigger-test")
    parser.add_argument(
        "--seeds", type=parse_seeds, default=parse_seeds("73041,73042,73043")
    )
    parser.add_argument(
        "--views", type=parse_views, default=parse_views("three-quarter")
    )
    parser.add_argument("--strength", type=float, default=0.8)
    parser.add_argument("--width", type=int, default=896)
    parser.add_argument("--height", type=int, default=1152)
    parser.add_argument("--steps", type=int, default=8)
    parser.add_argument("--tensor-file", default="pawg_krea2.safetensors")
    parser.add_argument("--trigger-a", default=DEFAULT_TRIGGERS[0])
    parser.add_argument("--trigger-b", default=DEFAULT_TRIGGERS[1])
    parser.add_argument("--template", default="workflows/image/krea2_turbo_t2i.json")
    parser.add_argument("--dry-run", action="store_true")
    args = parser.parse_args()

    template = json.loads((ROOT / args.template).read_text(encoding="utf-8"))
    template["44"]["inputs"]["steps"] = args.steps
    base_url = f"http://{args.host}:{args.port}"
    cases = matrix(args.trigger_a, args.trigger_b, args.tensor_file, args.strength)
    out_dir = Path(args.out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    results = []

    total = len(args.views) * len(args.seeds) * len(cases)
    index = 0
    for view in args.views:
        base_prompt = f"{COMMON_PROMPT}, {VIEW_PROMPTS[view]}"
        for seed in args.seeds:
            for label, prompt_suffix, loras in cases:
                index += 1
                prompt = (
                    base_prompt
                    if not prompt_suffix
                    else f"{base_prompt}, {prompt_suffix}"
                )
                full_label = f"{view}/seed-{seed}/{label}"
                print(f"[{index}/{total}] {full_label}")
                if args.dry_run:
                    results.append(
                        {
                            "view": view,
                            "label": label,
                            "seed": seed,
                            "prompt": prompt,
                            "loras": loras,
                        }
                    )
                    continue

                graph = build_case(
                    template,
                    prompt,
                    seed,
                    loras,
                    full_label,
                    args.width,
                    args.height,
                )
                try:
                    result = run_case(base_url, graph, full_label)
                    image_paths = []
                    for image_index, image in enumerate(result["images"]):
                        suffix = (
                            "" if len(result["images"]) == 1 else f"-{image_index + 1}"
                        )
                        destination = (
                            out_dir / f"{view}-seed-{seed}-{label}{suffix}.png"
                        )
                        download_image(base_url, image, destination)
                        image_paths.append(destination.name)
                    results.append(
                        {
                            "view": view,
                            "label": label,
                            "seed": seed,
                            "seconds": result["seconds"],
                            "prompt": prompt,
                            "loras": loras,
                            "images": image_paths,
                        }
                    )
                except Exception as exc:  # noqa: BLE001 - finish the matrix and report all failures
                    print(f"    FAILED: {exc}")
                    results.append(
                        {"view": view, "label": label, "seed": seed, "error": str(exc)}
                    )

    (out_dir / "results.json").write_text(
        json.dumps(results, indent=2), encoding="utf-8"
    )
    failed = [result for result in results if "error" in result]
    print(f"\n{len(results) - len(failed)}/{len(results)} succeeded")
    if failed:
        raise SystemExit(1)


if __name__ == "__main__":
    main()
