@echo off
setlocal EnableExtensions EnableDelayedExpansion

REM ==============================================================================
REM Sogni Comfy Worker - Debug Script (Windows)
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

echo ==============================================
echo    Sogni Comfy Worker - Debug Logs
echo ==============================================
echo.
echo Press Ctrl+C to exit log view
echo.

docker compose logs -f --tail=100

pause


