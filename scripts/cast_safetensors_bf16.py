#!/usr/bin/env python3
# ruff: noqa: T201
"""Cast a float32 safetensors checkpoint to bfloat16.

Some community LoRAs are published only as float32 even though they were
trained in bf16 mixed precision, which doubles download size and worker disk
use for no gained precision. This produces the canonical bf16 artifact we host
on R2 instead.

LoRA ``.alpha`` entries are scale metadata rather than trained weights, so they
are copied through untouched; only float32 tensors are narrowed. Integer and
already-narrow tensors are copied verbatim. The original ``__metadata__`` block
is preserved and annotated with the source hash so the derived file records
what it came from.

Usage:
    python scripts/cast_safetensors_bf16.py SOURCE DEST
"""

import argparse
import hashlib
import json
import struct
import sys
from pathlib import Path

import torch
from safetensors.torch import load_file, save_file

# Copied through as-is: LoRA scale metadata, not trained weight data.
PASSTHROUGH_SUFFIXES = (".alpha",)


def read_metadata(path: Path) -> dict:
    """Read the __metadata__ block without loading tensor data."""
    with path.open("rb") as handle:
        header_len = struct.unpack("<Q", handle.read(8))[0]
        header = json.loads(handle.read(header_len))
    return header.get("__metadata__") or {}


def sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(8 * 1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def main() -> int:
    parser = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    parser.add_argument("source")
    parser.add_argument("dest")
    args = parser.parse_args()

    source = Path(args.source)
    dest = Path(args.dest)
    if dest.exists():
        print(f"Refusing to overwrite existing {dest}")
        return 1

    source_hash = sha256(source)
    print(f"Source: {source} ({source.stat().st_size} bytes)")
    print(f"Source sha256: {source_hash}")

    metadata = read_metadata(source)
    tensors = load_file(str(source))

    cast = 0
    kept = 0
    out = {}
    for key, tensor in tensors.items():
        if tensor.dtype == torch.float32 and not key.endswith(PASSTHROUGH_SUFFIXES):
            out[key] = tensor.to(torch.bfloat16)
            cast += 1
        else:
            out[key] = tensor
            kept += 1
    print(
        f"Tensors: {len(tensors)} total, {cast} cast to bf16, {kept} copied unchanged"
    )

    metadata = dict(metadata)
    metadata["sogni_cast_dtype"] = "bfloat16"
    metadata["sogni_cast_source_filename"] = source.name
    metadata["sogni_cast_source_sha256"] = source_hash

    partial = dest.with_suffix(dest.suffix + ".part")
    save_file(out, str(partial), metadata=metadata)
    partial.rename(dest)

    print(f"Dest: {dest} ({dest.stat().st_size} bytes)")
    print(f"Dest sha256: {sha256(dest)}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
