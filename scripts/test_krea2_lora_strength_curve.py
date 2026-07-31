# ruff: noqa: T201
"""Measure the Krea 2 Hourglass LoRA strength curve on varied stress scenes.

Each strength is rendered with no companion LoRA, isolating the Hourglass
LoRA's own onset, saturation, pose drift, and failure modes. The default uses
one fixed seed across substantially different prompts so GPU time tests
prompt generalization instead of seed variance.

Usage:
    python scripts/test_krea2_lora_strength_curve.py --port 8189 \
        --out-dir /tmp/krea2-hourglass-strength-test
"""

import argparse
import json
from pathlib import Path

from test_krea2_lora_realistic_prompts import (
    HOURGLASS_FILE,
    PROMPTS,
    WHITE_STUDIO_TRIGGER_BASE,
)
from test_krea2_lora_triggers import download_image, parse_seeds
from test_krea2_loras import ROOT, build_case, run_case

SCENES = {
    "white-studio": WHITE_STUDIO_TRIGGER_BASE,
    "beach-rear": PROMPTS["beach-rear"],
    "spanish-cottage": PROMPTS["spanish-cottage"],
    "poolside": PROMPTS["poolside"],
    "alien-rear": """Photo of an adult woman alien from the 'Aliens' franchise by H. R. Giger, standing with her back to the camera and looking back, on a pure white background. She has a huge black ass covered by a latex skin-tight suit emphasizing her curvy body, and high-platform black latex thigh-high shoes. Jet-black glistening skin, long head.""",
    "forest-prone": """An illustration of a slender 21-year-old Native American woman with a slim upper body and an extremely disproportionately curvy lower body. Her body is facing to the side of the viewer and she is lying down in the prone position. Her entire body is in view and far away from the viewer. She is in an open grass field in the middle of a wooded forest. Her body proportions are comically exaggerated with a slim upper body, an IMPOSSIBLY narrow waist, IMPOSSIBLY wide hips, comically thick thighs, and an IMPOSSIBLY gigantic butt. Her butt is absurdly round and defined as if she has a BBL. She has an impossibly deep butt crack. She has thick legs. She has long, straight black hair with three eagle feathers in it. Her eyes are extremely large. The irises of her eyes are a bright hazel color. She is wearing a bikini top made of finely knitted tan string that is joined in the middle with a turquoise stone. She also wears a miniskirt made of loose tan string. She has golden bracelets around her upper arm and earrings made of red fibers with a turquoise gem attached. She wears moccasins made of leather straps that wrap around her calves. She looks up at the viewer with a seductive expression on her face and her mouth closed. One arm rests on the ground while her chin rests in the palm of her other hand. Her fingernails are manicured. She has red face paint around her eyes and cheeks. (extremely wide hips and narrow waist. extremely big ass and narrow waist:1.2).""",
}


def parse_strengths(value):
    try:
        strengths = [float(item.strip()) for item in value.split(",") if item.strip()]
    except ValueError as exc:
        raise argparse.ArgumentTypeError(
            "strengths must be comma-separated numbers"
        ) from exc
    if not strengths:
        raise argparse.ArgumentTypeError("at least one strength is required")
    return strengths


def parse_scenes(value):
    scenes = [item.strip() for item in value.split(",") if item.strip()]
    invalid = [scene for scene in scenes if scene not in SCENES]
    if invalid:
        raise argparse.ArgumentTypeError(
            f"unknown scenes: {', '.join(invalid)}; choose from {', '.join(SCENES)}"
        )
    if not scenes:
        raise argparse.ArgumentTypeError("at least one scene is required")
    return scenes


def strength_label(strength):
    return f"{strength:g}".replace(".", "p")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", type=int, default=8189)
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--out-dir", default="/tmp/krea2-hourglass-strength-test")
    parser.add_argument("--seeds", type=parse_seeds, default=parse_seeds("73041"))
    parser.add_argument(
        "--scenes",
        type=parse_scenes,
        default=parse_scenes("alien-rear,poolside"),
    )
    parser.add_argument(
        "--strengths",
        type=parse_strengths,
        default=parse_strengths("-1.5,-1.2,-1.0,-0.7,-0.4,0,0.4,0.7,0.8,1.0,1.2,1.5"),
    )
    parser.add_argument("--width", type=int, default=896)
    parser.add_argument("--height", type=int, default=1152)
    parser.add_argument("--steps", type=int, default=8)
    parser.add_argument("--template", default="workflows/image/krea2_turbo_t2i.json")
    parser.add_argument("--dry-run", action="store_true")
    args = parser.parse_args()

    template = json.loads((ROOT / args.template).read_text(encoding="utf-8"))
    template["44"]["inputs"]["steps"] = args.steps
    base_url = f"http://{args.host}:{args.port}"
    out_dir = Path(args.out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    results = []
    cases = [
        (scene, prompt, seed, strength)
        for scene in args.scenes
        for prompt in (SCENES[scene],)
        for seed in args.seeds
        for strength in args.strengths
    ]

    for index, (scene, prompt, seed, strength) in enumerate(cases, start=1):
        value_label = strength_label(strength)
        full_label = f"strength/{scene}/seed-{seed}/strength-{value_label}"
        loras = []
        if strength != 0:
            loras.append((HOURGLASS_FILE, strength))
        print(f"[{index}/{len(cases)}] {full_label}")

        base_result = {
            "scene": scene,
            "seed": seed,
            "strength": strength,
            "prompt": prompt,
            "loras": loras,
        }
        if args.dry_run:
            results.append(base_result)
            continue

        graph = build_case(
            template, prompt, seed, loras, full_label, args.width, args.height
        )
        try:
            result = run_case(base_url, graph, full_label)
            image_paths = []
            for image_index, image in enumerate(result["images"]):
                suffix = "" if len(result["images"]) == 1 else f"-{image_index + 1}"
                destination = out_dir / (
                    f"{scene}-seed-{seed}-strength-{value_label}{suffix}.png"
                )
                download_image(base_url, image, destination)
                image_paths.append(destination.name)
            results.append(
                {
                    **base_result,
                    "seconds": result["seconds"],
                    "images": image_paths,
                }
            )
        except Exception as exc:  # noqa: BLE001 - finish the curve and report all failures
            print(f"    FAILED: {exc}")
            results.append({**base_result, "error": str(exc)})

    (out_dir / "results.json").write_text(
        json.dumps(results, indent=2), encoding="utf-8"
    )
    failed = [result for result in results if "error" in result]
    print(f"\n{len(results) - len(failed)}/{len(results)} succeeded")
    if failed:
        raise SystemExit(1)


if __name__ == "__main__":
    main()
