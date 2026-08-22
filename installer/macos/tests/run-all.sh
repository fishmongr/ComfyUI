#!/bin/bash
# Runs every macOS installer test. Safe on a developer Mac: nothing is
# installed, no agent is loaded, no multi-GB artifact is downloaded.
set -Eeuo pipefail

TESTS_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
status=0
for t in test-shell-syntax.sh test-build-unsigned.sh test-cli-offline.sh test-runner-lifecycle.sh; do
  echo "=== ${t}"
  if bash "${TESTS_DIR}/${t}"; then
    :
  else
    echo "=== ${t}: FAILED" >&2
    status=1
  fi
done
exit "${status}"
