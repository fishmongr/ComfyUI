#!/bin/bash
set -Eeuo pipefail

INSTALLER_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TEST_ROOT="$(mktemp -d)"
BACKGROUND_PID=""
ACTIVE_CHECKER_CHILD_PID=""
TEST_PROCESS_PIDS=()
cleanup() {
  local proc_path test_process_args test_process_pid

  if [[ "$BACKGROUND_PID" =~ ^[0-9]+$ ]]; then
    kill "$BACKGROUND_PID" 2>/dev/null || true
  fi
  if [[ "$ACTIVE_CHECKER_CHILD_PID" =~ ^[0-9]+$ ]]; then
    kill "$ACTIVE_CHECKER_CHILD_PID" 2>/dev/null || true
  fi
  for test_process_pid in "${TEST_PROCESS_PIDS[@]}"; do
    if [[ "$test_process_pid" =~ ^[0-9]+$ ]]; then
      kill -CONT "$test_process_pid" 2>/dev/null || true
      kill -KILL "$test_process_pid" 2>/dev/null || true
    fi
  done
  # A failed launcher assertion must never leak a checker whose temporary
  # directory is about to be removed. Match the canonical test root directly
  # from /proc rather than trusting state files that may be part of the failure.
  for proc_path in /proc/[0-9]*; do
    test_process_pid="${proc_path##*/}"
    [ -r "$proc_path/cmdline" ] || continue
    test_process_args="$(tr '\0' ' ' < "$proc_path/cmdline" 2>/dev/null || true)"
    if [[ "$test_process_args" == *"$TEST_ROOT/"*"worker-update-checker.sh"* ]]; then
      kill -CONT "$test_process_pid" 2>/dev/null || true
      kill -KILL "$test_process_pid" 2>/dev/null || true
    fi
  done
  rm -rf "$TEST_ROOT"
}
trap cleanup EXIT

PASS_COUNT=0

fail() {
  echo "FAIL: $*" >&2
  exit 1
}

pass() {
  PASS_COUNT=$((PASS_COUNT + 1))
  echo "PASS: $*"
}

assert_contains() {
  local file="$1"
  local expected="$2"
  grep -Fq -- "$expected" "$file" || fail "$file does not contain: $expected"
}

assert_not_contains() {
  local file="$1"
  local unexpected="$2"
  if grep -Fq -- "$unexpected" "$file"; then
    fail "$file unexpectedly contains: $unexpected"
  fi
}

make_fake_commands() {
  local bin_dir="$1"
  mkdir -p "$bin_dir"

  cp "$INSTALLER_DIR/tests/fixtures/docker" "$bin_dir/docker"
  cp "$INSTALLER_DIR/tests/fixtures/curl" "$bin_dir/curl"
  cp "$INSTALLER_DIR/tests/fixtures/nvidia-smi" "$bin_dir/nvidia-smi"
  chmod +x "$bin_dir/docker" "$bin_dir/curl" "$bin_dir/nvidia-smi"
}

make_installer_case() {
  local case_dir="$1"
  mkdir -p "$case_dir"
  cp "$INSTALLER_DIR/worker-compose.sh" "$case_dir/"
  cp "$INSTALLER_DIR/worker-image-selector.sh" "$case_dir/"
  cp "$INSTALLER_DIR/worker-start.sh" "$case_dir/"
  cp "$INSTALLER_DIR/worker-stop.sh" "$case_dir/"
  cp "$INSTALLER_DIR/worker-restart.sh" "$case_dir/"
  chmod +x "$case_dir"/*.sh
}

run_case() {
  local case_dir="$1"
  shift
  (
    cd "$case_dir"
    PATH="$TEST_ROOT/bin:$PATH" \
      MOCK_DOCKER_LOG="$TEST_ROOT/docker.log" \
      SOGNI_DISABLE_BACKGROUND_UPDATES=1 \
      "$@"
  )
}

make_fake_commands "$TEST_ROOT/bin"

# Generated multi-GPU configuration wins over the standard file and receives
# every lifecycle operation.
MULTI_DIR="$TEST_ROOT/multi"
make_installer_case "$MULTI_DIR"
touch "$MULTI_DIR/docker-compose.yaml" "$MULTI_DIR/docker-compose-generated.yml"
printf 'API_KEY=key-0\nNFT_TOKEN_ID=token-0\n' > "$MULTI_DIR/.env0"
printf 'API_KEY=key-1\nNFT_TOKEN_ID=token-1\n' > "$MULTI_DIR/.env1"
: > "$TEST_ROOT/docker.log"
run_case "$MULTI_DIR" bash ./worker-start.sh --skip-update-check
assert_contains "$TEST_ROOT/docker.log" "-f $MULTI_DIR/docker-compose-generated.yml config"
assert_contains "$TEST_ROOT/docker.log" "pull worker0 worker1"
assert_contains "$TEST_ROOT/docker.log" "up -d --pull never --scale update_checker=0"
pass "multi-GPU start selects generated Compose project and disables legacy updater"

: > "$TEST_ROOT/docker.log"
run_case "$MULTI_DIR" bash ./worker-stop.sh --skip-update-check
assert_contains "$TEST_ROOT/docker.log" "-f $MULTI_DIR/docker-compose-generated.yml down"
assert_not_contains "$TEST_ROOT/docker.log" "docker-compose.yaml down"
pass "multi-GPU stop targets the generated Compose project"

: > "$TEST_ROOT/docker.log"
run_case "$MULTI_DIR" bash ./worker-restart.sh --skip-update-check --no-update
assert_contains "$TEST_ROOT/docker.log" "up -d --pull never --force-recreate --scale update_checker=0"
assert_not_contains "$TEST_ROOT/docker.log" " down"
pass "multi-GPU restart preflights and recreates without tearing down the project first"

# Single-GPU installations retain the default Compose file and --no-update
# avoids a pull while still starting from the locally available image.
SINGLE_DIR="$TEST_ROOT/single"
make_installer_case "$SINGLE_DIR"
touch "$SINGLE_DIR/docker-compose.yaml"
printf 'API_KEY=key-single\nNFT_TOKEN_ID=token-single\n' > "$SINGLE_DIR/.env"
: > "$TEST_ROOT/docker.log"
run_case "$SINGLE_DIR" bash ./worker-start.sh --skip-update-check --no-update
assert_contains "$TEST_ROOT/docker.log" "-f $SINGLE_DIR/docker-compose.yaml config"
assert_contains "$TEST_ROOT/docker.log" "up -d --pull never"
assert_not_contains "$TEST_ROOT/docker.log" " pull server"
assert_not_contains "$TEST_ROOT/docker.log" "--scale update_checker=0"
pass "single-GPU start remains compatible and honors --no-update"

# The host updater launcher must verify that the child initialized rather than
# treating a successful background fork as proof that it is running.
BACKGROUND_DIR="$TEST_ROOT/background"
DELAYED_BIN="$TEST_ROOT/delayed-bin"
make_installer_case "$BACKGROUND_DIR"
mkdir -p "$DELAYED_BIN"
cat > "$DELAYED_BIN/env" <<'DELAYED_ENV'
#!/bin/bash
sleep 0.3
exec /usr/bin/env "$@"
DELAYED_ENV
chmod +x "$DELAYED_BIN/env"
cp "$INSTALLER_DIR/worker-update-checker.sh" "$BACKGROUND_DIR/"
cp "$INSTALLER_DIR/worker-image-selector.sh" "$BACKGROUND_DIR/"
chmod +x "$BACKGROUND_DIR/worker-update-checker.sh"
touch "$BACKGROUND_DIR/docker-compose-generated.yml"
printf 'API_KEY=key-0\nNFT_TOKEN_ID=token-0\n' > "$BACKGROUND_DIR/.env0"
printf 'API_KEY=key-1\nNFT_TOKEN_ID=token-1\n' > "$BACKGROUND_DIR/.env1"
: > "$TEST_ROOT/docker.log"
(
  cd "$BACKGROUND_DIR"
  PATH="$DELAYED_BIN:$TEST_ROOT/bin:$PATH" \
    MOCK_DOCKER_LOG="$TEST_ROOT/docker.log" \
    MOCK_INSTALL_FLOW=1 \
    PID_FILE="$TEST_ROOT/must-not-be-used.pid" \
    LOCK_FILE="$TEST_ROOT/must-not-be-used.lock" \
    INTERVAL=60 \
    bash ./worker-start.sh --skip-update-check --no-update
) > "$TEST_ROOT/background.out"
assert_contains "$TEST_ROOT/background.out" "Background update checker started and verified"
[ ! -e "$TEST_ROOT/must-not-be-used.pid" ] || fail "checker honored an inherited PID_FILE override"
[ ! -e "$TEST_ROOT/must-not-be-used.lock" ] || fail "checker honored an inherited LOCK_FILE override"
BACKGROUND_PID="$(cat "$BACKGROUND_DIR/.worker-update-checker.pid")"
kill -0 "$BACKGROUND_PID" 2>/dev/null || fail "verified background update checker is not running"
BACKGROUND_ARGS="$(ps -p "$BACKGROUND_PID" -o args= 2>/dev/null || true)"
[[ "$BACKGROUND_ARGS" == *"$BACKGROUND_DIR/worker-update-checker.sh"* ]] || fail "background PID belongs to the wrong command"
[ "$(cat "$BACKGROUND_DIR/.update-checker.lock")" = "$BACKGROUND_PID" ] || fail "verified checker does not own the lock record"
if flock -n "$BACKGROUND_DIR/.worker-update-checker.guard" -c true; then
  fail "verified checker does not hold the singleton guard"
fi
printf 'running\n' > "$TEST_ROOT/background.state"
(
  cd "$BACKGROUND_DIR"
  PATH="$TEST_ROOT/bin:$PATH" \
    MOCK_DOCKER_LOG="$TEST_ROOT/docker.log" \
    MOCK_DOCKER_STATE="$TEST_ROOT/background.state" \
    MOCK_INSTALL_FLOW=1 \
    MOCK_STOP_FLOW=1 \
    bash ./worker-stop.sh --skip-update-check
) > "$TEST_ROOT/background-stop.out"
BACKGROUND_ARGS="$(ps -p "$BACKGROUND_PID" -o args= 2>/dev/null || true)"
if [[ "$BACKGROUND_ARGS" == *"$BACKGROUND_DIR/worker-update-checker.sh"* ]]; then
  fail "worker-stop left the background update checker running"
fi
[ ! -e "$BACKGROUND_DIR/.worker-update-checker.pid" ] || fail "worker-stop left the updater PID file"
[ ! -e "$BACKGROUND_DIR/.update-checker.lock" ] || fail "worker-stop left the updater lock file"
assert_contains "$TEST_ROOT/background-stop.out" "Stopping background update checker"
assert_contains "$TEST_ROOT/background-stop.out" "Sogni worker project stopped"
BACKGROUND_PID=""
pass "background update checker launch is verified and worker-stop shuts it down first"

# Concurrent checker launches must resolve to one process with complete state
# ownership. The flock guard, not a check-then-write PID file, is authoritative.
ATOMIC_DIR="$TEST_ROOT/atomic-checker"
make_installer_case "$ATOMIC_DIR"
cp "$INSTALLER_DIR/worker-update-checker.sh" "$ATOMIC_DIR/"
cp "$INSTALLER_DIR/worker-image-selector.sh" "$ATOMIC_DIR/"
chmod +x "$ATOMIC_DIR/worker-update-checker.sh"
touch "$ATOMIC_DIR/docker-compose.yaml"
printf 'API_KEY=key-single\nNFT_TOKEN_ID=token-single\n' > "$ATOMIC_DIR/.env"
: > "$TEST_ROOT/atomic-checker.log"
ATOMIC_LAUNCH_PIDS=()
for _ in {1..12}; do
  (
    cd "$ATOMIC_DIR"
    PATH="$TEST_ROOT/bin:$PATH" \
      MOCK_DOCKER_LOG="$TEST_ROOT/docker.log" \
      MOCK_UPDATE_FLOW=current \
      MOCK_DOCKER_STATE="$TEST_ROOT/atomic.state" \
      INTERVAL=60 \
      bash ./worker-update-checker.sh --skip-update-check
  ) >> "$TEST_ROOT/atomic-checker.log" 2>&1 &
  ATOMIC_LAUNCH_PIDS+=("$!")
  TEST_PROCESS_PIDS+=("$!")
done
for _ in {1..100}; do
  ATOMIC_OWNER_PID="$(cat "$ATOMIC_DIR/.worker-update-checker.pid" 2>/dev/null || true)"
  [ -n "$ATOMIC_OWNER_PID" ] && [ "$(cat "$ATOMIC_DIR/.update-checker.lock" 2>/dev/null || true)" = "$ATOMIC_OWNER_PID" ] && break
  sleep 0.05
done
sleep 0.5
mapfile -t ATOMIC_LIVE_PIDS < <(
  SOGNI_INSTALLER_DIR="$ATOMIC_DIR" bash -c \
    'source "$SOGNI_INSTALLER_DIR/worker-compose.sh"; worker_update_checker_find_pids'
)
[ "${#ATOMIC_LIVE_PIDS[@]}" -eq 1 ] || fail "concurrent launches left ${#ATOMIC_LIVE_PIDS[@]} exact checkers"
[ "${ATOMIC_LIVE_PIDS[0]}" = "$ATOMIC_OWNER_PID" ] || fail "singleton guard owner and PID record disagree"
if flock -n "$ATOMIC_DIR/.worker-update-checker.guard" -c true; then
  fail "atomic checker owner does not hold the singleton guard"
fi
printf 'running\n' > "$TEST_ROOT/atomic.state"
(
  cd "$ATOMIC_DIR"
  PATH="$TEST_ROOT/bin:$PATH" \
    MOCK_DOCKER_LOG="$TEST_ROOT/docker.log" \
    MOCK_DOCKER_STATE="$TEST_ROOT/atomic.state" \
    MOCK_STOP_FLOW=1 \
    bash ./worker-stop.sh --skip-update-check
) > "$TEST_ROOT/atomic-stop.out" 2>&1
for atomic_launch_pid in "${ATOMIC_LAUNCH_PIDS[@]}"; do wait "$atomic_launch_pid" 2>/dev/null || true; done
TEST_PROCESS_PIDS=()
pass "simultaneous checker launches establish one atomically verified owner"

# PID records containing a process whose command merely mentions the expected
# path must never authorize a signal. Cover both a suffix path and a bash -c
# argument, which the old substring matcher accepted.
FALSE_ID_DIR="$TEST_ROOT/false-identity"
make_installer_case "$FALSE_ID_DIR"
touch "$FALSE_ID_DIR/docker-compose.yaml"
printf 'API_KEY=key-single\nNFT_TOKEN_ID=token-single\n' > "$FALSE_ID_DIR/.env"
cat > "$FALSE_ID_DIR/worker-update-checker.sh.bak" <<'FALSE_SUFFIX'
#!/bin/bash
trap 'exit 0' TERM
while true; do sleep 60; done
FALSE_SUFFIX
chmod +x "$FALSE_ID_DIR/worker-update-checker.sh.bak"
bash "$FALSE_ID_DIR/worker-update-checker.sh.bak" &
FALSE_SUFFIX_PID=$!
bash -c 'trap "exit 0" TERM; while true; do sleep 60; done' \
  "$FALSE_ID_DIR/worker-update-checker.sh" &
FALSE_ARGUMENT_PID=$!
TEST_PROCESS_PIDS+=("$FALSE_SUFFIX_PID" "$FALSE_ARGUMENT_PID")
printf '%s\n' "$FALSE_SUFFIX_PID" > "$FALSE_ID_DIR/.worker-update-checker.pid"
printf '%s\n' "$FALSE_ARGUMENT_PID" > "$FALSE_ID_DIR/.update-checker.lock"
printf 'running\n' > "$TEST_ROOT/false-identity.state"
(
  cd "$FALSE_ID_DIR"
  PATH="$TEST_ROOT/bin:$PATH" \
    MOCK_DOCKER_LOG="$TEST_ROOT/docker.log" \
    MOCK_DOCKER_STATE="$TEST_ROOT/false-identity.state" \
    MOCK_STOP_FLOW=1 \
    bash ./worker-stop.sh --skip-update-check
) > "$TEST_ROOT/false-identity-stop.out" 2>&1
kill -0 "$FALSE_SUFFIX_PID" 2>/dev/null || fail "suffix false-positive process was signalled"
kill -0 "$FALSE_ARGUMENT_PID" 2>/dev/null || fail "argument false-positive process was signalled"
for false_pid in "$FALSE_SUFFIX_PID" "$FALSE_ARGUMENT_PID"; do
  for false_child_pid in $(pgrep -P "$false_pid" 2>/dev/null || true); do kill -KILL "$false_child_pid" 2>/dev/null || true; done
  kill -KILL "$false_pid" 2>/dev/null || true
  wait "$false_pid" 2>/dev/null || true
done
TEST_PROCESS_PIDS=()
pass "exact process identity rejects substring and argument false positives"

# State files are advisory. Exact duplicate checkers, including an orphan not
# named by either state file, are all owned by this installer and quiesced.
DUPLICATE_DIR="$TEST_ROOT/duplicate-checkers"
make_installer_case "$DUPLICATE_DIR"
touch "$DUPLICATE_DIR/docker-compose.yaml"
printf 'API_KEY=key-single\nNFT_TOKEN_ID=token-single\n' > "$DUPLICATE_DIR/.env"
cat > "$DUPLICATE_DIR/worker-update-checker.sh" <<'DUPLICATE_CHECKER'
#!/bin/bash
trap 'exit 0' TERM
while true; do sleep 60; done
DUPLICATE_CHECKER
chmod +x "$DUPLICATE_DIR/worker-update-checker.sh"
bash "$DUPLICATE_DIR/worker-update-checker.sh" &
DUPLICATE_PID_ONE=$!
TEST_CALLER_DIR="$PWD"
cd "$DUPLICATE_DIR"
bash ./worker-update-checker.sh &
DUPLICATE_PID_TWO=$!
cd "$TEST_CALLER_DIR"
TEST_PROCESS_PIDS+=("$DUPLICATE_PID_ONE" "$DUPLICATE_PID_TWO")
printf '%s\n' "$DUPLICATE_PID_ONE" > "$DUPLICATE_DIR/.worker-update-checker.pid"
printf '%s\n' "$DUPLICATE_PID_TWO" > "$DUPLICATE_DIR/.update-checker.lock"
printf 'running\n' > "$TEST_ROOT/duplicate.state"
(
  cd "$DUPLICATE_DIR"
  PATH="$TEST_ROOT/bin:$PATH" \
    MOCK_DOCKER_LOG="$TEST_ROOT/docker.log" \
    MOCK_DOCKER_STATE="$TEST_ROOT/duplicate.state" \
    MOCK_STOP_FLOW=1 \
    bash ./worker-stop.sh --skip-update-check
) > "$TEST_ROOT/duplicate-stop.out" 2>&1
kill -0 "$DUPLICATE_PID_ONE" 2>/dev/null && fail "worker-stop left the first duplicate checker running"
kill -0 "$DUPLICATE_PID_TWO" 2>/dev/null && fail "worker-stop left the orphan duplicate checker running"
wait "$DUPLICATE_PID_ONE" 2>/dev/null || true
wait "$DUPLICATE_PID_TWO" 2>/dev/null || true
TEST_PROCESS_PIDS=()
pass "duplicate and orphan exact checkers are all quiesced"

# A manual restart must take ownership away from an already-running checker
# before Compose enters its recreate section. The old checker below models the
# v1.0.154 behavior: a lifecycle change wakes it and makes it issue a competing
# `compose up`. The fixture records any overlap deterministically.
RACE_DIR="$TEST_ROOT/restart-race"
make_installer_case "$RACE_DIR"
touch "$RACE_DIR/docker-compose.yaml"
printf 'API_KEY=key-single\nNFT_TOKEN_ID=token-single\n' > "$RACE_DIR/.env"
cat > "$RACE_DIR/worker-update-checker.sh" <<'RACE_CHECKER'
#!/bin/bash
set -Eeuo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PID_FILE="$SCRIPT_DIR/.worker-update-checker.pid"
LOCK_FILE="$SCRIPT_DIR/.update-checker.lock"
GUARD_FILE="$SCRIPT_DIR/.worker-update-checker.guard"

cleanup() {
  trap - EXIT INT TERM
  [ "$(cat "$PID_FILE" 2>/dev/null || true)" != "$$" ] || rm -f "$PID_FILE"
  [ "$(cat "$LOCK_FILE" 2>/dev/null || true)" != "$$" ] || rm -f "$LOCK_FILE"
}
trap cleanup EXIT
trap 'exit 0' INT TERM

if [ "${MOCK_OLD_CHECKER:-0}" != "1" ]; then
  exec {GUARD_FD}<>"$GUARD_FILE"
  flock -n "$GUARD_FD" || exit 0
fi
printf '%s\n' "$$" > "$PID_FILE"
printf '%s\n' "$$" > "$LOCK_FILE"

if [ "${MOCK_OLD_CHECKER:-0}" = "1" ]; then
  while [ ! -e "${MOCK_COMPOSE_UP_MARKER:?}" ]; do sleep 0.05; done
  docker compose --project-directory "$SCRIPT_DIR" -f "$SCRIPT_DIR/docker-compose.yaml" \
    up -d --pull never --force-recreate || true
fi
while true; do sleep 60; done
RACE_CHECKER
chmod +x "$RACE_DIR/worker-update-checker.sh"

: > "$TEST_ROOT/docker.log"
rm -f "$TEST_ROOT/restart-race-up" "$TEST_ROOT/restart-race-up.overlap"
TEST_CALLER_DIR="$PWD"
cd "$RACE_DIR"
PATH="$TEST_ROOT/bin:$PATH" \
  MOCK_DOCKER_LOG="$TEST_ROOT/docker.log" \
  MOCK_COMPOSE_UP_MARKER="$TEST_ROOT/restart-race-up" \
  MOCK_COMPOSE_UP_DELAY=1 \
  MOCK_OLD_CHECKER=1 \
  bash ./worker-update-checker.sh --skip-update-check &
OLD_RACE_CHECKER_PID=$!
cd "$TEST_CALLER_DIR"
BACKGROUND_PID="$OLD_RACE_CHECKER_PID"
for _ in {1..100}; do
  [ "$(cat "$RACE_DIR/.worker-update-checker.pid" 2>/dev/null || true)" = "$OLD_RACE_CHECKER_PID" ] && break
  sleep 0.05
done
[ "$(cat "$RACE_DIR/.worker-update-checker.pid" 2>/dev/null || true)" = "$OLD_RACE_CHECKER_PID" ] || fail "old race checker did not initialize"

(
  cd "$RACE_DIR"
  PATH="$TEST_ROOT/bin:$PATH" \
    MOCK_DOCKER_LOG="$TEST_ROOT/docker.log" \
    MOCK_COMPOSE_UP_MARKER="$TEST_ROOT/restart-race-up" \
    MOCK_COMPOSE_UP_DELAY=1 \
    bash ./worker-restart.sh --skip-update-check --no-update
) > "$TEST_ROOT/restart-race.out" 2>&1
if kill -0 "$OLD_RACE_CHECKER_PID" 2>/dev/null; then
  fail "restart left the old lifecycle-aware checker running"
fi
[ ! -e "$TEST_ROOT/restart-race-up.overlap" ] || fail "restart and update checker overlapped Compose recreation"
NEW_RACE_CHECKER_PID="$(cat "$RACE_DIR/.worker-update-checker.pid")"
[ "$NEW_RACE_CHECKER_PID" != "$OLD_RACE_CHECKER_PID" ] || fail "restart reused the old checker PID"
kill -0 "$NEW_RACE_CHECKER_PID" 2>/dev/null || fail "restart did not relaunch a live update checker"
[ "$(cat "$RACE_DIR/.update-checker.lock")" = "$NEW_RACE_CHECKER_PID" ] || fail "restarted checker PID and lock disagree"
BACKGROUND_PID="$NEW_RACE_CHECKER_PID"
assert_contains "$TEST_ROOT/restart-race.out" "Stopping background update checker"
assert_contains "$TEST_ROOT/restart-race.out" "Background update checker started and verified"
pass "restart quiesces the old checker before Compose recreation and relaunches one checker"

# If Compose itself fails after the checker was quiesced, preserve the failure
# while restoring background update ownership. A failed manual command must not
# silently leave an otherwise-running installation without its updater.
FAILED_RESTART_OLD_PID="$NEW_RACE_CHECKER_PID"
if (
  cd "$RACE_DIR"
  PATH="$TEST_ROOT/bin:$PATH" \
    MOCK_DOCKER_LOG="$TEST_ROOT/docker.log" \
    MOCK_COMPOSE_UP_FAIL=1 \
    bash ./worker-restart.sh --skip-update-check --no-update
) > "$TEST_ROOT/restart-race-failure.out" 2>&1; then
  fail "restart should report a Compose failure"
fi
if kill -0 "$FAILED_RESTART_OLD_PID" 2>/dev/null; then
  fail "failed restart left its original checker running"
fi
RESTORED_RACE_CHECKER_PID="$(cat "$RACE_DIR/.worker-update-checker.pid")"
[ "$RESTORED_RACE_CHECKER_PID" != "$FAILED_RESTART_OLD_PID" ] || fail "failed restart did not replace the old checker"
kill -0 "$RESTORED_RACE_CHECKER_PID" 2>/dev/null || fail "failed restart did not restore a live checker"
[ "$(cat "$RACE_DIR/.update-checker.lock")" = "$RESTORED_RACE_CHECKER_PID" ] || fail "restored checker PID and lock disagree"
BACKGROUND_PID="$RESTORED_RACE_CHECKER_PID"
assert_contains "$TEST_ROOT/restart-race-failure.out" "restoring the background update checker"
pass "failed restart preserves its error and restores background update ownership"

# Preflight failure occurs before checker quiescence, while explicitly disabling
# background updates stops an inherited checker and leaves it disabled.
if (
  cd "$RACE_DIR"
  PATH="$TEST_ROOT/bin:$PATH" \
    MOCK_DOCKER_LOG="$TEST_ROOT/docker.log" \
    MOCK_CONFIG_FAIL=1 \
    bash ./worker-restart.sh --skip-update-check --no-update
) > "$TEST_ROOT/restart-race-preflight.out" 2>&1; then
  fail "restart should report an invalid Compose preflight"
fi
kill -0 "$RESTORED_RACE_CHECKER_PID" 2>/dev/null || fail "preflight failure stopped the existing checker"
[ "$(cat "$RACE_DIR/.worker-update-checker.pid")" = "$RESTORED_RACE_CHECKER_PID" ] || fail "preflight failure changed checker ownership"

(
  cd "$RACE_DIR"
  PATH="$TEST_ROOT/bin:$PATH" \
    MOCK_DOCKER_LOG="$TEST_ROOT/docker.log" \
    SOGNI_DISABLE_BACKGROUND_UPDATES=1 \
    bash ./worker-restart.sh --skip-update-check --no-update
) > "$TEST_ROOT/restart-race-disabled.out" 2>&1
if kill -0 "$RESTORED_RACE_CHECKER_PID" 2>/dev/null; then
  fail "disabled restart left the inherited checker running"
fi
[ ! -e "$RACE_DIR/.worker-update-checker.pid" ] || fail "disabled restart left an updater PID file"
[ ! -e "$RACE_DIR/.update-checker.lock" ] || fail "disabled restart left an updater lock file"
assert_contains "$TEST_ROOT/restart-race-disabled.out" "Background update checker disabled"
BACKGROUND_PID=""
pass "preflight preserves updater ownership and disabled restarts remove it intentionally"

# Upgrades can inherit a pre-1.0.152 checker launched with a relative command
# and blocked in a foreground sleep that defers SIGTERM. Verify cwd ownership,
# recognize that legacy command, and terminate it before Compose is stopped.
LEGACY_DIR="$TEST_ROOT/legacy-checker"
make_installer_case "$LEGACY_DIR"
touch "$LEGACY_DIR/docker-compose.yaml"
printf 'API_KEY=key-single\nNFT_TOKEN_ID=token-single\n' > "$LEGACY_DIR/.env"
cat > "$LEGACY_DIR/worker-update-checker.sh" <<'LEGACY_CHECKER'
#!/bin/bash
trap '' TERM
while true; do sleep 60; done
LEGACY_CHECKER
chmod +x "$LEGACY_DIR/worker-update-checker.sh"
TEST_CALLER_DIR="$PWD"
cd "$LEGACY_DIR"
bash ./worker-update-checker.sh &
LEGACY_CHECKER_PID=$!
cd "$TEST_CALLER_DIR"
for _ in {1..20}; do
  LEGACY_CHECKER_CHILD_PID="$(pgrep -P "$LEGACY_CHECKER_PID" 2>/dev/null | head -n 1 || true)"
  [ -n "$LEGACY_CHECKER_CHILD_PID" ] && break
  sleep 0.05
done
[ -n "$LEGACY_CHECKER_CHILD_PID" ] || fail "legacy checker did not start its foreground wait child"
printf '%s\n' "$LEGACY_CHECKER_PID" > "$LEGACY_DIR/.worker-update-checker.pid"
printf '%s\n' "$LEGACY_CHECKER_PID" > "$LEGACY_DIR/.update-checker.lock"
printf 'running\n' > "$TEST_ROOT/legacy.state"
: > "$TEST_ROOT/docker.log"
(
  cd "$LEGACY_DIR"
  PATH="$TEST_ROOT/bin:$PATH" \
    MOCK_DOCKER_LOG="$TEST_ROOT/docker.log" \
    MOCK_DOCKER_STATE="$TEST_ROOT/legacy.state" \
    MOCK_STOP_FLOW=1 \
    bash ./worker-stop.sh --skip-update-check
) > "$TEST_ROOT/legacy-stop.out" 2>&1
if kill -0 "$LEGACY_CHECKER_PID" 2>/dev/null; then
  fail "worker-stop left the legacy relative-path checker running"
fi
if kill -0 "$LEGACY_CHECKER_CHILD_PID" 2>/dev/null; then
  fail "worker-stop orphaned the legacy checker's wait child"
fi
assert_contains "$TEST_ROOT/legacy-stop.out" "did not stop gracefully"
assert_contains "$TEST_ROOT/legacy-stop.out" "Sogni worker project stopped"
pass "worker-stop recognizes and terminates a legacy relative-path update checker"

# A checker with a foreground child other than sleep may be in the middle of a
# Docker pull or Compose recreation. The stop helper must let that verified
# operation finish instead of force-killing its process tree after the normal
# TERM grace period.
ACTIVE_DIR="$TEST_ROOT/active-checker"
make_installer_case "$ACTIVE_DIR"
touch "$ACTIVE_DIR/docker-compose.yaml"
printf 'API_KEY=key-single\nNFT_TOKEN_ID=token-single\n' > "$ACTIVE_DIR/.env"
cat > "$ACTIVE_DIR/worker-update-checker.sh" <<'ACTIVE_CHECKER'
#!/bin/bash
set -Eeuo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PID_FILE="$SCRIPT_DIR/.worker-update-checker.pid"
LOCK_FILE="$SCRIPT_DIR/.update-checker.lock"
CHILD_PID_FILE="${ACTIVE_CHECKER_CHILD_PID_FILE:?}"
CHILD_COMPLETE_FILE="${ACTIVE_CHECKER_CHILD_COMPLETE_FILE:?}"

cleanup() {
  trap - EXIT INT TERM
  [ "$(cat "$PID_FILE" 2>/dev/null || true)" != "$$" ] || rm -f "$PID_FILE"
  [ "$(cat "$LOCK_FILE" 2>/dev/null || true)" != "$$" ] || rm -f "$LOCK_FILE"
}
trap cleanup EXIT
trap 'exit 0' INT TERM

printf '%s\n' "$$" > "$PID_FILE"
printf '%s\n' "$$" > "$LOCK_FILE"

# This direct child is deliberately `bash`, not `sleep`, matching the process
# shape of a foreground operation wrapper. TERM remains pending in the checker
# until the child records successful completion.
bash -c 'printf "%s\n" "$$" > "$1"; sleep 7; : > "$2"' \
  active-operation "$CHILD_PID_FILE" "$CHILD_COMPLETE_FILE"
while true; do sleep 60; done
ACTIVE_CHECKER
chmod +x "$ACTIVE_DIR/worker-update-checker.sh"

ACTIVE_CHECKER_CHILD_PID_FILE="$TEST_ROOT/active-checker-child.pid"
ACTIVE_CHECKER_CHILD_COMPLETE_FILE="$TEST_ROOT/active-checker-child.complete"
printf 'running\n' > "$TEST_ROOT/active-checker.state"
: > "$TEST_ROOT/docker.log"
TEST_CALLER_DIR="$PWD"
cd "$ACTIVE_DIR"
ACTIVE_CHECKER_CHILD_PID_FILE="$ACTIVE_CHECKER_CHILD_PID_FILE" \
  ACTIVE_CHECKER_CHILD_COMPLETE_FILE="$ACTIVE_CHECKER_CHILD_COMPLETE_FILE" \
  bash ./worker-update-checker.sh &
ACTIVE_CHECKER_PID=$!
cd "$TEST_CALLER_DIR"
BACKGROUND_PID="$ACTIVE_CHECKER_PID"
for _ in {1..100}; do
  ACTIVE_CHECKER_CHILD_PID="$(cat "$ACTIVE_CHECKER_CHILD_PID_FILE" 2>/dev/null || true)"
  [[ "$ACTIVE_CHECKER_CHILD_PID" =~ ^[0-9]+$ ]] && break
  sleep 0.05
done
[[ "$ACTIVE_CHECKER_CHILD_PID" =~ ^[0-9]+$ ]] || fail "active checker did not start its foreground child"

(
  cd "$ACTIVE_DIR"
  PATH="$TEST_ROOT/bin:$PATH" \
    MOCK_DOCKER_LOG="$TEST_ROOT/docker.log" \
    MOCK_DOCKER_STATE="$TEST_ROOT/active-checker.state" \
    MOCK_STOP_FLOW=1 \
    bash ./worker-stop.sh --skip-update-check
) > "$TEST_ROOT/active-checker-stop.out" 2>&1
[ -e "$ACTIVE_CHECKER_CHILD_COMPLETE_FILE" ] || fail "worker-stop killed the active checker operation before it completed"
if kill -0 "$ACTIVE_CHECKER_PID" 2>/dev/null; then
  fail "worker-stop left the active checker running after its operation completed"
fi
if kill -0 "$ACTIVE_CHECKER_CHILD_PID" 2>/dev/null; then
  fail "worker-stop left the active checker child running"
fi
assert_contains "$TEST_ROOT/active-checker-stop.out" "Waiting for the background update checker's active operation to finish"
assert_not_contains "$TEST_ROOT/active-checker-stop.out" "terminating its verified wait process"
assert_contains "$TEST_ROOT/active-checker-stop.out" "Sogni worker project stopped"
BACKGROUND_PID=""
ACTIVE_CHECKER_CHILD_PID=""
pass "worker-stop waits for a verified checker's active operation before stopping"

# A bounded wait must not send TERM before an active child finishes. After the
# timeout, the checker is resumed unchanged and must remain alive even after
# that child completes; otherwise a delayed pending TERM was left behind.
TIMEOUT_DIR="$TEST_ROOT/active-timeout"
make_installer_case "$TIMEOUT_DIR"
touch "$TIMEOUT_DIR/docker-compose.yaml"
printf 'API_KEY=key-single\nNFT_TOKEN_ID=token-single\n' > "$TIMEOUT_DIR/.env"
cat > "$TIMEOUT_DIR/worker-update-checker.sh" <<'TIMEOUT_CHECKER'
#!/bin/bash
set -Eeuo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PID_FILE="$SCRIPT_DIR/.worker-update-checker.pid"
LOCK_FILE="$SCRIPT_DIR/.update-checker.lock"
trap 'exit 0' TERM
printf '%s\n' "$$" > "$PID_FILE"
printf '%s\n' "$$" > "$LOCK_FILE"
bash -c 'printf "%s\n" "$$" > "$1"; sleep 3; : > "$2"' \
  timeout-operation "${TIMEOUT_CHILD_PID_FILE:?}" "${TIMEOUT_CHILD_COMPLETE_FILE:?}"
while true; do sleep 60; done
TIMEOUT_CHECKER
chmod +x "$TIMEOUT_DIR/worker-update-checker.sh"
TIMEOUT_CHILD_PID_FILE="$TEST_ROOT/timeout-child.pid"
TIMEOUT_CHILD_COMPLETE_FILE="$TEST_ROOT/timeout-child.complete"
TEST_CALLER_DIR="$PWD"
cd "$TIMEOUT_DIR"
TIMEOUT_CHILD_PID_FILE="$TIMEOUT_CHILD_PID_FILE" \
  TIMEOUT_CHILD_COMPLETE_FILE="$TIMEOUT_CHILD_COMPLETE_FILE" \
  bash ./worker-update-checker.sh &
TIMEOUT_CHECKER_PID=$!
cd "$TEST_CALLER_DIR"
TEST_PROCESS_PIDS+=("$TIMEOUT_CHECKER_PID")
for _ in {1..100}; do
  TIMEOUT_CHILD_PID="$(cat "$TIMEOUT_CHILD_PID_FILE" 2>/dev/null || true)"
  [[ "$TIMEOUT_CHILD_PID" =~ ^[0-9]+$ ]] && break
  sleep 0.05
done
[[ "$TIMEOUT_CHILD_PID" =~ ^[0-9]+$ ]] || fail "timeout checker did not start its active child"
printf 'running\n' > "$TEST_ROOT/timeout.state"
if (
  cd "$TIMEOUT_DIR"
  PATH="$TEST_ROOT/bin:$PATH" \
    MOCK_DOCKER_LOG="$TEST_ROOT/docker.log" \
    MOCK_DOCKER_STATE="$TEST_ROOT/timeout.state" \
    MOCK_STOP_FLOW=1 \
    SOGNI_UPDATE_CHECKER_STOP_TIMEOUT=1 \
    bash ./worker-stop.sh --skip-update-check
) > "$TEST_ROOT/timeout-stop.out" 2>&1; then
  fail "worker-stop should fail when an active checker exceeds its safe timeout"
fi
kill -0 "$TIMEOUT_CHECKER_PID" 2>/dev/null || fail "timeout path terminated the active checker"
for _ in {1..100}; do
  [ -e "$TIMEOUT_CHILD_COMPLETE_FILE" ] && break
  sleep 0.05
done
[ -e "$TIMEOUT_CHILD_COMPLETE_FILE" ] || fail "resumed active checker child did not complete"
sleep 0.5
kill -0 "$TIMEOUT_CHECKER_PID" 2>/dev/null || fail "checker exited later from a pending TERM after timeout"
assert_contains "$TEST_ROOT/timeout-stop.out" "it was resumed unchanged"
(
  cd "$TIMEOUT_DIR"
  PATH="$TEST_ROOT/bin:$PATH" \
    MOCK_DOCKER_LOG="$TEST_ROOT/docker.log" \
    MOCK_DOCKER_STATE="$TEST_ROOT/timeout.state" \
    MOCK_STOP_FLOW=1 \
    bash ./worker-stop.sh --skip-update-check
) > "$TEST_ROOT/timeout-cleanup.out" 2>&1
wait "$TIMEOUT_CHECKER_PID" 2>/dev/null || true
TEST_PROCESS_PIDS=()
pass "active-operation timeout resumes a checker without a delayed pending TERM"

# If the lifecycle command itself is interrupted while it has paused a checker
# parent, its EXIT cleanup must resume that exact checker before returning.
INTERRUPT_DIR="$TEST_ROOT/active-interrupt"
make_installer_case "$INTERRUPT_DIR"
touch "$INTERRUPT_DIR/docker-compose.yaml"
printf 'API_KEY=key-single\nNFT_TOKEN_ID=token-single\n' > "$INTERRUPT_DIR/.env"
cat > "$INTERRUPT_DIR/worker-update-checker.sh" <<'INTERRUPT_CHECKER'
#!/bin/bash
set -Eeuo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
printf '%s\n' "$$" > "$SCRIPT_DIR/.worker-update-checker.pid"
printf '%s\n' "$$" > "$SCRIPT_DIR/.update-checker.lock"
trap 'exit 0' TERM
bash -c 'sleep 3; :'
while true; do sleep 60; done
INTERRUPT_CHECKER
chmod +x "$INTERRUPT_DIR/worker-update-checker.sh"
TEST_CALLER_DIR="$PWD"
cd "$INTERRUPT_DIR"
bash ./worker-update-checker.sh &
INTERRUPT_CHECKER_PID=$!
cd "$TEST_CALLER_DIR"
TEST_PROCESS_PIDS+=("$INTERRUPT_CHECKER_PID")
for _ in {1..100}; do
  INTERRUPT_CHILD_PID="$(pgrep -P "$INTERRUPT_CHECKER_PID" 2>/dev/null | head -n 1 || true)"
  [[ "$INTERRUPT_CHILD_PID" =~ ^[0-9]+$ ]] && break
  sleep 0.05
done
[[ "$INTERRUPT_CHILD_PID" =~ ^[0-9]+$ ]] || fail "interrupt checker did not start its active child"
printf 'running\n' > "$TEST_ROOT/interrupt.state"
(
  cd "$INTERRUPT_DIR"
  exec env PATH="$TEST_ROOT/bin:$PATH" \
    MOCK_DOCKER_LOG="$TEST_ROOT/docker.log" \
    MOCK_DOCKER_STATE="$TEST_ROOT/interrupt.state" \
    MOCK_STOP_FLOW=1 \
    bash ./worker-stop.sh --skip-update-check
) > "$TEST_ROOT/interrupt-stop.out" 2>&1 &
INTERRUPTED_STOP_PID=$!
TEST_PROCESS_PIDS+=("$INTERRUPTED_STOP_PID")
for _ in {1..100}; do
  INTERRUPT_CHECKER_STATE="$(ps -p "$INTERRUPT_CHECKER_PID" -o stat= 2>/dev/null | tr -d '[:space:]')"
  [[ "$INTERRUPT_CHECKER_STATE" == T* ]] && break
  sleep 0.05
done
[[ "$INTERRUPT_CHECKER_STATE" == T* ]] || fail "worker-stop did not pause the checker for the interruption test"
kill -TERM "$INTERRUPTED_STOP_PID"
if wait "$INTERRUPTED_STOP_PID"; then
  fail "interrupted worker-stop should return a failure status"
fi
sleep 0.2
INTERRUPT_CHECKER_STATE="$(ps -p "$INTERRUPT_CHECKER_PID" -o stat= 2>/dev/null | tr -d '[:space:]')"
[[ "$INTERRUPT_CHECKER_STATE" != T* ]] || fail "interrupted worker-stop left the checker suspended"
kill -0 "$INTERRUPT_CHECKER_PID" 2>/dev/null || fail "interrupted worker-stop terminated the checker"
(
  cd "$INTERRUPT_DIR"
  PATH="$TEST_ROOT/bin:$PATH" \
    MOCK_DOCKER_LOG="$TEST_ROOT/docker.log" \
    MOCK_DOCKER_STATE="$TEST_ROOT/interrupt.state" \
    MOCK_STOP_FLOW=1 \
    bash ./worker-stop.sh --skip-update-check
) > "$TEST_ROOT/interrupt-cleanup.out" 2>&1
wait "$INTERRUPT_CHECKER_PID" 2>/dev/null || true
TEST_PROCESS_PIDS=()
pass "interrupted lifecycle cleanup resumes every frozen checker"

# Once Compose down has been attempted, a failure must leave the checker off.
# Relaunching it could recreate partially stopped workers against user intent.
DOWN_FAIL_DIR="$TEST_ROOT/stop-down-failure"
make_installer_case "$DOWN_FAIL_DIR"
cp "$INSTALLER_DIR/worker-update-checker.sh" "$DOWN_FAIL_DIR/"
cp "$INSTALLER_DIR/worker-image-selector.sh" "$DOWN_FAIL_DIR/"
chmod +x "$DOWN_FAIL_DIR/worker-update-checker.sh"
touch "$DOWN_FAIL_DIR/docker-compose.yaml"
printf 'API_KEY=key-single\nNFT_TOKEN_ID=token-single\n' > "$DOWN_FAIL_DIR/.env"
(
  cd "$DOWN_FAIL_DIR"
  PATH="$TEST_ROOT/bin:$PATH" \
    MOCK_DOCKER_LOG="$TEST_ROOT/docker.log" \
    MOCK_UPDATE_FLOW=current \
    MOCK_DOCKER_STATE="$TEST_ROOT/down-failure.state" \
    INTERVAL=60 \
    bash ./worker-start.sh --skip-update-check --no-update
) > "$TEST_ROOT/down-failure-start.out" 2>&1
DOWN_FAIL_CHECKER_PID="$(cat "$DOWN_FAIL_DIR/.worker-update-checker.pid")"
TEST_PROCESS_PIDS+=("$DOWN_FAIL_CHECKER_PID")
if (
  cd "$DOWN_FAIL_DIR"
  PATH="$TEST_ROOT/bin:$PATH" \
    MOCK_DOCKER_LOG="$TEST_ROOT/docker.log" \
    MOCK_COMPOSE_DOWN_FAIL=1 \
    bash ./worker-stop.sh --skip-update-check
) > "$TEST_ROOT/down-failure-stop.out" 2>&1; then
  fail "worker-stop should preserve a Compose down failure"
fi
if kill -0 "$DOWN_FAIL_CHECKER_PID" 2>/dev/null; then
  fail "failed Compose down left the original checker running"
fi
sleep 0.3
mapfile -t DOWN_FAIL_LIVE_PIDS < <(
  SOGNI_INSTALLER_DIR="$DOWN_FAIL_DIR" bash -c \
    'source "$SOGNI_INSTALLER_DIR/worker-compose.sh"; worker_update_checker_find_pids'
)
[ "${#DOWN_FAIL_LIVE_PIDS[@]}" -eq 0 ] || fail "failed Compose down relaunched an update checker"
[ ! -e "$DOWN_FAIL_DIR/.worker-update-checker.pid" ] || fail "failed Compose down left a checker PID record"
assert_not_contains "$TEST_ROOT/down-failure-stop.out" "restoring the background update checker"
wait "$DOWN_FAIL_CHECKER_PID" 2>/dev/null || true
TEST_PROCESS_PIDS=()
pass "worker-stop failure preserves stop intent and does not relaunch the checker"

# Uninstall must target the generated multi-GPU project, preserve bind-mounted
# state, and avoid force-removing an image that another installation may use.
UNINSTALL_DIR="$TEST_ROOT/uninstall"
make_installer_case "$UNINSTALL_DIR"
cp "$INSTALLER_DIR/worker-uninstall.sh" "$UNINSTALL_DIR/"
chmod +x "$UNINSTALL_DIR/worker-uninstall.sh"
touch "$UNINSTALL_DIR/docker-compose-generated.yml"
printf 'API_KEY=key-0\nNFT_TOKEN_ID=token-0\n' > "$UNINSTALL_DIR/.env0"
printf 'API_KEY=key-1\nNFT_TOKEN_ID=token-1\n' > "$UNINSTALL_DIR/.env1"
mkdir -p "$UNINSTALL_DIR/data-models"
printf 'preserve-models\n' > "$UNINSTALL_DIR/data-models/sentinel"
printf 'running\n' > "$TEST_ROOT/uninstall.state"
: > "$TEST_ROOT/docker.log"
(
  cd "$TEST_ROOT"
  printf 'Y\n' | PATH="$TEST_ROOT/bin:$PATH" \
    MOCK_DOCKER_LOG="$TEST_ROOT/docker.log" \
    MOCK_DOCKER_STATE="$TEST_ROOT/uninstall.state" \
    MOCK_INSTALL_FLOW=1 \
    MOCK_STOP_FLOW=1 \
    bash "$UNINSTALL_DIR/worker-uninstall.sh" --skip-update-check
) > "$TEST_ROOT/uninstall.out"
assert_contains "$TEST_ROOT/docker.log" "-f $UNINSTALL_DIR/docker-compose-generated.yml down"
assert_contains "$TEST_ROOT/docker.log" "image rm sogni/comfy-worker:latest"
assert_not_contains "$TEST_ROOT/docker.log" "rmi -f"
[ "$(cat "$UNINSTALL_DIR/data-models/sentinel")" = "preserve-models" ] || fail "uninstall changed model data"
[ -f "$UNINSTALL_DIR/docker-compose-generated.yml" ] || fail "uninstall removed generated Compose"
[ -f "$UNINSTALL_DIR/.env0" ] && [ -f "$UNINSTALL_DIR/.env1" ] || fail "uninstall removed credentials"
pass "multi-GPU uninstall targets the selected project and preserves installation state"

# Ambiguous generated filenames fail instead of choosing an arbitrary project.
AMBIGUOUS_DIR="$TEST_ROOT/ambiguous"
make_installer_case "$AMBIGUOUS_DIR"
touch "$AMBIGUOUS_DIR/docker-compose-generated.yml" "$AMBIGUOUS_DIR/docker-compose-generated.yaml"
if run_case "$AMBIGUOUS_DIR" bash ./worker-stop.sh --skip-update-check >"$TEST_ROOT/ambiguous.out" 2>&1; then
  fail "ambiguous generated Compose files should fail"
fi
assert_contains "$TEST_ROOT/ambiguous.out" "Both docker-compose-generated.yml and docker-compose-generated.yaml exist"
pass "ambiguous Compose ownership fails loudly"

# Duplicate worker credentials are rejected before any GPU probe or start.
DUPLICATE_DIR="$TEST_ROOT/duplicate"
make_installer_case "$DUPLICATE_DIR"
touch "$DUPLICATE_DIR/docker-compose-generated.yml"
printf 'API_KEY=key-0\nNFT_TOKEN_ID=same-token\n' > "$DUPLICATE_DIR/.env0"
printf 'API_KEY=key-1\nNFT_TOKEN_ID=same-token\n' > "$DUPLICATE_DIR/.env1"
: > "$TEST_ROOT/docker.log"
if run_case "$DUPLICATE_DIR" bash ./worker-start.sh --skip-update-check >"$TEST_ROOT/duplicate.out" 2>&1; then
  fail "duplicate NFT tokens should fail"
fi
assert_contains "$TEST_ROOT/duplicate.out" "NFT_TOKEN_ID is duplicated"
assert_not_contains "$TEST_ROOT/docker.log" "up -d"
pass "duplicate multi-GPU NFT credentials fail before startup"

# The generator and updater must recreate through Compose; docker restart keeps
# a container pinned to its old image and is never an acceptable update path.
assert_not_contains "$INSTALLER_DIR/worker-generator.sh" "docker restart"
assert_not_contains "$INSTALLER_DIR/worker-update-checker.sh" "docker restart"
assert_contains "$INSTALLER_DIR/worker-update-checker.sh" "--force-recreate --no-deps \"\$service\""
assert_not_contains "$INSTALLER_DIR/worker-update-checker.sh" "worker_compose_up true"
pass "automatic updates recreate only the acknowledged Compose service"

# Exercise one complete update-checker cycle: pull a changed image and compare
# the desired local image ID to the immutable image ID of the live container.
UPDATE_DIR="$TEST_ROOT/update"
make_installer_case "$UPDATE_DIR"
cp "$INSTALLER_DIR/worker-update-checker.sh" "$UPDATE_DIR/"
cp "$INSTALLER_DIR/worker-image-selector.sh" "$UPDATE_DIR/"
chmod +x "$UPDATE_DIR/worker-update-checker.sh"
touch "$UPDATE_DIR/docker-compose.yaml"
: > "$TEST_ROOT/docker.log"
: > "$TEST_ROOT/docker.state"
(
  cd "$UPDATE_DIR"
  PATH="$TEST_ROOT/bin:$PATH" \
    MOCK_DOCKER_LOG="$TEST_ROOT/docker.log" \
    MOCK_DOCKER_STATE="$TEST_ROOT/docker.state" \
    MOCK_UPDATE_FLOW=changed \
    MOCK_REMOTE_UPGRADE_ACK=1 \
    MOCK_CONTROL_DIR="$TEST_ROOT/update-control" \
    INTERVAL=0 \
    MAX_CHECKS=1 \
    PULL_RETRIES=0 \
    bash ./worker-update-checker.sh --skip-update-check
)
assert_contains "$TEST_ROOT/docker.log" "pull server"
assert_contains "$TEST_ROOT/docker.log" "up -d --pull never --force-recreate --no-deps server"
assert_contains "$TEST_ROOT/update-control/command-cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc.json" '"action":"drain"'
assert_not_contains "$TEST_ROOT/docker.log" "image prune"
assert_not_contains "$TEST_ROOT/docker.log" "builder prune"
pass "background update checker adopts a changed image without global Docker cleanup"

# A pre-pulled latest tag must still recreate a stale container. Comparing only
# the tag before and after this check is the historical bug: both snapshots are
# already the new ID even though the container still runs the old one.
: > "$TEST_ROOT/docker.log"
: > "$TEST_ROOT/docker.state"
(
  cd "$UPDATE_DIR"
  PATH="$TEST_ROOT/bin:$PATH" \
    MOCK_DOCKER_LOG="$TEST_ROOT/docker.log" \
    MOCK_DOCKER_STATE="$TEST_ROOT/docker.state" \
    MOCK_UPDATE_FLOW=prepulled \
    MOCK_REMOTE_UPGRADE_ACK=1 \
    MOCK_CONTROL_DIR="$TEST_ROOT/update-control" \
    INTERVAL=0 \
    MAX_CHECKS=1 \
    PULL_RETRIES=0 \
    bash ./worker-update-checker.sh --skip-update-check
)
assert_contains "$TEST_ROOT/docker.log" "up -d --pull never --force-recreate --no-deps server"
pass "background update checker adopts an image that was pulled before its check"

# A Compose migration to a different image repository must not keep following
# the old running container's Config.Image value.
: > "$TEST_ROOT/docker.log"
: > "$TEST_ROOT/docker.state"
(
  cd "$UPDATE_DIR"
  PATH="$TEST_ROOT/bin:$PATH" \
    MOCK_DOCKER_LOG="$TEST_ROOT/docker.log" \
    MOCK_DOCKER_STATE="$TEST_ROOT/docker.state" \
    MOCK_CONFIG_IMAGE=sogni/comfy-worker-cu13:latest \
    MOCK_UPDATE_FLOW=prepulled \
    MOCK_REMOTE_UPGRADE_ACK=1 \
    MOCK_CONTROL_DIR="$TEST_ROOT/update-control" \
    INTERVAL=0 \
    MAX_CHECKS=1 \
    PULL_RETRIES=0 \
    bash ./worker-update-checker.sh --skip-update-check
)
assert_contains "$TEST_ROOT/docker.log" "image inspect sogni/comfy-worker-cu13:latest"
assert_not_contains "$TEST_ROOT/docker.log" "{{.Config.Image}}"
assert_contains "$TEST_ROOT/docker.log" "up -d --pull never --force-recreate --no-deps server"
pass "background update checker follows the Compose image across repository migrations"

# A missing or crash-removed worker container is repaired instead of causing
# the checker to exit permanently.
: > "$TEST_ROOT/docker.log"
: > "$TEST_ROOT/docker.state"
(
  cd "$UPDATE_DIR"
  PATH="$TEST_ROOT/bin:$PATH" \
    MOCK_DOCKER_LOG="$TEST_ROOT/docker.log" \
    MOCK_DOCKER_STATE="$TEST_ROOT/docker.state" \
    MOCK_UPDATE_FLOW=missing \
    INTERVAL=0 \
    MAX_CHECKS=1 \
    PULL_RETRIES=0 \
    bash ./worker-update-checker.sh --skip-update-check
)
assert_contains "$TEST_ROOT/docker.log" "up -d --pull never --force-recreate --no-deps server"
pass "background update checker recreates a missing worker container"

# Do not churn a healthy container when its immutable image ID already matches
# the desired local image.
: > "$TEST_ROOT/docker.log"
: > "$TEST_ROOT/docker.state"
(
  cd "$UPDATE_DIR"
  PATH="$TEST_ROOT/bin:$PATH" \
    MOCK_DOCKER_LOG="$TEST_ROOT/docker.log" \
    MOCK_DOCKER_STATE="$TEST_ROOT/docker.state" \
    MOCK_UPDATE_FLOW=current \
    INTERVAL=0 \
    MAX_CHECKS=1 \
    PULL_RETRIES=0 \
    bash ./worker-update-checker.sh --skip-update-check
)
assert_not_contains "$TEST_ROOT/docker.log" "up -d"
pass "background update checker leaves a current healthy worker untouched"

# The published 1.0.161 image predates the v2 handshake. Its exact immutable
# digest is the sole one-time forced migration allowlist; unknown rebuilds or
# older images must never inherit that exception.
: > "$TEST_ROOT/docker.log"
: > "$TEST_ROOT/docker.state"
LEGACY_161_DIGEST="sha256:1575fd19b412a6ebdb6899aa295705e77cb51dd489949199fd8d72d16b74ef1f"
(
  cd "$UPDATE_DIR"
  PATH="$TEST_ROOT/bin:$PATH" \
    MOCK_DOCKER_LOG="$TEST_ROOT/docker.log" \
    MOCK_DOCKER_STATE="$TEST_ROOT/docker.state" \
    MOCK_UPDATE_FLOW=changed \
    MOCK_WORKER_VERSION=1.0.161 \
    MOCK_LIVE_REPO_DIGEST="$LEGACY_161_DIGEST" \
    MOCK_CONTROL_DIR="$TEST_ROOT/update-control" \
    INTERVAL=0 \
    MAX_CHECKS=1 \
    PULL_RETRIES=0 \
    bash ./worker-update-checker.sh --skip-update-check
)
assert_contains "$TEST_ROOT/docker.log" "up -d --pull never --force-recreate --no-deps server"
assert_not_contains "$TEST_ROOT/docker.log" "managed-read-ack"
pass "published worker 1.0.161 performs the explicit one-time migration to v2"

: > "$TEST_ROOT/docker.log"
: > "$TEST_ROOT/docker.state"
(
  cd "$UPDATE_DIR"
  PATH="$TEST_ROOT/bin:$PATH" \
    MOCK_DOCKER_LOG="$TEST_ROOT/docker.log" \
    MOCK_DOCKER_STATE="$TEST_ROOT/docker.state" \
    MOCK_UPDATE_FLOW=changed \
    MOCK_WORKER_VERSION=1.0.161 \
    MOCK_LIVE_REPO_DIGEST="sha256:9999999999999999999999999999999999999999999999999999999999999999" \
    MOCK_CONTROL_DIR="$TEST_ROOT/update-control" \
    INTERVAL=0 \
    MAX_CHECKS=1 \
    PULL_RETRIES=0 \
    bash ./worker-update-checker.sh --skip-update-check
)
assert_not_contains "$TEST_ROOT/docker.log" "up -d --pull never --force-recreate --no-deps server"
assert_not_contains "$TEST_ROOT/docker.log" "managed-read-ack"
pass "legacy migration refuses an unallowlisted 1.0.161 image digest"

: > "$TEST_ROOT/docker.log"
: > "$TEST_ROOT/docker.state"
(
  cd "$UPDATE_DIR"
  PATH="$TEST_ROOT/bin:$PATH" \
    MOCK_DOCKER_LOG="$TEST_ROOT/docker.log" \
    MOCK_DOCKER_STATE="$TEST_ROOT/docker.state" \
    MOCK_UPDATE_FLOW=changed \
    MOCK_WORKER_VERSION=1.0.161 \
    MOCK_LIVE_REPO_DIGEST="$LEGACY_161_DIGEST" \
    MOCK_TARGET_WORKER_VERSION=1.0.161 \
    MOCK_CONTROL_DIR="$TEST_ROOT/update-control" \
    INTERVAL=0 \
    MAX_CHECKS=1 \
    PULL_RETRIES=0 \
    bash ./worker-update-checker.sh --skip-update-check
)
assert_not_contains "$TEST_ROOT/docker.log" "up -d --pull never --force-recreate --no-deps server"
pass "legacy migration refuses a pulled target that does not advertise v2 support"

# The LLM worker installs to /opt/llm rather than /opt/comfy and versions on its
# own line, so both the manifest probe and the drain floor are resolved per
# product. Reading only /opt/comfy returns nothing, and a single shared floor
# rejects every LLM release -- either one leaves these workers un-upgradeable.
: > "$TEST_ROOT/docker.log"
: > "$TEST_ROOT/docker.state"
rm -rf "$TEST_ROOT/update-control"
mkdir -p "$TEST_ROOT/update-control"
(
  cd "$UPDATE_DIR"
  PATH="$TEST_ROOT/bin:$PATH" \
    MOCK_DOCKER_LOG="$TEST_ROOT/docker.log" \
    MOCK_DOCKER_STATE="$TEST_ROOT/docker.state" \
    MOCK_UPDATE_FLOW=prepulled \
    MOCK_WORKER_PRODUCT=sogni-llm-worker \
    MOCK_WORKER_VERSION=1.0.15 \
    MOCK_TARGET_WORKER_PRODUCT=sogni-llm-worker \
    MOCK_TARGET_WORKER_VERSION=1.0.15 \
    MOCK_REMOTE_UPGRADE_ACK=1 \
    MOCK_CONTROL_DIR="$TEST_ROOT/update-control" \
    INTERVAL=0 \
    MAX_CHECKS=1 \
    PULL_RETRIES=0 \
    bash ./worker-update-checker.sh --skip-update-check
)
assert_contains "$TEST_ROOT/update-control/command-cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc.json" '"action":"drain"'
assert_contains "$TEST_ROOT/docker.log" "up -d --pull never --force-recreate --no-deps server"
pass "an LLM worker drains and recreates against its own product floor"

# sogni-llm-worker 1.0.13 is the first release with the drain protocol; 1.0.12
# has to stay untouched even though it sorts above nothing on the Comfy line.
: > "$TEST_ROOT/docker.log"
: > "$TEST_ROOT/docker.state"
rm -rf "$TEST_ROOT/update-control"
mkdir -p "$TEST_ROOT/update-control"
(
  cd "$UPDATE_DIR"
  PATH="$TEST_ROOT/bin:$PATH" \
    MOCK_DOCKER_LOG="$TEST_ROOT/docker.log" \
    MOCK_DOCKER_STATE="$TEST_ROOT/docker.state" \
    MOCK_UPDATE_FLOW=prepulled \
    MOCK_WORKER_PRODUCT=sogni-llm-worker \
    MOCK_WORKER_VERSION=1.0.12 \
    MOCK_REMOTE_UPGRADE_ACK=1 \
    MOCK_CONTROL_DIR="$TEST_ROOT/update-control" \
    INTERVAL=0 \
    MAX_CHECKS=1 \
    PULL_RETRIES=0 \
    bash ./worker-update-checker.sh --skip-update-check
)
assert_not_contains "$TEST_ROOT/docker.log" "up -d"
pass "an LLM worker below its own drain floor is left untouched"

# An unrecognised package name has no known floor. Recreating it would abort
# whatever it was running, so it is refused rather than guessed at.
: > "$TEST_ROOT/docker.log"
: > "$TEST_ROOT/docker.state"
rm -rf "$TEST_ROOT/update-control"
mkdir -p "$TEST_ROOT/update-control"
(
  cd "$UPDATE_DIR"
  PATH="$TEST_ROOT/bin:$PATH" \
    MOCK_DOCKER_LOG="$TEST_ROOT/docker.log" \
    MOCK_DOCKER_STATE="$TEST_ROOT/docker.state" \
    MOCK_UPDATE_FLOW=prepulled \
    MOCK_WORKER_PRODUCT=some-other-worker \
    MOCK_WORKER_VERSION=9.9.9 \
    MOCK_REMOTE_UPGRADE_ACK=1 \
    MOCK_CONTROL_DIR="$TEST_ROOT/update-control" \
    INTERVAL=0 \
    MAX_CHECKS=1 \
    PULL_RETRIES=0 \
    bash ./worker-update-checker.sh --skip-update-check
)
assert_not_contains "$TEST_ROOT/docker.log" "up -d"
pass "a worker whose package name has no known drain floor is left untouched"

# The published 1.0.161 image is matched by version, image id and digest. Its
# package name was never part of that identity, so a manifest without one still
# has to yield a readable version -- otherwise the one-time migration silently
# stops working for the exact workers it exists to rescue.
: > "$TEST_ROOT/docker.log"
: > "$TEST_ROOT/docker.state"
rm -rf "$TEST_ROOT/update-control"
mkdir -p "$TEST_ROOT/update-control"
(
  cd "$UPDATE_DIR"
  PATH="$TEST_ROOT/bin:$PATH" \
    MOCK_DOCKER_LOG="$TEST_ROOT/docker.log" \
    MOCK_DOCKER_STATE="$TEST_ROOT/docker.state" \
    MOCK_UPDATE_FLOW=changed \
    MOCK_WORKER_PRODUCT= \
    MOCK_WORKER_VERSION=1.0.161 \
    MOCK_LIVE_REPO_DIGEST="$LEGACY_161_DIGEST" \
    MOCK_CONTROL_DIR="$TEST_ROOT/update-control" \
    INTERVAL=0 \
    MAX_CHECKS=1 \
    PULL_RETRIES=0 \
    bash ./worker-update-checker.sh --skip-update-check
)
assert_contains "$TEST_ROOT/docker.log" "up -d --pull never --force-recreate --no-deps server"
pass "legacy migration still reads a version from a manifest with no name field"

# The mock's container state persists between cases and the next one does not
# reset it, so hand back the empty slate the original ordering provided.
: > "$TEST_ROOT/docker.state"

# A remotely requested digest must match the RepoDigest pulled for this exact
# service. A stale or forged target is cancelled without draining or recreating.
: > "$TEST_ROOT/docker.log"
rm -rf "$TEST_ROOT/update-control"
mkdir -p "$TEST_ROOT/update-control"
REMOTE_NONCE="ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff"
REMOTE_WRONG_DIGEST="sha256:eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee"
REMOTE_REQUEST="$REMOTE_NONCE"$'\t'"1.0.163"$'\t'"$REMOTE_WRONG_DIGEST"
(
  cd "$UPDATE_DIR"
  PATH="$TEST_ROOT/bin:$PATH" \
    MOCK_DOCKER_LOG="$TEST_ROOT/docker.log" \
    MOCK_DOCKER_STATE="$TEST_ROOT/docker.state" \
    MOCK_UPDATE_FLOW=prepulled \
    MOCK_REMOTE_REQUEST="$REMOTE_REQUEST" \
    MOCK_CONTROL_DIR="$TEST_ROOT/update-control" \
    INTERVAL=0 \
    MAX_CHECKS=1 \
    PULL_RETRIES=0 \
    bash ./worker-update-checker.sh --skip-update-check
)
MISMATCH_COMMAND="$TEST_ROOT/update-control/command-cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc.json"
assert_contains "$MISMATCH_COMMAND" '"action":"cancel"'
assert_contains "$MISMATCH_COMMAND" '"reason":"digest-mismatch"'
assert_not_contains "$TEST_ROOT/docker.log" "up -d"
pass "managed upgrade rejects a requested digest that does not match the pulled service image"

# Failure to receive the exact nonce-bound drained acknowledgement leaves the
# current container running and explicitly cancels the worker's readiness hold.
: > "$TEST_ROOT/docker.log"
rm -rf "$TEST_ROOT/update-control"
mkdir -p "$TEST_ROOT/update-control"
: > "$TEST_ROOT/heartbeat.log"
: > "$TEST_ROOT/ack.count"
(
  cd "$UPDATE_DIR"
  PATH="$TEST_ROOT/bin:$PATH" \
    MOCK_DOCKER_LOG="$TEST_ROOT/docker.log" \
    MOCK_DOCKER_STATE="$TEST_ROOT/docker.state" \
    MOCK_UPDATE_FLOW=prepulled \
    MOCK_CONTROL_DIR="$TEST_ROOT/update-control" \
    MANAGED_UPGRADE_DRAIN_TIMEOUT=1 \
    MANAGED_UPGRADE_POLL_INTERVAL=1 \
    INTERVAL=0 \
    MAX_CHECKS=1 \
    PULL_RETRIES=0 \
    bash ./worker-update-checker.sh --skip-update-check
)
TIMEOUT_COMMAND="$TEST_ROOT/update-control/command-cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc.json"
assert_contains "$TIMEOUT_COMMAND" '"action":"cancel"'
assert_contains "$TIMEOUT_COMMAND" '"reason":"drain-timeout"'
assert_not_contains "$TEST_ROOT/docker.log" "up -d"
pass "managed upgrade cancels a timed-out drain without recreating the worker"

# Generated multi-GPU projects publish liveness independently in each running
# container and only recreate the service whose exact container acknowledged.
MULTI_UPDATE_DIR="$TEST_ROOT/multi-update"
make_installer_case "$MULTI_UPDATE_DIR"
cp "$INSTALLER_DIR/worker-update-checker.sh" "$MULTI_UPDATE_DIR/"
cp "$INSTALLER_DIR/worker-image-selector.sh" "$MULTI_UPDATE_DIR/"
chmod +x "$MULTI_UPDATE_DIR/worker-update-checker.sh"
touch "$MULTI_UPDATE_DIR/docker-compose-generated.yml"
: > "$TEST_ROOT/docker.log"
rm -rf "$TEST_ROOT/update-control"
mkdir -p "$TEST_ROOT/update-control"
(
  cd "$MULTI_UPDATE_DIR"
  PATH="$TEST_ROOT/bin:$PATH" \
    MOCK_DOCKER_LOG="$TEST_ROOT/docker.log" \
    MOCK_DOCKER_STATE="$TEST_ROOT/docker.state" \
    MOCK_UPDATE_FLOW=prepulled \
    MOCK_MULTI_UPGRADE_FLOW=1 \
    MOCK_REMOTE_UPGRADE_ACK=1 \
    MOCK_ACK_COUNTER_FILE="$TEST_ROOT/ack.count" \
    MOCK_ACK_AFTER=3 \
    MOCK_HEARTBEAT_LOG="$TEST_ROOT/heartbeat.log" \
    MOCK_CONTROL_DIR="$TEST_ROOT/update-control" \
    INTERVAL=0 \
    MAX_CHECKS=1 \
    PULL_RETRIES=0 \
    bash ./worker-update-checker.sh --skip-update-check
)
assert_contains "$TEST_ROOT/update-control/host-cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc.json" '"service":"worker0"'
assert_contains "$TEST_ROOT/update-control/host-eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee.json" '"service":"worker1"'
assert_contains "$TEST_ROOT/docker.log" "up -d --pull never --force-recreate --no-deps worker0"
assert_not_contains "$TEST_ROOT/docker.log" "up -d --pull never --force-recreate --no-deps worker1"
[ "$(grep -Fxc 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee' "$TEST_ROOT/heartbeat.log")" -ge 3 ] || fail "non-draining service liveness was not refreshed during every drain poll"
pass "multi-GPU updater refreshes every service heartbeat during drain and recreates only one acknowledged worker"

# Poll cadences cannot reach the host TTL, and drain deadlines must retain a
# full poll plus clock-skew margin inside the signed command lifetime.
if (
  cd "$UPDATE_DIR"
  PATH="$TEST_ROOT/bin:$PATH" MOCK_DOCKER_LOG="$TEST_ROOT/docker.log" MOCK_DOCKER_STATE="$TEST_ROOT/docker.state" \
    MOCK_UPDATE_FLOW=current INTERVAL=0 MAX_CHECKS=1 PULL_RETRIES=0 \
    MANAGED_UPGRADE_HOST_TTL=2 MANAGED_UPGRADE_POLL_INTERVAL=2 \
    bash ./worker-update-checker.sh --skip-update-check
) >/dev/null 2>&1; then
  fail "updater accepted a poll cadence equal to its host TTL"
fi
if (
  cd "$UPDATE_DIR"
  PATH="$TEST_ROOT/bin:$PATH" MOCK_DOCKER_LOG="$TEST_ROOT/docker.log" MOCK_DOCKER_STATE="$TEST_ROOT/docker.state" \
    MOCK_UPDATE_FLOW=current INTERVAL=0 MAX_CHECKS=1 PULL_RETRIES=0 \
    MANAGED_UPGRADE_MESSAGE_TTL=10 MANAGED_UPGRADE_DRAIN_TIMEOUT=4 MANAGED_UPGRADE_POLL_INTERVAL=1 \
    bash ./worker-update-checker.sh --skip-update-check
) >/dev/null 2>&1; then
  fail "updater accepted a drain deadline without poll and clock-skew margin"
fi
pass "managed-upgrade timing boundaries preserve liveness and command validity"

# A Docker restart caused by the admin Boot signal keeps the same container ID
# and RestartCount. The checker must observe the persistent StartedAt change
# even if its polling misses the transient stopped state.
: > "$TEST_ROOT/docker.log"
: > "$TEST_ROOT/docker.state"
(
  cd "$UPDATE_DIR"
  PATH="$TEST_ROOT/bin:$PATH" \
    MOCK_DOCKER_LOG="$TEST_ROOT/docker.log" \
    MOCK_DOCKER_STATE="$TEST_ROOT/docker.state" \
    MOCK_UPDATE_FLOW=event-changed \
    MOCK_REMOTE_UPGRADE_ACK=1 \
    MOCK_CONTROL_DIR="$TEST_ROOT/update-control" \
    INTERVAL=20 \
    EVENT_POLL_INTERVAL=1 \
    MAX_CHECKS=2 \
    PULL_RETRIES=0 \
    bash ./worker-update-checker.sh --skip-update-check
) > "$TEST_ROOT/update-event.out" &
EVENT_CHECKER_PID=$!
for _ in {1..100}; do
  grep -Fq "Watching worker lifecycle and managed-upgrade requests" "$TEST_ROOT/update-event.out" 2>/dev/null && break
  sleep 0.05
done
grep -Fq "Watching worker lifecycle and managed-upgrade requests" "$TEST_ROOT/update-event.out" 2>/dev/null || fail "event checker did not establish its lifecycle watch"
printf 'booted\n' > "$TEST_ROOT/docker.state"
for _ in {1..100}; do
  if ! kill -0 "$EVENT_CHECKER_PID" 2>/dev/null; then
    break
  fi
  sleep 0.05
done
if kill -0 "$EVENT_CHECKER_PID" 2>/dev/null; then
  kill "$EVENT_CHECKER_PID" 2>/dev/null || true
  wait "$EVENT_CHECKER_PID" 2>/dev/null || true
  fail "container lifecycle change did not wake the updater"
fi
wait "$EVENT_CHECKER_PID"
[ "$(grep -c ' pull server' "$TEST_ROOT/docker.log" 2>/dev/null || true)" -eq 2 ] || fail "Boot lifecycle change did not trigger exactly one immediate pull"
assert_contains "$TEST_ROOT/docker.log" "up -d --pull never --force-recreate --no-deps server"
assert_contains "$TEST_ROOT/update-event.out" "Worker container lifecycle changed; checking for updates immediately"
pass "admin Boot lifecycle change wakes the updater and adopts the new image"

echo "All $PASS_COUNT installer lifecycle tests passed."
