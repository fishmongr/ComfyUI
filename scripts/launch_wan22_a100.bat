@echo off
REM ==============================================================================
REM Optimized Launch Script for Wan 2.2 on A100
REM ==============================================================================
REM Target: 75-95s per pass @ 832x1216, two-pass workflow
REM Updated: Fixed SageAttention detection, removed save_env.py dependency
REM ==============================================================================

echo ========================================
echo Wan 2.2 - A100 Optimized Launch
echo ========================================
echo.

REM Set working directory
cd /d %~dp0..

REM ========================================
REM Environment Variable Configuration
REM ========================================

REM Enable CUDA memory optimizations (generous for 40/80GB)
set PYTORCH_CUDA_ALLOC_CONF=max_split_size_mb:512,expandable_segments:True

REM Enable PyTorch compile
set TORCH_COMPILE=1
set TORCH_COMPILE_MODE=max-autotune

REM Disable CUDA launch blocking
set CUDA_LAUNCH_BLOCKING=0

REM Optimize thread usage for data center
set OMP_NUM_THREADS=16

REM Use lazy CUDA module loading
set CUDA_MODULE_LOADING=LAZY

echo Environment Variables Set:
echo   PYTORCH_CUDA_ALLOC_CONF=%PYTORCH_CUDA_ALLOC_CONF%
echo   TORCH_COMPILE=%TORCH_COMPILE%
echo   OMP_NUM_THREADS=%OMP_NUM_THREADS%
echo.

REM ========================================
REM ComfyUI Launch Arguments for A100
REM ========================================

echo Starting ComfyUI with A100 optimizations...
echo.

REM Activate virtual environment
call venv\Scripts\activate.bat

REM Check if SageAttention is available
echo Checking for SageAttention...
python -c "import sageattention" 2>nul
if %ERRORLEVEL% EQU 0 (
    echo   SageAttention: AVAILABLE - will use --use-sage-attention
    set SAGE_FLAG=--use-sage-attention
) else (
    echo   SageAttention: NOT INSTALLED - using PyTorch attention
    echo.
    echo   To install SageAttention on Windows for better performance:
    echo   1. pip install triton-windows==3.3.1
    echo   2. pip install https://github.com/woct0rdho/SageAttention/releases/download/v2.2.0-windows/sageattention-2.2.0+cu128torch2.7.1-cp312-cp312-win_amd64.whl
    echo.
    set SAGE_FLAG=--use-pytorch-cross-attention
)

echo.

REM Launch ComfyUI with optimized flags for A100 (Ampere architecture)
python main.py ^
  --gpu-only ^
  --cuda-malloc ^
  %SAGE_FLAG% ^
  --preview-method auto ^
  --verbose INFO

REM Note:
REM - gpu-only for maximum speed (40/80GB VRAM is plenty)
REM - SageAttention is optimal if available, falls back to PyTorch SDPA
REM - For FlashAttention (if installed), use --use-flash-attention instead

pause
