"""Draws the IDE's icon:  python tools/make_icon.py   ->  assets/icon.ico (16 to 256 points), assets/icon.png (256)

A pixel "S" and a cursor "_" on a violet rounded square. The letter is a grid of squares drawn here (no font), so each
size gets whole points: the squares are a whole number of pixels at every size of the .ico, and the small sizes stay sharp.
Needs Pillow.
"""
import os

from PIL import Image, ImageDraw

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(os.path.dirname(HERE), 'assets')

GLYPH = [               # the letter S, then a gap, then the cursor on the last row
    '.#####....',
    '##........',
    '##........',
    '.####.....',
    '....##....',
    '....##....',
    '#####..###',
]
TOP, BOTTOM = (124, 92, 255), (58, 31, 184)     # the square: violet at the top, deep indigo at the bottom
LETTER, CURSOR, SHADOW = (255, 255, 255), (255, 204, 51), (30, 14, 110)
SIZES = [16, 20, 24, 32, 40, 48, 64, 128, 256]


def background(n):
    """The rounded square with its gradient, drawn 4 times bigger and made small (smooth corners)."""
    k = 4
    big = Image.new('RGBA', (n * k, n * k), (0, 0, 0, 0))
    grad = Image.new('RGBA', (n * k, n * k))
    px = grad.load()
    for y in range(n * k):
        t = y / (n * k - 1)
        c = tuple(round(TOP[i] + (BOTTOM[i] - TOP[i]) * t) for i in range(3)) + (255,)
        for x in range(n * k):
            px[x, y] = c
    mask = Image.new('L', (n * k, n * k), 0)
    ImageDraw.Draw(mask).rounded_rectangle([0, 0, n * k - 1, n * k - 1], radius=round(n * k * 0.22), fill=255)
    big.paste(grad, (0, 0), mask)
    return big.resize((n, n), Image.LANCZOS)


def icon(n):
    img = background(n)
    w, h = len(GLYPH[0]), len(GLYPH)
    unit = max(1, round(n * 0.62 / w))
    x0, y0 = (n - w * unit) // 2, (n - h * unit) // 2
    d = ImageDraw.Draw(img)
    shadow = unit // 4 if n >= 32 else 0
    for layer in (('shadow',) if shadow else ()) + ('glyph',):
        for r, row in enumerate(GLYPH):
            for c, ch in enumerate(row):
                if ch != '#':
                    continue
                x, y = x0 + c * unit, y0 + r * unit
                if layer == 'shadow':
                    d.rectangle([x + shadow, y + shadow, x + shadow + unit - 1, y + shadow + unit - 1], fill=SHADOW)
                else:
                    d.rectangle([x, y, x + unit - 1, y + unit - 1], fill=CURSOR if c >= 7 else LETTER)
    return img


def main():
    os.makedirs(OUT, exist_ok=True)
    frames = [icon(n) for n in SIZES]
    frames[-1].save(os.path.join(OUT, 'icon.png'))
    frames[-1].save(os.path.join(OUT, 'icon.ico'), format='ICO', sizes=[(n, n) for n in SIZES], append_images=frames[:-1])
    print(os.path.join(OUT, 'icon.ico'))


if __name__ == '__main__':
    main()
