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
#   ./scripts/sync_models_to_r2.sh [--all|--minimax-h3|--ltx23|--ltx23-dev|--ltx25|--ltx25-dev|--ltx-control-aux|--qwen-image-2512|--chroma1-hd|--dark-beast|--one-obsession|--angles-lora|--krea2-loras|--ace-step-xl]
#
# Examples:
#   ./scripts/sync_models_to_r2.sh --all              # Sync all new models
#   ./scripts/sync_models_to_r2.sh --minimax-h3      # Sync only MiniMax H3 models
#   ./scripts/sync_models_to_r2.sh --minimax-h3-loras # Sync only the MiniMax H3 LoRA suite
#   ./scripts/sync_models_to_r2.sh --ltx23            # Sync only LTX-2.3 models
#   ./scripts/sync_models_to_r2.sh --ltx25            # Sync official LTX-2.5 distilled models
#   ./scripts/sync_models_to_r2.sh --qwen-image-2512  # Sync only Qwen Image 2512 models
#   ./scripts/sync_models_to_r2.sh --angles-lora      # Sync only Multiple Angles LoRA
#   ./scripts/sync_models_to_r2.sh --krea2-loras      # Sync only the Krea 2 community LoRA suite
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
# Shared LTX-2.3/2.5 control preprocessors
# - Canny and detailer use no auxiliary checkpoints.
# - Depth uses the commercially usable Apache-2.0 V2 Small checkpoint.
# - Pose uses TorchScript for both YOLOX detection and DWPose estimation, so
#   Blackwell workers do not enter the crashing ONNX Runtime CUDA-EP path.
# =============================================================================
LTX_CONTROL_AUX_SYNCED=0
sync_ltx_control_aux() {
    if [ "$LTX_CONTROL_AUX_SYNCED" -eq 1 ]; then
        return
    fi
    LTX_CONTROL_AUX_SYNCED=1

    echo ""
    echo "=========================================="
    echo "Syncing LTX control auxiliary models"
    echo "=========================================="
    sync_file \
        "custom_nodes/comfyui_controlnet_aux/ckpts/depth-anything/Depth-Anything-V2-Small/depth_anything_v2_vits.pth" \
        "custom_nodes/comfyui_controlnet_aux/ckpts/depth-anything/Depth-Anything-V2-Small"
    sync_file \
        "custom_nodes/comfyui_controlnet_aux/ckpts/hr16/yolox-onnx/yolox_l.torchscript.pt" \
        "custom_nodes/comfyui_controlnet_aux/ckpts/hr16/yolox-onnx"
    sync_file \
        "custom_nodes/comfyui_controlnet_aux/ckpts/hr16/DWPose-TorchScript-BatchSize5/dw-ll_ucoco_384_bs5.torchscript.pt" \
        "custom_nodes/comfyui_controlnet_aux/ckpts/hr16/DWPose-TorchScript-BatchSize5"
}

sync_minimax_h3() {
    echo ""
    echo "=========================================="
    echo "Syncing MiniMax H3 models"
    echo "=========================================="
    sync_file "models/diffusion_models/minimax_h3_fl2va_pruned_fp8_scaled.safetensors" "models/diffusion_models"
    # ref2va (reference-to-video) checkpoint; shares the text encoder and both VAEs with fl2va
    sync_file "models/diffusion_models/minimax_h3_ref2va_pruned_fp8_scaled.safetensors" "models/diffusion_models"
    sync_file "models/text_encoders/qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors" "models/text_encoders"
    sync_file "models/vae/minimax_h3_video_vae_fp16.safetensors" "models/vae"
    sync_file "models/vae/minimax_h3_audio_vae_fp32.safetensors" "models/vae"
    # Official full-rank ComfyUI BF16 LightX2V v1.0 4-step 768p LoRA (native 1344x768)
    sync_file "models/loras/minimax_h3_fl2v_turbo_4step_v1.0_768p_comfyui_bf16.safetensors" "models/loras"
    # Dedicated LightX2V Ref2VA/R2V Turbo v0.1 4-step LoRA
    sync_file "models/loras/minimax_h3_ref2v_turbo_4step_v0.1_comfyui_bf16.safetensors" "models/loras"
}

# =============================================================================
# MiniMax H3 user-attachable LoRAs
# Independent of the base checkpoints so a worker can seed just the LoRAs.
# =============================================================================
sync_minimax_h3_loras() {
    echo ""
    echo "=========================================="
    echo "Syncing MiniMax H3 user-attachable LoRAs"
    echo "=========================================="

    # fal Realism People LoRA (~125 MiB). One file covers t2v/i2v/flf2v/r2v.
    # Trigger: r34l1sm.
    sync_file "models/loras/h3-realism-people-t2v-i2v-r2v.safetensors" "models/loras"
    # MisticRain69 VBVR H3 V1 attention-only LoRA (~31 MiB), for t2v/i2v.
    sync_file "models/loras/VBVR_H3_attn_only.safetensors" "models/loras"
    # alcaitiff Mystic XXX V4, canonical pinned BF16 cast (~74 MiB), for
    # t2v/i2v/flf2v. The original FP32 source is retained in persistent storage.
    sync_file "models/loras/MysticXXX_MMH3-V4-bf16.safetensors" "models/loras"
}

# =============================================================================
# Chroma1-HD (final high-resolution Chroma release)
# =============================================================================
sync_chroma1_hd() {
    echo ""
    echo "=========================================="
    echo "Syncing Chroma1-HD Models"
    echo "=========================================="
    echo_skip "Text encoder (t5xxl_fp8_e4m3fn_scaled.safetensors) - already in R2 via flux1_shared"
    echo_skip "VAE (ae.safetensors) - already in R2 via flux1_shared"

    # Diffusion model (~9.19 GB) - NEW
    sync_file "models/diffusion_models/Chroma1-HD-fp8_scaled_defaultloader_hybrid_large_rev2.safetensors" "models/diffusion_models"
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
# Krea 2 Turbo (distilled text-to-image)
# - Qwen3-VL-4B text encoder + diffusion model + alternate Krea 2 Real VAE.
# - Qwen-Image and WAN 2.1 VAEs are already in R2 from existing workflows.
# =============================================================================
sync_krea2_turbo() {
    echo ""
    echo "=========================================="
    echo "Syncing Krea 2 Turbo Models"
    echo "=========================================="
    echo_skip "VAE (qwen_image_vae.safetensors) - already in R2 from qwen_image_edit_2511"
    echo_skip "VAE (wan_2.1_vae.safetensors) - already in R2 from Wan workflows"

    # Diffusion model (~12 GB)
    sync_file "models/diffusion_models/krea2_turbo_fp8_scaled.safetensors" "models/diffusion_models"
    # Text encoder Qwen3-VL-4B (~5 GB)
    sync_file "models/text_encoders/qwen3vl_4b_fp8_scaled.safetensors" "models/text_encoders"
    # Alternate VAE option shared with Dark Beast KREA 2
    sync_file "models/vae/krea2RealVae_v10.safetensors" "models/vae"
}

# =============================================================================
# Krea 2 Identity Edit v1.2 LoRA
# - Requires Krea 2 Turbo base assets and ComfyUI-Krea2Edit custom nodes
# =============================================================================
sync_krea2_identity_edit() {
    echo ""
    echo "=========================================="
    echo "Syncing Krea 2 Identity Edit v1.2 LoRA"
    echo "=========================================="
    echo_skip "Krea 2 Turbo base model, Qwen3-VL encoder, and both VAE options are synced via --krea2-turbo"

    sync_file "models/loras/krea2_identity_edit_v1_2.safetensors" "models/loras"
}

sync_sogni_krea2_identity_edit_alpha() {
    echo ""
    echo "=========================================="
    echo "Syncing Sogni Krea 2 Identity Edit v0.3 Alpha LoRA"
    echo "=========================================="
    echo_skip "Krea 2 Turbo base model, Qwen3-VL encoder, and both VAE options are synced via --krea2-turbo"

    sync_file "models/loras/krea2_identity_edit_sogni_v0_3_alpha.safetensors" "models/loras"
}

# =============================================================================
# Dark Beast community fine-tunes (Z-Image Turbo BF16 + Krea 2 FP8)
# =============================================================================
sync_dark_beast() {
    echo ""
    echo "=========================================="
    echo "Syncing Dark Beast Image Models"
    echo "=========================================="
    echo_skip "Z-Image shared text encoder/VAE - already in R2"
    echo_skip "Krea 2 native VAE (qwen_image_vae.safetensors) - already in R2"
    echo_skip "WAN 2.1 VAE (wan_2.1_vae.safetensors) - already in R2"

    sync_file "models/diffusion_models/dark_beast_z_image_turbo_bf16.safetensors" "models/diffusion_models"
    sync_file "models/diffusion_models/dark_beast_krea2_fp8.safetensors" "models/diffusion_models"
    sync_file "models/text_encoders/qwen3vl_4b_fp8_scaled.safetensors" "models/text_encoders"
    sync_file "models/vae/krea2RealVae_v10.safetensors" "models/vae"
}

# =============================================================================
# One Obsession v22 (Illustrious/SDXL-style checkpoint)
# =============================================================================
sync_one_obsession() {
    echo ""
    echo "=========================================="
    echo "Syncing One Obsession v22 Checkpoint"
    echo "=========================================="

    sync_file "models/checkpoints/oneObsession_v22.safetensors" "models/checkpoints"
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
# ACE-Step 1.5 XL DiTs (4B DiT variants; share existing 0.6B/4B CLIP + VAE)
# =============================================================================
sync_ace_step_xl_sft() {
    echo ""
    echo "=========================================="
    echo "Syncing ACE-Step 1.5 XL SFT DiT"
    echo "=========================================="
    echo_skip "Shared models (0.6B, 4B, VAE) - synced via --ace-step"

    # XL SFT DiT (BF16 Diffusion Model) - ~9.97 GB
    sync_file "models/diffusion_models/acestep_v1.5_xl_sft_bf16.safetensors" "models/diffusion_models"
}

sync_ace_step_xl_turbo() {
    echo ""
    echo "=========================================="
    echo "Syncing ACE-Step 1.5 XL Turbo DiT"
    echo "=========================================="
    echo_skip "Shared models (0.6B, 4B, VAE) - synced via --ace-step"

    # XL Turbo DiT (BF16 Diffusion Model) - ~9.97 GB
    sync_file "models/diffusion_models/acestep_v1.5_xl_turbo_bf16.safetensors" "models/diffusion_models"
}

sync_ace_step_xl() {
    sync_ace_step_xl_sft
    sync_ace_step_xl_turbo
}

# =============================================================================
# MiniMax Music 3 (hierarchical AR music model, 32kHz stereo, up to 5 min)
# Source: https://huggingface.co/Comfy-Org/MiniMax-Music-3
# =============================================================================
sync_minimax_music3() {
    echo ""
    echo "=========================================="
    echo "Syncing MiniMax Music 3 Models"
    echo "=========================================="

    # DiT (FP16 Diffusion Model) - ~4.91 GB
    sync_file "models/diffusion_models/minimax_music3_dit_fp16.safetensors" "models/diffusion_models"

    # Text Encoder (Pruned BF16 - 8B planner + RVQ depth decoder) - ~16.71 GB
    sync_file "models/text_encoders/minimax_music3_text_encoder_pruned_int8_convrot.safetensors" "models/text_encoders"

    # DAV (Flow-VAE Audio Decoder) - ~217 MB
    sync_file "models/vae/minimax_music3_dav.safetensors" "models/vae"
}

# =============================================================================
# LTX-2.3 22B Models (NEW - distilled fp8)
# =============================================================================
sync_ltx23() {
    echo ""
    echo "=========================================="
    echo "Syncing LTX-2.3 22B Models (NEW)"
    echo "=========================================="
    # Text encoder - Gemma 3 12B FP4 (~6.5 GB)
    sync_file "models/text_encoders/gemma_3_12B_it_fp4_mixed.safetensors" "models/text_encoders"

    # Distilled diffusion model fp8 (~23.5 GB)
    sync_file "models/diffusion_models/ltx-2.3-22b-distilled_transformer_only_fp8_scaled.safetensors" "models/diffusion_models"

    # Text projection for 2.3 (~2.31 GB)
    sync_file "models/text_encoders/ltx-2.3_text_projection_bf16.safetensors" "models/text_encoders"

    # Pruned LTX-2.3 video VAE (~1.33 GB). The legacy stock VAE remains in R2
    # for rollback but is no longer part of new-worker downloads.
    sync_file "models/vae/pruna_ltx2.3_vae_comfy_bf16.safetensors" "models/vae"

    # Audio VAE (~365 MB) - stored in checkpoints/ for LTXVAudioVAELoader
    sync_file "models/checkpoints/LTX23_audio_vae_bf16.safetensors" "models/checkpoints"

    # Spatial Upscaler 2x (~996 MB)
    sync_file "models/latent_upscale_models/ltx-2.3-spatial-upscaler-x2-1.1.safetensors" "models/latent_upscale_models"

    sync_ltx_control_aux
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
# LTX-2.3 Transition LoRA (ValiantCat - first/last-frame morph transitions)
# User-attachable via loras: ['transition'] + loraStrengths. Trigger: zhuanchang.
# =============================================================================
sync_ltx23_transition_lora() {
    echo ""
    echo "=========================================="
    echo "Syncing LTX-2.3 Transition LoRA (ValiantCat)"
    echo "=========================================="

    # Transition LoRA (~390 MB)
    sync_file "models/loras/ltx2.3-transition.safetensors" "models/loras"
}

# =============================================================================
# Krea 2 community LoRA suite (user-attachable)
# Available on all four Krea 2 workflows. Most are small bipolar sliders, with
# a few larger positive-only concept LoRAs. Keep them as one target so a partial
# upload is obvious. krea2filterbypass3.safetensors is already in R2 and is not
# re-synced. The BloomGirls file is our bf16 cast of the author's fp32-only
# release (see scripts/cast_safetensors_bf16.py), so R2 is its only source.
# =============================================================================
sync_krea2_loras() {
    echo ""
    echo "=========================================="
    echo "Syncing Krea 2 LoRAs (24 files, ~2.8 GB)"
    echo "=========================================="

    echo_skip "krea2filterbypass3.safetensors - already in R2"

    sync_file "models/loras/krea2_detail_enhancer.safetensors" "models/loras"
    sync_file "models/loras/krea2_scene_complexity.safetensors" "models/loras"
    sync_file "models/loras/krea2_realism.safetensors" "models/loras"
    sync_file "models/loras/krea2_afterlight.safetensors" "models/loras"
    sync_file "models/loras/krea2_warm_light.safetensors" "models/loras"
    sync_file "models/loras/krea2_amateur.safetensors" "models/loras"
    sync_file "models/loras/krea2_breast.safetensors" "models/loras"
    sync_file "models/loras/breast_fake_real_krea2_loraholic.safetensors" "models/loras"
    sync_file "models/loras/nipples_protruding_krea2_loraholic.safetensors" "models/loras"
    sync_file "models/loras/height_krea2_loraholic.safetensors" "models/loras"
    sync_file "models/loras/krea2_weight.safetensors" "models/loras"
    sync_file "models/loras/krea2_skin_tone.safetensors" "models/loras"
    sync_file "models/loras/krea2_wetness.safetensors" "models/loras"
    sync_file "models/loras/krea2_age.safetensors" "models/loras"
    sync_file "models/loras/krea2_skin_detail.safetensors" "models/loras"
    sync_file "models/loras/krea2_candid.safetensors" "models/loras"
    sync_file "models/loras/krea2_zoom.safetensors" "models/loras"
    sync_file "models/loras/krea2_aberrant.safetensors" "models/loras"
    sync_file "models/loras/krea2_mystic_x.safetensors" "models/loras"
    sync_file "models/loras/krea2filterbypass.safetensors" "models/loras"
    sync_file "models/loras/realism_engine_krea2_v3.1.safetensors" "models/loras"
    sync_file "models/loras/pawg_krea2.safetensors" "models/loras"
    sync_file "models/loras/Purple_Grainy_Kr2_AM.safetensors" "models/loras"
    sync_file "models/loras/krea2-bloomgirls-realism-step00004000-bf16.safetensors" "models/loras"
}
# =============================================================================
# LTX-2.3 DR34ML4Y v3 LoRA (community NSFW action LoRA)
# User-attachable via loras: ['dr34ml4y-v3'] + loraStrengths on base i2v,
# i2v_dev, and the 10Eros v1.4 finetune.
# =============================================================================
sync_ltx23_dr34ml4y_lora() {
    echo ""
    echo "=========================================="
    echo "Syncing LTX-2.3 DR34ML4Y v3 LoRA"
    echo "=========================================="

    # DR34ML4Y v3 LoRA (~1.9 GB)
    sync_file "models/loras/DR34ML4Y_LT3X_V3.safetensors" "models/loras"
}

# =============================================================================
# LTX-2.3 IC-LoRA In/Outpainting (official Lightricks - inpaint + outpaint)
# =============================================================================
sync_ltx23_ic_lora_outpaint() {
    echo ""
    echo "=========================================="
    echo "Syncing LTX-2.3 IC-LoRA In/Outpainting (official)"
    echo "=========================================="

    # Official Lightricks In/Outpainting IC-LoRA (~1.31 GB) - inpaint + outpaint
    sync_file "models/loras/ltx-2.3-22b-ic-lora-in-outpainting-0.9.safetensors" "models/loras"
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
# LTX-2.5 22B Official Models (license-gated Lightricks release)
# Uploading these objects requires separate license/access authorization. These
# functions only define exact paths for an explicitly authorized future sync.
# =============================================================================
sync_ltx25() {
    echo ""
    echo "=========================================="
    echo "Syncing LTX-2.5 22B Distilled Models"
    echo "=========================================="

    sync_file "models/text_encoders/gemma4-12b-with-proj-ltx-2.5-comfy-int8-convrot.safetensors" "models/text_encoders"
    sync_file "models/vae/ltx-2.5-video-vae-bf16.safetensors" "models/vae"
    sync_file "models/vae/ltx-2.5-audio-vae-bf16.safetensors" "models/vae"
    sync_file "models/diffusion_models/ltx-2.5-22b-distilled-transformer-comfy-int8-convrot.safetensors" "models/diffusion_models"
    sync_file "models/latent_upscale_models/ltx-2.5-latent-spatial-upscaler-x2-bf16-1.0.safetensors" "models/latent_upscale_models"

    # Official 2.5 control/edit examples reuse these exact 2.3 IC-LoRAs.
    sync_file "models/loras/ltx-2.3-22b-ic-lora-union-control-ref0.5.safetensors" "models/loras"
    sync_file "models/loras/ltx-2.3-22b-ic-lora-in-outpainting-0.9.safetensors" "models/loras"

    sync_ltx_control_aux
}

sync_ltx25_dev() {
    echo ""
    echo "=========================================="
    echo "Syncing LTX-2.5 22B Dev Models"
    echo "=========================================="
    echo_skip "Shared components and spatial upscaler are synced via --ltx25"

    sync_file "models/diffusion_models/ltx-2.5-22b-dev-transformer-comfy-int8-convrot.safetensors" "models/diffusion_models"
    sync_file "models/loras/ltx-2.5-22b-distilled-lora-450-bf16.safetensors" "models/loras"
}

sync_ltx23_10eros() {
    echo ""
    echo "=========================================="
    echo "Syncing LTX-2.3 10Eros v1.4 Models"
    echo "=========================================="
    echo_skip "Text projection + spatial upscaler already in R2 from LTX-2.3 distilled"

    # 10Eros v1.4 full checkpoint - fp8mixed learned (~27.2 GB)
    sync_file "models/checkpoints/10Eros_v1.4_fp8mixed_learned.safetensors" "models/checkpoints"

    # Abliterated Gemma-3-12B text encoder - fp8mixed (~11.9 GB)
    sync_file "models/text_encoders/gemma-3-12b-it-ablit-norms-biproj-fp8mixed.safetensors" "models/text_encoders"

    # DMD distillation LoRA - reshaped r256 (~5.1 GB)
    sync_file "models/loras/LTX2.3_DMD_reshaped_r256.safetensors" "models/loras"
}

# =============================================================================
# Main
# =============================================================================
# =============================================================================
# Apple Silicon (MPS) worker weights
# PyTorch MPS cannot hold fp8/nvfp4 tensors, so Mac workers load the GGUF/bf16
# substitutes listed in worker/src/workflows/platformOverrides.ts. Files with a
# public source are streamed into R2 with `rclone copyurl` (no local disk);
# the Dark Beast bf16 copy is produced locally first with
# scripts/dequantize_fp8_to_bf16.py because the Civitai release is fp8-only.
# =============================================================================
sync_url() {
    local url="$1"
    local remote_path="$2"
    if rclone lsf "$R2_BUCKET/$remote_path" 2>/dev/null | grep -q .; then
        echo_info "Already in R2, skipping: $remote_path"
    else
        echo_info "Streaming to R2: $remote_path"
        rclone -P copyurl "$url" "$R2_BUCKET/$remote_path"
    fi
}

sync_mac_weights() {
    echo_info "=== Apple Silicon (MPS) worker weights ==="
    # Community GGUFs stream straight from Hugging Face into R2.
    # H3 default on Mac: official Comfy-Org int8 convrot (core loaders, all modes).
    sync_url "https://huggingface.co/Comfy-Org/MiniMax-H3/resolve/main/diffusion_models/minimax_h3_fl2va_pruned_int8_convrot.safetensors" "models/diffusion_models/minimax_h3_fl2va_pruned_int8_convrot.safetensors"
    sync_url "https://huggingface.co/Comfy-Org/MiniMax-H3/resolve/main/diffusion_models/minimax_h3_ref2va_pruned_int8_convrot.safetensors" "models/diffusion_models/minimax_h3_ref2va_pruned_int8_convrot.safetensors"
    sync_url "https://huggingface.co/Comfy-Org/MiniMax-H3/resolve/main/text_encoders/qwen3vl_32b_minimax_h3_int8_convrot.safetensors" "models/text_encoders/qwen3vl_32b_minimax_h3_int8_convrot.safetensors"
    # Smaller-memory GGUF fallback (t2v only; needs the vendored ComfyUI-GGUF patches):
    sync_url "https://huggingface.co/unsloth/MiniMax-H3-GGUF/resolve/main/minimax_h3_fl2va_pruned-Q8_0.gguf" "models/diffusion_models/minimax_h3_fl2va_pruned-Q8_0.gguf"
    sync_url "https://huggingface.co/unsloth/MiniMax-H3-GGUF/resolve/main/qwen3vl_32b_minimax_h3-Q4_K_M.gguf" "models/text_encoders/qwen3vl_32b_minimax_h3-Q4_K_M.gguf"
    sync_url "https://huggingface.co/Comfy-Org/Krea-2/resolve/main/text_encoders/qwen3vl_4b_bf16.safetensors" "models/text_encoders/qwen3vl_4b_bf16.safetensors"
    # The Krea 2 family runs 1.5x faster in fp16 on M1/M2 (bf16 is emulated there),
    # so the Mac copies are fp16 casts produced locally first:
    #   python scripts/cast_safetensors_streaming.py models/diffusion_models/krea2_turbo_bf16.safetensors models/diffusion_models/krea2_turbo_fp16.safetensors --dtype fp16
    #   python scripts/cast_safetensors_streaming.py models/diffusion_models/dark_beast_krea2_fp8.safetensors models/diffusion_models/dark_beast_krea2_fp16.safetensors --dtype fp16
    # (krea2_turbo_bf16 comes from Comfy-Org/Krea-2; dark_beast_krea2_fp8 is already in R2.)
    sync_file "models/diffusion_models/krea2_turbo_fp16.safetensors" "models/diffusion_models"
    sync_file "models/diffusion_models/dark_beast_krea2_fp16.safetensors" "models/diffusion_models"
}

print_usage() {
    echo "Usage: $0 [--all|--minimax-h3|--ltx23|--ltx23-id-lora|--ltx25|--ltx25-dev|--ltx-control-aux|--qwen-image-2512|--chroma1-hd|--dark-beast|--one-obsession|--angles-lora|--z-image|--krea2-identity-edit|--sogni-krea2-identity-edit|--ace-step|--ace-step-turbo|--ace-step-xl]"
    echo ""
    echo "Syncs NEW models to R2 (models not already in the bucket)"
    echo ""
    echo "Options:"
    echo "  --all                  Sync all new models"
    echo "  --ltx23                Sync LTX-2.3 22B models (distilled fp8, text proj, VAE, upscaler)"
    echo "  --minimax-h3            Sync MiniMax H3 FL2VA models"
    echo "  --minimax-h3-loras      Sync MiniMax H3 user-attachable LoRAs"
    echo "  --ltx23-ic-lora-union  Sync LTX-2.3 IC-LoRA Union Control (canny+depth+pose)"
    echo "  --ltx23-ic-lora-outpaint  Sync LTX-2.3 IC-LoRA Outpaint (video canvas expansion)"
    echo "  --ltx23-id-lora        Sync LTX-2.3 ID-LoRA TalkVid-3K (speaker identity transfer)"
    echo "  --ltx23-dev            Sync LTX-2.3 22B Dev model (non-distilled fp8)"
    echo "  --ltx23-10eros         Sync LTX-2.3 10Eros v1.4 (checkpoint, ablit TE, DMD LoRA)"
    echo "  --ltx25                Sync official LTX-2.5 22B distilled + shared models"
    echo "  --ltx25-dev            Sync official LTX-2.5 22B Dev + Stage 2 distilled LoRA"
    echo "  --ltx-control-aux      Sync shared Apache-2.0 LTX depth/pose preprocessors"
    echo "  --qwen-image-2512      Sync Qwen Image 2512 models (diffusion, lightning LoRA)"
    echo "  --chroma1-hd           Sync Chroma1-HD diffusion model"
    echo "  --dark-beast           Sync Dark Beast Z-Image Turbo v9 + KREA 2 黑兽 diffusion models"
    echo "  --one-obsession        Sync One Obsession v22 checkpoint"
    echo "  --angles-lora          Sync Multiple Angles LoRA for Qwen Image Edit 2511"
    echo "  --z-image              Sync Z-Image non-turbo diffusion model"
    echo "  --krea2-turbo          Sync Krea 2 Turbo diffusion + Qwen3-VL-4B encoder + Real VAE"
    echo "  --krea2-identity-edit  Sync Krea 2 Identity Edit v1.2 LoRA"
    echo "  --sogni-krea2-identity-edit  Sync Sogni Krea 2 Identity Edit v0.3 Alpha LoRA"
    echo "  --ace-step             Sync ACE-Step 1.5 music generation models (SFT + shared)"
    echo "  --ace-step-turbo       Sync ACE-Step 1.5 Turbo DiT only"
    echo "  --minimax-music3       Sync MiniMax Music 3 (DiT + text encoder + DAV VAE)"
    echo "  --ace-step-xl          Sync ACE-Step 1.5 XL SFT + XL Turbo DiTs"
    echo "  --ace-step-xl-sft      Sync ACE-Step 1.5 XL SFT DiT only"
    echo "  --ace-step-xl-turbo    Sync ACE-Step 1.5 XL Turbo DiT only"
    echo "  --mac-weights          Sync the Apple Silicon (MPS) worker substitutes: H3 GGUFs, Krea 2 bf16, Dark Beast bf16 (not part of --all)"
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
        sync_minimax_h3
        sync_minimax_h3_loras
        sync_ltx23
        sync_ltx23_dev
        sync_ltx23_10eros
        sync_ltx25
        sync_ltx25_dev
        sync_qwen_image_2512
        sync_angles_lora
        sync_ltx23_ic_lora_union
        sync_ltx23_ic_lora_outpaint
        sync_ltx23_transition_lora
        sync_ltx23_dr34ml4y_lora
        sync_ltx23_id_lora
        sync_z_image
        sync_krea2_turbo
        sync_krea2_identity_edit
        sync_sogni_krea2_identity_edit_alpha
        sync_krea2_loras
        sync_dark_beast
        sync_one_obsession
        sync_chroma1_hd
        sync_ace_step
        sync_ace_step_turbo
        sync_ace_step_xl
        sync_minimax_music3
        ;;
    --ltx23)
        sync_ltx23
        ;;
    --minimax-h3)
        sync_minimax_h3
        ;;
    --mac-weights)
        sync_mac_weights
        ;;
    --minimax-h3-loras)
        sync_minimax_h3_loras
        ;;
    --ltx23-ic-lora-union)
        sync_ltx23_ic_lora_union
        ;;
    --ltx23-ic-lora-outpaint)
        sync_ltx23_ic_lora_outpaint
        ;;
    --ltx23-transition-lora)
        sync_ltx23_transition_lora
        ;;
    --ltx23-dr34ml4y-lora)
        sync_ltx23_dr34ml4y_lora
        ;;
    --ltx23-id-lora)
        sync_ltx23_id_lora
        ;;
    --ltx23-dev)
        sync_ltx23_dev
        ;;
    --ltx23-10eros)
        sync_ltx23_10eros
        ;;
    --ltx25)
        sync_ltx25
        ;;
    --ltx25-dev)
        sync_ltx25_dev
        ;;
    --ltx-control-aux)
        sync_ltx_control_aux
        ;;
    --qwen-image-2512)
        sync_qwen_image_2512
        ;;
    --chroma1-hd)
        sync_chroma1_hd
        ;;
    --dark-beast)
        sync_dark_beast
        ;;
    --one-obsession)
        sync_one_obsession
        ;;
    --angles-lora)
        sync_angles_lora
        ;;
    --z-image)
        sync_z_image
        ;;
    --krea2-turbo)
        sync_krea2_turbo
        ;;
    --sogni-krea2-identity-edit)
        sync_sogni_krea2_identity_edit_alpha
        ;;
    --krea2-identity-edit)
        sync_krea2_identity_edit
        ;;
    --krea2-loras)
        sync_krea2_loras
        ;;
    --ace-step)
        sync_ace_step
        ;;
    --ace-step-turbo)
        sync_ace_step_turbo
        ;;
    --ace-step-xl)
        sync_ace_step_xl
        ;;
    --ace-step-xl-sft)
        sync_ace_step_xl_sft
        ;;
    --minimax-music3)
        sync_minimax_music3
        ;;
    --ace-step-xl-turbo)
        sync_ace_step_xl_turbo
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
echo "  Qwen Image 2512 (qwen_image_2512_fp8 + qwen_image_2512_fp8_lightning):"
echo "    - models/diffusion_models/qwen_image_2512_fp8_e4m3fn.safetensors"
echo "    - models/loras/Qwen-Image-Lightning-4steps-V1.0.safetensors"
echo "    (uses existing text_encoder and vae from qwen_image_edit_2511_fp8)"
echo ""
echo "  Multiple Angles LoRA (qwen_image_edit_2511_fp8_angles):"
echo "    - models/loras/qwen-image-edit-2511-multiple-angles-lora.safetensors"
echo ""
echo "  Chroma1-HD (chroma1-hd_fp8_scaled):"
echo "    - models/diffusion_models/Chroma1-HD-fp8_scaled_defaultloader_hybrid_large_rev2.safetensors"
echo "    (uses existing flux1_shared text encoder and VAE files)"
echo ""
echo "  Dark Beast image fine-tunes:"
echo "    - models/diffusion_models/dark_beast_z_image_turbo_bf16.safetensors"
echo "    - models/diffusion_models/dark_beast_krea2_fp8.safetensors"
echo "    - models/text_encoders/qwen3vl_4b_fp8_scaled.safetensors"
echo "    - models/vae/krea2RealVae_v10.safetensors"
echo "    (uses existing Z-Image shared files and qwen_image_vae.safetensors)"
echo ""
echo "  One Obsession v22:"
echo "    - models/checkpoints/oneObsession_v22.safetensors"
echo ""
echo "  ACE-Step 1.5 XL (ace_step_1.5_xl_sft + ace_step_1.5_xl_turbo):"
echo "    - models/diffusion_models/acestep_v1.5_xl_sft_bf16.safetensors"
echo "    - models/diffusion_models/acestep_v1.5_xl_turbo_bf16.safetensors"
echo "    (uses existing ACE-Step 1.5 shared CLIP and VAE files)"
echo ""
