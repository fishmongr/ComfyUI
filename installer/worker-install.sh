#!/bin/bash
# ==============================================================================
# Sogni Fast Worker Installer (Linux/macOS)
# ==============================================================================
# Installs and configures Sogni Fast Worker for AI generation.
# ==============================================================================

set -Eeuo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

# shellcheck source=worker-compose.sh
source "$SCRIPT_DIR/worker-compose.sh"

SKIP_UPDATE_CHECK=false
ASSUME_YES=false
DRY_RUN=false
for arg in "$@"; do
  case "$arg" in
    --skip-update-check)
      SKIP_UPDATE_CHECK=true
      ;;
    --yes)
      ASSUME_YES=true
      SKIP_UPDATE_CHECK=true
      ;;
    --dry-run)
      DRY_RUN=true
      SKIP_UPDATE_CHECK=true
      ;;
    *)
      echo "[ERROR] Unknown option: $arg" >&2
      exit 1
      ;;
  esac
done

# ------------------------------------------------------------------------------
# Check for installer updates (unless --skip-update-check is passed)
# ------------------------------------------------------------------------------
if [ "$SKIP_UPDATE_CHECK" = false ]; then
  if [ -f "$SCRIPT_DIR/check-installer-update.sh" ]; then
    set +e
    bash "$SCRIPT_DIR/check-installer-update.sh"
    UPDATE_EXIT_CODE=$?
    set -e
    if [ $UPDATE_EXIT_CODE -eq 2 ]; then
      exit 0
    fi
    if [ $UPDATE_EXIT_CODE -ne 0 ]; then
      echo "[ERROR] Installer update check failed (exit $UPDATE_EXIT_CODE). Installation aborted." >&2
      exit "$UPDATE_EXIT_CODE"
    fi
  fi
fi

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
# Detect WSL / WSL2
# ==============================================================================
is_wsl() {
    [[ -f /proc/version ]] && grep -qi microsoft /proc/version && return 0
    [[ -f /proc/sys/kernel/osrelease ]] && grep -qi microsoft /proc/sys/kernel/osrelease && return 0
    return 1
}

is_wsl2() {
    [[ -f /proc/sys/kernel/osrelease ]] && grep -qiE 'wsl2|microsoft-standard-WSL2' /proc/sys/kernel/osrelease
}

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
        if [ "$DRY_RUN" = true ] || [ "$ASSUME_YES" = true ]; then
            log_warn "Continuing read-only validation because --dry-run/--yes was supplied."
        else
            read -p "Continue anyway? (Y/N): " CONTINUE
            if [[ ! "$CONTINUE" =~ ^[Yy]$ ]]; then
                exit 1
            fi
        fi
    fi

    # Check RAM
    if [[ "$(uname)" == "Darwin" ]]; then
        TOTAL_RAM=$(($(sysctl -n hw.memsize) / 1024 / 1024 / 1024))
    else
        TOTAL_RAM=$(free -g | awk '/^Mem:/{print $2}')
    fi

    log_info "Detected RAM: ${TOTAL_RAM}GB"

    if [ "$TOTAL_RAM" -lt 16 ]; then
        log_warn "Recommended minimum RAM is 16GB for image generation."
        log_warn "Comfy Worker video generation typically needs 40GB+."
        if [ "$DRY_RUN" = true ] || [ "$ASSUME_YES" = true ]; then
            log_warn "Continuing read-only validation because --dry-run/--yes was supplied."
        else
            read -p "Continue anyway? (Y/N): " CONTINUE
            if [[ ! "$CONTINUE" =~ ^[Yy]$ ]]; then
                exit 1
            fi
        fi
    fi

    # Check disk space
    if [[ "$(uname)" == "Darwin" ]]; then
        FREE_DISK_GB=$(df -g . | tail -1 | awk '{print $4}')
    else
        FREE_DISK_GB=$(df -BG . | tail -1 | awk '{print $4}' | sed 's/G//')
    fi

    log_info "Detected free disk space: ${FREE_DISK_GB}GB"

    if [ "$FREE_DISK_GB" -lt 30 ]; then
        log_warn "Sogni Fast Worker recommends at least 30GB of free disk space."
        log_warn "Comfy Worker requires 100-200GB for video models."
        if [ "$DRY_RUN" = true ] || [ "$ASSUME_YES" = true ]; then
            log_warn "Continuing read-only validation because --dry-run/--yes was supplied."
        else
            read -p "Continue anyway? (Y/N): " CONTINUE
            if [[ ! "$CONTINUE" =~ ^[Yy]$ ]]; then
                exit 1
            fi
        fi
    fi

    log_success "System requirements check passed"
}

# ==============================================================================
# Docker Check + GPU Passthrough Check + Rootless Docker Detection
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
            exit 1
        else
            log_info "Attempting to start Docker..."
            sudo systemctl start docker >/dev/null 2>&1 || true
            sleep 3
            if ! docker info &>/dev/null; then
                log_error "Failed to start Docker. Please check Docker service."
                exit 1
            fi
        fi
    fi

    # Detect rootless Docker
    DOCKER_ROOTLESS=false
    if docker info 2>/dev/null | grep -q "rootless"; then
        DOCKER_ROOTLESS=true
        log_info "Detected rootless Docker installation"
    fi

    log_info "Checking NVIDIA Container Toolkit configuration..."

    # Detect WSL environment
    WSL_ENV=false
    if is_wsl; then
        WSL_ENV=true
        if is_wsl2; then
            log_info "Detected WSL2 environment"
        else
            log_info "Detected WSL environment (likely WSL1)"
        fi
    fi

    # Check if nvidia-container-toolkit is installed (best-effort)
    TOOLKIT_INSTALLED=false
    if command -v nvidia-ctk &> /dev/null; then
        TOOLKIT_INSTALLED=true
        log_info "NVIDIA Container Toolkit package detected (nvidia-ctk)"
    elif command -v dpkg &> /dev/null && dpkg -l 2>/dev/null | grep -q nvidia-container-toolkit; then
        TOOLKIT_INSTALLED=true
        log_info "NVIDIA Container Toolkit package detected (dpkg)"
    elif command -v rpm &> /dev/null && rpm -qa 2>/dev/null | grep -q nvidia-container-toolkit; then
        TOOLKIT_INSTALLED=true
        log_info "NVIDIA Container Toolkit package detected (rpm)"
    fi

    # Check A: GPU passthrough works in Docker (authoritative)
    log_info ""
    log_info "Check A: Verifying GPU passthrough works in Docker..."

    TEST_IMAGE="nvidia/cuda:12.0.0-base-ubuntu22.04"

    set +e
    GPU_TEST_OUTPUT=$(docker run --rm --gpus all "$TEST_IMAGE" nvidia-smi 2>&1)
    GPU_TEST_EXIT_CODE=$?
    set -e

    if [ $GPU_TEST_EXIT_CODE -eq 0 ]; then
        log_success "GPU passthrough test passed (Docker can access GPU)"
        log_success "Docker + GPU passthrough checks passed"
        return 0
    fi

    log_error "GPU passthrough test failed using: $TEST_IMAGE"
    log_error "Error output:"
    echo "$GPU_TEST_OUTPUT" | while IFS= read -r line; do
        log_error "  $line"
    done

    log_error ""
    log_error "GPU passthrough test failed. NVIDIA Container Toolkit may not be properly configured."

    if [ "$TOOLKIT_INSTALLED" = false ]; then
        log_error "NVIDIA Container Toolkit is not installed."
        log_error "Please install: https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/install-guide.html"
        exit 1
    fi

    if [ "$WSL_ENV" = true ]; then
        log_error "WSL detected. Docker is typically managed by Docker Desktop on Windows."
        log_error "Fix checklist:"
        log_error "  1) Ensure Docker Desktop has WSL integration enabled for this distro"
        log_error "  2) Ensure NVIDIA drivers for WSL are installed on Windows"
        log_error "  3) Restart Docker Desktop"
        exit 1
    fi

    if command -v nvidia-ctk &> /dev/null; then
        log_error "Toolkit appears installed. Docker GPU hook/runtime may not be configured."
        log_error "Recommended fix:"
        log_error "  sudo nvidia-ctk runtime configure --runtime=docker"
        log_error "  sudo systemctl restart docker"
        log_error ""
        read -p "Would you like to configure it now? (requires sudo) (Y/N): " CONFIGURE_NOW
        if [[ "$CONFIGURE_NOW" =~ ^[Yy]$ ]]; then
            log_info "Configuring NVIDIA runtime/hook for Docker..."
            sudo nvidia-ctk runtime configure --runtime=docker

            log_info "Restarting Docker daemon..."
            if command -v systemctl >/dev/null 2>&1; then
                sudo systemctl restart docker
            elif command -v service >/dev/null 2>&1; then
                sudo service docker restart
            else
                log_warn "Could not auto-restart Docker. Please restart it manually, then re-run the installer."
                exit 1
            fi

            sleep 3

            set +e
            GPU_TEST_OUTPUT2=$(docker run --rm --gpus all "$TEST_IMAGE" nvidia-smi 2>&1)
            GPU_TEST_EXIT_CODE2=$?
            set -e

            if [ $GPU_TEST_EXIT_CODE2 -eq 0 ]; then
                log_success "GPU passthrough test passed after configuration"
                log_success "Docker + GPU passthrough checks passed"
                return 0
            fi

            log_error "GPU passthrough test still failing after configuration:"
            echo "$GPU_TEST_OUTPUT2" | while IFS= read -r line; do
                log_error "  $line"
            done
            exit 1
        fi
        exit 1
    fi

    log_error "Toolkit appears installed, but nvidia-ctk is not in PATH."
    log_error "Try restarting Docker, then verify:"
    log_error "  docker run --rm --gpus all $TEST_IMAGE nvidia-smi"
    exit 1
}

check_existing_docker() {
    log_info "Checking Docker access for the existing installation..."
    if ! command -v docker &> /dev/null; then
        log_error "Docker is not installed or not available in PATH."
        exit 1
    fi
    if ! docker info &>/dev/null; then
        log_error "Docker is not running. Existing workers and configuration were left unchanged."
        exit 1
    fi
    log_success "Docker is available"
}

# ==============================================================================
# Check and Expand Subordinate ID Ranges (Rootless Docker)
# ==============================================================================
check_and_expand_subuid_subgid() {
    if [ "$DOCKER_ROOTLESS" != true ]; then
        return 0
    fi

    log_info ""
    log_info "Checking rootless Docker subordinate ID ranges..."

    # Required minimum range to accommodate npm packages with high UIDs/GIDs
    REQUIRED_RANGE=1300000

    # Check subuid
    if [ -f /etc/subuid ]; then
        SUBUID_LINE=$(grep "^$USER:" /etc/subuid || true)
        if [ -n "$SUBUID_LINE" ]; then
            SUBUID_START=$(echo "$SUBUID_LINE" | cut -d: -f2)
            SUBUID_COUNT=$(echo "$SUBUID_LINE" | cut -d: -f3)
            SUBUID_MAX=$((SUBUID_START + SUBUID_COUNT))
            log_info "Current subuid range: $SUBUID_START:$SUBUID_COUNT (max UID: $SUBUID_MAX)"

            if [ "$SUBUID_MAX" -lt "$REQUIRED_RANGE" ]; then
                log_warn "Subordinate UID range is too small for rootless Docker compatibility"
                log_warn "Current range: $SUBUID_START:$SUBUID_COUNT"
                log_warn "Required range: at least $REQUIRED_RANGE UIDs"
                log_warn ""
                log_warn "This is needed because npm packages can contain files with high UIDs"
                log_warn "from upstream tarballs that exceed default rootless Docker ranges."
                log_warn ""
                read -p "Would you like to expand the range now? (requires sudo) (Y/N): " EXPAND_RANGE

                if [[ "$EXPAND_RANGE" =~ ^[Yy]$ ]]; then
                    log_info "Expanding subordinate UID range..."

                    # Stop Docker before modifying ranges
                    log_info "Stopping Docker to modify subordinate ranges..."
                    systemctl --user stop docker 2>/dev/null || true
                    sleep 2

                    # Backup original files
                    sudo cp /etc/subuid /etc/subuid.backup.$(date +%s) 2>/dev/null || true
                    sudo cp /etc/subgid /etc/subgid.backup.$(date +%s) 2>/dev/null || true

                    # Update subuid with larger range
                    NEW_COUNT=$((REQUIRED_RANGE - SUBUID_START))
                    sudo sed -i "s/^$USER:$SUBUID_START:$SUBUID_COUNT/$USER:$SUBUID_START:$NEW_COUNT/" /etc/subuid

                    # Update subgid with larger range
                    SUBGID_LINE=$(grep "^$USER:" /etc/subgid || true)
                    if [ -n "$SUBGID_LINE" ]; then
                        SUBGID_START=$(echo "$SUBGID_LINE" | cut -d: -f2)
                        SUBGID_COUNT=$(echo "$SUBGID_LINE" | cut -d: -f3)
                        sudo sed -i "s/^$USER:$SUBGID_START:$SUBGID_COUNT/$USER:$SUBGID_START:$NEW_COUNT/" /etc/subgid
                    fi

                    log_success "Subordinate ID ranges expanded"

                    # Restart Docker
                    log_info "Restarting Docker..."
                    systemctl --user start docker 2>/dev/null || true
                    sleep 3

                    if ! docker info &>/dev/null; then
                        log_error "Failed to restart Docker. Please restart it manually."
                        exit 1
                    fi

                    log_success "Docker restarted successfully"
                else
                    log_warn ""
                    log_warn "Skipping range expansion. The image pull may fail."
                    log_warn "If you encounter UID/GID errors, you can:"
                    log_warn "  1) Rerun this installer and choose to expand ranges"
                    log_warn "  2) Manually edit /etc/subuid and /etc/subgid"
                    log_warn "  3) Switch to rootful Docker (recommended for ease of use)"
                    log_warn ""
                    read -p "Continue anyway? (Y/N): " CONTINUE_ANYWAY
                    if [[ ! "$CONTINUE_ANYWAY" =~ ^[Yy]$ ]]; then
                        exit 1
                    fi
                fi
            else
                log_success "Subordinate ID ranges are sufficient for rootless Docker"
            fi
        fi
    fi
}

# ==============================================================================
# Select Worker Type
# ==============================================================================
select_worker_type() {
    log_info ""
    log_info "Select the type of worker you want to install:"
    log_info ""
    log_info "1) Sogni Comfy Worker (18.93GB image)"
    log_info "   - Wan 2.2 and LTX-2.3 video generation (T2V, I2V, S2V, Animation)"
    log_info "   - Z-Image Turbo and Qwen Image Edit, with more open source models on the way"
    log_info "   - 100-300+GB models auto-download"
    log_info "   - 16GB VRAM for most image models and music generation"
    log_info "   - 24GB VRAM for some video, 34GB for most video, 40GB for all video"
    log_info "   - Advanced config: https://docs.sogni.ai/sogni-fast-worker/sogni-fast-worker-advanced-configuration"
    log_info ""
    log_info "2) Sogni Flux Worker (17.29GB image)"
    log_info "   - Flux Schnell and Chroma image generation models"
    log_info "   - Fast setup, minimal disk space"
    log_info "   - Requires 16GB+ VRAM"
    log_info ""
    log_info "3) Sogni Stable Diffusion Worker (16.45GB image)"
    log_info "   - 95+ SD models + Controlnets"
    log_info "   - Maximum model variety"
    log_info "   - Requires 16GB+ VRAM"
    log_info ""
    log_info "4) Sogni LLM Worker"
    log_info "   - Large Language Model inference"
    log_info "   - Requires 23GB+ VRAM"
    log_info ""
    read -p "Enter your choice (1, 2, 3, or 4): " WORKER_CHOICE

    case "$WORKER_CHOICE" in
        1)
            WORKER_IMAGE="$(sogni_worker_recommended_image)"
            WORKER_NAME="Comfy Worker"
            ;;
        2)
            WORKER_IMAGE="sogni/sogni-flux-worker:latest"
            WORKER_NAME="Flux Worker"
            ;;
        3)
            WORKER_IMAGE="sogni/sogni-stable-diffusion-worker:latest"
            WORKER_NAME="Stable Diffusion Worker"

            if [ ! -f .env ]; then
                touch .env
            fi

            TEMP_ENV=$(mktemp)
            if [ -f .env ]; then
                grep -v "^MAX_MODEL_FOLDER_SIZE_GB=\|^AUTO_DOWNLOAD_TO_MIN_MODEL_COUNT=" .env > "$TEMP_ENV" 2>/dev/null || true
            fi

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

                MAX_MODEL_SIZE=${MAX_MODEL_SIZE:-999}
                AUTO_DOWNLOAD_COUNT=${AUTO_DOWNLOAD_COUNT:-9999}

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
        4)
            WORKER_IMAGE="sogni/sogni-llm-worker:latest"
            WORKER_NAME="LLM Worker"
            ;;
        *)
            log_error "Invalid choice. Please run the installer again and select 1, 2, 3, or 4."
            exit 1
            ;;
    esac

    # Update docker-compose.yaml with selected worker image and volumes
    if [ -f "docker-compose.yaml" ]; then
        sed -i.bak "s|image: sogni/.*:latest|image: $WORKER_IMAGE|" docker-compose.yaml
        rm -f docker-compose.yaml.bak

        # Update volumes based on worker type
        if [ "$WORKER_CHOICE" = "4" ]; then
            # LLM Worker uses different volume mounts
            sed -i.bak 's|- \./data[^ ]*:/data$|- ./data-llm:/data|' docker-compose.yaml
            rm -f docker-compose.yaml.bak
            sed -i.bak 's|- \./data-models:/data-models$|- ./models-llm:/models|' docker-compose.yaml
            rm -f docker-compose.yaml.bak
        else
            # Restore default volumes for non-LLM workers
            sed -i.bak 's|- \./data[^ ]*:/data$|- ./data:/data|' docker-compose.yaml
            rm -f docker-compose.yaml.bak
            sed -i.bak 's|- \./models-llm:/models$|- ./data-models:/data-models|' docker-compose.yaml
            rm -f docker-compose.yaml.bak
        fi

        log_success "Updated docker-compose.yaml with $WORKER_NAME"
    else
        log_error "docker-compose.yaml not found!"
        exit 1
    fi

    log_info ""
    log_success "Selected $WORKER_NAME"
}

# ==============================================================================
# Driver Baseline Check (Comfy Worker)
# ==============================================================================
check_driver_baseline_for_selected_worker() {
    if [ "${WORKER_CHOICE:-}" != "1" ]; then
        return 0
    fi

    log_info ""
    log_info "Check B: Verifying driver meets recommended baseline for Comfy Worker..."

    # R580 is the CUDA 13 branch (13.0 GA = Linux 580.65.06). The published
    # CUDA 12.8 image still runs on R570, so this stays a recommendation, not a
    # hard gate — but new installs should land on a driver that can also run the
    # CUDA 13 images, which measure materially faster on Ada and Blackwell.
    REQUIRED_DRIVER_VERSION="580.65"
    LEGACY_DRIVER_VERSION="570.26"
    DRIVER_VERSION="$(nvidia-smi --query-gpu=driver_version --format=csv,noheader 2>/dev/null | head -1 | tr -d ' ' || true)"

    if [ -z "$DRIVER_VERSION" ]; then
        log_warn "Could not read NVIDIA driver version (nvidia-smi query failed). Skipping baseline check."
        return 0
    fi

    log_info "Detected driver version: $DRIVER_VERSION"
    log_info "Recommended baseline: ≥ $REQUIRED_DRIVER_VERSION (CUDA 13 capable)"
    log_info "Minimum for the current CUDA 12.8 image: ≥ $LEGACY_DRIVER_VERSION"

    DRIVER_MAJOR=$(echo "$DRIVER_VERSION" | cut -d. -f1)
    DRIVER_MINOR=$(echo "$DRIVER_VERSION" | cut -d. -f2 | sed 's/[^0-9].*//')
    REQUIRED_MAJOR=$(echo "$REQUIRED_DRIVER_VERSION" | cut -d. -f1)
    REQUIRED_MINOR=$(echo "$REQUIRED_DRIVER_VERSION" | cut -d. -f2)
    LEGACY_MAJOR=$(echo "$LEGACY_DRIVER_VERSION" | cut -d. -f1)
    LEGACY_MINOR=$(echo "$LEGACY_DRIVER_VERSION" | cut -d. -f2)

    if [ "$DRIVER_MAJOR" -lt "$LEGACY_MAJOR" ] || \
       ([ "$DRIVER_MAJOR" -eq "$LEGACY_MAJOR" ] && [ "${DRIVER_MINOR:-0}" -lt "$LEGACY_MINOR" ]); then
        # Below even the CUDA 12.8 minimum: the original blocking-ish warning.
        log_warn "Driver $DRIVER_VERSION is below the minimum ($LEGACY_DRIVER_VERSION) for the current CUDA 12.8 image."
        log_warn "The worker may still run due to CUDA minor-version compatibility, but it's not the clean supported path."
        log_warn "For best results, update your NVIDIA driver to $REQUIRED_DRIVER_VERSION or newer."
        log_warn "Download: https://www.nvidia.com/Download/index.aspx"
        log_warn ""
        if [ "$DRY_RUN" = true ] || [ "$ASSUME_YES" = true ]; then
            log_warn "Continuing read-only validation because --dry-run/--yes was supplied."
        else
            read -p "Continue anyway? (Y/N): " CONTINUE_ANYWAY
            if [[ ! "$CONTINUE_ANYWAY" =~ ^[Yy]$ ]]; then
                exit 1
            fi
        fi
    elif [ "$DRIVER_MAJOR" -lt "$REQUIRED_MAJOR" ] || \
         ([ "$DRIVER_MAJOR" -eq "$REQUIRED_MAJOR" ] && [ "${DRIVER_MINOR:-0}" -lt "$REQUIRED_MINOR" ]); then
        # Runs the current image fine, but cannot run the CUDA 13 images.
        log_success "Driver baseline check passed for the current CUDA 12.8 image"
        log_info ""
        log_info "Note: driver $DRIVER_VERSION cannot run Sogni's CUDA 13 worker images."
        log_info "Updating to $REQUIRED_DRIVER_VERSION or newer keeps this worker working and"
        log_info "unlocks the faster CUDA 13 images as they roll out."
        log_info "Download: https://www.nvidia.com/Download/index.aspx"
    else
        log_success "Driver baseline check passed (CUDA 13 capable)"
    fi
}

# ==============================================================================
# Configure Worker
# ==============================================================================
configure_worker() {
    log_info "Configuring Sogni Fast Worker..."

    if [ ! -f .env ]; then
        touch .env
    fi

    # shellcheck disable=SC1091
    source .env 2>/dev/null || true

    if [ -z "${API_KEY:-}" ] || [ -z "${NFT_TOKEN_ID:-}" ]; then
        log_info ""
        log_info "API credentials required for worker authentication."
        log_info "Get your credentials at: https://nft.sogni.ai"
        log_info ""

        read -p "Enter your API Key: " API_KEY
        read -p "Enter your NFT Token ID: " NFT_TOKEN_ID

        set +e
        RESPONSE=$(curl -sS -m 15 -w "%{http_code}" -X POST "https://api.sogni.ai/v1/account/api-key/token" \
            -H "Content-Type: application/json" \
            -d "{\"apiKey\":\"$API_KEY\",\"tokenId\":\"$NFT_TOKEN_ID\"}")
        CURL_CODE=$?
        set -e

        if [ $CURL_CODE -ne 0 ]; then
            log_warn "Credential validation request failed (network/timeout). Continuing anyway."
        else
            HTTP_CODE=${RESPONSE: -3}

            case "$HTTP_CODE" in
                200)
                    log_success "Credentials validated successfully"
                    ;;
                000|429|5??)
                    log_warn "Credential validation service unavailable (HTTP $HTTP_CODE). Continuing anyway."
                    ;;
                *)
                    log_error "Invalid API Key or NFT Token ID. Please check your credentials. (HTTP $HTTP_CODE)"
                    exit 1
                    ;;
            esac
        fi
    fi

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
# Validate Selected Worker GPU Access (SAFE: does NOT start worker entrypoint)
# ==============================================================================
validate_selected_worker_gpu_access_if_present() {
    log_info ""
    log_info "Validating selected worker GPU access (if image is already present)..."

    if ! docker image inspect "$WORKER_IMAGE" >/dev/null 2>&1; then
        log_info "Image not present yet: $WORKER_IMAGE"
        log_info "Skipping worker-image GPU validation (will be validated when you start the worker)."
        return 0
    fi

    log_info "Image is present locally: $WORKER_IMAGE"
    log_info "Running GPU smoke test inside the image (without starting the worker entrypoint)..."

    (
        while true; do
            sleep 5
            log_info "…still validating (torch/CUDA init)"
        done
    ) &
    HEARTBEAT_PID=$!
    trap 'kill "$HEARTBEAT_PID" >/dev/null 2>&1 || true' RETURN

    set +e
    OUT=$(
        timeout 180s docker run --rm --gpus all \
            --entrypoint python \
            "$WORKER_IMAGE" -c '
import sys
print("step=import_torch"); sys.stdout.flush()
import torch
print("torch", torch.__version__); sys.stdout.flush()
print("compiled_cuda", torch.version.cuda); sys.stdout.flush()
print("step=cuda_is_available"); sys.stdout.flush()
ok = torch.cuda.is_available()
print("cuda_available", ok); sys.stdout.flush()
if not ok:
    sys.exit(1)
print("step=alloc_compute"); sys.stdout.flush()
x = torch.randn(1024, device="cuda")
print("gpu_test ok", float(x.sum().item())); sys.stdout.flush()
sys.exit(0)
' 2>&1
    )
    CODE=$?
    set -e

    kill "$HEARTBEAT_PID" >/dev/null 2>&1 || true
    trap - RETURN

    if [ $CODE -eq 124 ] || [ $CODE -eq 137 ] || [ $CODE -eq 143 ]; then
        log_warn "GPU validation timed out (exit code $CODE)."
        log_warn "Try manually:"
        log_warn "  docker run --rm --gpus all --entrypoint python $WORKER_IMAGE -c \"import torch; print(torch.cuda.is_available()); x=torch.randn(1024,device='cuda'); print(x.sum().item())\""
        read -p "Continue anyway? (Y/N): " CONTINUE_ANYWAY
        [[ "$CONTINUE_ANYWAY" =~ ^[Yy]$ ]] || exit 1
        return 0
    fi

    if [ $CODE -eq 0 ] && echo "$OUT" | grep -q "gpu_test ok"; then
        log_success "Selected worker image can access GPU"
        return 0
    fi

    log_warn "Selected worker image GPU validation failed."
    log_warn "Output:"
    if [ -n "$OUT" ]; then
        echo "$OUT" | while IFS= read -r line; do
            log_warn "  $line"
        done
    else
        log_warn "  (no output)"
    fi

    read -p "Continue anyway? (Y/N): " CONTINUE_ANYWAY
    [[ "$CONTINUE_ANYWAY" =~ ^[Yy]$ ]] || exit 1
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
            sudo systemctl enable docker >/dev/null 2>&1 || true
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
            sudo systemctl mask sleep.target suspend.target hibernate.target hybrid-sleep.target >/dev/null 2>&1 || true
            log_success "Sleep modes disabled. Re-enable with:"
            log_info "sudo systemctl unmask sleep.target suspend.target hibernate.target hybrid-sleep.target"
        else
            log_info "On macOS, disable sleep in System Preferences > Energy Saver"
        fi
    fi
}

# ==============================================================================
# Existing Multi-GPU Installation Detection and Reuse
# ==============================================================================
existing_env_value() {
    local env_file="$1"
    local key="$2"
    awk -v key="$key" '
        index($0, key "=") == 1 {
            value = substr($0, length(key) + 2)
            sub(/\r$/, "", value)
            print value
            exit
        }
    ' "$env_file"
}

existing_service_env_value() {
    local service="$1"
    local key="$2"
    awk -v service="$service" -v key="$key" '
        $0 == "  " service ":" {
            in_service=1
            next
        }
        in_service && $0 ~ /^  [^[:space:]][^:]*:/ {
            in_service=0
        }
        in_service && index($0, "      " key ":") == 1 && !found {
            value=substr($0, length(key) + 8)
            sub(/^[[:space:]]+/, "", value)
            sub(/[[:space:]]+$/, "", value)
            if (length(value) >= 2) {
                first=substr(value, 1, 1)
                last=substr(value, length(value), 1)
                if ((first == "\"" && last == "\"") ||
                    (first == "\047" && last == "\047")) {
                    value=substr(value, 2, length(value) - 2)
                }
            }
            found=1
        }
        END {
            if (found) print value
        }
    '
}

detect_existing_multi_gpu_install() {
    local -a generated_files=()
    local service

    [ -f "$SCRIPT_DIR/docker-compose-generated.yml" ] && generated_files+=("$SCRIPT_DIR/docker-compose-generated.yml")
    [ -f "$SCRIPT_DIR/docker-compose-generated.yaml" ] && generated_files+=("$SCRIPT_DIR/docker-compose-generated.yaml")

    if [ "${#generated_files[@]}" -eq 0 ]; then
        return 1
    fi
    if [ "${#generated_files[@]}" -gt 1 ]; then
        log_error "Both docker-compose-generated.yml and docker-compose-generated.yaml exist."
        log_error "Remove the stale file or pass an explicit Compose file to the lifecycle scripts."
        exit 1
    fi

    worker_compose_init "${generated_files[0]}"
    if ! worker_compose config >/dev/null 2>&1; then
        log_error "Existing multi-GPU Compose configuration is invalid: ${generated_files[0]}"
        log_error "No installer files were changed. Run this command for details:"
        log_error "  docker compose -f '${generated_files[0]}' config"
        exit 1
    fi

    EXISTING_WORKER_SERVICES=()
    while IFS= read -r service; do
        if [[ "$service" =~ ^worker([0-9]+)$ ]]; then
            EXISTING_WORKER_SERVICES+=("$service")
        fi
    done < <(worker_compose_services)

    if [ "${#EXISTING_WORKER_SERVICES[@]}" -eq 0 ]; then
        log_error "Generated Compose file exists but contains no workerN services."
        log_error "No installer files were changed."
        exit 1
    fi

    EXISTING_GPU_COUNT="${#EXISTING_WORKER_SERVICES[@]}"
    for ((i=0; i<EXISTING_GPU_COUNT; i++)); do
        if ! printf '%s\n' "${EXISTING_WORKER_SERVICES[@]}" | grep -Fxq "worker$i"; then
            log_error "Existing multi-GPU services must be contiguous from worker0 through worker$((EXISTING_GPU_COUNT - 1))."
            log_error "Missing service: worker$i"
            exit 1
        fi
    done

    return 0
}

validate_existing_multi_gpu_install() {
    local i service env_file api_key nft_token_id gpu_index gpu_count physical_gpu_count
    local resolved_compose service_api_key service_nft_token_id service_gpu_index service_gpu_count
    local service_cuda_visible service_nvidia_visible
    local -a worker_images=()
    declare -A seen_nft_token_ids=()

    physical_gpu_count="$(nvidia-smi --list-gpus 2>/dev/null | awk 'NF { count++ } END { print count + 0 }')"
    if ! [[ "$physical_gpu_count" =~ ^[0-9]+$ ]] || [ "$physical_gpu_count" -lt "$EXISTING_GPU_COUNT" ]; then
        log_error "Existing Compose config defines $EXISTING_GPU_COUNT GPU workers, but nvidia-smi detected ${physical_gpu_count:-0} GPU(s)."
        log_error "No installer files were changed. Restore GPU visibility before starting or restarting workers."
        exit 1
    fi

    if ! resolved_compose="$(worker_compose config)"; then
        log_error "Could not resolve the existing generated Compose configuration."
        exit 1
    fi

    mapfile -t worker_images < <(worker_compose config --images | grep '^sogni/' | sort -u)
    if [ "${#worker_images[@]}" -ne 1 ]; then
        log_error "Expected exactly one Sogni worker image in the generated Compose file; found ${#worker_images[@]}."
        log_error "No installer files were changed."
        exit 1
    fi
    WORKER_IMAGE="${worker_images[0]}"

    case "$WORKER_IMAGE" in
        sogni/comfy-worker:*|sogni/comfy-worker-cu13:*)
            WORKER_CHOICE="1"
            WORKER_NAME="Comfy Worker"
            ;;
        sogni/sogni-flux-worker:*)
            WORKER_CHOICE="2"
            WORKER_NAME="Flux Worker"
            ;;
        sogni/sogni-stable-diffusion-worker:*)
            WORKER_CHOICE="3"
            WORKER_NAME="Stable Diffusion Worker"
            ;;
        sogni/sogni-llm-worker:*)
            WORKER_CHOICE="4"
            WORKER_NAME="LLM Worker"
            ;;
        *)
            log_error "Unsupported worker image in existing generated Compose file: $WORKER_IMAGE"
            exit 1
            ;;
    esac

    for ((i=0; i<EXISTING_GPU_COUNT; i++)); do
        service="worker$i"
        env_file="$SCRIPT_DIR/.env$i"
        if [ ! -f "$env_file" ]; then
            log_error "Existing multi-GPU credential file is missing: .env$i"
            log_error "Restore .env$i from backup, or recreate it with the correct credentials and GPU metadata."
            exit 1
        fi

        api_key="$(existing_env_value "$env_file" API_KEY)"
        nft_token_id="$(existing_env_value "$env_file" NFT_TOKEN_ID)"
        gpu_index="$(existing_env_value "$env_file" GPU_INDEX)"
        gpu_count="$(existing_env_value "$env_file" GPU_COUNT)"

        if [ -z "$api_key" ] || [ -z "$nft_token_id" ]; then
            log_error ".env$i is missing API_KEY or NFT_TOKEN_ID."
            log_error "No credential files were changed. Add the missing value and rerun the installer."
            exit 1
        fi
        if [ "$gpu_index" != "$i" ] || [ "$gpu_count" != "$EXISTING_GPU_COUNT" ]; then
            log_error ".env$i has inconsistent GPU_INDEX/GPU_COUNT metadata."
            log_error "Expected GPU_INDEX=$i and GPU_COUNT=$EXISTING_GPU_COUNT; found GPU_INDEX=${gpu_index:-missing} and GPU_COUNT=${gpu_count:-missing}."
            log_error "No credential files were changed. Correct only GPU_INDEX and GPU_COUNT in .env$i, then rerun."
            exit 1
        fi
        if [ -n "${seen_nft_token_ids[$nft_token_id]:-}" ]; then
            log_error "NFT_TOKEN_ID is duplicated in .env$i and ${seen_nft_token_ids[$nft_token_id]}."
            log_error "Each GPU worker requires a unique NFT token."
            exit 1
        fi
        seen_nft_token_ids["$nft_token_id"]=".env$i"

        service_api_key="$(printf '%s\n' "$resolved_compose" | existing_service_env_value "$service" API_KEY)"
        service_nft_token_id="$(printf '%s\n' "$resolved_compose" | existing_service_env_value "$service" NFT_TOKEN_ID)"
        service_gpu_index="$(printf '%s\n' "$resolved_compose" | existing_service_env_value "$service" GPU_INDEX)"
        service_gpu_count="$(printf '%s\n' "$resolved_compose" | existing_service_env_value "$service" GPU_COUNT)"
        service_cuda_visible="$(printf '%s\n' "$resolved_compose" | existing_service_env_value "$service" CUDA_VISIBLE_DEVICES)"
        service_nvidia_visible="$(printf '%s\n' "$resolved_compose" | existing_service_env_value "$service" NVIDIA_VISIBLE_DEVICES)"

        if [ "$service_api_key" != "$api_key" ] || [ "$service_nft_token_id" != "$nft_token_id" ]; then
            log_error "$service does not resolve credentials from the expected .env$i file."
            log_error "No credential or Compose files were changed. Restore the workerN-to-.envN mapping before continuing."
            exit 1
        fi
        if [ "$service_gpu_index" != "$i" ] || [ "$service_gpu_count" != "$EXISTING_GPU_COUNT" ]; then
            log_error "$service resolves inconsistent GPU_INDEX/GPU_COUNT values."
            log_error "Expected GPU_INDEX=$i and GPU_COUNT=$EXISTING_GPU_COUNT. No files were changed."
            exit 1
        fi
        if { [ -n "$service_cuda_visible" ] && [ "$service_cuda_visible" != "$i" ]; } ||
           { [ -n "$service_nvidia_visible" ] && [ "$service_nvidia_visible" != "$i" ]; } ||
           { [ -z "$service_cuda_visible" ] && [ -z "$service_nvidia_visible" ]; }; then
            log_error "$service is not bound unambiguously to GPU $i."
            log_error "No files were changed. Restore CUDA_VISIBLE_DEVICES/NVIDIA_VISIBLE_DEVICES mapping before continuing."
            exit 1
        fi
    done

    EXISTING_RUNNING_COUNT=0
    while IFS= read -r service; do
        [[ "$service" =~ ^worker[0-9]+$ ]] && EXISTING_RUNNING_COUNT=$((EXISTING_RUNNING_COUNT + 1))
    done < <(worker_compose ps --services --status running 2>/dev/null || true)

    return 0
}

reuse_existing_multi_gpu_install() {
    local reuse_choice restart_choice

    validate_existing_multi_gpu_install

    echo ""
    log_success "Detected an existing multi-GPU Sogni installation"
    log_info "Compose file: $SOGNI_WORKER_COMPOSE_DISPLAY"
    log_info "Worker type: $WORKER_NAME"
    log_info "Configured GPU workers: $EXISTING_GPU_COUNT"
    log_info "Running GPU workers: $EXISTING_RUNNING_COUNT"
    log_info "Credential files: .env0 through .env$((EXISTING_GPU_COUNT - 1))"
    log_info "Existing Compose, credentials, model storage, and data directories will be reused unchanged."
    echo ""

    if [ "$DRY_RUN" = true ] || [ "$ASSUME_YES" = true ]; then
        reuse_choice="Y"
    else
        read -r -p "Reuse this existing multi-GPU installation? (Y/n): " reuse_choice
        reuse_choice="${reuse_choice:-Y}"
    fi
    if [[ ! "$reuse_choice" =~ ^[Yy]$ ]]; then
        log_warn "Existing installation was left unchanged."
        log_info "For a deliberate reconfiguration, back up the generated Compose and .envN files first."
        return 0
    fi

    check_driver_baseline_for_selected_worker

    echo ""
    log_success "Existing multi-GPU installation validated successfully."
    log_info "No Compose, credential, model, or data files were rewritten."

    if [ "$DRY_RUN" = true ]; then
        log_success "Dry run complete. No installer, container, or system state was changed."
        return 0
    fi

    if [ "$EXISTING_RUNNING_COUNT" -eq "$EXISTING_GPU_COUNT" ]; then
        if [ "$ASSUME_YES" = true ]; then
            log_info "All workers are already running; --yes does not restart production workers."
            return 0
        fi
        read -r -p "All workers are running. Recreate them now to apply the latest image? (y/N): " restart_choice
        if [[ "$restart_choice" =~ ^[Yy]$ ]]; then
            exec "$SCRIPT_DIR/worker-restart.sh" --skip-update-check
        fi
        return 0
    fi

    if [ "$ASSUME_YES" = true ]; then
        log_info "Workers are not all running; --yes does not start production workers automatically."
        log_info "Run ./worker-start.sh when ready."
        return 0
    fi
    read -r -p "Start all configured workers now? (y/N): " restart_choice
    if [[ "$restart_choice" =~ ^[Yy]$ ]]; then
        exec "$SCRIPT_DIR/worker-start.sh" --skip-update-check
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

    if [ -f "$SCRIPT_DIR/docker-compose-generated.yml" ] || [ -f "$SCRIPT_DIR/docker-compose-generated.yaml" ]; then
        check_system_requirements
        check_existing_docker
        detect_existing_multi_gpu_install
        reuse_existing_multi_gpu_install
        return 0
    fi

    if [ "$DRY_RUN" = true ] || [ "$ASSUME_YES" = true ]; then
        log_error "No existing multi-GPU installation was detected. Validation made no changes."
        return 1
    fi

    check_system_requirements
    check_docker

    check_and_expand_subuid_subgid
    select_worker_type
    check_driver_baseline_for_selected_worker
    configure_worker
    validate_selected_worker_gpu_access_if_present
    setup_autostart

    echo ""
    log_success "=============================================="
    log_success "   Installation Complete!"
    log_success "=============================================="
    echo ""
    log_info "Monitor your worker at: https://dashboard.sogni.ai/fast-workers"
    echo ""
    log_info "To START: Run ./worker-start.sh"
    log_info "To STOP:  Run ./worker-stop.sh"
    log_info "To DEBUG: Run ./worker-debug.sh"
    echo ""

    read -p "Start the worker now? (Y/N): " START_NOW
    if [[ "$START_NOW" =~ ^[Yy]$ ]]; then
        echo ""
        SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
        exec "$SCRIPT_DIR/worker-start.sh" --skip-update-check
    fi
    echo ""
}

main "$@"
