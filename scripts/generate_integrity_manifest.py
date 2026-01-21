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
    "app/assets/hashing.py",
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
            continue
        try:
            h = _hf(str(p))
            s = p.stat()
            m["files"][fp] = {"hash": h, "size": s.st_size}
        except Exception:
            pass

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


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--root", type=str, default=None)
    parser.add_argument("--output", type=str, default=None)
    parser.add_argument("--additional", type=str, nargs="*", default=[])
    parser.add_argument("--no-sign", action="store_true")
    parser.add_argument("--print-self-hash", action="store_true")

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

    op = Path(args.output) if args.output else rp / _MN

    fl = _FL.copy()
    if args.additional:
        fl.extend(args.additional)

    generate(rp, op, fl, sign=not args.no_sign)
    print(f"Generated: {len(fl)} files")  # noqa: T201


if __name__ == "__main__":
    main()
