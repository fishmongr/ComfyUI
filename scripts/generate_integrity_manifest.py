#!/usr/bin/env python3
"""
Generate Integrity Manifest for ComfyUI

This script generates a manifest of BLAKE3 hashes for critical Python files.
Run this at Docker build time to create the verification baseline.

Usage:
    python scripts/generate_integrity_manifest.py [--root /path/to/comfy] [--output manifest.json]

The manifest will be used by the integrity verification system at runtime
to detect tampering with critical sampling and execution code.
"""

import argparse
import json
import os
import sys
import time
from pathlib import Path

# Try to import BLAKE3, fall back to SHA256
try:
    from blake3 import blake3
    HASH_ALGORITHM = "blake3"

    def hash_file(path: str) -> str:
        """Hash a file using BLAKE3"""
        h = blake3()
        with open(path, "rb") as f:
            for chunk in iter(lambda: f.read(8 * 1024 * 1024), b""):
                h.update(chunk)
        return h.hexdigest()

except ImportError:
    import hashlib
    HASH_ALGORITHM = "sha256"

    def hash_file(path: str) -> str:
        """Hash a file using SHA256 (fallback)"""
        h = hashlib.sha256()
        with open(path, "rb") as f:
            for chunk in iter(lambda: f.read(8 * 1024 * 1024), b""):
                h.update(chunk)
        return h.hexdigest()


# Critical files that must be verified
# These handle sampling/inference - the primary fraud attack surface
CRITICAL_FILES = [
    # Core sampling pipeline - primary attack surface
    "nodes.py",                      # KSampler, KSamplerAdvanced, common_ksampler
    "comfy/sample.py",               # Core sample() function
    "comfy/samplers.py",             # KSampler class, sampling algorithms
    "latent_preview.py",             # Progress callback creation

    # Execution pipeline - secondary attack surface
    "execution.py",                  # Node execution orchestrator
    "comfy/model_management.py",     # Model loading, memory management

    # Progress reporting - tertiary attack surface
    "comfy/utils.py",                # ProgressBar class

    # Hook prevention
    "hook_breaker_ac10a0.py",        # Prevents custom node hooks
]

DEFAULT_MANIFEST_NAME = ".integrity-manifest.json"


def generate_manifest(root_path: Path, output_path: Path, files: list[str]) -> dict:
    """
    Generate the integrity manifest.

    Args:
        root_path: ComfyUI root directory
        output_path: Where to write the manifest
        files: List of relative file paths to include

    Returns:
        The generated manifest dictionary
    """
    root_path = root_path.resolve()

    manifest = {
        "version": 1,
        "algorithm": HASH_ALGORITHM,
        "generated_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "files": {},
    }

    print(f"Generating integrity manifest using {HASH_ALGORITHM.upper()}")
    print(f"Root: {root_path}")
    print(f"Output: {output_path}")
    print()

    success_count = 0
    skip_count = 0

    for rel_path in files:
        file_path = root_path / rel_path

        if not file_path.exists():
            print(f"  SKIP: {rel_path} (not found)")
            skip_count += 1
            continue

        try:
            file_hash = hash_file(str(file_path))
            file_stat = file_path.stat()

            manifest["files"][rel_path] = {
                "hash": file_hash,
                "size": file_stat.st_size,
            }

            print(f"  OK:   {rel_path} ({file_stat.st_size} bytes)")
            success_count += 1

        except Exception as e:
            print(f"  ERROR: {rel_path} ({e})")
            skip_count += 1

    print()
    print(f"Hashed {success_count} files, skipped {skip_count}")

    # Write manifest
    output_path.parent.mkdir(parents=True, exist_ok=True)
    with open(output_path, "w") as f:
        json.dump(manifest, f, indent=2)

    print(f"Manifest written to: {output_path}")

    return manifest


def main():
    parser = argparse.ArgumentParser(
        description="Generate integrity manifest for ComfyUI critical files"
    )
    parser.add_argument(
        "--root",
        type=str,
        default=None,
        help="ComfyUI root directory (default: parent of scripts/)"
    )
    parser.add_argument(
        "--output",
        type=str,
        default=None,
        help=f"Output manifest path (default: ROOT/{DEFAULT_MANIFEST_NAME})"
    )
    parser.add_argument(
        "--additional",
        type=str,
        nargs="*",
        default=[],
        help="Additional files to include in manifest"
    )

    args = parser.parse_args()

    # Determine root path
    if args.root:
        root_path = Path(args.root)
    else:
        # Default to parent of scripts/ directory
        root_path = Path(__file__).parent.parent

    if not root_path.exists():
        print(f"Error: Root directory does not exist: {root_path}")
        sys.exit(1)

    # Verify this looks like a ComfyUI installation
    if not (root_path / "nodes.py").exists():
        print(f"Error: {root_path} does not appear to be a ComfyUI installation")
        print("  (nodes.py not found)")
        sys.exit(1)

    # Determine output path
    if args.output:
        output_path = Path(args.output)
    else:
        output_path = root_path / DEFAULT_MANIFEST_NAME

    # Build file list
    files = CRITICAL_FILES.copy()
    if args.additional:
        files.extend(args.additional)

    # Generate manifest
    manifest = generate_manifest(root_path, output_path, files)

    # Print summary
    print()
    print("=" * 60)
    print("MANIFEST GENERATED SUCCESSFULLY")
    print("=" * 60)
    print(f"Algorithm: {manifest['algorithm']}")
    print(f"Files:     {len(manifest['files'])}")
    print(f"Generated: {manifest['generated_at']}")
    print()
    print("To verify at runtime, the following must be true:")
    print("  1. Manifest file exists at the expected location")
    print("  2. All files in manifest exist and have matching hashes")
    print()
    print("Environment variables:")
    print("  COMFY_SKIP_INTEGRITY_CHECK=1  - Skip all integrity checks")
    print("  COMFY_INTEGRITY_WARN_ONLY=1   - Warn instead of fail")
    print("  COMFY_INTEGRITY_MANIFEST=path - Override manifest location")


if __name__ == "__main__":
    main()
