# ruff: noqa: T201
"""Sweep one Krea 2 LoRA across strengths on the production Turbo template.

Author-stated strength ranges have repeatedly turned out to be wrong for this
suite (krea2-detail-enhancer collapses at -3 where the author says -5), so a
new LoRA gets a sweep before its catalog range is published. Every case renders
with no companion LoRA so the curve belongs to that LoRA alone, and a strength
of 0 is rendered as a true baseline with no LoRA node injected at all.

Usage:
    python scripts/test_krea2_lora_sweep.py --port 8189 \
        --lora-file krea2-bloomgirls-realism-step00004000-bf16.safetensors \
        --strengths 0,0.4,0.8,1,1.5,2 --out-dir /tmp/krea2-bloomgirls
"""

import argparse
import json
from pathlib import Path

from test_krea2_loras import ROOT, build_case, request_json, run_case

# Deliberately varied: skin and fine fabric detail, a lit interior with text and
# hard edges, and an outdoor scene with foliage and a gradient sky. A style or
# realism LoRA that only acts on one of these is worth knowing about.
SCENES = {
    "portrait": (
        "Candid photograph of a woman in her late twenties standing by a window "
        "in a plain apartment, cotton t-shirt, natural daylight, neutral "
        "expression, sharp focus on the face, realistic skin texture, visible "
        "pores and fine hair"
    ),
    "interior": (
        "Photograph of a small cafe counter at golden hour, espresso machine, "
        "a chalkboard menu reading OPEN, stacked ceramic cups, worn wood grain, "
        "window light from the left, detailed textures"
    ),
    "outdoor": (
        "Photograph of a woman in a linen dress walking a gravel path through "
        "tall grass, distant treeline, overcast sky with a soft gradient, "
        "natural light, full body, documentary style"
    ),
    # Two grade-led scenes that ask for exactly what a film/grain LoRA changes,
    # so a slider has something to act on. Used for the published catalog strips.
    "cat-bath": (
        "film grain, faded color tones, artistic framing, almost cinematic feel, "
        "moody photography, dramatic composition, A close-up, mysterious photo of "
        "a black cat taking a bubble bath. The thick white bath bubbles cover the "
        "entire frame, with only the cat's nose and a little fur around the mouth "
        "poking out. Soft lighting, minimal background, dreamy and surreal "
        "atmosphere. The focus is sharp on the cat's nose while the rest fades "
        "into the foamy texture of the bubbles."
    ),
    "red-portrait": (
        "film grain, faded color tones, low contrast, long shadows, artistic "
        "framing, almost cinematic feel, a photograph of a young woman with dark "
        "makeup and elegant styling, slender petite build, short straight black "
        "hair with bangs framing her face, delicate angular face with high "
        "cheekbones, neutral contemplative expression, head tilted slightly to "
        "the side, wearing a smooth shiny black leather jacket. The background is "
        "a solid deep red, a stark contrast with her black clothing. Long-exposure "
        "technique blurs her figure while her face and shoulders stay relatively "
        "sharp and her body fades into the background, a dreamy ethereal quality. "
        "Small gold hoop earrings. Minimalist composition, moody and artistic, "
        "introspection and quiet strength."
    ),
}


def parse_list(cast):
    def parse(value):
        items = [cast(item.strip()) for item in value.split(",") if item.strip()]
        if not items:
            raise argparse.ArgumentTypeError("at least one value is required")
        return items

    return parse


def label_for(strength):
    if strength == 0:
        return "off"
    sign = "neg" if strength < 0 else "pos"
    return f"{sign}{abs(strength):g}"


def download_image(base_url, image, dest):
    query = f"filename={image['filename']}&subfolder={image.get('subfolder', '')}&type={image.get('type', 'output')}"
    request = f"{base_url}/view?{query}"
    import urllib.request

    with urllib.request.urlopen(request, timeout=120) as response:
        dest.write_bytes(response.read())


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", type=int, default=8189)
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument(
        "--lora-file", required=True, help="filename under models/loras"
    )
    parser.add_argument(
        "--slug", help="output prefix (default: derived from --lora-file)"
    )
    parser.add_argument(
        "--strengths", type=parse_list(float), default=[0, 0.5, 1.0, 1.5, 2.0]
    )
    parser.add_argument(
        "--scenes", type=parse_list(str), default=list(SCENES), help=",".join(SCENES)
    )
    parser.add_argument("--prompt-suffix", default="", help="appended to every prompt")
    parser.add_argument("--seed", type=int, default=73041)
    parser.add_argument("--out-dir", required=True)
    parser.add_argument("--width", type=int, default=896)
    parser.add_argument("--height", type=int, default=1152)
    parser.add_argument("--template", default="workflows/image/krea2_turbo_t2i.json")
    parser.add_argument("--dry-run", action="store_true")
    args = parser.parse_args()

    unknown = [scene for scene in args.scenes if scene not in SCENES]
    if unknown:
        parser.error(
            f"unknown scenes: {', '.join(unknown)}; choose from {', '.join(SCENES)}"
        )

    slug = args.slug or Path(args.lora_file).stem.replace("_", "-").lower()
    template = json.loads((ROOT / args.template).read_text(encoding="utf-8"))
    base_url = f"http://{args.host}:{args.port}"
    out_dir = Path(args.out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)

    if not args.dry_run:
        info = request_json(f"{base_url}/object_info/LoraLoaderModelOnly")
        available = set(
            info["LoraLoaderModelOnly"]["input"]["required"]["lora_name"][0]
        )
        if args.lora_file not in available:
            parser.error(f"{args.lora_file} is not visible to ComfyUI at {base_url}")

    cases = []
    for scene in args.scenes:
        prompt = SCENES[scene] + args.prompt_suffix
        for strength in args.strengths:
            loras = [] if strength == 0 else [(args.lora_file, strength)]
            cases.append((f"{slug}-{scene}_{label_for(strength)}", prompt, loras))

    print(f"{len(cases)} case(s) -> {out_dir}")
    if args.dry_run:
        for label, _, loras in cases:
            print(f"  {label}: {loras}")
        return

    results = []
    for label, prompt, loras in cases:
        graph = build_case(
            template, prompt, args.seed, loras, label, args.width, args.height
        )
        result = run_case(base_url, graph, label)
        for index, image in enumerate(result["images"]):
            suffix = "" if index == 0 else f"-{index}"
            download_image(base_url, image, out_dir / f"{label}{suffix}.png")
        print(f"  {label}: {result['seconds']}s")
        results.append({"label": label, "seconds": result["seconds"], "loras": loras})

    (out_dir / "results.json").write_text(
        json.dumps(
            {"seed": args.seed, "lora": args.lora_file, "cases": results}, indent=2
        ),
        encoding="utf-8",
    )
    print(f"Wrote {out_dir}/results.json")


if __name__ == "__main__":
    main()
