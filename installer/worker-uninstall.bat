@echo off
setlocal EnableExtensions DisableDelayedExpansion

REM Version: 0.1.34
REM Date: 2025-12-23
REM ==============================================================================
REM Sogni Comfy Worker - Uninstall Script (Windows)
REM ==============================================================================

echo.
echo ==============================================
echo    Sogni Comfy Worker Uninstaller
echo ==============================================
echo.

echo This will:
echo   - Stop all Sogni Docker containers
echo   - Remove Sogni Docker images
echo.
echo Your data and models in comfy-data and comfy-data-models folders will be preserved.
echo.

set /p "CONFIRM=Are you sure you want to uninstall? (Y/N): "
if /i not "%CONFIRM%"=="Y" (
  echo Uninstall cancelled.
  pause
  exit /b 0
)

echo.
echo Stopping containers...
docker compose down 2>nul

echo Removing Docker images...
for /f "tokens=3" %%A in ('docker images ^| findstr "sogni/comfy-worker"') do (
    docker rmi -f %%A 2>nul
)

echo.
echo [SUCCESS] Sogni Comfy Worker has been uninstalled.
echo.
echo Your data has been preserved in:
echo   - comfy-data\ (configuration and cache)
echo   - comfy-data-models\ (downloaded models)
echo.
echo To completely remove all data, delete these folders manually.
echo.
echo To reinstall: Double-click worker-install.bat
echo.

pause


