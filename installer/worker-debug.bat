@echo off
setlocal EnableExtensions DisableDelayedExpansion

REM Version: 0.1.35
REM Date: 2025-12-23
REM ==============================================================================
REM Sogni Comfy Worker - Debug Script (Windows)
REM ==============================================================================

echo ==============================================
echo    Sogni Comfy Worker - Debug Logs
echo ==============================================
echo.
echo Press Ctrl+C to exit log view
echo.

docker compose logs -f --tail=100

pause


