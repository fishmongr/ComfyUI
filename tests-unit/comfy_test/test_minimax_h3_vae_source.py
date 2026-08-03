import ast
from pathlib import Path


REPO_ROOT = Path(__file__).resolve().parents[2]

CAST_CASES = (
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
