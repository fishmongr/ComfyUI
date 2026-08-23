# Sogni Worker for macOS

Sogni Worker turns an Apple Silicon Mac into a **Relaxed Worker** on the Sogni
Supernet: it runs ComfyUI natively on the Metal GPU (PyTorch MPS), takes image
and video jobs from Sogni, and earns rewards for the account whose API key you
store. It is the macOS counterpart of the Docker-based Sogni Fast Worker for
Windows/Linux and is built to be set up once and then left alone.

If you have any issues or questions, reach out via:
- [Sogni Discord](https://discord.com/invite/2JjzA2zrrc)
- Email: app@sogni.ai

**By running this worker application, you agree to the** [Sogni Terms of Service & Privacy Policy](https://www.sogni.ai/privacy-policy).

---

## Requirements

- Apple Silicon Mac (M1 or newer). Intel Macs are not supported.
- macOS 15 or newer.
- 16 GB unified memory minimum; 32 GB or more recommended for video models.
- Free disk space: **your memory size + 20 GB** must be free before the worker
  will run (for example 84 GB free on a 64 GB Mac), plus room for the models
  you want to serve. Models download on demand and typically need 100 GB or
  more in total.
- An internet connection during installation (the Python packages are
  downloaded and verified at install time) and while working.

---

## Install

One line in Terminal:

```sh
curl -fsSL https://api.sogni.ai/v1/download/worker/macos | sh
```

This downloads the signed and notarized `SogniWorker-<version>.pkg` and opens
the macOS Installer. You can also download the `.pkg` and double-click it. The
installer asks for an administrator password because the program code is
installed system-wide and protected from modification.

Then store your Sogni API key (from your Sogni account page) and start:

```sh
sogni-worker login
sogni-worker status
```

`login` validates the key with Sogni, stores it in your login Keychain (never
in a file), and starts the worker. A Relaxed Worker does not need an NFT token
id; press Enter to skip that prompt.

The worker starts automatically every time you log in and restarts itself if
it crashes. Nothing else to run.

---

## What gets installed where

| Path | Owner | Purpose |
| --- | --- | --- |
| `/Library/Application Support/Sogni/Worker/releases/<version>/` | root (read-only) | ComfyUI, the worker, Python, Node.js and ffmpeg for one version |
| `/Library/Application Support/Sogni/Worker/current` | root | Symlink to the active release |
| `/usr/local/bin/sogni-worker` | root | The `sogni-worker` command |
| `~/Library/LaunchAgents/com.sogni.worker.plist` | you | Starts the worker at login and keeps it running |
| `~/Library/Application Support/Sogni/Worker/models/` | you | Downloaded models (excluded from Time Machine) |
| `~/Library/Application Support/Sogni/Worker/data/` | you | Worker identity, settings (`config.json`), job inputs/outputs, temp files |
| `~/Library/Application Support/Sogni/Worker/logs/` | you | `worker.log` and `worker.err.log` |
| Login Keychain, service `com.sogni.worker` | you | API key (`api-key`) and optional NFT token id (`nft-token-id`) |

The worker listens only on your Mac (`127.0.0.1`): ComfyUI on port 8188 and a
health/control endpoint on port 8000. Nothing is exposed to your network.

---

## Everyday commands

```sh
sogni-worker status          # launchd state, /health, /control/status
sogni-worker logs -f         # follow the log
sogni-worker pause           # finish the current job, take no new ones
sogni-worker resume
sogni-worker stop            # stop and stay stopped (also across logins)
sogni-worker start
sogni-worker restart
sogni-worker doctor          # hardware, disk headroom, ports, runtime checks
sogni-worker set-env staging # point at the staging Supernet (default: production)
sogni-worker set-policy --on-battery on          # keep working unplugged (default: off)
sogni-worker set-policy --idle-only 10           # only take jobs after 10 idle minutes
sogni-worker set-policy --pause-when-throttled off
sogni-worker set-policy --release-models on      # drop model weights from memory between jobs
sogni-worker set-policy --min-free 24            # between jobs, wait until 24 GB is free
sogni-worker help
```

---

## Power, sleep and thermal behaviour

The worker is built to be left alone on a Mac you also use:

- **Runs only on AC power by default.** On battery it finishes the job it is
  on and takes no new ones until the charger is back;
  `sogni-worker set-policy --on-battery on` changes that.
- **Optionally waits until you are away.** `sogni-worker set-policy
  --idle-only 10` takes jobs only after 10 minutes without keyboard, mouse or
  trackpad input and pauses again as soon as you come back (`--idle-only 0`,
  the default, means always).
- **Backs off when the Mac is thermally throttled** (default on;
  `--pause-when-throttled off` to ignore).
- **Never lets idle sleep cut a render.** While the worker runs it holds a
  `caffeinate -i -s` sleep assertion tied to the worker process, so the Mac
  does not doze off mid-job; the display still sleeps normally. Closing the
  lid of a laptop that is not on AC with an external display still sleeps it.

Every pause keeps the worker connected to Sogni and is reported in
`sogni-worker status` (`policy` shows the configured settings; `power` shows
the live readings and which rules are currently pausing the worker; `memory`
shows free unified memory against the configured minimum). A reading macOS
cannot provide never pauses the worker. Changes made with `set-policy` restart
the worker if it is running.

---

## Sharing the Mac with Studio Pro

Sogni Studio Pro runs its own on-device worker, and everything on an Apple
Silicon Mac draws from one pool of unified memory. Two settings let the Sogni
Worker share it instead of squatting on it:

```sh
sogni-worker set-policy --release-models on
sogni-worker set-policy --min-free 24      # the size of the largest model you host
```

- **`--release-models on`** makes ComfyUI drop model weights from memory as
  soon as a job finishes instead of keeping them resident for the next one
  (it starts ComfyUI with `--disable-smart-memory`). Each job then reloads
  its models from disk, which costs a few seconds per job on an SSD; in
  exchange, 20–40 GB of weights stop sitting in memory while the worker is
  idle. Default off.
- **`--min-free GB`** makes the worker take no *new* job while less than that
  much memory is free, and resume once 2 GB more than that is free again.
  Set it to the largest model you host, so a job only starts when its weights
  actually fit. It is checked only between jobs: a job that is already
  running is never interrupted, and the memory that job itself uses never
  counts against it. Default 0 (off).

Turn on both together. With `--release-models off`, the worker's own
leftover weights keep free memory low, so a `--min-free` gate would see the
worker's own models as pressure and could keep the worker paused.

`sogni-worker status` reports the live reading as `memory free 31.7 GB / min
24 GB (idle only)`, and a pause for this rule shows up as
`holds ["mac-policy:memory"]`.

---

## Update

```sh
sogni-worker update          # --check only reports
```

`update` fetches the signed release manifest, downloads the new package,
verifies its SHA-256 (and its minisign signature when `minisign` is installed),
and runs the macOS Installer. The worker is stopped for the duration of the
install and restarted with the new version; models, settings and credentials
are kept. The previous release is retained on disk for a forward-fix rollback
by Sogni support.

---

## Uninstall

```sh
sogni-worker uninstall            # removes the program and the LaunchAgent
sogni-worker uninstall --purge    # also deletes models, data, logs and the Keychain entries
```

---

## Troubleshooting

- `sogni-worker doctor` explains the most common problems (not enough free
  disk, port in use, missing credentials, Time Machine exclusion missing).
- `sogni-worker logs -f` shows ComfyUI and worker output live.
- Install problems are logged to `/var/log/sogni-worker-install.log` and
  `/var/log/install.log`.
- If the worker code looks damaged or the agent is gone, `sudo sogni-worker repair`
  re-creates the Python environment, re-links your state folders and
  reinstalls the LaunchAgent without touching models or settings.
- The worker only ever runs while you are logged in to the Mac (it is a
  per-user login agent). For 24/7 operation use a dedicated always-logged-in
  account with automatic login, keep the Mac on AC power, and leave
  `--on-battery off`; the worker itself prevents idle sleep while it runs.
- `sogni-worker status` says `holds ["mac-policy:battery"]` (or
  `user-active` / `thermal` / `memory`): the worker is paused by its power
  policy, not broken. Plug in, step away, close what is using the memory, or
  change the rule with `sogni-worker set-policy`.
