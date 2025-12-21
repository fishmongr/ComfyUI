#!/usr/bin/env python3
"""
TeaCache vs Standard T2V Comparison Test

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
                # Calculate execution time from status
                exec_info = status.get('messages', [])
                for msg in exec_info:
                    if isinstance(msg, list) and len(msg) > 1:
                        if msg[0] == 'execution_success':
                            return time.time() - start_time, history[prompt_id]
                return time.time() - start_time, history[prompt_id]
        time.sleep(1)
    return None, None

def prepare_workflow(workflow, seed=None, test_prompt=None, enable_teacache=False, test_label="test"):
    """Prepare workflow with test settings for fair comparison."""
    # Use same seed for both tests
    if seed is None:
        seed = random.randint(0, 2**32 - 1)

    # Test parameters
    test_width = 512
    test_height = 512
    test_frames = 80  # ~5 seconds at 16fps

    # Shorter test prompt
    if test_prompt is None:
        test_prompt = "A cat walking slowly through a garden, soft lighting, cinematic"

    # Build filename prefix with test metadata
    cache_status = "teacache" if enable_teacache else "standard"
    filename_prefix = f"video/T2V-test_{test_label}_{cache_status}_seed{seed}_512x512_{test_frames}f"
    if enable_teacache:
        filename_prefix += "_TC0.15-15-95"  # TeaCache: threshold 0.15, start 15%, end 95% (quality-focused)

    # Update workflow parameters
    for node_id, node in workflow.items():
        inputs = node.get('inputs', {})

        # Update dimensions (EmptyHunyuanLatentVideo)
        if node.get('class_type') == 'EmptyHunyuanLatentVideo':
            inputs['width'] = test_width
            inputs['height'] = test_height
            inputs['length'] = test_frames

        # Update seed (KSamplerAdvanced)
        if node.get('class_type') == 'KSamplerAdvanced':
            if 'noise_seed' in inputs:
                inputs['noise_seed'] = seed

        # Update positive prompt
        if node.get('_meta', {}).get('title') == 'Positive Prompt':
            inputs['text'] = test_prompt

        # Update filename prefix (SaveVideo)
        if node.get('class_type') == 'SaveVideo':
            inputs['filename_prefix'] = filename_prefix

        # Enable/disable TeaCache
        if node.get('class_type') == 'TeaCache':
            if enable_teacache:
                inputs['rel_l1_thresh'] = 0.15  # Slightly more conservative for better quality (vs 0.2 official)
                inputs['start_percent'] = 0.15  # Start slightly later to preserve early structure
                inputs['end_percent'] = 0.95    # End slightly earlier to preserve final details
            else:
                inputs['rel_l1_thresh'] = 0.0  # Disabled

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
    """Run comparison test between standard and TeaCache workflows."""
    print("=" * 60)
    print("TeaCache vs Standard T2V Comparison Test")
    print("=" * 60)

    # Check ComfyUI status
    if not check_comfy_status():
        return

    print()

    # Load workflow (using integrated workflow with optional TeaCache)
    print("Loading workflow...")
    try:
        workflow = load_workflow("t2v_full.json")
        print("[OK] Workflow loaded successfully")
    except FileNotFoundError as e:
        print(f"[ERROR] Error loading workflow: {e}")
        return

    # Generate shared seed for fair comparison
    shared_seed = random.randint(0, 2**32 - 1)
    test_prompt = "A cat walking slowly through a garden, soft lighting, cinematic"

    print()
    print(f"Test Parameters:")
    print(f"  Resolution: 512x512")
    print(f"  Frames: 80 (~5s at 16fps)")
    print(f"  Seed: {shared_seed}")
    print(f"  Prompt: {test_prompt[:50]}...")
    print()

    results = {}

    # Warmup: Run a generic test job to hot-load models
    print("-" * 60)
    print("WARMUP: Running generic test job to hot-load models...")
    print("-" * 60)
    warmup_seed = random.randint(0, 2**32 - 1)
    workflow_warmup, _ = prepare_workflow(workflow.copy(), warmup_seed, test_prompt, enable_teacache=False, test_label="warmup")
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
    print("Waiting 5 seconds before benchmark tests...")
    time.sleep(5)
    print()

    # Test 1: Standard workflow (no TeaCache)
    print("-" * 60)
    print("TEST 1: Standard T2V (TeaCache disabled, rel_l1_thresh=0) - HOT LOADED")
    print("-" * 60)
    print("Queuing prompt...")
    workflow_standard, _ = prepare_workflow(workflow.copy(), shared_seed, test_prompt, enable_teacache=False, test_label="test1")
    prompt_id = queue_prompt(workflow_standard)
    if prompt_id:
        print(f"  Prompt ID: {prompt_id}")
        print("  Waiting for completion (this may take several minutes)...")
        exec_time, history = wait_for_completion(prompt_id)
        if exec_time:
            results['standard'] = exec_time
            print(f"[OK] Completed in {exec_time:.1f} seconds")
        else:
            print("[ERROR] Timeout or error")
    else:
        print("[ERROR] Failed to queue prompt")

    print()

    # Warmup for TeaCache: Run a generic test job to hot-load TeaCache models
    print()
    print("-" * 60)
    print("WARMUP: Running generic TeaCache test job to hot-load models...")
    print("-" * 60)
    warmup_seed_teacache = random.randint(0, 2**32 - 1)
    workflow_warmup_teacache, _ = prepare_workflow(workflow.copy(), warmup_seed_teacache, test_prompt, enable_teacache=True, test_label="warmup")
    prompt_id = queue_prompt(workflow_warmup_teacache)
    if prompt_id:
        print(f"  Warmup Prompt ID: {prompt_id}")
        print("  Waiting for warmup completion...")
        warmup_time, _ = wait_for_completion(prompt_id)
        if warmup_time:
            print(f"[OK] Warmup completed in {warmup_time:.1f} seconds (TeaCache models now hot-loaded)")
        else:
            print("[WARNING] Warmup timeout, continuing anyway...")
    else:
        print("[WARNING] Warmup failed, continuing anyway...")
    
    print()
    print("Waiting 5 seconds before benchmark test...")
    time.sleep(5)
    print()

    # Test 2: TeaCache workflow
    print("-" * 60)
    print("TEST 2: T2V with TeaCache (rel_l1_thresh=0.15, start=15%, end=95% - quality-focused) - HOT LOADED")
    print("-" * 60)
    print("Queuing prompt...")
    workflow_teacache, _ = prepare_workflow(workflow.copy(), shared_seed, test_prompt, enable_teacache=True, test_label="test2")
    prompt_id = queue_prompt(workflow_teacache)
    if prompt_id:
        print(f"  Prompt ID: {prompt_id}")
        print("  Waiting for completion...")
        exec_time, history = wait_for_completion(prompt_id)
        if exec_time:
            results['teacache'] = exec_time
            print(f"[OK] Completed in {exec_time:.1f} seconds")
        else:
            print("[ERROR] Timeout or error")
    else:
        print("[ERROR] Failed to queue prompt")

    # Summary
    print()
    print("=" * 60)
    print("RESULTS SUMMARY")
    print("=" * 60)
    if 'standard' in results and 'teacache' in results:
        speedup = results['standard'] / results['teacache']
        time_saved = results['standard'] - results['teacache']
        print(f"Standard T2V:  {results['standard']:.1f}s")
        print(f"TeaCache T2V:  {results['teacache']:.1f}s")
        print(f"")
        print(f">>> Speedup:     {speedup:.2f}x")
        print(f">>> Time saved:  {time_saved:.1f}s ({time_saved/results['standard']*100:.0f}%)")
        print()
        print("Check ComfyUI output folder for generated videos to compare quality")
    else:
        print("[ERROR] Could not complete both tests for comparison")

if __name__ == "__main__":
    run_test()



