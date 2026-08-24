#!/bin/bash
# ==============================================================================
# Sogni Comfy Worker - Multi-GPU Configuration Generator
# ==============================================================================
# Generates docker-compose-generated.yml and .envN files for multi-GPU setups.
# Each GPU runs as a separate container with its own NFT authentication.
# ==============================================================================

set -Eeuo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

# shellcheck source=worker-compose.sh
source "$SCRIPT_DIR/worker-compose.sh"

SKIP_UPDATE_CHECK=false
REQUESTED_GPU_COUNT=""
for arg in "$@"; do
  case "$arg" in
    --skip-update-check)
      SKIP_UPDATE_CHECK=true
      ;;
    --*)
      echo "[ERROR] Unknown option: $arg" >&2
      exit 1
      ;;
    *)
      if [ -n "$REQUESTED_GPU_COUNT" ]; then
        echo "[ERROR] Only one GPU count may be specified." >&2
        exit 1
      fi
      REQUESTED_GPU_COUNT="$arg"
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

# Configuration. A deliberate regeneration preserves the existing generated
# filename, worker image, and shared model bind. Ambiguity or an unsupported
# existing layout fails before any installation state is changed.
declare -a EXISTING_GENERATED_FILES=()
[ -f "$SCRIPT_DIR/docker-compose-generated.yml" ] && EXISTING_GENERATED_FILES+=("$SCRIPT_DIR/docker-compose-generated.yml")
[ -f "$SCRIPT_DIR/docker-compose-generated.yaml" ] && EXISTING_GENERATED_FILES+=("$SCRIPT_DIR/docker-compose-generated.yaml")
if [ "${#EXISTING_GENERATED_FILES[@]}" -gt 1 ]; then
    log_error "Both docker-compose-generated.yml and docker-compose-generated.yaml exist."
    log_error "Remove the stale file before deliberately regenerating the configuration."
    exit 1
fi
if [ "${#EXISTING_GENERATED_FILES[@]}" -eq 1 ]; then
    EXISTING_GENERATED_COMPOSE="${EXISTING_GENERATED_FILES[0]}"
    HAS_EXISTING_GENERATED_COMPOSE=true
else
    EXISTING_GENERATED_COMPOSE="$SCRIPT_DIR/docker-compose-generated.yml"
    HAS_EXISTING_GENERATED_COMPOSE=false
fi

REQUESTED_WORKER_IMAGE="${WORKER_IMAGE:-}"
REQUESTED_MODELS_HOST_DIR="${MODELS_HOST_DIR:-}"
MODELS_MOUNT_OPTIONS=""
IS_WSL2=false
if grep -qiE "(microsoft|wsl)" /proc/version /proc/sys/kernel/osrelease 2>/dev/null; then
    IS_WSL2=true
    log_info "Detected WSL2 environment; using runtime: nvidia with CUDA_VISIBLE_DEVICES for GPU isolation"
fi

# Check for nvidia-smi
if ! command -v nvidia-smi &> /dev/null; then
    log_error "nvidia-smi not found. Please ensure NVIDIA drivers are installed."
    exit 1
fi
if ! command -v docker &> /dev/null; then
    log_error "Docker is not installed or not available in PATH. Existing configuration was not changed."
    exit 1
fi

if [ "$HAS_EXISTING_GENERATED_COMPOSE" = true ]; then
    if ! docker compose --project-directory "$SCRIPT_DIR" -f "$EXISTING_GENERATED_COMPOSE" config >/dev/null; then
        log_error "Existing generated Compose configuration is invalid: $EXISTING_GENERATED_COMPOSE"
        log_error "Fix or restore it before deliberately regenerating. No files were changed."
        exit 1
    fi

    if [ -z "$REQUESTED_WORKER_IMAGE" ]; then
        mapfile -t EXISTING_WORKER_IMAGES < <(
            docker compose --project-directory "$SCRIPT_DIR" -f "$EXISTING_GENERATED_COMPOSE" config --images |
                awk 'NF && $0 !~ /(^|\/)alpine(:[^\/]*)?$/' | sort -u
        )
        if [ "${#EXISTING_WORKER_IMAGES[@]}" -ne 1 ]; then
            log_error "Could not identify exactly one existing worker image to preserve."
            log_error "Set WORKER_IMAGE explicitly only if this regeneration is intentional. No files were changed."
            exit 1
        fi
        WORKER_IMAGE="${EXISTING_WORKER_IMAGES[0]}"
        if sogni_worker_image_is_auto_managed "$WORKER_IMAGE"; then
            WORKER_IMAGE="$(sogni_worker_recommended_image)"
        fi
    else
        WORKER_IMAGE="$REQUESTED_WORKER_IMAGE"
    fi

    if [ -z "$REQUESTED_MODELS_HOST_DIR" ]; then
        mapfile -t EXISTING_MODEL_SPECS < <(awk '
            {
                line=$0
                sub(/^[[:space:]]*-[[:space:]]*/, "", line)
                sub(/[[:space:]]+$/, "", line)
                if ((substr(line, 1, 1) == "\"" && substr(line, length(line), 1) == "\"") ||
                    (substr(line, 1, 1) == "\047" && substr(line, length(line), 1) == "\047")) {
                    line=substr(line, 2, length(line) - 2)
                }
                if (line ~ /:\/data-models(:[^[:space:]]+)?$/ && !seen[line]++) print line
            }
        ' "$EXISTING_GENERATED_COMPOSE")
        if [ "${#EXISTING_MODEL_SPECS[@]}" -ne 1 ]; then
            log_error "Could not identify exactly one existing /data-models bind to preserve."
            log_error "Set MODELS_HOST_DIR explicitly only if remapping model storage is intentional. No files were changed."
            exit 1
        fi
        if [[ "${EXISTING_MODEL_SPECS[0]}" =~ ^(.+):/data-models(:[^[:space:]]+)?$ ]]; then
            MODELS_HOST_DIR="${BASH_REMATCH[1]}"
            MODELS_MOUNT_OPTIONS="${BASH_REMATCH[2]}"
        else
            log_error "Existing /data-models mount is not a supported bind specification. No files were changed."
            exit 1
        fi
        if [[ "$MODELS_HOST_DIR" != ./* && "$MODELS_HOST_DIR" != /* ]] || [[ "$MODELS_HOST_DIR" =~ [[:space:]] ]]; then
            log_error "Existing model storage is not an unambiguous ./relative or absolute bind path: $MODELS_HOST_DIR"
            log_error "No files were changed."
            exit 1
        fi
    else
        MODELS_HOST_DIR="$REQUESTED_MODELS_HOST_DIR"
    fi
else
    if [ -n "$REQUESTED_WORKER_IMAGE" ]; then
        WORKER_IMAGE="$REQUESTED_WORKER_IMAGE"
    else
        WORKER_IMAGE="$(sogni_worker_recommended_image)"
    fi
    MODELS_HOST_DIR="${REQUESTED_MODELS_HOST_DIR:-./comfy-data-models}"
fi

if [[ "$MODELS_HOST_DIR" != ./* && "$MODELS_HOST_DIR" != /* ]] || [[ "$MODELS_HOST_DIR" =~ [[:space:]] ]]; then
    log_error "MODELS_HOST_DIR must be an unambiguous ./relative or absolute Linux path."
    exit 1
fi

# Get the number of GPUs available
DEFAULT_GPUS=$(nvidia-smi --list-gpus | wc -l)

# Prompt user if no argument provided
if [ -z "$REQUESTED_GPU_COUNT" ]; then
    read -p "Detected $DEFAULT_GPUS GPU(s). How many do you want to use? (Press Enter to use all): " NUM_GPUS_INPUT
    if [ -z "$NUM_GPUS_INPUT" ]; then
        NUM_GPUS=$DEFAULT_GPUS
    else
        NUM_GPUS=$NUM_GPUS_INPUT
    fi
else
    NUM_GPUS=$REQUESTED_GPU_COUNT
fi

# Validate NUM_GPUS
if ! [[ "$NUM_GPUS" =~ ^[1-9][0-9]*$ ]]; then
    log_error "GPU count must be a positive whole number; received: ${NUM_GPUS:-empty}"
    exit 1
fi
if [ "$DEFAULT_GPUS" -eq 0 ]; then
    log_error "No GPUs detected. Exiting."
    exit 1
fi
if [ "$NUM_GPUS" -gt "$DEFAULT_GPUS" ]; then
    log_error "Requested $NUM_GPUS GPU(s), but nvidia-smi detected only $DEFAULT_GPUS."
    exit 1
fi

log_info "Configuring for $NUM_GPUS NVIDIA GPU(s)"

# Check if a generated Compose file exists and warn user
if [ "$HAS_EXISTING_GENERATED_COMPOSE" = true ]; then
    log_warn "Existing $(basename "$EXISTING_GENERATED_COMPOSE") will be backed up before replacement"
fi

if ! STAGE_DIR=$(mktemp -d "$SCRIPT_DIR/.worker-generator.XXXXXX"); then
    log_error "Could not create configuration staging directory. Existing configuration was not changed."
    exit 1
fi
COMPOSE_OUTPUT="$STAGE_DIR/$(basename "$EXISTING_GENERATED_COMPOSE")"
ROLLBACK_DIR="$STAGE_DIR/rollback"
mkdir -p "$ROLLBACK_DIR"

GENERATOR_APPLY_STARTED=false
GENERATOR_APPLY_COMPLETE=false
GENERATOR_ROLLBACK_FAILED=false
declare -a GENERATOR_TARGETS=()
declare -a GENERATOR_NEW_DIRS=()

rollback_generator_state() {
    local target name

    [ "$GENERATOR_APPLY_STARTED" = true ] || return 0
    [ "$GENERATOR_APPLY_COMPLETE" = false ] || return 0

    log_error "Configuration update did not complete; restoring the previous files."
    for target in "${GENERATOR_TARGETS[@]}"; do
        name="$(basename "$target")"
        if [ -f "$ROLLBACK_DIR/$name" ]; then
            if ! cp -p "$ROLLBACK_DIR/$name" "$target"; then
                log_error "Rollback failed for $target"
                GENERATOR_ROLLBACK_FAILED=true
            fi
        elif [ -f "$ROLLBACK_DIR/.new-$name" ]; then
            if ! rm -f "$target"; then
                log_error "Rollback failed while removing newly-created $target"
                GENERATOR_ROLLBACK_FAILED=true
            fi
        fi
    done
}

cleanup_generator() {
    local status="$1"
    local directory

    rollback_generator_state
    if [ "$status" -ne 0 ] && [ "$GENERATOR_APPLY_COMPLETE" = false ]; then
        for ((directory_index=${#GENERATOR_NEW_DIRS[@]}-1; directory_index>=0; directory_index--)); do
            directory="${GENERATOR_NEW_DIRS[$directory_index]}"
            rmdir "$directory" 2>/dev/null || true
        done
    fi
    rm -rf "$STAGE_DIR" 2>/dev/null || true
    if [ "$GENERATOR_ROLLBACK_FAILED" = true ]; then
        status=1
    fi
    trap - EXIT HUP INT QUIT PIPE TERM
    exit "$status"
}

trap 'cleanup_generator $?' EXIT
trap 'exit 129' HUP
trap 'exit 130' INT TERM
trap 'exit 131' QUIT
trap 'exit 141' PIPE

# Start writing the docker-compose.yml file
cat > "$COMPOSE_OUTPUT" <<EOF
# ==============================================================================
# Sogni Comfy Worker - Multi-GPU Configuration
# ==============================================================================
# Auto-generated by worker-generator.sh
# Workers have staggered startup delays to prevent race conditions
#
# Primary worker (worker0): Downloads models, starts first
# Secondary workers: Wait for models, start with delays
# ==============================================================================

x-worker-base: &worker-base
  image: ${WORKER_IMAGE}
  runtime: nvidia
  restart: unless-stopped
  pull_policy: always
  stop_signal: SIGTERM
  # Docker SIGKILLs at 10s by default, before a worker can cancel in-flight jobs,
  # notify the server, and record a clean exit in its restart ledger.
  stop_grace_period: 30s
  shm_size: 8g
  logging:
    driver: json-file
    options:
      max-size: "50m"
      max-file: "5"

services:
EOF

# Base host ports
BASE_COMFY_PORT=8188
BASE_HEALTH_PORT=8000

# Stage .envN files without changing the live installation. Docker Compose
# validates against this staging directory before any target file is replaced.
for (( i=0; i<$NUM_GPUS; i++ )); do
    ENV_FILE=".env${i}"
    STAGED_ENV_FILE="$STAGE_DIR/$ENV_FILE"
    if [ ! -f "$ENV_FILE" ]; then
        if [ -f .env ]; then
            log_info "Preparing $ENV_FILE from .env..."
            cp -p .env "$STAGED_ENV_FILE"
        else
            log_info "Preparing empty $ENV_FILE file..."
            : > "$STAGED_ENV_FILE"
        fi
        chmod 600 "$STAGED_ENV_FILE"
    else
        log_info "Preparing existing $ENV_FILE..."
        cp -p "$ENV_FILE" "$STAGED_ENV_FILE"
    fi

    TEMP_FILE="$STAGE_DIR/$ENV_FILE.next"
    grep -vE '^(GPU_INDEX|GPU_COUNT)=' "$STAGED_ENV_FILE" > "$TEMP_FILE" 2>/dev/null || true
    printf 'GPU_INDEX=%s\nGPU_COUNT=%s\n' "$i" "$NUM_GPUS" >> "$TEMP_FILE"
    chmod --reference="$STAGED_ENV_FILE" "$TEMP_FILE"
    mv "$TEMP_FILE" "$STAGED_ENV_FILE"

    if [ $i -gt 0 ]; then
        log_info "  → Worker $i: SECONDARY (GPU $i of $NUM_GPUS - waits for models)"
    else
        log_info "  → Worker $i: PRIMARY (GPU $i of $NUM_GPUS - downloads models)"
    fi

done

# Generate services for each GPU
for (( i=0; i<$NUM_GPUS; i++ )); do
    COMFY_PORT=$((BASE_COMFY_PORT + i))
    HEALTH_PORT=$((BASE_HEALTH_PORT + 10 + i))
    SERVICE_NAME="worker${i}"
    GPU_ID="${i}"
    DATA_VOLUME="./comfy-data${i}:/data"
    MODELS_VOLUME="${MODELS_HOST_DIR}:/data-models${MODELS_MOUNT_OPTIONS}"
    INPUT_VOLUME="./comfy-input:/opt/comfy/input"
    OUTPUT_VOLUME="./comfy-output:/opt/comfy/output"
    ENV_FILE=".env${i}"

    # Calculate startup delay (worker 0 starts immediately, others with increasing delays)
    STARTUP_DELAY=$((i * 30))

    cat >> "$COMPOSE_OUTPUT" <<EOF
  ${SERVICE_NAME}:
    <<: *worker-base
    container_name: comfy-worker-${i}
    env_file:
      - ${ENV_FILE}
    ports:
      - "${COMFY_PORT}:8188"
      - "${HEALTH_PORT}:8000"
    volumes:
      - ${DATA_VOLUME}
      - ${MODELS_VOLUME}
      - ${INPUT_VOLUME}
      - ${OUTPUT_VOLUME}
    environment:
      - STARTUP_DELAY=${STARTUP_DELAY}
EOF

    if [ "$IS_WSL2" = true ]; then
        # Docker Desktop's WSL2 backend honors NVIDIA_DRIVER_CAPABILITIES the
        # same way native Linux does: `ngx` is what mounts libnvidia-ngx.so.1
        # into the container, and RTX VSR cannot initialize without it.
        # Verified on the Windows 11 / RTX 5090 rig (driver 591.86, engine
        # 29.1.3): absent under compute,utility and present once ngx is added.
        cat >> "$COMPOSE_OUTPUT" <<EOF
      - CUDA_VISIBLE_DEVICES=${GPU_ID}
      - NVIDIA_DRIVER_CAPABILITIES=compute,utility,ngx
EOF
    else
        cat >> "$COMPOSE_OUTPUT" <<EOF
      - NVIDIA_DRIVER_CAPABILITIES=compute,utility,ngx
      - NVIDIA_VISIBLE_DEVICES=${GPU_ID}
    deploy:
      resources:
        reservations:
          devices:
            - driver: nvidia
              capabilities: [gpu]
              device_ids: ['${GPU_ID}']
EOF
    fi

    cat >> "$COMPOSE_OUTPUT" <<EOF
    healthcheck:
      test: ["CMD", "curl", "-f", "http://localhost:8000/health"]
      interval: 30s
      timeout: 30s
      retries: 10
      start_period: 300s

EOF
done

cat >> "$COMPOSE_OUTPUT" << 'UPDATE_CHECKER_EOF'
# Shared network for multi-worker communication
networks:
  default:
    name: comfy-worker-net
UPDATE_CHECKER_EOF

if ! docker compose --project-directory "$STAGE_DIR" -f "$COMPOSE_OUTPUT" config >/dev/null; then
    log_error "Generated Compose configuration is invalid. Existing configuration was not changed."
    exit 1
fi

# Prepare rollback copies before creating directories or replacing files.
for (( i=0; i<$NUM_GPUS; i++ )); do
    GENERATOR_TARGETS+=("$SCRIPT_DIR/.env${i}")
done
GENERATOR_TARGETS+=("$EXISTING_GENERATED_COMPOSE")

for target in "${GENERATOR_TARGETS[@]}"; do
    name="$(basename "$target")"
    if [ -L "$target" ] || { [ -e "$target" ] && [ ! -f "$target" ]; }; then
        log_error "Refusing to replace non-regular configuration target: $target"
        exit 1
    fi
    if [ -f "$target" ]; then
        if ! cp -p "$target" "$ROLLBACK_DIR/$name"; then
            log_error "Could not prepare rollback copy for $name. Existing configuration was not changed."
            exit 1
        fi
    else
        : > "$ROLLBACK_DIR/.new-$name"
    fi
done

# Directory creation is delayed until after Compose validation. Track only
# newly-created leaf directories so a later failure can remove them if empty.
for (( i=0; i<$NUM_GPUS; i++ )); do
    REQUIRED_DIR="$SCRIPT_DIR/comfy-data${i}"
    if [ -e "$REQUIRED_DIR" ] && [ ! -d "$REQUIRED_DIR" ]; then
        log_error "Required data path is not a directory: $REQUIRED_DIR"
        exit 1
    fi
    if [ ! -d "$REQUIRED_DIR" ]; then
        log_info "Creating directory $(basename "$REQUIRED_DIR")..."
        mkdir -p "$REQUIRED_DIR"
        GENERATOR_NEW_DIRS+=("$REQUIRED_DIR")
    fi
done
for REQUIRED_DIR in "$MODELS_HOST_DIR" "$SCRIPT_DIR/comfy-input" "$SCRIPT_DIR/comfy-output"; do
    if [ -e "$REQUIRED_DIR" ] && [ ! -d "$REQUIRED_DIR" ]; then
        log_error "Required shared path is not a directory: $REQUIRED_DIR"
        exit 1
    fi
    if [ ! -d "$REQUIRED_DIR" ]; then
        log_info "Creating directory $REQUIRED_DIR..."
        mkdir -p "$REQUIRED_DIR"
        GENERATOR_NEW_DIRS+=("$REQUIRED_DIR")
    fi
done

if [ -f "$EXISTING_GENERATED_COMPOSE" ]; then
    if ! COMPOSE_BACKUP=$(mktemp "$EXISTING_GENERATED_COMPOSE.bak.XXXXXX"); then
        log_error "Could not allocate a Compose backup file. Existing configuration was not changed."
        exit 1
    fi
    if ! cp -p "$EXISTING_GENERATED_COMPOSE" "$COMPOSE_BACKUP"; then
        log_error "Could not back up existing generated Compose file. Existing configuration was not changed."
        rm -f "$COMPOSE_BACKUP"
        exit 1
    fi
    log_info "Backed up existing Compose file to $(basename "$COMPOSE_BACKUP")"
fi

GENERATOR_APPLY_STARTED=true
for (( i=0; i<$NUM_GPUS; i++ )); do
    if ! mv "$STAGE_DIR/.env${i}" "$SCRIPT_DIR/.env${i}"; then
        log_error "Could not install .env${i}."
        exit 1
    fi
done
if ! mv "$COMPOSE_OUTPUT" "$EXISTING_GENERATED_COMPOSE"; then
    log_error "Could not install generated Compose file."
    exit 1
fi
GENERATOR_APPLY_COMPLETE=true

echo ""
log_success "=============================================="
log_success "   Multi-GPU Configuration Generated!"
log_success "=============================================="
echo ""
log_info "Files created:"
log_info "  • $(basename "$EXISTING_GENERATED_COMPOSE")"
for (( i=0; i<$NUM_GPUS; i++ )); do
    log_info "  • .env${i}"
done
echo ""
log_info "🔧 CONFIGURATION:"
log_info "  • Worker 0 (PRIMARY): Downloads models, uses GPU 0"
if [ $NUM_GPUS -gt 1 ]; then
    log_info "  • Workers 1-$((NUM_GPUS-1)) (SECONDARY): Wait for models"
fi
log_info "  • All workers share $MODELS_HOST_DIR"
if [ "$IS_WSL2" = true ]; then
    log_info "  • WSL2 mode: runtime: nvidia with CUDA_VISIBLE_DEVICES"
else
    log_info "  • Linux mode: NVIDIA_VISIBLE_DEVICES with deploy.resources.devices"
fi
echo ""
log_warn "📝 NEXT STEPS:"
log_warn "1. Edit each .envN file with API_KEY and NFT_TOKEN_ID"
log_warn "   (Same API_KEY OK, but each needs unique NFT_TOKEN_ID)"
log_warn ""
log_warn "2. Start all workers:"
log_warn "   ./worker-start.sh"
log_warn ""
log_warn "3. Stop all workers:"
log_warn "   ./worker-stop.sh"
log_warn ""
log_warn "4. Restart all workers:"
log_warn "   ./worker-restart.sh"
echo ""
log_info "🔍 MONITORING:"
log_info "  View all logs: ./worker-debug.sh"
log_info "  View worker 0: docker compose -f $(basename "$EXISTING_GENERATED_COMPOSE") logs -f worker0"
log_info "  Check status:  docker compose -f $(basename "$EXISTING_GENERATED_COMPOSE") ps"
echo ""
log_info "🌐 PORTS:"
for (( i=0; i<$NUM_GPUS; i++ )); do
    COMFY_PORT=$((BASE_COMFY_PORT + i))
    HEALTH_PORT=$((BASE_HEALTH_PORT + 10 + i))
    log_info "  Worker $i: ComfyUI :${COMFY_PORT}, Health :${HEALTH_PORT}"
done
echo ""
log_info "To use a different Docker image, set WORKER_IMAGE environment variable:"
log_info "  WORKER_IMAGE=sogni/comfy-worker:1.0.169 ./worker-generator.sh"
echo ""
if [ -t 0 ]; then
    read -n 1 -s -r -p "Press any key to exit..."
    echo ""
fi
