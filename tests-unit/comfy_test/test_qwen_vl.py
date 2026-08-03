import pytest


torch = pytest.importorskip("torch")

from comfy.text_encoders.qwen_vl import qwen2vl_mrope_position_ids


def test_qwen2vl_mrope_position_ids_returns_none_without_images():
    assert qwen2vl_mrope_position_ids([], 4, torch.device("cpu")) is None


def test_qwen2vl_mrope_position_ids_builds_image_and_text_positions():
    embeds_info = [
        {
            "type": "image",
            "index": 2,
            "size": 6,
            "extra": {"grid": torch.tensor([[1, 4, 6]])},
        }
    ]

    position_ids = qwen2vl_mrope_position_ids(embeds_info, 10, torch.device("cpu"))

    assert position_ids.shape == (3, 10)
    assert position_ids.tolist() == [
        [0, 1, 2, 2, 2, 2, 2, 2, 5, 6],
        [0, 1, 2, 2, 2, 3, 3, 3, 5, 6],
        [0, 1, 2, 3, 4, 2, 3, 4, 5, 6],
    ]
