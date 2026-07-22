#!/bin/bash
# ==============================================================================
# Sogni Fast Worker Installer (Linux/macOS)
# ==============================================================================
# Installs and configures Sogni Fast Worker for AI generation.
# ==============================================================================

set -Eeuo pipefail

# ------------------------------------------------------------------------------
# Check for installer updates (unless --skip-update-check is passed)
# ------------------------------------------------------------------------------
SKIP_UPDATE_CHECK=false
for arg in "$@"; do
  if [ "$arg" = "--skip-update-check" ]; then
    SKIP_UPDATE_CHECK=true
    break
  fi
done

if [ "$SKIP_UPDATE_CHECK" = false ]; then
  SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  if [ -f "$SCRIPT_DIR/check-installer-update.sh" ]; then
    set +e
    bash "$SCRIPT_DIR/check-installer-update.sh"
    UPDATE_EXIT_CODE=$?
    set -e
    if [ $UPDATE_EXIT_CODE -eq 2 ]; then
      exit 0
    fi
    if [ $UPDATE_EXIT_CODE -ne 0 ]; then
      echo "[WARN] Installer update check failed (exit $UPDATE_EXIT_CODE). Continuing with current version."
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
        read -p "Continue anyway? (Y/N): " CONTINUE
        if [[ ! "$CONTINUE" =~ ^[Yy]$ ]]; then
            exit 1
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
        read -p "Continue anyway? (Y/N): " CONTINUE
        if [[ ! "$CONTINUE" =~ ^[Yy]$ ]]; then
            exit 1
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
        read -p "Continue anyway? (Y/N): " CONTINUE
        if [[ ! "$CONTINUE" =~ ^[Yy]$ ]]; then
            exit 1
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
    log_info "   - Z-Image Turbo, Qwen Image Edit, Flux.2 [dev] with more open source models on the way"
    log_info "   - 100-300+GB models auto-download"
    log_info "   - 16GB VRAM for most image models and music generation"
    log_info "   - 24GB VRAM for some video, 34GB for most video, 40GB for all video"
    log_info "   - Advanced config: https://docs.sogni.ai/sogni-fast-worker/sogni-fast-worker-advanced-configuration"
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
    log_info "4) Sogni LLM Worker"
    log_info "   - Large Language Model inference"
    log_info "   - Requires 23GB+ VRAM"
    log_info ""
    read -p "Enter your choice (1, 2, 3, or 4): " WORKER_CHOICE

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

    REQUIRED_DRIVER_VERSION="570.26"
    DRIVER_VERSION="$(nvidia-smi --query-gpu=driver_version --format=csv,noheader 2>/dev/null | head -1 | tr -d ' ' || true)"

    if [ -z "$DRIVER_VERSION" ]; then
        log_warn "Could not read NVIDIA driver version (nvidia-smi query failed). Skipping baseline check."
        return 0
    fi

    log_info "Detected driver version: $DRIVER_VERSION"
    log_info "Recommended baseline for CUDA 12.8 images: ≥ $REQUIRED_DRIVER_VERSION"

    DRIVER_MAJOR=$(echo "$DRIVER_VERSION" | cut -d. -f1)
    DRIVER_MINOR=$(echo "$DRIVER_VERSION" | cut -d. -f2 | sed 's/[^0-9].*//')
    REQUIRED_MAJOR=$(echo "$REQUIRED_DRIVER_VERSION" | cut -d. -f1)
    REQUIRED_MINOR=$(echo "$REQUIRED_DRIVER_VERSION" | cut -d. -f2)

    if [ "$DRIVER_MAJOR" -lt "$REQUIRED_MAJOR" ] || \
       ([ "$DRIVER_MAJOR" -eq "$REQUIRED_MAJOR" ] && [ "${DRIVER_MINOR:-0}" -lt "$REQUIRED_MINOR" ]); then
        log_warn "Driver $DRIVER_VERSION is below the recommended baseline ($REQUIRED_DRIVER_VERSION) for CUDA 12.8 images."
        log_warn "The worker may still run due to CUDA minor-version compatibility, but it's not the clean supported path."
        log_warn "For best results, update your NVIDIA driver."
        log_warn "Download: https://www.nvidia.com/Download/index.aspx"
        log_warn ""
        read -p "Continue anyway? (Y/N): " CONTINUE_ANYWAY
        if [[ ! "$CONTINUE_ANYWAY" =~ ^[Yy]$ ]]; then
            exit 1
        fi
    else
        log_success "Driver baseline check passed"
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
