@echo off
REM ==============================================================================
REM Optimized Launch Script for Wan 2.2 on RTX 5090
REM ==============================================================================
REM Target: 67-80s per pass @ 832x1216, two-pass workflow
REM Created: 2025-11-23
REM Updated: Fixed SageAttention detection, removed save_env.py dependency
REM ==============================================================================

echo ========================================
echo Wan 2.2 - RTX 5090 Optimized Launch
echo ========================================
echo.

REM Set working directory
cd /d %~dp0..

REM ========================================
REM Environment Variable Configuration
REM ========================================

REM Disable ComfyUI Manager front-end and registry fetching (faster startup)
set DISABLE_COMFYUI_MANAGER_FRONT=1

REM Enable CUDA memory optimizations
REM NO expandable_segments - causes allocator corruption on Blackwell after OOM
set PYTORCH_CUDA_ALLOC_CONF=max_split_size_mb:256,garbage_collection_threshold:0.8,expandable_segments:False

REM Disable PyTorch compile (adds VRAM overhead, causes model offloading at 81 frames)
set TORCH_COMPILE=0
set TORCH_COMPILE_MODE=reduce-overhead

REM Disable CUDA launch blocking for async execution (performance)
set CUDA_LAUNCH_BLOCKING=0

REM Optimize thread usage
set OMP_NUM_THREADS=8

REM Use lazy CUDA module loading (faster startup)
set CUDA_MODULE_LOADING=LAZY

echo Environment Variables Set:
echo   PYTORCH_CUDA_ALLOC_CONF=%PYTORCH_CUDA_ALLOC_CONF%
echo   TORCH_COMPILE=%TORCH_COMPILE%
echo   TORCH_COMPILE_MODE=%TORCH_COMPILE_MODE%
echo   OMP_NUM_THREADS=%OMP_NUM_THREADS%
echo.

REM ========================================
REM ComfyUI Launch Arguments for RTX 5090
REM ========================================

echo Starting ComfyUI with RTX 5090 optimizations...
echo.

REM ========================================
REM Activate Python Virtual Environment
REM ========================================
if exist "venv\Scripts\activate.bat" (
    echo Activating Python virtual environment...
    call venv\Scripts\activate.bat
    echo   Python: 
    python --version
) else (
    echo ERROR: Virtual environment not found at venv\Scripts\activate.bat
    echo Please ensure ComfyUI is installed with a virtual environment.
    pause
    exit /b 1
)
echo.

REM Check if SageAttention is available
REM NOTE: Most SageAttention wheels are compiled for SM 8.9 (Ada), not SM 12.0 (Blackwell)
REM If you see "no kernel image available" errors, use PyTorch SDPA instead
echo Checking for SageAttention...
python -c "import sageattention" 2>nul
if %ERRORLEVEL% EQU 0 (
    echo   SageAttention: AVAILABLE
    echo   WARNING: Most SageAttention builds are NOT compiled for Blackwell (SM 12.0)
    echo   If you see CUDA kernel errors, switch to PyTorch attention instead
    echo   Using PyTorch SDPA (safer for RTX 5090 Blackwell)
    set SAGE_FLAG=--use-pytorch-cross-attention
) else (
    echo   SageAttention: NOT INSTALLED - using PyTorch attention
    set SAGE_FLAG=--use-pytorch-cross-attention
)

echo.

REM Launch ComfyUI with optimized flags for RTX 5090 (Blackwell)
REM --gpu-only: Prevents lowvram mode which causes 9x slowdown
REM --normalvram allowed lowvram patches (300-900) causing 34s vs 23s
REM --highvram caused OOM during FP8 quantization
REM --disable-pinned-memory: Required for Blackwell stability
REM --reserve-vram 2: Reserve 2GB for OS/drivers
python main.py ^
  --gpu-only ^
  --reserve-vram 2 ^
  --cuda-malloc ^
  --disable-pinned-memory ^
  %SAGE_FLAG% ^
  --preview-method auto ^
  --verbose INFO

REM Note: 
REM - CRITICAL: --highvram causes OOM on RTX 5090 (Blackwell pinned memory issue)
REM - --normalvram + --disable-pinned-memory: Required for Blackwell stability
REM - PyTorch SDPA: Default for Blackwell (SM 12.0) - SageAttention often not compiled for SM 12.0
REM - If using SageAttention, ensure it's compiled for SM 12.0 (Blackwell) or you'll get kernel errors
REM - TORCH_COMPILE=0: Compile adds VRAM overhead, not stable on Blackwell yet
REM - Optimal frame counts: 25-61 frames (no offloading), 81+ frames (some offloading)
REM - For best performance: Use 61 frames (~93s, no offloading)

pause
