"""Assemble the frames recorded by scripts/record-demo.mjs into docs/demo.gif.

Usage:
    python scripts/build-gif.py
    python scripts/build-gif.py --width 900 --colors 128 --skip 1

Requires Pillow (already available in the bundled Python environment).
"""

from __future__ import annotations

import argparse
import json
from pathlib import Path

from PIL import Image


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--frames-dir", default="docs/demo-frames")
    parser.add_argument("--output", default="docs/demo.gif")
    parser.add_argument("--width", type=int, default=960)
    parser.add_argument("--colors", type=int, default=128)
    parser.add_argument("--skip", type=int, default=1,
                        help="skip the first N frames (e.g. the initial empty chrome)")
    parser.add_argument("--max-delay-ms", type=int, default=800,
                        help="cap each frame's display time")
    args = parser.parse_args()

    root = Path(__file__).resolve().parent.parent
    frames_dir = (root / args.frames_dir).resolve()
    output = (root / args.output).resolve()
    meta = json.loads((frames_dir / "frames.json").read_text(encoding="utf-8"))

    all_frames = meta["frames"][args.skip:]
    if not all_frames:
        raise SystemExit("No frames to assemble")

    # A common crop removes the outer page margin, keeping header, tabs,
    # messages and composer. Coordinates are for the 1200x820 recording.
    crop = (60, 12, 1140, 808)

    images: list[Image.Image] = []
    delays: list[int] = []
    for index, frame in enumerate(all_frames):
        image = Image.open(root / frame["file"]).convert("RGB")
        image = image.crop(crop)
        height = round(image.height * args.width / image.width)
        image = image.resize((args.width, height), Image.Resampling.LANCZOS)
        images.append(image)

        if index + 1 < len(all_frames):
            delay = all_frames[index + 1]["offsetMs"] - frame["offsetMs"]
        else:
            delay = 150
        delays.append(max(40, min(args.max_delay_ms, int(round(delay)))))

    # Build a shared palette from the frames so gradient colours do not flicker
    # from one frame to the next. The palette is sampled from a few frames that
    # contain all UI accents (teal, amber, green, user bubble).
    sample_indices = {
        0,
        len(images) // 4,
        len(images) // 2,
        (len(images) * 3) // 4,
        len(images) - 1,
    }
    sample_width = 200
    sample_heights = []
    sample_images = []
    for index in sorted(sample_indices):
        frame = images[index]
        h = round(frame.height * sample_width / frame.width)
        sample_images.append(frame.resize((sample_width, h), Image.Resampling.BILINEAR))
        sample_heights.append(h)
    contact_sheet = Image.new("RGB", (sample_width, sum(sample_heights)))
    y = 0
    for frame, h in zip(sample_images, sample_heights):
        contact_sheet.paste(frame, (0, y))
        y += h
    palette_image = contact_sheet.quantize(
        colors=args.colors, method=Image.Quantize.MEDIANCUT
    )

    indexed = [
        frame.quantize(palette=palette_image, dither=Image.Dither.NONE)
        for frame in images
    ]

    output.parent.mkdir(parents=True, exist_ok=True)
    indexed[0].save(
        output,
        save_all=True,
        append_images=indexed[1:],
        duration=delays,
        loop=0,
        optimize=True,
        disposal=1,
    )

    total_ms = sum(delays)
    size_mb = output.stat().st_size / (1024 * 1024)
    print(
        f"Wrote {output} — {len(indexed)} frames, "
        f"{total_ms / 1000:.1f}s, {size_mb:.2f} MiB, "
        f"{args.width}px wide, {args.colors} colors"
    )


if __name__ == "__main__":
    main()
