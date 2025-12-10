@echo off
REM ==============================================================================
REM Optimized Launch Script for Wan 2.2 on RTX 4090
REM ==============================================================================
REM Target: 80-100s per pass @ 832x1216, two-pass workflow
REM Updated: Fixed SageAttention detection, removed save_env.py dependency
REM ==============================================================================

echo ========================================
echo Wan 2.2 - RTX 4090 Optimized Launch
echo ========================================
echo.

REM Set working directory
cd /d %~dp0..

REM ========================================
REM Environment Variable Configuration
REM ========================================

REM Enable CUDA memory optimizations (more conservative for 24GB)
set PYTORCH_CUDA_ALLOC_CONF=max_split_size_mb:256,expandable_segments:True

REM Enable PyTorch compile (RTX 4090 can handle this)
set TORCH_COMPILE=1
set TORCH_COMPILE_MODE=max-autotune

REM Disable CUDA launch blocking for async execution
set CUDA_LAUNCH_BLOCKING=0

REM Optimize thread usage
set OMP_NUM_THREADS=8

REM Use lazy CUDA module loading
set CUDA_MODULE_LOADING=LAZY

echo Environment Variables Set:
echo   PYTORCH_CUDA_ALLOC_CONF=%PYTORCH_CUDA_ALLOC_CONF%
echo   TORCH_COMPILE=%TORCH_COMPILE%
echo   OMP_NUM_THREADS=%OMP_NUM_THREADS%
echo.

REM ========================================
REM ComfyUI Launch Arguments for RTX 4090
REM ========================================

echo Starting ComfyUI with RTX 4090 optimizations...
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

REM Launch ComfyUI with optimized flags for 24GB VRAM
python main.py ^
  --normalvram ^
  --reserve-vram 4 ^
  --cuda-malloc ^
  %SAGE_FLAG% ^
  --preview-method auto ^
  --verbose INFO

REM Note: 
REM - normalvram instead of highvram (24GB needs careful management)
REM - reserve-vram 4 to prevent OOM on two-pass workflows
REM - SageAttention is optimal if available, falls back to PyTorch SDPA

pause
