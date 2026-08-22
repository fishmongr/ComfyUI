#!/usr/bin/env python3
# ruff: noqa: T201
"""Cast every floating-point tensor of a safetensors checkpoint to bf16 or fp16,
streaming tensor by tensor (peak RAM = one tensor, not the model).

Why this exists: PyTorch MPS cannot hold fp8 tensors, so Apple Silicon workers
need a wider copy of any model we only host as fp8 (e.g. the Civitai Dark Beast
Krea 2 release). And M1/M2 GPUs emulate bf16 at roughly half their fp16 rate,
so for families that are numerically safe in fp16 (Krea 2 / Dark Beast) an
fp16 copy makes ComfyUI pick fp16 per model — no global `--fp16-unet`, which
would break bf16-only models such as MiniMax H3 on the same server.

Plain fp8 (F8_E4M3 / F8_E5M2) is expanded losslessly; bf16 -> fp16 is exact
for weights (fp16 carries more mantissa; only |x| > 65504 would overflow, which
does not occur in these checkpoints — the tool aborts if it ever does); f32 is
narrowed. Integer/bool tensors and LoRA ``.alpha`` scales are copied verbatim.
Scaled-fp8 checkpoints (`weight_scale` / `comfy_quant` / `scaled_fp8`) are
rejected: their values need the per-tensor scale applied and their publishers
ship bf16 originals anyway.

Tensor names, order and the original ``__metadata__`` (minus any embedded
workflow `prompt`) are preserved and annotated with the source.

    python scripts/cast_safetensors_streaming.py SOURCE DEST --dtype fp16
"""

import argparse
import hashlib
import json
import struct
import sys
from pathlib import Path

import torch
from safetensors import safe_open

TARGETS = {"bf16": (torch.bfloat16, "BF16"), "fp16": (torch.float16, "F16")}
FLOAT_SOURCES = {"F8_E4M3", "F8_E5M2", "BF16", "F16", "F32", "F64"}
BYTES_PER = {
    "BF16": 2,
    "F16": 2,
    "F32": 4,
    "F64": 8,
    "I8": 1,
    "U8": 1,
    "I16": 2,
    "I32": 4,
    "I64": 8,
    "BOOL": 1,
    "F8_E4M3": 1,
    "F8_E5M2": 1,
}
DTYPE_NAME = {
    torch.bfloat16: "BF16",
    torch.float16: "F16",
    torch.float32: "F32",
    torch.float64: "F64",
    torch.int8: "I8",
    torch.uint8: "U8",
    torch.int16: "I16",
    torch.int32: "I32",
    torch.int64: "I64",
    torch.bool: "BOOL",
}
# LoRA scale metadata, not trained weights.
PASSTHROUGH_SUFFIXES = (".alpha",)


def main() -> int:
    parser = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    parser.add_argument("source", type=Path)
    parser.add_argument("destination", type=Path)
    parser.add_argument(
        "--dtype",
        choices=sorted(TARGETS),
        required=True,
        help="target dtype for floating-point tensors",
    )
    parser.add_argument(
        "--force", action="store_true", help="overwrite an existing destination"
    )
    args = parser.parse_args()

    target_dtype, target_name = TARGETS[args.dtype]
    if args.destination.exists() and not args.force:
        print(
            f"refusing to overwrite {args.destination} (use --force)", file=sys.stderr
        )
        return 2

    with safe_open(str(args.source), framework="pt", device="cpu") as reader:
        names = list(reader.keys())
        original_meta = reader.metadata() or {}
        quant_markers = [
            n
            for n in names
            if n.endswith((".weight_scale", ".comfy_quant", ".scale_weight"))
            or n == "scaled_fp8"
        ]
        if quant_markers:
            print(
                f"{args.source} carries scaled-fp8 metadata ({quant_markers[0]} ...); "
                "this tool only casts plain tensors — use the publisher's bf16 file instead",
                file=sys.stderr,
            )
            return 2

        def wants_cast(name: str, dtype_name: str) -> bool:
            return (
                dtype_name in FLOAT_SOURCES
                and dtype_name != target_name
                and not name.endswith(PASSTHROUGH_SUFFIXES)
            )

        # Pass 1: header from shapes/dtypes only.
        header = {}
        offset = 0
        cast_count = 0
        for name in names:
            slice_ = reader.get_slice(name)
            shape = list(slice_.get_shape())
            src_dtype = slice_.get_dtype()
            out_dtype = target_name if wants_cast(name, src_dtype) else src_dtype
            if out_dtype != src_dtype:
                cast_count += 1
            numel = 1
            for d in shape:
                numel *= d
            nbytes = numel * BYTES_PER[out_dtype]
            header[name] = {
                "dtype": out_dtype,
                "shape": shape,
                "data_offsets": [offset, offset + nbytes],
            }
            offset += nbytes

        if cast_count == 0:
            print(
                f"{args.source}: no tensors need casting to {args.dtype}; nothing to do",
                file=sys.stderr,
            )
            return 2

        metadata = {k: v for k, v in original_meta.items() if k != "prompt"}
        metadata["sogni_cast_from"] = args.source.name
        metadata["sogni_cast_dtype"] = args.dtype
        header["__metadata__"] = metadata
        header_bytes = json.dumps(header, separators=(",", ":")).encode("utf-8")
        header_bytes += b" " * (
            (8 - len(header_bytes) % 8) % 8
        )  # safetensors pads to 8 bytes

        args.destination.parent.mkdir(parents=True, exist_ok=True)
        digest = hashlib.sha256()
        with open(args.destination, "wb") as out:
            prefix = struct.pack("<Q", len(header_bytes)) + header_bytes
            out.write(prefix)
            digest.update(prefix)
            # Pass 2: stream data in header order.
            for index, name in enumerate(names, 1):
                tensor = reader.get_tensor(name)
                if header[name]["dtype"] != DTYPE_NAME.get(tensor.dtype):
                    if target_dtype is torch.float16 and tensor.dtype in (
                        torch.bfloat16,
                        torch.float32,
                        torch.float64,
                    ):
                        peak = tensor.abs().max().item()
                        if peak > torch.finfo(torch.float16).max:
                            raise RuntimeError(
                                f"{name}: |max| {peak} exceeds fp16 range; this checkpoint is not fp16-safe"
                            )
                    tensor = tensor.to(target_dtype)
                if DTYPE_NAME.get(tensor.dtype) != header[name]["dtype"]:
                    raise RuntimeError(
                        f"dtype mismatch for {name}: header {header[name]['dtype']} vs tensor {tensor.dtype}"
                    )
                data = (
                    tensor.contiguous().view(torch.uint8).numpy().tobytes()
                    if tensor.dtype is not torch.bool
                    else tensor.numpy().tobytes()
                )
                out.write(data)
                digest.update(data)
                if index % 100 == 0 or index == len(names):
                    print(f"  {index}/{len(names)} tensors written", flush=True)

    size = args.destination.stat().st_size
    print(
        f"wrote {args.destination} ({size} bytes, {cast_count} tensors cast to {args.dtype})"
    )
    print(f"sha256 {digest.hexdigest()}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
