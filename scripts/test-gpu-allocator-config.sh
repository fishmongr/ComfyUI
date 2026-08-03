#!/usr/bin/env bash

set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
boot_script="${repo_root}/scripts/wan_worker_boot.sh"
env_script="${repo_root}/scripts/docker-gpu-env.sh"

boot_ada_block="$({
  awk '/^[[:space:]]*ada_high\)/,/^[[:space:]]*;;/' "${boot_script}"
})"
env_ada_block="$({
  awk '/^[[:space:]]*rtx4090\|ada\)/,/^[[:space:]]*;;/' "${env_script}"
})"

expected_boot='COMFY_EXTRA_ARGS="--normalvram --reserve-vram 4 --cuda-malloc --use-sage-attention"'
expected_env='COMFY_EXTRA_ARGS=--normalvram --reserve-vram 4 --cuda-malloc --use-sage-attention'

if [[ "${boot_ada_block}" != *"${expected_boot}"* ]]; then
  echo "RTX 4090 runtime allocator policy is not cudaMallocAsync" >&2
  exit 1
fi

if [[ "${boot_ada_block}" == *"--disable-cuda-malloc"* ]]; then
  echo "RTX 4090 runtime policy contains conflicting allocator flags" >&2
  exit 1
fi

if [[ "${env_ada_block}" != *"${expected_env}"* ]]; then
  echo "RTX 4090 generated environment allocator policy is not cudaMallocAsync" >&2
  exit 1
fi

if [[ "${env_ada_block}" == *"--disable-cuda-malloc"* ]]; then
  echo "RTX 4090 generated environment contains conflicting allocator flags" >&2
  exit 1
fi

echo "RTX 4090 allocator configuration is consistent"
