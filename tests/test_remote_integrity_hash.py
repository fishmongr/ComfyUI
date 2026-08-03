import hashlib
import tempfile
import unittest
from pathlib import Path

from scripts.generate_remote_integrity_hash import generate_combined_hash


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
