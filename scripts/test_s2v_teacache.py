#!/usr/bin/env python3
"""
TeaCache vs Standard S2V Comparison Test

Runs both workflows and compares timing and outputs.
"""

import json
import time
import urllib.request
import urllib.error
import random
import os

COMFY_URL = "http://127.0.0.1:8188"
WORKFLOW_DIR = os.path.join(os.path.dirname(__file__), "..", "workflows", "wan2.2")

def load_workflow(filename):
    """Load a workflow JSON file."""
    path = os.path.join(WORKFLOW_DIR, filename)
    with open(path, 'r', encoding='utf-8') as f:
        return json.load(f)

def queue_prompt(workflow, client_id="test-client"):
    """Queue a workflow prompt and return the prompt_id."""
    data = json.dumps({"prompt": workflow, "client_id": client_id}).encode('utf-8')
    req = urllib.request.Request(
        f"{COMFY_URL}/prompt",
        data=data,
        headers={'Content-Type': 'application/json'}
    )
    try:
        with urllib.request.urlopen(req) as response:
            result = json.loads(response.read().decode('utf-8'))
            return result.get('prompt_id')
    except urllib.error.URLError as e:
        print(f"Error connecting to ComfyUI: {e}")
        return None

def get_history(prompt_id):
    """Get the execution history for a prompt."""
    try:
        with urllib.request.urlopen(f"{COMFY_URL}/history/{prompt_id}") as response:
            return json.loads(response.read().decode('utf-8'))
    except urllib.error.URLError:
        return {}

def wait_for_completion(prompt_id, timeout=600):
    """Wait for a prompt to complete and return execution time."""
    start_time = time.time()
    while time.time() - start_time < timeout:
        history = get_history(prompt_id)
        if prompt_id in history:
            status = history[prompt_id].get('status', {})
            if status.get('completed', False) or status.get('status_str') == 'success':
                exec_info = status.get('messages', [])
                for msg in exec_info:
                    if isinstance(msg, list) and len(msg) > 1:
                        if msg[0] == 'execution_success':
                            return time.time() - start_time, history[prompt_id]
                return time.time() - start_time, history[prompt_id]
        time.sleep(1)
    return None, None

def prepare_workflow(workflow, seed=None, enable_teacache=False, test_label="test"):
    """Prepare workflow with test settings for fair comparison."""
    if seed is None:
        seed = random.randint(0, 2**32 - 1)

    # Test parameters
    test_width = 512
    test_height = 512
    test_frames = 77  # ~4.8 seconds at 16fps (standard S2V length)
    test_audio_start = 10.0  # Start 10 seconds into audio for lip sync testing
    test_audio_duration = 5.0  # 5 seconds of audio

    # Use a test audio file from input folder
    test_audio = "ghosttown-djs_-_my-boo-hitmans-mix.m4a"
    test_ref_image = "slothi.jpg"  # Optional reference image
    
    # Build filename prefix with test metadata
    cache_status = "teacache" if enable_teacache else "standard"
    filename_prefix = f"video/S2V-test_{test_label}_{cache_status}_seed{seed}_512x512_{test_frames}f"
    if enable_teacache:
        filename_prefix += "_TC0.15-15-95"  # TeaCache: threshold 0.15, start 15%, end 95% (quality-focused)
    
    # Update workflow parameters
    for node_id, node in workflow.items():
        inputs = node.get('inputs', {})

        # Update dimensions (WanSoundImageToVideo)
        if node.get('class_type') == 'WanSoundImageToVideo':
            inputs['width'] = test_width
            inputs['height'] = test_height
            inputs['length'] = test_frames

        # Update seed (KSampler)
        if node.get('class_type') == 'KSampler':
            if 'seed' in inputs:
                inputs['seed'] = seed
            # Also check for noise_seed in case it's used
            if 'noise_seed' in inputs:
                inputs['noise_seed'] = seed

        # Update audio file (LoadAudio)
        if node.get('class_type') == 'LoadAudio':
            if 'audio' in inputs:
                inputs['audio'] = test_audio

        # Update audio start and duration (TrimAudioDuration)
        if node.get('class_type') == 'TrimAudioDuration':
            if 'start_index' in inputs:
                inputs['start_index'] = test_audio_start
            if 'duration' in inputs:
                inputs['duration'] = test_audio_duration

        # Update reference image (LoadImage)
        if node.get('class_type') == 'LoadImage':
            if 'image' in inputs:
                inputs['image'] = test_ref_image

        # Update filename prefix (SaveVideo)
        if node.get('class_type') == 'SaveVideo':
            inputs['filename_prefix'] = filename_prefix

        # TeaCache removed - does not work with S2V workflows
        # TeaCache only supports T2V and I2V, not S2V

    return workflow, seed

def check_comfy_status():
    """Check if ComfyUI is running and responsive."""
    try:
        with urllib.request.urlopen(f"{COMFY_URL}/system_stats", timeout=5) as response:
            stats = json.loads(response.read().decode('utf-8'))
            print("[OK] ComfyUI is running")
            devices = stats.get('devices', [])
            for device in devices:
                name = device.get('name', 'Unknown')
                vram_total = device.get('vram_total', 0) / (1024**3)
                vram_free = device.get('vram_free', 0) / (1024**3)
                print(f"   GPU: {name}")
                print(f"   VRAM: {vram_free:.1f}GB free / {vram_total:.1f}GB total")
            return True
    except urllib.error.URLError as e:
        print(f"[ERROR] ComfyUI not responding: {e}")
        print(f"   Make sure ComfyUI is running on {COMFY_URL}")
        return False

def run_test():
    """Run S2V workflow test (TeaCache not supported)."""
    print("=" * 60)
    print("S2V Workflow Test (Standard - TeaCache Not Supported)")
    print("=" * 60)

    # Check ComfyUI status
    if not check_comfy_status():
        return

    print()

    # Load workflow
    print("Loading workflow...")
    try:
        workflow = load_workflow("s2v_full.json")
        print("[OK] Workflow loaded successfully")
    except FileNotFoundError as e:
        print(f"[ERROR] Error loading workflow: {e}")
        return

    # Generate shared seed for fair comparison
    shared_seed = random.randint(0, 2**32 - 1)

    print()
    print(f"Test Parameters:")
    print(f"  Resolution: 512x512")
    print(f"  Frames: 77 (~4.8s at 16fps)")
    print(f"  Seed: {shared_seed}")
    print(f"  Test Audio: ghosttown-djs_-_my-boo-hitmans-mix.m4a")
    print(f"  Audio Start: 10.0s (for lip sync testing)")
    print(f"  Audio Duration: 5.0s")
    print(f"  Reference Image: slothi.jpg")
    print()
    print("NOTE: TeaCache is NOT supported for S2V workflows.")
    print("      TeaCache only works with T2V and I2V models.")
    print("      This test runs standard S2V only to verify workflow correctness.")
    print()

    # Warmup: Run a generic test job to hot-load models
    print("-" * 60)
    print("WARMUP: Running generic test job to hot-load models...")
    print("-" * 60)
    warmup_seed = random.randint(0, 2**32 - 1)
    workflow_warmup, _ = prepare_workflow(workflow.copy(), warmup_seed, enable_teacache=False, test_label="warmup")
    prompt_id = queue_prompt(workflow_warmup)
    if prompt_id:
        print(f"  Warmup Prompt ID: {prompt_id}")
        print("  Waiting for warmup completion...")
        warmup_time, _ = wait_for_completion(prompt_id)
        if warmup_time:
            print(f"[OK] Warmup completed in {warmup_time:.1f} seconds (models now hot-loaded)")
        else:
            print("[WARNING] Warmup timeout, continuing anyway...")
    else:
        print("[WARNING] Warmup failed, continuing anyway...")
    
    print()
    print("Waiting 5 seconds before test...")
    time.sleep(5)
    print()

    # Test: Standard S2V workflow
    print("-" * 60)
    print("TEST: Standard S2V (Hot Loaded)")
    print("-" * 60)
    print("Queuing prompt...")
    workflow_test, _ = prepare_workflow(workflow.copy(), shared_seed, enable_teacache=False, test_label="test")
    prompt_id = queue_prompt(workflow_test)
    if prompt_id:
        print(f"  Prompt ID: {prompt_id}")
        print("  Waiting for completion (this may take several minutes)...")
        exec_time, history = wait_for_completion(prompt_id)
        if exec_time:
            print(f"[OK] Completed in {exec_time:.1f} seconds")
            print()
            print("Check ComfyUI output folder for generated video")
            print("Verify:")
            print("  - Reference image (slothi.jpg) is visible and correct")
            print("  - Audio lip sync is working (audio starts at 10s mark)")
        else:
            print("[ERROR] Timeout or error")
    else:
        print("[ERROR] Failed to queue prompt")

if __name__ == "__main__":
    run_test()
