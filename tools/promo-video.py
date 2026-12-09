#!/usr/bin/env python3
"""Renders the frames of Lockstep's promo video (1920x1080) from the README screenshots.

    python3 tools/promo-video.py --assets docs/assets --icon icons/icon128.png --out frames [--jobs N]

Writes frames/f00000.jpg ... at 30 fps; tools/promo-video.sh encodes them (and adds music).
Everything on screen is the real popup and options pages with made-up example.com accounts.
"""
from __future__ import annotations

import argparse
import math
import os
from concurrent.futures import ProcessPoolExecutor
from pathlib import Path

from PIL import Image, ImageDraw, ImageFilter, ImageFont

W, H, FPS = 1920, 1080, 30
BG, INK, MUTED, ACCENT = (31, 30, 29), (240, 236, 230), (170, 164, 156), (217, 119, 87)
GREEN = (126, 199, 150)
FADE = 0.45  # seconds each scene takes to fade in and out

# (start, end) in seconds.
SCENES = [
    ("title", 0.0, 4.0),
    ("problem", 4.0, 9.0),
    ("click", 9.0, 17.0),
    ("follow", 17.0, 26.0),
    ("services", 26.0, 33.0),
    ("history", 33.0, 39.0),
    ("private", 39.0, 44.5),
    ("end", 44.5, 50.0),
]
DURATION = SCENES[-1][2]

ASSETS: Path
ICON: Path
_cache: dict = {}


# ------------------------------------------------------------------ helpers ---

def font(size: int, bold: bool = False, mono: bool = False) -> ImageFont.FreeTypeFont:
    key = ("font", size, bold, mono)
    if key in _cache:
        return _cache[key]
    name = ("DejaVuSansMono-Bold.ttf" if bold else "DejaVuSansMono.ttf") if mono else (
        "DejaVuSans-Bold.ttf" if bold else "DejaVuSans.ttf")
    found = None
    for d in ("/usr/share/fonts/dejavu-sans-fonts", "/usr/share/fonts/dejavu-sans-mono-fonts",
              "/usr/share/fonts/truetype/dejavu", "/usr/share/fonts/dejavu"):
        if (Path(d) / name).exists():
            found = ImageFont.truetype(str(Path(d) / name), size)
            break
    if not found and mono:
        for path in (f"/usr/share/fonts/adobe-source-code-pro-fonts/SourceCodePro-{'Bold' if bold else 'Regular'}.otf",
                     f"/usr/share/fonts/truetype/croscore/Cousine-{'Bold' if bold else 'Regular'}.ttf",
                     "/usr/share/fonts/truetype/liberation/LiberationMono-Regular.ttf"):
            if Path(path).exists():
                found = ImageFont.truetype(path, size)
                break
    _cache[key] = found or ImageFont.load_default(size)
    return _cache[key]


def shot(name: str, height: int, crop: float = 1.0) -> tuple[Image.Image, float]:
    """A screenshot scaled to a height, with a thin border and a soft shadow (RGBA)."""
    key = ("shot", name, height, crop)
    if key in _cache:
        return _cache[key]
    img = Image.open(ASSETS / name).convert("RGB")
    img = img.crop((0, 0, img.width, int(img.height * crop)))
    k = height / img.height
    img = img.resize((round(img.width * k), height), Image.Resampling.LANCZOS)
    pad = 40
    out = Image.new("RGBA", (img.width + pad * 2, img.height + pad * 2), (0, 0, 0, 0))
    shadow = Image.new("RGBA", out.size, (0, 0, 0, 0))
    ImageDraw.Draw(shadow).rounded_rectangle((pad, pad + 14, pad + img.width, pad + img.height + 14), 18,
                                             fill=(0, 0, 0, 150))
    out.alpha_composite(shadow.filter(ImageFilter.GaussianBlur(16)))
    framed = Image.new("RGB", (img.width + 2, img.height + 2), (74, 70, 66))
    framed.paste(img, (1, 1))
    out.paste(framed, (pad - 1, pad - 1))
    _cache[key] = (out, k)
    return _cache[key]


def ease(x: float) -> float:
    x = min(1.0, max(0.0, x))
    return 1 - (1 - x) ** 3


def between(t: float, a: float, b: float) -> float:
    return ease((t - a) / (b - a)) if b > a else float(t >= a)


def blend(a, b, x):
    return tuple(round(a[i] + (b[i] - a[i]) * x) for i in range(3))


def text(img: Image.Image, xy, s: str, f, fill, alpha: float = 1.0, anchor: str = "la") -> None:
    if alpha <= 0:
        return
    layer = Image.new("RGBA", img.size, (0, 0, 0, 0))
    ImageDraw.Draw(layer).text(xy, s, font=f, fill=fill + (round(255 * alpha),), anchor=anchor)
    img.alpha_composite(layer)


def place(img: Image.Image, sprite: Image.Image, x: int, y: int, alpha: float = 1.0) -> None:
    if alpha <= 0:
        return
    if alpha < 1:
        sprite = sprite.copy()
        sprite.putalpha(sprite.getchannel("A").point([round(v * alpha) for v in range(256)]))
    img.alpha_composite(sprite, (int(x), int(y)))


def caption(img, t, start, title: str, body: list[str], x=150, y=380) -> None:
    a = between(t, start + 0.2, start + 0.9)
    dy = round((1 - a) * 30)
    ImageDraw.Draw(img).rectangle((x, y - 40 + dy, x + 80 * a, y - 33 + dy), fill=ACCENT + (255,))
    lines = title.split("\n")
    for i, line in enumerate(lines):
        text(img, (x, y + dy + i * 82), line, font(70, True), INK, a)
    by = y + len(lines) * 82 + 30
    b = between(t, start + 0.6, start + 1.3)
    for i, line in enumerate(body):
        text(img, (x, by + i * 46 + round((1 - b) * 20)), line, font(34), MUTED, b)


def cursor(img, x: float, y: float, pressed: float = 0.0) -> None:
    s = 1.6 - 0.25 * pressed
    pts = [(0, 0), (0, 26), (7, 20), (12, 31), (17, 29), (12, 18), (21, 18)]
    poly = [(x + px * s, y + py * s) for px, py in pts]
    d = ImageDraw.Draw(img)
    d.polygon(poly, fill=(255, 255, 255, 255), outline=(20, 20, 20, 255), width=2)


def ripple(img, x, y, p: float) -> None:
    if not 0 < p < 1:
        return
    r = 14 + 46 * p
    layer = Image.new("RGBA", img.size, (0, 0, 0, 0))
    ImageDraw.Draw(layer).ellipse((x - r, y - r, x + r, y + r), outline=ACCENT + (round(220 * (1 - p)),), width=5)
    img.alpha_composite(layer)


def glow(img, cx, cy, radius, strength=0.16) -> None:
    key = ("glow", radius, strength)
    if key not in _cache:
        g = Image.new("RGBA", (radius * 2, radius * 2), (0, 0, 0, 0))
        d = ImageDraw.Draw(g)
        for r in range(radius, 0, -6):
            a = round(255 * strength * (1 - r / radius))
            d.ellipse((radius - r, radius - r, radius + r, radius + r), fill=ACCENT + (a,))
        _cache[key] = g.filter(ImageFilter.GaussianBlur(30))
    img.alpha_composite(_cache[key], (int(cx - radius), int(cy - radius)))


def icon(size: int) -> Image.Image:
    key = ("icon", size)
    if key not in _cache:
        _cache[key] = Image.open(ICON).convert("RGBA").resize((size, size), Image.Resampling.LANCZOS)
    return _cache[key]


# ------------------------------------------------------------------- scenes ---

def scene_title(img, t):
    a = between(t, 0.2, 1.2)
    glow(img, W // 2, H // 2 - 40, 520, 0.12 * a)
    place(img, icon(150), W // 2 - 75, 300 + round((1 - a) * 40), a)
    text(img, (W // 2, 520 + round((1 - a) * 30)), "Lockstep", font(120, True), INK, a, "mm")
    b = between(t, 1.2, 2.0)
    text(img, (W // 2, 640), "One click between your AI accounts", font(46), MUTED, b, "mm")


def scene_problem(img, t):
    s = 4.0
    lines = [("Lots of Claude accounts?", INK, 0.2), ("Log out. Email code. Wait. Sign in. Again.", MUTED, 1.2),
             ("There's a faster way.", ACCENT, 2.6)]
    for i, (line, color, at) in enumerate(lines):
        a = between(t, s + at, s + at + 0.7)
        text(img, (W // 2, 400 + i * 120 + round((1 - a) * 24)), line, font(64 if i != 1 else 48, i != 1), color, a, "mm")
    # The middle line gets struck through once the answer arrives.
    k = between(t, s + 2.4, s + 3.0)
    if k > 0:
        w = 1040 * k
        ImageDraw.Draw(img).line((W // 2 - 520, 520, W // 2 - 520 + w, 520), fill=ACCENT + (230,), width=5)


POPUP_H = 900


def scene_click(img, t):
    s = 9.0
    caption(img, t, s, "Switch in one click", ["Save each account once.", "Pick one, and claude.ai", "reloads on it."])
    a, k = shot("popup-clean.png", POPUP_H, 0.9)
    b, _ = shot("popup-clean2.png", POPUP_H, 0.9)
    x, y = 1100, (H - a.height) // 2 + round((1 - between(t, s + 0.1, s + 0.8)) * 60)
    glow(img, x + a.width // 2, H // 2, 560)
    swap = between(t, s + 3.4, s + 3.9)
    place(img, a, x, y, between(t, s + 0.1, s + 0.6))
    if swap > 0:
        place(img, b, x, y, swap)
    # The Personal row in the 2x screenshot is around (200, 436): move there and click.
    tx, ty = x + 40 + 200 * k, y + 40 + 436 * k
    m = between(t, s + 1.4, s + 3.0)
    cx, cy = W + 80 + (tx - W - 80) * m, H * 0.85 + (ty - H * 0.85) * m
    pressed = 1.0 if s + 3.1 < t < s + 3.35 else 0.0
    if t > s + 1.4:
        cursor(img, cx, cy, pressed)
    ripple(img, tx, ty, (t - (s + 3.15)) / 0.6)


def terminal(img, x, y, w, h, lines: list[tuple[str, tuple]], alpha: float) -> None:
    if alpha <= 0:
        return
    layer = Image.new("RGBA", img.size, (0, 0, 0, 0))
    d = ImageDraw.Draw(layer)
    d.rounded_rectangle((x, y, x + w, y + h), 16, fill=(20, 19, 18, round(245 * alpha)),
                        outline=(74, 70, 66, round(255 * alpha)), width=2)
    for i, c in enumerate([(236, 106, 94), (240, 190, 80), (98, 197, 84)]):
        d.ellipse((x + 22 + i * 26, y + 20, x + 36 + i * 26, y + 34), fill=c + (round(255 * alpha),))
    for i, (line, color) in enumerate(lines):
        d.text((x + 28, y + 64 + i * 44), line, font=font(30, mono=True), fill=color + (round(255 * alpha),))
    img.alpha_composite(layer)


def scene_follow(img, t):
    s = 17.0
    caption(img, t, s, "Follows Claude Code", ["With the bridge, the browser", "follows cswap and restarts", "Claude in Chrome for you."],
            y=250)
    cmd = "cswap switch 3"
    typed = cmd[: max(0, min(len(cmd), int((t - (s + 1.4)) / 0.09)))]
    lines = [("$ " + typed + ("_" if int(t * 3) % 2 and len(typed) < len(cmd) else ""), INK)]
    if t > s + 3.0:
        lines.append(("Switched to account 3", GREEN))
        lines.append(("(ada.work@example.com)", MUTED))
    terminal(img, 150, 640, 760, 230, lines, between(t, s + 0.8, s + 1.3))
    a, _ = shot("popup-clean2.png", POPUP_H, 0.9)
    b, _ = shot("popup-clean.png", POPUP_H, 0.9)
    x, y = 1100, (H - a.height) // 2
    glow(img, x + a.width // 2, H // 2, 560)
    place(img, a, x, y)
    swap = between(t, s + 3.6, s + 4.1)
    if swap > 0:
        place(img, b, x, y, swap)
    # The sync line lights up once the browser has followed.
    p = (t - (s + 4.2)) / 1.2
    if 0 < p < 1:
        layer = Image.new("RGBA", img.size, (0, 0, 0, 0))
        k = POPUP_H / (1200 * 0.9)
        top = y + 40 + 108 * k
        ImageDraw.Draw(layer).rounded_rectangle((x + 40 + 22 * k, top, x + 40 + 698 * k, top + 60 * k), 10,
                                                outline=GREEN + (round(255 * math.sin(p * math.pi)),), width=4)
        img.alpha_composite(layer)


def scene_services(img, t):
    s = 26.0
    caption(img, t, s, "ChatGPT and\nGrok too", ["Follows Codex and Grok Build,", "including First Chair's", "automatic switches."])
    a, _ = shot("popup-gptclean.png", 860, 0.95)
    m = between(t, s + 0.2, s + 1.0)
    x = 1100 + round((1 - m) * 200)
    glow(img, x + a.width // 2, H // 2, 560)
    place(img, a, x, (H - a.height) // 2, m)


def scene_history(img, t):
    s = 33.0
    caption(img, t, s, "Knows when a\nsign-in has ended",
            ["Lockstep checks with the site", "after every switch, and the", "history says what happened."])
    a, _ = shot("options-history.png", 820, 0.86)
    m = between(t, s + 0.2, s + 1.0)
    x = 960 + round((1 - m) * 160)
    place(img, a, x, (H - a.height) // 2, m)


def scene_private(img, t):
    s = 39.0
    caption(img, t, s, "Private by design", [])
    for i, line in enumerate(["Saved sign-ins stay on your computer", "Optional passphrase lock (AES-GCM)",
                              "No server, no analytics", "Open source (MIT)"]):
        a = between(t, s + 0.8 + i * 0.35, s + 1.3 + i * 0.35)
        ImageDraw.Draw(img).ellipse((150, 520 + i * 70, 166, 536 + i * 70), fill=GREEN + (round(255 * a),))
        text(img, (190, 508 + i * 70), line, font(36), INK, a)
    a, _ = shot("popup-locked.png", 600, 0.9)
    m = between(t, s + 0.3, s + 1.0)
    x = W - a.width - 110
    glow(img, x + a.width // 2, H // 2, 480)
    place(img, a, x, (H - a.height) // 2 + round((1 - m) * 50), m)


def scene_end(img, t):
    s = 44.5
    a = between(t, s + 0.1, s + 0.9)
    glow(img, W // 2, 430, 520, 0.12 * a)
    place(img, icon(130), W // 2 - 65, 250, a)
    text(img, (W // 2, 450), "Lockstep", font(104, True), INK, a, "mm")
    b = between(t, s + 0.7, s + 1.4)
    text(img, (W // 2, 560), "Free on the Chrome Web Store", font(44), INK, b, "mm")
    text(img, (W // 2, 630), "github.com/GrayManSam/lockstep", font(36), MUTED, b, "mm")
    c = between(t, s + 1.4, s + 2.0)
    text(img, (W // 2, 960), "An independent project, not affiliated with Anthropic, OpenAI or xAI.", font(24), MUTED, c, "mm")


DRAW = {name: globals()[f"scene_{name}"] for name, _, _ in SCENES}


def frame(n: int) -> Image.Image:
    t = n / FPS
    img = Image.new("RGBA", (W, H), BG + (255,))
    for name, start, end in SCENES:
        if start <= t < end:
            DRAW[name](img, t)
            # Fade the whole scene in and out (the first scene only fades in).
            f = min(1.0, (t - start) / FADE if start > 0 else 1.0, (end - t) / FADE if end < DURATION else 1.0)
            if f < 1:
                img = Image.blend(Image.new("RGBA", (W, H), BG + (255,)), img, max(0.0, f))
            break
    return img.convert("RGB")


def render_range(args: tuple[int, int, str, str, str]) -> int:
    first, last, out, assets, icon_path = args
    global ASSETS, ICON
    ASSETS, ICON = Path(assets), Path(icon_path)
    for n in range(first, last):
        frame(n).save(Path(out) / f"f{n:05d}.jpg", quality=94, subsampling=0)
    return last - first


def main() -> None:
    p = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    p.add_argument("--assets", default="docs/assets")
    p.add_argument("--icon", default="icons/icon128.png")
    p.add_argument("--out", default="frames")
    p.add_argument("--jobs", type=int, default=os.cpu_count() or 4)
    p.add_argument("--only", type=float, help="render just the frame at this second (a preview)")
    a = p.parse_args()
    Path(a.out).mkdir(parents=True, exist_ok=True)
    if a.only is not None:
        n = round(a.only * FPS)
        render_range((n, n + 1, a.out, a.assets, a.icon))
        print(Path(a.out) / f"f{n:05d}.jpg")
        return
    total = round(DURATION * FPS)
    step = math.ceil(total / (a.jobs * 4))
    chunks = [(i, min(total, i + step), a.out, a.assets, a.icon) for i in range(0, total, step)]
    with ProcessPoolExecutor(a.jobs) as pool:
        done = sum(pool.map(render_range, chunks))
    print(f"{done} frames ({DURATION:g}s at {FPS} fps) in {a.out}")


if __name__ == "__main__":
    main()
