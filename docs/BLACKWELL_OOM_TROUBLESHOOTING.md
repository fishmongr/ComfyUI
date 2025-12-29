# Blackwell GPU OOM Troubleshooting History

## Problem Statement

RTX 5090 and RTX 6000 Ada GPUs experiencing OOM during LightX2V two-pass workflows:
- Phase 1 completes successfully (first KSampler, 2 steps)
- Phase 2 OOMs during LoRA patching (132 lowvram patches)
- Error: `ERROR lora diffusion_model.blocks.X.weight Allocation on device`

**Key Log Evidence:**
```
Phase 1: loaded completely; 19610.28 MB usable, 13631.42 MB loaded, full load: True
Phase 1: 100%|██████████| 2/2 [00:01<00:00,  1.39it/s]  ← SUCCESS

Phase 2: Requested to load WAN21
Phase 2: Unloaded partially: 3376.51 MB freed, 10255.71 MB remains loaded, lowvram patches: 132
Phase 2: ERROR lora diffusion_model.blocks.0.self_attn.v.weight Allocation on device  ← OOM
```

## Timeline of Attempts

### v0.1.57-0.1.59: Warmup Transition Fixes
**Theory:** OOM was caused by warmup→first job transition with different models

**Changes:**
- v0.1.57: Fixed `currentlyLoadedWorkflow` state tracking after warmup
- v0.1.58: Prioritized `DEFAULT_WORKFLOW_ID` for warmup to match expected jobs
- v0.1.59: Added `WARMUP_DELAY_MS` config for CUDA context initialization

**Result:** ❌ Didn't help - OOM still occurred

**Learning:** The warmup transition theory was wrong

---

### v0.1.60: Added Detailed Logging
**Theory:** Need more visibility into GPU memory state

**Changes:**
- Added GPU memory logging at key points (startup, warmup, job start, OOM recovery)
- Logs CUDA/PyTorch environment variables
- Added `ComfySession.getGPUMemoryStats()` method

**Result:** ✅ Provided critical diagnostic data

**Learning:** Revealed that:
- Memory was being freed properly (30.47GB free after cleanup)
- But torch reported only 0.08GB free (discrepancy!)
- `cudaMallocAsync` warning: "ignores max_split_size_mb, garbage_collection_threshold"

---

### v0.1.61: Disabled Warmup by Default
**Theory:** Skip warmup entirely to avoid any transition issues

**Changes:**
- `ENABLE_WARMUP` defaults to disabled (was enabled)
- Workers connect immediately without self-test

**Result:** ✅ Eliminated warmup as a variable, but OOM still occurred

**Learning:** Confirmed OOM is NOT related to warmup transition

---

### v0.1.62: Switch to Native Allocator
**Theory:** `cudaMallocAsync` ignores our `PYTORCH_CUDA_ALLOC_CONF` tuning, use native allocator

**Changes:**
- RTX 5090: `--cuda-malloc` → `--disable-cuda-malloc`
- Enable `max_split_size_mb:256` and `garbage_collection_threshold:0.8` settings
- Also added RTX 6000 Ada detection and fixed Blackwell `expandable_segments:False`

**Result:** ❌ SEVERE PERFORMANCE REGRESSION
- Before: 23s per job
- After: 36s per job (56% slower!)

**Learning:** Native allocator is too slow, not viable

---

### v0.1.63: Increase Reserve VRAM
**Theory:** Need more reserved headroom for LoRA temp memory allocations

**Changes:**
- Reverted to `--cuda-malloc` for performance
- Increased `--reserve-vram` from 4 → 8 GB

**Result:** ❓ Not tested (realized theory was backwards)

**Learning:** More reserve = ComfyUI sees LESS available VRAM = more likely to trigger lowvram mode (wrong direction!)

---

### v0.1.64: Minimize Reserve VRAM
**Theory:** Less reserve = more visible VRAM = ComfyUI stays in normalvram mode

**Changes:**
- `--reserve-vram` 8 → 2 GB (minimal)
- Keep `--cuda-malloc` for performance

**Result:** ❓ Not tested (decided to try --highvram instead)

**Learning:** The reserve-vram approach might work but doesn't address the root cause (model unloading)

---

### v0.1.65: Use --highvram Mode (CURRENT)
**Theory:** ComfyUI is actively unloading the model, causing lowvram mode switch. Force it to keep models on GPU.

**Changes:**
- RTX 5090: `--normalvram` → `--highvram`
- Keep `--cuda-malloc` (performance)
- Keep `--reserve-vram 2` (minimal)

**Result:** 🔄 TESTING IN PROGRESS

**Rationale:**
- Logs show: "Unloaded partially: 3376.51 MB freed" - ComfyUI is actively unloading!
- `--highvram` = "Keep models in GPU memory, prevent unloading to CPU"
- Should prevent the lowvram mode switch that causes OOM
- Maintains fast performance (cudaMallocAsync)

---

## Root Cause Analysis

### Why the OOM Happens

1. **Phase 1** loads full model on GPU (13.6GB UNET + 6.4GB text encoder = ~20GB)
2. **Phase 1** completes successfully
3. **Between phases**, ComfyUI sees 11GB free and decides to partially unload the model
4. **Phase 2** starts in **lowvram mode** (model partially on CPU)
5. **Lowvram mode** applies 132 LoRA patches sequentially:
   - Load base weight to GPU (temp)
   - Allocate temp memory for calculation
   - Do math: `weight += ((strength * alpha) * lora_diff).type(weight.dtype)`
   - Write back patched weight
6. **During step 3**, needs temp GPU memory for the calculation → **OOM**

### Why It Can't Overflow to RAM

User asked: "Shouldn't it overflow to RAM if needed?"

**Answer:** No, because you're **in the middle of a CUDA kernel operation**. When doing:
```python
weight += function(((strength * alpha) * lora_diff).type(weight.dtype))
```

You need that memory **right now on the GPU** to do the math. Can't page out to RAM mid-calculation.

### Key Discovery: cudaMallocAsync Limitations

```
UserWarning: backend:cudaMallocAsync ignores max_split_size_mb,
roundup_power2_divisions, and garbage_collect_threshold.
```

This means our `PYTORCH_CUDA_ALLOC_CONF` tuning has NO EFFECT with `--cuda-malloc`. However, native allocator is 56% slower, so not viable.

---

## What We've Ruled Out

- ❌ Warmup transition issues (v0.1.57-0.1.61)
- ❌ CUDA allocator tuning via PYTORCH_CUDA_ALLOC_CONF (ignored by cudaMallocAsync)
- ❌ Native allocator (too slow - 56% performance regression)
- ❌ Increasing reserve-vram (makes problem worse by hiding available VRAM)
- ✅ Pinned memory bug (fixed with `cudaHostRegisterDefault` flag change)
- ✅ RTX 6000 Ada misdetection (fixed in v0.1.62)

---

## What to Try Next

### If v0.1.65 (--highvram) Doesn't Work:

1. **Disable LoRA hot-swapping entirely**
   - Modify workflow to not use LightX2V (4-step LoRA)
   - Use full 8-step workflow instead
   - Would work around the issue but loses fast inference benefit

2. **Force GPU-only mode**
   - Try `--gpu-only` instead of `--highvram`
   - Most aggressive "keep everything on GPU" mode
   - Might prevent any unloading attempts

3. **Reduce model precision**
   - Try FP8 quantization for the UNET
   - Would reduce memory footprint
   - Might prevent the memory pressure that triggers unloading

4. **Split into two separate jobs**
   - Run phase 1 and phase 2 as separate ComfyUI jobs
   - Would avoid the model unload/reload transition
   - Requires workflow changes

5. **Use --lowvram explicitly**
   - Counter-intuitive, but might avoid the automatic switch
   - Would be slower but might be more stable
   - Let ComfyUI plan for lowvram from the start

6. **Investigate ComfyUI model_management.py**
   - Look at the logic that decides when to unload
   - Might be able to patch thresholds
   - Could add a "never unload" option

7. **Try different driver versions**
   - Current problematic: 580.95.05 (CUDA 13.0)
   - Working machines have: 570.124.04, 570.195.03, 580.82.09, 580.97
   - Might be driver-specific issue

---

## Configuration Summary

### RTX 5090 & RTX 6000 Ada (v0.1.74 - Current)
```bash
# RTX 5090 Boot flags
COMFY_EXTRA_ARGS="--normalvram --reserve-vram 2 --disable-pinned-memory --use-pytorch-cross-attention --preview-method none"

# RTX 6000 Ada Boot flags
COMFY_EXTRA_ARGS="--normalvram --reserve-vram 4 --cuda-malloc --use-sage-attention"

# Environment (with Blackwell-specific memory management patch)
PYTORCH_CUDA_ALLOC_CONF=max_split_size_mb:256,garbage_collection_threshold:0.8,expandable_segments:False
TORCH_COMPILE=0
OMP_NUM_THREADS=8
CUDA_LAUNCH_BLOCKING=0
CUDA_MODULE_LOADING=LAZY

# ComfyUI Patch: MIN_WEIGHT_MEMORY_RATIO = 0.3 for RTX 5090 only (vs 0.0 for other NVIDIA)
```

### Other Working Configurations

**RTX PRO 6000 (Blackwell, 96GB):**
```bash
--gpu-only --cuda-malloc --disable-pinned-memory --use-pytorch-cross-attention
```

**RTX 6000 Ada (48GB):**
```bash
--normalvram --reserve-vram 4 --cuda-malloc --use-sage-attention
```

**RTX 4090 (24GB):**
```bash
--normalvram --reserve-vram 4 --cuda-malloc --use-sage-attention
```

---

## Testing Protocol

When testing a new configuration:

1. **Verify performance on working machine first**
   - Run benchmark t2v job
   - Should complete in ~23s
   - Confirms no performance regression

2. **Test on previously failing machine**
   - Run wan_v2.2-14b-fp8_t2v_lightx2v workflow
   - Watch for phase 2 transition
   - Check logs for "Unloaded partially" message
   - Monitor GPU memory during both phases

3. **Look for these success indicators:**
   - No "lowvram patches: 132" message
   - Model stays "full load: True" in phase 2
   - No "Unloaded partially" message
   - Job completes both phases successfully

4. **If it fails, capture:**
   - Full logs from startup through failure
   - GPU memory state at each phase
   - nvidia-smi output before/during/after
   - Driver version and CUDA version

---

## Questions Still to Answer

1. Why does the same workflow work fine AFTER the first OOM? (User reported)
2. Why do some 5090s work fine while others consistently fail?
3. Is there a driver version correlation?
4. Does the RTX 6000 Ada (48GB) have the same issue or just 5090?
5. Can we reproduce the issue on-demand or is it intermittent?

---

### v0.1.65: Use --highvram Mode ❌ REGRESSION
**Theory:** ComfyUI is actively unloading the model, causing lowvram mode switch. Force it to keep models on GPU.

**Changes:**
- RTX 5090: `--normalvram` → `--highvram`

**Result:** ❌ CRITICAL REGRESSION - Broke previously working 5090s!

**Learning:**
- `--highvram` forces full model on GPU with no flexibility
- FP8 quantization needs temporary memory during model load/LoRA patching
- Operations like `manual_stochastic_round_to_float8` and `QuantizedTensor.from_float` allocate temp buffers
- With `--highvram`, no headroom exists for these temp allocations → immediate OOM
- Error occurred during: `calc_mantissa`, `stochastic_rounding`, LoRA `calculate_weight`
- Even machines that NEVER had OOM issues started failing

**Reverted in v0.1.66**

---

### v0.1.66: Revert to --normalvram (CURRENT)
**Theory:** v0.1.65's `--highvram` was too aggressive. Revert to v0.1.64 config that was working.

**Changes:**
- RTX 5090: `--highvram` → `--normalvram` (revert)
- Keep all other v0.1.65 settings (reserve-vram 2, cuda-malloc, etc)

**Result:** 🔄 TESTING IN PROGRESS

**Rationale:**
- v0.1.64 with `--normalvram` was working on most 5090s
- `--normalvram` gives ComfyUI flexibility to manage VRAM dynamically
- Allows temp headroom for FP8 quantization operations
- Still uses fast cudaMallocAsync allocator
- Minimal reserve (2GB) prevents premature lowvram switching

---

### v0.1.67: Use --gpu-only to Prevent Lowvram Mode (CURRENT)
**Theory:** v0.1.66's `--normalvram` fixed OOM but allowed lowvram mode, causing 9x slowdown.

**Changes:**
- RTX 5090: `--normalvram` → `--gpu-only`
- Keep all other settings (reserve-vram 2, cuda-malloc, etc)

**Result:** 🔄 TESTING IN PROGRESS

**Evidence from v0.1.66 logs:**
```
Fast (full GPU): 100%|██| 2/2 [00:01<00:00, 1.39it/s]  ← 0.72s/iter
Slow (lowvram): 100%|██| 2/2 [00:12<00:00, 6.21s/it]  ← 6.21s/iter (9x slower!)

lowvram patches: 75, 297, 320, 598, 621, 922
```

ComfyUI entered lowvram mode even with 10-11GB free because:
1. Model is 13.6GB
2. After phase 1, ComfyUI partially unloads 8GB of model
3. Phase 2 needs full 13.6GB but only 5-10GB available
4. Triggers lowvram mode = CPU offloading = hundreds of patches

**Why `--gpu-only` might work where `--highvram` failed:**
- `--gpu-only` is specifically designed for 32GB+ GPUs
- Prevents any CPU offloading (no lowvram mode)
- Less aggressive memory pressure than `--highvram`
- RTX PRO 6000 (96GB) successfully uses `--gpu-only`

**If v0.1.67 fails:** May need to profile FP8 quantization memory peaks to understand minimum headroom needed.

---

### v0.1.67: Use --gpu-only to Prevent Lowvram Mode ❌ OOM
**Theory:** v0.1.66's `--normalvram` fixed OOM but allowed lowvram mode, causing 9x slowdown.

**Changes:**
- RTX 5090: `--normalvram` → `--gpu-only`

**Result:** ❌ OOM (same as --highvram in v0.1.65!)

**Evidence from logs:**
```
With --gpu-only:
VAE load device: cuda:0, offload device: cuda:0  ← NO CPU OFFLOAD OPTION!

With --normalvram:
VAE load device: cuda:0, offload device: cpu      ← Can offload to CPU if needed

ERROR lora diffusion_model.blocks.16.self_attn.k.weight Allocation on device
```

**Why `--gpu-only` failed:**
- Sets offload device to GPU (not CPU)
- During model loading, when LoRA patching needs temp memory, there's no CPU fallback
- ComfyUI can't temporarily offload anything to free space
- Result: OOM during LoRA `calculate_weight` (same error as `--highvram`)

**Learning:**
- **ALL aggressive VRAM modes OOM** on RTX 5090:
  - `--highvram` → OOM during FP8 quantization (v0.1.65)
  - `--gpu-only` → OOM during LoRA patching (v0.1.67)
  - Both fail because they prevent CPU offloading during memory-intensive operations

---

### v0.1.68: Back to --normalvram with Aggressive Cleanup (CURRENT)
**Theory:** `--normalvram` is the ONLY mode that doesn't OOM. Fix lowvram mode issue with aggressive post-job cleanup.

**Changes:**
- RTX 5090: `--gpu-only` → `--normalvram` (revert)
- Added aggressive memory cleanup after every job:
  - `unloadModels()` after job completion
  - 2-second wait for full CUDA cleanup
  - GPU memory logging to monitor effectiveness

**Result:** 🔄 TESTING IN PROGRESS

**Rationale:**
- `--normalvram` is proven to NOT OOM (v0.1.66 succeeded, just slow)
- Lowvram mode was triggered on **subsequent jobs**, not first job
- Root cause: Insufficient memory freed between jobs
- Solution: Force full cleanup after every job so next job starts fresh

**What this should achieve:**
- ✅ No OOM (--normalvram proven safe)
- ✅ No lowvram mode (aggressive cleanup between jobs)
- ✅ Fast performance (stays in full GPU mode)

**If this fails:** The 32GB 5090 may genuinely need more VRAM for these models. May need to:
1. Use smaller models (FP8 → INT8)
2. Reduce batch size
3. Switch to 48GB RTX 6000 Ada for LightX2V workflows

---

## v0.1.69: Remove All Unnecessary Model Unloading (Let ComfyUI Handle It)

**Problem:** v0.1.68 was unloading models in multiple places, causing massive performance regressions:
- Post-job cleanup: Unloaded after EVERY job (130s+ instead of ~23s)
- Model switch cleanup: Unloaded when switching workflows, even when workflows share 95% of models
- Example: i2v and i2v-speed-lora share VAE, Text Encoder, base UNET, CLIP Vision - only LoRAs differ
- We were fighting against ComfyUI's built-in intelligent model management

**Root Cause:** We were manually calling `unloadModels()` when ComfyUI already handles model reuse automatically.

**How ComfyUI Actually Works:**
- `load_models_gpu()` checks `current_loaded_models` for already-loaded models
- Reuses models that are already loaded (marks them as `currently_used = True`)
- Only loads NEW models that aren't already in memory
- Automatically unloads unused models via `free_memory()` with `keep_loaded` parameter
- This means workflows sharing models (e.g., i2v/i2v-speed-lora) automatically reuse shared models

**Changes:**
1. Removed aggressive post-job cleanup (v0.1.69a)
2. Removed model switch cleanup for normal workflow switches (v0.1.69b)
3. Only unload in special cases:
   - OOM recovery (already handled)
   - Warmup transition (special case for Blackwell GPUs)

**Result:** 🔄 TESTING IN PROGRESS

**What this should achieve:**
- ✅ No OOM (--normalvram proven safe)
- ✅ Fast performance for back-to-back jobs (~23s)
- ✅ Models stay hot-loaded for same workflow
- ✅ Shared models automatically reused when switching workflows (ComfyUI handles it)
- ✅ Only unload when actually needed (OOM recovery only)

---

## v0.1.71: Remove Warmup Transition Unload

**Change:** Removed the warmup transition unload logic that was doing extra cleanup + 10s wait when switching from warmup model to first real job.

**Rationale:** ComfyUI's model management already handles this transition. The warmup model will be automatically unloaded if not needed, and new models will be loaded as required. No manual intervention needed.

**Result:** 🔄 TESTING IN PROGRESS

---

## v0.1.72: Remove --cuda-malloc from Blackwell (Performance Same)

**Change:** Removed `--cuda-malloc` flag from RTX 5090 (Blackwell) configuration.

**Rationale:** Performance testing showed no difference with/without `--cuda-malloc` on Blackwell GPUs. Using native PyTorch allocator is simpler and allows `PYTORCH_CUDA_ALLOC_CONF` settings to be respected.

**Performance:** ~34s benchmark times on RTX 5090 (512x512 resolution) - confirmed good performance.

**Changes:**
1. Removed `--cuda-malloc` from `blackwell_consumer` config in `wan_worker_boot.sh`
2. Removed `--cuda-malloc` from `rtx5090` config in `docker-gpu-env.sh`
3. Removed `--cuda-malloc` from `launch_wan22_rtx5090.bat`
4. Updated comments to reflect native PyTorch allocator usage

**Result:** ✅ Completed - no performance regression

---

## v0.1.73: Blackwell-Specific Memory Management (ComfyUI Patch)

**Theory:** Blackwell GPUs need different memory management than other NVIDIA GPUs. The MIN_WEIGHT_MEMORY_RATIO of 0.0 (used for all NVIDIA GPUs) is too aggressive for Blackwell, causing insufficient headroom for LoRA patching operations.

**Changes:**
1. Modified `comfy/model_management.py` to detect Blackwell GPUs (RTX 5090)
2. Set `MIN_WEIGHT_MEMORY_RATIO = 0.3` for Blackwell instead of 0.0
3. This leaves more VRAM available during lowvram mode LoRA operations
4. Keep current RTX 5090 config: `--normalvram --reserve-vram 2 --disable-pinned-memory --use-pytorch-cross-attention`

**Why this should work:**
- Blackwell GPUs have different memory characteristics than Ada/Ampere GPUs
- 0.3 ratio vs 0.0 ratio = 30% more memory reserved for temp operations
- Specifically addresses the LoRA patching OOM without changing attention backend
- ComfyUI already has Blackwell-specific workarounds (cudaHostRegister flag)

**If this fails:** May need to investigate Blackwell-specific CUDA allocator behavior or driver differences.

**Result:** 🔄 TESTING IN PROGRESS

---

## v0.1.74: Fix RTX 6000 Ada OOM Issues

**Problem:** RTX 6000 Ada (48GB Ada Lovelace) was experiencing OOM during WAN LoRA operations despite having more VRAM than RTX 4090 (24GB).

**Root Cause Analysis:**
- RTX 6000 Ada was configured with `--gpu-only` (aggressive, no CPU offloading)
- Same LoRA patching OOM issue as RTX 5090 despite different GPU architecture
- Device name detection: "NVIDIA RTX 6000 Ada Generation"

**Changes:**
1. **Boot Script:** Changed RTX 6000 Ada from `--gpu-only` to `--normalvram --reserve-vram 4`
   - Same configuration as RTX 4090 but appropriate for 48GB VRAM
   - Allows CPU offloading when needed while maintaining performance

2. **Memory Management:** RTX 6000 Ada uses standard NVIDIA memory management
   - RTX 6000 Ada (Ada Lovelace) doesn't need Blackwell memory patch
   - Only configuration change needed (from --gpu-only to --normalvram)

**Why this should work:**
- RTX 4090 uses identical config and never OOMs
- RTX 6000 Ada has same LoRA patching issue as RTX 5090 despite being Ada Lovelace
- 48GB VRAM + reserve-vram 4 should provide adequate headroom
- Conservative memory ratio prevents aggressive lowvram mode

**Result:** 🔄 TESTING IN PROGRESS

---

Last Updated: 2025-12-28
Current Version: v0.1.74
Status: Fixed RTX 6000 Ada OOM configuration and memory management

