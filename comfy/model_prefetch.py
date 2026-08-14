"""Focused backport of upstream comfy/model_prefetch.py (783782d5..03fa4e48).

This fork predates the upstream block-prefetch / CUDA-graph core (the
cast_modules_with_vbar / resolve_cast_module_with_vbar split in ops.py and the
dynamic-vram unit grouping in model_patcher.py), so make_prefetch_queue always
returns None and prefetch_queue_pop degrades to executing `core` inline. This
is byte-for-byte the upstream fallback path taken when prefetch is unavailable
(NUM_STREAMS == 0), so model code keeps upstream call sites unchanged and a
future full backport only has to replace this file.
"""

PREFETCH_QUEUES = []


def cleanup_prefetch_queues():
    pass


def prefetch_queue_pop(
    queue, device, module, dtype=None, core=None, enable_graph=False, generator=None
):
    if queue is None:
        if core is not None:
            core()
        return


def make_prefetch_queue(queue, device, transformer_options):
    return None
