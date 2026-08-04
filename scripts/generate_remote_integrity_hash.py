#!/usr/bin/env python3
"""Generate the Comfy worker release fingerprint used by external verification."""

import argparse
import hashlib
import re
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

CUSTOM_NODES_DIRECTORY = "custom_nodes"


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


def discover_custom_node_python_files(root: Path) -> tuple[str, ...]:
    custom_nodes_root = root.resolve() / CUSTOM_NODES_DIRECTORY
    if not custom_nodes_root.is_dir():
        raise FileNotFoundError(
            f"Required custom node directory not found: {CUSTOM_NODES_DIRECTORY}"
        )

    relative_paths = []
    for path in custom_nodes_root.rglob("*.py"):
        relative_path = path.relative_to(custom_nodes_root)
        directory_parts = relative_path.parts[:-1]
        if any(
            part == "__pycache__" or part.startswith(".") for part in directory_parts
        ):
            continue
        if path.is_file():
            relative_paths.append(relative_path.as_posix())

    if not relative_paths:
        raise FileNotFoundError("No custom node Python files found")

    return tuple(sorted(relative_paths))


def generate_custom_nodes_hash(root: Path, files: Iterable[str] | None = None) -> str:
    root = root.resolve()
    custom_nodes_root = root / CUSTOM_NODES_DIRECTORY
    relative_paths = (
        tuple(files) if files is not None else discover_custom_node_python_files(root)
    )
    file_hashes = {}

    for relative_path in relative_paths:
        path = custom_nodes_root / relative_path
        if not path.is_file():
            raise FileNotFoundError(
                f"Required custom node verification input not found: {relative_path}"
            )
        file_hashes[relative_path] = _sha256(path)

    combined = "".join(f"{path}\0{file_hashes[path]}\n" for path in sorted(file_hashes))
    return hashlib.sha256(combined.encode()).hexdigest()


def generate_registration_command(root: Path, version: str) -> str:
    if not re.fullmatch(r"[0-9A-Za-z][0-9A-Za-z._-]*", version):
        raise ValueError(f"Invalid worker version: {version!r}")

    combined_hash = generate_combined_hash(root)
    custom_nodes_hash = generate_custom_nodes_hash(root)
    redis_key = f"comfy-worker-{version}"
    return (
        f"HSET sogni.variables {redis_key} {combined_hash} "
        f"{redis_key}:custom-nodes {custom_nodes_hash}"
    )


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--root", type=Path, default=None)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument(
        "--custom-nodes",
        action="store_true",
        help="Fingerprint every Python file under custom_nodes instead of critical files",
    )
    mode.add_argument(
        "--registration-command",
        action="store_true",
        help="Emit the atomic Redis registration command for both fingerprints",
    )
    parser.add_argument("--version", help="Worker version for --registration-command")
    args = parser.parse_args()

    root = args.root or Path(__file__).parent.parent
    if not root.is_dir() or not (root / "nodes.py").is_file():
        sys.exit("Invalid ComfyUI root")

    if args.registration_command:
        if not args.version:
            parser.error("--version is required with --registration-command")
        print(generate_registration_command(root, args.version))  # noqa: T201
    elif args.custom_nodes:
        print(generate_custom_nodes_hash(root))  # noqa: T201
    else:
        print(generate_combined_hash(root))  # noqa: T201


if __name__ == "__main__":
    main()
