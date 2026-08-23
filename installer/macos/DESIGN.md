# Sogni Worker for macOS — design notes

Engineer-facing companion to `README.md`. Everything in `installer/macos/` is
bash 3.2 (macOS `/bin/bash`), `set -Eeuo pipefail`, no shellcheck-only
constructs; `tests/run-all.sh` must pass on any Apple Silicon Mac without
downloading multi-GB artifacts and without installing anything.

## Why a native LaunchAgent and not Docker

Docker on macOS cannot reach the Metal GPU, so the worker is a native process.
It runs as a **per-user LaunchAgent** in the GUI session (`gui/<uid>`) rather
than a root daemon: MPS needs a logged-in session, the credentials live in the
user's login Keychain, and a per-user agent cannot be turned into a root
foothold by the user's own state directory. The price is that the worker only
runs while that user is logged in (documented for end users).

## On-disk layout

```
/Library/Application Support/Sogni/Worker/            SOGNI_ROOT, root:wheel, go-w
  releases/<version>/                                  one immutable release
    VERSION                                            "1.0.0"
    release.env                                        pins + build stamps (no secrets)
    bin/sogni-worker                                   CLI (bash)
    bin/sogni-worker-run                               launchd runner (bash)
    bin/uv                                             pinned uv (sha256)
    bin/ffmpeg                                         pinned static ffmpeg (sha256)   [placeholder]
    node/bin/node                                      pinned Node.js (sha256)
    lib/install-lib.sh                                 postinstall + `repair` logic
    etc/com.sogni.worker.plist                         LaunchAgent template
    etc/requirements-macos.lock                        uv pip compile --generate-hashes
    etc/patches/comfyui-gguf/*.patch                   provenance of the vendored node
    python/                                            uv-managed CPython (postinstall)
    venv/                                              uv venv + uv pip sync --require-hashes (postinstall)
    comfy/                                             git archive of HEAD (see exclusions)
      custom_nodes/ComfyUI-GGUF                        upstream @ GGUF_COMMIT + 4 Sogni patches
      custom_nodes/comfyui-krea2edit                   upstream @ KREA2EDIT_COMMIT
      worker/dist/worker.js + worker/package.json      supervisor bundle
      models-skel/                                     tracked placeholders + SD yaml configs
      models, input, output, temp, user, .tmp-downloads, worker/temp
                                                       root-owned symlinks -> user state dir
  current -> releases/<version>                        atomically swapped by postinstall
/usr/local/bin/sogni-worker -> current/bin/sogni-worker

~/Library/Application Support/Sogni/Worker/            WORKER_HOME, user-owned
  models/                                              tmutil addexclusion
  data/                                                WORKER_DATA_DIR (0700): serverConfig.json,
                                                       bootMetrics.json, control.token, config.json,
                                                       input/ output/ temp/ user/ .tmp-downloads/ worker-temp/
  logs/worker.log, worker.err.log                      launchd StandardOut/ErrPath, truncated at 50 MB
~/Library/LaunchAgents/com.sogni.worker.plist
```

`COMFY_ROOT` for the worker is `current/comfy`, exactly like the Docker image:
the worker resolves `models/`, `input/`, `output/`, `.tmp-downloads/`,
`workflows/`, `scripts/` and `worker/test-assets/` relative to it. The
user-writable ones are root-owned symlinks into `WORKER_HOME`, created by
postinstall (`sogni_bind_user`). This keeps every code path root-owned while
ComfyUI and the worker keep their default directory logic. Consequence: a
release is bound to one console user; a second user on the same Mac needs
`sudo sogni-worker repair` from their session, which rebinds the symlinks.

## Install flow (`scripts/preinstall`, `scripts/postinstall`, `lib/install-lib.sh`)

1. `preinstall` (root): refuse non-arm64 / macOS < 15 (mirrors
   `distribution.xml`), `launchctl bootout gui/<uid>/com.sogni.worker` for the
   console user so nothing is running while the payload lands.
2. Payload: `releases/<version>/` only. No files outside it (tested).
3. `postinstall` (root), idempotent across upgrades:
   - `sogni_release_bootstrap`: `uv python install <PYTHON_VERSION>` into
     `python/`, `uv venv`, `uv pip sync --require-hashes --compile-bytecode`
     from the lock, `compileall comfy/`, `import torch` smoke test. Writes
     `.bootstrap-complete`; a rerun is a no-op. Failure restores the previous
     release's agent, leaves `current` alone and fails the install.
   - `sogni_release_lockdown`: `chown -Rh root:wheel`, `chmod -R go-w`, strip
     setuid.
   - `sogni_swap_current` (rename-based), `/usr/local/bin` symlink.
   - `sogni_bind_user`: per-user dirs, seed `models/` from `models-skel`,
     root-owned symlinks, `tmutil addexclusion models`, default
     `data/config.json` (`{"env":"production","network":"relaxed"}`), render
     the plist template (`__SOGNI_ROOT__`, `__WORKER_HOME__`), then
     `launchctl enable` + `bootstrap gui/<uid>`.
   - `sogni_prune_releases 2`: keep current + previous.
   Console user = `stat -f %Su /dev/console`, falling back to `SUDO_USER` /
   `USER` for headless installs; with no user found the code is installed and
   the operator is told to run `sudo sogni-worker repair`.

## Runtime (`bin/sogni-worker-run`)

Mirrors `scripts/mac_worker_boot.sh` minus every install step: host checks,
Keychain presence check (never reads the value), `SOGNI_ENV` / network /
extra args from `data/config.json` (parsed with `plutil`, so no Python/jq
dependency), ComfyUI on `127.0.0.1:COMFY_PORT` with
`--use-pytorch-cross-attention`, wait for `/system_stats`, then
`node worker/dist/worker.js` with `COMFY_PLATFORM=mps`, `COMFY_ROOT`,
`HEALTH_CHECK_PORT=HEALTH_PORT`. SIGTERM from launchd is treated as a
deliberate stop (exit 0, children stopped with a 30 s bound); a supervisor
crash exits non-zero so `KeepAlive.SuccessfulExit=false` restarts after
`ThrottleInterval 30`. No API key in the Keychain → exit 0 with a log line, so
launchd does not thrash before `sogni-worker login`.

**Sleep prevention.** Right after the supervisor starts, the runner starts
`caffeinate -i -s -w <supervisor pid>`: `-i` blocks idle system sleep, `-s`
additionally blocks system sleep on AC (a no-op on battery, where the policy
below pauses the worker anyway), and `-w` ties the assertion to the
supervisor's lifetime so caffeinate exits by itself when the supervisor does.
The companion form was chosen over wrapping (`caffeinate -i -s node …`) on
purpose: the runner keeps signalling the supervisor directly, so the existing
SIGTERM → 30 s → SIGKILL bound applies to node itself, and a SIGKILLed wrapper
can never orphan a live supervisor (caffeinate forwards SIGTERM and propagates
the exit code, but not SIGKILL). `shutdown` still kills a leftover caffeinate
so no assertion outlives the runner. The display is allowed to sleep.

**Power / idle / thermal / memory policy** (`worker/src/support/macPowerPolicy.ts`,
darwin only, polled every 20 s via `pmset -g batt`, `sysctl -n
machdep.xcpm.cpu_thermal_level` → `pmset -g therm` fallback, `ioreg -c
IOHIDSystem -d 4` HIDIdleTime, and `vm_stat`). `SOGNI_MAC_RUN_ON_BATTERY`
(default 0), `SOGNI_MAC_IDLE_ONLY_MINUTES` (default 0 = always),
`SOGNI_MAC_PAUSE_WHEN_THROTTLED` (default 1) and `SOGNI_MAC_MIN_FREE_GB`
(default 0 = off) carry their defaults in the plist `EnvironmentVariables`;
`sogni-worker set-policy` writes `runOnBattery`, `idleOnlyMinutes`,
`pauseWhenThrottled`, `minFreeGb` into `data/config.json`, which
`resolve_policy` in the runner turns back into those variables (config.json
wins; unparseable → the default). Each active condition is one SogniClient
readiness hold with its own reason (`mac-policy:battery`,
`mac-policy:user-active`, `mac-policy:thermal`, `mac-policy:memory`): the
socket stays up, an admitted job finishes, no new job is taken. Holds are keyed
by reason (never stacked), kept at least 60 s so a flapping signal cannot churn
readiness, logged once per transition, and compose with the control-API pause
through the same `readinessHolds` map in `SogniClient` — readiness is
re-advertised only when the last hold of any origin is released. Unknown
readings (no battery, the Apple Silicon `sysctl` that does not exist, `pmset -g
therm` without a `CPU_Speed_Limit`, an unreadable `ioreg`, a `vm_stat` missing
a counter) never pause. `GET /control/status` reports `macPolicy` (settings,
per-signal readings, `memory: {freeGb, thresholdGb}`, active holds; `null` off
macOS) and `readinessHolds` (every hold in force, whatever its origin).

**Sharing unified memory with Studio Pro.** The worker runs next to Sogni
Studio Pro's own CoreML worker and the owner's apps, all in one pool of
unified memory, so two more knobs exist and are meant to be used together:

- *Free-memory gate* (`SOGNI_MAC_MIN_FREE_GB`, `set-policy --min-free GB`).
  Free is `vm_stat`'s `Pages free + Pages inactive + Pages speculative` times
  the page size from its header — inactive and speculative pages are file
  cache the kernel returns on demand, and counting only `Pages free` would
  call a healthy Mac starved. The rule is evaluated only while the worker is
  **idle**: "busy" is `SogniClient.hasActiveJob()`, the same
  `WorkerActivityGate` job lease `GET /control/status` reports as `busy`, which
  spans admission through cancellation cleanup. A running job's own weights
  push free memory down and must not read as pressure from somebody else;
  and a readiness hold never interrupts an admitted job anyway. The hold is
  taken at free < threshold and released at free ≥ threshold + 2 GB
  (hysteresis), on top of the 60 s minimum hold, so a reading hovering at the
  limit cannot flap readiness. Release does not wait for the worker to go
  idle. `vm_stat` is read every poll even with the rule off, so the `memory`
  line in `sogni-worker status` is how an operator picks a threshold.
- *Model release between jobs* (`releaseModelsBetweenJobs` in `config.json`,
  `set-policy --release-models on|off`, plist `SOGNI_MAC_RELEASE_MODELS=0`).
  The runner, not the supervisor, consumes it: `start_comfy` appends
  `--disable-smart-memory` to ComfyUI's argv (once, even if `comfyExtraArgs`
  already carries it). Why it exists: ComfyUI's smart memory keeps the last
  job's weights resident between jobs — 20–40 GB for the video models — so a
  free-memory gate is only truthful when those weights are actually
  released. Without it the worker's own leftovers would keep free memory
  under the threshold and the gate would park the worker on its own models.
  The price is a reload from disk per job.

The worker itself (`worker/src/config.ts` + `utils/keychain.ts`) reads
`API_KEY` / `NFT_TOKEN_ID` from the environment first, then from the Keychain
service `com.sogni.worker` (accounts `api-key`, `nft-token-id`) via
`security find-generic-password -w`. The plist never carries credentials.

## CLI (`bin/sogni-worker`)

| Command | Mechanism |
| --- | --- |
| `login` | prompt (hidden) → `POST {socketApi}/v1/client/key` with `Content-Type: text/plain` and the key as the body (same call as `SogniClient.validateClientKey`), body passed via a 0600 temp file → `security add-generic-password -U -s com.sogni.worker -a api-key` → `restart` |
| `logout` | `security delete-generic-password` for both accounts, `stop` |
| `start/stop/restart` | `launchctl enable/bootstrap`, `bootout` + `disable` (survives re-login), `kickstart -k` |
| `status` | `launchctl print gui/<uid>/com.sogni.worker` (state/pid), configured `policy` (config.json → plist default), `GET /health`, `GET /control/status` plus a one-line `power` summary of its `macPolicy` object (source, thermal, user idle, active holds) and a `memory` line (`free X GB / min Y GB (idle only)` from `macPolicy.memory`) |
| `set-policy` | `--on-battery on\|off`, `--idle-only MINUTES`, `--pause-when-throttled on\|off`, `--min-free GB`, `--release-models on\|off`; merges into `data/config.json` like `set-env` (other keys preserved), restarts if running |
| `pause/resume` | `POST /control/{pause,resume}` with `x-sogni-control-token: <data/control.token>` (header passed with `curl -H @file`, not argv) |
| `doctor` | arm64, macOS ≥ 15, RAM ≥ 16 GB, free disk ≥ RAM + 20 GB, release present and root-owned, venv `import torch` + MPS, bundled node ≥ 20.19, ffmpeg, ports 8188/8000, plist, Keychain, Time Machine exclusion; `--dry-run` reports without failing |
| `update` | `GET https://api.sogni.ai/v1/worker/release/macos` → `{version, pkgUrl, sha256, signature}`; newer-than-installed → download (https only) → `shasum -a 256` → `minisign -Vm` against `SOGNI_RELEASE_PUBKEY` when minisign is present and the key is not the placeholder → `sudo installer -pkg … -target /` |
| `repair` | re-runs the postinstall steps for `SUDO_USER` via `lib/install-lib.sh` |
| `uninstall` | bootout, remove plist, `sudo rm -rf SOGNI_ROOT`, `pkgutil --forget`; `--purge` adds WORKER_HOME + Keychain entries |
| `set-env`, `set-network` | rewrite `data/config.json` (validated via `plutil -convert json`), restart if running |

`SOGNI_WORKER_ROOT`, `SOGNI_WORKER_HOME`, `SOGNI_WORKER_PLIST`,
`SOGNI_WORKER_KEYCHAIN_SERVICE` and `SOGNI_WORKER_RELEASE_URL` override the
defaults; the offline test uses them to sandbox the CLI.

## Security model

- **Signed + notarized pkg**: `build-pkg.sh --sign "Developer ID Installer: …"
  --notarize <profile>` (productbuild `--sign --timestamp`, `notarytool submit
  --wait`, `stapler staple`). `--app-sign` re-signs the vendored uv/node/ffmpeg
  Mach-O binaries with the hardened runtime so notarization does not depend on
  upstream signatures. `--unsigned` is for local tests only.
- **Root-owned release**: every byte the LaunchAgent executes (`bin/`, `lib/`,
  `comfy/`, `venv/`, `node/`, `python/`) is `root:wheel`, `go-w`. The user's
  session can only influence data (models, inputs, config.json). The plist in
  `~/Library/LaunchAgents` is necessarily user-writable; that is the residual
  trust boundary of any per-user agent and is why `status`/`doctor` report the
  release path and ownership.
- **Hash-pinned dependencies**: uv and node tarballs by version + sha256
  (`pins.sh`), CPython by exact version through uv's embedded
  python-build-standalone manifest (uv itself being the pinned trust anchor),
  wheels by `requirements-macos.lock` (`--generate-hashes`, enforced with
  `uv pip sync --require-hashes`), custom nodes vendored at build time at
  pinned commits with `patches/` applied and `.git` stripped. No git, pip or
  network access is needed at runtime.
- **Credentials in the Keychain**, never in a file or the plist. The CLI
  keeps secrets out of argv where the tool allows it (validation body via
  file, control token via header file); `security add-generic-password -w`
  has no file form, so the key is briefly visible in `ps` on the user's own
  machine during `login` — documented trade-off.
- **Signed update manifest**: sha256 always; minisign signature once
  `SOGNI_RELEASE_PUBKEY` is real and the release pipeline signs with
  `--minisign-key`. Apple notarization covers the pkg itself either way.
- **Loopback control API** (`worker/src/support/workerControl.ts`):
  `GET /control/status` unauthenticated, `POST /control/pause|resume` gated by
  the 0600 `data/control.token`; the health server binds `127.0.0.1` on macOS.
  This is the surface Sogni Studio Pro uses to coordinate with the worker.

## Build (`build-pkg.sh`)

`git archive HEAD` (tracked files only) minus `worker/src`, `worker/test`,
`worker/scripts`, `tests*`, `docs`, `installer`, `benchmarks`, `.github`,
`.ci`, `Dockerfile*`, `docker-compose*`; `worker/dist/worker.js` is copied in
(built with `npm run build` only if missing); custom nodes are cloned at the
pinned commit and patched (`--skip-downloads` copies the local
`custom_nodes/` checkouts instead and omits the binaries); `pkgbuild` →
`productbuild` with `distribution.xml.in` (`hostArchitectures="arm64"`,
`os-version min="15.0"`). Outputs `dist/SogniWorker-<v>.pkg`, `.sha256`, and a
`release-macos.json` manifest skeleton. Refresh the wheel lock with
`refresh-lock.sh` (uses `venv-mac` as a constraints source so the lock
reproduces the environment validated on Apple Silicon).

A build shell launched from a provenance-tracked app stamps every staged file
with the kernel-managed `com.apple.provenance` xattr, which `xattr -c` cannot
remove; `pkgbuild` then records an AppleDouble `._` shadow per entry. The
Installer drops the attribute, so the installed tree is clean, but build
release packages from Terminal/ssh/CI for a clean BOM (`build-pkg.sh` warns).

## Tests (`tests/`)

- `test-shell-syntax.sh`: `bash -n` on every script, bash-4-only construct
  scan for runtime scripts, plist/XML lint, lock + pin sanity.
- `test-build-unsigned.sh`: `build-pkg.sh --unsigned --skip-downloads
  --without-ffmpeg` into a temp dir, `pkgutil --expand` + `lsbom`: expected
  files present, excluded trees absent, no `.git`/`__pycache__`/`.DS_Store`,
  no paths outside the release dir, PackageInfo/Distribution/release.env
  values, plist keys, staged scripts parse, `worker.js` byte-identical,
  second build idempotent.
- `test-cli-offline.sh`: sandboxed CLI against a fake un-bootstrapped release:
  help/version/status/doctor --dry-run/config/pause/lifecycle/update/login
  all degrade gracefully; `set-policy` (including `--min-free` and
  `--release-models`) merges into `config.json` without clobbering env/network
  (and vice versa), rejects bad values, and shows up in `status`; the rendered
  plist carries the five policy defaults; a stub `/control/status` server
  proves the `power` and `memory` status lines parse the worker's JSON; runner
  refuses to start and explains why.
- `test-runner-lifecycle.sh`: `sogni-worker-run` against a stub ComfyUI
  (`python3 -m http.server` answering `/system_stats`, recording its argv), a
  stub supervisor and a stub `caffeinate` on PATH: readiness wait,
  `config.json` env/network and policy keys applied (`SOGNI_MAC_*` exported to
  the supervisor, defaults for absent keys), `releaseModelsBetweenJobs` on →
  `--disable-smart-memory` in ComfyUI's argv exactly once and off → absent,
  `COMFY_ROOT` / `HEALTH_CHECK_PORT` wiring, `caffeinate -i -s -w <supervisor
  pid>` started and gone after shutdown, SIGTERM → exit 0 with both children
  stopped, supervisor crash → same non-zero exit with caffeinate gone, no
  credentials → exit 0 without starting ComfyUI, 50 MB log truncation.

`tests/run-all.sh` runs all four.

## Placeholders / TODO before first public release

| Item | Where | Needed value |
| --- | --- | --- |
| Developer ID Installer identity | `build-pkg.sh --sign` | Sogni's "Developer ID Installer: …" certificate |
| Developer ID Application identity | `build-pkg.sh --app-sign` | Sogni's "Developer ID Application: …" certificate (re-signs uv/node/ffmpeg) |
| Notary keychain profile | `build-pkg.sh --notarize` | `xcrun notarytool store-credentials <profile>` on the build Mac |
| Static ffmpeg | `pins.sh` `FFMPEG_URL` / `FFMPEG_SHA256` | publish an arm64 static build to `https://cdn.sogni.ai/tools/macos-arm64/ffmpeg`, record sha256 (until then build with `--without-ffmpeg`) |
| Release manifest endpoint | `bin/sogni-worker` `RELEASE_MANIFEST_URL` | `https://api.sogni.ai/v1/worker/release/macos` serving `dist/release-macos.json` |
| pkg download URL | `build-pkg.sh` manifest `pkgUrl` | real CDN path (`https://cdn.sogni.ai/worker/macos/SogniWorker-<v>.pkg` assumed) |
| minisign public key | `bin/sogni-worker` `SOGNI_RELEASE_PUBKEY` | real key; sign with `build-pkg.sh --minisign-key` |
| One-line installer | `README.md` | `https://api.sogni.ai/v1/download/worker/macos` script that downloads the pkg and runs `installer` |
