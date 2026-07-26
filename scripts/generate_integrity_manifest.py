#!/usr/bin/env python3
"""Manifest generator utility."""

import argparse
import hashlib
import hmac
import json
import os
import sys
import time
from pathlib import Path

try:
    from blake3 import blake3

    _ALG = "blake3"

    def _hf(path: str) -> str:
        h = blake3()
        with open(path, "rb") as f:
            for chunk in iter(lambda: f.read(8 * 1024 * 1024), b""):
                h.update(chunk)
        return h.hexdigest()

except ImportError:
    _ALG = "sha256"

    def _hf(path: str) -> str:
        h = hashlib.sha256()
        with open(path, "rb") as f:
            for chunk in iter(lambda: f.read(8 * 1024 * 1024), b""):
                h.update(chunk)
        return h.hexdigest()


def _cs(d: dict, s: bytes) -> str:
    c = {k: v for k, v in d.items() if k != "signature"}
    return hmac.new(
        s,
        json.dumps(c, sort_keys=True, separators=(",", ":")).encode("utf-8"),
        hashlib.sha256,
    ).hexdigest()


# Python files for local manifest verification
_FL = [
    "nodes.py",
    "comfy/sample.py",
    "comfy/samplers.py",
    "latent_preview.py",
    "execution.py",
    "comfy/model_management.py",
    "comfy/utils.py",
    "hook_breaker_ac10a0.py",
    "app/security/integrity.py",
    "app/assets/services/hashing.py",
]

# All critical files for combined hash (Node.js + Python)
# This must match ALL_CRITICAL_FILES in sogni-socket/services/integrityChallenge.js
_ALL_FILES = [
    "worker/dist/worker.js",
    *_FL,
]

_MN = ".integrity-manifest.json"


def generate(rp: Path, op: Path, fl: list[str], sign: bool = True) -> dict:
    rp = rp.resolve()

    m = {
        "version": 1,
        "algorithm": _ALG,
        "generated_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "files": {},
    }

    for fp in fl:
        p = rp / fp
        if not p.exists():
            raise FileNotFoundError(f"Required integrity file not found: {fp}")
        try:
            h = _hf(str(p))
            s = p.stat()
            m["files"][fp] = {"hash": h, "size": s.st_size}
        except Exception as exc:
            raise RuntimeError(f"Failed to hash required integrity file: {fp}") from exc

    if sign:
        sec = os.environ.get("COMFY_INTEGRITY_SECRET", "")
        if sec:
            m["signature"] = _cs(m, sec.encode("utf-8"))

    op.parent.mkdir(parents=True, exist_ok=True)
    with open(op, "w") as f:
        json.dump(m, f, indent=2)

    return m


def _gh(rp: Path) -> str:
    p = rp / "app" / "security" / "integrity.py"
    if not p.exists():
        return ""
    return _hf(str(p))


def _sha256(path: str) -> str:
    """Generate SHA-256 hash for a file (used for Redis hashes)."""
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(8 * 1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def generate_redis_hashes(rp: Path, fl: list[str]) -> dict:
    """Generate SHA-256 hashes for Redis storage.

    The server-side verification uses SHA-256, so we always output SHA-256 here
    regardless of what algorithm the manifest uses.
    """
    rp = rp.resolve()
    hashes = {}

    for fp in fl:
        p = rp / fp
        if not p.exists():
            raise FileNotFoundError(f"Required integrity file not found: {fp}")
        try:
            hashes[fp] = _sha256(str(p))
        except Exception as exc:
            raise RuntimeError(f"Failed to hash required integrity file: {fp}") from exc

    return hashes


def generate_combined_hash(rp: Path, fl: list[str]) -> str:
    """Generate a single combined hash of all critical files.

    Algorithm (must match sogni-socket/services/integrityChallenge.js):
    1. Hash each file with SHA-256
    2. Sort file paths alphabetically
    3. Concatenate all hashes in sorted order
    4. Hash the concatenated string to get the combined hash

    This single hash is stored in Redis and compared during verification.
    """
    rp = rp.resolve()
    file_hashes = {}

    for fp in fl:
        p = rp / fp
        if not p.exists():
            raise FileNotFoundError(f"Required integrity file not found: {fp}")
        try:
            file_hashes[fp] = _sha256(str(p))
        except Exception as exc:
            raise RuntimeError(f"Failed to hash required integrity file: {fp}") from exc

    # Sort paths alphabetically, concatenate hashes, hash the result
    sorted_paths = sorted(file_hashes.keys())
    combined_string = "".join(file_hashes[p] for p in sorted_paths)
    return hashlib.sha256(combined_string.encode()).hexdigest()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--root", type=str, default=None)
    parser.add_argument("--output", type=str, default=None)
    parser.add_argument("--additional", type=str, nargs="*", default=[])
    parser.add_argument("--no-sign", action="store_true")
    parser.add_argument("--print-self-hash", action="store_true")
    parser.add_argument(
        "--print-redis-hashes",
        action="store_true",
        help="Output SHA-256 hashes in JSON format for Redis storage (deprecated)",
    )
    parser.add_argument(
        "--print-combined-hash",
        action="store_true",
        help="Output single combined hash of all critical files for Redis storage",
    )

    args = parser.parse_args()

    rp = Path(args.root) if args.root else Path(__file__).parent.parent

    if not rp.exists():
        sys.exit(1)

    if not (rp / "nodes.py").exists():
        sys.exit(1)

    if args.print_self_hash:
        h = _gh(rp)
        if h:
            print(h)  # noqa: T201
        else:
            sys.exit(1)
        return

    if args.print_combined_hash:
        # Use _ALL_FILES which includes worker/dist/worker.js + Python files
        combined = generate_combined_hash(rp, _ALL_FILES)
        print(combined)  # noqa: T201
        return

    fl = _FL.copy()
    if args.additional:
        fl.extend(args.additional)

    if args.print_redis_hashes:
        hashes = generate_redis_hashes(rp, fl)
        print(json.dumps(hashes, separators=(",", ":")))  # noqa: T201
        return

    op = Path(args.output) if args.output else rp / _MN

    generate(rp, op, fl, sign=not args.no_sign)
    print(f"Generated: {len(fl)} files")  # noqa: T201


if __name__ == "__main__":
    main()
