@echo off
setlocal enabledelayedexpansion

REM ==============================================================================
REM Sogni Comfy Worker Installer (Windows)
REM ==============================================================================
REM Installs and configures the Sogni Comfy Worker for Wan 2.2 video generation.
REM ==============================================================================

echo.
echo ==============================================
echo    Sogni Comfy Worker Installer
echo    Wan 2.2 Video Generation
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

REM Step 1: Check if Docker is installed
echo Checking if Docker Desktop is installed...
where docker >nul 2>nul
if !ERRORLEVEL! neq 0 (
    echo Docker Desktop is not installed.
    echo Opening Docker Desktop download page in your browser...
    start "" "https://www.docker.com/products/docker-desktop/"
    echo Please complete Docker Desktop installation and then run this script again.
    pause
    exit /b 1
)

REM Step 2: Check if Docker Engine is running
echo Checking if Docker Engine is running...
call :dockerCheck
if !ERRORLEVEL! neq 0 (
    echo Docker Desktop is not running. Attempting to start Docker...
    echo Note: On the Docker Desktop welcome screen you can skip creating a Docker account if you want.
    
    REM Try multiple common Docker Desktop locations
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
        echo Could not find Docker Desktop executable. Please start Docker Desktop manually.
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
    echo Still waiting for Docker to start... ^(!attempts!/12^)
    if !attempts! lss 12 goto :DOCKER_WAIT_LOOP
    
    echo Docker failed to start after 60 seconds.
    echo Please try the following:
    echo 1. Start Docker Desktop manually
    echo 2. Wait for it to fully initialize
    echo 3. Run this installer again
    pause
    exit /b 1
)

:DOCKER_STARTED
echo Docker Desktop is running!
echo.

REM Check GPU support in Docker
echo Checking Docker GPU support...
docker run --rm --gpus all nvidia/cuda:12.8.0-base-ubuntu22.04 nvidia-smi >nul 2>&1
if !ERRORLEVEL! neq 0 (
    echo [ERROR] NVIDIA Container Toolkit not properly configured.
    echo Please ensure Docker Desktop has GPU support enabled.
    pause
    exit /b 1
)
echo [SUCCESS] Docker is properly configured with GPU support
echo.

REM Check if docker-compose.yaml exists
if not exist "docker-compose.yaml" (
    echo Error: docker-compose.yaml not found in the current directory.
    echo Please ensure you are running this script from the correct directory.
    pause
    exit /b 1
)

REM Step 3: Docker Desktop Settings
echo We recommend configuring Docker Desktop to automatically start with Windows:
echo.
echo Step 1: Open Docker Desktop
echo - Use Windows Search Bar and type: Docker Desktop
echo - Note: If Docker Desktop opens minimized, check the Windows system tray
echo   ^(click the up arrow on the right side of the taskbar^)
echo.
echo Step 2: Configure Auto-start Settings
echo - Click the gear icon ^(Settings^) in the top-right
echo - Enable: "Start Docker Desktop when you sign in"
echo - Optional: Disable "Open Docker Dashboard at startup"
echo.
pause

REM Configure worker credentials
call :configure_worker

REM Step 4: Prompt to disable Windows sleep mode
echo Would you like to disable Windows sleep mode while the service is running? ^(Y/N^)
set /p "DISABLE_SLEEP="
if /i "!DISABLE_SLEEP!"=="Y" (
    echo Disabling sleep mode...
    powercfg -change -standby-timeout-ac 0
    powercfg -change -monitor-timeout-ac 0
    powercfg -change -hibernate-timeout-ac 0
    echo Sleep mode disabled. You can restore these settings in:
    echo Windows Settings ^> System ^> Power ^& sleep
)
echo.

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
REM Check for NVIDIA GPU
echo Checking GPU...
where nvidia-smi >nul 2>nul
if !ERRORLEVEL! neq 0 (
    echo NVIDIA drivers not found. Please install NVIDIA drivers and try again.
    echo This worker requires an NVIDIA GPU.
    exit /b 1
)

set "GPU_MODEL="
for /f "skip=1 tokens=*" %%G in ('nvidia-smi --query-gpu=name --format=csv 2^>nul') do (
    if not defined GPU_MODEL (
        set "GPU_MODEL=%%G"
    )
)

if "!GPU_MODEL!"=="" (
    echo Failed to detect GPU model. Please ensure NVIDIA drivers are properly installed.
    exit /b 1
)

echo Detected GPU: !GPU_MODEL!
echo !GPU_MODEL! | findstr /i /c:"RTX 4090" /c:"RTX 5090" /c:"RTX 5080" /c:"RTX 4080" /c:"RTX 4070 Ti Super" /c:"RTX 5070 Ti" /c:"RTX 3090" /c:"RTX 6000 Ada" /c:"RTX A6000" /c:"RTX Pro 6000" /c:"L40S" /c:"H100" /c:"H200" /c:"B100" /c:"B200" /c:"A100" >nul
if !ERRORLEVEL! neq 0 (
    echo [WARN] GPU may not be fully supported: !GPU_MODEL!
    echo [WARN] Recommended GPUs: RTX 4090, RTX 5090, H100, A100
    set /p CONTINUE="Continue anyway? (Y/N): "
    if /i not "!CONTINUE!"=="Y" exit /b 1
)

REM Check for at least 40GB of RAM
echo Checking system RAM...
for /f "usebackq tokens=*" %%p in (`powershell -NoProfile -Command "([Math]::Round((Get-CimInstance Win32_ComputerSystem).TotalPhysicalMemory/1MB))"`) do (
    set "RAM_MB=%%p"
    set /a RAM_GB=RAM_MB/1024
    goto gotRAM
)
:gotRAM
echo Detected RAM: !RAM_MB! MB ^(!RAM_GB! GB^)
if !RAM_MB! LSS 40640 (
    echo Sogni Comfy Worker requires at least 40GB of RAM.
    echo Note: Some RAM may be reserved by the system or integrated graphics.
    exit /b 1
)

REM Check for at least 100GB of free disk space on C:
echo Checking available disk space...
for /f "delims=" %%A in ('powershell -command "Write-Output ([Math]::Floor((Get-PSDrive -Name C).Free/1GB))"') do (
    set "FREE_DISK_GB=%%A"
    goto gotDisk
)
:gotDisk
if not defined FREE_DISK_GB (
    echo Error: Could not detect free disk space.
    exit /b 1
)
echo Detected free disk space: !FREE_DISK_GB! GB
if !FREE_DISK_GB! LSS 100 (
    echo [WARN] Sogni Comfy Worker recommends at least 100GB free disk space.
    set /p CONTINUE="Continue anyway? (Y/N): "
    if /i not "!CONTINUE!"=="Y" exit /b 1
)

echo [SUCCESS] System requirements check passed
exit /b 0

REM ==============================================================================
REM Docker Check Function
REM ==============================================================================
:dockerCheck
docker info >nul 2>&1
exit /b %ERRORLEVEL%

REM ==============================================================================
REM Configure Worker
REM ==============================================================================
:configure_worker
echo.
echo Configuring Sogni Comfy Worker...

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

