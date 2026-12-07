#!/usr/bin/env python3
"""Builds the Chrome Web Store images from the README screenshots.

    python3 tools/store-images.py      (after node tools/screenshots.mjs)

Writes docs/store/screenshot-1..3.png (1280x800) and promo-small.png (440x280).
"""
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

ROOT = Path(__file__).resolve().parent.parent
ASSETS, OUT = ROOT / "docs/assets", ROOT / "docs/store"
BG, INK, MUTED, ACCENT = (31, 30, 29), (240, 236, 230), (170, 164, 156), (217, 119, 87)


def font(size: int, bold: bool = False) -> ImageFont.FreeTypeFont:
    name = "DejaVuSans-Bold.ttf" if bold else "DejaVuSans.ttf"
    for d in ("/usr/share/fonts/dejavu-sans-fonts", "/usr/share/fonts/truetype/dejavu", "/usr/share/fonts/dejavu"):
        if (Path(d) / name).exists():
            return ImageFont.truetype(str(Path(d) / name), size)
    return ImageFont.load_default(size)


def wrap(draw, text, fnt, width):
    lines, line = [], ""
    for word in text.split():
        trial = f"{line} {word}".strip()
        if draw.textlength(trial, font=fnt) <= width:
            line = trial
        else:
            lines.append(line)
            line = word
    return lines + [line]


def slide(shot: str, title: str, body: str, out: str, crop_height: float = 1.0) -> None:
    canvas = Image.new("RGB", (1280, 800), BG)
    img = Image.open(ASSETS / shot).convert("RGB")
    img = img.crop((0, 0, img.width, int(img.height * crop_height)))
    scale = min(720 / img.height, 620 / img.width)
    img = img.resize((round(img.width * scale), round(img.height * scale)), Image.LANCZOS)
    x = 1280 - 60 - img.width
    canvas.paste(img, (x, (800 - img.height) // 2))
    d = ImageDraw.Draw(canvas)
    left, width = 70, x - 70 - 60
    y = 250
    for line in wrap(d, title, font(46, True), width):
        d.text((left, y), line, font=font(46, True), fill=INK)
        y += 58
    y += 18
    for line in wrap(d, body, font(24), width):
        d.text((left, y), line, font=font(24), fill=MUTED)
        y += 34
    d.rectangle((left, 220, left + 60, 226), fill=ACCENT)
    canvas.save(OUT / out, optimize=True)


def promo() -> None:
    tile = Image.new("RGB", (440, 280), BG)
    icon = Image.open(ROOT / "icons/icon128.png").convert("RGBA").resize((96, 96), Image.LANCZOS)
    tile.paste(icon, (40, 92), icon)
    d = ImageDraw.Draw(tile)
    d.text((156, 98), "Lockstep", font=font(40, True), fill=INK)
    d.text((158, 150), "Switch claude.ai accounts", font=font(18), fill=MUTED)
    d.text((158, 174), "in one click", font=font(18), fill=MUTED)
    tile.save(OUT / "promo-small.png", optimize=True)


OUT.mkdir(parents=True, exist_ok=True)
slide("popup.png", "Switch claude.ai accounts in one click",
      "Save each account's sign-in once, then move between them from the toolbar. "
      "Works with Claude in Chrome.", "screenshot-1.png", crop_height=0.82)
slide("options.png", "Keep the browser on Claude Code's account",
      "With the optional cswap bridge, the browser follows whichever account cswap gives Claude Code.",
      "screenshot-2.png")
slide("popup-locked.png", "Saved sign-ins stay encrypted",
      "An optional passphrase lock encrypts them on your computer. Nothing is sent anywhere.",
      "screenshot-3.png", crop_height=0.82)
promo()
print("wrote", ", ".join(sorted(p.name for p in OUT.glob("*.png"))))
