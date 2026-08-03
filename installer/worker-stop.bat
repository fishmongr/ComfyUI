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
for %%A in (%*) do (
  if /i "%%~A"=="--skip-update-check" set "SKIP_UPDATE_CHECK=1"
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

echo Stopping Sogni Comfy Worker...

> "%SCRIPT_DIR%.worker-manually-stopped" echo stopped %date% %time%

call :stop_update_checker
if errorlevel 1 exit /b 1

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
exit /b 0

:stop_update_checker
powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "%SCRIPT_DIR%worker-startup.ps1" -Action StopUpdater -ConsoleOnly
if errorlevel 1 (
  echo [ERROR] Could not quiesce the background updater. Worker containers were left running.
  exit /b 1
)
exit /b 0
