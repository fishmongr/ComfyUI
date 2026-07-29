"""Run fixed-input stock/PrunaVAED comparisons for LTX-2.3 workflows."""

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


def run(base_url, workflow, timeout, label):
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
            time.sleep(0.5)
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
            "label": label,
            "prompt_id": prompt_id,
            "seconds": time.perf_counter() - started,
            "completed": status.get("completed"),
            "outputs": outputs,
        }
        sys.stdout.write(f"{json.dumps(result)}\n")
        sys.stdout.flush()
        if not status.get("completed"):
            raise RuntimeError(json.dumps(entry, indent=2))
        return
    raise TimeoutError(prompt_id)


def replace_vae(workflow, vae_name, loader_id):
    workflow = deepcopy(workflow)
    workflow[loader_id] = {
        "inputs": {"vae_name": vae_name},
        "class_type": "VAELoader",
        "_meta": {"title": f"Benchmark VAE: {vae_name}"},
    }
    for node in workflow.values():
        inputs = node.get("inputs", {})
        for key, value in list(inputs.items()):
            if value == ["12", 0]:
                inputs[key] = [loader_id, 0]
    workflow.pop("12", None)
    return workflow


def audio_id(root):
    workflow = json.loads((root / "workflows/ltx23/ia2v_distilled.json").read_text())
    workflow["15"]["inputs"]["image"] = "prunavae-audio-id.jpg"
    workflow["90"]["inputs"]["audio"] = "prunavae-audio-id.m4a"
    workflow["20"]["inputs"]["text"] = (
        "[VISUAL]: Medium close-up of a man with short graying hair and a trimmed "
        "beard, seated astride a matte black cruiser motorcycle on an urban street "
        "at dusk. He wears a heavily distressed brown leather jacket, black t-shirt, "
        "dark jeans, and brown work boots. His hands grip the chrome handlebars. "
        "Initially, he looks forward with a neutral, focused expression, then turns "
        "to look directly at the camera and speaks with a confident, friendly tone. "
        "The scene is lit by ambient twilight, warm orange streetlights, and glowing "
        "pink neon signage from a storefront to the right, casting reflections on "
        "the wet asphalt and polished chrome of the bike's headlight, exhaust, and "
        "fork tubes. The composition centers the rider and motorcycle slightly left "
        "of frame, with blurred city buildings and moving vehicle headlights in the "
        "background creating depth, while the foreground road surface shows streaked "
        "motion blur textures under low-angle lighting. After speaking, he smiles, "
        "grips the handlebars tightly, and the motorcycle speeds forward. The camera "
        "follows the motorcycle moving away into the distance. [SPEECH]: Hey Mark, "
        "it's Mark, I just wanted to show you how easy it is to make digital avatars "
        "and clone voices in Sog-knee AI. Pretty sweet, lets rock and roll! [SOUNDS]: "
        "Confident, friendly male voice, clear and close mic proximity. Ambient urban "
        "street noise, distant traffic hum, and city ambience. Loud engine revs as "
        "the motorcycle accelerates, followed by the sound of the bike speeding away "
        "into the distance."
    )
    workflow["30"]["inputs"].update(width=544, height=960, length=297)
    workflow["91"]["inputs"].update(start_index=0.0, duration=12.0)
    workflow["41"]["inputs"]["noise_seed"] = 392459563371087
    workflow["49"] = {
        "inputs": {
            "image": ["50", 0],
            "width": 1080,
            "height": 1920,
            "x": 4,
            "y": 0,
        },
        "class_type": "ImageCrop",
        "_meta": {"title": "Crop 1088x1920 to requested 1080x1920"},
    }
    workflow["60"]["inputs"]["images"] = ["49", 0]
    return workflow


def transition(root):
    workflow = json.loads((root / "workflows/ltx23/i2v_keyframes.json").read_text())
    workflow["15"]["inputs"]["image"] = "prunavae-transition-start.png"
    workflow["16"]["inputs"]["image"] = "prunavae-transition-end.png"
    workflow["20"]["inputs"]["text"] = (
        "a couple posing at a round hobbit-house doorway in Hobbiton seamlessly "
        "transforms into a group of Maori warriors performing a haka in a lush green "
        "forest, smooth cinematic morph transition, consistent natural lighting, "
        "zhuanchang"
    )
    workflow["24"]["inputs"].update(width=640, height=416, length=97)
    workflow["34"]["inputs"]["frames_number"] = 97
    workflow["41"]["inputs"]["noise_seed"] = 392459563371087
    workflow["900"] = {
        "inputs": {
            "model": ["11", 0],
            "lora_name": "ltx2.3-transition.safetensors",
            "strength_model": 1.0,
        },
        "class_type": "LoraLoaderModelOnly",
        "_meta": {"title": "LTX-2.3 Transition LoRA"},
    }
    workflow["42"]["inputs"]["model"] = ["900", 0]
    workflow["82"]["inputs"]["model"] = ["900", 0]
    return workflow


def v2v_depth(root):
    workflow = json.loads((root / "workflows/ltx23/v2v_depth.json").read_text())
    workflow["16"]["inputs"]["file"] = "prunavae-v2v-source.mp4"
    workflow["16b"]["inputs"]["length"] = 97
    workflow["16s"]["inputs"].update(width=576, height=320)
    workflow["20"]["inputs"]["text"] = (
        "The motorcycle rider continues naturally through the neon-lit city street, "
        "cinematic motion, realistic reflections, stable geometry and smooth movement."
    )
    workflow["24"]["inputs"].update(width=576, height=320, length=97)
    workflow["32"]["inputs"]["frame_rate"] = 24
    workflow["34"]["inputs"].update(frames_number=97, frame_rate=24)
    workflow["41"]["inputs"]["noise_seed"] = 392459563371087
    return workflow


def i2v_pores(root):
    workflow = json.loads((root / "workflows/ltx23/i2v.json").read_text())
    workflow["15"]["inputs"]["image"] = "prunavae-i2v-pores.png"
    workflow["20"]["inputs"]["text"] = (
        "A cinematic scene of A close-up portrait captures a Black woman with rich, "
        "warm-toned skin densely speckled with dark brown freckles across her forehead, "
        "nose, and cheeks; her face is angled slightly left, eyes gazing directly at "
        "the viewer with a calm, neutral expression, lips parted just enough to reveal "
        "a hint of teeth, coated in glossy nude-pink lip gloss that catches the light. "
        "Her eyebrows are neatly shaped and filled in with dark brown pigment, framing "
        "deep-set hazel-brown eyes accentuated by long, curled lashes and subtle "
        "shimmering eyeshadow on the lids. The scene is lit by soft, diffused studio "
        "lighting from the front-left, casting gentle highlights along the bridge of "
        "her nose, cheekbones, and cupid’s bow, while the background remains a smooth, "
        "matte beige wall, allowing all focus to rest on the luminous texture of her "
        "skin — visibly hydrated, slightly dewy, with fine pores and natural sheen "
        "emphasized under even illumination. The woman turns her head slightly, "
        "looking directly at the camera with a confident, sassy expression. She slowly "
        'says, "Hey fam, check out the new LTX 2 dot 3 update to Sog Knee video. '
        'Image to video in Sogni never looked so good! I mean damn." Her lips move '
        "with emphasis and sass, and she breaks into a warm, genuine smile at the end. "
        "The camera performs a slow, smooth pan out, revealing more of her presence "
        "and adding a cinematic feel. Soft, lush human emotion radiates from her face. "
        "The footage remains smooth and stabilised throughout."
    )
    workflow["30"]["inputs"].update(width=544, height=960, length=337)
    workflow["32"]["inputs"]["frame_rate"] = 24
    workflow["34"]["inputs"].update(frames_number=337, frame_rate=24)
    workflow["41"]["inputs"]["noise_seed"] = 392459563371087
    workflow["49"] = {
        "inputs": {
            "image": ["50", 0],
            "width": 1080,
            "height": 1920,
            "x": 4,
            "y": 0,
        },
        "class_type": "ImageCrop",
        "_meta": {"title": "Crop 1088x1920 to requested 1080x1920"},
    }
    workflow["60"]["inputs"]["images"] = ["49", 0]
    return workflow


parser = argparse.ArgumentParser()
parser.add_argument(
    "scenario", choices=("audio-id", "transition", "v2v-depth", "i2v-pores")
)
parser.add_argument("--port", type=int, default=8190)
parser.add_argument("--timeout", type=int, default=7200)
parser.add_argument(
    "--variant",
    choices=("both", "stock", "pruna"),
    default="both",
    help="Choose which VAE variant to run.",
)
parser.add_argument(
    "--decode-only",
    action="store_true",
    help="Keep PrunaVAED for encoding and vary only the final decoder loader.",
)
args = parser.parse_args()

root = Path(__file__).resolve().parents[1]
scenario_builders = {
    "audio-id": audio_id,
    "transition": transition,
    "v2v-depth": v2v_depth,
    "i2v-pores": i2v_pores,
}
base = scenario_builders[args.scenario](root)
base_url = f"http://127.0.0.1:{args.port}"
if args.decode_only:
    encoded = replace_vae(
        base,
        "pruna_ltx2.3_vae_comfy_bf16.safetensors",
        "113",
    )
    tests = []
    for name, vae_name, loader_id in [
        ("stock-decode", "LTX23_video_vae_bf16.safetensors", "114"),
        ("pruna-decode", "pruna_ltx2.3_vae_comfy_bf16.safetensors", "115"),
    ]:
        workflow = deepcopy(encoded)
        workflow[loader_id] = {
            "inputs": {"vae_name": vae_name},
            "class_type": "VAELoader",
            "_meta": {"title": f"Final decoder: {vae_name}"},
        }
        workflow["50"]["inputs"]["vae"] = [loader_id, 0]
        tests.append((name, workflow))
else:
    tests = [
        ("stock", replace_vae(base, "LTX23_video_vae_bf16.safetensors", "112")),
        (
            "pruna",
            replace_vae(base, "pruna_ltx2.3_vae_comfy_bf16.safetensors", "113"),
        ),
    ]
if args.variant != "both":
    tests = [test for test in tests if test[0].startswith(args.variant)]
for name, workflow in tests:
    workflow["70"]["inputs"]["filename_prefix"] = (
        f"video/prunavae-{args.scenario}-{name}"
    )
    run(base_url, workflow, args.timeout, f"{args.scenario}-{name}")
