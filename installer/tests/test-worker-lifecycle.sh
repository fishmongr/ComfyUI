#!/bin/bash
set -Eeuo pipefail

INSTALLER_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TEST_ROOT="$(mktemp -d)"
BACKGROUND_PID=""
cleanup() {
  if [[ "$BACKGROUND_PID" =~ ^[0-9]+$ ]]; then
    kill "$BACKGROUND_PID" 2>/dev/null || true
  fi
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
make_installer_case "$BACKGROUND_DIR"
cp "$INSTALLER_DIR/worker-update-checker.sh" "$BACKGROUND_DIR/"
chmod +x "$BACKGROUND_DIR/worker-update-checker.sh"
touch "$BACKGROUND_DIR/docker-compose-generated.yml"
printf 'API_KEY=key-0\nNFT_TOKEN_ID=token-0\n' > "$BACKGROUND_DIR/.env0"
printf 'API_KEY=key-1\nNFT_TOKEN_ID=token-1\n' > "$BACKGROUND_DIR/.env1"
: > "$TEST_ROOT/docker.log"
(
  cd "$BACKGROUND_DIR"
  PATH="$TEST_ROOT/bin:$PATH" \
    MOCK_DOCKER_LOG="$TEST_ROOT/docker.log" \
    MOCK_INSTALL_FLOW=1 \
    INTERVAL=60 \
    bash ./worker-start.sh --skip-update-check --no-update
) > "$TEST_ROOT/background.out"
assert_contains "$TEST_ROOT/background.out" "Background update checker started and verified"
BACKGROUND_PID="$(cat "$BACKGROUND_DIR/.worker-update-checker.pid")"
kill -0 "$BACKGROUND_PID" 2>/dev/null || fail "verified background update checker is not running"
BACKGROUND_ARGS="$(ps -p "$BACKGROUND_PID" -o args= 2>/dev/null || true)"
[[ "$BACKGROUND_ARGS" == *"$BACKGROUND_DIR/worker-update-checker.sh"* ]] || fail "background PID belongs to the wrong command"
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
assert_contains "$INSTALLER_DIR/worker-update-checker.sh" "worker_compose_up true"
pass "automatic updates use Compose recreation instead of docker restart"

# Exercise one complete update-checker cycle: pull a changed image and compare
# the desired local image ID to the immutable image ID of the live container.
UPDATE_DIR="$TEST_ROOT/update"
make_installer_case "$UPDATE_DIR"
cp "$INSTALLER_DIR/worker-update-checker.sh" "$UPDATE_DIR/"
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
    INTERVAL=0 \
    MAX_CHECKS=1 \
    PULL_RETRIES=0 \
    bash ./worker-update-checker.sh --skip-update-check
)
assert_contains "$TEST_ROOT/docker.log" "pull server"
assert_contains "$TEST_ROOT/docker.log" "up -d --pull never --force-recreate"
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
    INTERVAL=0 \
    MAX_CHECKS=1 \
    PULL_RETRIES=0 \
    bash ./worker-update-checker.sh --skip-update-check
)
assert_contains "$TEST_ROOT/docker.log" "up -d --pull never --force-recreate"
pass "background update checker adopts an image that was pulled before its check"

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
assert_contains "$TEST_ROOT/docker.log" "up -d --pull never --force-recreate"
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

# A Docker restart caused by the admin Boot signal increments RestartCount on
# the same container. The checker must observe that lifecycle change and pull
# again immediately instead of sleeping for the full periodic interval.
: > "$TEST_ROOT/docker.log"
: > "$TEST_ROOT/docker.state"
(
  cd "$UPDATE_DIR"
  PATH="$TEST_ROOT/bin:$PATH" \
    MOCK_DOCKER_LOG="$TEST_ROOT/docker.log" \
    MOCK_DOCKER_STATE="$TEST_ROOT/docker.state" \
    MOCK_UPDATE_FLOW=event-changed \
    INTERVAL=20 \
    EVENT_POLL_INTERVAL=1 \
    MAX_CHECKS=2 \
    PULL_RETRIES=0 \
    bash ./worker-update-checker.sh --skip-update-check
) > "$TEST_ROOT/update-event.out" &
EVENT_CHECKER_PID=$!
for _ in {1..100}; do
  [ "$(grep -c ' pull server' "$TEST_ROOT/docker.log" 2>/dev/null || true)" -ge 1 ] && break
  sleep 0.05
done
[ "$(grep -c ' pull server' "$TEST_ROOT/docker.log" 2>/dev/null || true)" -ge 1 ] || fail "event checker did not complete its initial pull"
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
assert_contains "$TEST_ROOT/docker.log" "up -d --pull never --force-recreate"
assert_contains "$TEST_ROOT/update-event.out" "Worker container lifecycle changed; checking for updates immediately"
pass "admin Boot lifecycle change wakes the updater and adopts the new image"

echo "All $PASS_COUNT installer lifecycle tests passed."
