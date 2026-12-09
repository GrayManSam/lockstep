#!/usr/bin/env python3
"""Builds the Chrome Web Store images from the README screenshots.

    python3 tools/store-images.py      (after node tools/screenshots.mjs)

Writes docs/store/screenshot-1..5.png (1280x800), promo-small.png (440x280)
and marquee.png (1400x560). All RGB (the store refuses alpha).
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
    tile.paste(icon, (36, 92), icon)
    d = ImageDraw.Draw(tile)
    d.text((150, 94), "Lockstep", font=font(40, True), fill=INK)
    d.text((152, 146), "Claude, ChatGPT and Grok", font=font(18), fill=MUTED)
    d.text((152, 170), "accounts in one click", font=font(18), fill=MUTED)
    d.rectangle((152, 206, 152 + 44, 210), fill=ACCENT)
    tile.save(OUT / "promo-small.png", optimize=True)


def marquee() -> None:
    """1400x560: name and promise on the left, the popup on the right."""
    canvas = Image.new("RGB", (1400, 560), BG)
    glow = ImageDraw.Draw(canvas)
    for r in range(300, 0, -6):
        shade = tuple(int(BG[i] + (ACCENT[i] - BG[i]) * (1 - r / 300) * 0.18) for i in range(3))
        glow.ellipse((1080 - r, 280 - r, 1080 + r, 280 + r), fill=shade)
    img = Image.open(ASSETS / "popup-clean.png").convert("RGB")
    img = img.crop((0, 0, img.width, int(img.height * 0.80)))
    scale = 480 / img.height
    img = img.resize((round(img.width * scale), round(img.height * scale)), Image.LANCZOS)
    x, y = 1080 - img.width // 2, (560 - img.height) // 2
    border = Image.new("RGB", (img.width + 2, img.height + 2), (70, 66, 62))
    canvas.paste(border, (x - 1, y - 1))
    canvas.paste(img, (x, y))
    d = ImageDraw.Draw(canvas)
    icon = Image.open(ROOT / "icons/icon128.png").convert("RGBA").resize((88, 88), Image.LANCZOS)
    canvas.paste(icon, (80, 120), icon)
    d.text((190, 124), "Lockstep", font=font(64, True), fill=INK)
    d.rectangle((84, 240, 84 + 70, 246), fill=ACCENT)
    ty = 272
    for line in ("Switch Claude, ChatGPT and Grok", "accounts in one click, and keep the", "browser on your CLI's account."):
        d.text((84, ty), line, font=font(30), fill=INK)
        ty += 42
    d.text((84, 420), "cswap  ·  First Chair  ·  Claude in Chrome", font=font(22), fill=MUTED)
    canvas.save(OUT / "marquee.png", optimize=True)


OUT.mkdir(parents=True, exist_ok=True)
slide("popup-clean.png", "Switch Claude accounts in one click",
      "Save each account's sign-in once, then move between them from the toolbar. "
      "Works with Claude in Chrome.", "screenshot-1.png", crop_height=0.82)
slide("popup-gptclean.png", "ChatGPT and Grok too",
      "Each has its own tab and stays off until you turn it on. The browser follows Codex "
      "and Grok Build, including switches First Chair makes.", "screenshot-2.png")
slide("options-sync.png", "Keep the browser on your CLI's account",
      "With the optional bridge, the browser follows whichever account cswap gives Claude Code, "
      "and restarts Claude in Chrome for you.", "screenshot-3.png")
slide("options-history.png", "Knows when a sign-in has ended",
      "Right after each switch, Lockstep checks with the site. A sign-in the site ended is marked "
      "at once, and the history says what happened.", "screenshot-4.png")
slide("popup-locked.png", "Saved sign-ins stay encrypted",
      "An optional passphrase lock encrypts them on your computer. Nothing is sent anywhere.",
      "screenshot-5.png", crop_height=0.82)
promo()
marquee()
print("wrote", ", ".join(sorted(p.name for p in OUT.glob("*.png"))))
