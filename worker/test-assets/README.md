# Test Assets

Default test assets for testing all 5 Wan 2.2 workflows without requiring external files.

## Required Files

Copy or create these files in this directory:

- `placeholder.jpg` - Test image (portrait ~512x768)
- `placeholder.mp4` - Test video with a person (2-5 seconds, ~480x480, **must have audio track** for animate-move/animate-replace workflows)
- `placeholder.m4a` - Test audio clip (2-5 seconds)

## Quick Setup

Copy existing test assets from the input folder:

```bash
# From ComfyUI root directory:
cp input/sogni-photobooth-my-polar-bear-baby-raw.jpg worker/test-assets/placeholder.jpg
cp input/boy-you-should-know_832x1216_160f_10.0s_with_ref_s2v_20251126_112759_00001_.mp4 worker/test-assets/placeholder.mp4
cp input/boy-you-should-know.m4a worker/test-assets/placeholder.m4a
```

## Usage

The workflow builder will automatically use these defaults when no assets are provided:

| Workflow | Required Assets | Default Used |
|----------|-----------------|--------------|
| t2v | None | - |
| i2v | startImage or endImage | placeholder.jpg |
| s2v | audio, referenceImage | placeholder.m4a, placeholder.jpg |
| animate-move | characterImage, drivingVideo | placeholder.jpg, placeholder.mp4 |
| animate-replace | characterImage, sourceVideo | placeholder.jpg, placeholder.mp4 |

## Notes

- For git, consider using git-lfs for the binary files
- Keep files small to avoid bloating the repo (< 5MB each ideal)

