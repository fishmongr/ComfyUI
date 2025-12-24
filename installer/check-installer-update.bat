@echo off
setlocal EnableExtensions EnableDelayedExpansion

REM ==============================================================================
REM Sogni Fast Worker - Installer Update Checker (Windows)
REM ==============================================================================
REM Checks if a newer version of the installer is available and offers to update.
REM This script is called by other installer scripts.
REM
REM Exit codes:
REM   0 - No update needed or user declined
REM   1 - Error occurred
REM   2 - Update was applied, caller should exit and ask user to re-run
REM ==============================================================================

set "SCRIPT_DIR=%~dp0"
set "VERSION_FILE=%SCRIPT_DIR%VERSION"
set "API_URL=https://api.sogni.ai/v1/download/variables"
set "DOWNLOAD_URL=https://api.sogni.ai/v1/download/worker/windows"

call :main
exit /b %ERRORLEVEL%

REM ------------------------------------------------------------------------------
REM Main function
REM ------------------------------------------------------------------------------
:main
call :get_local_version
echo [INFO] Current installer version: %LOCAL_VERSION%

echo [INFO] Checking for installer updates...
call :get_remote_version

if "%REMOTE_VERSION%"=="" (
  echo [WARN] Could not check for updates (network error^). Continuing with current version.
  exit /b 0
)

echo [INFO] Latest installer version: %REMOTE_VERSION%

call :version_compare "%LOCAL_VERSION%" "%REMOTE_VERSION%"
if %ERRORLEVEL% EQU 0 (
  echo.
  echo [WARN] A newer version of the Sogni installer is available!
  echo [WARN] Current: %LOCAL_VERSION% -^> Latest: %REMOTE_VERSION%
  echo.
  set /p "UPDATE_CHOICE=Would you like to update now? (Y/N): "

  if /i "!UPDATE_CHOICE!"=="Y" (
    call :perform_update
    if !ERRORLEVEL! EQU 0 (
      echo.
      echo [SUCCESS] Installer updated to version %REMOTE_VERSION%
      echo [INFO] Please re-run your command to use the updated installer.
      echo.
      exit /b 2
    ) else (
      echo [ERROR] Update failed. Continuing with current version.
      exit /b 0
    )
  ) else (
    echo [INFO] Skipping update. Continuing with current version.
    exit /b 0
  )
) else (
  echo [INFO] Installer is up to date.
  exit /b 0
)

exit /b 0

REM ------------------------------------------------------------------------------
REM Read local version from VERSION file
REM ------------------------------------------------------------------------------
:get_local_version
set "LOCAL_VERSION=0.0.0"
if exist "%VERSION_FILE%" (
  set /p LOCAL_VERSION=<"%VERSION_FILE%"
  REM Trim whitespace
  for /f "tokens=* delims= " %%a in ("!LOCAL_VERSION!") do set "LOCAL_VERSION=%%a"
)
exit /b 0

REM ------------------------------------------------------------------------------
REM Fetch remote version from API
REM ------------------------------------------------------------------------------
:get_remote_version
set "REMOTE_VERSION="
set "TMP_RESPONSE=%TEMP%\sogni_version_%RANDOM%.txt"

curl -sS -m 10 "%API_URL%" > "%TMP_RESPONSE%" 2>nul
if errorlevel 1 (
  if exist "%TMP_RESPONSE%" del "%TMP_RESPONSE%" >nul 2>&1
  exit /b 1
)

REM Extract downloadSogniWorker value using PowerShell for JSON parsing
for /f "usebackq delims=" %%a in (`powershell -NoProfile -Command "try { $json = Get-Content '%TMP_RESPONSE%' -Raw | ConvertFrom-Json; Write-Host $json.downloadSogniWorker } catch { Write-Host '' }"`) do (
  set "REMOTE_VERSION=%%a"
)

if exist "%TMP_RESPONSE%" del "%TMP_RESPONSE%" >nul 2>&1
exit /b 0

REM ------------------------------------------------------------------------------
REM Compare versions: returns 0 if %1 < %2 (update available), 1 otherwise
REM ------------------------------------------------------------------------------
:version_compare
set "VER1=%~1"
set "VER2=%~2"

if "%VER1%"=="%VER2%" exit /b 1

REM Use PowerShell for reliable version comparison
for /f "usebackq delims=" %%a in (`powershell -NoProfile -Command "$v1 = [version]'%VER1%'; $v2 = [version]'%VER2%'; if ($v1 -lt $v2) { exit 0 } else { exit 1 }"`) do (
  REM This won't output anything, we use exit code
)
exit /b %ERRORLEVEL%

REM ------------------------------------------------------------------------------
REM Perform the update
REM ------------------------------------------------------------------------------
:perform_update
set "TEMP_DIR=%TEMP%\sogni-fast-worker-update-%RANDOM%"
set "TEMP_ZIP=%TEMP%\sogni-installer-%RANDOM%.zip"

echo [INFO] Downloading latest installer...

REM Download the zip file
curl -L -o "%TEMP_ZIP%" "%DOWNLOAD_URL%" 2>nul
if errorlevel 1 (
  echo [ERROR] Failed to download update
  if exist "%TEMP_ZIP%" del "%TEMP_ZIP%" >nul 2>&1
  exit /b 1
)

REM Create temp directory
mkdir "%TEMP_DIR%" 2>nul

REM Extract using PowerShell
echo [INFO] Extracting update...
powershell -NoProfile -ExecutionPolicy Bypass -Command ^
  "try { Expand-Archive -Path '%TEMP_ZIP%' -DestinationPath '%TEMP_DIR%' -Force } catch { exit 1 }"

if errorlevel 1 (
  echo [ERROR] Failed to extract update
  if exist "%TEMP_ZIP%" del "%TEMP_ZIP%" >nul 2>&1
  if exist "%TEMP_DIR%" rmdir /s /q "%TEMP_DIR%" >nul 2>&1
  exit /b 1
)

REM Find the extracted folder (might be nested)
set "EXTRACT_DIR=%TEMP_DIR%"
for /d %%d in ("%TEMP_DIR%\*") do (
  if exist "%%d\VERSION" set "EXTRACT_DIR=%%d"
)

REM Verify download has expected files
if not exist "%EXTRACT_DIR%\VERSION" (
  echo [ERROR] Downloaded update appears invalid (missing VERSION file^)
  if exist "%TEMP_ZIP%" del "%TEMP_ZIP%" >nul 2>&1
  if exist "%TEMP_DIR%" rmdir /s /q "%TEMP_DIR%" >nul 2>&1
  exit /b 1
)

echo [INFO] Applying update...

REM Preserve existing docker-compose.yaml - never overwrite it
set "COMPOSE_FILE=%SCRIPT_DIR%docker-compose.yaml"
set "TEMP_COMPOSE=%EXTRACT_DIR%\docker-compose.yaml"

if exist "%COMPOSE_FILE%" (
  if exist "%TEMP_COMPOSE%" (
    echo [INFO] Preserving your existing docker-compose.yaml (not overwriting^)
    del "%TEMP_COMPOSE%" >nul 2>&1
  )
)

REM Copy all files from extracted directory, overwriting existing
REM (docker-compose.yaml has been removed if it existed)
xcopy /E /Y /Q "%EXTRACT_DIR%\*" "%SCRIPT_DIR%" >nul 2>&1

REM Cleanup
if exist "%TEMP_ZIP%" del "%TEMP_ZIP%" >nul 2>&1
if exist "%TEMP_DIR%" rmdir /s /q "%TEMP_DIR%" >nul 2>&1

echo [SUCCESS] Update applied successfully!
exit /b 0

