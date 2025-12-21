#!/usr/bin/env python3
"""
Stitch comparison videos side-by-side for easy quality comparison.

Usage:
    python stitch_comparison_videos.py <video1> <video2> [output_name]
"""

import sys
import os
import subprocess
from pathlib import Path

def check_ffmpeg():
    """Check if ffmpeg is available."""
    try:
        subprocess.run(['ffmpeg', '-version'], capture_output=True, check=True)
        return True
    except (subprocess.CalledProcessError, FileNotFoundError):
        return False

def stitch_videos_side_by_side(video1_path, video2_path, output_path):
    """Stitch two videos side-by-side using ffmpeg."""
    if not os.path.exists(video1_path):
        print(f"[ERROR] Video 1 not found: {video1_path}")
        return False
    if not os.path.exists(video2_path):
        print(f"[ERROR] Video 2 not found: {video2_path}")
        return False

    print(f"Stitching videos side-by-side...")
    print(f"  Left:  {os.path.basename(video1_path)}")
    print(f"  Right: {os.path.basename(video2_path)}")
    print(f"  Output: {output_path}")

    # Get video dimensions
    def get_video_info(video_path):
        cmd = [
            'ffprobe', '-v', 'error', '-select_streams', 'v:0',
            '-show_entries', 'stream=width,height,duration',
            '-of', 'json', video_path
        ]
        try:
            result = subprocess.run(cmd, capture_output=True, text=True, check=True)
            import json
            data = json.loads(result.stdout)
            stream = data['streams'][0]
            return int(stream['width']), int(stream['height']), float(stream['duration'])
        except Exception as e:
            print(f"[WARNING] Could not get video info for {video_path}: {e}")
            return None, None, None

    w1, h1, d1 = get_video_info(video1_path)
    w2, h2, d2 = get_video_info(video2_path)

    if w1 is None or w2 is None:
        print("[WARNING] Could not detect video dimensions, using defaults")
        w1, h1 = 512, 512
        w2, h2 = 512, 512

    # Scale both videos to same height (use the smaller height)
    target_height = min(h1, h2)
    scale1 = f"scale=-1:{target_height}"
    scale2 = f"scale=-1:{target_height}"

    # Calculate output width
    scale_w1 = int(w1 * target_height / h1)
    scale_w2 = int(w2 * target_height / h2)
    output_width = scale_w1 + scale_w2

    # Build ffmpeg command
    cmd = [
        'ffmpeg', '-y',  # Overwrite output
        '-i', video1_path,
        '-i', video2_path,
        '-filter_complex',
        f'[0:v]{scale1}[v1];[1:v]{scale2}[v2];[v1][v2]hstack=inputs=2',
        '-c:v', 'libx264',
        '-preset', 'medium',
        '-crf', '23',
        '-pix_fmt', 'yuv420p',
        output_path
    ]

    try:
        print(f"\nRunning ffmpeg...")
        result = subprocess.run(cmd, check=True, capture_output=True, text=True)
        print(f"[OK] Side-by-side video created: {output_path}")
        return True
    except subprocess.CalledProcessError as e:
        print(f"[ERROR] ffmpeg failed:")
        print(f"  {e.stderr}")
        return False

def find_latest_videos(output_dir, count=2):
    """Find the N most recent video files."""
    video_extensions = ['.mp4', '.mov', '.avi', '.mkv']
    videos = []
    
    for ext in video_extensions:
        videos.extend(Path(output_dir).glob(f'*{ext}'))
    
    # Sort by modification time, newest first
    videos.sort(key=lambda p: p.stat().st_mtime, reverse=True)
    return [str(v) for v in videos[:count]]

def main():
    if len(sys.argv) < 3:
        print("Usage: python stitch_comparison_videos.py <video1> <video2> [output_name]")
        print("\nOr use auto-detect mode:")
        print("  python stitch_comparison_videos.py --auto [output_name]")
        sys.exit(1)

    if not check_ffmpeg():
        print("[ERROR] ffmpeg not found. Please install ffmpeg:")
        print("  Windows: choco install ffmpeg")
        print("  Or download from: https://ffmpeg.org/download.html")
        sys.exit(1)

    # Auto-detect mode
    if sys.argv[1] == '--auto':
        output_dir = os.path.join(os.path.dirname(__file__), "..", "output", "video")
        if not os.path.exists(output_dir):
            print(f"[ERROR] Output directory not found: {output_dir}")
            sys.exit(1)
        
        videos = find_latest_videos(output_dir, 2)
        if len(videos) < 2:
            print(f"[ERROR] Need at least 2 videos in {output_dir}")
            sys.exit(1)
        
        video1 = videos[0]  # Newest
        video2 = videos[1]  # Second newest
        
        if len(sys.argv) > 2:
            output_name = sys.argv[2]
        else:
            # Generate output name
            base1 = Path(video1).stem
            base2 = Path(video2).stem
            output_name = f"comparison_{base1}_vs_{base2}.mp4"
    else:
        video1 = sys.argv[1]
        video2 = sys.argv[2]
        if len(sys.argv) > 3:
            output_name = sys.argv[3]
        else:
            base1 = Path(video1).stem
            base2 = Path(video2).stem
            output_name = f"comparison_{base1}_vs_{base2}.mp4"

    # Determine output path
    if os.path.isabs(output_name):
        output_path = output_name
    else:
        output_dir = os.path.join(os.path.dirname(__file__), "..", "output", "video")
        os.makedirs(output_dir, exist_ok=True)
        output_path = os.path.join(output_dir, output_name)

    success = stitch_videos_side_by_side(video1, video2, output_path)
    sys.exit(0 if success else 1)

if __name__ == "__main__":
    main()

