@echo off
setlocal EnableExtensions EnableDelayedExpansion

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


