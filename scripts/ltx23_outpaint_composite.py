#!/usr/bin/env python3
"""
Composite the original source frames back over the kept region of an LTX-2.3
outpaint render, so the kept region is pixel-faithful and only the generated
margins are new.

WHY: the IC-LoRA outpaint guide does NOT lock the output latent — the kept
region is reconstructed/drifts. The official Lightricks workflow solves this
the same way (it composites the source back via LTXVLaplacianPyramidBlend).
This is the ffmpeg equivalent (linear-alpha feather on the seam edges only).
It is also the spec for the worker post-process step.

Geometry mirrors the generation's ImageResizeKJv2 contain-fit + crop_position,
scaled to the decoded output dimensions. Feathers ONLY the seam edges (the
sides bordering a generated margin), never the frame edges. Clamps output to
the GENERATED frame count (never runs past the generated clip).

usage:
  ltx23_outpaint_composite.py <raw_render> <source_video> <out_w> <out_h> \
                              <crop_position> <out_path> [feather_px=60]
  crop_position: center | top | bottom | left | right  (must match generation)
"""

import sys
import subprocess


def probe(path):
    out = (
        subprocess.run(
            [
                "ffprobe",
                "-v",
                "error",
                "-select_streams",
                "v:0",
                "-show_entries",
                "stream=width,height,nb_frames",
                "-of",
                "csv=p=0",
                path,
            ],
            capture_output=True,
            text=True,
        )
        .stdout.strip()
        .split(",")
    )
    return int(out[0]), int(out[1]), int(out[2])


def main():
    raw, src, ow, oh, pos, out = sys.argv[1:7]
    feather = int(sys.argv[7]) if len(sys.argv) > 7 else 60
    ow, oh = int(ow), int(oh)

    sw, sh, sn = probe(src)
    _, _, rn = probe(raw)  # generated (dest) frame count
    n = min(sn, rn)  # never run past the generated clip

    scale = min(ow / sw, oh / sh)  # contain-fit (matches keep_proportion=pad)
    kw, kh = round(sw * scale), round(sh * scale)
    x = 0 if pos == "left" else (ow - kw if pos == "right" else (ow - kw) // 2)
    y = 0 if pos == "top" else (oh - kh if pos == "bottom" else (oh - kh) // 2)

    # feather only edges that border a generated margin (not frame edges)
    fl = feather if x > 0 else 0
    fr = feather if x + kw < ow else 0
    ft = feather if y > 0 else 0
    fb = feather if y + kh < oh else 0
    terms = []
    if fl:
        terms.append(f"clip(X/{fl}\\,0\\,1)")
    if fr:
        terms.append(f"clip(({kw}-X)/{fr}\\,0\\,1)")
    if ft:
        terms.append(f"clip(Y/{ft}\\,0\\,1)")
    if fb:
        terms.append(f"clip(({kh}-Y)/{fb}\\,0\\,1)")
    ramp = "*".join(terms) if terms else "1"

    fc = (
        f"[1:v]scale={kw}:{kh},format=rgba,"
        f"geq=r=r(X\\,Y):g=g(X\\,Y):b=b(X\\,Y):a=255*{ramp}[s];"
        f"[0:v][s]overlay={x}:{y}[o]"
    )
    cmd = [
        "ffmpeg",
        "-y",
        "-hide_banner",
        "-loglevel",
        "error",
        "-i",
        raw,
        "-i",
        src,
        "-filter_complex",
        fc,
        "-map",
        "[o]",
        "-map",
        "0:a?",
        "-frames:v",
        str(n),
        "-c:v",
        "libx264",
        "-pix_fmt",
        "yuv420p",
        "-c:a",
        "aac",
        out,
    ]
    print(
        f"src {sw}x{sh}x{sn} raw_frames={rn} out_frames={n} -> "
        f"kept {kw}x{kh} @ ({x},{y}) feather L{fl} R{fr} T{ft} B{fb}"
    )
    subprocess.run(cmd, check=True)
    print("wrote", out)


if __name__ == "__main__":
    main()
