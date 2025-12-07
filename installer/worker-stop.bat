@echo off
REM ==============================================================================
REM Sogni Comfy Worker - Stop Script (Windows)
REM ==============================================================================

echo Stopping Sogni Comfy Worker...

docker compose down

if %ERRORLEVEL% equ 0 (
    echo [SUCCESS] Sogni Comfy Worker stopped.
) else (
    echo [WARN] Some containers may still be running. Check with: docker ps
)

echo.
echo To restart: Double-click worker-start.bat
echo.

pause


