import pytest


torch = pytest.importorskip("torch")
if not torch.cuda.is_available():
    pytest.skip("LTX audio tests require a CUDA runtime", allow_module_level=True)

from comfy_api.latest import io
from comfy.ldm.lightricks.vae.audio_vae import AudioVAE
from comfy_extras.nodes_lt_audio import LTXVEmptyLatentAudio


def test_ltx_audio_accepts_fractional_frame_rates():
    schema = LTXVEmptyLatentAudio.define_schema()
    frame_rate = next(
        node_input for node_input in schema.inputs if node_input.id == "frame_rate"
    )

    assert isinstance(frame_rate, io.MultiType.Input)
    assert isinstance(frame_rate.input_override, io.Float.Input)
    assert frame_rate.input_override.step == 0.01
    assert io.Int in frame_rate._io_types


def test_ltx_audio_uses_fractional_rate_for_latent_count():
    class DummyAudioVAE:
        latents_per_second = 25.0

    latent_count = AudioVAE.num_of_latents_from_frames(
        DummyAudioVAE(), frames_number=240, frame_rate=23.976
    )

    assert latent_count == round((240 / 23.976) * 25.0) == 250
