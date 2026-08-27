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

Never run builds, imports, tests, benchmarks, model workloads, or renders bare
metal on the local `nvidia-5090` unless the user explicitly requests bare-metal
use for that specific task. Use the production-shaped Docker Desktop Linux/WSL2
path because Windows Fast Workers run only through WSL2 containers.

MiniMax H3 I2V and FLF validation inputs must be original stills produced by an
image model, never screenshots or frames extracted from source/generated video.
Release-quality test scenes must include people, meaningful motion, fine detail,
and spoken dialogue, and their visual quality remains a manual user-review gate.

Never run two ComfyUI instances on one GPU host. Before starting a test and
periodically during it, confirm with `docker ps`, `ps aux | grep main.py`
inside the container, and `nvidia-smi` that exactly one instance is running. If
a production or auto-restarted worker appears mid-test, stop it and restart the
test: a live worker issues global ComfyUI interrupts to serve incoming jobs,
which silently kills in-flight test renders and voids any timing, VRAM, or
release conclusion.

On native Windows GPU hosts, a complete VRAM-owner audit must cover both the
Windows host and Docker Desktop. Run host `nvidia-smi`, enumerate native
`python.exe`, `pythonw.exe`, `main.py`, and ComfyUI command lines with
`Get-CimInstance Win32_Process`, list every running and stopped container with
`docker ps -a`, and inspect the candidate with `docker top` plus an in-container
process listing. Do not infer that a process is absent merely because Windows
`nvidia-smi` omits it: under WDDM, Linux container CUDA PIDs and per-process
VRAM commonly appear as `N/A`. Before attributing VRAM or timing to one process,
stop that exact container through the installer lifecycle and confirm GPU memory
returns to the desktop baseline; then restart only the intended candidate.
An empty Comfy queue or a `Prompt executed` log line is not sufficient proof
that a Windows/WSL CUDA workload has drained: after an interrupt, `main.py` can
return the prompt while host `nvidia-smi` still shows full VRAM and 100% GPU
utilization. Require both queue completion and physical GPU utilization/VRAM to
return to the known desktop baseline before starting another run or accepting
cleanup as complete. Also treat missing sampler progress lines cautiously:
Docker-buffered `tqdm` carriage-return output may appear only when sampling
finishes or is interrupted, so absence of intermediate `1/N` lines is not by
itself evidence that no steps are executing.

Before using a shared GPU, inspect active containers/processes and current GPU
usage. Stop a production worker only when the requested test or deployment
authorizes taking that host offline. Once authorized, do not wait for an active
customer render, queue drain, or an idle-worker window: stop the worker
immediately through the installer's normal lifecycle. Sogni retries interrupted
customer jobs on another worker, and engineer/release time takes priority over
letting a customer job finish. After stopping, verify processes are gone and
VRAM has returned to baseline before starting the requested work, then restore
the worker with the normal lifecycle command when finished. This policy does
not authorize racing another engineer's test, build, host lease, installer
lifecycle lock, or modifying persistent model data.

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
eligibility, regression, or release conclusions. Every local GPU test mirrors
the attention backend, flags, and dependencies of the production Docker worker
— on a 5090 that means SageAttention, never the Windows/torch SDPA default —
unless the test is deliberately about changing one of them. A run that drifts
from production is worthless, including upstream-PR checks. If an unavoidable test-only
difference exists, state it before running, label every result non-parity, and
follow it with the exact deploy configuration. Abort the validation when
production parity cannot be established; never substitute a convenient
configuration.

Image-track parity is part of parity. On the cu12 track (`sogni/comfy-worker`,
torch cu12x) comfy-kitchen disables its CUDA/Triton backends and every
int8/fp8 quant kernel runs eager Python — the boot log says
`backend cuda: {'disabled': True}` with a "need pytorch with cu130+" warning.
The cu13 track (`sogni/comfy-worker-cu13`) runs the optimized kernels and also
carries a different comfy-kitchen version than cu12's pin. Never benchmark or
price a quantized model on the cu12 image, always check which track the target
worker actually runs, and confirm the backend-enabled line in the startup log
before trusting any quant timing (first observed 2026-08-14: MiniMax Music 3
int8 ConvRot measured 4x too slow on cu12).

## Persistent worker data

Treat worker model/data storage as irreplaceable production state. This includes
`installer/data`, `installer/data-models`, their bind-mounted targets, and model
folders such as `checkpoints`, `diffusion_models`, `text_encoders`, `vae`, and
`loras`.

Before downloading any model asset, resolve and inventory the target host's
persistent Comfy model volume and search it for the exact filename, byte count,
and hash. Never redownload an already verified asset or place a large model in
a disposable container layer, temporary validation directory, or on the Mac.
If the exact asset is genuinely absent, download it resumably to a partial file
inside its final persistent model folder, verify size and hash, then atomically
rename it to the authoritative filename. An interrupted or initially missing
download is a reason to resume that persistent transfer, not to abandon it or
start another copy elsewhere.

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
build at a time on a build host. Build from a clean checkout of the exact
release commit: a worker host's primary checkout routinely carries unrelated
local modifications, including to the Dockerfiles and `comfy/`, which would
silently ship a non-release image.

A dirty build-host checkout is an audit trigger, not a reason to abandon the
host. Fetch current refs and classify every changed and untracked path by hash
against `origin/master`, release tags, published-image contents when needed,
existing build/test worktrees, and stashes. Separate reproducible source/build
remnants from the installer's mutable Compose file and persistent `installer/data`
and `installer/data-models` state. Clean verified build/test remnants and bring
the source checkout to the exact release commit; preserve and report anything
unique or not yet attributable. Never include a dirty path in a build merely
because it probably came from an earlier release.

Worker versioning lives in `worker/package.json` and is injected into the
bundle. Changes to externally verified files require a new version and matching
release fingerprint registration. Preserve the external fingerprint generator
and its file contract when changing bundling, critical Python files, or Docker
build wiring. Both tracks built from one commit produce the *same* fingerprint,
which is why `sogni.variables` holds one `comfy-worker-<version>` field and not
one per track. Read it from the published image rather than a candidate build:
`docker run --rm --entrypoint cat <image> /etc/comfy-redis-cmd`.

Every ComfyUI worker release is a two-image release. Build, validate, register,
and push both `sogni/comfy-worker:<version>` from `Dockerfile.wan-worker` and
`sogni/comfy-worker-cu13:<version>` from `Dockerfile.wan-worker.cu13`, then move
the `latest` tag in each repository to its matching versioned digest with
`docker tag` + `docker push` (`buildx imagetools create` rewraps the manifest
and publishes a *different* digest). A release is incomplete until the versioned
and `latest` digests have been recorded and verified for both repositories;
never publish only one image track.

Before incrementing `worker/package.json`, check the concrete version tags in
the `sogni/comfy-worker` Docker Hub repository. Docker Hub is the authority for
whether a worker version has actually shipped; git history and the local package
version are not. If the local version is newer than the newest published version
tag, keep the local version and include additional changes in that pending
release. Increment only when the local version has already been published. Do
not treat the mutable `latest` alias as a distinct release; record its digest
alongside the concrete tag when checking.

Tag every worker release in git as `comfy-worker-v<version>` on the exact commit
both images were built from, and push the tag as part of the release. Docker Hub
remains the authority for whether a version shipped; the tag is the authority for
*what source* shipped. Also stamp that commit into both images at build time as
`org.opencontainers.image.revision`, so a pulled image is self-describing without
needing the tag.

A release is NOT finished when the images are pushed. Set the published version
in the Sogni variables store as the final step: field `worker-images.comfy.version`
in the Redis hash `sogni.variables` — `RedisService` prepends
`REDIS_KEY_ENV_PREFIX`, so the bare `variables` key does not exist and reads
against it silently return nothing. One field serves both tracks — `sogni-api`'s
`WorkerImagesController` picks the base image from the request
(`sogni/comfy-worker`, or `sogni/comfy-worker-cu13` when `?cuda=13`) and appends
that shared version. Verify both afterwards:

    curl https://api.sogni.ai/v1/worker-images/comfy
    curl https://api.sogni.ai/v1/worker-images/comfy?cuda=13

Deployments that cannot follow the mutable `latest` tag poll that endpoint to
learn the current version and decide whether to pull and restart, so skipping
this step leaves them pinned to the previous release indefinitely while Docker
Hub looks correct. The failure is silent in both directions: `getImagePath`
falls back to `latest` when the field is unset, and a *stale* value returns a
real, resolvable, wrong image. Nothing errors, so only an explicit check catches
it (missed on the 1.0.173 release, which shipped with the field still on
1.0.172). The sibling fields `worker-images.{stable-diffusion,
stable-diffusion-no-models,flux,flux-no-models,llm}.version` work the same way
for their own release flows.

This is not bookkeeping for its own sake. Tagging lapsed after
`comfy-worker-v1.0.152`, so roughly twenty releases shipped with no ref to diff a
build against (as of 2026-08). Reconstructing the 1.0.172 contents afterwards was
not possible from the artifacts: the images carry no revision label, the shipped
`worker/dist/worker.js` is string-obfuscated so content matching fails, and two
commits landed roughly half an hour before the build finished, which left them
unplaceable on either side of the cut. Do not try to backfill tags for
1.0.153-1.0.172 by guessing a commit — a wrong tag is worse than a missing one.
Start the practice at the next release.

Both worker Dockerfiles are ordered volatile-last; an edit early in the
runtime stage (ENV/ARG/apt/base image) invalidates every later layer and
forces a multi-hour full rebuild of BOTH tracks (a one-line ENV,
`CUDA_CACHE_PATH` e93937c7, did this to 1.0.171). Put runtime-only ENV at the
stage bottom or in `scripts/wan_worker_boot.sh`; touch early layers only when
the build itself needs them, and flag the rebuild cost up front when
unavoidable.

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

Before choosing or changing any model-specific timeout, watchdog threshold, or
performance allowance, query the retained production timing distribution for
that exact model (at minimum p50, p95, p99, maximum, and sample interval). Sogni
production logs are available for this purpose; do not guess thresholds or use
test renders as a substitute for production latency data. Preserve wider video
allowances only where the model's production distribution requires them.

When reporting benchmark timings, label model state explicitly: cold means the
weights were loaded from disk into VRAM for that run, while hot means the
weights were already resident in VRAM. Whether the files had previously been
downloaded to host storage is a separate cache/download axis and does not make
a model load hot.

For multi-GPU installer changes, test dry-run and real existing-install paths,
including repeated invocation. Preserve existing configuration and persistent
volumes; generated lifecycle commands should remain the same operator interface
for single- and multi-GPU installs.

Installer changes ship on both OS paths in the same release. Migrations of
preserved installation files live in `check-installer-update.sh` (Linux) and
`worker-image-selector.ps1` (Windows, run by every lifecycle reconcile); the
`.bat` updater only xcopies and cannot migrate. Such a migration must be
byte-exact additive — carry each line's own terminator through, never
normalize — and must be validated against a real installation's Compose file,
not just a synthetic one.

## Cross-repo model/workflow changes

Model additions usually span this repo, `sogni-api`, and `sogni-socket`; use the
current knowledge-base runbook and source manifests for the exact files. Verify
official filenames, parameters, workflow nodes, hashes, and R2 objects on the
remote NVIDIA host. Preserve the author's versioned filename rather than
inventing an unversioned local name. Keep workflow JSON, dependency config, and
server model registration consistent.

Retiring a model asset is two-sided and ordered. The worker prunes it from disk
(`retire_replaced_models`) and filters it from its download plan
(`RETIRED_MODEL_FILES`); the API catalog keeps serving it until no worker whose
graphs still name it is reporting in. Confirm that against production logs
before removing the catalog entry — a `required` asset that disappears while an
older worker still names it fails that worker's jobs. Dropping the catalog entry
never means dropping it from either worker list, which is what keeps pruning
leftovers on machines that still hold them.

## Git discipline

The main branch is `master`; `origin` is the Sogni fork and `upstream` is
ComfyUI. Preserve unrelated or pre-existing worktree changes. Do not commit,
push, tag, publish, or deploy unless the user explicitly requests that action.
