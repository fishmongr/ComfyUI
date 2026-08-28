from types import SimpleNamespace

import torch

from comfy.cli_args import args as cli_args

if not torch.cuda.is_available():
    cli_args.cpu = True

import comfy.model_management as model_management  # noqa: E402
from comfy.ldm.minimax.vae import MiniMaxH3VideoVAE  # noqa: E402
from comfy.sd import VAE  # noqa: E402


class FakePatcher:
    def get_free_memory(self, _device):
        return 1 << 50


def make_vae_shell():
    vae = MiniMaxH3VideoVAE.__new__(MiniMaxH3VideoVAE)
    torch.nn.Module.__init__(vae)
    vae.clip_length = 17
    vae.token_drop = 3
    vae.tokens_chunk_size = 5
    vae.token_overlap = 2
    vae.vae_ratio = 16
    vae.vae_ratio_t = 4
    vae.frame_pre_padding = 3
    vae.frame_overlap = 5
    vae.decoder = SimpleNamespace(out_channels=3)
    return vae


def test_decode_output_shape_follows_h3_temporal_grid():
    vae = make_vae_shell()

    assert vae.decode_output_shape((2, 24, 2, 34, 60)) == (2, 3, 5, 544, 960)
    assert vae.decode_output_shape((2, 24, 7, 34, 60)) == (2, 3, 22, 544, 960)
    assert vae.decode_output_shape((2, 24, 12, 34, 60)) == (
        2,
        3,
        39,
        544,
        960,
    )


def test_encode_temporal_moves_one_padded_clip_at_a_time():
    vae = make_vae_shell()
    clip_lengths = []

    vae._normalize_pixels = lambda clip: clip

    def adaptive_encode(clip):
        clip_lengths.append(clip.shape[2])
        return torch.zeros(clip.shape[0], 48, 5, clip.shape[3], clip.shape[4])

    vae._adaptive_encode = adaptive_encode
    encoded = vae.encode_temporal(torch.zeros(1, 3, 20, 2, 2), torch.device("cpu"))

    assert clip_lengths == [17, 17]
    assert encoded.shape == (1, 48, 7, 2, 2)


def test_decode_temporal_writes_finalized_frames_into_caller_buffer():
    vae = make_vae_shell()
    vae._adaptive_decode = lambda _: torch.zeros(1, 3, 28, 2, 2)
    vae._finalize_pixels = lambda part: part + 0.5
    output = torch.empty(1, 3, 5, 2, 2)

    decoded = vae.decode_temporal(torch.zeros(1, 24, 2, 2, 2), output)

    assert decoded is output
    assert torch.all(decoded == 0.5)


def test_vae_wrapper_keeps_chunked_encode_input_on_cpu(monkeypatch):
    class ChunkedEncoder:
        comfy_has_chunked_io = True

        def encode(self, pixels, device=None):
            self.pixels_device = pixels.device
            self.target_device = device
            self.input_values = pixels.clone()
            return torch.zeros(1, 24, 7, 1, 1)

    encoder = ChunkedEncoder()
    wrapper = VAE.__new__(VAE)
    wrapper.throw_exception_if_invalid = lambda: None
    wrapper.vae_encode_crop_pixels = lambda pixels: pixels
    wrapper.latent_dim = 3
    wrapper.not_video = False
    wrapper.memory_used_encode = lambda _shape, _dtype: 1
    wrapper.vae_dtype = torch.float32
    wrapper.disable_offload = False
    wrapper.patcher = FakePatcher()
    wrapper.process_input = lambda pixels: pixels * 2.0 - 1.0
    wrapper.first_stage_model = encoder
    wrapper.device = torch.device("meta")
    wrapper.output_device = torch.device("cpu")
    wrapper.format_encoded = None
    monkeypatch.setattr(
        model_management, "load_models_gpu", lambda *_args, **_kwargs: None
    )

    encoded = wrapper.encode(torch.zeros(20, 16, 16, 3))

    assert encoder.pixels_device.type == "cpu"
    assert encoder.target_device.type == "meta"
    assert torch.all(encoder.input_values == -1.0)
    assert encoded.shape == (1, 24, 7, 1, 1)


def test_vae_wrapper_preallocates_chunked_decode_output(monkeypatch):
    class ChunkedDecoder:
        comfy_has_chunked_io = True

        def decode_output_shape(self, input_shape):
            return (input_shape[0], 3, 5, input_shape[3] * 16, input_shape[4] * 16)

        def decode(self, _samples, output_buffer=None, **_options):
            self.output_buffer = output_buffer
            output_buffer.fill_(0.25)
            return output_buffer

    decoder = ChunkedDecoder()
    wrapper = VAE.__new__(VAE)
    wrapper.throw_exception_if_invalid = lambda: None
    wrapper.latent_dim = 3
    wrapper.memory_used_decode = lambda _shape, _dtype: 1
    wrapper.vae_dtype = torch.float32
    wrapper.disable_offload = False
    wrapper.patcher = FakePatcher()
    wrapper.process_output = lambda pixels: pixels
    wrapper.first_stage_model = decoder
    wrapper.device = torch.device("cpu")
    wrapper.output_device = torch.device("cpu")
    monkeypatch.setattr(
        model_management, "load_models_gpu", lambda *_args, **_kwargs: None
    )
    monkeypatch.setattr(model_management, "intermediate_dtype", lambda: torch.float16)

    decoded = wrapper.decode(torch.zeros(1, 24, 2, 2, 2))

    assert decoder.output_buffer.device.type == "cpu"
    assert decoder.output_buffer.dtype == torch.float32
    assert decoded.shape == (1, 5, 32, 32, 3)
    assert torch.all(decoded == 0.25)
