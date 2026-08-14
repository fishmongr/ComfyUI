import ast
import re
import types
import unittest
from pathlib import Path


REPO_ROOT = Path(__file__).resolve().parents[1]
DECODER_PATH = (
    REPO_ROOT / "comfy" / "ldm" / "lightricks" / "vae" / "na_diffusion_decoder.py"
)
MODEL_MANAGEMENT_PATH = REPO_ROOT / "comfy" / "model_management.py"
WORKER_DOCKERFILES = (
    REPO_ROOT / "Dockerfile.wan-worker",
    REPO_ROOT / "Dockerfile.wan-worker.cu13",
    REPO_ROOT / "Dockerfile.wan-worker.spark",
)
EXHAUSTIVE_LTX_DOCKERFILES = WORKER_DOCKERFILES[:2]


class LTXNADecoderLazyImportTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.tree = ast.parse(DECODER_PATH.read_text(encoding="utf-8"))

    def test_comfy_kitchen_is_not_imported_during_module_discovery(self) -> None:
        module_imports = [
            node
            for node in self.tree.body
            if isinstance(node, (ast.Import, ast.ImportFrom))
        ]
        imported_modules = {
            alias.name for node in module_imports for alias in node.names
        }
        self.assertNotIn("comfy_kitchen", imported_modules)

    def test_attention_forward_lazily_imports_and_uses_comfy_kitchen(self) -> None:
        attention = next(
            node
            for node in self.tree.body
            if isinstance(node, ast.ClassDef) and node.name == "NeighborhoodAttention3D"
        )
        forward = next(
            node
            for node in attention.body
            if isinstance(node, ast.FunctionDef) and node.name == "forward"
        )

        lazy_imports = [
            alias.name
            for node in ast.walk(forward)
            if isinstance(node, ast.Import)
            for alias in node.names
        ]
        self.assertEqual(lazy_imports.count("comfy_kitchen"), 1)

        kitchen_calls = {
            node.func.attr
            for node in ast.walk(forward)
            if isinstance(node, ast.Call)
            and isinstance(node.func, ast.Attribute)
            and isinstance(node.func.value, ast.Name)
            and node.func.value.id == "comfy_kitchen"
        }
        self.assertEqual(kitchen_calls, {"rms_rope_", "na3d"})

    def test_rope_inv_freqs_uses_cpu_for_fp64_and_restores_output_device(
        self,
    ) -> None:
        rope_inv_freqs = next(
            node
            for node in self.tree.body
            if isinstance(node, ast.FunctionDef) and node.name == "rope_inv_freqs"
        )
        namespace = {}
        calls = {"device": [], "arange": [], "tensor": [], "pow": [], "to": []}

        class FakeTensor:
            def __truediv__(self, _value):
                return self

            def __rtruediv__(self, _value):
                return self

            def to(self, *args, **kwargs):
                calls["to"].append((args, kwargs))
                return self

        cpu_device = object()

        def device(name):
            calls["device"].append(name)
            return cpu_device

        def arange(*args, **kwargs):
            calls["arange"].append((args, kwargs))
            return FakeTensor()

        def tensor(*args, **kwargs):
            calls["tensor"].append((args, kwargs))
            return FakeTensor()

        def pow_fn(*args, **kwargs):
            calls["pow"].append((args, kwargs))
            return FakeTensor()

        checked_devices = []
        torch = types.SimpleNamespace(
            float64="float64",
            float32="float32",
            device=device,
            arange=arange,
            tensor=tensor,
            pow=pow_fn,
        )
        comfy = types.SimpleNamespace(
            model_management=types.SimpleNamespace(
                supports_fp64=lambda requested_device: (
                    checked_devices.append(requested_device) or False
                )
            )
        )
        exec(  # noqa: S102 - executes an isolated AST function under test
            compile(
                ast.Module(body=[rope_inv_freqs], type_ignores=[]),
                str(DECODER_PATH),
                "exec",
            ),
            {"torch": torch, "comfy": comfy},
            namespace,
        )

        requested_device = object()
        namespace["rope_inv_freqs"](64, device=requested_device)

        self.assertEqual(checked_devices, [requested_device])
        self.assertEqual(calls["device"], ["cpu"])
        self.assertIs(calls["arange"][0][1]["device"], cpu_device)
        self.assertIs(calls["tensor"][0][1]["device"], cpu_device)
        self.assertEqual(
            calls["to"], [((), {"dtype": "float32", "device": requested_device})]
        )

    def test_model_management_exposes_official_fp64_device_contract(self) -> None:
        tree = ast.parse(MODEL_MANAGEMENT_PATH.read_text(encoding="utf-8"))
        supports_fp64 = next(
            node
            for node in tree.body
            if isinstance(node, ast.FunctionDef) and node.name == "supports_fp64"
        )
        source = ast.unparse(supports_fp64)

        self.assertIn("is_device_mps(device)", source)
        self.assertIn("is_intel_xpu()", source)
        self.assertIn("is_directml_enabled()", source)
        self.assertIn("is_ixuca()", source)
        return_values = [
            node.value.value
            for node in ast.walk(supports_fp64)
            if isinstance(node, ast.Return) and isinstance(node.value, ast.Constant)
        ]
        self.assertEqual(return_values.count(False), 4)
        self.assertEqual(return_values.count(True), 1)

    def test_gpu_less_build_layers_validate_metadata_without_importing_backend(
        self,
    ) -> None:
        direct_import = re.compile(r"^\s*import\s+comfy_kitchen\b", re.MULTILINE)
        for dockerfile in WORKER_DOCKERFILES:
            with self.subTest(dockerfile=dockerfile.name):
                source = dockerfile.read_text(encoding="utf-8")
                self.assertIsNone(direct_import.search(source))
                self.assertIn('"comfy-kitchen": "0.2.30"', source)

    def test_exhaustive_node_probes_anchor_core_utils_and_remain_fail_closed(
        self,
    ) -> None:
        for dockerfile in EXHAUSTIVE_LTX_DOCKERFILES:
            with self.subTest(dockerfile=dockerfile.name):
                source = dockerfile.read_text(encoding="utf-8")
                anchor = source.index("import utils.install_util")
                custom_node_init = source.index(
                    "asyncio.run(nodes.init_extra_nodes(init_custom_nodes=True, init_api_nodes=False))"
                )
                missing_guard = source.index("if missing:", custom_node_init)
                missing_failure = source.index(
                    'raise SystemExit(f"LTX-2.5 workflows reference unavailable nodes: {missing}")',
                    missing_guard,
                )

                self.assertLess(anchor, custom_node_init)
                self.assertLess(custom_node_init, missing_guard)
                self.assertLess(missing_guard, missing_failure)


if __name__ == "__main__":
    unittest.main()
