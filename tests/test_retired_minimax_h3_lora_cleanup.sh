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

die() {
  printf '%s\n' "$*" >&2
  return 1
}

retired_name="minimax_h3_turbo_4step_ckpt500.safetensors"

new_case() {
  local name="$1"
  local root="${fixture_root}/${name}"
  mkdir -p -- "${root}/loras"
  printf '%s\n' "${root}"
}

absent_root="$(new_case absent)"
retire_replaced_models "${absent_root}"

exact_root="$(new_case exact)"
printf 'retired-minimax-h3-turbo-fixture\n' > "${exact_root}/loras/${retired_name}"
retire_replaced_models "${exact_root}"
[[ ! -e "${exact_root}/loras/${retired_name}" ]]
retire_replaced_models "${exact_root}"

mismatch_root="$(new_case mismatch)"
printf 'unexpected-file\n' > "${mismatch_root}/loras/${retired_name}"
retire_replaced_models "${mismatch_root}"
[[ ! -e "${mismatch_root}/loras/${retired_name}" ]]

symlink_root="$(new_case symlink)"
printf 'valuable-target\n' > "${symlink_root}/valuable-target"
ln -s -- "../valuable-target" "${symlink_root}/loras/${retired_name}"
retire_replaced_models "${symlink_root}"
[[ ! -L "${symlink_root}/loras/${retired_name}" ]]
[[ "$(cat "${symlink_root}/valuable-target")" == "valuable-target" ]]

directory_root="$(new_case directory)"
mkdir -- "${directory_root}/loras/${retired_name}"
if (set -e; retire_replaced_models "${directory_root}"); then
  echo "non-regular path did not fail" >&2
  exit 1
fi
[[ -d "${directory_root}/loras/${retired_name}" ]]

echo "Retired MiniMax H3 Turbo LoRA cleanup tests passed"
