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
if not defined MANAGED_UPGRADE_HOST_TTL set "MANAGED_UPGRADE_HOST_TTL=15"
if not defined MANAGED_UPGRADE_MESSAGE_TTL set "MANAGED_UPGRADE_MESSAGE_TTL=3600"
if not defined MANAGED_UPGRADE_DRAIN_TIMEOUT set "MANAGED_UPGRADE_DRAIN_TIMEOUT=3540"
if not defined MANAGED_UPGRADE_POLL_INTERVAL set "MANAGED_UPGRADE_POLL_INTERVAL=2"

call :single_instance
if errorlevel 1 exit /b 0

if not exist "%SCRIPT_DIR%worker-update-controller.ps1" (
  echo [%date% %time%] [ERROR] Missing worker-update-controller.ps1
  call :cleanup
  exit /b 1
)

"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "%SCRIPT_DIR%worker-update-controller.ps1" -InstallerDir "%SCRIPT_DIR%." -CheckerPid !THISPID! -IntervalSeconds %INTERVAL% -PollIntervalSeconds %EVENT_POLL_INTERVAL% -PullRetries %PULL_RETRIES% -PullRetrySleepSeconds %PULL_RETRY_SLEEP% -MaxChecks %MAX_CHECKS% -HostTtlSeconds %MANAGED_UPGRADE_HOST_TTL% -MessageTtlSeconds %MANAGED_UPGRADE_MESSAGE_TTL% -DrainTimeoutSeconds %MANAGED_UPGRADE_DRAIN_TIMEOUT% -DrainPollSeconds %MANAGED_UPGRADE_POLL_INTERVAL%
set "CONTROLLER_RESULT=%ERRORLEVEL%"
call :cleanup
exit /b %CONTROLLER_RESULT%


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
set "RECORDED_PID="
if exist "%LOCK_FILE%" set /p RECORDED_PID=<"%LOCK_FILE%"
if "!RECORDED_PID!"=="!THISPID!" del "%LOCK_FILE%" >nul 2>&1
set "RECORDED_PID="
if exist "%PID_FILE%" set /p RECORDED_PID=<"%PID_FILE%"
if "!RECORDED_PID!"=="!THISPID!" del "%PID_FILE%" >nul 2>&1
exit /b 0
