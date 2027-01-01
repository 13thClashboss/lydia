#!/usr/bin/env python3
"""Generate Lydia dotted-orb PWA icons (PNG) into public/icons/.

The orb is the only mark — no sparkle, no lettering. It matches the
in-app Orb.tsx: a white, depth-shaded sphere of dots (fibonacci sphere)
with no solid fill, depth driving dot size/alpha, over a polished
piano-black surface with a soft top gloss. Back dots dim gray, front
dots white with white-hot cores, and a specular sheen from the upper
left so the sphere reads glossy black-and-white like the rest of the UI.
"""
import math
import os

from PIL import Image, ImageDraw, ImageFilter

OUT = os.path.join(os.path.dirname(__file__), "..", "public", "icons")
os.makedirs(OUT, exist_ok=True)
BG = (0, 0, 0)
# Unit light direction (upper left, toward the viewer) for the sheen.
LIGHT = (-0.45, 0.55, 0.70)


def fibonacci_sphere(n):
    pts = []
    golden = math.pi * (3 - math.sqrt(5))
    for i in range(n):
        y = 1 - (i / (n - 1)) * 2
        r = math.sqrt(max(0.0, 1 - y * y))
        theta = golden * i
        pts.append((math.cos(theta) * r, y, math.sin(theta) * r))
    return pts


def piano_black(size):
    """True black with a soft gloss falling from the top edge."""
    img = Image.new("RGB", (size, size), BG)
    gloss = Image.new("L", (1, size), 0)
    for y in range(size):
        # Brightest at the very top, gone by ~55% height.
        t = max(0.0, 1 - y / (size * 0.55))
        gloss.putpixel((0, y), int(26 * t * t))
    gloss = gloss.resize((size, size))
    white = Image.new("RGB", (size, size), (255, 255, 255))
    return Image.composite(white, img, gloss)


def draw_orb(size, pad_ratio=0.08):
    # Render at 2x for smooth dots, downscale at the end.
    ss = 2
    S = size * ss
    img = piano_black(S)
    c = S / 2
    R = S * (0.5 - pad_ratio)

    # Polished black surface: soft sheen band + rim arc, blurred in.
    polish = ImageDraw.Draw(img)
    for y in range(S):
        shade = int(3 + 30 * math.exp(-((y / S - 0.07) / 0.19) ** 2))
        polish.line((0, y, S, y), fill=(shade,) * 3)
    polish.arc((-S, -S, S * 1.3, S * 0.93), 20, 145,
               fill=(83,) * 3, width=max(1, S // 80))
    img = img.filter(ImageFilter.GaussianBlur(S * 0.015))

    # Soft white halo behind the sphere.
    halo = Image.new("RGB", (S, S), BG)
    hd = ImageDraw.Draw(halo)
    for i in range(24, 0, -1):
        rr = R * (1 + i * 0.03)
        level = int(34 * (1 - i / 25))
        hd.ellipse([c - rr, c - rr, c + rr, c + rr], fill=(level, level, level))
    halo = halo.filter(ImageFilter.GaussianBlur(S * 0.035))
    img = Image.blend(img, halo, 0.7)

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
        # Specular sheen: dots facing the upper-left light shine harder.
        sheen = max(0.0, x * LIGHT[0] + y * LIGHT[1] + z * LIGHT[2]) ** 3
        px, py = c + x * R, c - y * R
        dot_r = max(1.0, S * 0.006 * (0.45 + depth * 1.15))
        # Dim gray (back) -> white (front), lifted by the sheen; alpha
        # falls off with depth^2 so back dots stay faint.
        level = int(min(255, 46 + depth * 209 + sheen * 60))
        alpha = int(min(255, 12 + depth ** 2 * 213 + sheen * 40))
        d.ellipse([px - dot_r, py - dot_r, px + dot_r, py + dot_r],
                  fill=(level, level, level, alpha))
        if depth > 0.82:  # white-hot core on the front dots
            cr = dot_r * 0.45
            d.ellipse([px - cr, py - cr, px + cr, py + cr],
                      fill=(255, 255, 255, int(min(255, 120 + (depth - 0.82) * 700))))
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
