# AGENTS.md

## Repository scope

This is Sogni's ComfyUI fork. Core ComfyUI lives at the repository root; the
distributed worker is in `worker/`; production image and lifecycle code lives
in `Dockerfile.wan-worker`, `scripts/wan_worker_boot.sh`, and `installer/`.

For cross-repo work, use the Sogni knowledge base rather than documenting a
second, stale integration guide here:

- `sogni repo ComfyUI`
- `sogni graphify query ComfyUI "<question>"`
- `~/Documents/git/sogni-agent-knowledge/workflows/`

Check that relevant checkouts are current before treating source as
authoritative.

## Development and validation hosts

The Comfy worker has no macOS distribution. On a Mac, only inspect/edit source,
review diffs, and perform explicitly requested git operations. Never run worker
builds, tests, runtime imports, benchmarks, Docker builds, or model downloads
there. Before validation, require `uname -s` to report Linux on a designated
NVIDIA host, or deliberately use the native Windows procedure for a Windows
GPU host.

Preferred Linux build/test hosts are `allen` and `popos` (RTX 4090). `2gpu` is a
shared dual-4090 production box. `nvidia-4090` and `nvidia-5090` are native
Windows hosts and must not be treated as Linux/WSL by assumption. The
`nvidia-4090` and `nvidia-5090` boxes are agent-first test machines that run
production workers only as a secondary/backup source: reboot them whenever
needed without asking (e.g., to clear a Docker Desktop session binding); the
installer's Windows startup path restores the worker after reboot.

Never run two ComfyUI instances on one GPU host. Before starting a test and
periodically during it, confirm with `docker ps`, `ps aux | grep main.py`
inside the container, and `nvidia-smi` that exactly one instance is running. If
a production or auto-restarted worker appears mid-test, stop it and restart the
test: a live worker issues global ComfyUI interrupts to serve incoming jobs,
which silently kills in-flight test renders and voids any timing, VRAM, or
release conclusion.

Before using a shared GPU, inspect active containers/processes and current GPU
usage. Stop a production worker only when the requested test or deployment
authorizes it, verify VRAM is released, and restore it with the installer's
normal lifecycle command when finished. Do not race another test, build, or
installer lifecycle lock.

Before starting any Docker build on a worker host, take that host off
production and stop its active Docker worker through the installer's normal
lifecycle. Verify that no worker container or `main.py` process remains and
that VRAM has been released before the build begins. Keep the worker offline
for the entire build, validation, fingerprint-registration, and publication
workflow; bring it back online only after all release work is fully complete.
Never build a worker image alongside a live production worker on the same host.

To update a worker host to a new image, stop and start the worker via the
installer folder's normal lifecycle: the compose `pull_policy: always` pulls
`latest` daemon-side on start. Never use direct `docker pull` for this (it
fails over SSH on the Windows hosts because Docker Desktop's credential helper
needs an interactive session, even for public images), and never side-load
images via ssh pipes or registry downloads for release validation. Use 720p for
routine video tests unless the requested validation specifically requires a
larger output.

Whenever remote validation produces reports or media, copy them into a new
unique directory under `~/Downloads/agent-results/` and report that path.

## Production-parity GPU validation (HARD RULE)

Never benchmark, render, diagnose memory, or declare compatibility using an
ad hoc Comfy launch or a runtime configuration that differs from the candidate
that will be deployed. Before every GPU runtime test, capture and verify the
target image digest/version, normal installer entrypoint, environment,
Comfy arguments, attention backend, allocator/VRAM settings, dependency
versions, and model mounts. Start the test through that production path, or
build the exact candidate image when source/dependencies have changed.

Direct `python main.py` launches, manually selected attention backends,
one-off memory flags, dependency overlays, and unsigned-source harnesses are
diagnostics only. Do not use their output for performance, pricing, hardware
eligibility, regression, or release conclusions. If an unavoidable test-only
difference exists, state it before running, label every result non-parity, and
follow it with the exact deploy configuration. Abort the validation when
production parity cannot be established; never substitute a convenient
configuration.

## Persistent worker data

Treat worker model/data storage as irreplaceable production state. This includes
`installer/data`, `installer/data-models`, their bind-mounted targets, and model
folders such as `checkpoints`, `diffusion_models`, `text_encoders`, `vae`, and
`loras`.

Never delete, truncate, overwrite, relocate, prune, reset, or use
delete-synchronizing tools against those paths without explicit authorization
for the exact host and exact resolved paths. Permission to test, update,
restart, deploy, repair, or free space is not deletion permission. Before any
operation expected to remove at least 1 GiB, inventory the targets, file count,
size, and recovery status, report them, and obtain explicit approval. Prefer a
recoverable quarantine when practical. Never download model assets to the Mac.

## Worker releases

Production uses one worker image across Ampere, Ada, Hopper, and Blackwell. Keep
the base-image PyTorch/CUDA ABI compatible with SageAttention and
FlashAttention. A release build must keep FlashAttention enabled;
`BUILD_FLASH_ATTN=0` is only for local diagnostics. Run only one native Docker
build at a time on a build host.

Worker versioning lives in `worker/package.json` and is injected into the
bundle. Changes to externally verified files require a new version and matching
release fingerprint registration. Preserve the external fingerprint generator
and its file contract when changing bundling, critical Python files, or Docker
build wiring.

Before incrementing `worker/package.json`, check the concrete version tags in
the `sogni/comfy-worker` Docker Hub repository. Docker Hub is the authority for
whether a worker version has actually shipped; git history and the local package
version are not. If the local version is newer than the newest published version
tag, keep the local version and include additional changes in that pending
release. Increment only when the local version has already been published. Do
not treat the mutable `latest` alias as a distinct release; record its digest
alongside the concrete tag when checking.

Do not put a self-verification trust decision inside the worker image. Runtime
startup and job execution must not depend on expected values supplied by that
same image. Verification is external; validate both the fingerprint path and
that supported container entrypoints boot normally. Before relying on external
enforcement, verify the production setting and version-specific fingerprint are
actually present rather than inferring that from source.

Never publish an image or restart/deploy production without explicit permission
for that operation. Before a release build, inspect existing build/compiler
processes and confirm the build host's production worker is stopped; before a
rollout, verify the versioned image, release fingerprint, and normal installer
start path.

## Implementation and tests

Important entry points:

- `main.py` — ComfyUI application
- `worker/src/main/index.ts` — distributed worker lifecycle
- `worker/src/sogni/client.ts` — socket protocol client
- `worker/src/workflows/builder.ts` — workflow parameter injection
- `worker/src/workflows/configLoader.ts` — workflow/model inventory
- `scripts/wan_worker_boot.sh` — image entrypoint
- `installer/` — single- and multi-GPU installation/lifecycle scripts

Run proportionate checks on an NVIDIA host. Typical checks are Python syntax or
targeted pytest, `bash -n` plus focused shell tests, `npm ci` and worker tests,
the TypeScript production build, and a cached Docker build/startup smoke test
when image wiring changes. Assume even apparently CPU-only Comfy imports may
require the image's CUDA environment.

For multi-GPU installer changes, test dry-run and real existing-install paths,
including repeated invocation. Preserve existing configuration and persistent
volumes; generated lifecycle commands should remain the same operator interface
for single- and multi-GPU installs.

## Cross-repo model/workflow changes

Model additions usually span this repo, `sogni-api`, and `sogni-socket`; use the
current knowledge-base runbook and source manifests for the exact files. Verify
official filenames, parameters, workflow nodes, hashes, and R2 objects on the
remote NVIDIA host. Preserve the author's versioned filename rather than
inventing an unversioned local name. Keep workflow JSON, dependency config, and
server model registration consistent.

## Git discipline

The main branch is `master`; `origin` is the Sogni fork and `upstream` is
ComfyUI. Preserve unrelated or pre-existing worktree changes. Do not commit,
push, tag, publish, or deploy unless the user explicitly requests that action.
