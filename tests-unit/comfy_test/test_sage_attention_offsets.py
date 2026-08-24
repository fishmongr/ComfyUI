"""SageAttention 32-bit offset guard (comfy.ldm.modules.attention._sage_safe_inputs).

SageAttention's fused quantization kernels compute element offsets in uint32, so a
strided view whose largest offset reaches 2**32 reads wrapped addresses. MiniMax H3's
q/k/v views into its fused QKV buffer (sequence stride 21504) cross that at token
199729, which reference-video ref2va renders exceed. The guard copies such inputs to a
contiguous layout and reports when the contiguous operands the attention kernels then
index (signed 32-bit) would overflow too.
"""

import pytest
import torch

import comfy.ldm.modules.attention as attention

H3_HEADS, H3_HEAD_DIM = 56, 128
H3_SEQ_STRIDE = (
    3 * H3_HEADS * H3_HEAD_DIM
)  # q/k/v views into the fused [S, 3*7168] projection
HND_SEQ_DIM = 2


def h3_view_layout(seq_len):
    """Shape/stride of the [1, heads, S, d] view MiniMax H3 hands to optimized_attention."""
    return (1, H3_HEADS, seq_len, H3_HEAD_DIM), (0, H3_HEAD_DIM, H3_SEQ_STRIDE, 1)


def strided_qkv_views(seq_len, heads, head_dim):
    """Small real tensors with the same view structure as the H3 attention inputs."""
    base = torch.zeros(seq_len, 3 * heads * head_dim)
    return tuple(
        x.view(seq_len, heads, head_dim).transpose(0, 1).unsqueeze(0)
        for x in base.split(heads * head_dim, dim=-1)
    )


def test_max_element_offset_matches_a_real_strided_view():
    q, _, _ = strided_qkv_views(1000, H3_HEADS, H3_HEAD_DIM)
    shape, stride = h3_view_layout(1000)
    # the unsqueezed batch axis has size 1, so its stride never contributes to an offset
    assert tuple(q.shape) == shape and tuple(q.stride())[1:] == stride[1:]
    expected = (
        (H3_HEADS - 1) * H3_HEAD_DIM + (1000 - 1) * H3_SEQ_STRIDE + (H3_HEAD_DIM - 1)
    )
    assert attention._max_element_offset(q.shape, q.stride()) == expected
    assert attention._max_element_offset(shape, stride) == expected


def test_h3_wrap_token_is_the_observed_one():
    """199728 packed tokens stay addressable, 199730 wrap (SM120 measurement, 2026-08-23)."""
    limit = attention._SAGE_STRIDED_INPUT_OFFSET_LIMIT
    assert attention._max_element_offset(*h3_view_layout(199728)) < limit
    assert attention._max_element_offset(*h3_view_layout(199730)) >= limit


def test_kernel_operands_fit_at_ref2va_lengths():
    """The largest ref2va layout (15 s + 15 s reference, ~235k tokens) stays under 2**31."""
    q, _, _ = strided_qkv_views(1, H3_HEADS, H3_HEAD_DIM)
    fake = q.expand(1, H3_HEADS, 235000, H3_HEAD_DIM)
    assert (
        attention._sage_kernel_operand_elements(fake, HND_SEQ_DIM)
        < attention._SAGE_KERNEL_OFFSET_LIMIT
    )


def test_kernel_operand_elements_pads_sequence_to_64():
    q, _, _ = strided_qkv_views(100, 2, 8)
    assert attention._sage_kernel_operand_elements(q, HND_SEQ_DIM) == 2 * 128 * 8


@pytest.fixture
def small_limits(monkeypatch):
    # Shrink both limits to 2**12 so small real tensors exercise the copy and fallback paths.
    monkeypatch.setattr(attention, "_SAGE_STRIDED_INPUT_OFFSET_LIMIT", 2**12)
    monkeypatch.setattr(attention, "_SAGE_KERNEL_OFFSET_LIMIT", 2**12)


def test_safe_inputs_leaves_small_strided_views_alone(small_limits):
    q, k, v = strided_qkv_views(8, 2, 8)  # strided max offset 7*48+15 = 351 < 2**12
    sq, sk, sv, fits = attention._sage_safe_inputs(q, k, v, HND_SEQ_DIM)
    assert (sq.data_ptr(), sk.data_ptr(), sv.data_ptr()) == (
        q.data_ptr(),
        k.data_ptr(),
        v.data_ptr(),
    )
    assert fits


def test_safe_inputs_copies_views_that_would_wrap(small_limits):
    q, k, v = strided_qkv_views(
        100, 2, 8
    )  # strided max offset 99*48+15 = 4767 >= 2**12
    sq, sk, sv, fits = attention._sage_safe_inputs(q, k, v, HND_SEQ_DIM)
    for original, safe in ((q, sq), (k, sk), (v, sv)):
        assert safe.is_contiguous()
        assert safe.data_ptr() != original.data_ptr()
        assert torch.equal(safe, original)
    assert fits  # padded contiguous operand: 2 * 128 * 8 = 2048 < 2**12


def test_safe_inputs_reports_when_kernel_operands_overflow(small_limits):
    q, k, v = strided_qkv_views(
        300, 2, 8
    )  # padded contiguous operand: 2 * 320 * 8 = 5120 >= 2**12
    sq, sk, sv, fits = attention._sage_safe_inputs(q, k, v, HND_SEQ_DIM)
    assert all(t.is_contiguous() for t in (sq, sk, sv))
    assert not fits
