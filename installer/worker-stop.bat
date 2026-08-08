@echo off
setlocal EnableExtensions EnableDelayedExpansion
set "SCRIPT_DIR=%~dp0"
cd /d "%SCRIPT_DIR%"

REM ==============================================================================
REM Sogni Comfy Worker - Stop Script (Windows)
REM ==============================================================================

REM ------------------------------------------------------------------------------
REM Check for installer updates (unless --skip-update-check is passed)
REM ------------------------------------------------------------------------------
set "SKIP_UPDATE_CHECK=0"
set "LIFECYCLE_OWNED=0"
set "NO_PAUSE=0"
for %%A in (%*) do (
  if /i "%%~A"=="--skip-update-check" set "SKIP_UPDATE_CHECK=1"
  if /i "%%~A"=="--lifecycle-owned" set "LIFECYCLE_OWNED=1"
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

if "%LIFECYCLE_OWNED%"=="0" (
  powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "%SCRIPT_DIR%worker-startup.ps1" -Action RunLocked -LifecycleOperation Stop -ConsoleOnly
  set "LOCKED_RESULT=!ERRORLEVEL!"
  if "%NO_PAUSE%"=="0" pause
  exit /b !LOCKED_RESULT!
)
if not defined SOGNI_LIFECYCLE_LOCK_TOKEN (
  echo [ERROR] Internal lifecycle ownership token is missing. Worker containers were left running.
  exit /b 1
)

echo Stopping Sogni Comfy Worker...

call :stop_update_checker
if errorlevel 1 exit /b 1

docker compose down
if errorlevel 1 (
  echo [ERROR] Failed to stop the Sogni Comfy Worker. Background updates will be restored.
  exit /b 1
)

> "%SCRIPT_DIR%.worker-manually-stopped" echo stopped %date% %time%
if errorlevel 1 (
  echo [ERROR] Worker containers stopped, but explicit stop state could not be recorded.
  exit /b 1
)

echo [SUCCESS] Sogni Comfy Worker stopped.

echo.
echo To restart: Double-click worker-start.bat
echo.

if "%NO_PAUSE%"=="0" pause
exit /b 0

:stop_update_checker
powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "%SCRIPT_DIR%worker-startup.ps1" -Action StopUpdater -ConsoleOnly
if errorlevel 1 (
  echo [ERROR] Could not quiesce the background updater. Worker containers were left running.
  exit /b 1
)
exit /b 0
