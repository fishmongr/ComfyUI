@echo off
setlocal EnableExtensions EnableDelayedExpansion

REM ==============================================================================
REM Sogni Fast Worker - Installer Update Checker (Windows)
REM ==============================================================================
REM Checks if a newer version of the installer is available and offers to update.
REM This script is called by other installer scripts.
REM
REM Signal mechanism: Creates .update-applied marker file when update is applied.
REM Caller should check for this file and delete it after handling.
REM ==============================================================================

set "SCRIPT_DIR=%~dp0"
set "VERSION_FILE=%SCRIPT_DIR%VERSION"
set "UPDATE_MARKER=%SCRIPT_DIR%.update-applied"
set "API_URL=https://api.sogni.ai/v1/download/variables"
set "DOWNLOAD_URL=https://api.sogni.ai/v1/download/worker/windows"

REM Clean up any stale marker file
if exist "%UPDATE_MARKER%" del "%UPDATE_MARKER%" >nul 2>&1

REM Get local version
set "LOCAL_VERSION=0.0.0"
if exist "%VERSION_FILE%" (
  set /p LOCAL_VERSION=<"%VERSION_FILE%"
  for /f "tokens=* delims= " %%a in ("!LOCAL_VERSION!") do set "LOCAL_VERSION=%%a"
)
echo [INFO] Current installer version: %LOCAL_VERSION%

REM Fetch remote version
echo [INFO] Checking for installer updates...
set "REMOTE_VERSION="
set "TMP_RESPONSE=%TEMP%\sogni_version_%RANDOM%.txt"

curl -sS -m 10 "%API_URL%" > "%TMP_RESPONSE%" 2>nul
if errorlevel 1 (
  echo [WARN] Could not check for updates (network error^). Continuing with current version.
  if exist "%TMP_RESPONSE%" del "%TMP_RESPONSE%" >nul 2>&1
  goto :eof
)

for /f "usebackq delims=" %%a in (`powershell -NoProfile -Command "try { Write-Host (Get-Content '%TMP_RESPONSE%' -Raw | ConvertFrom-Json).downloadSogniWorker } catch { Write-Host '' }"`) do (
  set "REMOTE_VERSION=%%a"
)
if exist "%TMP_RESPONSE%" del "%TMP_RESPONSE%" >nul 2>&1

if "%REMOTE_VERSION%"=="" (
  echo [WARN] Could not parse remote version. Continuing with current version.
  goto :eof
)

echo [INFO] Latest installer version: %REMOTE_VERSION%

REM Compare versions using PowerShell
set "UPDATE_AVAILABLE=0"
for /f "usebackq delims=" %%a in (`powershell -NoProfile -Command "try { $v1 = [version]'%LOCAL_VERSION%'; $v2 = [version]'%REMOTE_VERSION%'; if ($v1 -lt $v2) { Write-Host '1' } else { Write-Host '0' } } catch { Write-Host '0' }"`) do (
  set "UPDATE_AVAILABLE=%%a"
)

if not "%UPDATE_AVAILABLE%"=="1" (
  echo [INFO] Installer is up to date.
  goto :eof
)

echo.
echo [WARN] A newer version of the Sogni installer is available!
echo [WARN] Current: %LOCAL_VERSION% -^> Latest: %REMOTE_VERSION%
echo.
set /p "UPDATE_CHOICE=Would you like to update now? (Y/N): "

if /i not "%UPDATE_CHOICE%"=="Y" (
  echo [INFO] Skipping update. Continuing with current version.
  goto :eof
)

REM Perform the update
set "TEMP_DIR=%TEMP%\sogni-fast-worker-update-%RANDOM%"
set "TEMP_ZIP=%TEMP%\sogni-installer-%RANDOM%.zip"

echo [INFO] Downloading latest installer...
curl -L --fail -o "%TEMP_ZIP%" "%DOWNLOAD_URL%" 2>nul
if errorlevel 1 (
  echo [ERROR] Failed to download update. Continuing with current version.
  if exist "%TEMP_ZIP%" del "%TEMP_ZIP%" >nul 2>&1
  goto :eof
)

mkdir "%TEMP_DIR%" 2>nul

echo [INFO] Extracting update...
powershell -NoProfile -ExecutionPolicy Bypass -Command "try { Expand-Archive -Path '%TEMP_ZIP%' -DestinationPath '%TEMP_DIR%' -Force } catch { Write-Host '[DEBUG] Extract error:' $_.Exception.Message; exit 1 }"
if errorlevel 1 (
  echo [ERROR] Failed to extract update. Continuing with current version.
  if exist "%TEMP_ZIP%" del "%TEMP_ZIP%" >nul 2>&1
  if exist "%TEMP_DIR%" rmdir /s /q "%TEMP_DIR%" >nul 2>&1
  goto :eof
)

REM Find the extracted folder (might be nested)
set "EXTRACT_DIR=%TEMP_DIR%"
for /d %%d in ("%TEMP_DIR%\*") do (
  if exist "%%d\VERSION" set "EXTRACT_DIR=%%d"
)

if not exist "%EXTRACT_DIR%\VERSION" (
  echo [ERROR] Downloaded update appears invalid. Continuing with current version.
  if exist "%TEMP_ZIP%" del "%TEMP_ZIP%" >nul 2>&1
  if exist "%TEMP_DIR%" rmdir /s /q "%TEMP_DIR%" >nul 2>&1
  goto :eof
)

echo [INFO] Applying update...

REM Preserve existing docker-compose.yaml
if exist "%SCRIPT_DIR%docker-compose.yaml" (
  if exist "%EXTRACT_DIR%\docker-compose.yaml" (
    echo [INFO] Preserving your existing docker-compose.yaml
    del "%EXTRACT_DIR%\docker-compose.yaml" >nul 2>&1
  )
)

REM Copy all files
xcopy /E /Y /Q "%EXTRACT_DIR%\*" "%SCRIPT_DIR%" >nul 2>&1

REM Apply required setup immediately. This is intentionally part of the update
REM transaction so an existing installation gains new scheduled tasks or other
REM critical setup even if the user does not re-run worker-install.bat.
set "SETUP_FAILED=0"
if not exist "%SCRIPT_DIR%worker-setup.bat" (
  echo [ERROR] Updated installer is missing worker-setup.bat.
  set "SETUP_FAILED=1"
) else (
  call "%SCRIPT_DIR%worker-setup.bat" --post-update
  if errorlevel 1 set "SETUP_FAILED=1"
)

REM Cleanup
if exist "%TEMP_ZIP%" del "%TEMP_ZIP%" >nul 2>&1
if exist "%TEMP_DIR%" rmdir /s /q "%TEMP_DIR%" >nul 2>&1

REM Create marker file to signal update was applied
echo %REMOTE_VERSION% > "%UPDATE_MARKER%"

echo.
if "%SETUP_FAILED%"=="1" (
  echo [ERROR] Installer files were updated to version %REMOTE_VERSION%, but required Windows setup did not complete.
  echo [ERROR] Re-run worker-start.bat or worker-install.bat. Worker start will remain gated until setup succeeds.
  goto :eof
)
echo [SUCCESS] Installer updated to version %REMOTE_VERSION%
echo [INFO] Required Windows setup was applied automatically.
echo [INFO] Please re-run your command to use the updated installer.
echo.

:eof
endlocal
