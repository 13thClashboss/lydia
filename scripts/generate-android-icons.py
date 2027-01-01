#!/usr/bin/env python3
"""Generate Android launcher icons + splash screens from public/icons/icon-512.png.

Binary PNGs are not committed to the repo (the push path is text-only), so CI
runs this before building. Run scripts/generate-icons.py first if
public/icons/ is missing.

Piano-black / white like the app: the dotted orb on true black. The round
launcher icon, the adaptive-icon foreground, and the splash orb are
circular-masked so no square corners show inside round masks; the legacy
square icon stays full-bleed.
"""
import os
import sys

from PIL import Image, ImageDraw

ROOT = os.path.join(os.path.dirname(__file__), "..")
SRC = os.path.join(ROOT, "public", "icons", "icon-512.png")
RES = os.path.join(ROOT, "android", "app", "src", "main", "res")
BG = (0, 0, 0)

if not os.path.exists(SRC):
    sys.exit(f"Missing {SRC} — run scripts/generate-icons.py first.")

src = Image.open(SRC).convert("RGB")


def circular(img):
    """Return img as RGBA with everything outside the inscribed circle
    transparent (supersampled mask for a smooth edge)."""
    size = img.width
    mask = Image.new("L", (size * 4, size * 4), 0)
    ImageDraw.Draw(mask).ellipse([0, 0, size * 4, size * 4], fill=255)
    mask = mask.resize((size, size), Image.LANCZOS)
    out = img.convert("RGBA")
    out.putalpha(mask)
    return out


# Launcher icons (legacy square + round + adaptive foreground)
for density, size in {"mdpi": 48, "hdpi": 72, "xhdpi": 96, "xxhdpi": 144, "xxxhdpi": 192}.items():
    out = os.path.join(RES, f"mipmap-{density}")
    os.makedirs(out, exist_ok=True)
    img = src.resize((size, size), Image.LANCZOS)
    img.save(os.path.join(out, "ic_launcher.png"))
    circular(img).save(os.path.join(out, "ic_launcher_round.png"))
    # Adaptive foreground: orb disc inside the safe zone, transparent
    # around it so the launcher mask never clips square corners.
    fg = Image.new("RGBA", (size * 2, size * 2), (0, 0, 0, 0))
    inner_size = int(size * 2 * 0.72)
    inner = circular(src.resize((inner_size, inner_size), Image.LANCZOS))
    fg.alpha_composite(inner, ((size * 2 - inner_size) // 2, (size * 2 - inner_size) // 2))
    fg.save(os.path.join(out, "ic_launcher_foreground.png"))

# Splash screens: orb centered on piano black
def splash(w, h, path):
    img = Image.new("RGB", (w, h), BG)
    orb_size = int(min(w, h) * 0.55)
    orb = circular(src.resize((orb_size, orb_size), Image.LANCZOS))
    img.paste(orb, ((w - orb_size) // 2, (h - orb_size) // 2), orb)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    img.save(path)

for density, scale in {"mdpi": 1, "hdpi": 1.5, "xhdpi": 2, "xxhdpi": 3, "xxxhdpi": 4}.items():
    splash(int(320 * scale), int(480 * scale), os.path.join(RES, f"drawable-port-{density}", "splash.png"))
    splash(int(480 * scale), int(320 * scale), os.path.join(RES, f"drawable-land-{density}", "splash.png"))
splash(640, 960, os.path.join(RES, "drawable", "splash.png"))

print("Android icons + splash generated")
