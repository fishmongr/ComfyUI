#!/usr/bin/env python3
"""Generate the Comfy worker release fingerprint used by external verification."""

import argparse
import hashlib
import sys
from pathlib import Path
from typing import Iterable


CRITICAL_FILES = (
    "worker/dist/worker.js",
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
)


def _sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(8 * 1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def generate_combined_hash(root: Path, files: Iterable[str] = CRITICAL_FILES) -> str:
    root = root.resolve()
    file_hashes = {}

    for relative_path in files:
        path = root / relative_path
        if not path.is_file():
            raise FileNotFoundError(
                f"Required verification input not found: {relative_path}"
            )
        file_hashes[relative_path] = _sha256(path)

    combined = "".join(file_hashes[path] for path in sorted(file_hashes))
    return hashlib.sha256(combined.encode()).hexdigest()


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--root", type=Path, default=None)
    args = parser.parse_args()

    root = args.root or Path(__file__).parent.parent
    if not root.is_dir() or not (root / "nodes.py").is_file():
        sys.exit("Invalid ComfyUI root")

    print(generate_combined_hash(root))  # noqa: T201


if __name__ == "__main__":
    main()
