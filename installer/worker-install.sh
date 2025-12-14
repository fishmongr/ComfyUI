#!/bin/bash
# ==============================================================================
# Sogni Fast Worker Installer (Linux/macOS)
# ==============================================================================
# Installs and configures Sogni Fast Worker for AI generation.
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

    if [ "$TOTAL_RAM" -lt 16 ]; then
        log_warn "All Sogni Fast Workers require at least 16GB of RAM for image generation."
        log_warn "Video generation (Comfy Worker) requires at least 40GB of RAM."
        log_warn "Detected RAM: ${TOTAL_RAM}GB"
        read -p "Continue anyway? (Y/N): " CONTINUE
        if [[ ! "$CONTINUE" =~ ^[Yy]$ ]]; then
            exit 1
        fi
    fi

    # Check disk space (video models are large)
    if [[ "$(uname)" == "Darwin" ]]; then
        FREE_DISK_GB=$(df -g . | tail -1 | awk '{print $4}')
    else
        FREE_DISK_GB=$(df -BG . | tail -1 | awk '{print $4}' | sed 's/G//')
    fi

    log_info "Detected free disk space: ${FREE_DISK_GB}GB"

    if [ "$FREE_DISK_GB" -lt 30 ]; then
        log_warn "Sogni Fast Worker recommends at least 30GB of free disk space."
        log_warn "Comfy Worker requires 100-200GB for video models."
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
# Select Worker Type
# ==============================================================================
select_worker_type() {
    log_info ""
    log_info "Select the type of worker you want to install:"
    log_info ""
    log_info "1) Sogni Comfy Worker (18.93GB image)"
    log_info "   - Wan 2.2 video generation (T2V, I2V, S2V, Animation)"
    log_info "   - Flux.2 [dev], Z-image Turbo, Qwen Image Edit Plus 2509 with more open source models on the way"
    log_info "   - 100-200GB models auto-download"
    log_info "   - * Requires 24GB Vram for some video, 34GB for most video, 40GB for all video"
    log_info ""
    log_info "2) Sogni Flux Worker (17.29GB image)"
    log_info "   - Flux Schnell, Flux.1 Krea, and Chroma image generation models"
    log_info "   - Fast setup, minimal disk space"
    log_info "   - Requires 16GB+ VRAM"
    log_info ""
    log_info "3) Sogni Stable Diffusion Worker (16.45GB image)"
    log_info "   - 95+ SD models + Controlnets"
    log_info "   - Maximum model variety"
    log_info "   - Requires 16GB+ VRAM"
    log_info ""
    read -p "Enter your choice (1, 2, or 3): " WORKER_CHOICE

    case "$WORKER_CHOICE" in
        1)
            WORKER_IMAGE="sogni/comfy-worker:latest"
            WORKER_NAME="Comfy Worker"
            ;;
        2)
            WORKER_IMAGE="sogni/sogni-flux-worker:latest"
            WORKER_NAME="Flux Worker"
            ;;
        3)
            WORKER_IMAGE="sogni/sogni-stable-diffusion-worker:latest"
            WORKER_NAME="Stable Diffusion Worker"
            
            # For Stable Diffusion Worker, handle .env configuration for model settings
            if [ ! -f .env ]; then
                touch .env
            fi
            
            # Read existing .env, excluding lines we'll update
            TEMP_ENV=$(mktemp)
            if [ -f .env ]; then
                grep -v "^MAX_MODEL_FOLDER_SIZE_GB=\|^AUTO_DOWNLOAD_TO_MIN_MODEL_COUNT=" .env > "$TEMP_ENV" 2>/dev/null || true
            fi
            
            # Add default values
            echo "MAX_MODEL_FOLDER_SIZE_GB=999" >> "$TEMP_ENV"
            echo "AUTO_DOWNLOAD_TO_MIN_MODEL_COUNT=9999" >> "$TEMP_ENV"
            
            log_info ""
            log_info "Current environment variables for Stable Diffusion Worker:"
            log_info "MAX_MODEL_FOLDER_SIZE_GB=999"
            log_info "AUTO_DOWNLOAD_TO_MIN_MODEL_COUNT=9999"
            read -p "Do you want to change these values? (Y/N): " CHANGE_ENV_VARS
            
            if [[ "$CHANGE_ENV_VARS" =~ ^[Yy]$ ]]; then
                read -p "Enter MAX_MODEL_FOLDER_SIZE_GB (default 999): " MAX_MODEL_SIZE
                read -p "Enter AUTO_DOWNLOAD_TO_MIN_MODEL_COUNT (default 9999): " AUTO_DOWNLOAD_COUNT
                
                # Use defaults if empty
                MAX_MODEL_SIZE=${MAX_MODEL_SIZE:-999}
                AUTO_DOWNLOAD_COUNT=${AUTO_DOWNLOAD_COUNT:-9999}
                
                # Update temp file
                TEMP_ENV2=$(mktemp)
                if [ -f .env ]; then
                    grep -v "^MAX_MODEL_FOLDER_SIZE_GB=\|^AUTO_DOWNLOAD_TO_MIN_MODEL_COUNT=" .env > "$TEMP_ENV2" 2>/dev/null || true
                fi
                echo "MAX_MODEL_FOLDER_SIZE_GB=$MAX_MODEL_SIZE" >> "$TEMP_ENV2"
                echo "AUTO_DOWNLOAD_TO_MIN_MODEL_COUNT=$AUTO_DOWNLOAD_COUNT" >> "$TEMP_ENV2"
                mv "$TEMP_ENV2" "$TEMP_ENV"
            fi
            
            mv "$TEMP_ENV" .env
            ;;
        *)
            log_error "Invalid choice. Please run the installer again and select 1, 2, or 3."
            exit 1
            ;;
    esac

    # Update docker-compose.yaml with selected worker image
    if [ -f "docker-compose.yaml" ]; then
        sed -i.bak "s|image: sogni/.*:latest|image: $WORKER_IMAGE|" docker-compose.yaml
        rm -f docker-compose.yaml.bak
        log_success "Updated docker-compose.yaml with $WORKER_NAME"
    else
        log_error "docker-compose.yaml not found!"
        exit 1
    fi

    log_info ""
    log_success "Selected $WORKER_NAME"
}

# ==============================================================================
# Configure Worker
# ==============================================================================
configure_worker() {
    log_info "Configuring Sogni Fast Worker..."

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
    echo "   Sogni Fast Worker Installer"
    echo "=============================================="
    echo ""

    check_system_requirements
    check_docker
    select_worker_type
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


