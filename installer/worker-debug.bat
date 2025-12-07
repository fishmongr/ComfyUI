@echo off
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


