# ruff: noqa: T201

import flash_attn
import importlib.metadata
import sageattention
import torch


print(
    {
        "torch": torch.__version__,
        "device": torch.cuda.get_device_name(),
        "capability": torch.cuda.get_device_capability(),
        "sageattention": importlib.metadata.version("sageattention"),
        "flash_attention": flash_attn.__version__,
    }
)
x = torch.randn((1, 1024, 8, 128), device="cuda", dtype=torch.float16)
y = sageattention.sageattn(x, x, x, tensor_layout="NHD")
print({"shape": tuple(y.shape), "finite": torch.isfinite(y).all().item()})
