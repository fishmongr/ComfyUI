#!/bin/bash
#
# Sync NEW models to Cloudflare R2 bucket
#
# NOTE: The following models are ALREADY in R2 (from qwen_image_edit_2511_fp8):
#   - qwen_2.5_vl_7b_fp8_scaled.safetensors (text encoder - shared)
#   - qwen_image_vae.safetensors (VAE - shared)
#   - qwen_image_edit_2511_fp8mixed.safetensors (diffusion model)
#   - Qwen-Image-Edit-2511-Lightning-4steps-V1.0-bf16.safetensors (lightning LoRA)
#
# This script syncs ONLY the new models that are not yet in R2.
#
# Prerequisites:
#   - rclone configured with 'sogni-r2' remote pointing to Cloudflare R2
#   - Models already downloaded locally via download_models.py
#
# Usage:
#   ./scripts/sync_models_to_r2.sh [--all|--ltx2|--ltx23|--ltx23-dev|--qwen-image-2512|--angles-lora|--ltx2-camera-static]
#
# Examples:
#   ./scripts/sync_models_to_r2.sh --all              # Sync all new models
#   ./scripts/sync_models_to_r2.sh --ltx2             # Sync only LTX-2 models
#   ./scripts/sync_models_to_r2.sh --qwen-image-2512  # Sync only Qwen Image 2512 models
#   ./scripts/sync_models_to_r2.sh --angles-lora      # Sync only Multiple Angles LoRA
#

set -e

R2_BUCKET="sogni-r2:safetensor-sogni-ai/ComfyUI"
COMFY_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

# Colors for output
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
BLUE='\033[0;34m'
NC='\033[0m' # No Color

echo_info() {
    echo -e "${GREEN}[INFO]${NC} $1"
}

echo_warn() {
    echo -e "${YELLOW}[WARN]${NC} $1"
}

echo_error() {
    echo -e "${RED}[ERROR]${NC} $1"
}

echo_skip() {
    echo -e "${BLUE}[SKIP]${NC} $1"
}

# Check if rclone is available
if ! command -v rclone &> /dev/null; then
    echo_error "rclone is not installed or not in PATH"
    exit 1
fi

# Check if sogni-r2 remote is configured
if ! rclone listremotes | grep -q "sogni-r2:"; then
    echo_error "rclone remote 'sogni-r2' is not configured"
    echo "Please configure rclone with: rclone config"
    exit 1
fi

sync_file() {
    local local_path="$1"
    local remote_subdir="$2"
    local full_local="$COMFY_ROOT/$local_path"

    if [ -f "$full_local" ]; then
        echo_info "Syncing: $local_path"
        rclone -P copy "$full_local" "$R2_BUCKET/$remote_subdir/"
    else
        echo_warn "File not found: $full_local (skipping)"
    fi
}

# =============================================================================
# LTX-2 19B Models (ALL NEW - none in R2 yet)
# =============================================================================
sync_ltx2() {
    echo ""
    echo "=========================================="
    echo "Syncing LTX-2 19B Models (NEW)"
    echo "=========================================="

    # Diffusion model (~19 GB)
    sync_file "models/diffusion_models/ltx-2-19b-dev-fp8.safetensors" "models/diffusion_models"

    # Text encoder - Gemma 3 12B FP4 (~6.5 GB)
    sync_file "models/text_encoders/gemma_3_12B_it_fp4_mixed.safetensors" "models/text_encoders"

    # Embeddings connectors (~2.86 GB each) - REQUIRED for text encoder to work
    # See: https://github.com/Comfy-Org/ComfyUI/issues/11720
    sync_file "models/text_encoders/ltx-2-19b-embeddings_connector_dev_bf16.safetensors" "models/text_encoders"
    sync_file "models/text_encoders/ltx-2-19b-embeddings_connector_distill_bf16.safetensors" "models/text_encoders"

    # VAE (~2.45 GB) - CORRECT VAE from Kijai/LTXV2_comfy
    sync_file "models/vae/ltx-2-vae.safetensors" "models/vae"

    # Audio VAE (~218 MB) - Enables synchronized audio generation
    sync_file "models/checkpoints/LTX2_audio_vae_bf16.safetensors" "models/checkpoints"

    # Distilled LoRA (~1.5 GB)
    sync_file "models/loras/ltx-2-19b-distilled-lora-384.safetensors" "models/loras"

    # Spatial Upscaler (~996 MB) - For 2-stage generation pipeline
    sync_file "models/latent_upscale_models/ltx-2-spatial-upscaler-x2-1.0.safetensors" "models/latent_upscale_models"
}

# =============================================================================
# Qwen Image 2512 Models (NEW - diffusion + lightning LoRA only)
# NOTE: Text encoder and VAE are already in R2 from qwen_image_edit_2511_fp8
# =============================================================================
sync_qwen_image_2512() {
    echo ""
    echo "=========================================="
    echo "Syncing Qwen Image 2512 Models (NEW)"
    echo "=========================================="
    echo_skip "Text encoder (qwen_2.5_vl_7b_fp8_scaled.safetensors) - already in R2"
    echo_skip "VAE (qwen_image_vae.safetensors) - already in R2"

    # Diffusion model (~13 GB) - NEW
    sync_file "models/diffusion_models/qwen_image_2512_fp8_e4m3fn.safetensors" "models/diffusion_models"

    # Lightning LoRA (~810 MB) - NEW (different from Edit 2511 lightning)
    sync_file "models/loras/Qwen-Image-Lightning-4steps-V1.0.safetensors" "models/loras"
}

# =============================================================================
# Multiple Angles LoRA for Qwen Image Edit 2511 (NEW)
# =============================================================================
sync_angles_lora() {
    echo ""
    echo "=========================================="
    echo "Syncing Multiple Angles LoRA (NEW)"
    echo "=========================================="

    # Multiple Angles LoRA from fal (~850 MB)
    sync_file "models/loras/qwen-image-edit-2511-multiple-angles-lora.safetensors" "models/loras"
}

# =============================================================================
# Z-Image Non-Turbo (NEW - diffusion model only, shares text encoder + VAE)
# =============================================================================
sync_z_image() {
    echo ""
    echo "=========================================="
    echo "Syncing Z-Image (Non-Turbo) Models"
    echo "=========================================="
    echo_skip "Text encoder (qwen_3_4b.safetensors) - already in R2 from z-image-turbo"
    echo_skip "VAE (ae.safetensors) - already in R2 from z-image-turbo"

    # Diffusion model (~12.3 GB) - NEW
    sync_file "models/diffusion_models/z_image_bf16.safetensors" "models/diffusion_models"
}

# =============================================================================
# ACE-Step 1.5 Music Generation
# - SFT: Split files with 4B LM (UNETLoader + DualCLIPLoader, 50+ steps)
# =============================================================================
sync_ace_step() {
    echo ""
    echo "=========================================="
    echo "Syncing ACE-Step 1.5 Models (SFT Split)"
    echo "=========================================="

    # Remove deprecated 1.7B text encoder from R2 and local (replaced by 0.6B + 4B split)
    local old_clip="$COMFY_ROOT/models/clip/qwen_1.7b_ace15.safetensors"
    if [ -f "$old_clip" ]; then
        echo_info "Removing deprecated text encoder (local): qwen_1.7b_ace15.safetensors"
        rm -f "$old_clip"
    fi
    echo_info "Removing deprecated text encoder (R2): models/clip/qwen_1.7b_ace15.safetensors"
    rclone delete "$R2_BUCKET/models/clip/qwen_1.7b_ace15.safetensors" 2>/dev/null || true

    # Remove deprecated base DiT from R2 and local (replaced by SFT variant)
    local old_base="$COMFY_ROOT/models/diffusion_models/acestep_v1.5_base.safetensors"
    if [ -f "$old_base" ]; then
        echo_info "Removing deprecated base DiT (local): acestep_v1.5_base.safetensors"
        rm -f "$old_base"
    fi
    echo_info "Removing deprecated base DiT (R2): models/diffusion_models/acestep_v1.5_base.safetensors"
    rclone delete "$R2_BUCKET/models/diffusion_models/acestep_v1.5_base.safetensors" 2>/dev/null || true

    # Remove deprecated turbo AIO checkpoint from R2 and local
    local old_turbo_aio="$COMFY_ROOT/models/checkpoints/ace_step_1.5_turbo_aio.safetensors"
    if [ -f "$old_turbo_aio" ]; then
        echo_info "Removing deprecated turbo AIO checkpoint (local): ace_step_1.5_turbo_aio.safetensors"
        rm -f "$old_turbo_aio"
    fi
    echo_info "Removing deprecated turbo AIO checkpoint (R2): models/checkpoints/ace_step_1.5_turbo_aio.safetensors"
    rclone delete "$R2_BUCKET/models/checkpoints/ace_step_1.5_turbo_aio.safetensors" 2>/dev/null || true

    # --- SFT Split Files (separate DiT + CLIP + VAE) ---
    # Used by ace_step_1.5_sft workflow via UNETLoader + DualCLIPLoader + VAELoader

    # SFT DiT (Diffusion Model) - ~4.79 GB (from ACE-Step/acestep-v15-sft)
    sync_file "models/diffusion_models/acestep_v1.5_sft.safetensors" "models/diffusion_models"

    # 0.6B Caption Encoder (Qwen3) - ~1.24 GB (DualCLIPLoader clip_name1)
    sync_file "models/clip/qwen_0.6b_ace15.safetensors" "models/clip"

    # 4B Language Model (Qwen3) - ~8.38 GB (DualCLIPLoader clip_name2)
    sync_file "models/clip/qwen_4b_ace15.safetensors" "models/clip"

    # Audio VAE - ~337 MB
    sync_file "models/vae/ace_1.5_vae.safetensors" "models/vae"
}

# =============================================================================
# ACE-Step 1.5 Turbo DiT (fast generation, no CFG)
# =============================================================================
sync_ace_step_turbo() {
    echo ""
    echo "=========================================="
    echo "Syncing ACE-Step 1.5 Turbo DiT"
    echo "=========================================="
    echo_skip "Shared models (0.6B, 4B, VAE) - synced via --ace-step"

    # Turbo DiT (Diffusion Model) - ~4.79 GB
    sync_file "models/diffusion_models/acestep_v1.5_turbo.safetensors" "models/diffusion_models"
}

# =============================================================================
# LTX-2 IC-LoRAs for Video-to-Video Control (NEW)
# =============================================================================
sync_ltx2_ic_loras() {
    echo ""
    echo "=========================================="
    echo "Syncing LTX-2 IC-LoRAs (NEW)"
    echo "=========================================="

    # Canny Control IC-LoRA (~686 MB)
    sync_file "models/loras/ltx-2-19b-ic-lora-canny-control.safetensors" "models/loras"

    # Pose Control IC-LoRA (~686 MB)
    sync_file "models/loras/ltx-2-19b-ic-lora-pose-control.safetensors" "models/loras"

    # Depth Control IC-LoRA (~686 MB)
    sync_file "models/loras/ltx-2-19b-ic-lora-depth-control.safetensors" "models/loras"

    # Detailer IC-LoRA (~686 MB)
    sync_file "models/loras/ltx-2-19b-ic-lora-detailer.safetensors" "models/loras"
}

# =============================================================================
# LTX-2 Camera Control Static LoRA (NEW)
# =============================================================================
sync_ltx2_camera_static() {
    echo ""
    echo "=========================================="
    echo "Syncing LTX-2 Camera Control Static LoRA (NEW)"
    echo "=========================================="

    # Camera Control Static LoRA (~2.21 GB)
    sync_file "models/loras/ltx-2-19b-lora-camera-control-static.safetensors" "models/loras"
}

# =============================================================================
# LTX-2.3 22B Models (NEW - distilled fp8)
# NOTE: Gemma 3 text encoder already in R2 from LTX-2
# =============================================================================
sync_ltx23() {
    echo ""
    echo "=========================================="
    echo "Syncing LTX-2.3 22B Models (NEW)"
    echo "=========================================="
    echo_skip "Text encoder (gemma_3_12B_it_fp4_mixed.safetensors) - already in R2 from LTX-2"

    # Distilled diffusion model fp8 (~23.5 GB)
    sync_file "models/diffusion_models/ltx-2.3-22b-distilled_transformer_only_fp8_scaled.safetensors" "models/diffusion_models"

    # Text projection for 2.3 (~2.31 GB)
    sync_file "models/text_encoders/ltx-2.3_text_projection_bf16.safetensors" "models/text_encoders"

    # Video VAE (~1.45 GB)
    sync_file "models/vae/LTX23_video_vae_bf16.safetensors" "models/vae"

    # Audio VAE (~365 MB) - stored in checkpoints/ for LTXVAudioVAELoader
    sync_file "models/checkpoints/LTX23_audio_vae_bf16.safetensors" "models/checkpoints"

    # Spatial Upscaler 2x (~996 MB)
    sync_file "models/latent_upscale_models/ltx-2.3-spatial-upscaler-x2-1.1.safetensors" "models/latent_upscale_models"
}

# =============================================================================
# LTX-2.3 IC-LoRA Union Control (canny+depth+pose in single LoRA)
# =============================================================================
sync_ltx23_ic_lora_union() {
    echo ""
    echo "=========================================="
    echo "Syncing LTX-2.3 IC-LoRA Union Control"
    echo "=========================================="

    # Union Control IC-LoRA (~654 MB)
    sync_file "models/loras/ltx-2.3-22b-ic-lora-union-control-ref0.5.safetensors" "models/loras"
}

# =============================================================================
# LTX-2.3 ID-LoRA TalkVid-3K (speaker identity transfer)
# =============================================================================
sync_ltx23_id_lora() {
    echo ""
    echo "=========================================="
    echo "Syncing LTX-2.3 ID-LoRA TalkVid-3K"
    echo "=========================================="

    # ID-LoRA TalkVid-3K (~1.16 GB)
    sync_file "models/loras/LTX-2.3-ID-LoRA-TalkVid-3K.safetensors" "models/loras"
}

# =============================================================================
# LTX-2.3 22B Dev Models (NEW - non-distilled fp8)
# NOTE: Shared components already in R2 from LTX-2.3 distilled
# =============================================================================
sync_ltx23_dev() {
    echo ""
    echo "=========================================="
    echo "Syncing LTX-2.3 22B Dev Models"
    echo "=========================================="
    echo_skip "Shared components already in R2 from LTX-2.3 distilled"

    # Dev diffusion model fp8 (~23.5 GB)
    sync_file "models/diffusion_models/ltx-2.3-22b-dev_transformer_only_fp8_scaled.safetensors" "models/diffusion_models"

    # Distilled LoRA for Stage 2 refinement (~2.59 GB)
    sync_file "models/loras/ltx-2.3-22b-distilled-lora-dynamic_fro09_avg_rank_105_bf16.safetensors" "models/loras"
}

# =============================================================================
# Main
# =============================================================================
print_usage() {
    echo "Usage: $0 [--all|--ltx2|--ltx23|--ltx23-id-lora|--qwen-image-2512|--angles-lora|--ltx2-ic-loras|--ltx2-camera-static|--z-image|--ace-step|--ace-step-turbo]"
    echo ""
    echo "Syncs NEW models to R2 (models not already in the bucket)"
    echo ""
    echo "Options:"
    echo "  --all                  Sync all new models"
    echo "  --ltx2                 Sync LTX-2 19B models (diffusion, text encoder, VAE, distilled LoRA)"
    echo "  --ltx23                Sync LTX-2.3 22B models (distilled fp8, text proj, VAE, upscaler)"
    echo "  --ltx23-ic-lora-union  Sync LTX-2.3 IC-LoRA Union Control (canny+depth+pose)"
    echo "  --ltx23-id-lora        Sync LTX-2.3 ID-LoRA TalkVid-3K (speaker identity transfer)"
    echo "  --ltx23-dev            Sync LTX-2.3 22B Dev model (non-distilled fp8)"
    echo "  --qwen-image-2512      Sync Qwen Image 2512 models (diffusion, lightning LoRA)"
    echo "  --angles-lora          Sync Multiple Angles LoRA for Qwen Image Edit 2511"
    echo "  --ltx2-ic-loras        Sync LTX-2 IC-LoRAs (canny, pose, depth, detailer)"
    echo "  --ltx2-camera-static   Sync LTX-2 Camera Control Static LoRA"
    echo "  --z-image              Sync Z-Image non-turbo diffusion model"
    echo "  --ace-step             Sync ACE-Step 1.5 music generation models (SFT + shared)"
    echo "  --ace-step-turbo       Sync ACE-Step 1.5 Turbo DiT only"
    echo ""
    echo "Already in R2 (from qwen_image_edit_2511_fp8 - no need to re-upload):"
    echo "  - qwen_2.5_vl_7b_fp8_scaled.safetensors (text encoder)"
    echo "  - qwen_image_vae.safetensors (VAE)"
    echo "  - qwen_image_edit_2511_fp8mixed.safetensors (diffusion model)"
    echo "  - Qwen-Image-Edit-2511-Lightning-4steps-V1.0-bf16.safetensors (lightning LoRA)"
    echo ""
    echo "Shared with Z-Image Turbo (already in R2):"
    echo "  - qwen_3_4b.safetensors (text encoder)"
    echo "  - ae.safetensors (VAE)"
    echo ""
    echo "R2 Bucket: $R2_BUCKET"
    echo "Local Root: $COMFY_ROOT"
}

if [ $# -eq 0 ]; then
    print_usage
    exit 1
fi

case "$1" in
    --all)
        sync_ltx2
        sync_ltx23
        sync_ltx23_dev
        sync_qwen_image_2512
        sync_angles_lora
        sync_ltx23_ic_lora_union
        sync_ltx23_id_lora
        sync_ltx2_ic_loras
        sync_ltx2_camera_static
        sync_z_image
        sync_ace_step
        sync_ace_step_turbo
        ;;
    --ltx2)
        sync_ltx2
        ;;
    --ltx23)
        sync_ltx23
        ;;
    --ltx23-ic-lora-union)
        sync_ltx23_ic_lora_union
        ;;
    --ltx23-id-lora)
        sync_ltx23_id_lora
        ;;
    --ltx23-dev)
        sync_ltx23_dev
        ;;
    --qwen-image-2512)
        sync_qwen_image_2512
        ;;
    --angles-lora)
        sync_angles_lora
        ;;
    --ltx2-ic-loras)
        sync_ltx2_ic_loras
        ;;
    --ltx2-camera-static)
        sync_ltx2_camera_static
        ;;
    --z-image)
        sync_z_image
        ;;
    --ace-step)
        sync_ace_step
        ;;
    --ace-step-turbo)
        sync_ace_step_turbo
        ;;
    --help|-h)
        print_usage
        exit 0
        ;;
    *)
        echo_error "Unknown option: $1"
        print_usage
        exit 1
        ;;
esac

echo ""
echo_info "Sync complete!"
echo ""
echo "Next steps:"
echo "  1. Update ../sogni-api/src/data/comfy-worker-config.json with new model entries"
echo "  2. R2 URL format: https://pub-5bc58981af9f42659ff8ada57bfea92c.r2.dev/ComfyUI/models/[type]/[filename]"
echo ""
echo "New entries needed in comfy-worker-config.json:"
echo ""
echo "  LTX-2 (ltx2-19b-fp8_shared + ltx2-19b-fp8 + ltx2-19b-fp8_distilled):"
echo "    - models/diffusion_models/ltx-2-19b-dev-fp8.safetensors"
echo "    - models/text_encoders/gemma_3_12B_it_fp4_mixed.safetensors"
echo "    - models/vae/ltx-2-vae.safetensors (CORRECT VAE from Kijai/LTXV2_comfy)"
echo "    - models/checkpoints/LTX2_audio_vae_bf16.safetensors (Audio VAE)"
echo "    - models/loras/ltx-2-19b-distilled-lora-384.safetensors"
echo ""
echo "  Qwen Image 2512 (qwen_image_2512_fp8 + qwen_image_2512_fp8_lightning):"
echo "    - models/diffusion_models/qwen_image_2512_fp8_e4m3fn.safetensors"
echo "    - models/loras/Qwen-Image-Lightning-4steps-V1.0.safetensors"
echo "    (uses existing text_encoder and vae from qwen_image_edit_2511_fp8)"
echo ""
echo "  Multiple Angles LoRA (qwen_image_edit_2511_fp8_angles):"
echo "    - models/loras/qwen-image-edit-2511-multiple-angles-lora.safetensors"
echo ""
