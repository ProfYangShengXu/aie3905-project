#!/usr/bin/env python3
"""Build a deterministic Y4M clip for Chromium's fake camera.

Why a file instead of a webcam: the demo machine has no /dev/video*, and the
realtime check must be repeatable. Chromium's
`--use-file-for-fake-video-capture` consumes Y4M (I420), which is exactly what
this script writes.

Source frames are real footage (same fixture as the physics project), copied to
fixtures/camera-src/ so the check does not depend on another directory.

Usage:
  python3 scripts/make-fake-camera.py [--fps 15] [--out out/camera-demo.y4m]
"""
import argparse
import glob
import os

import numpy as np
from PIL import Image

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SRC = os.path.join(ROOT, "fixtures", "camera-src")


def rgb_to_i420(rgb):
    h, w, _ = rgb.shape
    r = rgb[:, :, 0].astype(np.float32)
    g = rgb[:, :, 1].astype(np.float32)
    b = rgb[:, :, 2].astype(np.float32)
    y = 0.299 * r + 0.587 * g + 0.114 * b
    u = -0.169 * r - 0.331 * g + 0.5 * b + 128.0
    v = 0.5 * r - 0.419 * g - 0.081 * b + 128.0
    y = np.clip(y, 0, 255).astype(np.uint8)
    # 4:2:0 — average 2x2 blocks before subsampling
    u = np.clip(u, 0, 255).astype(np.uint8).reshape(h // 2, 2, w // 2, 2).mean(axis=(1, 3))
    v = np.clip(v, 0, 255).astype(np.uint8).reshape(h // 2, 2, w // 2, 2).mean(axis=(1, 3))
    return y.tobytes() + u.astype(np.uint8).tobytes() + v.astype(np.uint8).tobytes()


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--fps", type=int, default=15)
    ap.add_argument("--pan", type=int, default=0, help="total horizontal travel in source px (0 = static)")
    ap.add_argument("--w", type=int, default=640)
    ap.add_argument("--h", type=int, default=480)
    ap.add_argument("--out", default=os.path.join(ROOT, "out", "camera-demo.y4m"))
    args = ap.parse_args()

    files = sorted(glob.glob(os.path.join(SRC, "*.jpg")))
    if not files:
        raise SystemExit(f"no source frames in {SRC}")
    os.makedirs(os.path.dirname(args.out), exist_ok=True)
    with open(args.out, "wb") as f:
        f.write(f"YUV4MPEG2 W{args.w} H{args.h} F{args.fps}:1 Ip A1:1 C420jpeg\n".encode())
        total = max(1, len(files) - 1)
        for idx, name in enumerate(files):
            # Real footage is 1280x534 with the person near the centre. Put the
            # whole frame, scaled down, in the middle of the fake 640x480 camera
            # frame. A tight crop makes the subject cover >65% of the portrait
            # canvas and the solver has no free space left (measured: 5/6 text
            # boxes forced to overlap), so the scale is deliberate.
            im = Image.open(name).convert("RGB")
            fw = 360
            fh = round(im.height * fw / im.width)
            im = im.resize((fw, fh), Image.BILINEAR)
            canvas = Image.new("RGB", (args.w, args.h), (14, 14, 18))
            shift = int(args.pan * (idx / total - 0.5) * 2) if args.pan else 0
            canvas.paste(im, ((args.w - fw) // 2 + shift, (args.h - fh) // 2))
            f.write(b"FRAME\n")
            f.write(rgb_to_i420(np.asarray(canvas)))
    print(f"wrote {args.out}: {len(files)} frames, {args.w}x{args.h} @ {args.fps}fps")


if __name__ == "__main__":
    main()
