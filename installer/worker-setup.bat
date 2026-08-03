@echo off
setlocal EnableExtensions DisableDelayedExpansion
set "SCRIPT_DIR=%~dp0"
set "VERSION_FILE=%SCRIPT_DIR%VERSION"
set "SETUP_VERSION_FILE=%SCRIPT_DIR%.installer-setup-version"
set "STARTUP_SCRIPT=%SCRIPT_DIR%worker-startup.ps1"

REM Central, idempotent setup gate for both fresh installs and upgrades. Future
REM installer releases that require new Windows setup should add it here so the
REM archive updater and worker-start use the same migration path.
if not exist "%VERSION_FILE%" (
  echo [ERROR] VERSION is missing. Installer setup cannot be verified.
  exit /b 1
)
if not exist "%STARTUP_SCRIPT%" (
  echo [ERROR] worker-startup.ps1 is missing. Installer setup cannot continue.
  exit /b 1
)

set "SETUP_VERSION="
set /p SETUP_VERSION=<"%VERSION_FILE%"
if not defined SETUP_VERSION (
  echo [ERROR] VERSION is empty. Installer setup cannot be verified.
  exit /b 1
)

set "STARTUP_TASK_NAME=Sogni Fast Worker Startup"
if defined SOGNI_STARTUP_TASK_NAME set "STARTUP_TASK_NAME=%SOGNI_STARTUP_TASK_NAME%"

powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "%STARTUP_SCRIPT%" -Action Register -TaskName "%STARTUP_TASK_NAME%"
if errorlevel 1 (
  echo [ERROR] Required installer setup failed. Run worker-start.bat again or re-run worker-install.bat.
  exit /b 1
)

> "%SETUP_VERSION_FILE%" echo %SETUP_VERSION%
echo [SUCCESS] Required installer setup is complete for version %SETUP_VERSION%.
exit /b 0
