#!/usr/bin/env bash
# ==============================================================================
# Sogni Worker for macOS — third-party input pins
# ==============================================================================
# Every external artifact the installer ships or fetches is pinned here by
# exact version and, where it is downloaded as a blob, by sha256. build-pkg.sh
# sources this file at build time; the values it needs at install time are
# stamped into the payload's release.env so postinstall never re-resolves them.
#
# Refresh procedure (do not edit hashes by hand):
#   uv:     curl -fsSL https://github.com/astral-sh/uv/releases/download/<ver>/uv-aarch64-apple-darwin.tar.gz.sha256
#   node:   curl -fsSL https://nodejs.org/dist/v<ver>/SHASUMS256.txt | grep darwin-arm64.tar.gz
#   ffmpeg: shasum -a 256 <downloaded static build>
#   python: ./uv python list --all-versions --only-downloads | grep cpython-3.12
#   wheels: ./refresh-lock.sh (regenerates requirements-macos.lock with --generate-hashes)
# ==============================================================================

# shellcheck disable=SC2034  # consumed by build-pkg.sh

# uv (package manager + managed CPython installer). Binary release from GitHub.
UV_VERSION="0.12.5"
UV_URL="https://github.com/astral-sh/uv/releases/download/${UV_VERSION}/uv-aarch64-apple-darwin.tar.gz"
UV_SHA256="5bb0e5fe008a773c3dbcb97ff79cd89e1241464fe9d2f986d52ad8f1b037bd62"

# CPython installed by `uv python install` (python-build-standalone). uv
# verifies the download against the sha256 embedded in its own release, so the
# pin here is the exact version string; UV_VERSION above is the trust anchor.
PYTHON_VERSION="3.12.13"

# Node.js runtime for the worker supervisor (worker/dist/worker.js, >= 20.19).
NODE_VERSION="22.23.2"
NODE_URL="https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-darwin-arm64.tar.gz"
NODE_SHA256="61130f394c1630d211dd50aecc4353d379480f36d3ac913cd85dbba1aed585c6"

# Static ffmpeg build used for WebM/MP4 transcodes. Placeholder until a build is
# published to the Sogni CDN; build-pkg.sh refuses to vendor an unpinned blob.
FFMPEG_URL="https://cdn.sogni.ai/tools/macos-arm64/ffmpeg"
FFMPEG_SHA256="TODO-publish-static-ffmpeg-arm64-and-record-sha256"

# Custom nodes vendored at build time (git clone at the pinned commit, patches
# applied, .git stripped — no git at runtime).
GGUF_REPO="https://github.com/city96/ComfyUI-GGUF.git"
# Upstream `main` the four Sogni patches in patches/comfyui-gguf/ apply onto.
GGUF_COMMIT="6ea2651e7df66d7585f6ffee804b20e92fb38b8a"
KREA2EDIT_REPO="https://github.com/lbouaraba/comfyui-krea2edit.git"
# Same commit as Dockerfile.wan-worker and scripts/mac_worker_boot.sh.
KREA2EDIT_COMMIT="207c52d52b25f5ed23cd9bc5c2d88c6cf3026686"

# Minimum host requirements enforced by preinstall, distribution.xml and doctor.
MIN_MACOS_MAJOR="15"
MIN_RAM_GB="16"
# Free-disk rule: unified memory + this many GB must be free before installing.
DISK_HEADROOM_GB="20"
