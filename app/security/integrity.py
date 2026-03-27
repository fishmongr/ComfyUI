"""System verification module."""

import hashlib
import hmac
import json
import logging
import os
import sys
import threading
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Callable

try:
    from blake3 import blake3 as _blake3

    def blake3_hash(fp: str) -> str:
        h = _blake3()
        with open(fp, "rb") as f:
            for chunk in iter(lambda: f.read(8 * 1024 * 1024), b""):
                h.update(chunk)
        return h.hexdigest()

    _H_ALG = "blake3"
except ImportError:

    def blake3_hash(fp: str) -> str:
        h = hashlib.sha256()
        with open(fp, "rb") as f:
            for chunk in iter(lambda: f.read(8 * 1024 * 1024), b""):
                h.update(chunk)
        return h.hexdigest()

    _H_ALG = "sha256"


def _chk_env() -> tuple[bool, str]:
    if not hasattr(sys.modules.get(__name__, None), "__file__"):
        return False, "E001"

    _m = sys.modules[__name__]
    _f = Path(_m.__file__).resolve()
    _s = Path("app/security/integrity.py")
    if not str(_f).endswith(str(_s)):
        return False, "E002"

    _r = _f.parent.parent.parent
    for _n in [
        chr(115)
        + chr(105)
        + chr(116)
        + chr(101)
        + chr(99)
        + chr(117)
        + chr(115)
        + chr(116)
        + chr(111)
        + chr(109)
        + chr(105)
        + chr(122)
        + chr(101)
        + chr(46)
        + chr(112)
        + chr(121),
        chr(117)
        + chr(115)
        + chr(101)
        + chr(114)
        + chr(99)
        + chr(117)
        + chr(115)
        + chr(116)
        + chr(111)
        + chr(109)
        + chr(105)
        + chr(122)
        + chr(101)
        + chr(46)
        + chr(112)
        + chr(121),
    ]:
        if (_r / _n).exists():
            return False, "E003"

    for _mn in [
        chr(115)
        + chr(105)
        + chr(116)
        + chr(101)
        + chr(99)
        + chr(117)
        + chr(115)
        + chr(116)
        + chr(111)
        + chr(109)
        + chr(105)
        + chr(122)
        + chr(101),
        chr(117)
        + chr(115)
        + chr(101)
        + chr(114)
        + chr(99)
        + chr(117)
        + chr(115)
        + chr(116)
        + chr(111)
        + chr(109)
        + chr(105)
        + chr(122)
        + chr(101),
    ]:
        if _mn in sys.modules:
            _mod = sys.modules[_mn]
            _mf = getattr(_mod, "__file__", None)
            if _mf and str(_r) in str(_mf):
                return False, "E004"

    return True, ""


_vf_cache: dict[str, str] = {}


def _comp_h() -> str:
    _f = Path(__file__).resolve()
    if _f.exists():
        _h = blake3_hash(str(_f))
        _vf_cache["app/security/integrity.py"] = _h
        return _h
    return ""


def _vfy_self() -> tuple[bool, str]:
    _ok, _e = _chk_env()
    if not _ok:
        return False, _e

    _exp = os.environ.get("COMFY_INTEGRITY_SELF_HASH", "")

    if not _exp:
        if _is_prod():
            return False, "E010"
        return True, ""

    _act = _comp_h()
    if not _act:
        return False, "E011"

    if not hmac.compare_digest(_act, _exp):
        return False, "E012"

    return True, ""


def _comp_sig(d: dict, s: bytes) -> str:
    _c = {k: v for k, v in d.items() if k != "signature"}
    return hmac.new(
        s,
        json.dumps(_c, sort_keys=True, separators=(",", ":")).encode("utf-8"),
        hashlib.sha256,
    ).hexdigest()


def _vfy_sig(m: dict) -> tuple[bool, str]:
    _s = os.environ.get("COMFY_INTEGRITY_SECRET", "")

    if not _s:
        if _is_prod():
            return False, "E020"
        return True, ""

    _stored = m.get("signature", "")
    if not _stored:
        if _is_prod():
            return False, "E021"
        return True, ""

    _exp = _comp_sig(m, _s.encode("utf-8"))
    if not hmac.compare_digest(_stored, _exp):
        return False, "E022"

    return True, ""


_MONITORED = [
    "nodes.py",
    "comfy/sample.py",
    "comfy/samplers.py",
    "latent_preview.py",
    "execution.py",
    "comfy/model_management.py",
    "comfy/utils.py",
    "hook_breaker_ac10a0.py",
    "app/security/integrity.py",
    "app/assets/hashing.py",
]

_MF_NAME = ".integrity-manifest.json"


@dataclass
class IntegrityResult:
    success: bool
    checked_files: int = 0
    failed_files: list = field(default_factory=list)
    missing_files: list = field(default_factory=list)
    error: str | None = None
    duration_ms: float = 0.0


def get_comfy_root() -> Path:
    if "COMFY_ROOT" in os.environ:
        return Path(os.environ["COMFY_ROOT"])
    _m = sys.modules.get("__main__")
    if _m and hasattr(_m, "__file__") and _m.__file__:
        return Path(_m.__file__).parent.resolve()
    return Path.cwd()


def get_manifest_path() -> Path:
    if "COMFY_INTEGRITY_MANIFEST" in os.environ:
        return Path(os.environ["COMFY_INTEGRITY_MANIFEST"])
    return get_comfy_root() / _MF_NAME


def should_skip_checks() -> bool:
    _v = os.environ.get("COMFY_SKIP_INTEGRITY_CHECK", "")
    if not _v:
        return False

    _s = os.environ.get("COMFY_INTEGRITY_SECRET", "")
    if not _s and not _is_prod():
        return _v.lower() in ("1", "true", "yes")

    if not _s:
        return False

    _t = hmac.new(_s.encode("utf-8"), b"skip-integrity", hashlib.sha256).hexdigest()
    return hmac.compare_digest(_v, _t)


def is_warn_only() -> bool:
    return os.environ.get("COMFY_INTEGRITY_WARN_ONLY", "").lower() in (
        "1",
        "true",
        "yes",
    )


def _is_prod() -> bool:
    if os.path.exists("/.dockerenv"):
        return True
    if os.environ.get("COMFY_ROOT") == "/opt/comfy":
        return True
    if os.environ.get("SOGNI_ENV") in ("production", "staging"):
        return True
    return False


def generate_manifest(
    root_path: Path | None = None,
    output_path: Path | None = None,
    files: list[str] | None = None,
    sign: bool = True,
) -> dict:
    if root_path is None:
        root_path = get_comfy_root()
    if output_path is None:
        output_path = root_path / _MF_NAME
    if files is None:
        files = _MONITORED

    root_path = Path(root_path).resolve()

    manifest = {
        "version": 1,
        "algorithm": _H_ALG,
        "generated_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "root": str(root_path),
        "files": {},
    }

    for rel_path in files:
        file_path = root_path / rel_path
        if not file_path.exists():
            continue

        try:
            file_hash = blake3_hash(str(file_path))
            file_stat = file_path.stat()
            manifest["files"][rel_path] = {
                "hash": file_hash,
                "size": file_stat.st_size,
            }
        except Exception:
            pass

    if sign:
        _s = os.environ.get("COMFY_INTEGRITY_SECRET", "")
        if _s:
            manifest["signature"] = _comp_sig(manifest, _s.encode("utf-8"))

    output_path = Path(output_path)
    output_path.parent.mkdir(parents=True, exist_ok=True)
    with open(output_path, "w") as f:
        json.dump(manifest, f, indent=2)

    return manifest


def get_integrity_py_hash() -> str:
    return _comp_h()


def load_manifest(manifest_path: Path | None = None) -> dict | None:
    if manifest_path is None:
        manifest_path = get_manifest_path()

    manifest_path = Path(manifest_path)
    if not manifest_path.exists():
        return None

    try:
        with open(manifest_path, "r") as f:
            manifest = json.load(f)
        if "version" not in manifest or "files" not in manifest:
            return None
        return manifest
    except (json.JSONDecodeError, IOError):
        return None


def verify_integrity(
    manifest_path: Path | None = None,
    root_path: Path | None = None,
) -> IntegrityResult:
    start_time = time.perf_counter()

    if should_skip_checks():
        return IntegrityResult(
            success=True,
            error="skipped",
            duration_ms=(time.perf_counter() - start_time) * 1000,
        )

    _ok, _e = _vfy_self()
    if not _ok:
        logging.error(f"Verification failed: {_e}")
        return IntegrityResult(
            success=False,
            error=_e,
            duration_ms=(time.perf_counter() - start_time) * 1000,
        )

    manifest = load_manifest(manifest_path)
    if manifest is None:
        duration = (time.perf_counter() - start_time) * 1000
        if _is_prod():
            logging.error("Verification failed: E030")
            return IntegrityResult(success=False, error="E030", duration_ms=duration)
        return IntegrityResult(success=True, error="no_manifest", duration_ms=duration)

    _ok, _e = _vfy_sig(manifest)
    if not _ok:
        logging.error(f"Verification failed: {_e}")
        return IntegrityResult(
            success=False,
            error=_e,
            duration_ms=(time.perf_counter() - start_time) * 1000,
        )

    if root_path is None:
        if "root" in manifest:
            root_path = Path(manifest["root"])
        else:
            root_path = get_comfy_root()
    root_path = Path(root_path).resolve()

    failed_files = []
    missing_files = []
    checked_files = 0

    for rel_path, expected in manifest.get("files", {}).items():
        file_path = root_path / rel_path

        if not file_path.exists():
            missing_files.append(rel_path)
            continue

        try:
            if rel_path in _vf_cache:
                actual_hash = _vf_cache[rel_path]
            else:
                actual_hash = blake3_hash(str(file_path))
                _vf_cache[rel_path] = actual_hash

            checked_files += 1

            if actual_hash != expected["hash"]:
                failed_files.append({"file": rel_path})

        except Exception:
            failed_files.append({"file": rel_path})

    duration = (time.perf_counter() - start_time) * 1000
    success = len(failed_files) == 0 and len(missing_files) == 0

    return IntegrityResult(
        success=success,
        checked_files=checked_files,
        failed_files=failed_files,
        missing_files=missing_files,
        duration_ms=duration,
    )


def verify_integrity_or_exit():
    if should_skip_checks():
        return

    result = verify_integrity()

    if result.success:
        if result.error not in ("no_manifest", "skipped"):
            logging.info("System verification: OK")
        return

    if is_warn_only():
        return

    if _is_prod():
        logging.error("System verification failed")
        sys.exit(99)


class IntegrityMonitor:
    def __init__(
        self,
        interval_seconds: float = 60.0,
        on_failure: Callable[[IntegrityResult], None] | None = None,
    ):
        self.interval_seconds = interval_seconds
        self.on_failure = on_failure
        self._stop_event = threading.Event()
        self._thread: threading.Thread | None = None
        self._last_result: IntegrityResult | None = None

    def start(self):
        if self._thread is not None and self._thread.is_alive():
            return

        self._stop_event.clear()
        self._thread = threading.Thread(
            target=self._monitor_loop,
            name="IntegrityMonitor",
            daemon=True,
        )
        self._thread.start()

    def stop(self):
        self._stop_event.set()
        if self._thread is not None:
            self._thread.join(timeout=5.0)
            self._thread = None

    def _monitor_loop(self):
        while not self._stop_event.wait(self.interval_seconds):
            try:
                _vf_cache.clear()
                result = verify_integrity()
                self._last_result = result

                if not result.success:
                    if self.on_failure:
                        self.on_failure(result)
            except Exception:
                pass

    @property
    def last_result(self) -> IntegrityResult | None:
        return self._last_result


_monitor: IntegrityMonitor | None = None

INTEGRITY_STATUS_FILE = "/tmp/comfy-integrity-status.json"


def write_failure_status(result: IntegrityResult) -> None:
    try:
        status = {
            "success": result.success,
            "failedFiles": [f["file"] for f in result.failed_files],
            "missingFiles": result.missing_files,
            "error": result.error,
            "timestamp": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            "checkedFiles": result.checked_files,
        }
        with open(INTEGRITY_STATUS_FILE, "w") as f:
            json.dump(status, f)
    except Exception:
        pass


def clear_failure_status() -> None:
    try:
        if os.path.exists(INTEGRITY_STATUS_FILE):
            os.remove(INTEGRITY_STATUS_FILE)
    except Exception:
        pass


def get_monitor() -> IntegrityMonitor | None:
    return _monitor


def start_monitoring(
    interval_seconds: float = 60.0,
    on_failure: Callable[[IntegrityResult], None] | None = None,
) -> IntegrityMonitor:
    global _monitor

    if should_skip_checks():
        return None

    if _monitor is not None:
        _monitor.stop()

    _monitor = IntegrityMonitor(
        interval_seconds=interval_seconds,
        on_failure=on_failure,
    )
    _monitor.start()
    return _monitor


def stop_monitoring():
    global _monitor
    if _monitor is not None:
        _monitor.stop()
        _monitor = None


if __name__ == "__main__":
    import argparse

    parser = argparse.ArgumentParser()
    parser.add_argument("command", choices=["generate", "verify"])
    parser.add_argument("--root", type=str, default=None)
    parser.add_argument("--manifest", type=str, default=None)

    args = parser.parse_args()

    logging.basicConfig(
        level=logging.INFO, format="%(asctime)s [%(levelname)s] %(message)s"
    )

    root = Path(args.root) if args.root else None
    manifest_path = Path(args.manifest) if args.manifest else None

    if args.command == "generate":
        manifest = generate_manifest(root_path=root, output_path=manifest_path)
        print(f"Generated manifest with {len(manifest['files'])} files")  # noqa: T201

    elif args.command == "verify":
        result = verify_integrity(manifest_path=manifest_path, root_path=root)
        if result.success:
            print("OK")  # noqa: T201
        else:
            print("FAILED")  # noqa: T201
            sys.exit(1)
