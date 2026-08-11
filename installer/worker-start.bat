@echo off
setlocal EnableExtensions EnableDelayedExpansion
set "SCRIPT_DIR=%~dp0"
cd /d "%SCRIPT_DIR%"

REM ==============================================================================
REM Sogni Fast Worker - Start Script (Windows)
REM Usage: worker-start.bat [--no-update] [--skip-update-check]
REM ==============================================================================

REM ------------------------------------------------------------------------------
REM Check for installer updates (unless --skip-update-check is passed)
REM ------------------------------------------------------------------------------
set "SKIP_UPDATE_CHECK=0"
set "NO_UPDATE=0"
set "STARTUP_MODE=0"
set "LIFECYCLE_OWNED=0"
for %%A in (%*) do (
  if /i "%%~A"=="--skip-update-check" set "SKIP_UPDATE_CHECK=1"
  if /i "%%~A"=="--no-update" set "NO_UPDATE=1"
  if /i "%%~A"=="--startup" set "STARTUP_MODE=1"
  if /i "%%~A"=="--lifecycle-owned" set "LIFECYCLE_OWNED=1"
)

if "%STARTUP_MODE%"=="1" set "SKIP_UPDATE_CHECK=1"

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

if "%LIFECYCLE_OWNED%"=="0" (
  set "LOCKED_ARGS="
  if "%NO_UPDATE%"=="1" set "LOCKED_ARGS=!LOCKED_ARGS! -NoUpdate"
  if "%STARTUP_MODE%"=="1" set "LOCKED_ARGS=!LOCKED_ARGS! -StartupMode"
  powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "%SCRIPT_DIR%worker-startup.ps1" -Action RunLocked -LifecycleOperation Start !LOCKED_ARGS! -ConsoleOnly
  exit /b !ERRORLEVEL!
)
if not defined SOGNI_LIFECYCLE_LOCK_TOKEN (
  echo [ERROR] Internal lifecycle ownership token is missing. Worker containers were left unchanged.
  exit /b 1
)

set "UPDATE_CHECKER=worker-update-checker.bat"
set "UPDATE_CHECKER_LOG=update-checker.log"
set "MANUAL_STOP_MARKER=%SCRIPT_DIR%.worker-manually-stopped"

REM Prefer CUDA 12.8 probe to match cu128 images
set "GPU_TEST_IMAGE=nvidia/cuda:12.8.0-base-ubuntu22.04"

call :load_environment
if errorlevel 1 exit /b 1

call :validate_credentials_soft
if errorlevel 1 exit /b 1

call :check_docker_running
if errorlevel 1 exit /b 1

call :check_gpu_passthrough
if errorlevel 1 exit /b 1

if "%NO_UPDATE%"=="0" (
  call :select_comfy_worker_image
  if errorlevel 1 exit /b 1
) else (
  echo [WARN] Skipping automatic Comfy worker image selection because --no-update was supplied.
)

call :compose_sanity_check
if errorlevel 1 exit /b 1

if "%STARTUP_MODE%"=="0" (
  call :ensure_autostart
  if errorlevel 1 exit /b 1
)

call :stop_update_checker
if errorlevel 1 exit /b 1

call :start_worker %*
set "START_RESULT=%ERRORLEVEL%"
if not "%START_RESULT%"=="0" (
  echo [WARN] Worker start failed after quiescing the updater. Restoring background update checks...
  call :start_update_checker
)
exit /b %START_RESULT%

REM ------------------------------------------------------------------------------
REM Load .env
REM ------------------------------------------------------------------------------
:load_environment
if not exist ".env" (
  echo [ERROR] .env file not found. Please run worker-install first.
  exit /b 1
)

set "API_KEY="
set "NFT_TOKEN_ID="

echo Reading from .env file...
for /f "usebackq eol=# tokens=1,* delims==" %%A in (".env") do (
  if /i "%%A"=="API_KEY" set "API_KEY=%%B"
  if /i "%%A"=="NFT_TOKEN_ID" set "NFT_TOKEN_ID=%%B"
)

if defined NFT_TOKEN_ID echo Found NFT_TOKEN_ID: %NFT_TOKEN_ID%
call :print_masked_api_key
exit /b 0

:print_masked_api_key
if not defined API_KEY exit /b 0
set "MASKED_KEY=%API_KEY:~0,8%-****-****-****-************"
echo Found API_KEY: %MASKED_KEY%
exit /b 0

REM ------------------------------------------------------------------------------
REM Validate credentials (soft)
REM ------------------------------------------------------------------------------
:validate_credentials_soft
if not defined API_KEY (
  if "%STARTUP_MODE%"=="1" (
    echo [ERROR] API_KEY is missing. Automatic startup cannot prompt for credentials.
    exit /b 1
  )
  goto :prompt_creds
)

call :api_validate_3state "%API_KEY%" "%NFT_TOKEN_ID%"
if "%ERRORLEVEL%"=="0" goto :creds_ok
if "%ERRORLEVEL%"=="2" (
  echo [WARN] Credential validation request failed. Network or timeout. Continuing anyway.
  goto :creds_ok
)

echo [ERROR] Invalid credentials. Please enter new credentials.
set "API_KEY="
set "NFT_TOKEN_ID="
if "%STARTUP_MODE%"=="1" (
  echo [ERROR] Automatic startup cannot prompt for replacement credentials.
  exit /b 1
)

:prompt_creds
echo.
echo API_KEY or NFT_TOKEN_ID not found or invalid.
echo Go to https://nft.sogni.ai to mint a Fast Worker NFT and get your API Key.
echo.
:prompt_again
set /p "API_KEY=Enter your API Key: "
set /p "NFT_TOKEN_ID=Enter your NFT Token ID: "

call :api_validate_3state "%API_KEY%" "%NFT_TOKEN_ID%"
if "%ERRORLEVEL%"=="2" (
  echo [WARN] Credential validation unavailable. Saving credentials and continuing anyway.
  goto :save_prompted_credentials
)
if not "%ERRORLEVEL%"=="0" (
  echo [ERROR] The combination of API Key and NFT Token ID is invalid. Please try again.
  goto :prompt_again
)

:save_prompted_credentials
call :write_env_credentials_ps "%API_KEY%" "%NFT_TOKEN_ID%"
if errorlevel 1 (
  echo [ERROR] Failed to write .env
  exit /b 1
)

echo [SUCCESS] API Key and NFT Token ID saved to .env

:creds_ok
echo [SUCCESS] Credentials OK. Or validation skipped due to network error.
exit /b 0

:api_validate_3state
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

:write_env_credentials_ps
REM Args: %1=API_KEY %2=NFT_TOKEN_ID
set "AK=%~1"
set "NT=%~2"
powershell -NoProfile -ExecutionPolicy Bypass -Command ^
  "$p='.env'; if(-not (Test-Path -LiteralPath $p)){ New-Item -ItemType File -Path $p -Force | Out-Null }; " ^
  "$ak='%AK%'; $nt='%NT%'; " ^
  "$lines=Get-Content -LiteralPath $p -ErrorAction SilentlyContinue; " ^
  "$out=New-Object 'System.Collections.Generic.List[String]'; " ^
  "foreach($l in $lines){ " ^
  "  if($l -match '^\s*#' -or $l -notmatch '='){ $out.Add($l); continue } " ^
  "  $k,$v=$l -split '=',2; " ^
  "  if($k -in @('API_KEY','NFT_TOKEN_ID')){ continue } " ^
  "  $out.Add($l) " ^
  "} " ^
  "$out.Add('API_KEY=' + $ak); " ^
  "$out.Add('NFT_TOKEN_ID=' + $nt); " ^
  "$enc=New-Object System.Text.UTF8Encoding($false); " ^
  "[System.IO.File]::WriteAllLines($p,$out,$enc)"
exit /b %ERRORLEVEL%

REM ------------------------------------------------------------------------------
REM Ensure Docker is running
REM ------------------------------------------------------------------------------
:check_docker_running
docker info >nul 2>&1
if errorlevel 1 (
  echo [ERROR] Docker Desktop is not running.
  echo Please start Docker Desktop and try again.
  exit /b 1
)
exit /b 0

REM ------------------------------------------------------------------------------
REM GPU passthrough check
REM ------------------------------------------------------------------------------
:check_gpu_passthrough
where nvidia-smi >nul 2>nul
if errorlevel 1 (
  echo [ERROR] nvidia-smi not found. NVIDIA driver not installed or not visible.
  exit /b 1
)

echo Verifying Docker GPU passthrough...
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
exit /b 1

REM ------------------------------------------------------------------------------
REM Select the managed Comfy image for the installed GPU/driver combination.
REM ------------------------------------------------------------------------------
:select_comfy_worker_image
if not exist "%SCRIPT_DIR%worker-image-selector.ps1" (
  echo [ERROR] worker-image-selector.ps1 is missing. The Compose configuration was not changed.
  exit /b 1
)
powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "%SCRIPT_DIR%worker-image-selector.ps1" -Action Reconcile -InstallerDir "%SCRIPT_DIR%."
if errorlevel 1 (
  echo [ERROR] Automatic Comfy worker image selection failed. The existing configuration was preserved.
  exit /b 1
)
exit /b 0

REM ------------------------------------------------------------------------------
REM docker compose sanity check
REM ------------------------------------------------------------------------------
:compose_sanity_check
docker compose config >nul 2>&1
if errorlevel 1 (
  echo [ERROR] docker-compose.yaml appears invalid or missing.
  exit /b 1
)
exit /b 0

REM ------------------------------------------------------------------------------
REM Register or repair pull-aware startup after an installer upgrade.
REM ------------------------------------------------------------------------------
:ensure_autostart
if not exist "%SCRIPT_DIR%worker-setup.bat" (
  echo [ERROR] worker-setup.bat is missing. Cannot verify required installer setup.
  exit /b 1
)
call "%SCRIPT_DIR%worker-setup.bat"
if errorlevel 1 (
  echo [ERROR] Required installer setup failed. Worker start is blocked until setup succeeds.
  exit /b 1
)
exit /b 0

REM ------------------------------------------------------------------------------
REM Start worker
REM ------------------------------------------------------------------------------
:start_worker
echo.
echo Starting Sogni Worker...
echo.

if exist "%MANUAL_STOP_MARKER%" del "%MANUAL_STOP_MARKER%" >nul 2>&1

if "%NO_UPDATE%"=="1" (
  echo Skipping update check as requested...
  docker compose up -d --pull never
  if errorlevel 1 (
    echo [ERROR] Failed to start containers.
    exit /b 1
  )
  goto :post_start
)

echo Checking for updates...
docker compose pull
if errorlevel 1 echo [WARN] Failed to check for updates. Starting with current images...

docker compose up -d --pull never
if errorlevel 1 (
  echo [ERROR] Failed to start containers.
  exit /b 1
)

:post_start
echo.
echo ==============================================
echo    Worker Started!
echo ==============================================
echo.
echo Monitor your worker at: https://dashboard.sogni.ai/fast-workers
echo To DEBUG: Double-click worker-debug.bat
echo Stop worker: Double-click worker-stop.bat
echo.

call :start_update_checker
exit /b 0

REM ------------------------------------------------------------------------------
REM Start and verify the update checker through the PowerShell lifecycle helper.
REM ------------------------------------------------------------------------------
:start_update_checker
if not exist "%UPDATE_CHECKER%" (
  echo [INFO] No update checker found at %UPDATE_CHECKER%. Skipping.
  exit /b 0
)

echo [INFO] Starting background update checker...
powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "%SCRIPT_DIR%worker-startup.ps1" -Action StartUpdater -ConsoleOnly
if errorlevel 1 (
  echo [ERROR] Background update checker failed to start or could not be verified.
  exit /b 1
)
exit /b 0

REM ------------------------------------------------------------------------------
REM Stop only update checkers whose executable and full command line match this
REM installer. The PowerShell helper also removes stale PID files without ever
REM signaling an unrelated process that reused an old numeric PID.
REM ------------------------------------------------------------------------------
:stop_update_checker
powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "%SCRIPT_DIR%worker-startup.ps1" -Action StopUpdater -ConsoleOnly
if errorlevel 1 (
  echo [ERROR] Could not quiesce the background updater. Worker containers were left unchanged.
  exit /b 1
)
exit /b 0
