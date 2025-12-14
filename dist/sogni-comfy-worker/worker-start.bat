@echo off
setlocal enabledelayedexpansion

REM ==============================================================================
REM Sogni Comfy Worker - Start Script (Windows)
REM ==============================================================================

echo.
echo Starting Sogni Comfy Worker...
echo.

REM Check .env file
if not exist ".env" (
    echo [ERROR] .env file not found. Please run worker-install.bat first.
    pause
    exit /b 1
)

REM Load and validate credentials
set "API_KEY="
set "NFT_TOKEN_ID="
for /f "tokens=1,* delims==" %%A in (.env) do (
    if "%%A"=="API_KEY" set "API_KEY=%%B"
    if "%%A"=="NFT_TOKEN_ID" set "NFT_TOKEN_ID=%%B"
)

if "!API_KEY!"=="" (
    echo [ERROR] API_KEY not set. Please run worker-install.bat first.
    pause
    exit /b 1
)

if "!NFT_TOKEN_ID!"=="" (
    echo [ERROR] NFT_TOKEN_ID not set. Please run worker-install.bat first.
    pause
    exit /b 1
)

echo Checking for updates...
docker compose pull

echo Starting containers...
docker compose up -d

if !ERRORLEVEL! neq 0 (
    echo [ERROR] Failed to start Sogni Comfy Worker.
    pause
    exit /b 1
)

echo.
echo ==============================================
echo    Sogni Comfy Worker Started!
echo ==============================================
echo.
echo Monitor your worker at: https://nft.sogni.ai/analytics
echo.
echo View logs: docker compose logs -f
echo Stop worker: Double-click worker-stop.bat
echo.

REM Start background update checker
start /b cmd /c "worker-update-checker.bat > update-checker.log 2>&1"

pause
exit /b 0


