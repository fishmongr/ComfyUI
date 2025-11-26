#!/usr/bin/env python3
"""
Wan 2.2 Text-to-Video (T2V) Generation Script

Uses the official Wan 2.2 T2V workflow with 4-step LoRA for fast generation.
Generates videos from text prompts using a 2-pass sampling process (high noise + low noise).
"""

import os
import sys
import json
import argparse
import time
import random
import subprocess
from pathlib import Path
from typing import Optional, Dict, Any

# Add the parent directory to the Python path
SCRIPT_DIR = Path(__file__).parent.resolve()
PROJECT_ROOT = SCRIPT_DIR.parent
sys.path.insert(0, str(PROJECT_ROOT))

try:
    from comfy_api_simplified import ComfyApiWrapper
except ImportError:
    print("[ERROR] Could not import comfy_api_simplified. Make sure it's in the project root.")
    sys.exit(1)

# ======================================================================
# Configuration
# ======================================================================
API_PROMPT_TEMPLATE_PATH = "scripts/last_prompt_api_format_t2v.json"
DEFAULT_COMFY_URL = "http://localhost:8188"
DEFAULT_TIMEOUT = 1800  # 30 minutes

# Default negative prompt (Chinese + English)
DEFAULT_NEGATIVE_PROMPT = (
    "色调艳丽，过曝，静态，细节模糊不清，字幕，风格，作品，画作，画面，静止，整体发灰，"
    "最差质量，低质量，JPEG压缩残留，丑陋的，残缺的，多余的手指，画得不好的手部，"
    "画得不好的脸部，畸形的，毁容的，形态畸形的肢体，手指融合，静止不动的画面，"
    "杂乱的背景，三条腿，背景人很多，倒着走"
)


# ======================================================================
# Workflow Update Functions
# ======================================================================
def update_api_prompt(
    prompt: Dict[str, Any],
    positive_prompt: str,
    negative_prompt: str,
    width: int,
    height: int,
    frames: int,
    seed: Optional[int] = None,
    shift: float = 5.0
) -> Dict[str, Any]:
    """
    Update the API prompt with T2V-specific parameters.
    
    Node IDs (from official T2V workflow):
    - 89: Positive Prompt (CLIPTextEncode)
    - 72: Negative Prompt (CLIPTextEncode)
    - 74: Empty Latent (EmptyHunyuanLatentVideo)
    - 82: ModelSamplingSD3 (High Noise)
    - 86: ModelSamplingSD3 (Low Noise)
    - 81: High Noise KSampler
    - 80: SaveVideo
    
    Args:
        shift: ModelSamplingSD3 shift value (default 5.0 for T2V)
    """
    
    # Update positive prompt
    if "89" in prompt:
        prompt["89"]["inputs"]["text"] = positive_prompt
    
    # Update negative prompt
    if "72" in prompt:
        prompt["72"]["inputs"]["text"] = negative_prompt
    
    # Update latent dimensions
    if "74" in prompt:
        prompt["74"]["inputs"]["width"] = width
        prompt["74"]["inputs"]["height"] = height
        prompt["74"]["inputs"]["length"] = frames
    
    # Update seed (only for high noise pass)
    if seed is not None:
        if "81" in prompt:
            prompt["81"]["inputs"]["noise_seed"] = seed
    
    # Update shift for both ModelSamplingSD3 nodes (82 and 86)
    if "82" in prompt:
        prompt["82"]["inputs"]["shift"] = shift
    if "86" in prompt:
        prompt["86"]["inputs"]["shift"] = shift
    
    # Update filename prefix with settings
    if "80" in prompt:
        prompt["80"]["inputs"]["filename_prefix"] = f"video/t2v_{width}x{height}_{frames}f_"
    
    return prompt


# ======================================================================
# Output Detection
# ======================================================================
def get_output_path(
    output_dir: Path,
    width: int,
    height: int,
    frames: int,
    timeout: int = 10
) -> Optional[Path]:
    """
    Detect the generated video file by monitoring the output directory.
    """
    video_dir = output_dir / "video"
    if not video_dir.exists():
        print(f"[WARNING] Video output directory not found: {video_dir}")
        return None
    
    prefix = f"t2v_{width}x{height}_{frames}f_"
    start_time = time.time()
    
    while time.time() - start_time < timeout:
        # Look for video files with our prefix
        for video_file in video_dir.glob(f"{prefix}*.mp4"):
            if video_file.stat().st_size > 0:
                return video_file
        
        time.sleep(0.5)
    
    # Fallback: get the most recent video file
    video_files = list(video_dir.glob("*.mp4"))
    if video_files:
        most_recent = max(video_files, key=lambda p: p.stat().st_mtime)
        return most_recent
    
    return None


# ======================================================================
# FILM Interpolation (16fps -> 32fps)
# ======================================================================
def run_film_interpolation(
    input_video: Path,
    crf: int = 18
) -> Optional[Path]:
    """
    Run FILM interpolation to double the frame rate (16fps -> 32fps).
    """
    print("\n" + "="*70)
    print("Running FILM Interpolation (16fps -> 32fps)")
    print("="*70)
    
    interpolate_script = PROJECT_ROOT / "scripts" / "interpolate_pipeline.py"
    if not interpolate_script.exists():
        print(f"[ERROR] Interpolation script not found: {interpolate_script}")
        return None
    
    output_video = input_video.parent / f"{input_video.stem}_32fps.mp4"
    
    cmd = [
        sys.executable,
        str(interpolate_script),
        str(input_video),
        "--output", str(output_video),
        "--target-fps", "32",
        "--crf", str(crf)
    ]
    
    print(f"Command: {' '.join(cmd)}")
    
    try:
        result = subprocess.run(cmd, check=True, capture_output=False)
        if result.returncode == 0 and output_video.exists():
            print(f"\n[SUCCESS] Interpolated video saved: {output_video}")
            return output_video
        else:
            print(f"[WARNING] Interpolation completed but output not found")
            return None
    except subprocess.CalledProcessError as e:
        print(f"[ERROR] Interpolation failed: {e}")
        return None


# ======================================================================
# Main Generation Function
# ======================================================================
def generate_text_video(
    positive_prompt: str,
    negative_prompt: str = DEFAULT_NEGATIVE_PROMPT,
    width: int = 640,
    height: int = 640,
    frames: int = 81,
    seed: Optional[int] = None,
    shift: float = 5.0,
    interpolate: bool = False,
    crf: int = 18,
    comfy_url: str = DEFAULT_COMFY_URL,
    timeout: int = DEFAULT_TIMEOUT
) -> Optional[Path]:
    """
    Generate a video from a text prompt using Wan 2.2 T2V.
    
    Args:
        positive_prompt: The main text prompt describing the video
        negative_prompt: Things to avoid in the video
        width: Video width (default 640)
        height: Video height (default 640)
        frames: Number of frames (default 81, ~5 seconds at 16fps)
        seed: Random seed (None for random)
        shift: ModelSamplingSD3 shift value (default 5.0 for T2V)
        interpolate: Whether to run FILM interpolation to 32fps
        crf: CRF value for interpolation (lower = higher quality)
        comfy_url: ComfyUI server URL
        timeout: Generation timeout in seconds
        
    Returns:
        Path to the generated video file, or None if failed
    """
    
    # Print configuration
    print("="*70)
    print("Wan 2.2 T2V (Text-to-Video) Generation")
    print("="*70)
    print(f"Prompt:        {positive_prompt[:60]}..." if len(positive_prompt) > 60 else f"Prompt:        {positive_prompt}")
    print(f"Resolution:    {width}x{height}")
    print(f"Frames:        {frames} ({frames/16:.1f}s @ 16fps)")
    print(f"Seed:          {seed if seed is not None else 'Random'}")
    print(f"ComfyUI URL:   {comfy_url}")
    print(f"Timeout:       {timeout}s ({timeout//60}m {timeout%60}s)")
    if interpolate:
        print(f"Interpolate:   FILM to 32fps (CRF {crf})")
    print("="*70)
    
    # Generate random seed if not provided
    if seed is None:
        seed = random.randint(0, 2**32 - 1)
        print(f"Generated random seed: {seed}")
    
    # Load API template
    template_path = PROJECT_ROOT / API_PROMPT_TEMPLATE_PATH
    if not template_path.exists():
        print(f"[ERROR] API template not found: {template_path}")
        return None
    
    print("Loading API template...")
    try:
        with open(template_path, 'r', encoding='utf-8') as f:
            api_prompt = json.load(f)
    except Exception as e:
        print(f"[ERROR] Failed to load API template: {e}")
        return None
    
    # Update prompt with parameters
    try:
        api_prompt = update_api_prompt(
            api_prompt,
            positive_prompt=positive_prompt,
            negative_prompt=negative_prompt,
            width=width,
            height=height,
            frames=frames,
            seed=seed,
            shift=shift
        )
    except Exception as e:
        print(f"[ERROR] Error updating prompt: {e}")
        return None
    
    # Initialize ComfyUI API
    print(f"Connecting to ComfyUI at {comfy_url}...")
    try:
        api = ComfyApiWrapper(comfy_url)
    except Exception as e:
        print(f"[ERROR] Failed to connect to ComfyUI: {e}")
        return None
    
    # Submit prompt
    print("Submitting prompt to ComfyUI...")
    try:
        prompt_id = api.queue_prompt(api_prompt)
        print(f"Prompt queued with ID: {prompt_id}")
    except Exception as e:
        print(f"[ERROR] Failed to queue prompt: {e}")
        return None
    
    # Wait for completion
    print(f"\nGenerating video... (timeout: {timeout}s)")
    start_time = time.time()
    
    try:
        success = api.wait_for_prompt(prompt_id, timeout=timeout)
        elapsed = time.time() - start_time
        
        if success:
            print(f"\n[SUCCESS] Generation completed in {elapsed:.1f}s")
        else:
            print(f"\n[ERROR] Generation failed or timed out after {elapsed:.1f}s")
            return None
            
    except Exception as e:
        print(f"\n[ERROR] Error during generation: {e}")
        return None
    
    # Detect output file
    print("\nDetecting output video...")
    output_dir = PROJECT_ROOT / "output"
    video_path = get_output_path(output_dir, width, height, frames, timeout=10)
    
    if not video_path:
        print("[WARNING] Generation completed but couldn't determine output path")
        return None
    
    print(f"[SUCCESS] Video saved: {video_path}")
    print(f"          Size: {video_path.stat().st_size / (1024*1024):.2f} MB")
    
    # Run interpolation if requested
    if interpolate:
        interpolated_path = run_film_interpolation(video_path, crf=crf)
        if interpolated_path:
            return interpolated_path
        else:
            print("[WARNING] Interpolation failed, returning original 16fps video")
            return video_path
    
    return video_path


# ======================================================================
# CLI Interface
# ======================================================================
def main():
    parser = argparse.ArgumentParser(
        description="Generate videos from text prompts using Wan 2.2 T2V",
        formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog="""
Examples:
  # Basic generation (640x640, 81 frames, ~5 seconds)
  python scripts/generate_wan22_text_video.py "A cat playing piano"
  
  # HD generation with interpolation
  python scripts/generate_wan22_text_video.py "Beautiful sunset over mountains" \\
    --width 832 --height 1216 --frames 161 --interpolate film
  
  # Specify seed for reproducibility
  python scripts/generate_wan22_text_video.py "Astronaut riding a horse" \\
    --seed 42 --frames 81
  
  # Custom negative prompt
  python scripts/generate_wan22_text_video.py "Dancing robot" \\
    --negative "static, blurry, low quality"

Notes:
  - Default resolution is 640x640 (square)
  - Frame count: 81 frames = ~5 seconds @ 16fps
  - Interpolation doubles framerate: 16fps -> 32fps
  - Generation time: ~2-4 minutes for 81 frames on RTX 4090
        """
    )
    
    parser.add_argument(
        "positive",
        type=str,
        help="Positive prompt (description of the video)"
    )
    
    parser.add_argument(
        "--negative",
        type=str,
        default=DEFAULT_NEGATIVE_PROMPT,
        help="Negative prompt (things to avoid)"
    )
    
    parser.add_argument(
        "--width",
        type=int,
        default=640,
        help="Video width in pixels (default: 640)"
    )
    
    parser.add_argument(
        "--height",
        type=int,
        default=640,
        help="Video height in pixels (default: 640)"
    )
    
    parser.add_argument(
        "--frames",
        type=int,
        default=81,
        help="Number of frames to generate (default: 81 = ~5s @ 16fps)"
    )
    
    parser.add_argument(
        "--seed",
        type=int,
        default=None,
        help="Random seed for reproducibility (default: random)"
    )
    
    parser.add_argument(
        "--interpolate",
        type=str,
        choices=["film"],
        default=None,
        help="Interpolate video to 32fps using FILM"
    )
    
    parser.add_argument(
        "--crf",
        type=int,
        default=18,
        help="CRF value for interpolation (lower = higher quality, default: 18)"
    )
    
    parser.add_argument(
        "--url",
        type=str,
        default=DEFAULT_COMFY_URL,
        help=f"ComfyUI server URL (default: {DEFAULT_COMFY_URL})"
    )
    
    parser.add_argument(
        "--timeout",
        type=int,
        default=DEFAULT_TIMEOUT,
        help=f"Generation timeout in seconds (default: {DEFAULT_TIMEOUT})"
    )
    
    parser.add_argument(
        "--shift",
        type=float,
        default=5.0,
        help="ModelSamplingSD3 shift value (default: 5.0 for T2V)"
    )
    
    args = parser.parse_args()
    
    # Validate resolution
    if args.width <= 0 or args.height <= 0:
        print("[ERROR] Width and height must be positive integers")
        sys.exit(1)
    
    if args.frames <= 0:
        print("[ERROR] Frame count must be positive")
        sys.exit(1)
    
    # Generate video
    output_path = generate_text_video(
        positive_prompt=args.positive,
        negative_prompt=args.negative,
        width=args.width,
        height=args.height,
        frames=args.frames,
        seed=args.seed,
        shift=args.shift,
        interpolate=(args.interpolate == "film"),
        crf=args.crf,
        comfy_url=args.url,
        timeout=args.timeout
    )
    
    if output_path:
        print("\n" + "="*70)
        print("GENERATION COMPLETE")
        print("="*70)
        print(f"Output: {output_path}")
        print("="*70)
        sys.exit(0)
    else:
        print("\n[ERROR] Video generation failed")
        sys.exit(1)


if __name__ == "__main__":
    main()

