@echo off
setlocal enabledelayedexpansion

REM Version: 0.1.27
REM Date: 2025-12-23
REM ==============================================================================
REM Sogni Fast Worker Installer (Windows)
REM ==============================================================================
REM Installs and configures Sogni Fast Worker for AI generation.
REM Supports Comfy Worker, Flux Worker, and Stable Diffusion Worker.
REM ==============================================================================

set "GPU_TEST_IMAGE=nvidia/cuda:12.0.0-base-ubuntu22.04"

echo.
echo ==============================================
echo    Sogni Fast Worker Installer
echo ==============================================
echo.

REM Check system requirements
echo Checking system requirements...
call :check_system_requirements
if !ERRORLEVEL! neq 0 (
    echo System requirements not met. Exiting installer.
    pause
    exit /b 1
)

REM Check Docker
echo Checking Docker installation...
call :check_docker
if !ERRORLEVEL! neq 0 (
    pause
    exit /b 1
)

REM Select worker type
call :select_worker_type
if !ERRORLEVEL! neq 0 (
    pause
    exit /b 1
)

REM Driver baseline warning (only matters for Comfy Worker)
call :check_driver_baseline_for_selected_worker
if !ERRORLEVEL! neq 0 (
    pause
    exit /b 1
)

REM Configure worker (.env)
call :configure_worker
if !ERRORLEVEL! neq 0 (
    pause
    exit /b 1
)

REM Optional: validate selected worker image can access GPU (if image is already present)
call :validate_selected_worker_gpu_access_if_present
if !ERRORLEVEL! neq 0 (
    pause
    exit /b 1
)

REM Setup auto-start
call :setup_autostart

echo.
echo ==============================================
echo    Installation Complete!
echo ==============================================
echo.
echo To START: Double-click worker-start.bat
echo To STOP:  Double-click worker-stop.bat
echo To DEBUG: Double-click worker-debug.bat
echo.
echo Monitor your worker at: https://dashboard.sogni.ai/fast-workers
echo.
pause
exit /b 0

REM ==============================================================================
REM System Requirements Check
REM ==============================================================================
:check_system_requirements
echo Checking GPU...
where nvidia-smi >nul 2>nul
if !ERRORLEVEL! neq 0 (
    echo [ERROR] NVIDIA drivers not found. Please install NVIDIA drivers.
    exit /b 1
)

set "GPU_MODEL="
for /f "skip=1 tokens=*" %%G in ('nvidia-smi --query-gpu=name --format=csv 2^>nul') do (
    if not defined GPU_MODEL set "GPU_MODEL=%%G"
)

if "!GPU_MODEL!"=="" (
    echo [ERROR] Failed to detect GPU model.
    exit /b 1
)

echo Detected GPU: !GPU_MODEL!

REM Validate GPU model
echo !GPU_MODEL! | findstr /i /c:"RTX 4090" /c:"RTX 5090" /c:"RTX 5080" /c:"RTX 4080" /c:"RTX 4070 Ti Super" /c:"RTX 5070 Ti" /c:"RTX 3090" /c:"RTX 6000 Ada" /c:"RTX A6000" /c:"RTX Pro 6000" /c:"L40S" /c:"H100" /c:"H200" /c:"B100" /c:"B200" /c:"A100" >nul
if !ERRORLEVEL! neq 0 (
    echo [WARN] GPU may not be fully supported: !GPU_MODEL!
    echo [WARN] Recommended GPUs: RTX 4090, RTX 5090, H100, A100
    set /p CONTINUE="Continue anyway? (Y/N): "
    if /i not "!CONTINUE!"=="Y" exit /b 1
)

REM Check RAM
echo Checking system RAM...
set "RAM_MB="
set "RAM_GB="
for /f "usebackq tokens=*" %%p in (`powershell -NoProfile -Command "([Math]::Round((Get-CimInstance Win32_ComputerSystem).TotalPhysicalMemory/1MB))"`) do (
    set "RAM_MB=%%p"
)
if defined RAM_MB (
    set /a RAM_GB=RAM_MB/1024
    echo Detected RAM: !RAM_MB! MB ^(!RAM_GB! GB^)
    if !RAM_GB! LSS 16 (
        echo [WARN] Recommended minimum RAM is 16GB for image workers.
        echo [WARN] Comfy Worker video generation typically needs 40GB+.
        set /p CONTINUE="Continue anyway? (Y/N): "
        if /i not "!CONTINUE!"=="Y" exit /b 1
    )
) else (
    echo [WARN] Could not detect RAM. Continuing.
)

REM Check disk space (C:)
echo Checking available disk space on C: ...
set "FREE_DISK_GB="
for /f "usebackq tokens=*" %%A in (`powershell -NoProfile -Command "[Math]::Floor((Get-PSDrive -Name C).Free/1GB)"`) do (
    set "FREE_DISK_GB=%%A"
)
if not defined FREE_DISK_GB (
    echo [ERROR] Could not detect free disk space.
    exit /b 1
)
for /f "tokens=*" %%T in ("!FREE_DISK_GB!") do set "FREE_DISK_GB=%%T"
echo Detected free disk space: !FREE_DISK_GB! GB

set /a "DISK_CHECK=FREE_DISK_GB" 2>nul
if !DISK_CHECK! LSS 30 (
    echo [WARN] Sogni Fast Worker recommends at least 30GB free disk space ^(100GB+ for Comfy Worker^).
    set /p CONTINUE="Continue anyway? (Y/N): "
    if /i not "!CONTINUE!"=="Y" exit /b 1
)

echo [SUCCESS] System requirements check passed
exit /b 0

REM ==============================================================================
REM Docker Check
REM ==============================================================================
:check_docker
where docker >nul 2>nul
if !ERRORLEVEL! neq 0 (
    echo [ERROR] Docker Desktop is not installed.
    echo Opening Docker Desktop download page...
    start "" "https://www.docker.com/products/docker-desktop/"
    echo Please install Docker Desktop and run this installer again.
    exit /b 1
)

call :dockerCheck
if !ERRORLEVEL! neq 0 (
    echo [ERROR] Docker Desktop is not running.
    echo Please start Docker Desktop and run installer again.
    exit /b 1
)

echo [SUCCESS] Docker is running

echo Verifying Docker GPU passthrough using %GPU_TEST_IMAGE% ...
docker run --rm --gpus all %GPU_TEST_IMAGE% nvidia-smi >nul 2>&1
if !ERRORLEVEL! neq 0 (
    echo [ERROR] Docker GPU passthrough test failed.
    echo Fix checklist:
    echo   1^) Docker Desktop Settings ^> General: "Use the WSL 2 based engine"
    echo   2^) Docker Desktop Settings ^> Resources ^> WSL Integration: enable for your distro
    echo   3^) Confirm WSL2: run "wsl -l -v" and ensure Version is 2
    echo   4^) Update NVIDIA driver and reboot
    echo   5^) Restart Docker Desktop
    where wsl >nul 2>nul
    if !ERRORLEVEL! equ 0 (
        echo.
        echo WSL distros:
        wsl -l -v
    )
    exit /b 1
)

echo [SUCCESS] Docker is properly configured with GPU support
exit /b 0

:dockerCheck
docker info >nul 2>&1
exit /b %ERRORLEVEL%

REM ==============================================================================
REM Select Worker Type
REM ==============================================================================
:select_worker_type
echo.
echo Select the type of worker you want to install:
echo.
echo 1^) Sogni Comfy Worker ^(18.93GB image^)
echo    - Wan 2.2 video generation ^(T2V, I2V, S2V, Animation^)
echo    - Flux and modern image models
echo    - 100-200GB models auto-download
echo    - Requires 24GB+ VRAM for video, and typically 40GB+ system RAM
echo.
echo 2^) Sogni Flux Worker ^(17.29GB image^)
echo    - Flux image generation only
echo    - Fast setup, minimal disk space
echo    - Requires 16GB+ VRAM
echo.
echo 3^) Sogni Stable Diffusion Worker ^(16.45GB image^)
echo    - 87+ SD models + Controlnets
echo    - Maximum model variety
echo    - Requires 16GB+ VRAM
echo.
set /p WORKER_CHOICE=Enter your choice ^(1, 2, or 3^): 

if "!WORKER_CHOICE!"=="1" (
    set "WORKER_IMAGE=sogni/comfy-worker:latest"
    set "WORKER_NAME=Comfy Worker"
) else if "!WORKER_CHOICE!"=="2" (
    set "WORKER_IMAGE=sogni/sogni-flux-worker:latest"
    set "WORKER_NAME=Flux Worker"
) else if "!WORKER_CHOICE!"=="3" (
    set "WORKER_IMAGE=sogni/sogni-stable-diffusion-worker:latest"
    set "WORKER_NAME=Stable Diffusion Worker"

    REM For Stable Diffusion Worker, set defaults for model download behavior
    if not exist ".env" (
        type NUL > .env
    )

    set "TEMP_ENV=%TEMP%\env_%RANDOM%.tmp"

    if exist ".env" (
        findstr /v /b /c:"MAX_MODEL_FOLDER_SIZE_GB=" /c:"AUTO_DOWNLOAD_TO_MIN_MODEL_COUNT=" ".env" > "!TEMP_ENV!" 2>nul
    )

    echo MAX_MODEL_FOLDER_SIZE_GB=999>> "!TEMP_ENV!"
    echo AUTO_DOWNLOAD_TO_MIN_MODEL_COUNT=9999>> "!TEMP_ENV!"

    echo.
    echo Current environment variables for Stable Diffusion Worker:
    echo MAX_MODEL_FOLDER_SIZE_GB=999
    echo AUTO_DOWNLOAD_TO_MIN_MODEL_COUNT=9999
    set /p CHANGE_ENV_VARS=Do you want to change these values? ^(Y/N^): 

    if /i "!CHANGE_ENV_VARS!"=="Y" (
        set /p "MAX_MODEL_SIZE=Enter MAX_MODEL_FOLDER_SIZE_GB (default 999): "
        set /p "AUTO_DOWNLOAD_COUNT=Enter AUTO_DOWNLOAD_TO_MIN_MODEL_COUNT (default 9999): "
        if "!MAX_MODEL_SIZE!"=="" set "MAX_MODEL_SIZE=999"
        if "!AUTO_DOWNLOAD_COUNT!"=="" set "AUTO_DOWNLOAD_COUNT=9999"

        if exist ".env" (
            findstr /v /b /c:"MAX_MODEL_FOLDER_SIZE_GB=" /c:"AUTO_DOWNLOAD_TO_MIN_MODEL_COUNT=" ".env" > "!TEMP_ENV!" 2>nul
        )

        echo MAX_MODEL_FOLDER_SIZE_GB=!MAX_MODEL_SIZE!>> "!TEMP_ENV!"
        echo AUTO_DOWNLOAD_TO_MIN_MODEL_COUNT=!AUTO_DOWNLOAD_COUNT!>> "!TEMP_ENV!"
    )

    move /y "!TEMP_ENV!" ".env" >nul 2>&1
    if exist "!TEMP_ENV!" del "!TEMP_ENV!" >nul 2>&1
) else (
    echo [ERROR] Invalid choice. Please run the installer again and select 1, 2, or 3.
    exit /b 1
)

REM Update docker-compose.yaml with selected worker image
if exist "docker-compose.yaml" (
    powershell -NoProfile -Command "(Get-Content docker-compose.yaml) -replace 'image: sogni/.*:latest', 'image: !WORKER_IMAGE!' | Set-Content docker-compose.yaml"
    echo [SUCCESS] Updated docker-compose.yaml with !WORKER_NAME!
) else (
    echo [ERROR] docker-compose.yaml not found!
    exit /b 1
)

echo.
echo [SUCCESS] Selected !WORKER_NAME!
exit /b 0

REM ==============================================================================
REM Check B: Driver Baseline (only for Comfy Worker CUDA 12.8 images)
REM ==============================================================================
:check_driver_baseline_for_selected_worker
if not "!WORKER_CHOICE!"=="1" exit /b 0

echo.
echo Verifying NVIDIA driver baseline for Comfy Worker...

REM CUDA 12.8 on Windows is best supported with newer drivers; use 570.65 as a practical baseline.
set "REQUIRED_DRIVER=570.65"
set "DRIVER_VERSION="

for /f "skip=1 tokens=*" %%D in ('nvidia-smi --query-gpu=driver_version --format=csv 2^>nul') do (
    if not defined DRIVER_VERSION set "DRIVER_VERSION=%%D"
)

if "!DRIVER_VERSION!"=="" (
    echo [WARN] Could not read NVIDIA driver version. Skipping baseline check.
    exit /b 0
)

for /f "tokens=1,2 delims=." %%a in ("!DRIVER_VERSION!") do (
    set /a DRV_MAJOR=%%a
    set /a DRV_MINOR=%%b
)

for /f "tokens=1,2 delims=." %%a in ("%REQUIRED_DRIVER%") do (
    set /a REQ_MAJOR=%%a
    set /a REQ_MINOR=%%b
)

echo Detected driver version: !DRIVER_VERSION!
echo Recommended baseline for CUDA 12.8 images: ^>= %REQUIRED_DRIVER%

set "BELOW=0"
if !DRV_MAJOR! LSS !REQ_MAJOR! set "BELOW=1"
if !DRV_MAJOR! EQU !REQ_MAJOR! if !DRV_MINOR! LSS !REQ_MINOR! set "BELOW=1"

if "!BELOW!"=="1" (
    echo [WARN] Your driver is below the recommended baseline for CUDA 12.8 images.
    echo [WARN] The worker may still run due to CUDA 12.x minor-version compatibility, but it's not the clean supported path.
    echo [WARN] For best results, update your NVIDIA driver.
    echo [WARN] Download: https://www.nvidia.com/Download/index.aspx
    set /p CONTINUE="Continue anyway? (Y/N): "
    if /i not "!CONTINUE!"=="Y" exit /b 1
) else (
    echo [SUCCESS] Driver baseline check passed
)

exit /b 0

REM ==============================================================================
REM Configure Worker (.env) + Validate Credentials
REM ==============================================================================
:configure_worker
echo.
echo Configuring Sogni Fast Worker...

if not exist ".env" type NUL > .env

REM Load existing values if present
set "API_KEY="
set "NFT_TOKEN_ID="
for /f "usebackq eol=# delims=" %%L in (".env") do (
    set "LINE=%%L"
    if not "!LINE!"=="" (
        echo !LINE!| findstr /r /c:"=" >nul
        if !errorlevel! equ 0 (
            for /f "tokens=1,* delims==" %%K in ("!LINE!") do (
                if /i "%%K"=="API_KEY" (
                    set "API_KEY=%%M"
                )
                if /i "%%K"=="NFT_TOKEN_ID" (
                    set "NFT_TOKEN_ID=%%M"
                )
            )
        )
    )
)

if "!API_KEY!"=="" (
    echo.
    echo API credentials required for worker authentication.
    echo Get your credentials at: https://nft.sogni.ai
    echo.

:credential_input_loop
    set /p API_KEY="Enter your API Key: "
    set /p NFT_TOKEN_ID="Enter your NFT Token ID: "

    REM Validate via API (requires curl; modern Windows ships curl)
    curl -sS -m 15 -o response_body.txt -w "%%{http_code}" -X POST "https://api.sogni.ai/v1/account/api-key/token" ^
        -H "Content-Type: application/json" ^
        -d "{"""apiKey""":"""!API_KEY!""","""tokenId""":"""!NFT_TOKEN_ID!"""}" > response_code.txt

    set "CURL_EXIT=!ERRORLEVEL!"
    set "HTTP_CODE="
    if exist response_code.txt set /p HTTP_CODE=<response_code.txt

    del response_code.txt >nul 2>&1
    del response_body.txt >nul 2>&1

    if not "!CURL_EXIT!"=="0" (
        echo [ERROR] Could not validate credentials (network/timeout). Please try again.
        goto credential_input_loop
    )

    if not "!HTTP_CODE!"=="200" (
        echo [ERROR] Invalid API Key or NFT Token ID (HTTP !HTTP_CODE!). Please try again.
        goto credential_input_loop
    )

    echo [SUCCESS] Credentials validated successfully
) else (
    echo [INFO] Using existing credentials from .env
)

REM Rewrite .env without duplicating keys, preserve other settings
type NUL > .env.tmp
for /f "usebackq eol=# delims=" %%L in (".env") do (
    set "LINE=%%L"
    if not "!LINE!"=="" (
        echo !LINE!| findstr /r /c:"=" >nul
        if !errorlevel! equ 0 (
            for /f "tokens=1,* delims==" %%K in ("!LINE!") do (
                if /i not "%%K"=="API_KEY" if /i not "%%K"=="NFT_TOKEN_ID" if /i not "%%K"=="SOGNI_ENV" (
                    set "TEMP_KEY=%%K"
                    set "TEMP_VAL=%%M"
                    >>.env.tmp echo !TEMP_KEY!=!TEMP_VAL!
                )
            )
        )
    )
)
echo API_KEY=!API_KEY!>>.env.tmp
echo NFT_TOKEN_ID=!NFT_TOKEN_ID!>>.env.tmp
echo SOGNI_ENV=production>>.env.tmp
move /y .env.tmp .env >nul 2>&1

echo [SUCCESS] Configuration saved to .env
exit /b 0

REM ==============================================================================
REM Optional: Validate selected worker image can access GPU (only if image is present)
REM ==============================================================================
:validate_selected_worker_gpu_access_if_present
echo.
echo Validating selected worker GPU access ^(if image is already present^)...

docker image inspect "!WORKER_IMAGE!" >nul 2>&1
if !ERRORLEVEL! neq 0 (
    echo [INFO] Image not present yet: !WORKER_IMAGE!
    echo [INFO] Skipping worker-image GPU validation (it will be validated when you start the worker).
    exit /b 0
)

echo [INFO] Image found locally. Running a small CUDA smoke test inside: !WORKER_IMAGE!

REM Run python -c inside the container to avoid stdin issues and avoid starting worker entrypoint.
set "GPU_TEST_CMD=import sys; import torch; print('torch', torch.__version__); print('compiled_cuda', torch.version.cuda); ok=torch.cuda.is_available(); print('cuda_available', ok); sys.stdout.flush(); (sys.exit(1) if (not ok) else None); x=torch.randn(1024,device='cuda'); print('gpu_test ok', float(x.sum().item())); sys.exit(0)"

docker run --rm --gpus all --entrypoint python "!WORKER_IMAGE!" -c "!GPU_TEST_CMD!" > worker-gpu-test.log 2>&1
set "GPU_TEST_EXIT=!ERRORLEVEL!"

if not "!GPU_TEST_EXIT!"=="0" (
    echo [WARN] Worker image GPU validation failed (exit !GPU_TEST_EXIT!).
    echo [WARN] Output:
    type worker-gpu-test.log
    del worker-gpu-test.log >nul 2>&1
    set /p CONTINUE="Continue anyway? (Y/N): "
    if /i not "!CONTINUE!"=="Y" exit /b 1
) else (
    echo [SUCCESS] Selected worker image can access GPU
    type worker-gpu-test.log
    del worker-gpu-test.log >nul 2>&1
)

exit /b 0

REM ==============================================================================
REM Setup Auto-Start
REM ==============================================================================
:setup_autostart
echo.
echo Docker Desktop Settings:
echo.
echo We recommend configuring Docker Desktop to start automatically:
echo 1. Open Docker Desktop
echo 2. Click Settings (gear icon)
echo 3. Enable "Start Docker Desktop when you sign in"
echo.
pause

set /p DISABLE_SLEEP="Disable Windows sleep mode while worker runs? (Y/N): "
if /i "!DISABLE_SLEEP!"=="Y" (
    echo Disabling sleep mode...
    powercfg -change -standby-timeout-ac 0
    powercfg -change -monitor-timeout-ac 0
    powercfg -change -hibernate-timeout-ac 0
    echo [SUCCESS] Sleep mode disabled
    echo You can restore these settings in: Windows Settings ^> System ^> Power
)

exit /b 0
exit /b 0