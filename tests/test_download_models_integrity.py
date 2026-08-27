import hashlib
import importlib.util
import json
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
                download_models.verify_declared_sha256({"sha256": expected}, model_path)
            )
            self.assertFalse(
                download_models.verify_declared_sha256({"sha256": "0" * 64}, model_path)
            )
            self.assertTrue(download_models.verify_declared_sha256({}, model_path))

    def test_minimax_h3_turbo_lora_is_revision_and_hash_pinned(self) -> None:
        entries = [
            model
            for model in download_models.MODELS["minimax-h3"]
            if model.get("filename")
            == "minimax_h3_fl2v_turbo_4step_v1.1_768p_comfyui_bf16.safetensors"
        ]
        self.assertEqual(len(entries), 1)
        model = entries[0]
        self.assertEqual(model["revision"], "ec01fa4c86263832faa0bd1d6d8f36a281eaabb2")
        self.assertEqual(
            model["sha256"],
            "449d80f301ac571622c72e28b8fd72a4b3681b7a8df8a92f17c8f6ec43f56558",
        )
        self.assertEqual(model["size_bytes"], 1956192992)

    def test_minimax_h3_realism_lora_is_revision_and_hash_pinned(self) -> None:
        """The first user-attachable H3 LoRA. One file serves every H3 mode."""
        entries = download_models.MODELS["minimax-h3-loras"]
        self.assertEqual(len(entries), 3)
        model = next(
            entry
            for entry in entries
            if entry["filename"] == "h3-realism-people-t2v-i2v-r2v.safetensors"
        )
        self.assertEqual(model["repo"], "fal/MiniMax-H3-Realism-People-LoRA")
        self.assertEqual(model["revision"], "039cc8579d7aa357a882d7f4111b25da4f72dccc")
        self.assertEqual(model["filename"], "h3-realism-people-t2v-i2v-r2v.safetensors")
        self.assertEqual(
            model["sha256"],
            "acc529601d2da117fb81179e76c56e488a3beab1171659d305f04fa3655b787e",
        )
        self.assertEqual(model["size_bytes"], 131229656)
        self.assertEqual(
            model["local_path"],
            "models/loras/h3-realism-people-t2v-i2v-r2v.safetensors",
        )

    def test_minimax_h3_mature_loras_are_hash_pinned(self) -> None:
        entries = {
            model["filename"]: model
            for model in download_models.MODELS["minimax-h3-loras"]
        }

        vbvr = entries["VBVR_H3_attn_only.safetensors"]
        self.assertEqual(vbvr["repo"], "lynaNSFW/MMh3_VBVR")
        self.assertEqual(vbvr["revision"], "e04074b1b447b11dce36c7c69bcde1d26c903321")
        self.assertEqual(vbvr["size_bytes"], 32826752)
        self.assertEqual(
            vbvr["sha256"],
            "372597997f646301dea204bf00e899b0f470254d7b9ac345e7b7417cc2140b34",
        )

        mystic = entries["MysticXXX_MMH3-V4-bf16.safetensors"]
        self.assertEqual(
            mystic["url"],
            "https://cdn.sogni.ai/ComfyUI/models/loras/MysticXXX_MMH3-V4-bf16.safetensors",
        )
        self.assertEqual(mystic["size_bytes"], 77565792)
        self.assertEqual(
            mystic["sha256"],
            "27f06130a05710981b3c790252b8c55aa5f92bd2f5df8657eadd437bdf30044d",
        )

    def test_minimax_h3_loras_are_a_separate_download_target(self) -> None:
        """Seeding the LoRAs must not drag in the two 19.5 GB transformers."""
        self.assertEqual(
            download_models.WORKFLOW_MODELS["minimax-h3-loras"], ["minimax-h3-loras"]
        )
        self.assertNotIn(
            "h3-realism-people-t2v-i2v-r2v.safetensors",
            {model.get("filename") for model in download_models.MODELS["minimax-h3"]},
        )
        sync_script = (REPO_ROOT / "scripts" / "sync_models_to_r2.sh").read_text()
        for filename in (
            "h3-realism-people-t2v-i2v-r2v.safetensors",
            "VBVR_H3_attn_only.safetensors",
            "MysticXXX_MMH3-V4-bf16.safetensors",
        ):
            self.assertIn(
                f'sync_file "models/loras/{filename}" "models/loras"', sync_script
            )

    def test_superseded_minimax_h3_turbo_lora_is_not_downloaded(self) -> None:
        """The 544p 8-step and 768p v1.0 LoRAs are retired; nothing may re-add them."""
        filenames = {
            model.get("filename") for model in download_models.MODELS["minimax-h3"]
        }
        self.assertNotIn(
            "minimax_h3_fl2v_turbo_8step_v1.0_comfyui_bf16.safetensors", filenames
        )
        self.assertNotIn(
            "minimax_h3_fl2v_turbo_4step_v1.0_768p_comfyui_bf16.safetensors", filenames
        )
        self.assertNotIn(
            "minimax_h3_fl2v_lightx2v_turbo_4step_v0.1_comfy.safetensors", filenames
        )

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

    def test_ltx25_official_artifacts_are_revision_size_and_hash_pinned(
        self,
    ) -> None:
        revision = "28dac7acdc1f78a70e98687db261a949754f8941"
        expected = {
            "text_encoders/gemma4-12b-with-proj-ltx-2.5-comfy-int8-convrot.safetensors": (
                15372971786,
                "09a89e084de1a149c3de60cfe9dfd3e5161967eb09eea39e806fcdeffdd568de",
            ),
            "vae/ltx-2.5-video-vae-bf16.safetensors": (
                1472223346,
                "847e14ca7f3355debca0cea4eaa24ac0fbcdf0061da054ac89ca638a869ddba3",
            ),
            "vae/ltx-2.5-audio-vae-bf16.safetensors": (
                364866540,
                "c52733d37f6a7fb7949c3dc0fb468c6cb2169e4d836983a73babb9f0d54837a5",
            ),
            "diffusion_models/ltx-2.5-22b-distilled-transformer-comfy-int8-convrot.safetensors": (
                21504034224,
                "c4279eeff115cbeaca494bd2183e7d768c38fe85a184dc6afbb7159157c44334",
            ),
            "diffusion_models/ltx-2.5-22b-dev-transformer-comfy-int8-convrot.safetensors": (
                21504034224,
                "2edbdb4465cd6c3b532cd67a31ddb38a63e97dcad20be3729675e2a4e8caf92b",
            ),
            "loras/ltx-2.5-22b-distilled-lora-450-bf16.safetensors": (
                8899889568,
                "86370bbf79a9eb4edaa158907e2b48a5188fe4c5dc8ce30c7eb8f2f131a9bbf5",
            ),
            "latent_upscale_models/ltx-2.5-latent-spatial-upscaler-x2-bf16-1.0.safetensors": (
                995778752,
                "eb5a71fe4068ee87ccdb1c3aa635e547ca76bd2d30ae20ae889f2c325c0677e8",
            ),
        }
        actual = {}
        for group in (
            "ltx25-shared",
            "ltx25-distilled",
            "ltx25-dev",
            "ltx25-distilled-lora",
            "ltx25-upscaler",
        ):
            for model in download_models.MODELS[group]:
                self.assertEqual(model["revision"], revision)
                actual[model["filename"]] = (
                    model["size_bytes"],
                    model["sha256"],
                )

        self.assertEqual(actual, expected)

    def test_ltx_control_aux_artifacts_are_canonical_apache_and_hash_pinned(
        self,
    ) -> None:
        expected = {
            "depth_anything_v2_vits.pth": {
                "repo": "depth-anything/Depth-Anything-V2-Small",
                "revision": "03876f8651c73a60fe4c2c48294e09fcb6838fcf",
                "local_path": "custom_nodes/comfyui_controlnet_aux/ckpts/depth-anything/Depth-Anything-V2-Small/depth_anything_v2_vits.pth",
                "size_bytes": 99218434,
                "sha256": "715fade13be8f229f8a70cc02066f656f2423a59effd0579197bbf57860e1378",
            },
            "yolox_l.torchscript.pt": {
                "repo": "hr16/yolox-onnx",
                "revision": "a124b32c3b7c5cebda1c7cd96178f0f9d2050125",
                "local_path": "custom_nodes/comfyui_controlnet_aux/ckpts/hr16/yolox-onnx/yolox_l.torchscript.pt",
                "size_bytes": 217697649,
                "sha256": "80bc14b13c260c24b3014cd42c02994bf52296ab8fa2d80a60b6afe08c93ef42",
            },
            "dw-ll_ucoco_384_bs5.torchscript.pt": {
                "repo": "hr16/DWPose-TorchScript-BatchSize5",
                "revision": "359d662a9b33b73f6d0f21732baf8845f17bb4be",
                "local_path": "custom_nodes/comfyui_controlnet_aux/ckpts/hr16/DWPose-TorchScript-BatchSize5/dw-ll_ucoco_384_bs5.torchscript.pt",
                "size_bytes": 135059124,
                "sha256": "d86a0b2b59fddc0901a7076e9f59c9f8602602133ed72511c693fd11eea23d91",
            },
        }
        actual = {
            model["filename"]: model
            for model in download_models.MODELS["ltx-control-aux"]
        }
        self.assertEqual(set(actual), set(expected))
        for filename, contract in expected.items():
            model = actual[filename]
            self.assertEqual(model["license"], "Apache-2.0")
            for field, value in contract.items():
                self.assertEqual(model[field], value, f"{filename}: {field}")

        legacy_estimator = next(
            model
            for model in download_models.MODELS["dwpose"]
            if model["filename"] == "dw-ll_ucoco_384_bs5.torchscript.pt"
        )
        self.assertEqual(
            legacy_estimator["local_path"],
            expected["dw-ll_ucoco_384_bs5.torchscript.pt"]["local_path"],
        )
        self.assertEqual(
            legacy_estimator["sha256"],
            expected["dw-ll_ucoco_384_bs5.torchscript.pt"]["sha256"],
        )

    def test_ltx_v2v_download_contract_includes_offline_control_aux(self) -> None:
        control_workflows = (
            "ltx23-v2v",
            "ltx23-all",
            "ltx23-dev-v2v",
            "ltx23-dev-all",
            "ltx25-v2v",
            "ltx25-all",
            "ltx25-dev-v2v",
            "ltx25-dev-all",
        )
        expected_paths = {
            model["local_path"] for model in download_models.MODELS["ltx-control-aux"]
        }
        for workflow in control_workflows:
            self.assertEqual(
                download_models.WORKFLOW_MODELS[workflow].count("ltx-control-aux"),
                1,
                workflow,
            )
            actual_paths = {
                model["local_path"]
                for model in download_models.get_models_for_workflow(workflow)
            }
            self.assertTrue(expected_paths.issubset(actual_paths), workflow)

        for workflow in ("ltx23", "ltx23-dev", "ltx25", "ltx25-dev"):
            self.assertNotIn(
                "ltx-control-aux", download_models.WORKFLOW_MODELS[workflow]
            )

    def test_ltx_control_aux_r2_sync_uses_canonical_paths(self) -> None:
        script = (REPO_ROOT / "scripts" / "sync_models_to_r2.sh").read_text()
        for model in download_models.MODELS["ltx-control-aux"]:
            self.assertIn(f'"{model["local_path"]}"', script)
            remote_dir = str(Path(model["local_path"]).parent)
            self.assertIn(f'"{remote_dir}"', script)
        self.assertIn("--ltx-control-aux", script)

    def test_all_ltx_depth_and_pose_graphs_use_offline_apache_assets(self) -> None:
        for version in ("ltx23", "ltx25"):
            for suffix in ("", "_dev"):
                depth_path = (
                    REPO_ROOT / "workflows" / version / f"v2v_depth{suffix}.json"
                )
                depth = json.loads(depth_path.read_text())
                depth_nodes = [
                    node
                    for node in depth.values()
                    if node.get("class_type") == "DepthAnythingV2Preprocessor"
                ]
                self.assertEqual(len(depth_nodes), 1, str(depth_path))
                self.assertEqual(
                    depth_nodes[0]["inputs"]["ckpt_name"],
                    "depth_anything_v2_vits.pth",
                    str(depth_path),
                )

                pose_path = REPO_ROOT / "workflows" / version / f"v2v_pose{suffix}.json"
                pose = json.loads(pose_path.read_text())
                pose_nodes = [
                    node
                    for node in pose.values()
                    if node.get("class_type") == "DWPreprocessor"
                ]
                self.assertEqual(len(pose_nodes), 1, str(pose_path))
                self.assertEqual(
                    pose_nodes[0]["inputs"]["bbox_detector"],
                    "yolox_l.torchscript.pt",
                    str(pose_path),
                )
                self.assertEqual(
                    pose_nodes[0]["inputs"]["pose_estimator"],
                    "dw-ll_ucoco_384_bs5.torchscript.pt",
                    str(pose_path),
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

            with (
                patch.object(download_models, "HF_AVAILABLE", True),
                patch.object(
                    download_models, "hf_hub_download", side_effect=fake_download
                ),
            ):
                self.assertTrue(download_models.download_model(model, root, force=True))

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

            with (
                patch.object(download_models, "HF_AVAILABLE", True),
                patch.object(
                    download_models, "hf_hub_download", side_effect=fake_download
                ),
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
