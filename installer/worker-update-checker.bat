@echo off
setlocal enabledelayedexpansion

REM ==============================================================================
REM Sogni Comfy Worker - Background Update Checker (Windows)
REM ==============================================================================
REM Checks for Docker image updates every 15 minutes and restarts if needed.
REM ==============================================================================

set "INTERVAL=900"

:LOOP
timeout /t %INTERVAL% /nobreak >nul

REM Check if containers are still running
docker compose ps --status running -q >nul 2>&1
if %ERRORLEVEL% neq 0 (
    echo [%date% %time%] No running containers. Exiting update checker.
    exit /b 0
)

echo [%date% %time%] Checking for image updates...

REM Get current image ID
for /f "tokens=*" %%A in ('docker compose config --images 2^>nul') do (
    set "IMAGE=%%A"
)

for /f "tokens=*" %%A in ('docker image inspect !IMAGE! -f "{{.Id}}" 2^>nul') do (
    set "BEFORE_ID=%%A"
)

REM Pull latest
docker compose pull >nul 2>&1

for /f "tokens=*" %%A in ('docker image inspect !IMAGE! -f "{{.Id}}" 2^>nul') do (
    set "AFTER_ID=%%A"
)

if not "!BEFORE_ID!"=="!AFTER_ID!" (
    echo [%date% %time%] New image detected - restarting containers...
    docker compose up -d --force-recreate
    echo [%date% %time%] Containers restarted with latest images
) else (
    echo [%date% %time%] No new images found
)

goto :LOOP


