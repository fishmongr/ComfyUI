@echo off
setlocal EnableExtensions EnableDelayedExpansion

REM ==============================================================================
REM Sogni Comfy Worker - Uninstall Script (Windows)
REM ==============================================================================

REM ------------------------------------------------------------------------------
REM Check for installer updates (unless --skip-update-check is passed)
REM ------------------------------------------------------------------------------
set "SKIP_UPDATE_CHECK=0"
set "LIFECYCLE_OWNED=0"
set "CONFIRMED=0"
set "NO_PAUSE=0"
for %%A in (%*) do (
  if /i "%%~A"=="--skip-update-check" set "SKIP_UPDATE_CHECK=1"
  if /i "%%~A"=="--lifecycle-owned" set "LIFECYCLE_OWNED=1"
  if /i "%%~A"=="--confirmed" set "CONFIRMED=1"
  if /i "%%~A"=="--no-pause" set "NO_PAUSE=1"
)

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

echo.
echo ==============================================
echo    Sogni Fast Worker Uninstaller
echo ==============================================
echo.

echo This will:
echo   - Stop all Sogni Docker containers
echo   - Remove Sogni Docker images
echo.
echo Your data and models in comfy-data and comfy-data-models folders will be preserved.
echo.

if "%CONFIRMED%"=="0" (
  set /p "CONFIRM=Are you sure you want to uninstall? (Y/N): "
  if /i not "!CONFIRM!"=="Y" (
    echo Uninstall cancelled.
    pause
    exit /b 0
  )
)

if "%LIFECYCLE_OWNED%"=="0" (
  powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "%~dp0worker-startup.ps1" -Action RunLocked -LifecycleOperation Uninstall -ConsoleOnly
  set "LOCKED_RESULT=!ERRORLEVEL!"
  if "%NO_PAUSE%"=="0" pause
  exit /b !LOCKED_RESULT!
)
if not defined SOGNI_LIFECYCLE_LOCK_TOKEN (
  echo [ERROR] Internal lifecycle ownership token is missing. Worker containers were left unchanged.
  exit /b 1
)

echo.
echo Stopping containers...
docker compose down
if errorlevel 1 (
  echo [ERROR] Failed to stop Sogni worker containers. Uninstall made no persistent lifecycle changes.
  exit /b 2
)

> "%~dp0.worker-manually-stopped" echo stopped %date% %time%
if errorlevel 1 (
  echo [ERROR] Containers stopped, but explicit stop state could not be recorded. Uninstall stopped.
  exit /b 1
)

if exist "%~dp0worker-startup.ps1" (
  powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "%~dp0worker-startup.ps1" -Action Unregister
  if errorlevel 1 (
    echo [ERROR] Could not remove the Sogni startup task. Uninstall stopped.
    exit /b 1
  )
)

echo Removing Docker images...
set "IMAGE_REMOVE_FAILED=0"
for /f "tokens=3" %%A in ('docker images ^| findstr /r "sogni/comfy-worker sogni/comfy-worker-cu13 sogni/sogni-flux-worker sogni/sogni-stable-diffusion-worker sogni/sogni-llm-worker"') do (
    docker rmi -f %%A 2>nul
    if errorlevel 1 set "IMAGE_REMOVE_FAILED=1"
)
if "%IMAGE_REMOVE_FAILED%"=="1" (
  echo [ERROR] Worker containers and startup were removed, but one or more Docker images could not be removed.
  exit /b 1
)

echo.
echo [SUCCESS] Sogni Fast Worker has been uninstalled.
echo.
echo Your data has been preserved in:
echo   - comfy-data\ (configuration and cache)
echo   - comfy-data-models\ (downloaded models)
echo.
echo To completely remove all data, delete these folders manually.
echo.
echo To reinstall: Double-click worker-install.bat
echo.

if "%NO_PAUSE%"=="0" pause
exit /b 0
