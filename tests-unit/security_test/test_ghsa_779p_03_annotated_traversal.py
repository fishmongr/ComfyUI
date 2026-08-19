"""Security tests for GHSA-779p-m5rp-r4h4 — FIX #3.

Path traversal in folder_paths.get_annotated_filepath / exists_annotated_filepath,
plus the shared is_within_directory() containment helper.

These are pure-function tests (no running server). The input/output/temp
directories are pointed at tmp_path via the folder_paths setters, so a crafted
name containing `../`, an absolute path, or a symlink that escapes the base
directory must be rejected.

Reference: https://github.com/Comfy-Org/ComfyUI/security/advisories/GHSA-779p-m5rp-r4h4
"""

import os

import pytest

import folder_paths
from comfy.options import enable_args_parsing

enable_args_parsing()


@pytest.fixture
def sandbox(tmp_path):
    """Point folder_paths' input/output/temp dirs at a real temp sandbox.

    Yields the realpath'd base, input, output and temp directories. The original
    directory values are restored afterward so tests stay isolated.
    """
    base = os.path.realpath(str(tmp_path))
    input_dir = os.path.join(base, "input")
    output_dir = os.path.join(base, "output")
    temp_dir = os.path.join(base, "temp")
    for d in (input_dir, output_dir, temp_dir):
        os.makedirs(d, exist_ok=True)

    assets_dir = os.path.join(base, "downloads", "comfy-assets")
    test_assets_dir = os.path.join(base, "worker", "test-assets")
    for d in (assets_dir, test_assets_dir):
        os.makedirs(d, exist_ok=True)

    orig_input = folder_paths.get_input_directory()
    orig_output = folder_paths.get_output_directory()
    orig_temp = folder_paths.get_temp_directory()
    orig_assets = folder_paths.get_job_asset_directories()

    folder_paths.set_input_directory(input_dir)
    folder_paths.set_output_directory(output_dir)
    folder_paths.set_temp_directory(temp_dir)
    folder_paths.set_job_asset_directories([assets_dir, test_assets_dir])

    yield {
        "base": base,
        "input": input_dir,
        "output": output_dir,
        "temp": temp_dir,
        "assets": assets_dir,
        "test_assets": test_assets_dir,
    }

    folder_paths.set_input_directory(orig_input)
    folder_paths.set_output_directory(orig_output)
    folder_paths.set_temp_directory(orig_temp)
    folder_paths.set_job_asset_directories(orig_assets)


# ---------------------------------------------------------------------------
# is_within_directory() — the shared containment helper
# ---------------------------------------------------------------------------


def test_is_within_directory_legit_child(sandbox):
    base = sandbox["input"]
    child = os.path.join(base, "sub", "image.png")
    assert folder_paths.is_within_directory(base, child) is True


def test_is_within_directory_dotdot_escape(sandbox):
    base = sandbox["input"]
    escape = os.path.join(base, "..", "..", "etc", "passwd")
    assert folder_paths.is_within_directory(base, escape) is False


def test_is_within_directory_symlink_escape(sandbox):
    """A symlink created INSIDE base that points OUTSIDE base must not pass.

    This is the key new hardening: is_within_directory realpath()s both operands,
    so a symlink planted in the base directory can't be used to read files
    elsewhere. We create a real on-disk symlink and a real secret target to
    verify the check actually resolves the link.
    """
    base = sandbox["input"]

    # A directory living outside the base, holding a secret file.
    outside = os.path.join(sandbox["base"], "outside_secret_dir")
    os.makedirs(outside, exist_ok=True)
    secret = os.path.join(outside, "secret.txt")
    with open(secret, "w") as f:
        f.write("top secret")

    # Plant a symlink inside base that points at the outside directory.
    # symlink creation can require elevated privileges / Developer Mode on
    # Windows, so skip cleanly where it isn't available (same guard as the
    # sibling test in test_ghsa_779p_02_preview_traversal.py).
    link = os.path.join(base, "escape_link")
    try:
        os.symlink(outside, link)
    except (OSError, NotImplementedError):
        pytest.skip("symlinks not supported on this platform/filesystem")

    # Accessing the secret "through" the in-base symlink must be rejected.
    target_via_link = os.path.join(link, "secret.txt")
    assert folder_paths.is_within_directory(base, target_via_link) is False


# ---------------------------------------------------------------------------
# get_annotated_filepath()
# ---------------------------------------------------------------------------


def test_get_annotated_filepath_legit_name(sandbox):
    result = folder_paths.get_annotated_filepath("image.png")
    assert result == os.path.join(sandbox["input"], "image.png")
    assert folder_paths.is_within_directory(sandbox["input"], result)


def test_get_annotated_filepath_input_annotation(sandbox):
    result = folder_paths.get_annotated_filepath("image.png [input]")
    assert result == os.path.join(sandbox["input"], "image.png")


def test_get_annotated_filepath_output_annotation(sandbox):
    result = folder_paths.get_annotated_filepath("image.png [output]")
    assert result == os.path.join(sandbox["output"], "image.png")


def test_get_annotated_filepath_temp_annotation(sandbox):
    result = folder_paths.get_annotated_filepath("image.png [temp]")
    assert result == os.path.join(sandbox["temp"], "image.png")


def test_get_annotated_filepath_dotdot_raises(sandbox):
    with pytest.raises(ValueError):
        folder_paths.get_annotated_filepath("../etc/passwd")


def test_get_annotated_filepath_dotdot_with_annotation_raises(sandbox):
    with pytest.raises(ValueError):
        folder_paths.get_annotated_filepath("../../etc/passwd [output]")


def test_get_annotated_filepath_absolute_escape_raises(sandbox):
    with pytest.raises(ValueError):
        folder_paths.get_annotated_filepath("/etc/passwd")


# ---------------------------------------------------------------------------
# exists_annotated_filepath()
# ---------------------------------------------------------------------------


def test_exists_annotated_filepath_existing_legit_file(sandbox):
    real = os.path.join(sandbox["input"], "real.png")
    with open(real, "w") as f:
        f.write("data")
    assert folder_paths.exists_annotated_filepath("real.png") is True


def test_exists_annotated_filepath_traversal_returns_false(sandbox):
    """A traversal name must return False without raising and without probing
    outside the base directory (must never reach os.path.exists for the escape).
    """
    # /etc/passwd exists on POSIX; the function must still report False because
    # the resolved path escapes the input directory.
    assert (
        folder_paths.exists_annotated_filepath("../../../../../../etc/passwd") is False
    )


def test_exists_annotated_filepath_absolute_returns_false(sandbox):
    assert folder_paths.exists_annotated_filepath("/etc/passwd") is False


# ---------------------------------------------------------------------------
# Job assets — the distributed worker's absolute reference-media paths
#
# The worker downloads a prompt's reference media into the job-assets directory
# and injects the ABSOLUTE path into LoadImage/LoadVideo/LoadAudio. Containment
# must admit those while still rejecting everything else, or every asset-bearing
# job fails validation with "Invalid video file" (regression shipped in worker
# 1.0.173).
# ---------------------------------------------------------------------------


def _write_job_asset(sandbox, relative_name):
    path = os.path.join(sandbox["assets"], relative_name)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "wb") as handle:
        handle.write(b"asset")
    return path


def test_job_asset_absolute_path_exists(sandbox):
    path = _write_job_asset(sandbox, "JOB-1/referenceVideo1_h3ref.mp4")

    assert folder_paths.exists_annotated_filepath(path) is True
    assert folder_paths.get_annotated_filepath(path) == os.path.abspath(path)


def test_job_asset_missing_file_reports_absent_not_invalid(sandbox):
    missing = os.path.join(sandbox["assets"], "JOB-1", "never-downloaded.mp4")

    assert folder_paths.exists_annotated_filepath(missing) is False


def test_absolute_path_outside_job_assets_still_rejected(sandbox):
    outside = os.path.join(sandbox["base"], "elsewhere", "secret.mp4")
    os.makedirs(os.path.dirname(outside), exist_ok=True)
    with open(outside, "wb") as handle:
        handle.write(b"nope")

    assert folder_paths.exists_annotated_filepath(outside) is False
    assert folder_paths.exists_annotated_filepath("/etc/passwd") is False


def test_traversal_out_of_job_assets_rejected(sandbox):
    escape = os.path.join(sandbox["assets"], "..", "..", "etc", "passwd")

    assert folder_paths.exists_annotated_filepath(escape) is False
    with pytest.raises(ValueError):
        folder_paths.get_annotated_filepath(escape)


def test_symlink_out_of_job_assets_rejected(sandbox):
    outside = os.path.join(sandbox["base"], "outside.mp4")
    with open(outside, "wb") as handle:
        handle.write(b"nope")
    link = os.path.join(sandbox["assets"], "linked.mp4")
    os.symlink(outside, link)

    assert folder_paths.exists_annotated_filepath(link) is False


def test_annotated_names_are_not_treated_as_job_assets(sandbox):
    """An explicit [input]/[output]/[temp] annotation stays base-dir relative."""
    _write_job_asset(sandbox, "JOB-1/ref.png")
    absolute = os.path.join(sandbox["assets"], "JOB-1", "ref.png")

    # Annotated absolute names resolve under the annotation's base dir, where
    # the file does not exist — the job-assets shortcut must not hijack them.
    assert folder_paths.exists_annotated_filepath(absolute + " [input]") is False


def test_relative_names_are_unaffected(sandbox):
    with open(os.path.join(sandbox["input"], "real.png"), "wb") as handle:
        handle.write(b"png")

    assert folder_paths.exists_annotated_filepath("real.png") is True
    assert folder_paths.exists_annotated_filepath("../../../../etc/passwd") is False


def test_placeholder_test_asset_absolute_path_exists(sandbox):
    """Socket test jobs render against shipped placeholder media by absolute path."""
    placeholder = os.path.join(sandbox["test_assets"], "placeholder.jpg")
    with open(placeholder, "wb") as handle:
        handle.write(b"jpg")

    assert folder_paths.exists_annotated_filepath(placeholder) is True
    assert folder_paths.get_annotated_filepath(placeholder) == os.path.abspath(
        placeholder
    )
