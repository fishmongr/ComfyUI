@echo off
setlocal enabledelayedexpansion

REM Version: 0.1.26
REM Date: 2025-12-23
REM ==============================================================================
REM Sogni Fast Worker - Background Update Checker (Windows)
REM ==============================================================================
REM Checks for Docker image updates periodically and restarts if needed.
REM - Single-instance guard (lock/pid)
REM - Checks immediately on start (no initial sleep)
REM - Handles multiple images in compose (not just last one)
REM - Retries pull on transient failures
REM - Optional GPU passthrough check before restart (conservative CUDA image)
REM ==============================================================================

set "INTERVAL=900"
set "LOCK_FILE=.update-checker.lock"
set "PID_FILE=.worker-update-checker.pid"
set "PULL_RETRIES=2"
set "PULL_RETRY_SLEEP=10"
set "GPU_CHECK=1"
set "GPU_TEST_IMAGE=nvidia/cuda:12.0.0-base-ubuntu22.04"

REM ------------------------------------------------------------------------------
REM Single-instance guard
REM ------------------------------------------------------------------------------
call :single_instance
if %ERRORLEVEL% neq 0 exit /b 0

echo [%date% %time%] === Sogni Worker Update Checker started (interval: %INTERVAL%s) ===

:LOOP
call :containers_running
if %ERRORLEVEL% neq 0 (
    echo [%date% %time%] No running containers. Exiting update checker.
    call :cleanup
    exit /b 0
)

call :get_images
if %ERRORLEVEL% neq 0 (
    echo [%date% %time%] [WARN] No images found in compose config.
    goto :SLEEP
)

call :snapshot_ids BEFORE
call :pull_with_retries
if %ERRORLEVEL% neq 0 (
    echo [%date% %time%] [WARN] Pull failed after retries. Will try again next interval.
    goto :SLEEP
)

call :snapshot_ids AFTER
call :detect_changes
if %ERRORLEVEL% neq 0 (
    echo [%date% %time%] No new images found
    goto :SLEEP
)

echo [%date% %time%] New image detected

if "%GPU_CHECK%"=="1" (
    call :gpu_passthrough_check
    if %ERRORLEVEL% neq 0 (
        echo [%date% %time%] [ERROR] GPU passthrough check failed. Skipping restart to avoid thrash.
        goto :SLEEP
    )
)

echo [%date% %time%] Restarting containers...
docker compose up -d --force-recreate >nul 2>&1
if %ERRORLEVEL% neq 0 (
    echo [%date% %time%] [ERROR] Failed to restart containers
) else (
    echo [%date% %time%] Containers restarted with latest images
)

:SLEEP
timeout /t %INTERVAL% /nobreak >nul
goto :LOOP

REM ------------------------------------------------------------------------------
REM Helpers
REM ------------------------------------------------------------------------------

:single_instance
REM If lock exists and PID is running, exit
if exist "%LOCK_FILE%" (
    set "LOCKPID="
    set /p LOCKPID=<"%LOCK_FILE%" 2>nul
    if not "!LOCKPID!"=="" (
        tasklist /FI "PID eq !LOCKPID!" 2>nul | findstr /I "!LOCKPID!" >nul
        if !ERRORLEVEL! equ 0 (
            echo [%date% %time%] Another update checker is already running (pid !LOCKPID!). Exiting.
            exit /b 1
        )
    )
)

REM Create/refresh lock + pid file
echo %PROCESS_ID%>nul 2>&1
echo %PID%>nul 2>&1
echo %random%>nul 2>&1

REM %PROCESS_ID% isn't a thing in cmd; use PowerShell to get current PID reliably
for /f "usebackq tokens=*" %%P in (`powershell -NoProfile -Command "$pid"`) do set "THISPID=%%P"

echo !THISPID!>"%LOCK_FILE%"
echo !THISPID!>"%PID_FILE%"
exit /b 0

:cleanup
del "%LOCK_FILE%" >nul 2>&1
del "%PID_FILE%" >nul 2>&1
exit /b 0

:containers_running
docker compose ps --status running -q >nul 2>&1
exit /b %ERRORLEVEL%

:get_images
set "IMAGES="
set /a IMAGE_COUNT=0

REM Get images from compose; supports multiple lines
for /f "usebackq delims=" %%A in (`docker compose config --images 2^>nul`) do (
    set /a IMAGE_COUNT+=1
    set "IMG_!IMAGE_COUNT!=%%A"
)

if %IMAGE_COUNT% leq 0 exit /b 1
exit /b 0

:snapshot_ids
REM %1 is prefix: BEFORE or AFTER
set "PREFIX=%~1"
for /l %%I in (1,1,%IMAGE_COUNT%) do (
    set "IMG=!IMG_%%I!"
    set "ID="
    for /f "usebackq delims=" %%Z in (`docker image inspect "!IMG!" -f "{{.Id}}" 2^>nul`) do (
        set "ID=%%Z"
    )
    set "%PREFIX%_ID_%%I=!ID!"
)
exit /b 0

:pull_with_retries
set /a TRY=0
:PULL_TRY
set /a TRY+=1
docker compose pull >nul 2>&1
if %ERRORLEVEL% equ 0 exit /b 0

if %TRY% gtr %PULL_RETRIES% exit /b 1

echo [%date% %time%] [WARN] Pull failed (attempt %TRY%/%PULL_RETRIES%). Retrying in %PULL_RETRY_SLEEP%s...
timeout /t %PULL_RETRY_SLEEP% /nobreak >nul
goto :PULL_TRY

:detect_changes
set "CHANGED=0"
for /l %%I in (1,1,%IMAGE_COUNT%) do (
    set "B=!BEFORE_ID_%%I!"
    set "A=!AFTER_ID_%%I!"
    if not "!B!"=="!A!" (
        if not "!A!"=="" (
            set "CHANGED=1"
            echo [%date% %time%] Updated: !IMG_%%I!
        )
    )
)

if "!CHANGED!"=="1" exit /b 0
exit /b 1

:gpu_passthrough_check
where nvidia-smi >nul 2>nul
if %ERRORLEVEL% neq 0 (
    REM If no nvidia-smi on PATH, don't block updates; just skip GPU check.
    echo [%date% %time%] [WARN] nvidia-smi not found; skipping GPU passthrough check.
    exit /b 0
)

docker run --rm --gpus all %GPU_TEST_IMAGE% nvidia-smi >nul 2>&1
if %ERRORLEVEL% neq 0 exit /b 1
exit /b 0