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

boot_spark_block="$({
  awk '/^[[:space:]]*spark_unified\)/,/^[[:space:]]*;;/' "${boot_script}" | head -20
})"
env_spark_block="$({
  awk '/^[[:space:]]*gb10\|spark\)/,/^[[:space:]]*;;/' "${env_script}"
})"

expected_spark_boot='COMFY_EXTRA_ARGS="--normalvram --reserve-vram 16 --cuda-malloc --disable-pinned-memory --use-pytorch-cross-attention --preview-method none"'
expected_spark_env='COMFY_EXTRA_ARGS=--normalvram --reserve-vram 16 --cuda-malloc --disable-pinned-memory --use-pytorch-cross-attention --preview-method none'

if [[ "${boot_spark_block}" != *"${expected_spark_boot}"* ]]; then
  echo "DGX Spark runtime launch policy drifted from the documented SDPA/unified-memory route" >&2
  exit 1
fi

if [[ "${boot_spark_block}" == *"--use-sage-attention"* || "${boot_spark_block}" == *"--use-flash-attention"* ]]; then
  echo "DGX Spark runtime policy requests a compiled attention backend that the Spark image does not ship" >&2
  exit 1
fi

if [[ "${env_spark_block}" != *"${expected_spark_env}"* ]]; then
  echo "DGX Spark generated environment launch policy drifted from the runtime policy" >&2
  exit 1
fi

echo "DGX Spark (GB10) allocator configuration is consistent"
