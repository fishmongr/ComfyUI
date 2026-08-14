import ast
from pathlib import Path
import types
import unittest


REPO_ROOT = Path(__file__).resolve().parents[1]
ENCODER_PATH = (
    REPO_ROOT / "comfy" / "ldm" / "lightricks" / "vae" / "causal_video_autoencoder.py"
)
CONV_PATH = REPO_ROOT / "comfy" / "ldm" / "lightricks" / "vae" / "causal_conv3d.py"
DECODER_PATH = (
    REPO_ROOT / "comfy" / "ldm" / "lightricks" / "vae" / "na_diffusion_decoder.py"
)


class LTXVideoEncoderDeviceContractTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.encoder_tree = ast.parse(ENCODER_PATH.read_text())
        cls.conv_tree = ast.parse(CONV_PATH.read_text())
        cls.decoder_tree = ast.parse(DECODER_PATH.read_text())

    def test_diffusion_vae_passes_device_to_encoder(self):
        diffusion_vae = next(
            node
            for node in self.decoder_tree.body
            if isinstance(node, ast.ClassDef) and node.name == "CausalDiffusionVAE"
        )
        encode = next(
            node
            for node in diffusion_vae.body
            if isinstance(node, ast.FunctionDef) and node.name == "encode"
        )
        self.assertIn("self.encoder(x, device=device)", ast.unparse(encode))

    def test_encoder_accepts_device_and_moves_each_temporal_chunk(self):
        encoder = next(
            node
            for node in self.encoder_tree.body
            if isinstance(node, ast.ClassDef) and node.name == "Encoder"
        )
        forward = next(
            node
            for node in encoder.body
            if isinstance(node, ast.FunctionDef) and node.name == "forward_orig"
        )

        self.assertEqual(forward.args.args[-1].arg, "device")
        self.assertIsNone(forward.args.defaults[-1].value)
        source = ast.unparse(forward)
        self.assertIn(
            "get_max_chunk_size(sample.device if device is None else device)",
            source,
        )
        self.assertIn("torch.split", source)
        self.assertIn(".to(device=device)", source)
        self.assertIn("self._forward_chunk(chunk)", source)

        moves = []
        memory_devices = []
        ended = []

        class FakeSample:
            shape = (1, 3, 1, 8, 8)
            device = "source-device"

            def __getitem__(self, _key):
                return self

            @staticmethod
            def numel():
                return 1 * 3 * 1 * 8 * 8

            @staticmethod
            def element_size():
                return 4

            def to(self, *, device=None):
                moves.append(device)
                return self

        class FakeEncoder:
            patch_size = 4
            conv_in = types.SimpleNamespace(in_channels=3, out_channels=8)

            @staticmethod
            def _forward_chunk(chunk):
                return chunk

        namespace = {
            "torch": types.SimpleNamespace(
                FloatTensor=object,
                split=lambda *_args, **_kwargs: (),
            ),
            "get_max_chunk_size": lambda device: (
                memory_devices.append(device) or 32 * 1024**2
            ),
            "patchify": lambda chunk, **_kwargs: chunk,
            "mark_conv3d_ended": lambda encoder: ended.append(encoder),
            "torch_cat_if_needed": lambda outputs, dim: outputs[0],
        }
        exec(  # noqa: S102 - executes an isolated AST method under test
            compile(
                ast.Module(body=[forward], type_ignores=[]),
                str(ENCODER_PATH),
                "exec",
            ),
            namespace,
        )

        encoder = FakeEncoder()
        sample = FakeSample()
        target_device = object()
        output = namespace["forward_orig"](encoder, sample, device=target_device)

        self.assertIs(output, sample)
        self.assertEqual(memory_devices, [target_device])
        self.assertEqual(moves, [target_device])
        self.assertEqual(ended, [encoder])

    def test_chunk_size_uses_target_device_memory(self):
        chunk_size = next(
            node
            for node in self.encoder_tree.body
            if isinstance(node, ast.FunctionDef) and node.name == "get_max_chunk_size"
        )
        seen = []
        comfy = types.SimpleNamespace(
            model_management=types.SimpleNamespace(
                get_total_memory=lambda dev: seen.append(dev) or 12 * 1024**3
            )
        )
        namespace = {
            "comfy": comfy,
            "torch": types.SimpleNamespace(device=object),
        }
        constants = [
            node
            for node in self.encoder_tree.body
            if isinstance(node, ast.Assign)
            and isinstance(node.targets[0], ast.Name)
            and node.targets[0].id
            in {
                "MIN_VRAM_FOR_CHUNK_SCALING",
                "MAX_VRAM_FOR_CHUNK_SCALING",
                "MIN_CHUNK_SIZE",
                "MAX_CHUNK_SIZE",
            }
        ]
        exec(  # noqa: S102 - executes isolated AST definitions under test
            compile(
                ast.Module(body=[*constants, chunk_size], type_ignores=[]),
                str(ENCODER_PATH),
                "exec",
            ),
            namespace,
        )

        target_device = object()
        size = namespace["get_max_chunk_size"](target_device)
        self.assertEqual(seen, [target_device])
        self.assertGreater(size, namespace["MIN_CHUNK_SIZE"])
        self.assertLess(size, namespace["MAX_CHUNK_SIZE"])

    def test_temporal_downsample_and_causal_conv_keep_chunk_state(self):
        downsample = next(
            node
            for node in self.encoder_tree.body
            if isinstance(node, ast.ClassDef) and node.name == "SpaceToDepthDownsample"
        )
        downsample_source = ast.unparse(downsample)
        self.assertIn("self.temporal_cache_state", downsample_source)
        self.assertIn("cached_input", downsample_source)
        self.assertIn("cached_x", downsample_source)
        self.assertIn("add_exchange_cache", downsample_source)

        causal_conv = next(
            node
            for node in self.conv_tree.body
            if isinstance(node, ast.ClassDef) and node.name == "CausalConv3d"
        )
        causal_source = ast.unparse(causal_conv)
        self.assertIn("self.time_stride", causal_source)
        self.assertIn("cache_length", causal_source)
        self.assertIn("input_length", causal_source)
        self.assertIn("self._empty_output(x)", causal_source)


if __name__ == "__main__":
    unittest.main()
