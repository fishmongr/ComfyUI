import inspect

from comfy_extras.nodes_video import SaveVideo


def test_save_video_crf_preserves_existing_workflows():
    schema = SaveVideo.define_schema()
    crf = next(node_input for node_input in schema.inputs if node_input.id == "crf")

    assert crf.optional is True
    assert crf.default == 18
    assert inspect.signature(SaveVideo.execute).parameters["crf"].default is None
