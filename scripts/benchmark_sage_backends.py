# ruff: noqa: T201

import json
import statistics
import time

import torch
import torch.nn.functional as F
from sageattention import (
    sageattn,
    sageattn_qk_int8_pv_fp16_cuda,
    sageattn_qk_int8_pv_fp8_cuda,
)


def sdpa(q, k, v):
    return F.scaled_dot_product_attention(
        q.transpose(1, 2), k.transpose(1, 2), v.transpose(1, 2)
    ).transpose(1, 2)


def sage_auto(q, k, v):
    return sageattn(q, k, v, tensor_layout="NHD")


def sage_fp8(q, k, v):
    return sageattn_qk_int8_pv_fp8_cuda(
        q,
        k,
        v,
        tensor_layout="NHD",
        qk_quant_gran="per_warp",
        pv_accum_dtype="fp32+fp16",
    )


def sage_fp16_fp32(q, k, v):
    return sageattn_qk_int8_pv_fp16_cuda(
        q,
        k,
        v,
        tensor_layout="NHD",
        qk_quant_gran="per_warp",
        pv_accum_dtype="fp32",
    )


def sage_fp16_fp16(q, k, v):
    return sageattn_qk_int8_pv_fp16_cuda(
        q,
        k,
        v,
        tensor_layout="NHD",
        qk_quant_gran="per_warp",
        pv_accum_dtype="fp16",
    )


BACKENDS = {
    "sdpa": sdpa,
    "sage_auto": sage_auto,
    "sage_fp8_cuda": sage_fp8,
    "sage_fp16_cuda_fp32acc": sage_fp16_fp32,
    "sage_fp16_cuda_fp16acc": sage_fp16_fp16,
}

print(
    json.dumps(
        {
            "torch": torch.__version__,
            "device": torch.cuda.get_device_name(),
            "capability": torch.cuda.get_device_capability(),
        }
    )
)

for dtype in (torch.float16, torch.bfloat16):
    for sequence in (1024, 2048, 4096, 8192):
        torch.manual_seed(1234 + sequence)
        q = torch.randn((1, sequence, 16, 128), device="cuda", dtype=dtype)
        k = torch.randn_like(q)
        v = torch.randn_like(q)
        reference = sdpa(q, k, v)
        for name, function in BACKENDS.items():
            try:
                for _ in range(3):
                    output = function(q, k, v)
                torch.cuda.synchronize()
                samples = []
                for _ in range(10):
                    started = time.perf_counter()
                    output = function(q, k, v)
                    torch.cuda.synchronize()
                    samples.append((time.perf_counter() - started) * 1000)
                cosine = F.cosine_similarity(
                    reference.float().flatten(), output.float().flatten(), dim=0
                ).item()
                print(
                    json.dumps(
                        {
                            "dtype": str(dtype),
                            "sequence": sequence,
                            "backend": name,
                            "median_ms": statistics.median(samples),
                            "min_ms": min(samples),
                            "cosine": cosine,
                            "finite": torch.isfinite(output).all().item(),
                        }
                    ),
                    flush=True,
                )
            except Exception as error:
                print(
                    json.dumps(
                        {
                            "dtype": str(dtype),
                            "sequence": sequence,
                            "backend": name,
                            "error": repr(error),
                        }
                    ),
                    flush=True,
                )
