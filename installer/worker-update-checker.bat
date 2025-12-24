@echo off
setlocal EnableExtensions DisableDelayedExpansion

REM Version: 0.1.39
REM Date: 2025-12-23
REM ==============================================================================
REM Sogni Fast Worker - Background Update Checker (Windows)
REM ==============================================================================
REM Safe rewrite:
REM - No global delayed expansion
REM - Lockfile read is robust (no "set /p < file 2>nul" footgun)
REM - Running-container detection checks for actual IDs
REM - Image snapshot/compare is stable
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

echo [%date% %time%] === Sogni Worker Update Checker started (interval: %INTERVAL%s) ===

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
    echo [%date% %time%] [ERROR] GPU passthrough check failed. Skipping restart to avoid thrash.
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
set "LOCKPID="

if exist "%LOCK_FILE%" (
  for /f "usebackq tokens=1 delims= " %%P in ("%LOCK_FILE%") do (
    if not defined LOCKPID set "LOCKPID=%%P"
  )

  if defined LOCKPID (
    tasklist /FI "PID eq %LOCKPID%" 2>nul | findstr /I "%LOCKPID%" >nul
    if not errorlevel 1 (
      echo [%date% %time%] Another update checker is already running (pid %LOCKPID%). Exiting.
      exit /b 1
    )
  )
)

REM Get this process PID reliably
set "THISPID="
for /f "usebackq tokens=*" %%P in (`powershell -NoProfile -Command "$PID"`) do set "THISPID=%%P"

if not defined THISPID (
  echo [%date% %time%] [WARN] Could not determine PID; skipping lock.
  exit /b 0
)

> "%LOCK_FILE%" echo %THISPID%
> "%PID_FILE%"  echo %THISPID%
exit /b 0

:cleanup
del "%LOCK_FILE%" >nul 2>&1
del "%PID_FILE%"  >nul 2>&1
exit /b 0

REM ------------------------------------------------------------------------------
REM Are any containers running?
REM ------------------------------------------------------------------------------
:containers_running
setlocal EnableExtensions DisableDelayedExpansion
set "FOUND="

for /f "usebackq delims=" %%C in (`docker compose ps --status running -q 2^>nul`) do (
  set "FOUND=1"
  goto :cr_done
)

:cr_done
endlocal & (
  if defined FOUND (exit /b 0) else exit /b 1
)

REM ------------------------------------------------------------------------------
REM Get images from compose
REM ------------------------------------------------------------------------------
:get_images
setlocal EnableExtensions EnableDelayedExpansion
set "IMAGE_COUNT=0"

for /f "usebackq delims=" %%A in (`docker compose config --images 2^>nul`) do (
  set /a IMAGE_COUNT+=1
  set "IMG_!IMAGE_COUNT!=%%A"
)

if !IMAGE_COUNT! LEQ 0 (
  endlocal & exit /b 1
)

endlocal & (
  set "IMAGE_COUNT=%IMAGE_COUNT%"
  for /l %%I in (1,1,%IMAGE_COUNT%) do call set "IMG_%%I=%%IMG_%%I%%"
)
exit /b 0

REM ------------------------------------------------------------------------------
REM Snapshot docker image IDs
REM ------------------------------------------------------------------------------
:snapshot_ids
setlocal EnableExtensions EnableDelayedExpansion
set "PREFIX=%~1"

for /l %%I in (1,1,%IMAGE_COUNT%) do (
  call set "IMG=%%IMG_%%I%%"
  set "ID="
  for /f "usebackq delims=" %%Z in (`docker image inspect "!IMG!" -f "{{.Id}}" 2^>nul`) do (
    set "ID=%%Z"
  )
  set "%PREFIX%_ID_%%I=!ID!"
)

endlocal & (
  for /l %%I in (1,1,%IMAGE_COUNT%) do (
    call set "%~1_ID_%%I=%%%~1_ID_%%I%%"
  )
)
exit /b 0

REM ------------------------------------------------------------------------------
REM Pull with retries
REM ------------------------------------------------------------------------------
:pull_with_retries
setlocal EnableExtensions DisableDelayedExpansion
set /a TRY=0

:pull_try
set /a TRY+=1
docker compose pull >nul 2>&1
if not errorlevel 1 (
  endlocal & exit /b 0
)

if %TRY% GTR %PULL_RETRIES% (
  endlocal & exit /b 1
)

echo [%date% %time%] [WARN] Pull failed (attempt %TRY%/%PULL_RETRIES%). Retrying in %PULL_RETRY_SLEEP%s...
timeout /t %PULL_RETRY_SLEEP% /nobreak >nul
goto :pull_try

REM ------------------------------------------------------------------------------
REM Detect changes (return 0 if changed, 1 if not)
REM ------------------------------------------------------------------------------
:detect_changes
setlocal EnableExtensions EnableDelayedExpansion
set "CHANGED=0"

for /l %%I in (1,1,%IMAGE_COUNT%) do (
  call set "B=%%BEFORE_ID_%%I%%"
  call set "A=%%AFTER_ID_%%I%%"
  if not "!A!"=="" if not "!B!"=="!A!" (
    set "CHANGED=1"
    call echo [%date% %time%] Updated: %%IMG_%%I%%
  )
)

if "!CHANGED!"=="1" (
  endlocal & exit /b 0
)
endlocal & exit /b 1

REM ------------------------------------------------------------------------------
REM GPU passthrough check
REM ------------------------------------------------------------------------------
:gpu_passthrough_check
where nvidia-smi >nul 2>nul
if errorlevel 1 (
  echo [%date% %time%] [WARN] nvidia-smi not found; skipping GPU passthrough check.
  exit /b 0
)

docker run --rm --gpus all %GPU_TEST_IMAGE% nvidia-smi >nul 2>&1
if errorlevel 1 exit /b 1
exit /b 0
