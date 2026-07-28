# ruff: noqa: T201
"""Render-test the Krea 2 slider LoRA suite against a running ComfyUI instance.

The Krea 2 slider LoRAs are bipolar: a negative strength applies the inverse
effect rather than meaning "off". The worker used to clamp strengths with
``Math.max(0, ...)``, which silently turned every negative request into 0 and
produced a plausible-but-wrong image. This harness renders each slider at a
positive and a negative strength so the pairs can be diffed, and stacks several
LoRAs to confirm signs survive a multi-LoRA chain.

LoRA nodes are injected exactly the way the worker's ``injectModelOnlyLoras``
does (worker/src/workflows/builder.ts): chain ``LoraLoaderModelOnly`` off the
``UNETLoader`` and rewire every node that consumed the loader's model output to
the end of the chain. That keeps this test honest about what production emits.

Usage:
    python scripts/test_krea2_loras.py --port 8189 --out-dir /tmp/krea2-loras \
        --catalog /path/to/krea2_lora_catalog.json
"""

import argparse
import json
import time
import urllib.error
import urllib.request
import uuid
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]

# Two prompts: a portrait (skin/age/body/candid sliders) and a scene
# (complexity/zoom/lighting sliders) so every slider has something to act on.
PROMPTS = {
    "portrait": (
        "Candid photograph of a woman in her late twenties standing by a window "
        "in a plain apartment, cotton t-shirt, natural daylight, neutral "
        "expression, sharp focus on the face, realistic skin texture"
    ),
    "scene": (
        "Photograph of a cluttered workshop bench with hand tools, wood shavings, "
        "a mug and an open notebook, window light from the left, warm interior, "
        "detailed textures"
    ),
}


def request_json(url, payload=None, timeout=60):
    data = None if payload is None else json.dumps(payload).encode()
    request = urllib.request.Request(
        url, data=data, headers={"Content-Type": "application/json"}
    )
    with urllib.request.urlopen(request, timeout=timeout) as response:
        return json.load(response)


def inject_model_only_loras(graph, loras):
    """Port of injectModelOnlyLoras from worker/src/workflows/builder.ts."""
    if not loras:
        return graph

    unet_id = next(
        (nid for nid, node in graph.items() if node.get("class_type") == "UNETLoader"),
        None,
    )
    if unet_id is None:
        raise RuntimeError("UNETLoader not found in graph")

    consumers = [
        (nid, key)
        for nid, node in graph.items()
        for key, value in (node.get("inputs") or {}).items()
        if key == "model" and isinstance(value, list) and value[0] == unet_id
    ]
    if not consumers:
        raise RuntimeError("no model consumers of UNETLoader found")

    next_id = max(int(nid) for nid in graph if nid.isdigit()) + 1
    source = [unet_id, 0]
    for name, strength in loras:
        node_id = str(next_id)
        next_id += 1
        graph[node_id] = {
            "_meta": {"title": f"LoRA: {name}"},
            "class_type": "LoraLoaderModelOnly",
            "inputs": {
                "model": source,
                "lora_name": name,
                "strength_model": strength,
            },
        }
        source = [node_id, 0]

    for nid, key in consumers:
        graph[nid]["inputs"][key] = source
    return graph


def build_case(template, prompt_text, seed, loras, label, width, height):
    graph = json.loads(json.dumps(template))
    graph["45"]["inputs"]["text"] = prompt_text
    graph["44"]["inputs"]["seed"] = seed
    graph["41"]["inputs"].update(width=width, height=height)
    graph["9"]["inputs"]["filename_prefix"] = f"krea2-loras/{label}"
    return inject_model_only_loras(graph, loras)


def run_case(base_url, graph, label, timeout=600):
    client_id = str(uuid.uuid4())
    started = time.perf_counter()
    queued = request_json(
        f"{base_url}/prompt", {"prompt": graph, "client_id": client_id}
    )
    prompt_id = queued["prompt_id"]

    deadline = started + timeout
    while time.perf_counter() < deadline:
        time.sleep(2)
        try:
            history = request_json(f"{base_url}/history/{prompt_id}")
        except urllib.error.URLError:
            continue
        entry = history.get(prompt_id)
        if not entry:
            continue
        status = (entry.get("status") or {}).get("status_str")
        if status == "error":
            messages = (entry.get("status") or {}).get("messages")
            raise RuntimeError(f"{label}: ComfyUI reported an error: {messages}")
        outputs = entry.get("outputs") or {}
        images = [img for node in outputs.values() for img in node.get("images", [])]
        if images:
            return {
                "label": label,
                "seconds": round(time.perf_counter() - started, 1),
                "images": images,
            }
    raise TimeoutError(f"{label}: timed out after {timeout}s")


def build_matrix(catalog, available, seed):
    """Yield (label, prompt_key, [(filename, strength), ...]) test cases."""
    by_id = {entry["loraId"]: entry for entry in catalog["loras"]}
    # Sliders that act on a person vs. on the whole frame.
    portrait_ids = {
        "krea2-breast",
        "krea2-weight",
        "krea2-skin-tone",
        "krea2-wetness",
        "krea2-age",
        "krea2-skin-detail",
        "krea2-candid",
        "krea2-amateur",
        "krea2-realism",
        "krea2-mystic-x",
    }

    cases = [("baseline", "portrait", []), ("baseline", "scene", [])]

    for lora_id, entry in by_id.items():
        tensor = entry["tensorFile"]
        if tensor not in available:
            continue
        prompt_key = "portrait" if lora_id in portrait_ids else "scene"
        slug = lora_id.replace("krea2-", "")
        hi = entry["recommendedMax"]
        lo = entry["recommendedMin"]
        cases.append((f"{slug}_pos{hi:g}", prompt_key, [(tensor, hi)]))
        # Only render the negative arm when the range actually goes negative -
        # aberrant/mystic-x/filter-bypass are positive-only.
        if lo < 0:
            cases.append((f"{slug}_neg{lo:g}", prompt_key, [(tensor, lo)]))

    # Multi-LoRA stacks: prove chaining works and that signs survive it.
    def stack(*pairs):
        return [
            (by_id[i]["tensorFile"], s)
            for i, s in pairs
            if by_id[i]["tensorFile"] in available
        ]

    five = stack(
        ("krea2-detail-enhancer", 2),
        ("krea2-realism", 1),
        ("krea2-warm-light", 2),
        ("krea2-afterlight", 0.75),
        ("krea2-amateur", -1),
    )
    if len(five) == 5:
        cases.append(("stack5_mixed", "portrait", five))

    mixed = stack(("krea2-detail-enhancer", 3), ("krea2-amateur", -2))
    if len(mixed) == 2:
        cases.append(("stack2_opposed", "portrait", mixed))

    inverted = stack(("krea2-detail-enhancer", -3), ("krea2-amateur", 2))
    if len(inverted) == 2:
        cases.append(("stack2_opposed_inverted", "portrait", inverted))

    return cases


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", type=int, default=8189)
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--catalog", required=True, help="krea2_lora_catalog.json")
    parser.add_argument(
        "--available", help="file listing available LoRA filenames, one per line"
    )
    parser.add_argument("--out-dir", default="/tmp/krea2-loras")
    parser.add_argument("--seed", type=int, default=770412553318841)
    parser.add_argument("--width", type=int, default=896)
    parser.add_argument("--height", type=int, default=1152)
    parser.add_argument("--template", default="workflows/image/krea2_turbo_t2i.json")
    parser.add_argument("--dry-run", action="store_true")
    args = parser.parse_args()

    catalog = json.loads(Path(args.catalog).read_text(encoding="utf-8"))
    template = json.loads((ROOT / args.template).read_text(encoding="utf-8"))
    base_url = f"http://{args.host}:{args.port}"

    if args.available:
        available = {
            line.strip()
            for line in Path(args.available).read_text(encoding="utf-8").splitlines()
            if line.strip()
        }
    else:
        info = request_json(f"{base_url}/object_info/LoraLoaderModelOnly")
        available = set(
            info["LoraLoaderModelOnly"]["input"]["required"]["lora_name"][0]
        )

    cases = build_matrix(catalog, available, args.seed)
    print(f"{len(cases)} case(s); {len(available)} LoRA file(s) visible to ComfyUI")

    out_dir = Path(args.out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    results = []

    for index, (label, prompt_key, loras) in enumerate(cases, start=1):
        full_label = f"{prompt_key}-{label}"
        desc = ", ".join(f"{n}@{s}" for n, s in loras) or "no LoRA"
        print(f"[{index}/{len(cases)}] {full_label}: {desc}")
        if args.dry_run:
            continue
        graph = build_case(
            template,
            PROMPTS[prompt_key],
            args.seed,
            loras,
            full_label,
            args.width,
            args.height,
        )
        try:
            result = run_case(base_url, graph, full_label)
        except Exception as exc:  # noqa: BLE001 - report and keep going
            print(f"    FAILED: {exc}")
            results.append({"label": full_label, "error": str(exc)})
            continue
        print(
            f"    ok in {result['seconds']}s -> {[i['filename'] for i in result['images']]}"
        )
        results.append({**result, "loras": desc, "prompt": prompt_key})

    (out_dir / "results.json").write_text(
        json.dumps(results, indent=2), encoding="utf-8"
    )
    failed = [r for r in results if "error" in r]
    print(f"\n{len(results) - len(failed)}/{len(results)} succeeded")
    for r in failed:
        print(f"  FAILED {r['label']}: {r['error']}")


if __name__ == "__main__":
    main()
