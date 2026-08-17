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

expected_spark_boot='COMFY_EXTRA_ARGS="--normalvram --reserve-vram 16 --cuda-malloc --disable-pinned-memory --use-sage-attention --preview-method none"'
expected_spark_env='COMFY_EXTRA_ARGS=--normalvram --reserve-vram 16 --cuda-malloc --disable-pinned-memory --use-sage-attention --preview-method none'

if [[ "${boot_spark_block}" != *"${expected_spark_boot}"* ]]; then
  echo "DGX Spark runtime launch policy drifted from the documented Sage-SM121/unified-memory route" >&2
  exit 1
fi

if [[ "${boot_spark_block}" == *"--use-flash-attention"* ]]; then
  echo "DGX Spark runtime policy requests FlashAttention, which the Spark image does not ship" >&2
  exit 1
fi

if [[ "${env_spark_block}" != *"${expected_spark_env}"* ]]; then
  echo "DGX Spark generated environment launch policy drifted from the runtime policy" >&2
  exit 1
fi

echo "DGX Spark (GB10) allocator configuration is consistent"

# ==============================================================================
# WSL2 must never run with expandable_segments enabled.
#
# The CUDA VMM APIs it depends on are not properly supported under WSL2, and
# PyTorch aborts mid-job with an INTERNAL ASSERT in CUDACachingAllocator.cpp.
# The per-GPU-class tables still enable it for several classes (hopper,
# ada_*, ampere_*, generic), so both scripts carry a platform override that
# runs after the class is resolved. Exercise it with a stubbed `uname`.
# ==============================================================================
stub_dir="$(mktemp -d)"
trap 'rm -rf "${stub_dir}"' EXIT

cat > "${stub_dir}/uname" << 'STUB'
#!/usr/bin/env bash
# Report a WSL2 kernel release regardless of the flag passed.
echo "6.18.33.2-microsoft-standard-WSL2"
STUB
chmod +x "${stub_dir}/uname"

# is_wsl2() must recognise a WSL2 kernel release, and must not fire on Linux.
eval "$(awk '/^is_wsl2\(\) \{/,/^\}/' "${boot_script}")"

if ! PATH="${stub_dir}:${PATH}" is_wsl2; then
  echo "is_wsl2() failed to detect a WSL2 kernel release" >&2
  exit 1
fi

cat > "${stub_dir}/uname" << 'STUB'
#!/usr/bin/env bash
echo "6.8.0-51-generic"
STUB
chmod +x "${stub_dir}/uname"

if PATH="${stub_dir}:${PATH}" is_wsl2; then
  echo "is_wsl2() false-positived on a native Linux kernel release" >&2
  exit 1
fi

# The generated environment must come out with expandable_segments off on WSL2
# for an ada_high-equivalent GPU, which is enabled by default off-WSL2.
cat > "${stub_dir}/uname" << 'STUB'
#!/usr/bin/env bash
echo "6.18.33.2-microsoft-standard-WSL2"
STUB
chmod +x "${stub_dir}/uname"

wsl_env_out="$(PATH="${stub_dir}:${PATH}" bash "${env_script}" rtx4090)"

if [[ "${wsl_env_out}" == *"expandable_segments:True"* ]]; then
  echo "docker-gpu-env.sh emitted expandable_segments:True under WSL2" >&2
  exit 1
fi

if [[ "${wsl_env_out}" != *"expandable_segments:False"* ]]; then
  echo "docker-gpu-env.sh did not emit an expandable_segments setting under WSL2" >&2
  exit 1
fi

# Off-WSL2 the RTX 4090 block keeps its documented native-allocator value.
linux_env_out="$(bash "${env_script}" rtx4090)"

if [[ "${linux_env_out}" != *"expandable_segments:True"* ]]; then
  echo "docker-gpu-env.sh lost the RTX 4090 expandable_segments value off-WSL2" >&2
  exit 1
fi

# The runtime authority must apply the same override after the GPU-class case.
if [[ "$(cat "${boot_script}")" != *'PYTORCH_CUDA_ALLOC_CONF//expandable_segments:True/expandable_segments:False'* ]]; then
  echo "wan_worker_boot.sh is missing the WSL2 expandable_segments override" >&2
  exit 1
fi

echo "WSL2 expandable_segments override is enforced"
