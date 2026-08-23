#!/bin/bash
# Exercises the sogni-worker CLI against a fake, un-bootstrapped install with no
# LaunchAgent loaded, no credentials and no worker listening. Everything must
# degrade gracefully; nothing is installed, launched, or written to the real
# Keychain / home directory.
set -Eeuo pipefail

MACOS_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TEST_ROOT="$(mktemp -d -t sogni-macos-cli-test)"
trap 'rm -rf "${TEST_ROOT}"' EXIT

fail() {
  echo "FAIL: $*" >&2
  exit 1
}

VERSION="$(tr -d '[:space:]' < "${MACOS_DIR}/VERSION")"

# --- fake root-owned layout (owned by us here) --------------------------------
FAKE_ROOT="${TEST_ROOT}/Sogni/Worker"
REL="${FAKE_ROOT}/releases/${VERSION}"
mkdir -p "${REL}/bin" "${REL}/lib" "${REL}/etc" "${REL}/comfy/worker/dist"
cp "${MACOS_DIR}/bin/sogni-worker" "${REL}/bin/sogni-worker"
cp "${MACOS_DIR}/bin/sogni-worker-run" "${REL}/bin/sogni-worker-run"
cp "${MACOS_DIR}/lib/install-lib.sh" "${REL}/lib/install-lib.sh"
cp "${MACOS_DIR}/com.sogni.worker.plist" "${REL}/etc/com.sogni.worker.plist"
chmod 755 "${REL}/bin/"*
printf '%s\n' "${VERSION}" > "${REL}/VERSION"
cat > "${REL}/release.env" <<EOF
PKG_VERSION="${VERSION}"
WORKER_VERSION="0.0.0-test"
GIT_REVISION="0000000000000000000000000000000000000000"
PYTHON_VERSION="3.12.13"
MIN_RAM_GB="16"
DISK_HEADROOM_GB="20"
EOF
ln -s "${REL}" "${FAKE_ROOT}/current"

# --- fake home --------------------------------------------------------------------
FAKE_HOME="${TEST_ROOT}/home"
mkdir -p "${FAKE_HOME}/Library/LaunchAgents"
export HOME="${FAKE_HOME}"
export SOGNI_WORKER_ROOT="${FAKE_ROOT}"
export SOGNI_WORKER_HOME="${FAKE_HOME}/Library/Application Support/Sogni/Worker"
export SOGNI_WORKER_PLIST="${FAKE_HOME}/Library/LaunchAgents/com.sogni.worker.plist"
# A service name nothing has ever stored under, so Keychain lookups are misses
# and no real credential is read.
export SOGNI_WORKER_KEYCHAIN_SERVICE="com.sogni.worker.offline-test.$$"
export SOGNI_WORKER_RELEASE_URL="http://127.0.0.1:9/unreachable"

CLI="${FAKE_ROOT}/current/bin/sogni-worker"

run() {
  # run <expected-exit> <args...>; stdout+stderr captured in ${OUT}
  local expected="$1"; shift
  set +e
  OUT="$("${CLI}" "$@" 2>&1 < /dev/null)"
  local rc=$?
  set -e
  if [ "${expected}" = "nonzero" ]; then
    [ "${rc}" -ne 0 ] || fail "sogni-worker $* should fail but exited 0:
${OUT}"
  else
    [ "${rc}" -eq "${expected}" ] || fail "sogni-worker $* exited ${rc}, expected ${expected}:
${OUT}"
  fi
}

assert_out() {
  printf '%s' "${OUT}" | grep -q -- "$1" || fail "expected output to contain '$1':
${OUT}"
}

run 0 help;                 assert_out "Usage: sogni-worker"
run 0 --help;               assert_out "Usage: sogni-worker"
run 0 version;              assert_out "sogni-worker ${VERSION}"; assert_out "0.0.0-test"
run 2 definitely-not-a-cmd; assert_out "unknown command"

# status with nothing installed, nothing running, no credentials
run 0 status
assert_out "Sogni Worker ${VERSION}"
assert_out "API key: MISSING"
assert_out "agent        not installed"
assert_out "/health -> unreachable"
assert_out "/control/status -> unreachable"

# doctor --dry-run never fails, even with no venv / node / agent
run 0 doctor --dry-run
assert_out "Summary:"
assert_out "venv python missing"
assert_out "Bundled node missing"
assert_out "LaunchAgent not installed"
assert_out "No API key in Keychain"

# doctor without --dry-run must report failure on this fake install
run nonzero doctor
assert_out "Summary:"

# config management (data/config.json written with plutil-validated JSON)
run 0 set-env staging
CONFIG="${SOGNI_WORKER_HOME}/data/config.json"
[ -f "${CONFIG}" ] || fail "set-env did not create ${CONFIG}"
plutil -convert json -o /dev/null "${CONFIG}" >/dev/null 2>&1 || fail "config.json is not valid JSON"
[ "$(plutil -extract env raw -o - "${CONFIG}")" = "staging" ] || fail "config env != staging"
run nonzero set-env bogus;  assert_out "usage: sogni-worker set-env"
run 0 set-network fast
[ "$(plutil -extract network raw -o - "${CONFIG}")" = "fast" ] || fail "config network != fast"
[ "$(plutil -extract env raw -o - "${CONFIG}")" = "staging" ] || fail "set-network clobbered env"
run nonzero set-network turbo
run 0 status;               assert_out "staging / fast"
assert_out "policy       on-battery off, idle-only off (always), pause-when-throttled on, min-free off, release-models off"

# power policy: set-policy merges into config.json without clobbering env/network
run nonzero set-policy;     assert_out "usage: sogni-worker set-policy"
run nonzero set-policy --on-battery maybe;     assert_out "expects on|off"
run nonzero set-policy --idle-only ten;        assert_out "whole number of minutes"
run nonzero set-policy --pause-when-throttled 2
run nonzero set-policy --min-free lots;        assert_out "whole number of GB"
run nonzero set-policy --min-free 24.5;        assert_out "whole number of GB"
run nonzero set-policy --release-models maybe; assert_out "--release-models expects on|off"
run nonzero set-policy --bogus
[ "$(plutil -extract runOnBattery raw -o - "${CONFIG}" 2>/dev/null || true)" = "" ] || fail "rejected set-policy must not write"
[ "$(plutil -extract minFreeGb raw -o - "${CONFIG}" 2>/dev/null || true)" = "" ] || fail "rejected --min-free must not write"
run 0 set-policy --on-battery on --idle-only 15
assert_out "on-battery on, idle-only 15 min, pause-when-throttled on, min-free off, release-models off"
plutil -convert json -o /dev/null "${CONFIG}" >/dev/null 2>&1 || fail "config.json is not valid JSON after set-policy"
[ "$(plutil -extract runOnBattery raw -o - "${CONFIG}")" = "true" ] || fail "config runOnBattery != true"
[ "$(plutil -extract idleOnlyMinutes raw -o - "${CONFIG}")" = "15" ] || fail "config idleOnlyMinutes != 15"
plutil -extract pauseWhenThrottled raw -o - "${CONFIG}" >/dev/null 2>&1 && fail "an unset policy key must not be written"
plutil -extract minFreeGb raw -o - "${CONFIG}" >/dev/null 2>&1 && fail "an unset minFreeGb must not be written"
plutil -extract releaseModelsBetweenJobs raw -o - "${CONFIG}" >/dev/null 2>&1 && fail "an unset releaseModelsBetweenJobs must not be written"
[ "$(plutil -extract env raw -o - "${CONFIG}")" = "staging" ] || fail "set-policy clobbered env"
[ "$(plutil -extract network raw -o - "${CONFIG}")" = "fast" ] || fail "set-policy clobbered network"
run 0 set-policy --pause-when-throttled off --idle-only 007
assert_out "on-battery on, idle-only 7 min, pause-when-throttled off, min-free off, release-models off"
[ "$(plutil -extract pauseWhenThrottled raw -o - "${CONFIG}")" = "false" ] || fail "config pauseWhenThrottled != false"
[ "$(plutil -extract idleOnlyMinutes raw -o - "${CONFIG}")" = "7" ] || fail "idleOnlyMinutes was not normalised to 7"
[ "$(plutil -extract runOnBattery raw -o - "${CONFIG}")" = "true" ] || fail "second set-policy clobbered runOnBattery"
# Sharing the Mac with Studio Pro: release-models + min-free merge with the other keys.
run 0 set-policy --release-models on --min-free 024
assert_out "on-battery on, idle-only 7 min, pause-when-throttled off, min-free 24 GB, release-models on"
plutil -convert json -o /dev/null "${CONFIG}" >/dev/null 2>&1 || fail "config.json is not valid JSON after --release-models/--min-free"
[ "$(plutil -extract releaseModelsBetweenJobs raw -o - "${CONFIG}")" = "true" ] || fail "config releaseModelsBetweenJobs != true"
[ "$(plutil -extract minFreeGb raw -o - "${CONFIG}")" = "24" ] || fail "minFreeGb was not normalised to 24"
[ "$(plutil -extract runOnBattery raw -o - "${CONFIG}")" = "true" ] || fail "--release-models clobbered runOnBattery"
[ "$(plutil -extract idleOnlyMinutes raw -o - "${CONFIG}")" = "7" ] || fail "--release-models clobbered idleOnlyMinutes"
[ "$(plutil -extract pauseWhenThrottled raw -o - "${CONFIG}")" = "false" ] || fail "--release-models clobbered pauseWhenThrottled"
[ "$(plutil -extract env raw -o - "${CONFIG}")" = "staging" ] || fail "--release-models clobbered env"
run 0 set-policy --min-free 0
assert_out "min-free off, release-models on"
[ "$(plutil -extract minFreeGb raw -o - "${CONFIG}")" = "0" ] || fail "minFreeGb 0 is written explicitly (overrides a plist default)"
run 0 set-policy --release-models off
assert_out "min-free off, release-models off"
[ "$(plutil -extract releaseModelsBetweenJobs raw -o - "${CONFIG}")" = "false" ] || fail "config releaseModelsBetweenJobs != false"
run 0 set-policy --on-battery off --idle-only 0
assert_out "on-battery off, idle-only off (always), pause-when-throttled off, min-free off, release-models off"
# set-env / set-network keep the policy keys (same merge in the other direction)
run 0 set-env production
[ "$(plutil -extract pauseWhenThrottled raw -o - "${CONFIG}")" = "false" ] || fail "set-env clobbered pauseWhenThrottled"
[ "$(plutil -extract idleOnlyMinutes raw -o - "${CONFIG}")" = "0" ] || fail "set-env clobbered idleOnlyMinutes"
[ "$(plutil -extract releaseModelsBetweenJobs raw -o - "${CONFIG}")" = "false" ] || fail "set-env clobbered releaseModelsBetweenJobs"
[ "$(plutil -extract minFreeGb raw -o - "${CONFIG}")" = "0" ] || fail "set-env clobbered minFreeGb"
run 0 set-network relaxed
[ "$(plutil -extract runOnBattery raw -o - "${CONFIG}")" = "false" ] || fail "set-network clobbered runOnBattery"
[ "$(plutil -extract releaseModelsBetweenJobs raw -o - "${CONFIG}")" = "false" ] || fail "set-network clobbered releaseModelsBetweenJobs"
run 0 status;               assert_out "production / relaxed"; assert_out "policy       on-battery off, idle-only off (always), pause-when-throttled off, min-free off, release-models off"

# control endpoints without a token file
run nonzero pause;          assert_out "control token not found"
run nonzero resume;         assert_out "control token not found"

# lifecycle without a LaunchAgent plist
run nonzero start;          assert_out "LaunchAgent not installed"
run nonzero restart;        assert_out "LaunchAgent not installed"
run 0 stop;                 assert_out "not running"
run nonzero logs;           assert_out "no log yet"

# update against an unreachable manifest must fail cleanly, never sudo
run nonzero update --check; assert_out "could not fetch"

# login with a bad env is rejected before any prompt / network / keychain write
run nonzero login --env mars --api-key x --no-validate; assert_out "unsupported env"
# login on a non-tty without --api-key must refuse rather than hang
run nonzero login --no-validate;                       assert_out "stdin is not a terminal"

# Render the LaunchAgent plist for the fake home the way postinstall does, then
# re-run status/doctor: the label is not loaded in launchd, so launchctl print
# fails and the CLI must report "not-loaded" instead of erroring.
sed -e "s|__SOGNI_ROOT__|${FAKE_ROOT}|g" -e "s|__WORKER_HOME__|${SOGNI_WORKER_HOME}|g" \
  "${REL}/etc/com.sogni.worker.plist" > "${SOGNI_WORKER_PLIST}"
plutil -lint "${SOGNI_WORKER_PLIST}" >/dev/null || fail "rendered plist does not lint"
[ "$(plutil -extract 'ProgramArguments.0' raw -o - "${SOGNI_WORKER_PLIST}")" = "${FAKE_ROOT}/current/bin/sogni-worker-run" ] || fail "rendered ProgramArguments"
[ "$(plutil -extract 'EnvironmentVariables.WORKER_DATA_DIR' raw -o - "${SOGNI_WORKER_PLIST}")" = "${SOGNI_WORKER_HOME}/data" ] || fail "rendered WORKER_DATA_DIR"
# Power policy defaults ship in the rendered LaunchAgent environment.
[ "$(plutil -extract 'EnvironmentVariables.SOGNI_MAC_RUN_ON_BATTERY' raw -o - "${SOGNI_WORKER_PLIST}")" = "0" ] || fail "rendered SOGNI_MAC_RUN_ON_BATTERY default != 0"
[ "$(plutil -extract 'EnvironmentVariables.SOGNI_MAC_IDLE_ONLY_MINUTES' raw -o - "${SOGNI_WORKER_PLIST}")" = "0" ] || fail "rendered SOGNI_MAC_IDLE_ONLY_MINUTES default != 0"
[ "$(plutil -extract 'EnvironmentVariables.SOGNI_MAC_PAUSE_WHEN_THROTTLED' raw -o - "${SOGNI_WORKER_PLIST}")" = "1" ] || fail "rendered SOGNI_MAC_PAUSE_WHEN_THROTTLED default != 1"
[ "$(plutil -extract 'EnvironmentVariables.SOGNI_MAC_MIN_FREE_GB' raw -o - "${SOGNI_WORKER_PLIST}")" = "0" ] || fail "rendered SOGNI_MAC_MIN_FREE_GB default != 0"
[ "$(plutil -extract 'EnvironmentVariables.SOGNI_MAC_RELEASE_MODELS' raw -o - "${SOGNI_WORKER_PLIST}")" = "0" ] || fail "rendered SOGNI_MAC_RELEASE_MODELS default != 0"
# With config.json carrying no policy keys, status falls back to the plist defaults.
rm -f "${CONFIG}"
run 0 status;               assert_out "policy       on-battery off, idle-only off (always), pause-when-throttled on, min-free off, release-models off"
run 0 status;               assert_out "agent        not-loaded"
run 0 doctor --dry-run;     assert_out "LaunchAgent ${SOGNI_WORKER_PLIST} (state: not-loaded)"

# status against a stub worker: a loopback http server answering /health and
# /control/status with the JSON shape the worker emits (workerControl.ts +
# macPowerPolicy.ts), so the `power` and `memory` lines are proven against
# real plutil parsing rather than only the unreachable branch.
if command -v python3 >/dev/null 2>&1 && python3 -c 'import http.server' 2>/dev/null; then
  STUB_PORT="$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()')"
  STUB_WWW="${TEST_ROOT}/www"
  mkdir -p "${STUB_WWW}/control"
  printf '{"sogniSocketConnected":true,"isDownloadingModel":false,"comfyConnected":true,"activeJob":false}\n' > "${STUB_WWW}/health"
  cat > "${STUB_WWW}/control/status" <<'JSON'
{"version":"0.0.0-test","network":"relaxed","platform":"darwin","comfyPlatform":"mps","paused":false,"busy":false,"currentJobId":null,"readyToAcceptJobs":false,"readinessHolds":["mac-policy:memory"],"macPolicy":{"settings":{"runOnBattery":false,"idleOnlyMinutes":0,"pauseWhenThrottled":true,"minFreeGb":24},"signals":{"powerSource":"ac","thermal":"unknown","cpuThermalLevel":null,"cpuSpeedLimit":null,"userIdleSeconds":3600.5,"freeMemoryGb":21.67},"memory":{"freeGb":21.67,"thresholdGb":24},"holds":["mac-policy:memory"],"polling":true,"pollIntervalMs":20000,"lastPollAt":"2026-08-22T00:00:00.000Z"},"workflows":["flux"]}
JSON
  plutil -replace EnvironmentVariables.HEALTH_PORT -string "${STUB_PORT}" "${SOGNI_WORKER_PLIST}" || fail "could not point the rendered plist at the stub port"
  (cd "${STUB_WWW}" && exec python3 -m http.server --bind 127.0.0.1 "${STUB_PORT}" >/dev/null 2>&1) &
  STUB_PID=$!
  disown "${STUB_PID}" 2>/dev/null || true
  stop_stub() {
    [ -n "${STUB_PID:-}" ] || return 0
    kill "${STUB_PID}" 2>/dev/null || true
    for i in $(seq 1 50); do kill -0 "${STUB_PID}" 2>/dev/null || break; sleep 0.1; done
    STUB_PID=""
  }
  trap 'stop_stub; rm -rf "${TEST_ROOT}"' EXIT
  for i in $(seq 1 40); do
    curl -fsS --max-time 1 "http://127.0.0.1:${STUB_PORT}/health" >/dev/null 2>&1 && break
    sleep 0.25
  done
  curl -fsS --max-time 1 "http://127.0.0.1:${STUB_PORT}/health" >/dev/null 2>&1 || fail "stub worker http server did not come up"

  run 0 status
  assert_out "health       GET /health ->"
  assert_out "control      GET /control/status ->"
  # assert_out greps a basic regex: escape the JSON brackets.
  assert_out 'power        source ac, thermal unknown, user idle 3600s, holds \["mac-policy:memory"\]'
  assert_out "memory       free 21.7 GB / min 24 GB (idle only)"

  # Rule off and reading unknown: the line still renders, without inventing numbers.
  printf '{"macPolicy":{"settings":{"minFreeGb":0},"signals":{"powerSource":"ac","thermal":"unknown","userIdleSeconds":null,"freeMemoryGb":null},"memory":{"freeGb":null,"thresholdGb":0},"holds":[]}}\n' > "${STUB_WWW}/control/status"
  run 0 status
  assert_out 'power        source ac, thermal unknown, user idle unknown, holds \[\]'
  assert_out "memory       free unknown / off"

  # A worker without the policy (macPolicy: null) reports neither.
  printf '{"macPolicy":null,"readinessHolds":[]}\n' > "${STUB_WWW}/control/status"
  run 0 status
  assert_out "power        not reported by this worker"
  assert_out "memory       not reported by this worker"

  stop_stub
  trap 'rm -rf "${TEST_ROOT}"' EXIT
else
  echo "SKIP: python3 http.server unavailable; status-against-stub-worker checks skipped"
fi

# The runner must refuse to start against an un-bootstrapped release with a
# clear message and a non-zero exit (launchd would then back off), without
# touching the Keychain first.
set +e
RUN_OUT="$(WORKER_DATA_DIR="${SOGNI_WORKER_HOME}/data" "${REL}/bin/sogni-worker-run" 2>&1 < /dev/null)"
RUN_RC=$?
set -e
[ "${RUN_RC}" -ne 0 ] || fail "runner should fail on an un-bootstrapped release"
printf '%s' "${RUN_OUT}" | grep -q "release venv missing" || fail "runner did not explain the missing venv:
${RUN_OUT}"

# Nothing leaked outside the sandbox.
[ ! -e "${FAKE_HOME}/Library/Application Support/Sogni/Worker/logs/worker.log" ] || fail "runner wrote a log before failing host checks"
security find-generic-password -s "${SOGNI_WORKER_KEYCHAIN_SERVICE}" >/dev/null 2>&1 && fail "test keychain service unexpectedly exists"

echo "PASS: sogni-worker CLI degrades gracefully offline (help/version/status/doctor/config/set-policy incl. --min-free and --release-models/control/lifecycle/update/login/runner)"
