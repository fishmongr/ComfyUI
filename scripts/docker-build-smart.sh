#!/bin/bash
# Smart Docker build script - examines errors and attempts fixes
cd /mnt/c/Users/markl/Documents/git/ComfyUI

LOG_FILE="docker-build.log"
MAX_ATTEMPTS=10
ATTEMPT=1

log() {
    echo "[$(date '+%Y-%m-%d %H:%M:%S')] $1" | tee -a build-progress.log
}

log "=========================================="
log "Smart Docker Build Started"
log "=========================================="

while [ $ATTEMPT -le $MAX_ATTEMPTS ]; do
    log ""
    log "=== ATTEMPT $ATTEMPT of $MAX_ATTEMPTS ==="
    
    # Run the build
    docker build -f Dockerfile.wan-worker -t sogni/comfy-worker:local . 2>&1 | tee "$LOG_FILE"
    EXIT_CODE=${PIPESTATUS[0]}
    
    if [ $EXIT_CODE -eq 0 ]; then
        log "SUCCESS! Build completed on attempt $ATTEMPT"
        log "Testing container..."
        docker run --rm --gpus all sogni/comfy-worker:local echo "Container works!" 2>&1 | tee -a build-progress.log
        log "DONE. Image ready: sogni/comfy-worker:local"
        exit 0
    fi
    
    log "Build failed with exit code $EXIT_CODE"
    
    # Examine the error
    ERROR_TAIL=$(tail -50 "$LOG_FILE")
    
    # Check for specific errors and apply fixes
    if echo "$ERROR_TAIL" | grep -q "string indices must be integers"; then
        log "DETECTED: pip TypeError bug"
        log "FIX: Purging pip cache and retrying..."
        docker builder prune -f 2>/dev/null
        sleep 5
        
    elif echo "$ERROR_TAIL" | grep -q "AttributeError.*read"; then
        log "DETECTED: Corrupted wheel download"
        log "FIX: Clearing Docker build cache for failed layer..."
        docker builder prune -f 2>/dev/null
        sleep 10
        
    elif echo "$ERROR_TAIL" | grep -q "Killed\|signal 9\|exit code: 137"; then
        log "DETECTED: Out of memory (OOM)"
        log "FIX: Waiting for memory to free up..."
        sleep 60
        
    elif echo "$ERROR_TAIL" | grep -q "Could not connect\|Connection reset\|timed out"; then
        log "DETECTED: Network error"
        log "FIX: Waiting for network to stabilize..."
        sleep 30
        
    else
        log "UNKNOWN ERROR - dumping last 30 lines:"
        tail -30 "$LOG_FILE" | tee -a build-progress.log
        log "Waiting 30 seconds before retry..."
        sleep 30
    fi
    
    ATTEMPT=$((ATTEMPT + 1))
done

log "=========================================="
log "FAILED after $MAX_ATTEMPTS attempts"
log "Check docker-build.log for details"
log "=========================================="
exit 1

