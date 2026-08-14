import ast
import importlib.util
from pathlib import Path
import sys
import types
import unittest
from unittest import mock


REPO_ROOT = Path(__file__).resolve().parents[1]
NODES_PATH = REPO_ROOT / "comfy_extras" / "nodes_lt_audio.py"
SD_PATH = REPO_ROOT / "comfy" / "sd.py"
LT_NODES_PATH = REPO_ROOT / "comfy_extras" / "nodes_lt.py"
AUDIO_VAE_PATH = REPO_ROOT / "comfy" / "ldm" / "lightricks" / "vae" / "audio_vae.py"


class _NodeOutput:
    def __init__(self, *values):
        self.values = values


class _ComfyNode:
    pass


class _ComfyExtension:
    pass


class _AudioTensor:
    def __init__(self):
        self.moves = []

    def movedim(self, source, destination):
        self.moves.append((source, destination))
        return self

    def to(self, device):
        self.device = device
        return self


class _LatentTensor:
    is_nested = False
    device = "test-device"


class _VAEEncodeAudio(_ComfyNode):
    calls = []

    @classmethod
    def execute(cls, vae, audio):
        cls.calls.append((vae, audio))
        return _NodeOutput({"samples": "encoded"})


def _load_nodes_module():
    zeros_calls = []
    torch_module = types.ModuleType("torch")

    def zeros(shape, device=None):
        zeros_calls.append((shape, device))
        return {"shape": shape, "device": device}

    torch_module.zeros = zeros

    folder_paths = types.ModuleType("folder_paths")
    folder_paths.get_filename_list = lambda _kind: []
    folder_paths.get_full_path_or_raise = lambda _kind, name: f"/models/{name}"
    folder_paths.get_folder_paths = lambda _kind: []

    utils = types.ModuleType("comfy.utils")
    utils.load_torch_file = lambda _path, return_metadata=False: (
        {"audio_vae.weight": "weight", "vocoder.weight": "weight"},
        {"config": "{}"},
    )
    utils.state_dict_prefix_replace = lambda sd, replacements, filter_keys=False: {
        "sd": sd,
        "replacements": replacements,
        "filter_keys": filter_keys,
    }

    model_management = types.ModuleType("comfy.model_management")
    model_management.intermediate_device = lambda: "intermediate-device"

    class GenericVAE:
        def __init__(self, sd, metadata):
            self.sd = sd
            self.metadata = metadata
            self.validated = False

        def throw_exception_if_invalid(self):
            self.validated = True

    comfy = types.ModuleType("comfy")
    comfy.__path__ = []
    comfy.utils = utils
    comfy.model_management = model_management
    comfy.sd = types.SimpleNamespace(VAE=GenericVAE)

    io = types.SimpleNamespace(
        ComfyNode=_ComfyNode, NodeOutput=_NodeOutput, Schema=object
    )
    latest = types.ModuleType("comfy_api.latest")
    latest.ComfyExtension = _ComfyExtension
    latest.io = io
    comfy_api = types.ModuleType("comfy_api")
    comfy_api.__path__ = []

    nodes_audio = types.ModuleType("comfy_extras.nodes_audio")
    nodes_audio.VAEEncodeAudio = _VAEEncodeAudio
    comfy_extras = types.ModuleType("comfy_extras")
    comfy_extras.__path__ = []

    modules = {
        "torch": torch_module,
        "folder_paths": folder_paths,
        "comfy": comfy,
        "comfy.utils": utils,
        "comfy.model_management": model_management,
        "comfy_api": comfy_api,
        "comfy_api.latest": latest,
        "comfy_extras": comfy_extras,
        "comfy_extras.nodes_audio": nodes_audio,
    }
    with mock.patch.dict(sys.modules, modules):
        spec = importlib.util.spec_from_file_location(
            "ltx_audio_nodes_contract", NODES_PATH
        )
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
    return module, zeros_calls, GenericVAE


class TestLTXAudioVAEContract(unittest.TestCase):
    def test_audio_latent_count_uses_official_rounding(self):
        tree = ast.parse(AUDIO_VAE_PATH.read_text())
        audio_vae_class = next(
            node
            for node in tree.body
            if isinstance(node, ast.ClassDef) and node.name == "AudioVAE"
        )
        latent_count_method = next(
            node
            for node in audio_vae_class.body
            if isinstance(node, ast.FunctionDef)
            and node.name == "num_of_latents_from_frames"
        )
        namespace = {}
        exec(  # noqa: S102 - executes an isolated AST method under test
            compile(
                ast.Module(body=[latent_count_method], type_ignores=[]),
                str(AUDIO_VAE_PATH),
                "exec",
            ),
            namespace,
        )

        dummy_vae = types.SimpleNamespace(latents_per_second=25.0)
        latent_count = namespace["num_of_latents_from_frames"](
            dummy_vae, frames_number=240, frame_rate=23.976
        )
        self.assertEqual(latent_count, 250)
        self.assertIn("round", ast.unparse(latent_count_method))

    def test_empty_latent_uses_generic_vae_wrapper_contract(self):
        module, zeros_calls, _ = _load_nodes_module()

        class FirstStageModel:
            latent_frequency_bins = 16

            @staticmethod
            def num_of_latents_from_frames(frames_number, frame_rate):
                self.assertEqual((frames_number, frame_rate), (97, 25.0))
                return 32

        generic_vae = types.SimpleNamespace(
            latent_channels=128,
            first_stage_model=FirstStageModel(),
        )
        output = module.LTXVEmptyLatentAudio.execute(97, 25.0, 2, generic_vae)

        self.assertEqual(zeros_calls, [((2, 128, 32, 16), "intermediate-device")])
        self.assertEqual(
            output.values,
            (
                {
                    "samples": {
                        "shape": (2, 128, 32, 16),
                        "device": "intermediate-device",
                    },
                    "type": "audio",
                },
            ),
        )

    def test_loader_and_encode_use_native_generic_vae(self):
        module, _, GenericVAE = _load_nodes_module()
        loaded = module.LTXVAudioVAELoader.execute("audio.safetensors").values[0]

        self.assertIsInstance(loaded, GenericVAE)
        self.assertTrue(loaded.validated)
        self.assertEqual(
            loaded.sd["replacements"],
            {"audio_vae.": "autoencoder.", "vocoder.": "vocoder."},
        )
        self.assertTrue(loaded.sd["filter_keys"])

        _VAEEncodeAudio.calls.clear()
        encoded = module.LTXVAudioVAEEncode.execute("audio-input", loaded)
        self.assertEqual(_VAEEncodeAudio.calls, [(loaded, "audio-input")])
        self.assertEqual(encoded.values, ({"samples": "encoded"},))

    def test_decode_reads_output_rate_from_first_stage_model(self):
        module, _, _ = _load_nodes_module()
        decoded = _AudioTensor()
        generic_vae = types.SimpleNamespace(
            first_stage_model=types.SimpleNamespace(output_sample_rate=48000),
            decode=lambda _latent: decoded,
        )

        output = module.LTXVAudioVAEDecode.execute(
            {"samples": _LatentTensor()}, generic_vae
        )

        self.assertEqual(decoded.moves, [(-1, 1)])
        self.assertEqual(decoded.device, "test-device")
        self.assertEqual(
            output.values,
            ({"waveform": decoded, "sample_rate": 48000},),
        )

    def test_ltx_audio_vae_keeps_input_and_output_rates_distinct(self):
        tree = ast.parse(SD_PATH.read_text())
        ltx_branch = next(
            node
            for node in ast.walk(tree)
            if isinstance(node, ast.If)
            and "vocoder.resblocks.0.convs1.0.weight" in ast.unparse(node.test)
        )
        assignments = {
            ast.unparse(node.targets[0]): ast.unparse(node.value)
            for node in ltx_branch.body
            if isinstance(node, ast.Assign)
            and len(node.targets) == 1
            and isinstance(node.targets[0], ast.Attribute)
        }

        self.assertNotIn("self.audio_sample_rate", assignments)
        self.assertEqual(
            assignments["self.audio_sample_rate_output"],
            "self.first_stage_model.output_sample_rate",
        )
        self.assertTrue(
            any(
                isinstance(node, ast.Assign)
                and any(
                    ast.unparse(target) == "self.audio_sample_rate"
                    for target in node.targets
                )
                and ast.unparse(node.value) == "44100"
                for node in ast.walk(tree)
            )
        )

    def test_reference_audio_uses_native_vae_waveform_contract(self):
        tree = ast.parse(LT_NODES_PATH.read_text())
        reference_audio_class = next(
            node
            for node in tree.body
            if isinstance(node, ast.ClassDef) and node.name == "LTXVReferenceAudio"
        )
        execute = next(
            node
            for node in reference_audio_class.body
            if isinstance(node, ast.FunctionDef) and node.name == "execute"
        )
        source = ast.unparse(execute)

        self.assertIn("getattr(audio_vae, 'audio_sample_rate', 44100)", source)
        self.assertIn("torchaudio.functional.resample", source)
        self.assertIn("audio_vae.encode(waveform.movedim(1, -1))", source)
        self.assertNotIn("audio_vae.encode(reference_audio)", source)

        execute.decorator_list = []
        namespace = {}
        ast.fix_missing_locations(execute)

        class Waveform:
            def __init__(self, name):
                self.name = name
                self.moves = []

            def movedim(self, source, destination):
                self.moves.append((source, destination))
                return self

        source_waveform = Waveform("source")
        resampled_waveform = Waveform("resampled")
        resample_calls = []

        def resample(waveform, source_rate, target_rate):
            resample_calls.append((waveform, source_rate, target_rate))
            return resampled_waveform

        class RefTokens:
            def reshape(self, *shape):
                self.shape = shape
                return self

        class AudioLatents:
            shape = (1, 8, 32, 16)

            def permute(self, *dimensions):
                self.dimensions = dimensions
                return RefTokens()

        class GenericVAE:
            audio_sample_rate = 16000

            def __init__(self):
                self.encoded = []

            def encode(self, waveform):
                self.encoded.append(waveform)
                return AudioLatents()

        class Sampling:
            @staticmethod
            def percent_to_sigma(percent):
                return percent

        class Model:
            def __init__(self):
                self.post_cfg_function = None

            def clone(self):
                return self

            def get_model_object(self, name):
                if name != "model_sampling":
                    raise AssertionError(name)
                return Sampling()

            def set_model_sampler_post_cfg_function(self, function):
                self.post_cfg_function = function

        def conditioning_set_values(conditioning, values):
            return conditioning, values

        namespace.update(
            {
                "torchaudio": types.SimpleNamespace(
                    functional=types.SimpleNamespace(resample=resample)
                ),
                "node_helpers": types.SimpleNamespace(
                    conditioning_set_values=conditioning_set_values
                ),
                "comfy": types.SimpleNamespace(
                    samplers=types.SimpleNamespace(calc_cond_batch=lambda *args: args)
                ),
                "io": types.SimpleNamespace(NodeOutput=_NodeOutput),
            }
        )
        execute_module = ast.Module(body=[execute], type_ignores=[])
        exec(  # noqa: S102 - executes an isolated AST method under test
            compile(execute_module, str(LT_NODES_PATH), "exec"),
            namespace,
        )

        audio_vae = GenericVAE()
        model = Model()
        output = namespace["execute"](
            None,
            model,
            "positive",
            "negative",
            {"waveform": source_waveform, "sample_rate": 48000},
            audio_vae,
            0.0,
            0.0,
            1.0,
        )

        self.assertEqual(resample_calls, [(source_waveform, 48000, 16000)])
        self.assertEqual(resampled_waveform.moves, [(1, -1)])
        self.assertEqual(audio_vae.encoded, [resampled_waveform])
        self.assertIs(output.values[0], model)
        self.assertIsNotNone(model.post_cfg_function)


if __name__ == "__main__":
    unittest.main()
