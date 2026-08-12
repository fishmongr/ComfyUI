#!/bin/bash
# Source-checkout compatibility shim. Linux release archives intentionally do
# not package this file because installers through 1.0.159 reject unknown
# top-level files. The canonical image-selection helpers live in the existing,
# allowlisted worker-compose.sh file.

if [ "${SOGNI_WORKER_IMAGE_SELECTOR_SH_LOADED:-0}" = "1" ]; then
  return 0
fi

SOGNI_IMAGE_SELECTOR_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=worker-compose.sh
source "$SOGNI_IMAGE_SELECTOR_DIR/worker-compose.sh"
unset SOGNI_IMAGE_SELECTOR_DIR
