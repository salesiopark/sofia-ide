"""24-sprites의 그림을 만들어 이 폴더에 PNG로 쓴다. 다시 만들 때만 돌린다:

    python make_sheet.py

모두 이 예제를 위해 새로 그린 그림이다.
- critter.png: 새싹 달린 작은 생물, 16x16 프레임 8개(4개씩 2줄). 0~3 걷기, 4~5 서 있기(5는 눈 감음), 6~7 뛰기
- coin.png: 도는 동전, 12x12 프레임 6개(한 줄)
- boom.png: 폭발, 24x24 프레임 6개(3개씩 2줄)
- items.png: 크기가 제각각인 아이콘 넷을 모은 아틀라스(40x16). 하트(0,0 10x9), 보석(11,0 9x11),
  열쇠(21,0 13x7), 별(21,8 7x7)
"""
import math
import os
import struct
import zlib

HERE = os.path.dirname(os.path.abspath(__file__))


def write_png(name, w, h, pix):
    """pix: (r, g, b, a) a point, rows from the top"""
    raw = b''.join(b'\x00' + bytes(v for x in range(w) for v in pix[y * w + x]) for y in range(h))

    def chunk(t, d):
        return struct.pack('>I', len(d)) + t + d + struct.pack('>I', zlib.crc32(t + d) & 0xffffffff)
    data = (b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', struct.pack('>IIBBBBB', w, h, 8, 6, 0, 0, 0))
            + chunk(b'IDAT', zlib.compress(raw, 9)) + chunk(b'IEND', b''))
    with open(os.path.join(HERE, name), 'wb') as f:
        f.write(data)
    print(name, f'{w}x{h}')


def rgb(hexs, a=255):
    v = int(hexs[1:], 16)
    return (v >> 16, (v >> 8) & 255, v & 255, a)


CLEAR = (0, 0, 0, 0)


class Canvas:
    def __init__(self, w, h):
        self.w, self.h = w, h
        self.p = [CLEAR] * (w * h)

    def put(self, x, y, c):
        if 0 <= x < self.w and 0 <= y < self.h:
            self.p[y * self.w + x] = c

    def blit(self, other, ox, oy):
        for y in range(other.h):
            for x in range(other.w):
                c = other.p[y * other.w + x]
                if c[3]:
                    self.put(ox + x, oy + y, c)


# ---------------------------------------------------------------- critter: a round green body, a sprout on top

BODY, SHADE, LIGHT = rgb('#5cc96b'), rgb('#2f8a4a'), rgb('#b6f0a0')
EYE, LEAF, STEM, FOOT = rgb('#1b2340'), rgb('#9be15d'), rgb('#4f8f2f'), rgb('#e8a33c')


def critter(bob=0, feet=(0, 0), squash=0, closed=False, tuck=False):
    """one 16x16 frame. bob: the body up (-) or down (+); feet: each foot's x shift; squash: wider and lower
    (+) or thinner and taller (-); closed: eyes shut; tuck: feet drawn up (in the air)"""
    c = Canvas(16, 16)
    rx, ry = 5.5 + squash * 0.8, 4.5 - squash * 0.7
    cx, cy = 7.5, 9.0 + bob + squash * 0.6
    for y in range(16):
        for x in range(16):
            dx, dy = (x + 0.5 - cx - 0.5) / rx, (y + 0.5 - cy) / ry
            d = dx * dx + dy * dy
            if d <= 1:
                col = BODY
                if dy > 0.45 or (dx > 0.55 and dy > -0.2):
                    col = SHADE
                if -0.75 < dx < -0.25 and -0.75 < dy < -0.3:
                    col = LIGHT
                c.put(x, y, col)
    top = int(round(cy - ry))
    c.put(8, top - 1, STEM)                     # the sprout
    c.put(8, top - 2, STEM)
    for x, y in ((9, top - 3), (10, top - 3), (10, top - 4), (6, top - 2), (7, top - 3)):
        c.put(x, y, LEAF)
    ey = int(round(cy - 1))
    for ex in (6, 10):                          # the eyes
        if closed:
            c.put(ex, ey + 1, EYE)
            c.put(ex + 1, ey + 1, EYE)
        else:
            c.put(ex, ey, EYE)
            c.put(ex, ey + 1, EYE)
    fy = int(round(cy + ry)) - (2 if tuck else 0)
    for fx, sh in ((5, feet[0]), (10, feet[1])):    # the feet
        c.put(fx + sh, fy, FOOT)
        c.put(fx + sh + 1, fy, FOOT)
    return c


FRAMES = [
    critter(0, (-1, 1)), critter(-1, (0, 0)), critter(0, (1, -1)), critter(-1, (0, 0)),      # walk
    critter(0, (0, 0)), critter(0, (0, 0), closed=True),                                    # stand, blink
    critter(1, (-1, 1), squash=1), critter(-1, (0, 0), squash=-1, tuck=True),               # jump
]
sheet = Canvas(64, 32)
for k, f in enumerate(FRAMES):
    sheet.blit(f, k % 4 * 16, k // 4 * 16)
write_png('critter.png', 64, 32, sheet.p)

# ---------------------------------------------------------------- coin: an ellipse that turns

GOLD, DARK, SHINE, EDGE = rgb('#f7d84a'), rgb('#c98a1c'), rgb('#fff6c2'), rgb('#8a5530')
coins = Canvas(72, 12)
for k, half in enumerate((5.5, 4.5, 2.5, 1.0, 2.5, 4.5)):
    c = Canvas(12, 12)
    for y in range(12):
        for x in range(12):
            dx, dy = (x + 0.5 - 6) / max(half, 0.6), (y + 0.5 - 6) / 5.5
            d = dx * dx + dy * dy
            if d <= 1:
                col = GOLD if d < 0.55 else DARK
                if half < 1.5:
                    col = EDGE if abs(dy) < 0.85 else DARK
                elif dx < -0.2 and dy < -0.2 and d < 0.55:
                    col = SHINE
                c.put(x, y, col)
    if half >= 4:                               # the mark on its face
        for y in (4, 5, 6, 7):
            c.put(6, y, DARK)
    coins.blit(c, k * 12, 0)
write_png('coin.png', 72, 12, coins.p)

# ---------------------------------------------------------------- boom: a flash, a ring of fire, smoke

FIRE = [rgb('#ffffff'), rgb('#fff1a0'), rgb('#f7d84a'), rgb('#f28c28'), rgb('#e53b3b'), rgb('#5a2148')]
SMOKE = [rgb('#a8adb6', 220), rgb('#6b707a', 170), rgb('#4b4f58', 110)]
booms = Canvas(72, 48)
for k in range(6):
    c = Canvas(24, 24)
    outer = 3 + k * 2.0
    inner = -1 if k < 2 else (k - 1) * 2.0
    for y in range(24):
        for x in range(24):
            dx, dy = x + 0.5 - 12, y + 0.5 - 12
            ang = math.atan2(dy, dx)
            r = math.hypot(dx, dy) * (1 + 0.18 * math.sin(ang * 5 + k))    # a ragged edge
            if inner < r <= outer:
                t = (r - inner) / max(outer - inner, 1)
                if k <= 3:
                    col = FIRE[min(5, int(t * 3) + k)]
                else:
                    col = SMOKE[min(2, int(t * 2) + k - 4)]
                c.put(x, y, col)
    booms.blit(c, k % 3 * 24, k // 3 * 24)
write_png('boom.png', 72, 48, booms.p)

# ---------------------------------------------------------------- items: an atlas of four icons

items = Canvas(40, 16)
HEART = ['.##..##..',
         '####.###.',
         '#########',
         '#########',
         '.#######.',
         '..#####..',
         '...###...',
         '....#....']
for y, row in enumerate(HEART):
    for x, ch in enumerate(row):
        if ch == '#':
            items.put(x + 1, y + 1, rgb('#ffd0e4') if (x, y) in ((1, 1), (1, 2), (2, 1)) else rgb('#f07ab4'))
GEM = ['..#####..',
       '.#.....#.',
       '#.......#',
       '#########',
       '.#.....#.',
       '..#...#..',
       '...#.#...',
       '....#....']
for y, row in enumerate(GEM):
    for x, ch in enumerate(row):
        if ch == '#':
            items.put(11 + x, 1 + y, rgb('#2f6fb0'))
        elif 0 < x < len(row) - 1 and row[:x].count('#') % 2 == 1:
            items.put(11 + x, 1 + y, rgb('#4fb3f0') if y > 2 else rgb('#b8e6ff'))
KEY = ['.###.........',
       '#...#########',
       '#...#....#.#.',
       '.###.........']
for y, row in enumerate(KEY):
    for x, ch in enumerate(row):
        if ch == '#':
            items.put(21 + x, 1 + y, rgb('#f7d84a'))
STAR = ['...#...',
        '..###..',
        '#######',
        '.#####.',
        '.##.##.',
        '#.....#']
for y, row in enumerate(STAR):
    for x, ch in enumerate(row):
        if ch == '#':
            items.put(21 + x, 9 + y, rgb('#fff1a0'))
write_png('items.png', 40, 16, items.p)
