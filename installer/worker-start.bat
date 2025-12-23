@echo off
setlocal enabledelayedexpansion

REM Version: 0.1.27
REM Date: 2025-12-23
REM ==============================================================================
REM Sogni Fast Worker - Start Script (Windows)
REM ==============================================================================
REM Usage: worker-start.bat [--no-update]
REM   --no-update: Skip Docker image update check and start with current images
REM ==============================================================================

set "UPDATE_CHECKER=worker-update-checker.bat"
set "UPDATE_CHECKER_LOG=update-checker.log"
set "UPDATE_CHECKER_PIDFILE=.worker-update-checker.pid"
set "GPU_TEST_IMAGE=nvidia/cuda:12.0.0-base-ubuntu22.04"

call :load_environment
call :validate_credentials
call :check_docker_running
call :check_gpu_passthrough
call :compose_sanity_check
call :start_worker
goto :eof

REM ------------------------------------------------------------------------------
REM Load .env
REM ------------------------------------------------------------------------------
:load_environment
if not exist ".env" (
    echo [ERROR] .env file not found. Please run worker-install first.
    exit /b 1
)

echo Reading from .env file...
for /f "usebackq eol=# delims=" %%L in (".env") do (
    set "LINE=%%L"
    if not "!LINE!"=="" (
        echo !LINE!| findstr /r /c:"=" >nul
        if !errorlevel! equ 0 (
            for /f "tokens=1,* delims==" %%K in ("!LINE!") do (
                if "%%K"=="API_KEY" (
                    set "API_KEY=%%M"
                    if not "!API_KEY!"=="" (
                        set "MASKED_KEY=!API_KEY:~0,8!-****-****-****-************"
                        echo Found API_KEY: !MASKED_KEY!
                    )
                )
                if "%%K"=="NFT_TOKEN_ID" (
                    set "NFT_TOKEN_ID=%%M"
                    if not "!NFT_TOKEN_ID!"=="" echo Found NFT_TOKEN_ID: !NFT_TOKEN_ID!
                )
            )
        )
    )
)
exit /b 0

REM ------------------------------------------------------------------------------
REM Validate credentials
REM - Network errors warn but do not hard-fail (lets worker start if API is transient)
REM - Auth errors force re-entry
REM ------------------------------------------------------------------------------
:validate_credentials
if not defined API_KEY (
    set "API_KEY="
)
if not defined NFT_TOKEN_ID (
    set "NFT_TOKEN_ID="
)

if not "%API_KEY%"=="" (
    REM Use curl with timeout; capture http code robustly without temp parsing tricks
    curl -sS -m 15 -o response_body.txt -w "%%{http_code}" -X POST "https://api.sogni.ai/v1/account/api-key/token" ^
        -H "Content-Type: application/json" ^
        -d "{"""apiKey""":"""%API_KEY%""","""tokenId""":"""%NFT_TOKEN_ID%"""}" > response_code.txt

    set "CURL_CODE=!ERRORLEVEL!"
    set /p HTTP_CODE=<response_code.txt

    del response_code.txt >nul 2>&1
    del response_body.txt >nul 2>&1

    if not "!CURL_CODE!"=="0" (
        echo [WARN] Credential validation request failed (network/timeout). Continuing anyway.
        goto :credentials_ok
    )

    if not "!HTTP_CODE!"=="200" (
        echo [ERROR] Invalid credentials (HTTP !HTTP_CODE!). Please enter new credentials.
        set "API_KEY="
        set "NFT_TOKEN_ID="
    )
)

if "%API_KEY%"=="" (
:credential_input_loop
    echo.
    echo API_KEY or NFT_TOKEN_ID not found/invalid.
    echo Go to https://nft.sogni.ai to mint a Fast Worker NFT and get your API Key.
    echo.
    set /p "API_KEY=Enter your API Key: "
    set /p "NFT_TOKEN_ID=Enter your NFT Token ID: "

    curl -sS -m 15 -o response_body.txt -w "%%{http_code}" -X POST "https://api.sogni.ai/v1/account/api-key/token" ^
        -H "Content-Type: application/json" ^
        -d "{"""apiKey""":"""%API_KEY%""","""tokenId""":"""%NFT_TOKEN_ID%"""}" > response_code.txt

    set "CURL_CODE=!ERRORLEVEL!"
    set /p HTTP_CODE=<response_code.txt

    del response_code.txt >nul 2>&1
    del response_body.txt >nul 2>&1

    if not "!CURL_CODE!"=="0" (
        echo [WARN] Validation request failed (network/timeout). If you are sure the credentials are correct, you can try again.
        goto credential_input_loop
    )

    if not "!HTTP_CODE!"=="200" (
        echo [ERROR] The combination of API Key and NFT Token ID is invalid (HTTP !HTTP_CODE!). Please try again.
        goto credential_input_loop
    )

    REM Rewrite .env without duplicating keys
    type NUL > .env.tmp
    for /f "usebackq eol=# delims=" %%L in (".env") do (
        set "LINE=%%L"
        if not "!LINE!"=="" (
            echo !LINE!| findstr /r /c:"=" >nul
            if !errorlevel! equ 0 (
                for /f "tokens=1,* delims==" %%K in ("!LINE!") do (
                    if /i not "%%K"=="API_KEY" if /i not "%%K"=="NFT_TOKEN_ID" (
                        set "TEMP_KEY=%%K"
                        set "TEMP_VAL=%%M"
                        >>.env.tmp echo !TEMP_KEY!=!TEMP_VAL!
                    )
                )
            )
        )
    )
    echo API_KEY=%API_KEY%>>.env.tmp
    echo NFT_TOKEN_ID=%NFT_TOKEN_ID%>>.env.tmp
    if not exist ".env.tmp" (
        echo [ERROR] Failed writing .env.tmp
        exit /b 1
    )
    move /y .env.tmp .env >nul 2>&1

    echo [SUCCESS] API Key and NFT Token ID saved to .env
)

:credentials_ok
echo [SUCCESS] Credentials OK (or validation skipped due to network error)
exit /b 0

REM ------------------------------------------------------------------------------
REM Ensure Docker is running
REM ------------------------------------------------------------------------------
:check_docker_running
docker info >nul 2>&1
if %ERRORLEVEL% neq 0 (
    echo [ERROR] Docker Desktop is not running.
    echo Please start Docker Desktop and try again.
    exit /b 1
)
exit /b 0

REM ------------------------------------------------------------------------------
REM GPU passthrough check (conservative image to avoid CUDA 12.8 strict gates)
REM ------------------------------------------------------------------------------
:check_gpu_passthrough
where nvidia-smi >nul 2>nul
if %ERRORLEVEL% neq 0 (
    echo [ERROR] nvidia-smi not found. NVIDIA driver not installed or not visible.
    exit /b 1
)

echo Verifying Docker GPU passthrough using %GPU_TEST_IMAGE% ...
docker run --rm --gpus all %GPU_TEST_IMAGE% nvidia-smi >nul 2>&1
if %ERRORLEVEL% neq 0 (
    echo [ERROR] Docker GPU passthrough test failed.
    echo Fix checklist:
    echo   1^) Docker Desktop Settings ^> General: "Use the WSL 2 based engine"
    echo   2^) Docker Desktop Settings ^> Resources ^> WSL Integration: enable for your distro
    echo   3^) Confirm WSL2: run "wsl -l -v" and ensure Version is 2
    echo   4^) Update NVIDIA driver (supports WSL GPU compute) and reboot
    echo   5^) Restart Docker Desktop
    echo.
    where wsl >nul 2>nul
    if %ERRORLEVEL% equ 0 (
        echo WSL distros:
        wsl -l -v
    )
    exit /b 1
)
echo [SUCCESS] Docker GPU passthrough OK
exit /b 0

REM ------------------------------------------------------------------------------
REM docker compose sanity check
REM ------------------------------------------------------------------------------
:compose_sanity_check
docker compose config >nul 2>&1
if %ERRORLEVEL% neq 0 (
    echo [ERROR] docker-compose.yaml appears invalid or missing.
    echo Run: docker compose config
    exit /b 1
)
exit /b 0

REM ------------------------------------------------------------------------------
REM Start worker
REM ------------------------------------------------------------------------------
:start_worker
echo.
echo Starting Sogni Worker...
echo.

if "%1"=="--no-update" (
    echo Skipping update check as requested...
    docker compose up -d
    if %ERRORLEVEL% neq 0 (
        echo [ERROR] Failed to start containers.
        exit /b 1
    )
    goto :post_start
)

echo Checking for updates...
echo [%time%] Starting Docker image pull...
docker compose pull
set "PULL_RESULT=%ERRORLEVEL%"

echo [%time%] Docker pull completed with exit code %PULL_RESULT%.
if %PULL_RESULT% neq 0 (
    echo [WARN] Failed to check for updates. Starting with current images...
)

docker compose up -d
if %ERRORLEVEL% neq 0 (
    echo [ERROR] Failed to start containers.
    exit /b 1
)

:post_start
echo.
echo ==============================================
echo    Worker Started!
echo ==============================================
echo.
echo Monitor your worker at: https://dashboard.sogni.ai/fast-workers
echo View logs: worker-debug.bat
echo Stop worker: Double-click worker-stop.bat
echo.

call :start_update_checker

exit /b 0

REM ------------------------------------------------------------------------------
REM Start update checker (avoid duplicates)
REM ------------------------------------------------------------------------------
:start_update_checker
if not exist "%UPDATE_CHECKER%" (
    echo [INFO] No update checker found at %UPDATE_CHECKER% (skipping).
    exit /b 0
)

REM If pidfile exists and process is alive, don't start another
if exist "%UPDATE_CHECKER_PIDFILE%" (
    set /p "PID="<"%UPDATE_CHECKER_PIDFILE%"
    if not "!PID!"=="" (
        tasklist /FI "PID eq !PID!" 2>nul | findstr /I "!PID!" >nul
        if !ERRORLEVEL! equ 0 (
            echo [INFO] Background update checker already running (pid !PID!).
            exit /b 0
        )
    )
)

echo [INFO] Starting background update checker...
start "" /b cmd /c "%UPDATE_CHECKER% >> %UPDATE_CHECKER_LOG% 2>&1"

REM Best-effort: capture most recent cmd.exe pid that launched (not perfect, but prevents many dupes)
for /f "tokens=2 delims=," %%P in ('tasklist /FI "IMAGENAME eq cmd.exe" /FO CSV /NH') do (
    if not defined LASTCMDPID set "LASTCMDPID=%%~P"
)
if defined LASTCMDPID (
    echo !LASTCMDPID! > "%UPDATE_CHECKER_PIDFILE%"
    echo [INFO] Update checker started (pid !LASTCMDPID!)
) else (
    echo [INFO] Update checker started
)

exit /b 0