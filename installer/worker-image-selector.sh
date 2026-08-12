#!/bin/bash
# Select the production x86-64 Comfy worker image that matches the installed
# GPUs and NVIDIA driver. Only the two Sogni-managed `latest` references are
# rewritten; custom images and version-pinned releases are always preserved.
# Grace Blackwell systems use a separate unpublished ARM64/Spark image.

if [ "${SOGNI_WORKER_IMAGE_SELECTOR_SH_LOADED:-0}" = "1" ]; then
  return 0
fi
SOGNI_WORKER_IMAGE_SELECTOR_SH_LOADED=1

SOGNI_COMFY_WORKER_IMAGE="sogni/comfy-worker:latest"
SOGNI_COMFY_WORKER_CUDA13_IMAGE="sogni/comfy-worker-cu13:latest"
SOGNI_CUDA13_MIN_DRIVER_MAJOR=580

sogni_worker_image_selector_log() {
  echo "[INFO] $*" >&2
}

sogni_worker_image_selector_warn() {
  echo "[WARN] $*" >&2
}

sogni_worker_image_is_auto_managed() {
  case "${1:-}" in
    "$SOGNI_COMFY_WORKER_IMAGE"|"$SOGNI_COMFY_WORKER_CUDA13_IMAGE") return 0 ;;
    *) return 1 ;;
  esac
}

sogni_worker_host_supports_cuda13_image() {
  local host_arch
  host_arch="$(uname -m 2>/dev/null || true)"
  case "${host_arch,,}" in
    x86_64|amd64) return 0 ;;
    *)
      sogni_worker_image_selector_warn "Host architecture '${host_arch:-unknown}' cannot run the x86-64 CUDA 13 image. Keeping the standard image."
      return 1
      ;;
  esac
}

sogni_worker_gpu_supports_cuda13_image() {
  local gpu_name="${1:-}"

  shopt -s nocasematch
  # GB-prefixed products pair Blackwell GPUs with Grace ARM CPUs. They require
  # the separate ARM64 Spark/Grace image even when the name also says Blackwell.
  if [[ "$gpu_name" =~ (^|[[:space:]])GB[0-9]+([[:space:]]|$) ]] || \
     [[ "$gpu_name" =~ Grace[[:space:]]+Blackwell ]] || \
     [[ "$gpu_name" =~ DGX[[:space:]]+Spark ]]; then
    shopt -u nocasematch
    return 1
  fi

  if [[ "$gpu_name" =~ RTX[[:space:]]+4090([[:space:]]|$) ]] || \
     [[ "$gpu_name" =~ GeForce[[:space:]]+RTX[[:space:]]+50[0-9][0-9]([[:space:]]|$) ]] || \
     [[ "$gpu_name" =~ Blackwell ]] || \
     [[ "$gpu_name" =~ (^|[[:space:]])B(100|200|300)([[:space:]]|$) ]]; then
    shopt -u nocasematch
    return 0
  fi
  shopt -u nocasematch
  return 1
}

# Prints only the selected image on stdout. Diagnostics go to stderr so callers
# may safely capture the result.
sogni_worker_recommended_image() {
  local inventory line gpu_name driver_version driver_major
  local gpu_count=0

  if ! sogni_worker_host_supports_cuda13_image; then
    printf '%s\n' "$SOGNI_COMFY_WORKER_IMAGE"
    return 0
  fi

  if ! command -v nvidia-smi >/dev/null 2>&1; then
    sogni_worker_image_selector_warn "nvidia-smi is unavailable; keeping the standard Comfy worker image."
    printf '%s\n' "$SOGNI_COMFY_WORKER_IMAGE"
    return 0
  fi

  inventory="$(nvidia-smi --query-gpu=name,driver_version --format=csv,noheader 2>/dev/null || true)"
  if [ -z "$inventory" ]; then
    sogni_worker_image_selector_warn "Could not read the NVIDIA GPU/driver inventory; keeping the standard Comfy worker image."
    printf '%s\n' "$SOGNI_COMFY_WORKER_IMAGE"
    return 0
  fi

  while IFS= read -r line; do
    [ -n "$line" ] || continue
    gpu_name="${line%,*}"
    driver_version="${line##*,}"
    gpu_name="$(printf '%s' "$gpu_name" | sed 's/^[[:space:]]*//;s/[[:space:]]*$//')"
    driver_version="$(printf '%s' "$driver_version" | sed 's/^[[:space:]]*//;s/[[:space:]]*$//')"
    driver_major="${driver_version%%.*}"
    gpu_count=$((gpu_count + 1))

    if ! [[ "$driver_major" =~ ^[0-9]+$ ]] || [ "$driver_major" -lt "$SOGNI_CUDA13_MIN_DRIVER_MAJOR" ]; then
      sogni_worker_image_selector_warn "GPU '$gpu_name' uses driver ${driver_version:-unknown}; R580 or newer is required for the CUDA 13 image. Keeping the standard image."
      printf '%s\n' "$SOGNI_COMFY_WORKER_IMAGE"
      return 0
    fi
    if ! sogni_worker_gpu_supports_cuda13_image "$gpu_name"; then
      sogni_worker_image_selector_warn "GPU '$gpu_name' is not in the CUDA 13 optimized Comfy worker hardware set. Keeping the standard image."
      printf '%s\n' "$SOGNI_COMFY_WORKER_IMAGE"
      return 0
    fi
  done <<< "$inventory"

  if [ "$gpu_count" -eq 0 ]; then
    sogni_worker_image_selector_warn "No NVIDIA GPUs were reported; keeping the standard Comfy worker image."
    printf '%s\n' "$SOGNI_COMFY_WORKER_IMAGE"
    return 0
  fi

  sogni_worker_image_selector_log "Detected R580+ on compatible x86 Ada/Blackwell GPU hardware; selecting the CUDA 13 Comfy worker image."
  printf '%s\n' "$SOGNI_COMFY_WORKER_CUDA13_IMAGE"
}

sogni_worker_rewrite_managed_images() {
  local source_file="$1"
  local destination_file="$2"
  local target_image="$3"

  awk -v target="$target_image" '
    function ltrim(value) { sub(/^[[:space:]]+/, "", value); return value }
    function rtrim(value) { sub(/[[:space:]]+$/, "", value); return value }
    {
      line=$0
      if (match(line, /^[[:space:]]*image:[[:space:]]*/)) {
        prefix=substr(line, 1, RLENGTH)
        remainder=substr(line, RLENGTH + 1)
        suffix=""
        if (match(remainder, /[[:space:]]+#[^#]*$/)) {
          suffix=substr(remainder, RSTART)
          remainder=substr(remainder, 1, RSTART - 1)
        }
        remainder=rtrim(ltrim(remainder))
        quote=""
        if (length(remainder) >= 2) {
          first=substr(remainder, 1, 1)
          last=substr(remainder, length(remainder), 1)
          if ((first == "\"" || first == sprintf("%c", 39)) && last == first) {
            quote=first
            remainder=substr(remainder, 2, length(remainder) - 2)
          }
        }
        if (remainder == "sogni/comfy-worker:latest" || remainder == "sogni/comfy-worker-cu13:latest") {
          print prefix quote target quote suffix
          next
        }
      }
      print line
    }
  ' "$source_file" > "$destination_file"
}

# Reconcile a concrete Compose file. The replacement is staged, parsed by
# Docker Compose with the installation directory as its project root, and only
# then moved into place.
sogni_worker_reconcile_compose_image() {
  local compose_file="${1:-}"
  local target_image="${2:-}"
  local compose_dir staged_file

  if [ -z "$compose_file" ] || [ ! -f "$compose_file" ]; then
    sogni_worker_image_selector_warn "Compose file is unavailable; worker image selection was not changed."
    return 1
  fi
  if [ -z "$target_image" ]; then
    target_image="$(sogni_worker_recommended_image)"
  fi
  if ! sogni_worker_image_is_auto_managed "$target_image"; then
    sogni_worker_image_selector_warn "Refusing unsupported automatic worker image: $target_image"
    return 1
  fi

  compose_dir="$(cd "$(dirname "$compose_file")" && pwd -P)"
  compose_file="$compose_dir/$(basename "$compose_file")"
  staged_file="$(mktemp "$compose_dir/.sogni-compose-image.XXXXXX")" || return 1
  if ! sogni_worker_rewrite_managed_images "$compose_file" "$staged_file" "$target_image"; then
    rm -f "$staged_file"
    return 1
  fi

  if cmp -s "$compose_file" "$staged_file"; then
    rm -f "$staged_file"
    return 0
  fi
  if ! docker compose --project-directory "$compose_dir" -f "$staged_file" config >/dev/null 2>&1; then
    sogni_worker_image_selector_warn "The staged Compose image update did not validate; the existing configuration was preserved."
    rm -f "$staged_file"
    return 1
  fi
  if ! chmod --reference="$compose_file" "$staged_file" 2>/dev/null; then
    chmod 644 "$staged_file" 2>/dev/null || true
  fi
  if ! mv -f "$staged_file" "$compose_file"; then
    rm -f "$staged_file"
    return 1
  fi
  sogni_worker_image_selector_log "Updated $(basename "$compose_file") to $target_image."
}
