#!/usr/bin/env bash
# Standard Apple Silicon benchmark matrix (see README.md). Generates the
# workflows from the repo templates, (re)starts ComfyUI with the production
# macOS flags, and records every run in results.jsonl via bench.py.
#
#   bash benchmarks/mac-mps/run-matrix.sh            # krea2 matrix + H3 smoke + H3 540p
#   INCLUDE_FULL=1 bash benchmarks/mac-mps/run-matrix.sh   # ... + H3 1344x768 (hours)
#   ONLY="krea2-q8-1024 h3-q6k-512x288" bash …      # subset by label
set -Eeuo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
BENCH="$ROOT/benchmarks/mac-mps"
PY="${PY:-$ROOT/venv-mac/bin/python}"
WORK="${WORK:-$BENCH/workflows}"
LOG="${LOG:-$BENCH/results.jsonl}"
REPEAT="${REPEAT:-2}"
PORT="${COMFY_PORT:-8188}"
mkdir -p "$WORK"
log() { printf '[matrix %s] %s\n' "$(date '+%H:%M:%S')" "$*"; }

require_file() { [[ -f "$ROOT/$1" ]] || { log "missing $1 — skipping $2"; return 1; }; }

# --- workflow generation ---------------------------------------------------
"$PY" - "$ROOT" "$WORK" <<'EOF'
import json, sys, copy
root, work = sys.argv[1], sys.argv[2]
def load(p): return json.load(open(f"{root}/{p}"))
def dump(w, name): json.dump(w, open(f"{work}/{name}", "w"), indent=1)
KREA_PROMPT = "Editorial portrait of a woman with windswept auburn hair on a misty coastal cliff at sunrise, freckles, knit sweater, soft backlight, 85mm, shallow depth of field, photographic."
H3_PROMPT = ("A young woman with curly red hair stands on a windy pier at golden hour, holding her hat with one hand. "
  "She smiles at the camera and says \"Okay, I think this is going to work.\" then laughs. Waves lap the posts below; gulls call in the distance. "
  "Handheld 35mm, shallow depth of field, warm backlight. Audio: gentle wind, lapping water, distant gulls, her clear voice. No music.")
# Krea 2 Turbo 1024^2, 8 steps, seed 42
base = load("workflows/image/krea2_turbo_t2i.json")
base["45"]["inputs"]["text"] = KREA_PROMPT; base["44"]["inputs"]["seed"] = 42
base["39"]["inputs"]["clip_name"] = "qwen3vl_4b_bf16.safetensors"
for label, unet, gguf in [("krea2-bf16-1024", "krea2_turbo_bf16_timing.safetensors", False), ("krea2-fp16-1024", "krea2_turbo_fp16.safetensors", False),
                          ("krea2-q8-1024", "krea2_turbo-Q8_0.gguf", True), ("krea2-q5km-1024", "krea2_turbo-Q5_K_M.gguf", True),
                          ("krea2-q8fp16-1024", "krea2_turbo-Q8_0.gguf", "fp16"), ("krea2-q5kmfp16-1024", "krea2_turbo-Q5_K_M.gguf", "fp16")]:
    w = copy.deepcopy(base)
    if gguf == "fp16":
        # GGUF weights dequantized straight to fp16 so the matmuls run at the
        # M1/M2 fp16 rate instead of emulated bf16 (ComfyUI-GGUF advanced loader).
        w["46"] = {"class_type": "UnetLoaderGGUFAdvanced", "inputs": {"unet_name": unet, "dequant_dtype": "float16", "patch_dtype": "float16", "patch_on_device": False}}
    elif gguf:
        w["46"] = {"class_type": "UnetLoaderGGUF", "inputs": {"unet_name": unet}}
    else:
        w["46"] = {"class_type": "UNETLoader", "inputs": {"unet_name": unet, "weight_dtype": "default"}}
    w["9"]["inputs"]["filename_prefix"] = f"bench/{label}"
    dump(w, f"{label}.json")
# H3 Turbo T2V
h3 = load("workflows/minimax-h3/t2v_turbo.json")
h3["11"] = {"class_type": "CLIPLoaderGGUF", "inputs": {"clip_name": "qwen3vl_32b_minimax_h3-Q4_K_M.gguf", "type": "minimax"}}
h3["20"]["inputs"]["prompt"] = H3_PROMPT; h3["32"]["inputs"]["noise_seed"] = 42
for label, unet, (wd, ht) in [("h3-q8-512x288", "minimax_h3_fl2va_pruned-Q8_0.gguf", (512, 288)), ("h3-q6k-512x288", "minimax_h3_fl2va_pruned-Q6_K.gguf", (512, 288)),
                               ("h3-q8-960x544", "minimax_h3_fl2va_pruned-Q8_0.gguf", (960, 544)), ("h3-q8-1344x768", "minimax_h3_fl2va_pruned-Q8_0.gguf", (1344, 768))]:
    w = copy.deepcopy(h3)
    w["10"] = {"class_type": "UnetLoaderGGUF", "inputs": {"unet_name": unet}}
    w["20"]["inputs"].update(width=wd, height=ht, length=124)
    w["60"]["inputs"]["filename_prefix"] = f"video/bench/{label}"
    dump(w, f"{label}.json")
print("workflows generated in", work)
EOF

# --- server -----------------------------------------------------------------
start_comfy() {
  pkill -f "main.py --listen 127.0.0.1 --port $PORT" 2>/dev/null || true
  sleep 3
  cd "$ROOT"
  PYTORCH_ENABLE_MPS_FALLBACK=1 DISABLE_COMFYUI_MANAGER_FRONT=1 nohup "$PY" main.py --listen 127.0.0.1 --port "$PORT" --disable-auto-launch --use-pytorch-cross-attention "$@" > "$BENCH/comfy-server.log" 2>&1 &
  for _ in $(seq 1 90); do curl -fsS --max-time 2 "http://127.0.0.1:$PORT/system_stats" >/dev/null 2>&1 && break; sleep 2; done
  log "ComfyUI up (flags: $*)"
}

run() { # label file
  if [[ -n "${ONLY:-}" ]] && ! grep -qw "$1" <<<"$ONLY"; then return 0; fi
  local free; free=$(df -g / | tail -1 | awk '{print $4}')
  if (( free < 60 )); then log "ABORT: only ${free}GB free"; exit 1; fi
  log "run $1 (repeat $REPEAT)"
  "$PY" "$BENCH/bench.py" "$WORK/$1.json" --label "$1" --repeat "$REPEAT" --log "$LOG" --host "127.0.0.1:$PORT" || log "FAILED $1"
}

start_comfy
require_file models/diffusion_models/krea2_turbo_bf16_timing.safetensors krea2-bf16-1024 && run krea2-bf16-1024
require_file models/diffusion_models/krea2_turbo_fp16.safetensors krea2-fp16-1024 && run krea2-fp16-1024
require_file models/diffusion_models/krea2_turbo-Q8_0.gguf krea2-q8-1024 && run krea2-q8-1024
require_file models/diffusion_models/krea2_turbo-Q5_K_M.gguf krea2-q5km-1024 && run krea2-q5km-1024
require_file models/diffusion_models/krea2_turbo-Q8_0.gguf krea2-q8fp16-1024 && run krea2-q8fp16-1024
require_file models/diffusion_models/krea2_turbo-Q5_K_M.gguf krea2-q5kmfp16-1024 && run krea2-q5kmfp16-1024
require_file models/diffusion_models/minimax_h3_fl2va_pruned-Q8_0.gguf h3-q8-512x288 && run h3-q8-512x288
require_file models/diffusion_models/minimax_h3_fl2va_pruned-Q6_K.gguf h3-q6k-512x288 && run h3-q6k-512x288
run h3-q8-960x544
if [[ "${INCLUDE_FULL:-0}" == "1" ]]; then run h3-q8-1344x768; fi
log "MATRIX DONE"
"$PY" "$BENCH/summarize.py" "$LOG"
