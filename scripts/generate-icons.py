#!/usr/bin/env python3
"""Generate Lydia dotted Jarvis-orb PWA icons (PNG) into public/icons/.

A white, depth-shaded dot sphere over a polished black surface.
"""
import math
import os
from PIL import Image, ImageDraw, ImageFilter

OUT = os.path.join(os.path.dirname(__file__), "..", "public", "icons")
os.makedirs(OUT, exist_ok=True)
BG = (3, 3, 3)


def fibonacci_sphere(n):
    pts = []
    golden = math.pi * (3 - math.sqrt(5))
    for i in range(n):
        y = 1 - (i / (n - 1)) * 2
        r = math.sqrt(max(0.0, 1 - y * y))
        theta = golden * i
        pts.append((math.cos(theta) * r, y, math.sin(theta) * r))
    return pts


def draw_orb(size, pad_ratio=0.08):
    # Render at 2x for smooth dots, downscale at the end.
    ss = 2
    S = size * ss
    img = Image.new("RGB", (S, S), BG)
    c = S / 2
    R = S * (0.5 - pad_ratio)

    polish = ImageDraw.Draw(img)
    for y in range(S):
        shade = int(3 + 30 * math.exp(-((y / S - 0.07) / 0.19) ** 2))
        polish.line((0, y, S, y), fill=(shade,) * 3)
    polish.arc((-S, -S, S*1.3, S*.93), 20, 145, fill=(83,)*3, width=max(1,S//80))
    img = img.filter(ImageFilter.GaussianBlur(S*.015))

    # Rotate like the in-app orb (tilt on X, turn on Y) and paint
    # back-to-front so front dots sit on top.
    rot_x, rot_y = 0.35, 0.6
    cos_x, sin_x = math.cos(rot_x), math.sin(rot_x)
    cos_y, sin_y = math.cos(rot_y), math.sin(rot_y)
    projected = []
    for (x, y, z) in fibonacci_sphere(480):
        x1 = x * cos_y + z * sin_y
        z1 = -x * sin_y + z * cos_y
        y1 = y * cos_x - z1 * sin_x
        z2 = y * sin_x + z1 * cos_x
        projected.append((z2, x1, y1))
    projected.sort(key=lambda p: p[0])  # back first

    dots = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    d = ImageDraw.Draw(dots)
    for (z, x, y) in projected:
        depth = (z + 1) / 2  # 0 back .. 1 front
        px, py = c + x * R, c + y * R
        dot_r = max(1.0, S * 0.006 * (0.45 + depth * 1.15))
        alpha = int(12 + depth ** 2 * 243)
        d.ellipse([px - dot_r, py - dot_r, px + dot_r, py + dot_r],
                  fill=(255, 255, 255, alpha))
        if depth > 0.82:  # white-hot core on the front dots
            cr = dot_r * 0.45
            d.ellipse([px - cr, py - cr, px + cr, py + cr],
                      fill=(255, 255, 255, int(120 + (depth - 0.82) * 700)))
    # Gentle glow pass over the dots, then the crisp dots on top.
    glow = dots.filter(ImageFilter.GaussianBlur(S * 0.008))
    img.paste(glow, (0, 0), glow)
    img.paste(dots, (0, 0), dots)
    return img.resize((size, size), Image.LANCZOS)


for name, size, pad in [
    ("icon-192.png", 192, 0.08),
    ("icon-512.png", 512, 0.08),
    ("icon-maskable-512.png", 512, 0.20),
    ("apple-touch-icon.png", 180, 0.08),
]:
    draw_orb(size, pad).save(os.path.join(OUT, name))
    print("wrote", name)
