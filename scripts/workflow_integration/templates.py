"""
Model tier templates for different workflow types.

These templates define default parameter ranges for audio, video, and image
generation workflows in modelTiers.json.
"""

# Model tier templates by type
MODEL_TIER_TEMPLATES = {
    "audio": {
        "type": "audio",
        "benchmark": {
            "sec": 30,
            "secCN": 0,
            "secMaxPreviews": 0,
        },
        "steps": {
            "min": 20,
            "max": 100,
            "default": 50,
        },
        "guidance": {
            "min": 1.0,
            "max": 10.0,
            "decimals": 1,
            "default": 3.5,
        },
        "duration": {
            "min": 5,
            "max": 300,
            "default": 30,
        },
        "bpm": {
            "min": 40,
            "max": 240,
            "default": 120,
        },
        "sampleRate": {
            "allowed": [44100, 48000],
            "default": 44100,
        },
        "comfySampler": {
            "allowed": ["euler", "euler_ancestral", "dpmpp_2m"],
            "default": "euler",
        },
        "comfyScheduler": {
            "allowed": ["simple", "normal"],
            "default": "simple",
        },
    },
    "audio_turbo": {
        "type": "audio",
        "benchmark": {
            "sec": 15,
            "secCN": 0,
            "secMaxPreviews": 0,
        },
        "steps": {
            "min": 4,
            "max": 16,
            "default": 8,
        },
        "duration": {
            "min": 10,
            "max": 600,
            "default": 30,
        },
        "lyricsStrength": {
            "min": 0.0,
            "max": 10.0,
            "default": 1.0,
            "step": 0.1,
        },
        "sampleRate": {
            "allowed": [44100, 48000],
            "default": 44100,
        },
        "comfySampler": {
            "allowed": ["euler", "euler_ancestral"],
            "default": "euler",
        },
        "comfyScheduler": {
            "allowed": ["simple"],
            "default": "simple",
        },
    },
    "image": {
        "type": "image",
        "defaultSize": 1024,
        "benchmark": {
            "sec": 120,
            "secCN": 0,
            "secMaxPreviews": 0,
        },
        "steps": {
            "min": 10,
            "max": 100,
            "default": 30,
        },
        "guidance": {
            "min": 1.0,
            "max": 20.0,
            "decimals": 1,
            "default": 5.0,
        },
        "comfySampler": {
            "allowed": [
                "euler",
                "euler_ancestral",
                "dpmpp_2m",
                "dpmpp_2m_sde",
                "ddim",
                "uni_pc",
            ],
            "default": "euler",
        },
        "comfyScheduler": {
            "allowed": ["simple", "normal", "karras", "sgm_uniform", "beta"],
            "default": "simple",
        },
    },
    "image_turbo": {
        "type": "image",
        "defaultSize": 1024,
        "benchmark": {
            "sec": 69,
            "secCN": 0,
            "secMaxPreviews": 0,
        },
        "steps": {
            "min": 4,
            "max": 10,
            "default": 4,
        },
        "guidance": {
            "min": 0.6,
            "max": 1.6,
            "decimals": 1,
            "default": 1.0,
        },
        "comfySampler": {
            "allowed": [
                "res_multistep",
                "res_multistep_cfg_pp",
                "euler",
                "euler_ancestral",
                "dpmpp_2m",
            ],
            "default": "res_multistep",
        },
        "comfyScheduler": {
            "allowed": ["simple", "normal", "sgm_uniform", "beta"],
            "default": "simple",
        },
    },
    "video": {
        "type": "video",
        "benchmark": {
            "sec": 7614,
            "secCN": 0,
            "secMaxPreviews": 0,
        },
        "steps": {
            "min": 15,
            "max": 40,
            "default": 20,
        },
        "guidance": {
            "min": 1.5,
            "max": 8.0,
            "decimals": 2,
            "default": 4.0,
        },
        "width": {
            "min": 480,
            "max": 1920,
            "default": 640,
            "step": 16,
        },
        "height": {
            "min": 480,
            "max": 1920,
            "default": 640,
            "step": 16,
        },
        "frames": {
            "min": 17,
            "max": 257,
            "default": 81,
        },
        "fps": {
            "allowed": [16, 24, 32],
            "default": 16,
        },
        "comfySampler": {
            "allowed": [
                "euler",
                "euler_ancestral",
                "dpmpp_2m",
                "dpmpp_2m_sde",
                "dpmpp_3m_sde",
                "ddim",
                "uni_pc",
            ],
            "default": "euler",
        },
        "comfyScheduler": {
            "allowed": ["simple", "normal", "karras", "sgm_uniform", "beta"],
            "default": "simple",
        },
    },
    "video_distilled": {
        "type": "video",
        "benchmark": {
            "sec": 1971,
            "secCN": 0,
            "secMaxPreviews": 0,
        },
        "steps": {
            "min": 4,
            "max": 12,
            "default": 8,
        },
        "guidance": {
            "min": 0.7,
            "max": 2.0,
            "decimals": 2,
            "default": 1.0,
        },
        "width": {
            "min": 480,
            "max": 1920,
            "default": 640,
            "step": 16,
        },
        "height": {
            "min": 480,
            "max": 1920,
            "default": 640,
            "step": 16,
        },
        "frames": {
            "min": 17,
            "max": 257,
            "default": 81,
        },
        "fps": {
            "allowed": [16, 24, 32],
            "default": 16,
        },
        "comfySampler": {
            "allowed": [
                "euler",
                "euler_ancestral",
                "dpmpp_2m",
            ],
            "default": "euler",
        },
        "comfyScheduler": {
            "allowed": ["simple", "normal"],
            "default": "simple",
        },
    },
}


def get_template(model_type: str) -> dict:
    """
    Get a model tier template by type.

    Args:
        model_type: One of "audio", "audio_turbo", "image", "image_turbo",
                   "video", "video_distilled"

    Returns:
        Copy of the template dict
    """
    if model_type not in MODEL_TIER_TEMPLATES:
        raise ValueError(
            f"Unknown model type: {model_type}. "
            f"Available types: {list(MODEL_TIER_TEMPLATES.keys())}"
        )
    # Return a deep copy to avoid modifying the original
    import copy

    return copy.deepcopy(MODEL_TIER_TEMPLATES[model_type])


def customize_template(
    model_type: str,
    benchmark_sec: int | None = None,
    steps_default: int | None = None,
    steps_min: int | None = None,
    steps_max: int | None = None,
    guidance_default: float | None = None,
    guidance_min: float | None = None,
    guidance_max: float | None = None,
    **kwargs,
) -> dict:
    """
    Get a customized model tier template.

    Args:
        model_type: Base template type
        benchmark_sec: Override benchmark seconds
        steps_default: Override default steps
        steps_min: Override min steps
        steps_max: Override max steps
        guidance_default: Override default guidance
        guidance_min: Override min guidance
        guidance_max: Override max guidance
        **kwargs: Additional overrides (e.g., duration, bpm for audio)

    Returns:
        Customized template dict
    """
    template = get_template(model_type)

    if benchmark_sec is not None:
        template["benchmark"]["sec"] = benchmark_sec

    if steps_default is not None:
        template["steps"]["default"] = steps_default
    if steps_min is not None:
        template["steps"]["min"] = steps_min
    if steps_max is not None:
        template["steps"]["max"] = steps_max

    if guidance_default is not None:
        template["guidance"]["default"] = guidance_default
    if guidance_min is not None:
        template["guidance"]["min"] = guidance_min
    if guidance_max is not None:
        template["guidance"]["max"] = guidance_max

    # Apply additional overrides
    for key, value in kwargs.items():
        if key in template and isinstance(value, dict):
            template[key].update(value)
        else:
            template[key] = value

    return template
