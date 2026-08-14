import pytest


torch = pytest.importorskip("torch")
if not torch.cuda.is_available():
    pytest.skip("LTX guidance tests require a CUDA runtime", allow_module_level=True)

from comfy_extras.nodes_lt import _rescale_ltxav_prediction


def test_ltx_guidance_rescale_is_applied_per_modality():
    conditioned = torch.tensor([[-1.0, 1.0, -2.0, 2.0]])
    guided = torch.tensor([[-2.0, 2.0, -1.0, 1.0]])

    result = _rescale_ltxav_prediction(
        guided,
        conditioned,
        video_numel=2,
        rescale_scale=0.7,
    )

    torch.testing.assert_close(
        result,
        torch.tensor([[-1.3, 1.3, -1.7, 1.7]]),
    )


def test_ltx_guidance_zero_rescale_is_identity():
    conditioned = torch.tensor([[-1.0, 1.0, -2.0, 2.0]])
    guided = torch.tensor([[-2.0, 2.0, -1.0, 1.0]])

    assert _rescale_ltxav_prediction(guided, conditioned, 2, 0.0) is guided
