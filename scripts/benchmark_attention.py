#!/usr/bin/env python3
# ruff: noqa: T201
"""Benchmark and validate attention backends on the active CUDA device."""

import argparse
import json
import statistics
import time

import torch
import torch.nn.functional as F


def parse_shape(value: str) -> tuple[int, int, int, int]:
    try:
        batch, heads, sequence, head_dim = (int(part) for part in value.split(","))
    except (TypeError, ValueError) as error:
        raise argparse.ArgumentTypeError(
            "shape must be batch,heads,sequence,head_dim"
        ) from error
    if min(batch, heads, sequence, head_dim) <= 0:
        raise argparse.ArgumentTypeError("shape dimensions must be positive")
    return batch, heads, sequence, head_dim


def synchronize() -> None:
    torch.cuda.synchronize()


def timed_runs(
    function, warmups: int, iterations: int
) -> tuple[torch.Tensor, list[float]]:
    output = None
    for _ in range(warmups):
        output = function()
    synchronize()

    timings = []
    for _ in range(iterations):
        started = time.perf_counter()
        output = function()
        synchronize()
        timings.append((time.perf_counter() - started) * 1000)
    assert output is not None
    return output, timings


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument(
        "--shape",
        action="append",
        type=parse_shape,
        default=[],
        help="B,H,N,D; repeat for multiple shapes",
    )
    parser.add_argument("--warmups", type=int, default=3)
    parser.add_argument("--iterations", type=int, default=10)
    parser.add_argument("--seed", type=int, default=0)
    args = parser.parse_args()

    if not torch.cuda.is_available():
        raise SystemExit("CUDA is required")

    try:
        from sageattention import sageattn
    except Exception as error:
        raise SystemExit(f"SageAttention import failed: {error}") from error

    shapes = args.shape or [(1, 16, 2048, 128), (1, 16, 4096, 128)]
    device = torch.device("cuda")
    dtype = torch.bfloat16 if torch.cuda.is_bf16_supported() else torch.float16
    generator = torch.Generator(device=device).manual_seed(args.seed)
    results = []

    for shape in shapes:
        q = torch.randn(shape, device=device, dtype=dtype, generator=generator)
        k = torch.randn(shape, device=device, dtype=dtype, generator=generator)
        v = torch.randn(shape, device=device, dtype=dtype, generator=generator)

        sdpa_output, sdpa_times = timed_runs(
            lambda: F.scaled_dot_product_attention(q, k, v),
            args.warmups,
            args.iterations,
        )
        sage_output, sage_times = timed_runs(
            lambda: sageattn(q, k, v, tensor_layout="HND", is_causal=False),
            args.warmups,
            args.iterations,
        )

        difference = (sage_output.float() - sdpa_output.float()).flatten()
        reference = sdpa_output.float().flatten()
        normalized_rmse = (
            difference.square().mean().sqrt()
            / reference.square().mean().sqrt().clamp_min(1e-12)
        ).item()
        cosine_similarity = F.cosine_similarity(
            sage_output.float().flatten(),
            sdpa_output.float().flatten(),
            dim=0,
        ).item()
        sdpa_median = statistics.median(sdpa_times)
        sage_median = statistics.median(sage_times)

        results.append(
            {
                "shape": shape,
                "dtype": str(dtype),
                "sdpa_median_ms": sdpa_median,
                "sage_median_ms": sage_median,
                "speedup": sdpa_median / sage_median,
                "normalized_rmse": normalized_rmse,
                "cosine_similarity": cosine_similarity,
                "sage_all_finite": torch.isfinite(sage_output).all().item(),
            }
        )

    payload = {
        "gpu": torch.cuda.get_device_name(),
        "compute_capability": torch.cuda.get_device_capability(),
        "torch": torch.__version__,
        "cuda": torch.version.cuda,
        "results": results,
    }
    print(json.dumps(payload, indent=2))


if __name__ == "__main__":
    main()
