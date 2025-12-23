@echo off
setlocal EnableExtensions DisableDelayedExpansion

REM Version: 0.1.35
REM Date: 2025-12-23
REM ==============================================================================
REM Sogni Comfy Worker - Stop Script (Windows)
REM ==============================================================================

echo Stopping Sogni Comfy Worker...

docker compose down

if not errorlevel 1 (
  echo [SUCCESS] Sogni Comfy Worker stopped.
) else (
  echo [WARN] Some containers may still be running. Check with: docker ps
)

echo.
echo To restart: Double-click worker-start.bat
echo.

pause


