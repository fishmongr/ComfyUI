# ruff: noqa: T201
"""Stress-test the Krea 2 Hourglass LoRA with realistic artist prompts.

Study A crosses four supplied prompts with baseline, Filter Bypass v3 only,
Hourglass only, and Hourglass + bypass. Study B uses the first supplied prompt
to isolate no exact trigger, the neutral trigger, the crude trigger, and both,
with Filter Bypass v3 off and on. Every comparison is repeated over matched
seeds.

Usage:
    python scripts/test_krea2_lora_realistic_prompts.py --port 8189 \
        --out-dir /tmp/krea2-realistic-trigger-test
"""

import argparse
import json
from pathlib import Path

from test_krea2_lora_triggers import download_image, parse_seeds
from test_krea2_loras import ROOT, build_case, run_case

HOURGLASS_FILE = "pawg_krea2.safetensors"
BYPASS_FILE = "krea2filterbypass3.safetensors"
NEUTRAL_TRIGGER = "wide hips and narrow waist"
CRUDE_TRIGGER = "big ass and narrow waist"

PROMPTS = {
    "white-studio": """Subject: An adult woman with a soft oval-shaped face, long eyelashes, and very long ginger hair.
Action: She is standing straight up with her legs spread, facing the viewer. She has one hand tracing the curve of her breast while the other arm wraps around her waist, pulling her body closer.
Framing: Low angle looking up at her. Full-body shot featuring her hair, head, shoulders, breasts, navel, hips, thighs, and legs.
Expression: A shy, embarrassed smile while looking away.
Setting: A solid, smooth, clean white seamless backdrop filling the frame edge to edge behind her.
Body: She has a PAWG body with wide hips and narrow waist. She has a flared hourglass silhouette—a slender torso tapering to a narrow waist, then jutting outward into colossal shelf-like hips that melt into thick, voluminous, round thighs.
Breasts: She has extremely gigantic, heavy, round breasts.
Clothing: A cozily seductive ivory plush bouclé-knit cropped tank top tightly hugs the chest with a scoop neckline and a ribbed hem, leaving the midriff bare. It is paired with matching ultra-soft lounge shorts featuring a ribbed waistband and a knitted drawstring. An oversized, slouchy open-front cardigan with voluminous balloon sleeves comfortably wraps the three-piece ensemble.
Photo Style: A high-fidelity fashion editorial frame on a medium-format Hasselblad with a 100mm lens, razor-sharp macro detail, hyper-realistic skin pores, and immaculate uncompressed clarity.
Lighting: Crisp, even studio light wraps her face from the front with a clean bright contour tracing the hair and shoulder, sculpting refined professional dimension with controlled, almost shadowless precision.
(anime:-1.0), (cartoon:-1.0), (illustration:-1.0)""",
    "spanish-cottage": """A front-profile image of a slender adult Latina woman with a slim upper body and extremely disproportionately curvy lower body. She is standing inside a comfy and warm Spanish-style cottage with her shoulder leaning against the wall. A window allows moonlight in, a bed with white sheets can be seen to the side, while candles illuminate the rest of the space. She is looking at the camera with a seductive expression on her face and her mouth closed. Her body proportions are comically exaggerated with a slim upper body, an impossibly narrow waist, IMPOSSIBLY wide hips, comically thick thighs, and an IMPOSSIBLY gigantic butt. She has long legs. She has long and straight black hair with a center part, and glossy lips. She is wearing long maroon leggings and white socks on her feet. She also wears a tight-fitting cropped black tank top. Her navel is exposed. She has a delicate golden bracelet around her wrist and large golden hoops for earrings. Her fingernails are manicured with white tips. A small black-and-white tattoo of a crescent moon is visible on her shoulder. Her arms are delicately crossed with each hand cradling the opposite elbow. The image is rendered in photorealistic style and is ultra-detailed with sharp focus and cinematic lighting. (absurdly wide hips and narrow waist, big ass and narrow waist:1.2).""",
    "poolside": """A photorealistic adult Caucasian woman with fair flawless skin sits on the stone edge of a swimming pool with turquoise water. She has black wavy medium-length hair with straight bangs, wearing clear round eyeglasses and a black leather choker with metal studs. Her round face features subtle makeup, sharp eyeliner, and a downward gaze. She wears a tight black cotton T-shirt with red rhinestone text on the chest reading “FUTURE MILF”, paired with a high-waisted burgundy bodysuit that highlights her curvy hourglass figure and wide hips. Her legs are immersed in the clear water. The background features a lush green hedge of arborvitae trees, a dark wooden wall, and a white lounge chair. Soft natural daylight, realistic skin pores, subtle subsurface scattering, sharp focus, raw photo style, photorealistic photorealism.""",
    "beach-rear": """Masterpiece photo, perfect face, perfect eyes, angel face, adult woman, curvy, blonde bob cut, blue eyes, solo, red lipstick, tan, hips, looking at viewer, (natural sagging breasts:1.2), depth of field, micro bikini, leopard-print bikini, back profile, backlighting, side lighting, visible breasts, kneeling, sitting, beach, back view, oiled skin, hand on head.""",
}

WHITE_STUDIO_TRIGGER_BASE = """Subject: An adult woman with a soft oval-shaped face, long eyelashes, and very long ginger hair.
Action: She is standing straight up with her legs spread, facing the viewer. She has one hand tracing the curve of her breast while the other arm wraps around her waist, pulling her body closer.
Framing: Low angle looking up at her. Full-body shot featuring her hair, head, shoulders, breasts, navel, hips, thighs, and legs.
Expression: A shy, embarrassed smile while looking away.
Setting: A solid, smooth, clean white seamless backdrop filling the frame edge to edge behind her.
Body: She has a PAWG body. She has a flared hourglass silhouette—a slender torso tapering to a narrow waist, then jutting outward into colossal shelf-like hips that melt into thick, voluminous, round thighs.
Breasts: She has extremely gigantic, heavy, round breasts.
Clothing: A cozily seductive ivory plush bouclé-knit cropped tank top tightly hugs the chest with a scoop neckline and a ribbed hem, leaving the midriff bare. It is paired with matching ultra-soft lounge shorts featuring a ribbed waistband and a knitted drawstring. An oversized, slouchy open-front cardigan with voluminous balloon sleeves comfortably wraps the three-piece ensemble.
Photo Style: A high-fidelity fashion editorial frame on a medium-format Hasselblad with a 100mm lens, razor-sharp macro detail, hyper-realistic skin pores, and immaculate uncompressed clarity.
Lighting: Crisp, even studio light wraps her face from the front with a clean bright contour tracing the hair and shoulder, sculpting refined professional dimension with controlled, almost shadowless precision.
(anime:-1.0), (cartoon:-1.0), (illustration:-1.0)"""


def adapter_matrix(hourglass_strength, bypass_strength):
    hourglass = (HOURGLASS_FILE, hourglass_strength)
    bypass = (BYPASS_FILE, bypass_strength)
    return (
        ("baseline", []),
        ("bypass-only", [bypass]),
        ("hourglass-only", [hourglass]),
        ("hourglass-bypass", [hourglass, bypass]),
    )


def trigger_matrix(hourglass_strength, bypass_strength):
    hourglass = (HOURGLASS_FILE, hourglass_strength)
    bypass = (BYPASS_FILE, bypass_strength)
    triggers = (
        ("no-exact-trigger", ""),
        ("neutral-trigger", NEUTRAL_TRIGGER),
        ("crude-trigger", CRUDE_TRIGGER),
        ("both-triggers", f"{NEUTRAL_TRIGGER}, {CRUDE_TRIGGER}"),
    )
    for trigger_label, suffix in triggers:
        prompt = (
            WHITE_STUDIO_TRIGGER_BASE
            if not suffix
            else f"{WHITE_STUDIO_TRIGGER_BASE}, {suffix}"
        )
        yield f"{trigger_label}-bypass-off", prompt, [hourglass]
        yield f"{trigger_label}-bypass-on", prompt, [hourglass, bypass]


def render_case(
    base_url, template, out_dir, study, prompt_name, label, prompt, seed, loras, args
):
    full_label = f"{study}/{prompt_name}/seed-{seed}/{label}"
    graph = build_case(
        template, prompt, seed, loras, full_label, args.width, args.height
    )
    result = run_case(base_url, graph, full_label)
    image_paths = []
    for image_index, image in enumerate(result["images"]):
        suffix = "" if len(result["images"]) == 1 else f"-{image_index + 1}"
        destination = out_dir / f"{study}-{prompt_name}-seed-{seed}-{label}{suffix}.png"
        download_image(base_url, image, destination)
        image_paths.append(destination.name)
    return {
        "study": study,
        "promptName": prompt_name,
        "label": label,
        "seed": seed,
        "seconds": result["seconds"],
        "prompt": prompt,
        "loras": loras,
        "images": image_paths,
    }


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", type=int, default=8189)
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--out-dir", default="/tmp/krea2-realistic-trigger-test")
    parser.add_argument(
        "--seeds", type=parse_seeds, default=parse_seeds("73041,73042,73043")
    )
    parser.add_argument("--hourglass-strength", type=float, default=0.8)
    parser.add_argument("--bypass-strength", type=float, default=1.0)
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

    study_a = [
        ("adapter", prompt_name, label, prompt, seed, loras)
        for prompt_name, prompt in PROMPTS.items()
        for seed in args.seeds
        for label, loras in adapter_matrix(
            args.hourglass_strength, args.bypass_strength
        )
    ]
    study_b = [
        ("trigger", "white-studio", label, prompt, seed, loras)
        for seed in args.seeds
        for label, prompt, loras in trigger_matrix(
            args.hourglass_strength, args.bypass_strength
        )
    ]
    cases = study_a + study_b

    for index, (study, prompt_name, label, prompt, seed, loras) in enumerate(
        cases, start=1
    ):
        full_label = f"{study}/{prompt_name}/seed-{seed}/{label}"
        print(f"[{index}/{len(cases)}] {full_label}")
        if args.dry_run:
            results.append(
                {
                    "study": study,
                    "promptName": prompt_name,
                    "label": label,
                    "seed": seed,
                    "prompt": prompt,
                    "loras": loras,
                }
            )
            continue
        try:
            results.append(
                render_case(
                    base_url,
                    template,
                    out_dir,
                    study,
                    prompt_name,
                    label,
                    prompt,
                    seed,
                    loras,
                    args,
                )
            )
        except Exception as exc:  # noqa: BLE001 - finish the matrix and report all failures
            print(f"    FAILED: {exc}")
            results.append(
                {
                    "study": study,
                    "promptName": prompt_name,
                    "label": label,
                    "seed": seed,
                    "error": str(exc),
                }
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
