#!/usr/bin/env bash

set -Eeuo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
boot_script="${repo_root}/scripts/wan_worker_boot.sh"
fixture_root="$(mktemp -d)"
trap 'rm -rf -- "${fixture_root}"' EXIT

function_source="$(awk '
  /^retire_replaced_models\(\) \{/ { capture = 1 }
  capture { print }
  capture && /^\}/ { exit }
' "${boot_script}")"

if [[ -z "${function_source}" ]]; then
  echo "retire_replaced_models was not found in ${boot_script}" >&2
  exit 1
fi

eval "${function_source}"

log() {
  :
}

# Must match scripts/wan_worker_boot.sh: die() exits, it does not return. A
# stub that returns instead lets the loop continue past a refused path, and
# makes the function's exit status depend on which entry happens to be last.
die() {
  printf '%s\n' "$*" >&2
  exit 1
}

retired_names=(
  "minimax_h3_turbo_4step_ckpt500.safetensors"
  "minimax_h3_fl2v_lightx2v_turbo_4step_v0.1_comfy.safetensors"
  "minimax_h3_fl2v_turbo_8step_v1.0_comfyui_bf16.safetensors"
  "minimax_h3_fl2v_turbo_4step_v1.0_768p_comfyui_bf16.safetensors"
)

# Assets the shipped Turbo templates still load. Cleanup must never touch these.
protected_names=(
  "minimax_h3_fl2v_turbo_4step_v1.1_768p_comfyui_bf16.safetensors"
  "minimax_h3_ref2v_turbo_4step_v0.1_comfyui_bf16.safetensors"
)

new_case() {
  local name="$1"
  local root="${fixture_root}/${name}"
  mkdir -p -- "${root}/loras"
  printf '%s\n' "${root}"
}

absent_root="$(new_case absent)"
retire_replaced_models "${absent_root}"

exact_root="$(new_case exact)"
for retired_name in "${retired_names[@]}"; do
  printf 'retired-minimax-h3-turbo-fixture\n' > "${exact_root}/loras/${retired_name}"
done
for protected_name in "${protected_names[@]}"; do
  printf 'in-service-minimax-h3-turbo-lora\n' > "${exact_root}/loras/${protected_name}"
done
retire_replaced_models "${exact_root}"
for retired_name in "${retired_names[@]}"; do
  [[ ! -e "${exact_root}/loras/${retired_name}" ]]
done
for protected_name in "${protected_names[@]}"; do
  [[ -f "${exact_root}/loras/${protected_name}" ]]
  [[ "$(cat "${exact_root}/loras/${protected_name}")" == "in-service-minimax-h3-turbo-lora" ]]
done
retire_replaced_models "${exact_root}"
for protected_name in "${protected_names[@]}"; do
  [[ -f "${exact_root}/loras/${protected_name}" ]]
done

mismatch_root="$(new_case mismatch)"
retired_name="${retired_names[1]}"
printf 'unexpected-file\n' > "${mismatch_root}/loras/${retired_name}"
retire_replaced_models "${mismatch_root}"
[[ ! -e "${mismatch_root}/loras/${retired_name}" ]]

symlink_root="$(new_case symlink)"
retired_name="${retired_names[1]}"
printf 'valuable-target\n' > "${symlink_root}/valuable-target"
ln -s -- "../valuable-target" "${symlink_root}/loras/${retired_name}"
retire_replaced_models "${symlink_root}"
[[ ! -L "${symlink_root}/loras/${retired_name}" ]]
[[ "$(cat "${symlink_root}/valuable-target")" == "valuable-target" ]]

# A directory at any retired path must abort cleanup, whatever its position in
# the list, and must never be removed.
for index in "${!retired_names[@]}"; do
  retired_name="${retired_names[index]}"
  directory_root="$(new_case "directory-${index}")"
  mkdir -- "${directory_root}/loras/${retired_name}"
  for protected_name in "${protected_names[@]}"; do
    printf 'in-service-minimax-h3-turbo-lora\n' > "${directory_root}/loras/${protected_name}"
  done
  if (set -e; retire_replaced_models "${directory_root}"); then
    echo "non-regular path at index ${index} did not fail" >&2
    exit 1
  fi
  [[ -d "${directory_root}/loras/${retired_name}" ]]
  for protected_name in "${protected_names[@]}"; do
    [[ -f "${directory_root}/loras/${protected_name}" ]]
  done
done

echo "Retired MiniMax H3 Turbo LoRA cleanup tests passed"
