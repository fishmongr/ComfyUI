@echo off
setlocal EnableExtensions DisableDelayedExpansion

REM ==============================================================================
REM Sogni Fast Worker Installer (Windows)
REM ==============================================================================
REM Installs and configures Sogni Fast Worker for AI generation.
REM Supports Comfy Worker, Flux Worker, and Stable Diffusion Worker.
REM ==============================================================================

REM ------------------------------------------------------------------------------
REM Check for installer updates (unless --skip-update-check is passed)
REM ------------------------------------------------------------------------------
set "SKIP_UPDATE_CHECK=0"
for %%A in (%*) do (
  if /i "%%~A"=="--skip-update-check" set "SKIP_UPDATE_CHECK=1"
)

if "%SKIP_UPDATE_CHECK%"=="0" (
  if exist "%~dp0check-installer-update.bat" (
    call "%~dp0check-installer-update.bat"
  )
)

REM Check if update was applied (marker file exists)
if exist "%~dp0.update-applied" (
  del "%~dp0.update-applied" >nul 2>&1
  exit /b 0
)

set "GPU_TEST_IMAGE=nvidia/cuda:12.8.0-base-ubuntu22.04"

echo.
echo ==============================================
echo    Sogni Fast Worker Installer
echo ==============================================
echo.

echo [INFO] Checking system requirements...
call :check_system_requirements
if errorlevel 1 (
  echo [ERROR] System requirements not met. Exiting installer.
  pause
  exit /b 1
)

echo [INFO] Checking Docker installation...
call :check_docker
if errorlevel 1 (
  pause
  exit /b 1
)

call :select_worker_type
if errorlevel 1 (
  pause
  exit /b 1
)

call :check_driver_baseline_for_selected_worker
if errorlevel 1 (
  pause
  exit /b 1
)

call :configure_worker
if errorlevel 1 (
  pause
  exit /b 1
)

call :validate_selected_worker_gpu_access_if_present
if errorlevel 1 (
  pause
  exit /b 1
)

call :setup_autostart
if errorlevel 1 (
  echo [ERROR] Automatic startup configuration failed. Installation is incomplete.
  pause
  exit /b 1
)

echo.
echo ==============================================
echo    Installation Complete!
echo ==============================================
echo.
echo Monitor your worker at: https://dashboard.sogni.ai/fast-workers
echo.
echo To START: Double-click worker-start.bat
echo To STOP:  Double-click worker-stop.bat
echo To DEBUG: Double-click worker-debug.bat
echo.

choice /c YN /n /m "Start the worker now? (Y/N): "
if not errorlevel 2 (
  echo.
  call "%~dp0worker-start.bat" --skip-update-check
  exit /b %ERRORLEVEL%
)

echo.
echo To START later: Double-click worker-start.bat
echo.
pause
exit /b 0


REM ==============================================================================
REM System Requirements Check
REM ==============================================================================
:check_system_requirements
setlocal EnableExtensions DisableDelayedExpansion

echo [INFO] Checking GPU...
where nvidia-smi >nul 2>nul
if errorlevel 1 (
  echo [ERROR] NVIDIA drivers not found. Please install NVIDIA drivers.
  endlocal & exit /b 1
)

set "GPU_MODEL="
for /f "skip=1 tokens=*" %%G in ('nvidia-smi --query-gpu=name --format=csv 2^>nul') do (
  if not defined GPU_MODEL set "GPU_MODEL=%%G"
)

if not defined GPU_MODEL (
  echo [ERROR] Failed to detect GPU model.
  endlocal & exit /b 1
)

echo [INFO] Detected GPU: %GPU_MODEL%

echo %GPU_MODEL% | findstr /i /c:"RTX 4090" /c:"RTX 5090" /c:"RTX 5080" /c:"RTX 4080" /c:"RTX 4070 Ti Super" /c:"RTX 5070 Ti" /c:"RTX 3090" /c:"RTX 6000 Ada" /c:"RTX A6000" /c:"RTX Pro 6000" /c:"L40S" /c:"H100" /c:"H200" /c:"B100" /c:"B200" /c:"A100" >nul
if errorlevel 1 (
  echo [WARN] GPU may not be fully supported: %GPU_MODEL%
  echo [WARN] Recommended GPUs include RTX 4090, RTX 5090, H100, A100.
  choice /c YN /n /m "Continue anyway? (Y/N): "
  if errorlevel 2 endlocal & exit /b 1
)

echo [INFO] Checking system RAM...
set "RAM_GB="
for /f "usebackq tokens=*" %%R in (`powershell -NoProfile -Command "try { [int]([Math]::Floor((Get-CimInstance Win32_ComputerSystem).TotalPhysicalMemory/1GB)) } catch { '' }"`) do (
  set "RAM_GB=%%R"
)

if not defined RAM_GB (
  echo [WARN] Could not detect RAM. Continuing.
) else (
  echo [INFO] Detected RAM: %RAM_GB% GB
  for /f "delims=0123456789" %%X in ("%RAM_GB%") do (
    echo [WARN] RAM parse looked non-numeric. Continuing.
    set "RAM_GB="
  )
  if defined RAM_GB (
    if %RAM_GB% LSS 16 (
      echo [WARN] Recommended minimum RAM is 16GB for image workers.
      echo [WARN] Comfy Worker video generation typically needs 40GB+.
      choice /c YN /n /m "Continue anyway? (Y/N): "
      if errorlevel 2 endlocal & exit /b 1
    )
  )
)

echo [INFO] Checking available disk space on C: ...
set "FREE_DISK_GB="
for /f "usebackq tokens=*" %%D in (`powershell -NoProfile -Command "try { [int]([Math]::Floor((Get-PSDrive -Name C).Free/1GB)) } catch { '' }"`) do (
  set "FREE_DISK_GB=%%D"
)

if not defined FREE_DISK_GB (
  echo [ERROR] Could not detect free disk space.
  endlocal & exit /b 1
)

echo [INFO] Detected free disk space: %FREE_DISK_GB% GB

for /f "delims=0123456789" %%X in ("%FREE_DISK_GB%") do (
  echo [ERROR] Disk free space parse looked non-numeric.
  endlocal & exit /b 1
)

if %FREE_DISK_GB% LSS 30 (
  echo [WARN] Sogni Fast Worker recommends at least 30GB free disk space.
  echo [WARN] Comfy Worker typically needs 100GB+ free for models and caches.
  choice /c YN /n /m "Continue anyway? (Y/N): "
  if errorlevel 2 endlocal & exit /b 1
)

echo [SUCCESS] System requirements check passed
endlocal & exit /b 0


REM ==============================================================================
REM Docker Check
REM ==============================================================================
:check_docker
where docker >nul 2>nul
if errorlevel 1 (
  echo [ERROR] Docker Desktop is not installed.
  echo Opening Docker Desktop download page...
  start "" "https://www.docker.com/products/docker-desktop/"
  echo Please install Docker Desktop and run this installer again.
  exit /b 1
)

docker info >nul 2>&1
if errorlevel 1 (
  echo [ERROR] Docker Desktop is not running.
  echo Please start Docker Desktop and run installer again.
  exit /b 1
)

echo [SUCCESS] Docker is running

echo [INFO] Verifying Docker GPU passthrough...
REM Try CUDA 12.8 first (recommended)
docker run --rm --gpus all %GPU_TEST_IMAGE% nvidia-smi >nul 2>&1
if not errorlevel 1 (
  echo [SUCCESS] Docker GPU passthrough OK with CUDA 12.8
  exit /b 0
)

REM If 12.8 fails, try 12.6 as fallback
set "GPU_TEST_IMAGE_FALLBACK=nvidia/cuda:12.6.0-base-ubuntu22.04"
echo [INFO] CUDA 12.8 test failed. Trying CUDA 12.6 fallback...
docker run --rm --gpus all %GPU_TEST_IMAGE_FALLBACK% nvidia-smi >nul 2>&1
if not errorlevel 1 (
  echo [WARN] Docker GPU passthrough works with CUDA 12.6 but not 12.8.
  echo [WARN] Your driver may be behind the recommended baseline for CUDA 12.8 images.
  echo [WARN] The worker may still run, but updating your NVIDIA driver is recommended.
  exit /b 0
)

REM Both failed - real error
echo [ERROR] Docker GPU passthrough test failed with both CUDA 12.8 and 12.6.
echo Fix checklist:
echo   1^) Docker Desktop Settings ^> General: Use the WSL 2 based engine
echo   2^) Docker Desktop Settings ^> Resources ^> WSL Integration: enable for your distro
echo   3^) Confirm WSL2: run wsl -l -v and ensure Version is 2
echo   4^) Update NVIDIA driver and reboot
echo   5^) Restart Docker Desktop
where wsl >nul 2>nul
if not errorlevel 1 (
  echo.
  echo WSL distros:
  wsl -l -v
)
exit /b 1


REM ==============================================================================
REM Select Worker Type
REM ==============================================================================
:select_worker_type
echo.
echo Select the type of worker you want to install:
echo.
echo 1^) Sogni Comfy Worker (18.93GB image)
echo    - Wan 2.2 and LTX-2.3 video generation (T2V, I2V, S2V, Animation)
echo    - Z-Image Turbo, Qwen Image Edit, Flux and modern image models
echo    - 100-300+GB models auto-download
echo    - 16GB VRAM for most image models and music generation
echo    - 24GB VRAM for some video, 34GB for most video, 40GB for all video
echo    - Advanced config: https://docs.sogni.ai/sogni-fast-worker/sogni-fast-worker-advanced-configuration
echo.
echo 2^) Sogni Flux Worker (17.29GB image)
echo    - Flux image generation only
echo    - Fast setup, minimal disk space
echo    - Requires 16GB+ VRAM
echo.
echo 3^) Sogni Stable Diffusion Worker (16.45GB image)
echo    - 87+ SD models + Controlnets
echo    - Maximum model variety
echo    - Requires 16GB+ VRAM
echo.
echo 4^) Sogni LLM Worker
echo    - Large Language Model inference
echo    - Requires 23GB+ VRAM
echo.

set "WORKER_CHOICE="
set /p "WORKER_CHOICE=Enter your choice (1, 2, 3, or 4): "

if "%WORKER_CHOICE%"=="1" (
  set "WORKER_IMAGE=sogni/comfy-worker:latest"
  if exist "%SCRIPT_DIR%worker-image-selector.ps1" (
    for /f "usebackq delims=" %%I in (`powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "%SCRIPT_DIR%worker-image-selector.ps1" -Action Recommend -InstallerDir "%SCRIPT_DIR%."`) do set "WORKER_IMAGE=%%I"
  ) else (
    echo [WARN] worker-image-selector.ps1 is missing; using the standard Comfy worker image.
  )
  set "WORKER_NAME=Comfy Worker"
) else if "%WORKER_CHOICE%"=="2" (
  set "WORKER_IMAGE=sogni/sogni-flux-worker:latest"
  set "WORKER_NAME=Flux Worker"
) else if "%WORKER_CHOICE%"=="3" (
  set "WORKER_IMAGE=sogni/sogni-stable-diffusion-worker:latest"
  set "WORKER_NAME=Stable Diffusion Worker"

  if not exist ".env" type NUL > .env

  set "MAX_MODEL_SIZE=999"
  set "AUTO_DOWNLOAD_COUNT=9999"

  echo.
  echo Current environment variables for Stable Diffusion Worker:
  echo MAX_MODEL_FOLDER_SIZE_GB=%MAX_MODEL_SIZE%
  echo AUTO_DOWNLOAD_TO_MIN_MODEL_COUNT=%AUTO_DOWNLOAD_COUNT%
  choice /c YN /n /m "Do you want to change these values? (Y/N): "
  if not errorlevel 2 (
    set /p "MAX_MODEL_SIZE=Enter MAX_MODEL_FOLDER_SIZE_GB (default 999): "
    set /p "AUTO_DOWNLOAD_COUNT=Enter AUTO_DOWNLOAD_TO_MIN_MODEL_COUNT (default 9999): "
    if "%MAX_MODEL_SIZE%"=="" set "MAX_MODEL_SIZE=999"
    if "%AUTO_DOWNLOAD_COUNT%"=="" set "AUTO_DOWNLOAD_COUNT=9999"
  )

  call :write_env_key_value "MAX_MODEL_FOLDER_SIZE_GB" "%MAX_MODEL_SIZE%"
  call :write_env_key_value "AUTO_DOWNLOAD_TO_MIN_MODEL_COUNT" "%AUTO_DOWNLOAD_COUNT%"
) else if "%WORKER_CHOICE%"=="4" (
  set "WORKER_IMAGE=sogni/sogni-llm-worker:latest"
  set "WORKER_NAME=LLM Worker"
) else (
  echo [ERROR] Invalid choice. Please run the installer again and select 1, 2, 3, or 4.
  exit /b 1
)

if exist "docker-compose.yaml" (
  powershell -NoProfile -Command "(Get-Content 'docker-compose.yaml') -replace 'image:\s*sogni/.*:latest', 'image: %WORKER_IMAGE%' | Set-Content 'docker-compose.yaml'"
  if "%WORKER_CHOICE%"=="4" (
    powershell -NoProfile -Command "(Get-Content 'docker-compose.yaml') -replace '- \./data[^ ]*:/data$', '- ./data-llm:/data' | Set-Content 'docker-compose.yaml'"
    powershell -NoProfile -Command "(Get-Content 'docker-compose.yaml') -replace '- \./data-models:/data-models$', '- ./models-llm:/models' | Set-Content 'docker-compose.yaml'"
  ) else (
    powershell -NoProfile -Command "(Get-Content 'docker-compose.yaml') -replace '- \./data[^ ]*:/data$', '- ./data:/data' | Set-Content 'docker-compose.yaml'"
    powershell -NoProfile -Command "(Get-Content 'docker-compose.yaml') -replace '- \./models-llm:/models$', '- ./data-models:/data-models' | Set-Content 'docker-compose.yaml'"
  )
  echo [SUCCESS] Updated docker-compose.yaml with %WORKER_NAME%
) else (
  echo [ERROR] docker-compose.yaml not found!
  exit /b 1
)

echo.
echo [SUCCESS] Selected %WORKER_NAME%
exit /b 0


REM ==============================================================================
REM Check Driver Baseline (only for Comfy Worker CUDA 12.8 images)
REM ==============================================================================
:check_driver_baseline_for_selected_worker
if not "%WORKER_CHOICE%"=="1" exit /b 0

echo.
echo Verifying NVIDIA driver baseline for Comfy Worker...

REM R580 is the CUDA 13 branch (13.0 GA = Windows 580.88). The published CUDA
REM 12.8 image still runs on R570, so this stays a recommendation, not a hard
REM gate - but new installs should land on a CUDA 13 capable driver.
set "REQUIRED_DRIVER=580.88"
set "LEGACY_DRIVER=570.65"
set "DRIVER_VERSION="

for /f "skip=1 tokens=*" %%D in ('nvidia-smi --query-gpu=driver_version --format=csv 2^>nul') do (
  if not defined DRIVER_VERSION set "DRIVER_VERSION=%%D"
)

if not defined DRIVER_VERSION (
  echo [WARN] Could not read NVIDIA driver version. Skipping baseline check.
  exit /b 0
)

for /f "tokens=1,2 delims=." %%a in ("%DRIVER_VERSION%") do (
  set "DRV_MAJOR=%%a"
  set "DRV_MINOR=%%b"
)

for /f "tokens=1,2 delims=." %%a in ("%REQUIRED_DRIVER%") do (
  set "REQ_MAJOR=%%a"
  set "REQ_MINOR=%%b"
)

for /f "tokens=1,2 delims=." %%a in ("%LEGACY_DRIVER%") do (
  set "LEG_MAJOR=%%a"
  set "LEG_MINOR=%%b"
)

echo Detected driver version: %DRIVER_VERSION%
echo Recommended baseline: ^>= %REQUIRED_DRIVER% (CUDA 13 capable)
echo Minimum for the current CUDA 12.8 image: ^>= %LEGACY_DRIVER%

set "BELOW_LEGACY=0"
if %DRV_MAJOR% LSS %LEG_MAJOR% set "BELOW_LEGACY=1"
if %DRV_MAJOR% EQU %LEG_MAJOR% if %DRV_MINOR% LSS %LEG_MINOR% set "BELOW_LEGACY=1"

set "BELOW_RECOMMENDED=0"
if %DRV_MAJOR% LSS %REQ_MAJOR% set "BELOW_RECOMMENDED=1"
if %DRV_MAJOR% EQU %REQ_MAJOR% if %DRV_MINOR% LSS %REQ_MINOR% set "BELOW_RECOMMENDED=1"

if "%BELOW_LEGACY%"=="1" (
  echo [WARN] Your driver is below the minimum for the current CUDA 12.8 image.
  echo [WARN] The worker may still run, but updating is recommended.
  choice /c YN /n /m "Continue anyway? (Y/N): "
  if errorlevel 2 exit /b 1
  echo [INFO] Continuing with older driver...
) else (
  if "%BELOW_RECOMMENDED%"=="1" (
    echo [SUCCESS] Driver baseline check passed for the current CUDA 12.8 image
    echo [INFO] Note: this driver cannot run Sogni's CUDA 13 worker images.
    echo [INFO] Updating to %REQUIRED_DRIVER% or newer keeps this worker working and
    echo [INFO] unlocks the faster CUDA 13 images as they roll out.
    echo [INFO] Download: https://www.nvidia.com/Download/index.aspx
  ) else (
    echo [SUCCESS] Driver baseline check passed (CUDA 13 capable)
  )
)

exit /b 0


REM ==============================================================================
REM Configure Worker (.env) + Validate Credentials
REM ==============================================================================
:configure_worker
echo.
echo Configuring Sogni Fast Worker...

if not exist ".env" type NUL > .env

set "API_KEY="
set "NFT_TOKEN_ID="

for /f "usebackq eol=# tokens=1,* delims==" %%A in (".env") do (
  if /i "%%A"=="API_KEY" set "API_KEY=%%B"
  if /i "%%A"=="NFT_TOKEN_ID" set "NFT_TOKEN_ID=%%B"
)

if defined API_KEY (
  echo [INFO] Using existing credentials from .env
  goto :write_env_and_done
)

echo.
echo API credentials required for worker authentication.
echo Get your credentials at: https://nft.sogni.ai
echo.

:credential_input_loop
set /p "API_KEY=Enter your API Key: "
set /p "NFT_TOKEN_ID=Enter your NFT Token ID: "

call :api_validate_3state_installer "%API_KEY%" "%NFT_TOKEN_ID%"
if "%ERRORLEVEL%"=="2" (
  echo [WARN] Credential validation unavailable. Saving credentials and continuing anyway.
  goto :write_env_and_done
)
if not "%ERRORLEVEL%"=="0" (
  echo [ERROR] Invalid API Key or NFT Token ID. Please try again.
  goto :credential_input_loop
)

echo [SUCCESS] Credentials validated successfully

:write_env_and_done
call :write_env_credentials_ps_installer
if errorlevel 1 (
  echo [ERROR] Failed to write .env
  exit /b 1
)

echo [SUCCESS] Configuration saved to .env
exit /b 0

:api_validate_3state_installer
REM 0=HTTP200, 1=auth invalid, 2=network/timeout
set "K=%~1"
set "T=%~2"
set "TMP_HTTP=%TEMP%\sogni_http_%RANDOM%.txt"
set "TMP_BODY=%TEMP%\sogni_body_%RANDOM%.txt"
set "HTTP_CODE="

curl -sS -m 15 -o "%TMP_BODY%" -w "%%{http_code}" -X POST "https://api.sogni.ai/v1/account/api-key/token" ^
  -H "Content-Type: application/json" ^
  -d "{""apiKey"":""%K%"",""tokenId"":""%T%""}" > "%TMP_HTTP%"

if errorlevel 1 (
  if exist "%TMP_HTTP%" del "%TMP_HTTP%" >nul 2>&1
  if exist "%TMP_BODY%" del "%TMP_BODY%" >nul 2>&1
  exit /b 2
)

if exist "%TMP_HTTP%" set /p "HTTP_CODE="<"%TMP_HTTP%"
if exist "%TMP_HTTP%" del "%TMP_HTTP%" >nul 2>&1
if exist "%TMP_BODY%" del "%TMP_BODY%" >nul 2>&1

if "%HTTP_CODE%"=="200" exit /b 0
if "%HTTP_CODE%"=="000" exit /b 2
if "%HTTP_CODE%"=="429" exit /b 2
if "%HTTP_CODE:~0,1%"=="5" exit /b 2
exit /b 1

:write_env_credentials_ps_installer
powershell -NoProfile -ExecutionPolicy Bypass -Command ^
  "$p='.env'; if(-not (Test-Path -LiteralPath $p)){ New-Item -ItemType File -Path $p -Force | Out-Null }; " ^
  "$lines=Get-Content -LiteralPath $p -ErrorAction SilentlyContinue; " ^
  "$out=New-Object 'System.Collections.Generic.List[String]'; " ^
  "foreach($l in $lines){ " ^
  "  if($l -match '^\s*#' -or $l -notmatch '='){ $out.Add($l); continue } " ^
  "  $k,$v=$l -split '=',2; " ^
  "  if($k -in @('API_KEY','NFT_TOKEN_ID','SOGNI_ENV')){ continue } " ^
  "  $out.Add($l) " ^
  "} " ^
  "$out.Add('API_KEY=' + $env:API_KEY); " ^
  "$out.Add('NFT_TOKEN_ID=' + $env:NFT_TOKEN_ID); " ^
  "$out.Add('SOGNI_ENV=production'); " ^
  "$enc=New-Object System.Text.UTF8Encoding($false); " ^
  "[System.IO.File]::WriteAllLines($p,$out,$enc)"
exit /b %ERRORLEVEL%


REM ==============================================================================
REM Optional: Validate selected worker image can access GPU
REM ==============================================================================
:validate_selected_worker_gpu_access_if_present
echo.
echo Validating selected worker GPU access if image is already present...

docker image inspect "%WORKER_IMAGE%" >nul 2>&1
if errorlevel 1 (
  echo [INFO] Image not present yet: %WORKER_IMAGE%
  echo [INFO] Skipping worker-image GPU validation. It will be validated when you start the worker.
  exit /b 0
)

echo [INFO] Image found locally. Running a small CUDA smoke test inside: %WORKER_IMAGE%

set "GPU_TEST_CMD=import sys; import torch; print('torch', torch.__version__); print('compiled_cuda', torch.version.cuda); ok=torch.cuda.is_available(); print('cuda_available', ok); sys.stdout.flush(); (sys.exit(1) if (not ok) else None); x=torch.randn(1024,device='cuda'); print('gpu_test ok', float(x.sum().item())); sys.exit(0)"

docker run --rm --gpus all --entrypoint python "%WORKER_IMAGE%" -c "%GPU_TEST_CMD%" > worker-gpu-test.log 2>&1
set "GPU_TEST_EXIT=%ERRORLEVEL%"

if not "%GPU_TEST_EXIT%"=="0" (
  echo [WARN] Worker image GPU validation failed; exit code %GPU_TEST_EXIT%.
  echo [WARN] Output:
  type worker-gpu-test.log
  del worker-gpu-test.log >nul 2>&1
  choice /c YN /n /m "Continue anyway? (Y/N): "
  if errorlevel 2 exit /b 1
  exit /b 0
)

echo [SUCCESS] Selected worker image can access GPU
type worker-gpu-test.log
del worker-gpu-test.log >nul 2>&1
exit /b 0


REM ==============================================================================
REM Setup Auto-Start
REM ==============================================================================
:setup_autostart
echo.
echo Configuring pull-aware automatic startup...
if not exist "%~dp0worker-setup.bat" (
  echo [ERROR] worker-setup.bat is missing.
  exit /b 1
)
call "%~dp0worker-setup.bat"
if errorlevel 1 (
  echo [ERROR] Required installer setup did not complete.
  exit /b 1
)
echo [SUCCESS] Sogni will pull and start the worker after Windows sign-in.
echo.
echo Docker Desktop Settings:
echo 1. Open Docker Desktop
echo 2. Click Settings (gear icon)
echo 3. Enable Start Docker Desktop when you sign in
echo.
pause

choice /c YN /n /m "Disable Windows sleep mode while worker runs? (Y/N): "
if errorlevel 2 exit /b 0

echo Disabling sleep mode...
powercfg -change -standby-timeout-ac 0
powercfg -change -monitor-timeout-ac 0
powercfg -change -hibernate-timeout-ac 0
echo [SUCCESS] Sleep mode disabled
echo You can restore these settings in Windows Settings > System > Power
exit /b 0


REM ==============================================================================
REM Helper: write/update a single KEY=VALUE in .env
REM ==============================================================================
:write_env_key_value
REM %1=KEY  %2=VALUE
set "K=%~1"
set "V=%~2"
powershell -NoProfile -ExecutionPolicy Bypass -Command ^
  "$p='.env'; $k='%K%'; $v='%V%'; " ^
  "if(-not (Test-Path -LiteralPath $p)){ New-Item -ItemType File -Path $p -Force | Out-Null } " ^
  "$lines=Get-Content -LiteralPath $p -ErrorAction SilentlyContinue; " ^
  "$out=New-Object 'System.Collections.Generic.List[String]'; " ^
  "$found=$false; " ^
  "foreach($l in $lines){ " ^
  "  if($l -match '^\s*#' -or $l -notmatch '='){ $out.Add($l); continue } " ^
  "  $kk,$vv=$l -split '=',2; " ^
  "  if($kk -ieq $k){ $out.Add($k + '=' + $v); $found=$true } else { $out.Add($l) } " ^
  "} " ^
  "if(-not $found){ $out.Add($k + '=' + $v) } " ^
  "$enc=New-Object System.Text.UTF8Encoding($false); " ^
  "[System.IO.File]::WriteAllLines($p,$out,$enc)"
exit /b %ERRORLEVEL%
