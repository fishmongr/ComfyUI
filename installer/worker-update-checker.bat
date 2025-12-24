@echo off
setlocal EnableExtensions EnableDelayedExpansion

REM Version: 0.1.40
REM Date: 2025-12-23
REM ==============================================================================
REM Sogni Fast Worker - Background Update Checker (Windows)
REM ==============================================================================
REM Checks for Docker image updates periodically and restarts if needed.
REM - Single-instance guard using lock + pid
REM - Checks immediately on start
REM - Supports multiple images in compose
REM - Retries pull on transient failures
REM - Optional GPU passthrough check before restart
REM IMPORTANT CMD HARDENING:
REM - No parentheses characters in any echo inside block bodies to avoid
REM   ". was unexpected at this time." parser failures.
REM ==============================================================================

set "INTERVAL=900"
set "LOCK_FILE=.update-checker.lock"
set "PID_FILE=.worker-update-checker.pid"
set "PULL_RETRIES=2"
set "PULL_RETRY_SLEEP=10"
set "GPU_CHECK=1"
set "GPU_TEST_IMAGE=nvidia/cuda:12.8.0-base-ubuntu22.04"

call :single_instance
if errorlevel 1 exit /b 0

echo [%date% %time%] === Sogni Worker Update Checker started; interval %INTERVAL%s ===

:LOOP
call :containers_running
if errorlevel 1 (
  echo [%date% %time%] No running containers. Exiting update checker.
  call :cleanup
  exit /b 0
)

call :get_images
if errorlevel 1 (
  echo [%date% %time%] [WARN] No images found in compose config.
  goto :SLEEP
)

call :snapshot_ids BEFORE
call :pull_with_retries
if errorlevel 1 (
  echo [%date% %time%] [WARN] Pull failed after retries. Will try again next interval.
  goto :SLEEP
)

call :snapshot_ids AFTER
call :detect_changes
if errorlevel 1 (
  echo [%date% %time%] No new images found
  goto :SLEEP
)

echo [%date% %time%] New image detected

if "%GPU_CHECK%"=="1" (
  call :gpu_passthrough_check
  if errorlevel 1 (
    echo [%date% %time%] [ERROR] GPU passthrough check failed. Skipping restart.
    goto :SLEEP
  )
)

echo [%date% %time%] Restarting containers...
docker compose up -d --force-recreate >nul 2>&1
if errorlevel 1 (
  echo [%date% %time%] [ERROR] Failed to restart containers
) else (
  echo [%date% %time%] Containers restarted with latest images
)

:SLEEP
timeout /t %INTERVAL% /nobreak >nul
goto :LOOP


REM ------------------------------------------------------------------------------
REM Single-instance guard
REM ------------------------------------------------------------------------------
:single_instance
REM If lock exists and PID is running, exit
if exist "%LOCK_FILE%" (
  set "LOCKPID="
  set /p LOCKPID=<"%LOCK_FILE%" 2>nul
  if not "!LOCKPID!"=="" (
    tasklist /FI "PID eq !LOCKPID!" 2>nul | findstr /I "!LOCKPID!" >nul
    if not errorlevel 1 (
      echo [%date% %time%] Another update checker is already running; pid !LOCKPID!. Exiting.
      exit /b 1
    )
  )
)

REM Get current PID via PowerShell
for /f "usebackq tokens=*" %%P in (`powershell -NoProfile -Command "$pid"`) do set "THISPID=%%P"

> "%LOCK_FILE%" echo !THISPID!
> "%PID_FILE%"  echo !THISPID!
exit /b 0


:cleanup
del "%LOCK_FILE%" >nul 2>&1
del "%PID_FILE%" >nul 2>&1
exit /b 0


REM ------------------------------------------------------------------------------
REM Determine if any containers are running for this compose project
REM ------------------------------------------------------------------------------
:containers_running
REM docker compose ps returns 0 even when empty; check output explicitly
set "RUNNING_ID="
for /f "usebackq delims=" %%R in (`docker compose ps --status running -q 2^>nul`) do (
  if not defined RUNNING_ID set "RUNNING_ID=%%R"
)

if not defined RUNNING_ID exit /b 1
exit /b 0


REM ------------------------------------------------------------------------------
REM Get all images referenced by compose config
REM ------------------------------------------------------------------------------
:get_images
set "IMAGE_COUNT=0"
for /f "usebackq delims=" %%A in (`docker compose config --images 2^>nul`) do (
  set /a IMAGE_COUNT+=1
  set "IMG_!IMAGE_COUNT!=%%A"
)

if !IMAGE_COUNT! LEQ 0 exit /b 1
exit /b 0


REM ------------------------------------------------------------------------------
REM Snapshot image IDs for all images
REM ------------------------------------------------------------------------------
:snapshot_ids
REM %1 is prefix: BEFORE or AFTER
set "PREFIX=%~1"
for /l %%I in (1,1,!IMAGE_COUNT!) do (
  set "IMG=!IMG_%%I!"
  set "ID="
  for /f "usebackq delims=" %%Z in (`docker image inspect "!IMG!" -f "{{.Id}}" 2^>nul`) do (
    set "ID=%%Z"
  )
  set "!PREFIX!_ID_%%I=!ID!"
)
exit /b 0


REM ------------------------------------------------------------------------------
REM Pull with retries
REM ------------------------------------------------------------------------------
:pull_with_retries
set /a TRY=0

:PULL_TRY
set /a TRY+=1
docker compose pull >nul 2>&1
if not errorlevel 1 exit /b 0

if !TRY! GTR %PULL_RETRIES% exit /b 1

echo [%date% %time%] [WARN] Pull failed; attempt !TRY! of %PULL_RETRIES%. Retrying in %PULL_RETRY_SLEEP%s.
timeout /t %PULL_RETRY_SLEEP% /nobreak >nul
goto :PULL_TRY


REM ------------------------------------------------------------------------------
REM Detect if any images changed
REM ------------------------------------------------------------------------------
:detect_changes
set "CHANGED=0"
for /l %%I in (1,1,!IMAGE_COUNT!) do (
  set "B=!BEFORE_ID_%%I!"
  set "A=!AFTER_ID_%%I!"
  if not "!B!"=="!A!" (
    if not "!A!"=="" (
      set "CHANGED=1"
      echo [%date% %time%] Updated image: !IMG_%%I!
    )
  )
)

if "!CHANGED!"=="1" exit /b 0
exit /b 1


REM ------------------------------------------------------------------------------
REM Optional GPU passthrough check
REM ------------------------------------------------------------------------------
:gpu_passthrough_check
where nvidia-smi >nul 2>nul
if errorlevel 1 (
  echo [%date% %time%] [WARN] nvidia-smi not found; skipping GPU passthrough check.
  exit /b 0
)

REM Try CUDA 12.8 first (recommended)
docker run --rm --gpus all %GPU_TEST_IMAGE% nvidia-smi >nul 2>&1
if not errorlevel 1 (
  exit /b 0
)

REM If 12.8 fails, try 12.6 as fallback
set "GPU_TEST_IMAGE_FALLBACK=nvidia/cuda:12.6.0-base-ubuntu22.04"
docker run --rm --gpus all !GPU_TEST_IMAGE_FALLBACK! nvidia-smi >nul 2>&1
if not errorlevel 1 (
  echo [%date% %time%] [WARN] GPU passthrough works with CUDA 12.6 but not 12.8. Driver may be behind baseline.
  exit /b 0
)

REM Both failed - real error
exit /b 1
