import pytest


torch = pytest.importorskip("torch")

from comfy import ops, patcher_extension
from comfy.ldm.krea2.model import SingleStreamDiT


@pytest.fixture
def krea_model():
    model = SingleStreamDiT(
        features=64,
        tdim=8,
        txtdim=16,
        heads=1,
        kvheads=1,
        multiplier=1,
        layers=1,
        patch=2,
        channels=4,
        txtlayers=2,
        txtheads=1,
        txtkvheads=1,
        operations=ops.disable_weight_init,
    ).eval()
    with torch.no_grad():
        for parameter in model.parameters():
            if parameter.is_floating_point():
                parameter.normal_(mean=0.0, std=0.02)
    return model


@pytest.mark.parametrize("reference_method", ["index", "index_timestep_zero"])
def test_krea_reference_latents_preserve_target_shape(krea_model, reference_method):
    target = torch.randn(1, 4, 4, 4)
    context = torch.randn(1, 3, 32)
    reference = torch.randn(1, 4, 2, 2)

    with torch.no_grad():
        output = krea_model._forward(
            target,
            torch.tensor([0.5]),
            context,
            ref_latents=[reference],
            ref_latents_method=reference_method,
        )

    assert output.shape == target.shape
    assert torch.isfinite(output).all()


def test_krea_default_ref_method_matches_explicit_index(krea_model):
    """model_detection supplies default_ref_method="index" for Krea2, so a
    bare ReferenceLatent (no FluxKontextMultiReferenceLatentMethod node in the
    graph) conditions the output instead of silently no-opping."""
    target = torch.randn(1, 4, 4, 4)
    context = torch.randn(1, 3, 32)
    reference = torch.randn(1, 4, 2, 2)
    timestep = torch.tensor([0.5])

    with torch.no_grad():
        explicit = krea_model._forward(
            target,
            timestep,
            context,
            ref_latents=[reference],
            ref_latents_method="index",
        )
        ignored = krea_model._forward(
            target,
            timestep,
            context,
            ref_latents=[reference],
        )
        no_refs = krea_model._forward(target, timestep, context)

        krea_model.default_ref_method = "index"
        defaulted = krea_model._forward(
            target,
            timestep,
            context,
            ref_latents=[reference],
        )

    # Without a default, refs are silently dropped — identical to passing no
    # refs at all. This is the trap the detection-time default closes.
    assert torch.equal(ignored, no_refs)
    # With the default, a bare ReferenceLatent behaves exactly like an
    # explicit index method node.
    assert torch.equal(defaulted, explicit)
    # And the reference genuinely conditions the output.
    assert not torch.equal(defaulted, ignored)


def test_krea_forward_preserves_legacy_wrapper_argument_shape(krea_model):
    wrapper_calls = []

    def legacy_wrapper(
        executor,
        x,
        timesteps,
        context,
        attention_mask=None,
        transformer_options={},
        **kwargs,
    ):
        wrapper_calls.append(sorted(kwargs))
        return executor.class_obj._forward(
            x,
            timesteps,
            context,
            attention_mask,
            ref_latents=kwargs.get("ref_latents"),
            transformer_options=transformer_options,
            ref_latents_method=kwargs.get("ref_latents_method"),
        )

    transformer_options = {}
    patcher_extension.add_wrapper_with_key(
        patcher_extension.WrappersMP.DIFFUSION_MODEL,
        "legacy-krea-wrapper-test",
        legacy_wrapper,
        transformer_options,
    )

    target = torch.randn(1, 4, 4, 4)
    context = torch.randn(1, 3, 32)
    reference = torch.randn(1, 4, 2, 2)
    with torch.no_grad():
        output = krea_model(
            target,
            torch.tensor([0.5]),
            context,
            ref_latents=[reference],
            transformer_options=transformer_options,
            ref_latents_method="index",
        )

    assert output.shape == target.shape
    assert wrapper_calls == [["ref_latents", "ref_latents_method"]]
