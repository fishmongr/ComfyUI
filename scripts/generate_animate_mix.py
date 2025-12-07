#!/usr/bin/env python3
"""
Wan 2.2 Animate Mix Mode - Character Replacement

Replaces a character in a video with a new character while preserving
the scene's lighting, background, and motion.

Usage:
    python scripts/generate_animate_mix.py --character image.jpg --video scene.mp4

Requirements:
    - ComfyUI running on localhost:8188
    - Wan2_2-Animate-14B model
    - SAM2 model for segmentation
"""
import argparse
import json
import os
import shutil
import urllib.request
import urllib.error
from pathlib import Path


def load_template():
    script_dir = Path(__file__).parent
    template_path = script_dir / "wan_animate_mix_WORKING.json"
    with open(template_path) as f:
        return json.load(f)


def submit_prompt(prompt: dict, server: str = "127.0.0.1:8188"):
    data = json.dumps({"prompt": prompt}).encode('utf-8')
    req = urllib.request.Request(
        f"http://{server}/prompt",
        data=data,
        headers={"Content-Type": "application/json"}
    )
    with urllib.request.urlopen(req, timeout=30) as response:
        return json.loads(response.read().decode('utf-8'))


def main():
    parser = argparse.ArgumentParser(description="Wan 2.2 Animate Mix - Character Replacement")
    parser.add_argument("--character", required=True, help="Path to character image (the new character to insert)")
    parser.add_argument("--video", required=True, help="Path to scene video (contains character to replace)")
    parser.add_argument("--output-prefix", default="MIX_OUTPUT", help="Output filename prefix")
    parser.add_argument("--width", type=int, default=832, help="Output width")
    parser.add_argument("--height", type=int, default=1216, help="Output height")
    parser.add_argument("--frames", type=int, default=49, help="Number of frames to generate")
    parser.add_argument("--seed", type=int, default=42, help="Random seed")
    parser.add_argument("--mask-x", type=int, default=416, help="SAM2 click X coordinate for character detection")
    parser.add_argument("--mask-y", type=int, default=608, help="SAM2 click Y coordinate for character detection")
    parser.add_argument("--server", default="127.0.0.1:8188", help="ComfyUI server address")
    args = parser.parse_args()

    # Validate inputs
    if not os.path.exists(args.character):
        print(f"Error: Character image not found: {args.character}")
        return 1
    if not os.path.exists(args.video):
        print(f"Error: Video not found: {args.video}")
        return 1

    # Copy files to ComfyUI input folder
    input_dir = Path(__file__).parent.parent / "input"
    char_name = Path(args.character).name
    video_name = Path(args.video).name

    shutil.copy2(args.character, input_dir / char_name)
    shutil.copy2(args.video, input_dir / video_name)

    # Load and configure template
    prompt = load_template()

    # Update inputs
    prompt["62"]["inputs"]["image"] = char_name
    prompt["90"]["inputs"]["file"] = video_name
    prompt["61"]["inputs"]["filename_prefix"] = f"video/{args.output_prefix}"
    prompt["57"]["inputs"]["noise_seed"] = args.seed
    prompt["100"]["inputs"]["width"] = args.width
    prompt["100"]["inputs"]["height"] = args.height
    prompt["100"]["inputs"]["length"] = args.frames
    prompt["98"]["inputs"]["width"] = args.width
    prompt["98"]["inputs"]["height"] = args.height

    # Update SAM2 coordinates
    prompt["95"]["inputs"]["coordinates_positive"] = json.dumps([{"x": args.mask_x, "y": args.mask_y}])

    print(f"Submitting Animate Mix job...")
    print(f"  Character: {char_name}")
    print(f"  Video: {video_name}")
    print(f"  Resolution: {args.width}x{args.height}")
    print(f"  Frames: {args.frames}")
    print(f"  Mask point: ({args.mask_x}, {args.mask_y})")

    try:
        result = submit_prompt(prompt, args.server)
        print(f"\n✓ Submitted: {result.get('prompt_id', 'unknown')}")
        print(f"  Output will be saved to: output/video/{args.output_prefix}_*.mp4")
        return 0
    except urllib.error.HTTPError as e:
        error_body = e.read().decode('utf-8')
        print(f"✗ HTTP Error {e.code}: {e.reason}")
        print(f"  Details: {error_body}")
        return 1
    except Exception as e:
        print(f"✗ Error: {e}")
        return 1


if __name__ == "__main__":
    exit(main())

