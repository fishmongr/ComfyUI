#!/bin/bash
# ==============================================================================
# Sogni Comfy Worker - Start Script (Linux/macOS)
# ==============================================================================
set -e

# ANSI colors
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
BLUE='\033[0;34m'
NC='\033[0m'

log_info() { echo -e "${BLUE}[INFO]${NC} $*"; }
log_success() { echo -e "${GREEN}[SUCCESS]${NC} $*"; }
log_warn() { echo -e "${YELLOW}[WARN]${NC} $*"; }
log_error() { echo -e "${RED}[ERROR]${NC} $*" >&2; }

# Check .env file
if [ ! -f .env ]; then
    log_error ".env file not found. Please run ./worker-install.sh first."
    exit 1
fi

source .env

# Validate credentials
validate_credentials() {
    if [ -z "$API_KEY" ] || [ -z "$NFT_TOKEN_ID" ]; then
        log_error "API_KEY or NFT_TOKEN_ID not set. Please run ./worker-install.sh"
        exit 1
    fi

    log_info "Validating credentials..."

    RESPONSE=$(curl -s -w "%{http_code}" -X POST "https://api.sogni.ai/v1/account/api-key/token" \
        -H "Content-Type: application/json" \
        -d "{\"apiKey\":\"$API_KEY\",\"tokenId\":\"$NFT_TOKEN_ID\"}")

    HTTP_CODE=${RESPONSE: -3}

    if [ "$HTTP_CODE" != "200" ]; then
        log_error "Invalid credentials. Please run ./worker-install.sh to update."
        exit 1
    fi

    log_success "Credentials validated"
}

validate_credentials

# Check for updates
if [ "$1" != "--no-update" ]; then
    log_info "Checking for updates..."

    if PULL_OUTPUT=$(docker compose pull 2>&1); then
        if echo "$PULL_OUTPUT" | grep -q "Downloaded newer image\|Pulled"; then
            log_info "New update available. Restarting with updated images..."
            docker compose down 2>/dev/null || true
            docker compose up -d --force-recreate
        else
            log_info "No updates available. Starting containers..."
            docker compose up -d
        fi
    else
        log_warn "Failed to check for updates. Starting with current images..."
        docker compose up -d
    fi
else
    log_info "Skipping update check..."
    docker compose up -d
fi

if [ $? -ne 0 ]; then
    log_error "Failed to start Sogni Comfy Worker."
    exit 1
fi

log_success "Sogni Comfy Worker started as a background process."
echo ""
log_info "Monitor your worker at: https://nft.sogni.ai/analytics"
log_info "View logs: docker compose logs -f"
log_info "Stop worker: ./worker-stop.sh"
echo ""

# Start background update checker
nohup ./worker-update-checker.sh > update-checker.log 2>&1 &
log_info "Background update checker started"

exit 0


