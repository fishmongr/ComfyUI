from pathlib import Path
import re
import unittest


REPO_ROOT = Path(__file__).resolve().parents[1]
DOCKERFILE = REPO_ROOT / "Dockerfile.wan-worker.cu13"
STANDARD_DOCKERFILE = REPO_ROOT / "Dockerfile.wan-worker"
BOOT_SCRIPT = REPO_ROOT / "scripts" / "wan_worker_boot.sh"


class TestStandardFlashAttentionBuildContract(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.source = STANDARD_DOCKERFILE.read_text(encoding="utf-8")

    def test_release_default_enables_hash_pinned_official_wheel(self):
        self.assertIn("ARG BUILD_FLASH_ATTN=1", self.source)
        self.assertIn("ARG FLASH_ATTN_VERSION=2.8.3", self.source)
        self.assertIn(
            "ARG FLASH_ATTN_WHEEL_SHA256="
            "cd1a45ebfc1731a13e55ad68e0c9ad92390ddfffba306f9222be67c6d5a805af",
            self.source,
        )
        self.assertIn(
            "github.com/Dao-AILab/flash-attention/releases/download/",
            self.source,
        )

    def test_wheel_is_verified_before_install(self):
        verification = (
            'echo "${FLASH_ATTN_WHEEL_SHA256}  /tmp/wheels/${WHEEL_NAME}" '
            "| sha256sum -c -"
        )
        installation = (
            "python -m pip install --no-cache-dir --no-deps --no-index "
            '"/tmp/wheels/${WHEEL_NAME}"'
        )
        self.assertIn(verification, self.source)
        self.assertIn(installation, self.source)
        self.assertLess(
            self.source.index(verification), self.source.index(installation)
        )


class TestCuda13FlashAttentionBuildContract(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.source = DOCKERFILE.read_text(encoding="utf-8")

    def test_release_default_enables_exact_hash_pinned_wheel(self):
        self.assertIn("ARG BUILD_FLASH_ATTN=1", self.source)
        self.assertIn("ARG FLASH_ATTN_VERSION=2.8.3", self.source)
        self.assertIn(
            "ARG FLASH_ATTN_WHEEL_NAME="
            "flash_attn-2.8.3+cu13torch2.11cxx11abiTRUE-cp312-cp312-linux_x86_64.whl",
            self.source,
        )
        self.assertIn(
            "ARG FLASH_ATTN_WHEEL_SHA256="
            "eea423825f3e12818b98b2078e2cb5ce6fe6b73d22612316d2a55fad4701938f",
            self.source,
        )
        self.assertIn(
            "github.com/adithyaxx/flash-attention/releases/download/v2.8.3/",
            self.source,
        )

    def test_wheel_is_verified_before_install_and_import(self):
        verification = (
            'echo "${FLASH_ATTN_WHEEL_SHA256}  '
            '/tmp/flash-wheels/${FLASH_ATTN_WHEEL_NAME}" | sha256sum -c -'
        )
        installation = "python -m pip install --no-cache-dir --no-deps --no-index"
        import_check = "import flash_attn; assert flash_attn.__version__"
        self.assertIn(verification, self.source)
        self.assertIn(installation, self.source)
        self.assertIn(import_check, self.source)
        self.assertLess(
            self.source.index(verification), self.source.index(installation)
        )
        self.assertLess(
            self.source.index(installation), self.source.index(import_check)
        )

    def test_failed_source_build_is_not_shipped(self):
        self.assertIn("source-build", self.source)
        self.assertIn("never fall back to compilation", self.source)
        for forbidden in (
            "FLASH_ATTENTION_FORCE_BUILD",
            "FLASH_ATTN_SDIST_SHA256",
            "flash-output",
            'pip wheel "/tmp/flash_attn',
        ):
            self.assertNotIn(forbidden, self.source)

    def test_ltx25_cu13_support_remains_with_flash_wheel(self):
        self.assertIn('comfy-kitchen": "0.2.30', self.source)
        self.assertIn(
            "ARG LTXVIDEO_COMMIT=ac4d99839020b983e956a8ab67ec38aec1b6e65a", self.source
        )
        self.assertIn("LTX-2.5 workflow node probe OK", self.source)


class TestCuda13AttentionBootContract(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.source = BOOT_SCRIPT.read_text(encoding="utf-8")

    def _case_body(self, label: str) -> str:
        match = re.search(
            rf"^    {re.escape(label)}\)\n(?P<body>.*?)(?=^      ;;$)",
            self.source,
            re.MULTILINE | re.DOTALL,
        )
        self.assertIsNotNone(match, f"missing boot case for {label}")
        return match.group("body")

    def test_rtx_5090_selects_sage_and_never_flash(self):
        detection = self._case_body('*5090*|*"rtx 50"*')
        self.assertIn('gpu_class="blackwell_consumer"', detection)
        policy = self._case_body("blackwell_consumer")
        self.assertIn("--use-sage-attention", policy)
        self.assertNotIn("--use-flash-attention", policy)

    def test_hopper_selects_flash_when_import_succeeds(self):
        detection = self._case_body("*h100*|*h200*")
        self.assertIn('gpu_class="hopper"', detection)
        policy = self._case_body("hopper")
        self.assertIn('if [ "$has_flash_attn" = true ]', policy)
        self.assertIn("--use-flash-attention", policy)
        self.assertIn("--use-pytorch-cross-attention", policy)

    def test_datacenter_blackwell_remains_sdpa(self):
        policy = self._case_body("blackwell_datacenter")
        self.assertIn("--use-pytorch-cross-attention", policy)
        self.assertNotIn("--use-flash-attention", policy)

    def test_sage_policy_requires_real_cuda_kernel_smoke(self):
        self.assertIn("from sageattention import sageattn", self.source)
        self.assertIn('torch.device("cuda")', self.source)
        self.assertIn("scaled_dot_product_attention(q, k, v)", self.source)
        self.assertIn("torch.nn.functional.cosine_similarity", self.source)
        self.assertIn("if cosine.item() < 0.98", self.source)
        self.assertIn("SageAttention CUDA kernel check: OK", self.source)


if __name__ == "__main__":
    unittest.main()
