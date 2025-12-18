@echo off
setlocal enabledelayedexpansion

REM ==============================================================================
REM Sogni Fast Worker Installer (Windows)
REM ==============================================================================
REM Installs and configures Sogni Fast Worker for AI generation.
REM Supports Comfy Worker, Flux Worker, and Stable Diffusion Worker.
REM ==============================================================================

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

REM Configure worker
call :configure_worker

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
echo Monitor your worker at: https://nft.sogni.ai/analytics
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
    pause
    exit /b 1
)

set "GPU_MODEL="
for /f "skip=1 tokens=*" %%G in ('nvidia-smi --query-gpu=name --format=csv 2^>nul') do (
    if not defined GPU_MODEL set "GPU_MODEL=%%G"
)

if "!GPU_MODEL!"=="" (
    echo [ERROR] Failed to detect GPU model.
    pause
    exit /b 1
)

echo Detected GPU: !GPU_MODEL!

REM Validate GPU model
echo !GPU_MODEL! | findstr /i /c:"RTX 4090" /c:"RTX 5090" /c:"RTX 5080" /c:"RTX 4080" /c:"RTX 4070 Ti Super" /c:"RTX 5070 Ti" /c:"RTX 3090" /c:"RTX 6000 Ada" /c:"RTX A6000" /c:"RTX Pro 6000" /c:"L40S" /c:"H100" /c:"H200" /c:"B100" /c:"B200" /c:"A100" >nul
if !ERRORLEVEL! neq 0 (
    echo [WARN] GPU may not be fully supported: !GPU_MODEL!
    echo [WARN] Recommended GPUs: RTX 4090, RTX 5090, H100, A100
    set /p CONTINUE="Continue anyway? (Y/N): "
    if /i not "!CONTINUE!"=="Y" (
        pause
        exit /b 1
    )
)

REM Check RAM - using goto pattern for Windows compatibility
echo Checking system RAM...
for /f "usebackq tokens=*" %%p in (`powershell -NoProfile -Command "([Math]::Round((Get-CimInstance Win32_ComputerSystem).TotalPhysicalMemory/1MB))"`) do (
    set "RAM_MB=%%p"
    set /a RAM_GB=RAM_MB/1024
    goto gotRAM
)
:gotRAM
echo Detected RAM: !RAM_MB! MB ^(!RAM_GB! GB^)
if !RAM_MB! LSS 40640 (
    echo [ERROR] Sogni Fast Worker requires at least 40GB of RAM.
    set /p CONTINUE="Continue anyway? (Y/N): "
    if /i not "!CONTINUE!"=="Y" (
        pause
        exit /b 1
    )
)

REM Check disk space - using goto pattern for Windows compatibility
echo Checking available disk space...
set "FREE_DISK_GB="
for /f "usebackq tokens=*" %%A in (`powershell -NoProfile -Command "[Math]::Floor((Get-PSDrive -Name C).Free/1GB)"`) do (
    set "FREE_DISK_GB=%%A"
    goto gotDisk
)
:gotDisk
if not defined FREE_DISK_GB (
    echo [ERROR] Could not detect free disk space.
    pause
    exit /b 1
)
REM Trim any whitespace from the value
for /f "tokens=*" %%T in ("!FREE_DISK_GB!") do set "FREE_DISK_GB=%%T"
echo Detected free disk space: !FREE_DISK_GB! GB
set /a "DISK_CHECK=FREE_DISK_GB" 2>nul
if !DISK_CHECK! LSS 30 (
    echo [WARN] Sogni Fast Worker recommends at least 30GB free disk space ^(100GB+ for Comfy Worker^).
    set /p CONTINUE="Continue anyway? (Y/N): "
    if /i not "!CONTINUE!"=="Y" (
        pause
        exit /b 1
    )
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
    pause
    exit /b 1
)

REM Check if Docker is running
call :dockerCheck
if !ERRORLEVEL! neq 0 (
    echo Docker Desktop is not running. Attempting to start...

    set "FOUND_DOCKER=0"
    for %%P in (
        "C:\Program Files\Docker\Docker\Docker Desktop.exe"
        "C:\Program Files\Docker Desktop\Docker Desktop.exe"
        "%ProgramFiles%\Docker\Docker\Docker Desktop.exe"
        "%ProgramFiles%\Docker Desktop\Docker Desktop.exe"
    ) do (
        if exist %%P (
            start "" %%P
            set "FOUND_DOCKER=1"
        )
    )

    if !FOUND_DOCKER! equ 0 (
        echo [ERROR] Could not find Docker Desktop. Please start it manually.
        pause
        exit /b 1
    )

    echo Waiting for Docker to start ^(this may take a minute^)...
    set /a attempts=0
    :DOCKER_WAIT_LOOP
    timeout /t 5 /nobreak >nul
    set /a attempts+=1
    call :dockerCheck
    if !ERRORLEVEL! equ 0 goto :DOCKER_STARTED
    echo Still waiting... ^(!attempts!/12^)
    if !attempts! lss 12 goto :DOCKER_WAIT_LOOP
    echo [ERROR] Docker failed to start after 60 seconds.
    pause
    exit /b 1
)

:DOCKER_STARTED
echo [SUCCESS] Docker is running

REM Check GPU support in Docker
docker run --rm --gpus all nvidia/cuda:12.8.0-base-ubuntu22.04 nvidia-smi >nul 2>&1
if !ERRORLEVEL! neq 0 (
    echo [ERROR] NVIDIA Container Toolkit not properly configured.
    echo Please ensure Docker Desktop has GPU support enabled.
    pause
    exit /b 1
)

echo [SUCCESS] Docker is properly configured with GPU support
exit /b 0

REM ==============================================================================
REM Docker Check Helper
REM ==============================================================================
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
echo    - Requires 24GB+ VRAM for video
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

    REM For Stable Diffusion Worker, handle .env configuration for model settings
    if not exist ".env" (
        type NUL > .env
    )

    REM Create a temporary file with a unique name
    set "TEMP_ENV=%TEMP%\env_%RANDOM%.tmp"

    REM Read existing env file, excluding lines we'll update
    if exist ".env" (
        findstr /v /b /c:"MAX_MODEL_FOLDER_SIZE_GB=" /c:"AUTO_DOWNLOAD_TO_MIN_MODEL_COUNT=" ".env" > "!TEMP_ENV!" 2>nul
    )

    REM Add default values if not already set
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

        REM Update values, using defaults if empty
        if "!MAX_MODEL_SIZE!"=="" set "MAX_MODEL_SIZE=999"
        if "!AUTO_DOWNLOAD_COUNT!"=="" set "AUTO_DOWNLOAD_COUNT=9999"

        REM Read existing env file, excluding lines we'll update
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
    pause
    exit /b 1
)

REM Update docker-compose.yaml with selected worker image
if exist "docker-compose.yaml" (
    powershell -NoProfile -Command "(Get-Content docker-compose.yaml) -replace 'image: sogni/.*:latest', 'image: !WORKER_IMAGE!' | Set-Content docker-compose.yaml"
    echo [SUCCESS] Updated docker-compose.yaml with !WORKER_NAME!
) else (
    echo [ERROR] docker-compose.yaml not found!
    pause
    exit /b 1
)

echo.
echo [SUCCESS] Selected !WORKER_NAME!
exit /b 0

REM ==============================================================================
REM Configure Worker
REM ==============================================================================
:configure_worker
echo.
echo Configuring Sogni Fast Worker...

REM Create .env if not exists
if not exist ".env" type NUL > .env

REM Check for existing credentials
set "API_KEY="
set "NFT_TOKEN_ID="
for /f "tokens=1,* delims==" %%A in (.env) do (
    if "%%A"=="API_KEY" set "API_KEY=%%B"
    if "%%A"=="NFT_TOKEN_ID" set "NFT_TOKEN_ID=%%B"
)

if "!API_KEY!"=="" (
    echo.
    echo API credentials required for worker authentication.
    echo Get your credentials at: https://nft.sogni.ai
    echo.

    set /p API_KEY="Enter your API Key: "
    set /p NFT_TOKEN_ID="Enter your NFT Token ID: "

    REM Write to .env
    echo API_KEY=!API_KEY!> .env
    echo NFT_TOKEN_ID=!NFT_TOKEN_ID!>> .env
    echo SOGNI_ENV=production>> .env

    echo [SUCCESS] Configuration saved to .env
) else (
    echo [INFO] Using existing credentials from .env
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

