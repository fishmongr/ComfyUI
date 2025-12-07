#!/bin/bash
# ==============================================================================
# Sogni Comfy Worker Installer (Linux/macOS)
# ==============================================================================
# Installs and configures the Sogni Comfy Worker for Wan 2.2 video generation.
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

# ==============================================================================
# System Requirements Check
# ==============================================================================
check_system_requirements() {
    log_info "Checking system requirements..."

    # Check for NVIDIA GPU
    if ! command -v nvidia-smi &> /dev/null; then
        log_error "NVIDIA drivers not found. Please install NVIDIA drivers and try again."
        log_error "This worker requires an NVIDIA GPU."
        exit 1
    fi

    GPU_MODEL=$(nvidia-smi --query-gpu=gpu_name --format=csv,noheader 2>/dev/null || echo "UNKNOWN")
    log_info "Detected GPU: $GPU_MODEL"

    # Validate GPU model
    if [[ "$GPU_MODEL" != *"RTX 4090"* ]] && \
       [[ "$GPU_MODEL" != *"RTX 5090"* ]] && \
       [[ "$GPU_MODEL" != *"RTX 5080"* ]] && \
       [[ "$GPU_MODEL" != *"RTX 4080"* ]] && \
       [[ "$GPU_MODEL" != *"RTX 4070 Ti Super"* ]] && \
       [[ "$GPU_MODEL" != *"RTX 5070 Ti"* ]] && \
       [[ "$GPU_MODEL" != *"RTX 3090"* ]] && \
       [[ "$GPU_MODEL" != *"RTX 6000 Ada"* ]] && \
       [[ "$GPU_MODEL" != *"RTX A6000"* ]] && \
       [[ "$GPU_MODEL" != *"RTX Pro 6000"* ]] && \
       [[ "$GPU_MODEL" != *"L40S"* ]] && \
       [[ "$GPU_MODEL" != *"H100"* ]] && \
       [[ "$GPU_MODEL" != *"H200"* ]] && \
       [[ "$GPU_MODEL" != *"B100"* ]] && \
       [[ "$GPU_MODEL" != *"B200"* ]] && \
       [[ "$GPU_MODEL" != *"A100"* ]]; then
        log_warn "GPU may not be fully supported: $GPU_MODEL"
        log_warn "Recommended GPUs: RTX 4090, RTX 5090, H100, A100"
        read -p "Continue anyway? (Y/N): " CONTINUE
        if [[ ! "$CONTINUE" =~ ^[Yy]$ ]]; then
            exit 1
        fi
    fi

    # Check RAM (video generation requires significant memory)
    if [[ "$(uname)" == "Darwin" ]]; then
        TOTAL_RAM=$(($(sysctl -n hw.memsize) / 1024 / 1024 / 1024))
    else
        TOTAL_RAM=$(free -g | awk '/^Mem:/{print $2}')
    fi

    log_info "Detected RAM: ${TOTAL_RAM}GB"

    if [ "$TOTAL_RAM" -lt 40 ]; then
        log_error "Sogni Comfy Worker requires at least 40GB of RAM for video generation."
        log_error "Detected RAM: ${TOTAL_RAM}GB"
        exit 1
    fi

    # Check disk space (video models are large)
    if [[ "$(uname)" == "Darwin" ]]; then
        FREE_DISK_GB=$(df -g . | tail -1 | awk '{print $4}')
    else
        FREE_DISK_GB=$(df -BG . | tail -1 | awk '{print $4}' | sed 's/G//')
    fi

    log_info "Detected free disk space: ${FREE_DISK_GB}GB"

    if [ "$FREE_DISK_GB" -lt 100 ]; then
        log_warn "Sogni Comfy Worker recommends at least 100GB of free disk space for video models."
        log_warn "Detected free disk space: ${FREE_DISK_GB}GB"
        read -p "Continue anyway? (Y/N): " CONTINUE
        if [[ ! "$CONTINUE" =~ ^[Yy]$ ]]; then
            exit 1
        fi
    fi

    log_success "System requirements check passed"
}

# ==============================================================================
# Docker Check
# ==============================================================================
check_docker() {
    log_info "Checking Docker installation..."

    if ! command -v docker &> /dev/null; then
        log_error "Docker is not installed."
        log_error "Please install Docker Engine: https://docs.docker.com/engine/install/"
        exit 1
    fi

    # Check if Docker daemon is running
    if ! docker info &>/dev/null; then
        log_error "Docker Engine is not running."
        if [[ "$(uname)" == "Darwin" ]]; then
            log_error "Please start Docker Desktop."
        else
            log_info "Attempting to start Docker..."
            sudo systemctl start docker
            sleep 5
            if ! docker info &>/dev/null; then
                log_error "Failed to start Docker. Please check Docker service."
                exit 1
            fi
        fi
    fi

    # Check for NVIDIA Container Toolkit
    if ! docker run --rm --gpus all nvidia/cuda:12.8.0-base-ubuntu22.04 nvidia-smi &>/dev/null 2>&1; then
        log_error "NVIDIA Container Toolkit not properly configured."
        log_error "Please install: https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/install-guide.html"
        exit 1
    fi

    log_success "Docker is properly configured with GPU support"
}

# ==============================================================================
# Configure Worker
# ==============================================================================
configure_worker() {
    log_info "Configuring Sogni Comfy Worker..."

    # Create .env file if not exists
    if [ ! -f .env ]; then
        touch .env
    fi

    # Source existing .env
    source .env 2>/dev/null || true

    # Prompt for API credentials if not set
    if [ -z "$API_KEY" ] || [ -z "$NFT_TOKEN_ID" ]; then
        log_info ""
        log_info "API credentials required for worker authentication."
        log_info "Get your credentials at: https://nft.sogni.ai"
        log_info ""

        read -p "Enter your API Key: " API_KEY
        read -p "Enter your NFT Token ID: " NFT_TOKEN_ID

        # Validate credentials
        RESPONSE=$(curl -s -w "%{http_code}" -X POST "https://api.sogni.ai/v1/account/api-key/token" \
            -H "Content-Type: application/json" \
            -d "{\"apiKey\":\"$API_KEY\",\"tokenId\":\"$NFT_TOKEN_ID\"}")

        HTTP_CODE=${RESPONSE: -3}

        if [ "$HTTP_CODE" != "200" ]; then
            log_error "Invalid API Key or NFT Token ID. Please check your credentials."
            exit 1
        fi

        log_success "Credentials validated successfully"
    fi

    # Write/update .env file
    TEMP_ENV=$(mktemp)
    if [ -f .env ]; then
        grep -v "^API_KEY=\|^NFT_TOKEN_ID=\|^SOGNI_ENV=" .env > "$TEMP_ENV" 2>/dev/null || true
    fi
    echo "API_KEY=$API_KEY" >> "$TEMP_ENV"
    echo "NFT_TOKEN_ID=$NFT_TOKEN_ID" >> "$TEMP_ENV"
    echo "SOGNI_ENV=production" >> "$TEMP_ENV"
    mv "$TEMP_ENV" .env

    log_success "Configuration saved to .env"
}

# ==============================================================================
# Setup Auto-Start
# ==============================================================================
setup_autostart() {
    echo ""
    log_info "Docker can be configured to start automatically with the system."
    read -p "Enable Docker auto-start on boot? (Y/N): " ENABLE_DOCKER_STARTUP

    if [[ "$ENABLE_DOCKER_STARTUP" =~ ^[Yy]$ ]]; then
        if [[ "$(uname)" != "Darwin" ]]; then
            log_info "Enabling Docker to start on boot..."
            sudo systemctl enable docker
            log_success "Docker will start automatically on boot"
        else
            log_info "On macOS, enable auto-start in Docker Desktop preferences."
        fi
    fi

    echo ""
    read -p "Disable system sleep mode while worker runs? (Y/N): " DISABLE_SLEEP

    if [[ "$DISABLE_SLEEP" =~ ^[Yy]$ ]]; then
        if [[ "$(uname)" != "Darwin" ]]; then
            log_info "Disabling sleep mode..."
            sudo systemctl mask sleep.target suspend.target hibernate.target hybrid-sleep.target
            log_success "Sleep modes disabled. Re-enable with:"
            log_info "sudo systemctl unmask sleep.target suspend.target hibernate.target hybrid-sleep.target"
        else
            log_info "On macOS, disable sleep in System Preferences > Energy Saver"
        fi
    fi
}

# ==============================================================================
# Main
# ==============================================================================
main() {
    echo ""
    echo "=============================================="
    echo "   Sogni Comfy Worker Installer"
    echo "   Wan 2.2 Video Generation"
    echo "=============================================="
    echo ""

    check_system_requirements
    check_docker
    configure_worker
    setup_autostart

    echo ""
    log_success "=============================================="
    log_success "   Installation Complete!"
    log_success "=============================================="
    echo ""
    log_info "To START: Run ./worker-start.sh"
    log_info "To STOP:  Run ./worker-stop.sh"
    log_info "To DEBUG: Run ./worker-debug.sh"
    echo ""
    log_info "Monitor your worker at: https://nft.sogni.ai/analytics"
    echo ""
}

main "$@"


