import hashlib
import importlib.util
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch


REPO_ROOT = Path(__file__).resolve().parents[1]
SCRIPT_PATH = REPO_ROOT / "scripts" / "download_models.py"
SPEC = importlib.util.spec_from_file_location("download_models", SCRIPT_PATH)
assert SPEC is not None and SPEC.loader is not None
download_models = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(download_models)


class DownloadModelIntegrityTests(unittest.TestCase):
    def test_declared_sha256_is_enforced(self) -> None:
        payload = b"verified model fixture\n"
        expected = hashlib.sha256(payload).hexdigest()
        with tempfile.TemporaryDirectory() as temp_dir:
            model_path = Path(temp_dir) / "model.safetensors"
            model_path.write_bytes(payload)

            self.assertTrue(
                download_models.verify_declared_sha256(
                    {"sha256": expected}, model_path
                )
            )
            self.assertFalse(
                download_models.verify_declared_sha256(
                    {"sha256": "0" * 64}, model_path
                )
            )
            self.assertTrue(
                download_models.verify_declared_sha256({}, model_path)
            )

    def test_minimax_h3_turbo_lora_is_revision_and_hash_pinned(self) -> None:
        entries = [
            model
            for model in download_models.MODELS["minimax-h3"]
            if model.get("filename")
            == "loras/minimax_h3_fl2v_lightx2v_turbo_4step_v0.1_comfy.safetensors"
        ]
        self.assertEqual(len(entries), 1)
        model = entries[0]
        self.assertEqual(
            model["revision"], "37ae5cbe1d6f2243484812fc511f9fa427b12a30"
        )
        self.assertEqual(
            model["sha256"],
            "fc9b6500f0331fe925b004738baaa31bd34104741c8bf9334816f9ac3005c8c1",
        )
        self.assertEqual(model["size_bytes"], 1956171984)

    def test_qwen_image_edit_diffusion_metadata_matches_published_artifact(
        self,
    ) -> None:
        entries = [
            model
            for model in download_models.MODELS["qwen-image-edit-2511"]
            if model.get("filename")
            == "split_files/diffusion_models/qwen_image_edit_2511_fp8mixed.safetensors"
        ]
        self.assertEqual(len(entries), 1)
        model = entries[0]
        self.assertEqual(model["size_bytes"], 20533762817)
        self.assertEqual(
            model["sha256"],
            "c9fdc158e46d3b61ef75f21ae866ca2fe808bf4a53643120d1c1e87c19280a4e",
        )

    def test_force_redownload_is_verified_before_atomic_install(self) -> None:
        payload = b"fresh pinned model\n"
        expected = hashlib.sha256(payload).hexdigest()
        model = {
            "name": "fixture",
            "size": "tiny",
            "repo": "owner/repo",
            "revision": "a" * 40,
            "filename": "nested/model.safetensors",
            "local_path": "models/loras/model.safetensors",
            "sha256": expected,
        }

        calls = []

        def fake_download(**kwargs):
            calls.append(kwargs)
            downloaded = Path(kwargs["local_dir"]) / model["filename"]
            downloaded.parent.mkdir(parents=True, exist_ok=True)
            downloaded.write_bytes(payload)
            return str(downloaded)

        with tempfile.TemporaryDirectory() as temp_dir:
            root = Path(temp_dir)
            destination = root / model["local_path"]
            destination.parent.mkdir(parents=True)
            destination.write_bytes(b"stale bytes\n")

            with patch.object(download_models, "HF_AVAILABLE", True), patch.object(
                download_models, "hf_hub_download", side_effect=fake_download
            ):
                self.assertTrue(
                    download_models.download_model(model, root, force=True)
                )

            self.assertEqual(destination.read_bytes(), payload)
            self.assertEqual(len(calls), 1)
            self.assertTrue(calls[0]["force_download"])
            self.assertEqual(calls[0]["revision"], model["revision"])

    def test_bad_force_redownload_preserves_existing_destination(self) -> None:
        model = {
            "name": "fixture",
            "size": "tiny",
            "repo": "owner/repo",
            "revision": "b" * 40,
            "filename": "nested/model.safetensors",
            "local_path": "models/loras/model.safetensors",
            "sha256": hashlib.sha256(b"expected bytes\n").hexdigest(),
        }

        def fake_download(**kwargs):
            downloaded = Path(kwargs["local_dir"]) / model["filename"]
            downloaded.parent.mkdir(parents=True, exist_ok=True)
            downloaded.write_bytes(b"corrupt bytes\n")
            return str(downloaded)

        with tempfile.TemporaryDirectory() as temp_dir:
            root = Path(temp_dir)
            destination = root / model["local_path"]
            destination.parent.mkdir(parents=True)
            original = b"existing verified-or-recoverable bytes\n"
            destination.write_bytes(original)

            with patch.object(download_models, "HF_AVAILABLE", True), patch.object(
                download_models, "hf_hub_download", side_effect=fake_download
            ):
                self.assertFalse(
                    download_models.download_model(model, root, force=True)
                )

            self.assertEqual(destination.read_bytes(), original)
            self.assertEqual(
                list(destination.parent.glob(f".{destination.name}.*")), []
            )


if __name__ == "__main__":
    unittest.main()
