"""
Code Integrity Verification Module

Protects against tampering with critical Python files that handle inference
execution, particularly the sampling pipeline which determines compute costs.

This module provides:
1. Build-time manifest generation (via generate_manifest())
2. Startup verification (via verify_integrity())
3. Periodic runtime verification (via IntegrityMonitor)

Environment Variables:
- COMFY_SKIP_INTEGRITY_CHECK: Set to "1" to skip all integrity checks (dev only)
- COMFY_INTEGRITY_WARN_ONLY: Set to "1" to log warnings instead of failing
- COMFY_INTEGRITY_MANIFEST: Override path to manifest file

The manifest file (.integrity-manifest.json) contains BLAKE3 hashes of critical
files and is generated at Docker build time.
"""

import json
import logging
import os
import sys
import threading
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Callable

# Import BLAKE3 hashing from existing infrastructure
# Fall back to hashlib if blake3 not available
try:
    from app.assets.hashing import blake3_hash
    HASH_ALGORITHM = "blake3"
except ImportError:
    import hashlib
    def blake3_hash(fp: str) -> str:
        """Fallback to SHA256 if BLAKE3 not available"""
        h = hashlib.sha256()
        with open(fp, "rb") as f:
            for chunk in iter(lambda: f.read(8 * 1024 * 1024), b""):
                h.update(chunk)
        return h.hexdigest()
    HASH_ALGORITHM = "sha256"


# Critical files that must be verified for integrity
# These are the files that handle sampling/inference - the attack vectors
CRITICAL_FILES = [
    # Core sampling pipeline - primary attack surface
    "nodes.py",                      # KSampler, KSamplerAdvanced, common_ksampler
    "comfy/sample.py",               # Core sample() function
    "comfy/samplers.py",             # KSampler class, sampling algorithms
    "latent_preview.py",             # Progress callback creation

    # Execution pipeline - secondary attack surface
    "execution.py",                  # Node execution orchestrator
    "comfy/model_management.py",     # Model loading, could be used for model swapping

    # Progress reporting - tertiary attack surface
    "comfy/utils.py",                # ProgressBar class

    # Hook prevention - prevents malicious custom nodes from hooking into the system
    "hook_breaker_ac10a0.py",        # Prevents custom node hooks
]

# Default manifest location (relative to COMFY_ROOT)
DEFAULT_MANIFEST_NAME = ".integrity-manifest.json"


@dataclass
class IntegrityResult:
    """Result of an integrity check"""
    success: bool
    checked_files: int = 0
    failed_files: list = field(default_factory=list)
    missing_files: list = field(default_factory=list)
    error: str | None = None
    duration_ms: float = 0.0


def get_comfy_root() -> Path:
    """Get the ComfyUI root directory"""
    # Try COMFY_ROOT env var first
    if "COMFY_ROOT" in os.environ:
        return Path(os.environ["COMFY_ROOT"])

    # Fall back to directory containing main.py
    main_module = sys.modules.get("__main__")
    if main_module and hasattr(main_module, "__file__") and main_module.__file__:
        return Path(main_module.__file__).parent.resolve()

    # Last resort: current working directory
    return Path.cwd()


def get_manifest_path() -> Path:
    """Get the path to the integrity manifest file"""
    if "COMFY_INTEGRITY_MANIFEST" in os.environ:
        return Path(os.environ["COMFY_INTEGRITY_MANIFEST"])
    return get_comfy_root() / DEFAULT_MANIFEST_NAME


def should_skip_checks() -> bool:
    """Check if integrity checks should be skipped"""
    return os.environ.get("COMFY_SKIP_INTEGRITY_CHECK", "").lower() in ("1", "true", "yes")


def is_warn_only() -> bool:
    """Check if integrity failures should only warn (not fail)"""
    return os.environ.get("COMFY_INTEGRITY_WARN_ONLY", "").lower() in ("1", "true", "yes")


def is_production() -> bool:
    """Check if running in production (Docker worker) environment"""
    # Check for Docker indicators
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
) -> dict:
    """
    Generate an integrity manifest for critical files.

    This should be called at Docker build time to create the manifest
    that will be used for runtime verification.

    Args:
        root_path: Root directory (defaults to COMFY_ROOT)
        output_path: Where to write the manifest (defaults to .integrity-manifest.json)
        files: List of files to include (defaults to CRITICAL_FILES)

    Returns:
        The manifest dictionary
    """
    if root_path is None:
        root_path = get_comfy_root()
    if output_path is None:
        output_path = root_path / DEFAULT_MANIFEST_NAME
    if files is None:
        files = CRITICAL_FILES

    root_path = Path(root_path).resolve()

    manifest = {
        "version": 1,
        "algorithm": HASH_ALGORITHM,
        "generated_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "root": str(root_path),
        "files": {},
    }

    for rel_path in files:
        file_path = root_path / rel_path
        if not file_path.exists():
            logging.warning(f"Manifest generation: file not found: {rel_path}")
            continue

        try:
            file_hash = blake3_hash(str(file_path))
            file_stat = file_path.stat()
            manifest["files"][rel_path] = {
                "hash": file_hash,
                "size": file_stat.st_size,
            }
        except Exception as e:
            logging.error(f"Manifest generation: failed to hash {rel_path}: {e}")

    # Write manifest
    output_path = Path(output_path)
    output_path.parent.mkdir(parents=True, exist_ok=True)
    with open(output_path, "w") as f:
        json.dump(manifest, f, indent=2)

    logging.info(f"Generated integrity manifest with {len(manifest['files'])} files at {output_path}")
    return manifest


def load_manifest(manifest_path: Path | None = None) -> dict | None:
    """
    Load the integrity manifest from disk.

    Returns None if manifest doesn't exist or is invalid.
    """
    if manifest_path is None:
        manifest_path = get_manifest_path()

    manifest_path = Path(manifest_path)
    if not manifest_path.exists():
        return None

    try:
        with open(manifest_path, "r") as f:
            manifest = json.load(f)

        # Validate manifest structure
        if "version" not in manifest or "files" not in manifest:
            logging.error("Invalid manifest: missing required fields")
            return None

        return manifest
    except (json.JSONDecodeError, IOError) as e:
        logging.error(f"Failed to load manifest: {e}")
        return None


def verify_integrity(
    manifest_path: Path | None = None,
    root_path: Path | None = None,
) -> IntegrityResult:
    """
    Verify the integrity of critical files against the manifest.

    Args:
        manifest_path: Path to the manifest file
        root_path: Root directory for resolving relative paths

    Returns:
        IntegrityResult with verification status
    """
    start_time = time.perf_counter()

    # Check if we should skip
    if should_skip_checks():
        logging.info("Integrity check skipped (COMFY_SKIP_INTEGRITY_CHECK=1)")
        return IntegrityResult(
            success=True,
            error="skipped",
            duration_ms=(time.perf_counter() - start_time) * 1000
        )

    # Load manifest
    manifest = load_manifest(manifest_path)
    if manifest is None:
        duration = (time.perf_counter() - start_time) * 1000

        # Missing manifest - warn but don't fail
        # NOTE: Once manifest generation is added to Docker build, this will become strict
        # For now, we allow startup to proceed but log a prominent warning
        if is_production():
            logging.warning("SECURITY: Integrity manifest not found - verification skipped")
            logging.warning("SECURITY: Add manifest generation to Docker build for full protection")

        return IntegrityResult(
            success=True,
            error="no_manifest",
            duration_ms=duration
        )

    # Determine root path
    if root_path is None:
        # Use manifest's recorded root if available, otherwise current root
        if "root" in manifest:
            root_path = Path(manifest["root"])
        else:
            root_path = get_comfy_root()
    root_path = Path(root_path).resolve()

    # Verify each file
    failed_files = []
    missing_files = []
    checked_files = 0

    for rel_path, expected in manifest.get("files", {}).items():
        file_path = root_path / rel_path

        if not file_path.exists():
            missing_files.append(rel_path)
            logging.error(f"Integrity check: MISSING - {rel_path}")
            continue

        try:
            actual_hash = blake3_hash(str(file_path))
            checked_files += 1

            if actual_hash != expected["hash"]:
                failed_files.append({
                    "file": rel_path,
                    "expected": expected["hash"][:16] + "...",
                    "actual": actual_hash[:16] + "...",
                })
                logging.error(f"Integrity check: FAILED - {rel_path} (hash mismatch)")
            else:
                logging.debug(f"Integrity check: OK - {rel_path}")

        except Exception as e:
            failed_files.append({
                "file": rel_path,
                "error": str(e),
            })
            logging.error(f"Integrity check: ERROR - {rel_path}: {e}")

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
    """
    Verify integrity and exit if verification fails (in production mode).

    This is the main entry point for startup verification.
    """
    if should_skip_checks():
        logging.info("Code integrity check: SKIPPED (COMFY_SKIP_INTEGRITY_CHECK=1)")
        return

    logging.info("Code integrity check: Starting verification...")
    result = verify_integrity()

    if result.success:
        if result.error == "no_manifest":
            if is_production():
                logging.warning("Code integrity check: SKIPPED (no manifest - add to Docker build)")
            else:
                logging.info("Code integrity check: SKIPPED (no manifest, development mode)")
        elif result.error == "skipped":
            logging.info("Code integrity check: SKIPPED")
        else:
            logging.info(
                f"Code integrity check: PASSED ({result.checked_files} files verified in {result.duration_ms:.1f}ms)"
            )
        return

    # Verification failed
    error_details = []
    if result.failed_files:
        error_details.append(f"Modified files: {[f['file'] for f in result.failed_files]}")
    if result.missing_files:
        error_details.append(f"Missing files: {result.missing_files}")
    if result.error:
        error_details.append(f"Error: {result.error}")

    error_msg = f"Code integrity check: FAILED - {'; '.join(error_details)}"

    if is_warn_only():
        logging.warning(error_msg)
        logging.warning("Continuing despite integrity failure (COMFY_INTEGRITY_WARN_ONLY=1)")
        return

    if is_production():
        logging.error(error_msg)
        logging.error("CRITICAL: Code tampering detected. Refusing to start.")
        logging.error("If this is a legitimate update, regenerate the integrity manifest.")
        sys.exit(99)  # Special exit code for integrity failure
    else:
        # Development mode - warn but continue
        logging.warning(error_msg)
        logging.warning("Continuing in development mode (set COMFY_SKIP_INTEGRITY_CHECK=1 to suppress)")


class IntegrityMonitor:
    """
    Background monitor for periodic integrity verification.

    This catches runtime modifications (e.g., via docker exec) that happen
    after the initial startup check.
    """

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
        """Start the background monitoring thread"""
        if self._thread is not None and self._thread.is_alive():
            return

        self._stop_event.clear()
        self._thread = threading.Thread(
            target=self._monitor_loop,
            name="IntegrityMonitor",
            daemon=True,
        )
        self._thread.start()
        logging.info(f"Integrity monitor started (interval: {self.interval_seconds}s)")

    def stop(self):
        """Stop the background monitoring thread"""
        self._stop_event.set()
        if self._thread is not None:
            self._thread.join(timeout=5.0)
            self._thread = None
        logging.info("Integrity monitor stopped")

    def _monitor_loop(self):
        """Background thread loop"""
        while not self._stop_event.wait(self.interval_seconds):
            try:
                result = verify_integrity()
                self._last_result = result

                if not result.success:
                    logging.error(
                        f"Periodic integrity check: FAILED - "
                        f"Modified: {[f['file'] for f in result.failed_files]}, "
                        f"Missing: {result.missing_files}"
                    )
                    if self.on_failure:
                        self.on_failure(result)
                else:
                    logging.debug(
                        f"Periodic integrity check: PASSED ({result.checked_files} files)"
                    )
            except Exception as e:
                logging.error(f"Periodic integrity check error: {e}")

    @property
    def last_result(self) -> IntegrityResult | None:
        """Get the result of the last integrity check"""
        return self._last_result


# Global monitor instance (started by main.py if in production)
_monitor: IntegrityMonitor | None = None

# Path for IPC with TypeScript worker
INTEGRITY_STATUS_FILE = "/tmp/comfy-integrity-status.json"


def write_failure_status(result: IntegrityResult) -> None:
    """
    Write integrity failure status to a file for IPC with TypeScript worker.
    The worker watches this file and reports failures to Sogni.
    """
    try:
        import json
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
        logging.debug(f"Wrote integrity status to {INTEGRITY_STATUS_FILE}")
    except Exception as e:
        logging.error(f"Failed to write integrity status file: {e}")


def clear_failure_status() -> None:
    """Clear the integrity failure status file"""
    try:
        if os.path.exists(INTEGRITY_STATUS_FILE):
            os.remove(INTEGRITY_STATUS_FILE)
    except Exception as e:
        logging.debug(f"Failed to clear integrity status file: {e}")


def get_monitor() -> IntegrityMonitor | None:
    """Get the global integrity monitor instance"""
    return _monitor


def start_monitoring(
    interval_seconds: float = 60.0,
    on_failure: Callable[[IntegrityResult], None] | None = None,
) -> IntegrityMonitor:
    """
    Start the global integrity monitor.

    Args:
        interval_seconds: How often to check (default 60s)
        on_failure: Callback when integrity check fails

    Returns:
        The monitor instance
    """
    global _monitor

    if should_skip_checks():
        logging.info("Integrity monitoring skipped (COMFY_SKIP_INTEGRITY_CHECK=1)")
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
    """Stop the global integrity monitor"""
    global _monitor
    if _monitor is not None:
        _monitor.stop()
        _monitor = None


# CLI support for manifest generation
if __name__ == "__main__":
    import argparse

    parser = argparse.ArgumentParser(description="Generate or verify integrity manifest")
    parser.add_argument(
        "command",
        choices=["generate", "verify"],
        help="Command to run"
    )
    parser.add_argument(
        "--root",
        type=str,
        default=None,
        help="Root directory (defaults to COMFY_ROOT or cwd)"
    )
    parser.add_argument(
        "--manifest",
        type=str,
        default=None,
        help="Manifest file path"
    )

    args = parser.parse_args()

    # Setup logging
    logging.basicConfig(
        level=logging.INFO,
        format="%(asctime)s [%(levelname)s] %(message)s"
    )

    root = Path(args.root) if args.root else None
    manifest_path = Path(args.manifest) if args.manifest else None

    if args.command == "generate":
        manifest = generate_manifest(root_path=root, output_path=manifest_path)
        print(f"Generated manifest with {len(manifest['files'])} files")
        for f in manifest["files"]:
            print(f"  {f}")

    elif args.command == "verify":
        result = verify_integrity(manifest_path=manifest_path, root_path=root)
        if result.success:
            print(f"Verification PASSED ({result.checked_files} files, {result.duration_ms:.1f}ms)")
        else:
            print(f"Verification FAILED")
            if result.failed_files:
                print(f"  Modified: {[f['file'] for f in result.failed_files]}")
            if result.missing_files:
                print(f"  Missing: {result.missing_files}")
            if result.error:
                print(f"  Error: {result.error}")
            sys.exit(1)
