import ast
import unittest
from pathlib import Path


SD_PATH = Path(__file__).resolve().parents[1] / "comfy" / "sd.py"
SD1_CLIP_PATH = Path(__file__).resolve().parents[1] / "comfy" / "sd1_clip.py"


class ClipTextGenerateContractTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tree = ast.parse(SD_PATH.read_text(encoding="utf-8"))

    def test_clip_generate_forwards_presence_penalty(self):
        clip_class = next(
            node
            for node in self.tree.body
            if isinstance(node, ast.ClassDef) and node.name == "CLIP"
        )
        generate = next(
            node
            for node in clip_class.body
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef))
            and node.name == "generate"
        )

        argument_names = [argument.arg for argument in generate.args.args]
        self.assertIn("presence_penalty", argument_names)
        defaults = dict(
            zip(argument_names[-len(generate.args.defaults) :], generate.args.defaults)
        )
        self.assertEqual(ast.literal_eval(defaults["presence_penalty"]), 0.0)

        forwarded_calls = [
            node
            for node in ast.walk(generate)
            if isinstance(node, ast.Call)
            and isinstance(node.func, ast.Attribute)
            and node.func.attr == "generate"
        ]
        self.assertEqual(len(forwarded_calls), 1)
        forwarded = {
            keyword.arg: keyword.value
            for keyword in forwarded_calls[0].keywords
            if keyword.arg is not None
        }
        self.assertIn("presence_penalty", forwarded)
        self.assertIsInstance(forwarded["presence_penalty"], ast.Name)
        self.assertEqual(forwarded["presence_penalty"].id, "presence_penalty")

    def test_sd1_clip_wrapper_forwards_presence_penalty_to_gemma4(self):
        tree = ast.parse(SD1_CLIP_PATH.read_text(encoding="utf-8"))
        clip_class = next(
            node
            for node in tree.body
            if isinstance(node, ast.ClassDef) and node.name == "SD1ClipModel"
        )
        generate = next(
            node
            for node in clip_class.body
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef))
            and node.name == "generate"
        )

        argument_names = [argument.arg for argument in generate.args.args]
        self.assertIn("presence_penalty", argument_names)
        defaults = dict(
            zip(argument_names[-len(generate.args.defaults) :], generate.args.defaults)
        )
        self.assertEqual(ast.literal_eval(defaults["presence_penalty"]), 0.0)

        forwarded_calls = [
            node
            for node in ast.walk(generate)
            if isinstance(node, ast.Call)
            and isinstance(node.func, ast.Attribute)
            and node.func.attr == "generate"
        ]
        self.assertEqual(len(forwarded_calls), 1)
        forwarded = {
            keyword.arg: keyword.value
            for keyword in forwarded_calls[0].keywords
            if keyword.arg is not None
        }
        self.assertIn("presence_penalty", forwarded)
        self.assertIsInstance(forwarded["presence_penalty"], ast.Name)
        self.assertEqual(forwarded["presence_penalty"].id, "presence_penalty")


if __name__ == "__main__":
    unittest.main()
