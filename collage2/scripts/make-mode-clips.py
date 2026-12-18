#!/usr/bin/env python3
"""Build four Y4M clips from fixtures/camera-src for mode coverage.

Why: the 120-frame fixture is a single centred take. It exercises only
"right" — there is no horizontal travel, no approach and no retreat.
The auto layout must still be proven end-to-end for all five coverage modes,
so this script re-frames the *same* 120 source frames:

  fixture   original framing (the canonical 120-frame run)
  center    nudged 27px left so the subject is centred
  pan       ±90 px sine travel         -> left / centre / right transitions
  far       small subject, pushed low  -> 远/偏下
  close     subject fills the frame    -> 近景占满

Every clip is 640x480 @ 15 fps, exactly like scripts/make-fake-camera.py, so
Chromium's --use-file-for-fake-video-capture consumes it the same way.

Usage:
  python3 scripts/make-mode-clips.py [--src fixtures/camera-src] [--out out]
"""

import argparse
import glob
import math
import os

import numpy as np
from PIL import Image

W, H, FPS = 640, 480, 15


def rgb_to_i420(rgb):
    h, w, _ = rgb.shape
    r = rgb[:, :, 0].astype(np.float32)
    g = rgb[:, :, 1].astype(np.float32)
    b = rgb[:, :, 2].astype(np.float32)
    y = 0.299 * r + 0.587 * g + 0.114 * b
    u = -0.169 * r - 0.331 * g + 0.5 * b + 128.0
    v = 0.5 * r - 0.419 * g - 0.081 * b + 128.0
    y = np.clip(y, 0, 255).astype(np.uint8)
    u = np.clip(u, 0, 255).astype(np.uint8).reshape(h // 2, 2, w // 2, 2).mean(axis=(1, 3))
    v = np.clip(v, 0, 255).astype(np.uint8).reshape(h // 2, 2, w // 2, 2).mean(axis=(1, 3))
    return y.tobytes() + u.astype(np.uint8).tobytes() + v.astype(np.uint8).tobytes()


def build(files, out, width, y_offset=0, pan=0, x_shift=0):
    total = max(1, len(files) - 1)
    with open(out, "wb") as fh:
        fh.write(f"YUV4MPEG2 W{W} H{H} F{FPS}:1 Ip A1:1 C420jpeg\n".encode())
        for idx, name in enumerate(files):
            im = Image.open(name).convert("RGB")
            image_h = round(im.height * width / im.width)
            im = im.resize((width, image_h), Image.BILINEAR)
            canvas = Image.new("RGB", (W, H), (14, 14, 18))
            # Sine, not linear: starts at centre, moves right, returns through
            # centre and moves left, so one 120-frame cycle covers all three
            # horizontal modes (and the transitions) regardless of which frame
            # happens to be the first segmented one.
            shift = int(pan * math.sin(2 * math.pi * idx / total)) if pan else 0
            x = (W - width) // 2 + shift + x_shift
            y = (H - image_h) // 2 + y_offset
            canvas.paste(im, (x, y))
            fh.write(b"FRAME\n")
            fh.write(rgb_to_i420(np.asarray(canvas)))
    print(f"wrote {out}: {len(files)} frames, width={width}, y_offset={y_offset}, pan={pan}")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--src", default=os.path.join(os.path.dirname(__file__), "..", "fixtures", "camera-src"))
    ap.add_argument("--out", default=os.path.join(os.path.dirname(__file__), "..", "out"))
    args = ap.parse_args()
    files = sorted(glob.glob(os.path.join(args.src, "*.jpg")))
    if not files:
        raise SystemExit(f"no source frames in {args.src}")
    os.makedirs(args.out, exist_ok=True)
    build(files, os.path.join(args.out, "mode-fixture.y4m"), 360)
    build(files, os.path.join(args.out, "mode-center.y4m"), 360, x_shift=-27)
    build(files, os.path.join(args.out, "mode-pan.y4m"), 360, pan=90)
    build(files, os.path.join(args.out, "mode-far.y4m"), 240, y_offset=120)
    build(files, os.path.join(args.out, "mode-close.y4m"), 560)


if __name__ == "__main__":
    main()
