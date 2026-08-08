import ast
from pathlib import Path


REPO_ROOT = Path(__file__).resolve().parents[2]

CAST_CASES = (
    (
        "comfy/ldm/minimax/audio_vae.py",
        "UpSample1d",
        "x",
        ("filter",),
    ),
    (
        "comfy/ldm/minimax/audio_vae.py",
        "LowPassFilter1d",
        "x",
        ("filter",),
    ),
    (
        "comfy/ldm/minimax/audio_vae.py",
        "Snake1d",
        "x",
        ("alpha",),
    ),
    (
        "comfy/ldm/minimax/audio_vae.py",
        "SnakeBeta",
        "x",
        ("alpha", "beta"),
    ),
    (
        "comfy/ldm/minimax/audio_vae.py",
        "CausalAttention",
        "x",
        ("q_bias", "zero_k_bias", "v_bias"),
    ),
    (
        "comfy/ldm/minimax/vae.py",
        "TransformerBlock",
        "x",
        ("scale1", "scale2"),
    ),
    (
        "comfy/ldm/minimax/vae.py",
        "ViT3DDecoder",
        "h",
        ("register_tokens",),
    ),
)


def _dotted_name(node: ast.AST) -> str | None:
    if isinstance(node, ast.Name):
        return node.id
    if isinstance(node, ast.Attribute):
        owner = _dotted_name(node.value)
        return f"{owner}.{node.attr}" if owner else node.attr
    return None


def _forward_method(relative_path: str, class_name: str) -> ast.FunctionDef:
    source_path = REPO_ROOT / relative_path
    module = ast.parse(source_path.read_text(), filename=str(source_path))
    classes = [
        node
        for node in module.body
        if isinstance(node, ast.ClassDef) and node.name == class_name
    ]
    assert len(classes) == 1, f"expected one {class_name} class in {relative_path}"

    methods = [
        node
        for node in classes[0].body
        if isinstance(node, ast.FunctionDef) and node.name == "forward"
    ]
    assert len(methods) == 1, f"expected one {class_name}.forward in {relative_path}"
    return methods[0]


def _is_cast_to_input(node: ast.AST, input_name: str) -> bool:
    return (
        isinstance(node, ast.Call)
        and _dotted_name(node.func) == "comfy.ops.cast_to_input"
        and len(node.args) >= 2
        and isinstance(node.args[1], ast.Name)
        and node.args[1].id == input_name
    )


def test_minimax_h3_vae_raw_parameters_are_cast_to_the_active_input() -> None:
    for relative_path, class_name, input_name, parameter_names in CAST_CASES:
        method = _forward_method(relative_path, class_name)
        parents = {
            child: parent
            for parent in ast.walk(method)
            for child in ast.iter_child_nodes(parent)
        }

        for parameter_name in parameter_names:
            uses = [
                node
                for node in ast.walk(method)
                if isinstance(node, ast.Attribute)
                and isinstance(node.value, ast.Name)
                and node.value.id == "self"
                and node.attr == parameter_name
            ]
            assert uses, f"expected {class_name}.forward to use self.{parameter_name}"

            for use in uses:
                ancestor = parents.get(use)
                while ancestor is not None and not _is_cast_to_input(
                    ancestor, input_name
                ):
                    ancestor = parents.get(ancestor)

                assert ancestor is not None, (
                    f"{class_name}.forward uses self.{parameter_name} without "
                    f"comfy.ops.cast_to_input(..., {input_name})"
                )


def _assigned_value(method: ast.FunctionDef, target_name: str) -> ast.AST:
    assignments = [
        node.value
        for node in ast.walk(method)
        if isinstance(node, ast.Assign)
        and any(
            isinstance(target, ast.Name) and target.id == target_name
            for target in node.targets
        )
    ]
    assert len(assignments) == 1, f"expected one assignment to {target_name}"
    return assignments[0]


def _loaded_names(node: ast.AST) -> set[str]:
    return {
        child.id
        for child in ast.walk(node)
        if isinstance(child, ast.Name) and isinstance(child.ctx, ast.Load)
    }


def test_minimax_h3_audio_carry_keeps_the_unscaled_source_across_wrappers() -> None:
    method = _forward_method("comfy/ldm/minimax/model.py", "MiniMaxH3Model")

    audio_src = _assigned_value(method, "audio_src")
    assert isinstance(audio_src, ast.Subscript)
    assert isinstance(audio_src.value, ast.Name) and audio_src.value.id == "x"

    carry = _assigned_value(method, "carry")
    assert {"sigma_a", "sigma_v", "audio_src"}.issubset(_loaded_names(carry))

    packed_x = _assigned_value(method, "x")
    assert {"audio_src", "carry"}.issubset(_loaded_names(packed_x))

    output_assignments = [
        node.value
        for node in ast.walk(method)
        if isinstance(node, ast.Assign)
        and any(
            isinstance(target, ast.Subscript)
            and isinstance(target.value, ast.Name)
            and target.value.id == "out"
            for target in node.targets
        )
    ]
    assert len(output_assignments) == 1
    output_names = _loaded_names(output_assignments[0])
    assert {"audio_src", "carry", "sigma_a", "out"}.issubset(output_names)
    assert "audio_x" not in output_names
