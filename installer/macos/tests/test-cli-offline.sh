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
run 0 status;               assert_out "agent        not-loaded"
run 0 doctor --dry-run;     assert_out "LaunchAgent ${SOGNI_WORKER_PLIST} (state: not-loaded)"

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

echo "PASS: sogni-worker CLI degrades gracefully offline (help/version/status/doctor/config/control/lifecycle/update/login/runner)"
