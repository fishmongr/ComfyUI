@echo off
setlocal EnableExtensions EnableDelayedExpansion
set "SCRIPT_DIR=%~dp0"
cd /d "%SCRIPT_DIR%"

REM ==============================================================================
REM Sogni Fast Worker - Background Update Checker (Windows)
REM ==============================================================================
REM Checks for Docker image updates periodically and restarts if needed.
REM - Single-instance guard using lock + pid
REM - Checks immediately on start
REM - Supports multiple images in compose
REM - Retries pull on transient failures
REM IMPORTANT CMD HARDENING:
REM - No parentheses characters in any echo inside block bodies to avoid
REM   ". was unexpected at this time." parser failures.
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

if not defined INTERVAL set "INTERVAL=900"
if not defined EVENT_POLL_INTERVAL set "EVENT_POLL_INTERVAL=2"
set "LOCK_FILE=%SCRIPT_DIR%.update-checker.lock"
set "PID_FILE=%SCRIPT_DIR%.worker-update-checker.pid"
if not defined PULL_RETRIES set "PULL_RETRIES=2"
if not defined PULL_RETRY_SLEEP set "PULL_RETRY_SLEEP=10"
if not defined MAX_CHECKS set "MAX_CHECKS=0"
set "CHECK_COUNT=0"

call :single_instance
if errorlevel 1 exit /b 0

if not exist "%SCRIPT_DIR%worker-update-wait.ps1" (
  echo [%date% %time%] [ERROR] Missing worker-update-wait.ps1
  call :cleanup
  exit /b 1
)

echo [%date% %time%] === Sogni Worker Update Checker started; interval %INTERVAL%s; lifecycle poll %EVENT_POLL_INTERVAL%s ===

:LOOP
call :pull_with_retries
if errorlevel 1 (
  echo [%date% %time%] [WARN] Pull failed after retries. Will try again next interval.
  goto :SLEEP
)

call :workers_need_recreate
if errorlevel 1 (
  echo [%date% %time%] Worker containers already use the desired images
  goto :SLEEP
)

echo [%date% %time%] Worker containers do not match the desired images
echo [%date% %time%] Recreating containers through Docker Compose...
docker compose up -d --pull never --force-recreate >nul 2>&1
if errorlevel 1 (
  echo [%date% %time%] [ERROR] Failed to recreate containers
) else (
  echo [%date% %time%] Containers recreated with the desired images
)

:SLEEP
set /a CHECK_COUNT+=1
if %MAX_CHECKS% GTR 0 if !CHECK_COUNT! GEQ %MAX_CHECKS% (
  echo [%date% %time%] Completed !CHECK_COUNT! configured update check; exiting.
  call :cleanup
  exit /b 0
)
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -ExecutionPolicy Bypass -File "%SCRIPT_DIR%worker-update-wait.ps1" -IntervalSeconds %INTERVAL% -PollIntervalSeconds %EVENT_POLL_INTERVAL%
if not errorlevel 1 echo [%date% %time%] Worker container lifecycle changed; checking for updates immediately
goto :LOOP


REM ------------------------------------------------------------------------------
REM Single-instance guard
REM ------------------------------------------------------------------------------
:single_instance
REM If lock exists and its PID is this exact installer's checker, exit.
REM A reboot can leave stale PID files whose number is later reused by an
REM unrelated process, so PID liveness alone is not ownership proof.
if exist "%LOCK_FILE%" (
  set "LOCKPID="
  set /p LOCKPID=<"%LOCK_FILE%" 2>nul
  if not "!LOCKPID!"=="" (
    call :pid_matches_checker "!LOCKPID!"
    if not errorlevel 1 (
      echo [%date% %time%] Another update checker is already running; pid !LOCKPID!. Exiting.
      exit /b 1
    )
  )
)

REM The verified launcher publishes this cmd.exe PID before the batch begins.
REM Reuse it only when its command line belongs to this exact checker.
set "THISPID="
if exist "%PID_FILE%" set /p THISPID=<"%PID_FILE%"
if defined THISPID (
  call :pid_matches_checker "!THISPID!"
  if errorlevel 1 set "THISPID="
)

REM Preserve direct diagnostic launches as well. Redirect PowerShell output to
REM a file instead of embedding a quoted executable in FOR /F; detached Task
REM Scheduler children do not reliably parse that nested command form.
if not defined THISPID (
  set "PID_CAPTURE=%TEMP%\sogni-update-checker-pid-!RANDOM!.txt"
  "%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -Command "(Get-Process -Id $pid).Parent.Id" > "!PID_CAPTURE!"
  if exist "!PID_CAPTURE!" set /p THISPID=<"!PID_CAPTURE!"
  if exist "!PID_CAPTURE!" del "!PID_CAPTURE!" >nul 2>&1
)

if not defined THISPID (
  echo [%date% %time%] [ERROR] Could not determine update checker PID
  exit /b 1
)

> "%LOCK_FILE%" echo !THISPID!
> "%PID_FILE%"  echo !THISPID!
exit /b 0


:pid_matches_checker
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -ExecutionPolicy Bypass -File "%SCRIPT_DIR%worker-update-wait.ps1" -CheckerPid %~1 -CheckerPath "%SCRIPT_DIR%worker-update-checker.bat"
exit /b %ERRORLEVEL%


:cleanup
del "%LOCK_FILE%" >nul 2>&1
del "%PID_FILE%" >nul 2>&1
exit /b 0


REM ------------------------------------------------------------------------------
REM Determine whether containers are missing, stopped, or pinned to an image ID
REM that differs from the current local ID behind their configured image tag.
REM This catches latest being pulled before this checker runs.
REM ------------------------------------------------------------------------------
:workers_need_recreate
set "CONTAINER_COUNT=0"
set "RUNNING_COUNT=0"
set "NEEDS_RECREATE=0"

for /f "usebackq delims=" %%C in (`docker compose ps --all -q 2^>nul`) do (
  set /a CONTAINER_COUNT+=1
  set "IMAGE_REF="
  set "CONTAINER_IMAGE_ID="
  set "DESIRED_IMAGE_ID="
  for /f "usebackq delims=" %%R in (`docker inspect -f "{{.Config.Image}}" "%%C" 2^>nul`) do set "IMAGE_REF=%%R"
  for /f "usebackq delims=" %%I in (`docker inspect -f "{{.Image}}" "%%C" 2^>nul`) do set "CONTAINER_IMAGE_ID=%%I"
  if defined IMAGE_REF (
    for /f "usebackq delims=" %%D in (`docker image inspect "!IMAGE_REF!" -f "{{.Id}}" 2^>nul`) do set "DESIRED_IMAGE_ID=%%D"
  )
  if not defined IMAGE_REF set "NEEDS_RECREATE=1"
  if not defined CONTAINER_IMAGE_ID set "NEEDS_RECREATE=1"
  if not defined DESIRED_IMAGE_ID set "NEEDS_RECREATE=1"
  if not "!CONTAINER_IMAGE_ID!"=="!DESIRED_IMAGE_ID!" set "NEEDS_RECREATE=1"
)

for /f "usebackq delims=" %%C in (`docker compose ps --status running -q 2^>nul`) do set /a RUNNING_COUNT+=1

if !CONTAINER_COUNT! EQU 0 set "NEEDS_RECREATE=1"
if !RUNNING_COUNT! LSS !CONTAINER_COUNT! set "NEEDS_RECREATE=1"
if "!NEEDS_RECREATE!"=="1" exit /b 0
exit /b 1


REM ------------------------------------------------------------------------------
REM Pull with retries
REM ------------------------------------------------------------------------------
:pull_with_retries
set /a TRY=0

:PULL_TRY
set /a TRY+=1
docker compose pull >nul 2>&1
if not errorlevel 1 exit /b 0

if !TRY! GTR %PULL_RETRIES% exit /b 1

echo [%date% %time%] [WARN] Pull failed; attempt !TRY! of %PULL_RETRIES%. Retrying in %PULL_RETRY_SLEEP%s.
REM timeout.exe returns immediately when this checker is detached with stdin
REM redirected. PowerShell's timer works without an interactive console.
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -Command "Start-Sleep -Seconds %PULL_RETRY_SLEEP%"
goto :PULL_TRY
