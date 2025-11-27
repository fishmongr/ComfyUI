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
import urllib.request
import urllib.parse
import urllib.error
from pathlib import Path
from typing import Optional, Dict, Any

# Set UTF-8 encoding for Windows console
if sys.platform == 'win32':
    import io
    sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding='utf-8', errors='replace')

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
    "杂乱的背景，三条腿，背景人很多，倒着走，裸露，NSFW"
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
    from datetime import datetime
    
    # Generate timestamp for unique filename
    timestamp = datetime.now().strftime("%Y%m%d_%H%M%S")
    
    # Generate random seed if not provided
    if seed is None:
        seed = random.randint(0, 2**48)
    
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
    if "81" in prompt:
        prompt["81"]["inputs"]["noise_seed"] = seed
    
    # Update shift for both ModelSamplingSD3 nodes (82 and 86)
    if "82" in prompt:
        prompt["82"]["inputs"]["shift"] = shift
    if "86" in prompt:
        prompt["86"]["inputs"]["shift"] = shift
    
    # Update filename prefix with timestamp and seed
    if "80" in prompt:
        prompt["80"]["inputs"]["filename_prefix"] = f"video/t2v_{timestamp}_seed{seed}_{width}x{height}_{frames}f_"
    
    return prompt


# ======================================================================
# Output Detection
# ======================================================================
def get_output_path(
    output_dir: Path,
    width: int,
    height: int,
    frames: int,
    seed: int,
    timeout: int = 10
) -> Optional[Path]:
    """
    Detect the generated video file by monitoring the output directory.
    Pattern: t2v_YYYYMMDD_HHMMSS_seedNNNNNN_WIDTHxHEIGHT_FRAMESf_*.mp4
    """
    video_dir = output_dir / "video"
    if not video_dir.exists():
        print(f"[WARNING] Video output directory not found: {video_dir}")
        return None
    
    # Match pattern with specific seed: t2v_*_seedNNNNNN_WIDTHxHEIGHT_FRAMESf_*.mp4
    pattern = f"t2v_*_seed{seed}_{width}x{height}_{frames}f_*.mp4"
    start_time = time.time()
    
    while time.time() - start_time < timeout:
        # Look for video files with our exact pattern
        for video_file in video_dir.glob(pattern):
            if video_file.stat().st_size > 0:
                return video_file
        
        time.sleep(0.5)
    
    # Fallback: get the most recent video file with t2v prefix and matching dimensions
    video_files = list(video_dir.glob(f"t2v_*_{width}x{height}_{frames}f_*.mp4"))
    if video_files:
        most_recent = max(video_files, key=lambda p: p.stat().st_mtime)
        return most_recent
    
    return None


# ======================================================================
# ComfyUI API Helper Functions
# ======================================================================
def submit_prompt_to_comfy(prompt: Dict[str, Any], comfyui_url: str) -> Optional[str]:
    """Submit prompt to ComfyUI and return the prompt_id."""
    try:
        # Wrap the prompt in the expected format
        wrapped_prompt = {"prompt": prompt}
        data = json.dumps(wrapped_prompt).encode('utf-8')
        req = urllib.request.Request(
            f"{comfyui_url}/prompt",
            data=data,
            headers={'Content-Type': 'application/json'}
        )
        
        with urllib.request.urlopen(req) as response:
            result = json.loads(response.read())
            return result.get("prompt_id")
    except urllib.error.HTTPError as e:
        try:
            error_body = e.read().decode('utf-8')
            error_data = json.loads(error_body)
            print(f"[ERROR] ComfyUI rejected the prompt:")
            print(f"   Type: {error_data.get('type', 'unknown')}")
            print(f"   Message: {error_data.get('message', 'No message')}")
            if error_data.get('details'):
                print(f"   Details: {error_data['details']}")
            if 'node_errors' in error_data:
                for node_id, errors in error_data['node_errors'].items():
                    print(f"   Node {node_id} errors: {errors}")
        except:
            print(f"[ERROR] HTTP {e.code}: {e.reason}")
        return None
    except Exception as e:
        print(f"[ERROR] Error submitting prompt: {e}")
        return None


def get_queue_status(comfyui_url: str) -> Dict[str, Any]:
    """Get the current queue status."""
    try:
        with urllib.request.urlopen(f"{comfyui_url}/queue") as response:
            return json.loads(response.read())
    except Exception as e:
        print(f"[ERROR] Error getting queue status: {e}")
        return {}


def get_history(prompt_id: str, comfyui_url: str) -> Optional[Dict[str, Any]]:
    """Get the history for a specific prompt_id."""
    try:
        with urllib.request.urlopen(f"{comfyui_url}/history/{prompt_id}") as response:
            history = json.loads(response.read())
            return history.get(prompt_id)
    except Exception as e:
        print(f"[ERROR] Error getting history: {e}")
        return None


def wait_for_prompt_completion(prompt_id: str, comfyui_url: str, timeout: int = 1200) -> bool:
    """Wait for a prompt to complete generation."""
    start_time = time.time()
    last_status = None
    
    while time.time() - start_time < timeout:
        # Check if prompt is in history (completed)
        history = get_history(prompt_id, comfyui_url)
        if history:
            # Check for errors
            if 'status' in history and history['status'].get('status_str') == 'error':
                print(f"[ERROR] Generation failed:")
                for msg in history['status'].get('messages', []):
                    print(f"   {msg}")
                return False
            return True
        
        # Check queue status
        queue = get_queue_status(comfyui_url)
        
        # Check if in running queue
        running = queue.get('queue_running', [])
        if running:
            for item in running:
                if item[1] == prompt_id:
                    status_msg = f"[RUNNING] Generating..."
                    if status_msg != last_status:
                        print(status_msg)
                        last_status = status_msg
                    break
        
        # Check if in pending queue
        pending = queue.get('queue_pending', [])
        if pending:
            for i, item in enumerate(pending):
                if item[1] == prompt_id:
                    status_msg = f"[QUEUED] Position {i+1} in queue"
                    if status_msg != last_status:
                        print(status_msg)
                        last_status = status_msg
                    break
        
        time.sleep(2)
    
    print(f"[ERROR] Timeout after {timeout}s")
    return False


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
    PROJECT_ROOT = Path(__file__).parent.parent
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
        "--method", "film",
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
    # Get project root
    PROJECT_ROOT = Path(__file__).parent.parent
    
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
    
    # Submit prompt to ComfyUI
    print(f"Connecting to ComfyUI at {comfy_url}...")
    print("Submitting prompt...")
    
    prompt_id = submit_prompt_to_comfy(api_prompt, comfy_url)
    if not prompt_id:
        print("[ERROR] Failed to submit prompt to ComfyUI")
        return None
    
    print(f"Prompt queued with ID: {prompt_id}")
    
    # Wait for completion
    print(f"\nGenerating video... (timeout: {timeout}s)")
    start_time = time.time()
    
    success = wait_for_prompt_completion(prompt_id, comfy_url, timeout=timeout)
    elapsed = time.time() - start_time
    
    if not success:
        print(f"\n[ERROR] Generation failed or timed out after {elapsed:.1f}s")
        return None
    
    print(f"\n[SUCCESS] Generation completed in {elapsed:.1f}s")
    
    # Detect output file
    print("\nDetecting output video...")
    PROJECT_ROOT = Path(__file__).parent.parent
    output_dir = PROJECT_ROOT / "output"
    video_path = get_output_path(output_dir, width, height, frames, seed, timeout=10)
    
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

