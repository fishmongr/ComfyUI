import hashlib
import tempfile
import unittest
from pathlib import Path

from scripts.generate_remote_integrity_hash import (
    discover_custom_node_python_files,
    generate_combined_hash,
    generate_custom_nodes_hash,
    generate_registration_command,
)


def _expected_hash(root: Path, files: list[str]) -> str:
    hashes = {
        relative_path: hashlib.sha256((root / relative_path).read_bytes()).hexdigest()
        for relative_path in files
    }
    combined = "".join(hashes[path] for path in sorted(hashes))
    return hashlib.sha256(combined.encode()).hexdigest()


class RemoteIntegrityHashTests(unittest.TestCase):
    def test_combined_hash_is_stable_and_path_sorted(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            files = ["z-last.py", "nested/a-first.py", "middle.js"]
            for index, relative_path in enumerate(files):
                path = root / relative_path
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_bytes(f"content-{index}".encode())

            expected = _expected_hash(root, files)
            self.assertEqual(generate_combined_hash(root, files), expected)
            self.assertEqual(generate_combined_hash(root, reversed(files)), expected)

    def test_combined_hash_fails_when_an_input_is_missing(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            with self.assertRaisesRegex(
                FileNotFoundError,
                "Required verification input not found: missing.py",
            ):
                generate_combined_hash(Path(directory), ["missing.py"])

    def test_custom_node_hash_covers_paths_and_contents(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            custom_nodes = root / "custom_nodes"
            (custom_nodes / "ComfyUI-LTXVideo").mkdir(parents=True)
            (custom_nodes / "Comfyui_TTP_Toolset").mkdir(parents=True)
            (custom_nodes / "ComfyUI-LTXVideo" / "__init__.py").write_text("ltx")
            (custom_nodes / "Comfyui_TTP_Toolset" / "__init__.py").write_text("ttp")
            (custom_nodes / "websocket_image_save.py").write_text("save")

            first_hash = generate_custom_nodes_hash(root)
            self.assertEqual(
                first_hash,
                "c9a77da037f77f7f7db4267c3c75d989bb19bd069622cea5978efabf94b5f0ca",
            )
            (custom_nodes / "ComfyUI-LTXVideo" / "__init__.py").write_text("changed")
            self.assertNotEqual(generate_custom_nodes_hash(root), first_hash)

            (custom_nodes / "ComfyUI-LTXVideo" / "__init__.py").write_text("ltx")
            (custom_nodes / "ComfyUI-LTXVideo" / "new.py").write_text("added")
            self.assertNotEqual(generate_custom_nodes_hash(root), first_hash)

    def test_custom_node_discovery_matches_runtime_scan_rules(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            custom_nodes = root / "custom_nodes"
            (custom_nodes / "allowed").mkdir(parents=True)
            (custom_nodes / ".hidden").mkdir(parents=True)
            (custom_nodes / "allowed" / "__pycache__").mkdir(parents=True)
            (custom_nodes / "allowed" / "node.py").write_text("allowed")
            (custom_nodes / ".hidden" / "node.py").write_text("hidden")
            (custom_nodes / "allowed" / "__pycache__" / "node.py").write_text("cache")

            self.assertEqual(
                discover_custom_node_python_files(root), ("allowed/node.py",)
            )

    def test_registration_command_contains_both_versioned_fingerprints(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            for relative_path in (
                "worker/dist/worker.js",
                "nodes.py",
                "comfy/sample.py",
                "comfy/samplers.py",
                "latent_preview.py",
                "execution.py",
                "comfy/model_management.py",
                "comfy/utils.py",
                "hook_breaker_ac10a0.py",
                "app/security/integrity.py",
                "app/assets/services/hashing.py",
                "custom_nodes/example.py",
            ):
                path = root / relative_path
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text(relative_path)

            command = generate_registration_command(root, "1.0.158")
            parts = command.split()
            self.assertEqual(parts[:2], ["HSET", "sogni.variables"])
            self.assertEqual(parts[2], "comfy-worker-1.0.158")
            self.assertRegex(parts[3], r"^[0-9a-f]{64}$")
            self.assertEqual(parts[4], "comfy-worker-1.0.158:custom-nodes")
            self.assertRegex(parts[5], r"^[0-9a-f]{64}$")

            with self.assertRaisesRegex(ValueError, "Invalid worker version"):
                generate_registration_command(root, "1.0.158;FLUSHALL")

    def test_docker_build_uses_generated_atomic_registration_command(self) -> None:
        dockerfile = (
            Path(__file__).parent.parent / "Dockerfile.wan-worker"
        ).read_text()
        self.assertIn(
            'generate_remote_integrity_hash.py --registration-command --version "$VERSION"',
            dockerfile,
        )
        self.assertNotIn(
            'echo "HSET sogni.variables comfy-worker-${VERSION}', dockerfile
        )

    def test_worker_has_no_local_integrity_gate(self) -> None:
        root = Path(__file__).parent.parent
        runtime_files = (
            root / "Dockerfile.wan-worker",
            root / "main.py",
            root / "scripts/wan_worker_boot.sh",
            root / "worker/src/main/index.ts",
            root / "worker/src/sogni/client.ts",
        )
        forbidden_markers = (
            "COMFY_INTEGRITY_SELF_HASH",
            "COMFY_INTEGRITY_SECRET",
            ".integrity-manifest.json",
            "pythonIntegrityFailure",
        )

        for path in runtime_files:
            content = path.read_text()
            for marker in forbidden_markers:
                self.assertNotIn(marker, content, f"{marker} found in {path}")

        self.assertFalse((root / "worker/src/services/integrityChecker.ts").exists())
        self.assertFalse((root / "worker/src/services/integrityWatcher.ts").exists())
        self.assertEqual(
            (root / "app/security/integrity.py").read_text(),
            '"""Marker included in the externally verified worker release fingerprint."""\n',
        )


if __name__ == "__main__":
    unittest.main()
