@echo off
setlocal enabledelayedexpansion

REM ==============================================================================
REM Sogni Comfy Worker - Start Script (Windows)
REM ==============================================================================
REM Usage: worker-start.bat [--no-update]
REM   --no-update: Skip Docker image update check and start with current images
REM ==============================================================================

REM Function to check API_KEY and NFT_TOKEN_ID
call :load_environment
call :validate_credentials
goto :start

:load_environment
if not exist ".env" (
    type NUL > .env
)

echo Reading from .env file...
for /f "tokens=1,* delims==" %%A in (.env) do (
    if "%%A"=="API_KEY" (
        set "API_KEY=%%B"
        echo Found API_KEY: !API_KEY!
    )
    if "%%A"=="NFT_TOKEN_ID" (
        set "NFT_TOKEN_ID=%%B"
        echo Found NFT_TOKEN_ID: !NFT_TOKEN_ID!
    )
)
goto :eof

:validate_credentials
if not "%API_KEY%"=="" (
    curl -s -w "%%{http_code}" -X POST "https://api.sogni.ai/v1/account/api-key/token" ^
        -H "Content-Type: application/json" ^
        -d "{"""apiKey""":"""%API_KEY%""","""tokenId""":"""%NFT_TOKEN_ID%"""}" > response.txt

    set /p RESPONSE=<response.txt
    set HTTP_CODE=!RESPONSE:~-3!
    set RESPONSE_BODY=!RESPONSE:~0,-3!
    del response.txt

    if not "!HTTP_CODE!"=="200" (
        echo Invalid credentials detected. Please enter new credentials.
        set "API_KEY="
        set "NFT_TOKEN_ID="
    )
)

if "%API_KEY%"=="" (
    :credential_input_loop
    echo API_KEY or NFT_TOKEN_ID not found in .env file.
    echo Please go to https://nft.sogni.ai to mint a Fast Worker NFT to authenticate the worker.
    echo Once you have minted the NFT, enter the API Key from your selected NFT.
    set /p "API_KEY=Enter your API Key: "
    set /p "NFT_TOKEN_ID=Enter your NFT Token ID: "

    (
    echo {
    echo   "apiKey": "!API_KEY!",
    echo   "tokenId": "!NFT_TOKEN_ID!"
    echo }
    ) > payload.json

    curl -s -w "%%{http_code}" -X POST "https://api.sogni.ai/v1/account/api-key/token" ^
        -H "Content-Type: application/json" ^
        -d @payload.json > response.txt

    set /p RESPONSE=<response.txt
    set HTTP_CODE=!RESPONSE:~-3!
    set RESPONSE_BODY=!RESPONSE:~0,-3!

    if not "!HTTP_CODE!"=="200" (
        del response.txt >nul 2>&1
        del payload.json >nul 2>&1
        echo The combination of API Key and NFT Token ID is invalid. Please try again.
        goto credential_input_loop
    )
    del response.txt >nul 2>&1
    del payload.json >nul 2>&1

    REM Create new .env with existing non-credential settings and new credentials
    type NUL > .env.tmp
    for /f "tokens=1,* delims==" %%A in (.env) do (
        if not "%%A"=="API_KEY" if not "%%A"=="NFT_TOKEN_ID" (
            echo %%A=%%B>>.env.tmp
        )
    )
    echo API_KEY=!API_KEY!>>.env.tmp
    echo NFT_TOKEN_ID=!NFT_TOKEN_ID!>>.env.tmp
    move /y .env.tmp .env > nul

    echo API Key and NFT Token ID saved to .env file.
    echo Validation successful! Continuing to start worker as a background process...
    pause
)
goto :eof

:start
echo.
echo Starting Sogni Comfy Worker...
echo.

REM Check for updates before starting (can be skipped with --no-update parameter)
if "%1"=="--no-update" (
    echo Skipping update check as requested...
    echo Starting containers with current images...
    docker compose up -d
    goto skip_update_check
)

echo Checking for updates...
echo.

REM Run docker compose pull - this may take several minutes for large images
echo [%time%] Starting Docker image pull...
echo This may take several minutes depending on your internet connection and image size...
echo.

REM Run docker compose pull (no timeout for now - Docker handles its own timeouts)
docker compose pull > pull_output.txt 2>&1
set PULL_RESULT=%errorlevel%
echo [%time%] Docker pull completed with exit code %PULL_RESULT%.
if %PULL_RESULT% neq 0 (
    echo Warning: Failed to check for updates. Continuing with current images.
    echo Error details:
    type pull_output.txt
    del pull_output.txt >nul 2>&1
    echo.
    echo Starting containers with current images...
    docker compose up -d
) else (
    findstr /c:"Downloaded newer image" /c:"Pulled" pull_output.txt >nul
    if !errorlevel! equ 0 (
        echo.
        echo New update available. Stopping existing containers...
        docker compose down >nul 2>&1
        echo Starting with updated images...
        docker compose up -d --force-recreate
    ) else (
        echo.
        echo No updates available. Starting containers...
        docker compose up -d
    )
    del pull_output.txt >nul 2>&1
)

:skip_update_check
if %errorlevel% neq 0 (
    echo An error occurred while starting Sogni Comfy Worker.
    pause
    exit /b 1
)

echo.
echo ==============================================
echo    Sogni Comfy Worker Started!
echo ==============================================
echo.
echo Monitor your worker at: https://nft.sogni.ai/analytics
echo View logs: docker compose logs -f
echo Stop worker: Double-click worker-stop.bat
echo.

REM Start the update checker in background
start /b cmd /c "worker-update-checker.bat > update-checker.log 2>&1"

pause
exit /b 0

