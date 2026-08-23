#!/bin/bash
# Exercises bin/sogni-worker-run's start / wait-for-ready / signal / crash
# handling against a fake release: a stub "python" that serves /system_stats
# over loopback and a stub "node" supervisor. No ComfyUI, no real worker, no
# Keychain (API_KEY is supplied via the environment), nothing installed.
set -Eeuo pipefail

MACOS_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TEST_ROOT="$(mktemp -d -t sogni-macos-runner-test)"
RUNNER_PID=""
cleanup() {
  if [ -n "${RUNNER_PID}" ] && kill -0 "${RUNNER_PID}" 2>/dev/null; then
    kill -KILL "${RUNNER_PID}" 2>/dev/null || true
  fi
  pkill -f "sogni-runner-test-stub ${TEST_ROOT}" 2>/dev/null || true
  pkill -f "${TEST_ROOT}/stubbin/caffeinate" 2>/dev/null || true
  rm -rf "${TEST_ROOT}"
}
trap cleanup EXIT

fail() {
  echo "FAIL: $*" >&2
  for f in "${TEST_ROOT}"/run-*.log; do
    [ -f "${f}" ] && { echo "--- $(basename "${f}") ---" >&2; cat "${f}" >&2; }
  done
  exit 1
}

if ! command -v python3 >/dev/null 2>&1 || ! python3 -c 'import http.server' 2>/dev/null; then
  echo "SKIP: python3 with http.server is required for the fake ComfyUI stub"
  exit 0
fi

# Free loopback port for the stub ComfyUI.
COMFY_PORT="$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()')"
HEALTH_PORT="$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()')"

# --- fake release -------------------------------------------------------------
REL="${TEST_ROOT}/releases/1.0.0"
mkdir -p "${REL}/bin" "${REL}/venv/bin" "${REL}/node/bin" "${REL}/comfy/worker/dist" "${REL}/www"
cp "${MACOS_DIR}/bin/sogni-worker-run" "${REL}/bin/sogni-worker-run"
chmod 755 "${REL}/bin/sogni-worker-run"
echo "1.0.0" > "${REL}/VERSION"
: > "${REL}/comfy/main.py"
: > "${REL}/comfy/worker/dist/worker.js"
for d in models input output temp user .tmp-downloads; do mkdir -p "${REL}/comfy/${d}"; done
: > "${REL}/www/system_stats"

# Stub ComfyUI: records its argv (one line per launch), then serves ${REL}/www
# on the requested port.
cat > "${REL}/venv/bin/python" <<EOF
#!/bin/bash
# sogni-runner-test-stub ${TEST_ROOT}
printf '%s\n' "\$*" >> "${TEST_ROOT}/comfy.args"
cd "${REL}/www"
exec python3 -m http.server --bind 127.0.0.1 "${COMFY_PORT}"
EOF
chmod 755 "${REL}/venv/bin/python"

# Stub supervisor: behaviour selected by STUB_MODE (sleep until TERM | crash).
cat > "${REL}/node/bin/node" <<'EOF'
#!/bin/bash
# sogni-runner-test-stub
if [ "${STUB_MODE:-sleep}" = "crash" ]; then
  echo "stub supervisor crashing" >&2
  exit 3
fi
trap 'exit 0' TERM INT
echo "stub supervisor started (COMFY_ROOT=${COMFY_ROOT:-unset} HEALTH_CHECK_PORT=${HEALTH_CHECK_PORT:-unset} SOGNI_ENV=${SOGNI_ENV:-unset} SOGNI_WORKER_NETWORK=${SOGNI_WORKER_NETWORK:-unset} SOGNI_MAC_RUN_ON_BATTERY=${SOGNI_MAC_RUN_ON_BATTERY:-unset} SOGNI_MAC_IDLE_ONLY_MINUTES=${SOGNI_MAC_IDLE_ONLY_MINUTES:-unset} SOGNI_MAC_PAUSE_WHEN_THROTTLED=${SOGNI_MAC_PAUSE_WHEN_THROTTLED:-unset} SOGNI_MAC_MIN_FREE_GB=${SOGNI_MAC_MIN_FREE_GB:-unset} SOGNI_MAC_RELEASE_MODELS=${SOGNI_MAC_RELEASE_MODELS:-unset})" >&2
while :; do sleep 1; done
EOF
chmod 755 "${REL}/node/bin/node"

WORKER_HOME="${TEST_ROOT}/home/Library/Application Support/Sogni/Worker"
mkdir -p "${WORKER_HOME}/data"
# Policy keys as `sogni-worker set-policy` writes them; pauseWhenThrottled is
# deliberately absent so the runner's default (1) is exercised.
printf '{"env":"staging","network":"fast","runOnBattery":true,"idleOnlyMinutes":15,"minFreeGb":24,"releaseModelsBetweenJobs":true}\n' > "${WORKER_HOME}/data/config.json"

# Stub caffeinate on PATH: records its arguments, then (like the real tool with
# -w) lives exactly as long as the watched pid.
STUB_BIN="${TEST_ROOT}/stubbin"
mkdir -p "${STUB_BIN}"
cat > "${STUB_BIN}/caffeinate" <<EOF
#!/bin/bash
# sogni-runner-test-stub ${TEST_ROOT}
printf '%s\n' "\$*" >> "${TEST_ROOT}/caffeinate.args"
watched=""
while [ \$# -gt 0 ]; do
  case "\$1" in
    -w) watched="\$2"; shift 2 ;;
    *) shift ;;
  esac
done
[ -n "\${watched}" ] || exit 2
while kill -0 "\${watched}" 2>/dev/null; do sleep 0.2; done
exit 0
EOF
chmod 755 "${STUB_BIN}/caffeinate"

caffeinate_stub_running() {
  pgrep -f "${STUB_BIN}/caffeinate" >/dev/null 2>&1
}

run_runner() {
  local mode="$1" logfile="$2"
  STUB_MODE="${mode}" API_KEY="test-key-not-real" \
  WORKER_DATA_DIR="${WORKER_HOME}/data" COMFY_PORT="${COMFY_PORT}" HEALTH_PORT="${HEALTH_PORT}" \
  MAC_HEALTH_TIMEOUT=30 PATH="${STUB_BIN}:${PATH}" \
    "${REL}/bin/sogni-worker-run" > "${logfile}" 2>&1 &
  RUNNER_PID=$!
}

wait_for_log() {
  local logfile="$1" needle="$2" i
  for i in $(seq 1 60); do
    grep -q -- "${needle}" "${logfile}" 2>/dev/null && return 0
    kill -0 "${RUNNER_PID}" 2>/dev/null || return 1
    sleep 0.5
  done
  return 1
}

# --- 1. happy path: start, wait for /system_stats, start supervisor, SIGTERM ----
run_runner sleep "${TEST_ROOT}/run-sigterm.log"
wait_for_log "${TEST_ROOT}/run-sigterm.log" "stub supervisor started" || fail "runner never started the supervisor"
grep -q "ComfyUI is ready" "${TEST_ROOT}/run-sigterm.log" || fail "runner did not report ComfyUI readiness"
grep -q "SOGNI_ENV=staging SOGNI_WORKER_NETWORK=fast" "${TEST_ROOT}/run-sigterm.log" || fail "config.json env/network were not applied"
grep -q "HEALTH_CHECK_PORT=${HEALTH_PORT}" "${TEST_ROOT}/run-sigterm.log" || fail "HEALTH_CHECK_PORT was not derived from HEALTH_PORT"
grep -q "COMFY_ROOT=$(cd "${REL}" && pwd -P)/comfy" "${TEST_ROOT}/run-sigterm.log" || fail "COMFY_ROOT was not the (physical) release comfy dir"
grep -q "API_KEY supplied via environment" "${TEST_ROOT}/run-sigterm.log" || fail "env API_KEY path not taken"
curl -fsS "http://127.0.0.1:${COMFY_PORT}/system_stats" >/dev/null || fail "stub ComfyUI not reachable while running"

# Power policy: config.json keys become SOGNI_MAC_* for the supervisor, with
# the runner default (pause when throttled = 1) for the absent key.
grep -q "Power policy: SOGNI_MAC_RUN_ON_BATTERY=1 SOGNI_MAC_IDLE_ONLY_MINUTES=15 SOGNI_MAC_PAUSE_WHEN_THROTTLED=1 SOGNI_MAC_MIN_FREE_GB=24 SOGNI_MAC_RELEASE_MODELS=1" "${TEST_ROOT}/run-sigterm.log" || fail "runner did not resolve the power policy from config.json"
grep -q "SOGNI_MAC_RUN_ON_BATTERY=1 SOGNI_MAC_IDLE_ONLY_MINUTES=15 SOGNI_MAC_PAUSE_WHEN_THROTTLED=1 SOGNI_MAC_MIN_FREE_GB=24 SOGNI_MAC_RELEASE_MODELS=1)" "${TEST_ROOT}/run-sigterm.log" || fail "policy env was not exported to the supervisor"

# releaseModelsBetweenJobs: true -> ComfyUI is started with --disable-smart-memory (once).
[ -f "${TEST_ROOT}/comfy.args" ] || fail "stub ComfyUI did not record its argv"
COMFY_ARGV="$(tail -n1 "${TEST_ROOT}/comfy.args")"
case " ${COMFY_ARGV} " in
  *" --disable-smart-memory "*) ;;
  *) fail "release-models on: --disable-smart-memory missing from ComfyUI argv: ${COMFY_ARGV}" ;;
esac
[ "$(printf '%s\n' "${COMFY_ARGV}" | grep -o -- '--disable-smart-memory' | wc -l | tr -d ' ')" -eq 1 ] || fail "--disable-smart-memory appears more than once: ${COMFY_ARGV}"
case " ${COMFY_ARGV} " in
  *" main.py "*|"main.py "*) ;;
  *) fail "ComfyUI argv does not start with main.py: ${COMFY_ARGV}" ;;
esac
grep -q "ComfyUI args: .*--use-pytorch-cross-attention --disable-smart-memory" "${TEST_ROOT}/run-sigterm.log" || fail "runner did not log --disable-smart-memory in the ComfyUI args"

# Sleep prevention: caffeinate -i -s bound (-w) to the supervisor pid, alive while it runs.
# The stub supervisor announces itself before the runner has forked caffeinate,
# so wait for the runner's own line and for the stub to have recorded its args.
wait_for_log "${TEST_ROOT}/run-sigterm.log" "Sleep prevention: caffeinate -i -s -w" || fail "runner did not start caffeinate for the supervisor"
SUPERVISOR_PID_LOGGED="$(sed -n 's/.*Supervisor PID \([0-9]*\).*/\1/p' "${TEST_ROOT}/run-sigterm.log" | head -n1)"
[ -n "${SUPERVISOR_PID_LOGGED}" ] || fail "supervisor pid not logged"
grep -q "Sleep prevention: caffeinate -i -s -w ${SUPERVISOR_PID_LOGGED}" "${TEST_ROOT}/run-sigterm.log" || fail "caffeinate was not bound to the logged supervisor pid"
for i in $(seq 1 20); do
  [ -f "${TEST_ROOT}/caffeinate.args" ] && break
  sleep 0.25
done
[ -f "${TEST_ROOT}/caffeinate.args" ] || fail "stub caffeinate was never invoked"
grep -qx -- "-i -s -w ${SUPERVISOR_PID_LOGGED}" "${TEST_ROOT}/caffeinate.args" || fail "caffeinate arguments were not '-i -s -w <supervisor pid>': $(cat "${TEST_ROOT}/caffeinate.args")"
caffeinate_stub_running || fail "caffeinate is not running alongside the supervisor"

kill -TERM "${RUNNER_PID}"
set +e
wait "${RUNNER_PID}"; rc=$?
set -e
RUNNER_PID=""
[ "${rc}" -eq 0 ] || fail "SIGTERM stop should exit 0 (launchd deliberate stop), got ${rc}"
grep -q "Shutting down (code 0)" "${TEST_ROOT}/run-sigterm.log" || fail "shutdown trap did not run"
sleep 1
if curl -fsS --max-time 2 "http://127.0.0.1:${COMFY_PORT}/system_stats" >/dev/null 2>&1; then
  fail "stub ComfyUI still listening after runner shutdown"
fi
pgrep -f "sogni-runner-test-stub ${TEST_ROOT}" >/dev/null && fail "stub processes survived shutdown"
caffeinate_stub_running && fail "caffeinate survived the runner shutdown"
[ "$(wc -l < "${TEST_ROOT}/caffeinate.args" | tr -d ' ')" -eq 1 ] || fail "caffeinate was started more than once"

# --- 2. supervisor crash propagates a non-zero exit (launchd restarts) ---------
# This launch also covers release-models off: with the key false (and minFreeGb
# absent -> plist/runner default 0) ComfyUI must NOT get --disable-smart-memory.
printf '{"env":"staging","network":"fast","runOnBattery":true,"idleOnlyMinutes":15,"releaseModelsBetweenJobs":false}\n' > "${WORKER_HOME}/data/config.json"
run_runner crash "${TEST_ROOT}/run-crash.log"
set +e
wait "${RUNNER_PID}"; rc=$?
set -e
RUNNER_PID=""
[ "${rc}" -eq 3 ] || fail "supervisor crash should propagate exit 3, got ${rc}"
grep -q "Supervisor exited with 3" "${TEST_ROOT}/run-crash.log" || fail "crash exit not logged"
grep -q "Shutting down (code 3)" "${TEST_ROOT}/run-crash.log" || fail "ComfyUI was not stopped after the crash"
sleep 1
pgrep -f "sogni-runner-test-stub ${TEST_ROOT}" >/dev/null && fail "stub ComfyUI survived a supervisor crash"
caffeinate_stub_running && fail "caffeinate survived a supervisor crash"
grep -q "Power policy: SOGNI_MAC_RUN_ON_BATTERY=1 SOGNI_MAC_IDLE_ONLY_MINUTES=15 SOGNI_MAC_PAUSE_WHEN_THROTTLED=1 SOGNI_MAC_MIN_FREE_GB=0 SOGNI_MAC_RELEASE_MODELS=0" "${TEST_ROOT}/run-crash.log" || fail "release-models off / min-free absent were not resolved to 0"
[ "$(wc -l < "${TEST_ROOT}/comfy.args" | tr -d ' ')" -eq 2 ] || fail "expected two recorded ComfyUI launches, got $(wc -l < "${TEST_ROOT}/comfy.args" | tr -d ' ')"
COMFY_ARGV="$(tail -n1 "${TEST_ROOT}/comfy.args")"
case " ${COMFY_ARGV} " in
  *" --disable-smart-memory "*) fail "release-models off: --disable-smart-memory must not be in ComfyUI argv: ${COMFY_ARGV}" ;;
esac
grep -q "ComfyUI args: .*--disable-smart-memory" "${TEST_ROOT}/run-crash.log" && fail "runner logged --disable-smart-memory with release-models off"

# --- 3. no credentials: exit 0 without starting anything -------------------------
set +e
OUT="$(API_KEY= SOGNI_WORKER_KEYCHAIN_SERVICE="com.sogni.worker.runner-test.$$" \
  WORKER_DATA_DIR="${WORKER_HOME}/data" COMFY_PORT="${COMFY_PORT}" "${REL}/bin/sogni-worker-run" 2>&1)"
rc=$?
set -e
[ "${rc}" -eq 0 ] || fail "missing credentials should exit 0 so launchd does not thrash, got ${rc}"
printf '%s' "${OUT}" | grep -q "No API key configured" || fail "missing-credentials message absent:
${OUT}"
printf '%s' "${OUT}" | grep -q "Starting ComfyUI" && fail "ComfyUI must not start without credentials"

# --- 4. log rotation: oversized log is truncated in place ------------------------
mkdir -p "${WORKER_HOME}/logs"
dd if=/dev/zero of="${WORKER_HOME}/logs/worker.log" bs=1m count=51 2>/dev/null
set +e
API_KEY= SOGNI_WORKER_KEYCHAIN_SERVICE="com.sogni.worker.runner-test.$$" \
  WORKER_DATA_DIR="${WORKER_HOME}/data" "${REL}/bin/sogni-worker-run" >/dev/null 2>&1
set -e
[ "$(stat -f %z "${WORKER_HOME}/logs/worker.log")" -eq 0 ] || fail "oversized worker.log was not truncated"
[ -f "${WORKER_HOME}/logs/worker.log.1" ] || fail "rotated copy worker.log.1 missing"

echo "PASS: runner starts stub ComfyUI, waits for readiness, applies config.json (env/network/power policy incl. min-free and release-models -> --disable-smart-memory), holds caffeinate -i -s -w for the supervisor, exits 0 on SIGTERM, propagates supervisor crash, stays down without credentials, rotates logs"
