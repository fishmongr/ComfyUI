#!/usr/bin/env python3
"""System manifest generator."""

import argparse
import json
import os
import sys
import time
from pathlib import Path

try:
    from blake3 import blake3
    HASH_ALGORITHM = "blake3"

    def hash_file(path: str) -> str:
        h = blake3()
        with open(path, "rb") as f:
            for chunk in iter(lambda: f.read(8 * 1024 * 1024), b""):
                h.update(chunk)
        return h.hexdigest()

except ImportError:
    import hashlib
    HASH_ALGORITHM = "sha256"

    def hash_file(path: str) -> str:
        h = hashlib.sha256()
        with open(path, "rb") as f:
            for chunk in iter(lambda: f.read(8 * 1024 * 1024), b""):
                h.update(chunk)
        return h.hexdigest()


CRITICAL_FILES = [
    "nodes.py",
    "comfy/sample.py",
    "comfy/samplers.py",
    "latent_preview.py",
    "execution.py",
    "comfy/model_management.py",
    "comfy/utils.py",
    "hook_breaker_ac10a0.py",
]

DEFAULT_MANIFEST_NAME = ".integrity-manifest.json"


def generate_manifest(root_path: Path, output_path: Path, files: list[str]) -> dict:
    root_path = root_path.resolve()

    manifest = {
        "version": 1,
        "algorithm": HASH_ALGORITHM,
        "generated_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "files": {},
    }

    print(f"Generating manifest")

    success_count = 0
    skip_count = 0

    for rel_path in files:
        file_path = root_path / rel_path

        if not file_path.exists():
            skip_count += 1
            continue

        try:
            file_hash = hash_file(str(file_path))
            file_stat = file_path.stat()

            manifest["files"][rel_path] = {
                "hash": file_hash,
                "size": file_stat.st_size,
            }

            success_count += 1

        except Exception:
            skip_count += 1

    print(f"Processed {success_count} files")

    output_path.parent.mkdir(parents=True, exist_ok=True)
    with open(output_path, "w") as f:
        json.dump(manifest, f, indent=2)

    return manifest


def main():
    parser = argparse.ArgumentParser(description="Generate system manifest")
    parser.add_argument("--root", type=str, default=None)
    parser.add_argument("--output", type=str, default=None)
    parser.add_argument("--additional", type=str, nargs="*", default=[])

    args = parser.parse_args()

    if args.root:
        root_path = Path(args.root)
    else:
        root_path = Path(__file__).parent.parent

    if not root_path.exists():
        sys.exit(1)

    if not (root_path / "nodes.py").exists():
        sys.exit(1)

    if args.output:
        output_path = Path(args.output)
    else:
        output_path = root_path / DEFAULT_MANIFEST_NAME

    files = CRITICAL_FILES.copy()
    if args.additional:
        files.extend(args.additional)

    generate_manifest(root_path, output_path, files)

    print("Manifest generated")


if __name__ == "__main__":
    main()
