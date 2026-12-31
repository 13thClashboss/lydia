#!/usr/bin/env python3
"""Generate Lydia orb PWA icons (PNG) into public/icons/."""
import math
import os
from PIL import Image, ImageDraw, ImageFilter

OUT = os.path.join(os.path.dirname(__file__), "..", "public", "icons")
os.makedirs(OUT, exist_ok=True)
BG = (4, 7, 15)


def draw_orb(size, pad_ratio=0.08):
    img = Image.new("RGB", (size, size), BG)
    glow = Image.new("RGB", (size, size), BG)
    gd = ImageDraw.Draw(glow)
    c = size / 2
    r = size * (0.5 - pad_ratio)
    for i in range(24, 0, -1):
        rr = r * (1 + i * 0.035)
        alpha = int(10 + (24 - i) * 4)
        gd.ellipse([c - rr, c - rr, c + rr, c + rr], fill=(20, 60, 160))
    glow = glow.filter(ImageFilter.GaussianBlur(size * 0.04))
    img = Image.blend(img, glow, 0.85)
    d = ImageDraw.Draw(img, "RGBA")
    # orb body: radial-ish gradient rings
    steps = 60
    for i in range(steps, 0, -1):
        t = i / steps
        rr = r * t
        red = int(30 + 90 * (1 - t))
        green = int(90 + 110 * (1 - t))
        blue = int(220 + 35 * (1 - t))
        d.ellipse([c - rr, c - rr, c + rr, c + rr], fill=(red, green, blue, 255))
    # swirl arcs
    for k, (start, sweep, width_ratio, col) in enumerate([
        (200, 150, 0.030, (170, 220, 255, 200)),
        (20, 120, 0.022, (120, 190, 255, 170)),
        (300, 90, 0.018, (220, 240, 255, 160)),
    ]):
        rr = r * (0.82 - k * 0.16)
        w = max(2, int(size * width_ratio))
        d.arc([c - rr, c - rr * 0.92, c + rr, c + rr * 0.92],
              start=start, end=start + sweep, fill=col, width=w)
    # highlight
    hx, hy, hr = c - r * 0.34, c - r * 0.38, r * 0.20
    d.ellipse([hx - hr, hy - hr, hx + hr, hy + hr], fill=(255, 255, 255, 90))
    return img.filter(ImageFilter.GaussianBlur(size * 0.002))


for name, size, pad in [
    ("icon-192.png", 192, 0.08),
    ("icon-512.png", 512, 0.08),
    ("icon-maskable-512.png", 512, 0.20),
    ("apple-touch-icon.png", 180, 0.08),
]:
    draw_orb(size, pad).save(os.path.join(OUT, name))
    print("wrote", name)
