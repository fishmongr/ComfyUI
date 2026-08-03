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
set "PID_FILE=%SCRIPT_DIR%.worker-update-checker.pid"
set "LOCK_FILE=%SCRIPT_DIR%.update-checker.lock"
set "CHECKER_PID="

if exist "%PID_FILE%" set /p CHECKER_PID=<"%PID_FILE%"
if not defined CHECKER_PID if exist "%LOCK_FILE%" set /p CHECKER_PID=<"%LOCK_FILE%"

if defined CHECKER_PID (
  tasklist /FI "PID eq !CHECKER_PID!" 2>nul | findstr /R /C:"[ ]!CHECKER_PID![ ]" >nul
  if not errorlevel 1 (
    echo Stopping background update checker; pid !CHECKER_PID!...
    taskkill /PID !CHECKER_PID! /T /F >nul 2>&1
    if errorlevel 1 (
      echo [ERROR] Could not stop the background update checker. Worker containers were left running.
      exit /b 1
    )
  )
)

if exist "%PID_FILE%" del "%PID_FILE%" >nul 2>&1
if exist "%LOCK_FILE%" del "%LOCK_FILE%" >nul 2>&1
exit /b 0
