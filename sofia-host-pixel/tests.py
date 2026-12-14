"""Tests of the pixel host (규격.md 8장): python sofia-host/hosts/pixel/tests.py [--expect] [--shots DIR]

Every case runs headless through pixel.py. A drawing case checks the CRC-32 of its last frame against
tests_expected.txt (written by --expect, after the pictures were looked at); every case runs twice and must
give the same result both times. Error cases check the message. Build first: python sofia-host/hosts/pixel/build.py.
"""
import math
import os
import re
import shutil
import subprocess
import sys
import tempfile
import struct
import time
import zlib

HERE = os.path.dirname(os.path.abspath(__file__))


def _find_sofia():
    """The Sofia folder (only the classic fallbacks below use it): three levels up in the classic layout (<Sofia>/2-c/hosts/pixel),
    else the first folder above this one that holds sofia-script."""
    if os.path.isfile(os.path.join(HERE, '..', '..', 'include', 'sofia.h')):
        return os.path.normpath(os.path.join(HERE, '..', '..', '..'))
    d = HERE
    for _ in range(6):
        d = os.path.dirname(d)
        if os.path.isdir(os.path.join(d, 'sofia-script')):
            return d
    return os.path.normpath(os.path.join(HERE, '..'))


SOFIA = _find_sofia()
PIXEL = os.path.join(HERE, 'pixel.py')
EXPECTED = os.path.join(HERE, 'tests_expected.txt')
EXAMPLES = os.path.join(HERE, 'examples', 'pixel-ex') if os.path.isdir(os.path.join(HERE, 'examples', 'pixel-ex')) else os.path.join(SOFIA, '예제', 'pixel-ex')
DOT_SAMPLES = os.path.join(HERE, 'tests_data', 'dot-samples')

# ---------------------------------------------------------------- PNG files for pixel.Image (규격 4.1)

PAL16 = [0x000000, 0x1b2340, 0x5a2148, 0x1e6b3a, 0x8a5530, 0x4b4f58, 0xa8adb6, 0xffffff,
         0xe53b3b, 0xf28c28, 0xf7d84a, 0x7fd650, 0x4fb3f0, 0x8064d8, 0xf07ab4, 0xf5c9a0]   # 규격 5장


def png(w, h, ctype, depth, samples, plte=None, trns=None, level=9, strategy=None, interlace=0, filters=(0, 1, 2, 3, 4)):
    """A PNG written here, not by the host: samples is one list of channel values a point, rows from the
    top. Each row gets the next filter of `filters` (so all five are read back)."""
    ch = {0: 1, 2: 3, 3: 1, 4: 2, 6: 4}[ctype]
    rows = []
    for y in range(h):
        bitsrow = []
        for x in range(w):
            bitsrow += samples[y * w + x]
        if depth == 16:
            row = b''.join(struct.pack('>H', v) for v in bitsrow)
        elif depth == 8:
            row = bytes(bitsrow)
        else:
            acc, n, out = 0, 0, bytearray()
            for v in bitsrow:
                acc = (acc << depth) | v
                n += depth
                if n == 8:
                    out.append(acc)
                    acc, n = 0, 0
            if n:
                out.append(acc << (8 - n))
            row = bytes(out)
        rows.append(row)
    bpp = max(1, ch * depth // 8)
    raw, prev = bytearray(), bytes(len(rows[0]))
    for y, row in enumerate(rows):
        f = filters[y % len(filters)]
        out = bytearray()
        for i, v in enumerate(row):
            a = row[i - bpp] if i >= bpp else 0
            b = prev[i]
            c = prev[i - bpp] if i >= bpp else 0
            if f == 0:
                pred = 0
            elif f == 1:
                pred = a
            elif f == 2:
                pred = b
            elif f == 3:
                pred = (a + b) // 2
            else:
                q = a + b - c
                pa, pb, pc = abs(q - a), abs(q - b), abs(q - c)
                pred = a if pa <= pb and pa <= pc else b if pb <= pc else c
            out.append((v - pred) & 255)
        raw += bytes([f]) + out
        prev = row
    if strategy is None:
        data = zlib.compress(bytes(raw), level)
    else:
        z = zlib.compressobj(level, zlib.DEFLATED, 15, 9, strategy)
        data = z.compress(bytes(raw)) + z.flush()

    def chunk(t, d):
        return struct.pack('>I', len(d)) + t + d + struct.pack('>I', zlib.crc32(t + d) & 0xffffffff)
    body = chunk(b'IHDR', struct.pack('>IIBBBBB', w, h, depth, ctype, 0, 0, interlace))
    if plte is not None:
        body += chunk(b'PLTE', b''.join(struct.pack('>I', c)[1:] for c in plte))
    if trns is not None:
        body += chunk(b'tRNS', trns)
    half = len(data) // 2                       # two IDAT chunks: they are joined
    return b'\x89PNG\r\n\x1a\n' + body + chunk(b'IDAT', data[:half]) + chunk(b'IDAT', data[half:]) + chunk(b'IEND', b'')

W_, H_ = 13, 7                                  # odd sizes: rows do not end on a byte for small depths
BG = 0x1b2340                                   # the tests' background (CONF)


def pattern(x, y):
    """a point's color number in PAL16, or None: not drawn"""
    return None if (x + y) % 7 == 0 else (x * 3 + y * 5) % 16


def rgb_of(k):
    return [(PAL16[k] >> 16) & 255, (PAL16[k] >> 8) & 255, PAL16[k] & 255]


def bw(x, y):                                   # for gray files: black, white or not drawn
    return None if (x * y) % 5 == 4 else (0 if (x + y) % 2 else 7)


def pal(f):
    """want() as 0xRRGGBB or None, from a function giving a PAL16 number or None"""
    return lambda x, y: None if f(x, y) is None else PAL16[f(x, y)]


def png_cases():
    """(name, file, want(x, y) -> 0xRRGGBB on the screen, or None: the background shows)"""
    pts = [(x, y) for y in range(H_) for x in range(W_)]
    cases = []
    cases.append(('RGBA 8 bits, dynamic codes', png(W_, H_, 6, 8, [
        rgb_of(pattern(x, y) or 0) + [0 if pattern(x, y) is None else 255] for x, y in pts]), pal(pattern)))
    cases.append(('RGBA 16 bits, fixed codes', png(W_, H_, 6, 16, [
        [v * 257 for v in rgb_of(pattern(x, y) or 0)] + [0 if pattern(x, y) is None else 65535] for x, y in pts],
        strategy=zlib.Z_FIXED), pal(pattern)))
    cases.append(('palette 4 bits with tRNS, stored blocks', png(W_, H_, 3, 4, [
        [16 - 1 if pattern(x, y) is None else pattern(x, y)] for x, y in pts], plte=PAL16,
        trns=bytes([255] * 15 + [0]), level=0), pal(lambda x, y: pattern(x, y) if pattern(x, y) != 15 else None)))
    cases.append(('palette 8 bits', png(W_, H_, 3, 8, [[pattern(x, y) or 0] for x, y in pts], plte=PAL16, level=1),
                  pal(lambda x, y: pattern(x, y) or 0)))
    cases.append(('RGB 8 bits with a tRNS color', png(W_, H_, 2, 8, [rgb_of(pattern(x, y) or 0) for x, y in pts],
                                                    trns=struct.pack('>HHH', 0, 0, 0)),
                  pal(lambda x, y: None if not pattern(x, y) else pattern(x, y))))
    cases.append(('gray 1 bit', png(W_, H_, 0, 1, [[0 if bw(x, y) in (0, None) else 1] for x, y in pts]),
                  pal(lambda x, y: 0 if bw(x, y) in (0, None) else 7)))
    cases.append(('gray 2 bits with tRNS', png(W_, H_, 0, 2, [[1 if bw(x, y) is None else 0 if bw(x, y) == 0 else 3]
                                                              for x, y in pts], trns=struct.pack('>H', 1)), pal(bw)))
    cases.append(('gray and alpha 16 bits', png(W_, H_, 4, 16, [
        [0 if bw(x, y) == 0 else 65535, 0 if bw(x, y) is None else 65535] for x, y in pts]), pal(bw)))
    cases.append(('the file\'s own colors (not a palette)', png(2, 1, 2, 8, [[250, 250, 240], [20, 30, 60]]),
                  lambda x, y: 0xfafaf0 if x == 0 else 0x141e3c))
    # half alpha over the background: (src + bg) / 2 rounded, channel by channel
    half = lambda s, b: (s * 128 + b * 127) / 255     # noqa: E731  (alpha 128 of 255)
    mix = lambda s: sum(int(half((s >> sh) & 255, (BG >> sh) & 255) + 0.5) << sh for sh in (16, 8, 0))  # noqa: E731
    cases.append(('alpha of a PNG mixes with the background', png(2, 1, 6, 8, [[255, 0, 0, 128], [0, 255, 0, 255]]),
                  lambda x, y: mix(0xff0000) if x == 0 else 0x00ff00))
    return cases


def shot_points(path):
    """The R, G, B of every point of the host's PNG (zlib stored, filter 0): rows of 0xRRGGBB."""
    b = open(path, 'rb').read()
    i, idat, w, h = 8, b'', 0, 0
    while i < len(b):
        n, t = struct.unpack('>I4s', b[i:i + 8])
        d = b[i + 8:i + 8 + n]
        if t == b'IHDR':
            w, h = struct.unpack('>II', d[:8])
        if t == b'IDAT':
            idat += d
        i += 12 + n
    raw = zlib.decompress(idat)
    return [[int.from_bytes(raw[y * (w * 3 + 1) + 1 + x * 3:y * (w * 3 + 1) + 4 + x * 3], 'big') for x in range(w)]
            for y in range(h)]


CONF = "const HOST = 'pixel'\nconst WIDTH = 160\nconst HEIGHT = 160\nconst BACKGROUND = '#1b2340'\n"   # the smallest

# ---------------------------------------------------------------- sound files for pixel.Sound (규격 7.2)


def wav(rate, ch, bits, secs, freq, tag=1, amp=0.5, extensible=False):
    """A WAV written here: a sine of freq at amp, the same on every channel. tag 1 PCM, 3 float; extensible:
    the format tag 0xFFFE with the real tag in its subformat."""
    import math
    data = bytearray()
    for i in range(int(rate * secs)):
        v = math.sin(2 * math.pi * freq * i / rate) * amp
        for _ in range(ch):
            if tag == 3:
                data += struct.pack('<f', v)
            elif bits == 8:
                data += bytes([int(round(128 + v * 127))])
            elif bits == 16:
                data += struct.pack('<h', int(v * 32767))
            elif bits == 24:
                data += struct.pack('<i', int(v * 8388607))[:3]
            else:
                data += struct.pack('<i', int(v * 2147483647))
    align = ch * bits // 8
    if extensible:
        fmt = struct.pack('<HHIIHHHHI', 0xFFFE, ch, rate, rate * align, align, bits, 22, bits, 0) + \
            struct.pack('<H', tag) + b'\x00\x00\x00\x00\x10\x00\x80\x00\x00\xaa\x00\x38\x9b\x71'
    else:
        fmt = struct.pack('<HHIIHH', tag, ch, rate, rate * align, align, bits)
    body = b'WAVE' + b'fmt ' + struct.pack('<I', len(fmt)) + fmt + b'LIST' + struct.pack('<I', 3) + b'abc\x00' + \
        b'data' + struct.pack('<I', len(data)) + bytes(data)
    return b'RIFF' + struct.pack('<I', len(body)) + body


TONE_MP3 = open(os.path.join(HERE, 'tests_data', 'tone440.mp3'), 'rb').read()   # 0.5 s of 440 Hz, mono 44100 (LAME)
SOUNDS = {'a16.wav': wav(44100, 1, 16, 0.5, 440), 'b8.wav': wav(8000, 1, 8, 0.25, 220),
          'c24.wav': wav(48000, 2, 24, 1.0, 330), 'd32.wav': wav(22050, 2, 32, 0.1, 880, tag=3),
          'e32.wav': wav(11025, 1, 32, 0.2, 500), 'x16.wav': wav(44100, 2, 16, 0.3, 600, extensible=True),
          'tone.mp3': TONE_MP3}

HERO = png(9, 6, 6, 8, [[255, 255, 255, 255] if (x < 2 or y < 2) and (x + y) % 4 else
                        [229, 59, 59, 255] if x == 8 else [0, 0, 0, 0] for y in range(6) for x in range(9)])

# (name, files, pixel.py options, 'crc')
MOVE = """import pixel as px
func r(v) return math.round(v * 1000) / 1000 end
let a = px.Rect(6, 6, '#e53b3b').setX(20).setY(20).setDx(60).setDy(30)        -- 1 s: (80, 50)
let turn = px.Rect(16, 4, '#4fb3f0').setX(80).setY(110).setDrot(90)           -- 1 s: 90 degrees
let fade = px.Circle(6, '#f7d84a').setX(30).setY(120).setDalpha(-0.75)       -- 1 s: 0.25; later 0, and stays 0
let up = px.Circle(4, '#7fd650').setX(130).setY(120).setAlpha(0.2).setDalpha(2)   -- 0.4 s: 1, and stays 1
let flip = px.Rect(6, 4, '#f07ab4').setX(130).setY(40).setDscaleX(-2).setDscaleY(1)  -- 1 s: scaleX -1, scaleY 2
let g = px.Group().setX(80).setY(70).setDrot(180)       -- a turning group carries its children
let kid = px.Rect(4, 4, '#ffffff')
g.add(kid)
kid.setX(20)
let still = px.Rect(4, 4, '#ffffff').setX(10).setY(80).setDx(50).stopMove()     -- stopped: stays
print(a.getDx(), a.getDy(), turn.getDrot(), fade.getDalpha(), flip.getDscaleX(), flip.getDscaleY(), still.getDx())
let fps = 0
let log = {}
let made = nil
func update(dt)
    let f = px.frame()                                  -- frame f's code sees the objects at px.time() = f / FPS
    if f == 1 then fps = math.round(1 / dt) end
    if f == fps then                                    -- 1 s
        print(r(a.getX()), r(a.getY()), r(turn.getRot()), r(fade.getAlpha()), r(up.getAlpha()), r(flip.getScaleX()),
              r(flip.getScaleY()), r(g.getRot()), r(kid.getGlobalXY().x), r(kid.getGlobalXY().y), still.getX())
        made = px.Rect(2, 2, '#ffffff').setX(10).setY(150).setDx(60)     -- made at 1 s: moves from the next frame
        a.setDx(-a.getDx())                             -- turned back at 1 s
    end
    if f == fps then log:push('made:{r(made.getX())}') end
    if f == fps + fps // 2 then log:push('a:{r(a.getX())} made:{r(made.getX())}') end    -- 1.5 s: 50, 40
    if f == 4 * fps then
        print(log:join(' '), r(fade.getAlpha()), r(up.getAlpha()))
        px.quit()
    end
end
px.Timer(0.5, func(n) turn.setDrot(0) end)             -- set by a timer: counts this frame (0.5 s: 45 degrees)
px.run(update)
"""   # (both fps: the same numbers, the same picture)

SHIFT = """import pixel as px
func r(v) return math.round(v * 1000) / 1000 end
let log = {}
func note(s) log:push('{s}@{r(px.time())}') end
let a = px.Rect(8, 8, '#e53b3b').setX(10).setY(10)
print(a.shift({time = 0.5, x = 110, y = 60, rot = 90, onEnd = func(o, n) note('a{n}:{r(o.getX())},{r(o.getY())},{r(o.getRot())}') end}) == a)
let b = px.Rect(6, 6, '#4fb3f0').setX(10).setY(130)
b.shift({{time = 0.25, x = 40, scaleX = 2}, {time = 0.25, x = 10, scaleX = 1, onEnd = func(o, n) note('b{n}') end}}, 3)
let bg = px.Rect(6, 6, '#ffffff').setX(150).setY(150)
bg.shift({time = 1, x = 30, onEnd = func(o) o.setX(150) end}, math.HUGE)      -- back at the end: no frame at 30
let c = px.Circle(5, '#f7d84a').setX(20).setY(100).setDx(60).setDalpha(1)
c.shift({time = 0.5, alpha = 0})                                             -- dalpha to 0, dx goes on
let w = px.Rect(4, 4, '#7fd650').setX(0).setY(80)
w.shift({{time = 0.2}, {time = 0.2, x = 40, onEnd = func(o) return true end}, {time = 1, x = 140}})   -- true: stops
let p = px.Rect(4, 4, '#f28c28').setX(0).setY(40)
p.shift({time = 0.5, x = 100})                                               -- setDx during the step counts after it
let q = px.Rect(4, 4, '#8064d8').setX(0).setY(20).setDx(40)
q.shift({{time = 0.5, y = 50}, {time = 0.5, x = 0}})                         -- dx stops when the step of x starts
let h = px.Circle(3, '#f07ab4').setX(0).setY(60)
h.shift({time = 0.5, x = 100, onEnd = func(o) note('h') end})               -- paused for a while
let old = px.Rect(4, 4, '#ffffff').setX(70).setY(110)
old.shift({time = 0.1, x = 0, onEnd = func(o) note('old (wrong)') end})
old.shift({time = 0.1, x = 90, onEnd = func(o) note('new') end})            -- replaced: the first never ends
let s1 = px.Rect(4, 4, '#ffffff').setX(100).setY(100)
s1.shift({time = 0.1, x = 0, onEnd = func(o) note('s1 (wrong)') end})       -- stopped on the frame it ended
let s2 = px.Rect(4, 4, '#ffffff').setX(110).setY(100)
s2.shift({time = 0.1, x = 0, onEnd = func(o) note('s2 (wrong)') end})       -- removed on the frame it ended
let d = px.Rect(4, 4, '#a8adb6').setX(120).setY(20)
let dn = 0
func again(o)
    dn += 1
    note('d{dn}')
    if dn < 3 then o.shift({time = 0.1, x = o.getX() + 10, onEnd = again}) end
end
d.shift({time = 0.1, x = 130, onEnd = again})                               -- a new shift from its onEnd
let e = px.Rect(4, 4, '#ffffff').setX(50).setY(140)
let f2 = px.Rect(4, 4, '#ffffff').setX(60).setY(140)
e.shift({time = 0.2, y = 120, onEnd = func(o)
    f2.stopShift()
    note('e')
end})
f2.shift({time = 0.2, y = 120, onEnd = func(o) note('f2 (wrong)') end})    -- stopped by e's onEnd, same frame
let gone = px.Rect(4, 4).setX(5)
gone.remove()
print(gone.shift({time = 1, x = 9}) == gone)                                -- removed: checked, nothing starts
let fps = 0
func update(dt)
    let fr = px.frame()
    if fr == 1 then fps = math.round(1 / dt) end
    if fr == fps // 10 then
        s1.stopShift()
        s2.remove()
    end
    if fr == fps // 5 then p.setDx(60) end
    if fr == fps // 3 then h.pauseShift() end
    if fr == fps then h.resumeShift() end
    if fr == fps // 5 then note('a mid {r(a.getX())},{r(a.getY())}') end
    if fr == fps // 2 then note('c {r(c.getX())} {r(c.getAlpha())} {c.getDalpha()} {c.getDx()} p {r(p.getX())} q {r(q.getX())},{r(q.getY())}') end
    if fr == fps then note('bg {r(bg.getX())} p {r(p.getX())} q {r(q.getX())} {q.getDx()} w {r(w.getX())}') end
    if fr == 2 * fps then
        note('bg {r(bg.getX())} w {r(w.getX())} h {r(h.getX())}')
        print(log:join(' '))
        px.quit()
    end
end
px.run(update)
"""   # (60, 30 fps: the same numbers, the same picture; at 30 fps 0.25 s steps take 8, then 7 frames)


DRAW = [
    ('Circle and Rect: fill, line, line only, line width, sizes 0', {'main.sf': """import pixel as px
px.Circle(20, '#ffcc00').setX(30).setY(30).setLineColor('#ffffff').setLineWidth(3)
px.Circle(12, nil).setX(80).setY(30).setLineColor('#7fd650')
px.Circle(0, '#ffffff').setX(110).setY(30)
px.Circle(5).setX(130).setY(30)
let r = px.Rect(40, 20, '#e53b3b').setX(30).setY(80)
r.setLineColor('#ffffff').setLineWidth(2)
px.Rect(30, 10, nil).setX(90).setY(80).setLineColor('#4fb3f0').setLineWidth(20)
px.Rect(0, 10, '#ffffff').setX(130).setY(80)
let k = px.Rect(5, 5, '#ffffff').setX(140).setY(120)
k.setWidth(15).setHeight(3).setColor('#f07ab4')
print(r.getColor(), r.getLineColor(), r.getLineWidth(), r.getWidth(), r.getHeight(), k.getWidth())
print(px.Circle(3).getColor(), px.Circle(3, '#ABCDEF').getColor(), px.Circle(7).getRadius(), px.Circle(7).getLineWidth())
"""}, [], 'crc'),
    ('turning, scaling, flipping, alpha', {'hero.png': HERO, 'main.sf': """import pixel as px
for k = 0, 7 do
    px.Image('hero.png').setX(12 + k * 18).setY(14).setRot(k * 45)
end
px.Image('hero.png').setX(14).setY(40).setScaleX(2).setScaleY(3)
px.Image('hero.png').setX(44).setY(40).setScaleX(-2).setScaleY(2)
px.Image('hero.png').setX(74).setY(40).setScaleX(2).setScaleY(-2)
px.Image('hero.png').setX(104).setY(40).setScaleX(0)
px.Image('hero.png').setX(134).setY(40).setScaleX(1.5).setScaleY(1.5).setRot(30)
px.Rect(60, 20, '#ffffff').setX(40).setY(80)
px.Rect(60, 20, '#e53b3b').setX(50).setY(85).setAlpha(0.5)
px.Rect(60, 20, '#00ff00').setX(60).setY(90).setAlpha(0)
let a = px.Circle(10, '#4fb3f0').setX(120).setY(90).setAlpha(0.25)
print(a.getAlpha(), a.getScaleX(), a.getRot(), a.getX(), a.getY())
let big = px.Rect(4, 4, '#f7d84a').setX(80).setY(130).setRot(720.5).setScaleX(10).setScaleY(4)
print(big.getRot(), big.getScaleX())
px.Rect(10, 10, '#ffffff').setX(1e15).setY(0 / 0)
px.Circle(1000000, '#000000').setX(-2000000)
"""}, [], 'crc'),
    ('DotMap: rows, size, point, clear, getPoint', {'main.sf': """import pixel as px
let R = '#ff0000'
let G = '#00ff00'
let dm = px.DotMap({{R, nil, G}, {nil, '#0000FF', nil}, {G, G, G}})
dm.setX(30).setY(30).setScaleX(8).setScaleY(8)
print(dm.getWidth(), dm.getHeight(), dm.getPoint(0, 0), dm.getPoint(1, 0), dm.getPoint(1, 1), dm.getPoint(3, 0))
print(dm.getPoint(-1, 0), dm.getPoint(0.9, 0.9), dm.getPoint(2.5, 2.2))
let c = px.DotMap(16, 8).setX(100).setY(30).setScaleX(3).setScaleY(3)
print(c.getPoint(0, 0))
c.clear('#ffffff')
c.point(0, 0, nil)
c.point(15, 7, '#e53b3b').point(16, 0, R).point(-1, 0, R)
for i = 0, 7 do
    c.point(i * 2, i, '#000000')
end
print(c.getPoint(0, 0), c.getPoint(15, 7), c.getPoint(1, 1))
let clear = px.DotMap(4, 4).setX(140).setY(80)
clear.clear('#7fd650').clear()
print(clear.getPoint(2, 2))
"""}, [], 'crc'),
    ('Text: lines, wrapping, setText, color, other letters', {'main.sf': """import pixel as px
let t = px.Text('HELLO\\nPIXEL').setX(40).setY(20)
print(t.getWidth(), t.getHeight(), t.getColor())
let w = px.Text('THE QUICK BROWN FOX JUMPS OVER THE LAZY DOG', '#f7d84a').setX(80).setY(60)
w.setWidth(64)
print(w.getWidth(), w.getHeight())
let long = px.Text('ABCDEFGHIJKLMNOPQRSTUVWXYZ', '#7fd650').setWidth(40).setX(120).setY(110)
print(long.getWidth(), long.getHeight())
let s = px.Text('', '#ffffff').setX(20).setY(100)
print(s.getWidth(), s.getHeight())
s.setText('SCORE 10').setColor('#4fb3f0')
print(s.getText(), s.getWidth(), s.getHeight(), s.getColor())
px.Text('가 A', '#ffffff').setX(20).setY(130).setScaleX(2).setScaleY(2)
w.setWidth()
print(w.getWidth(), w.getHeight())
w.setWidth(64)
"""}, [], 'crc'),
    ('Group: add, places, nesting, turning, alpha, order, clear, remove', {'main.sf': """import pixel as px
let g = px.Group().setX(50).setY(50)
let a = px.Rect(20, 20, '#7fd650').setX(100).setY(100)
let b = px.Circle(6, '#4fb3f0')
print(a.getX(), a.getY())
g.add(a, b)
print(a.getX(), a.getY(), g.getNumChildren(), isSame(g.getChild(0), a), g.getChild(2))
b.setX(25)
g.setRot(45).setScaleX(1.5).setScaleY(1.5).setAlpha(0.5)
let inner = px.Group()
g.add(inner)
inner.setX(-25)
inner.add(px.Rect(6, 6, '#ffffff'))
inner.setRot(45)
let h = px.Group().setX(120).setY(120)
let top = px.Rect(16, 16, '#e53b3b')
let low = px.Rect(16, 16, '#f7d84a')
h.add(top, low)
low.setX(6).setY(6)
top.toFront()
print(isSame(h.getChild(1), top))
low.toFront()
top.toBack()
let gone = px.Group().setX(120).setY(30)
gone.add(px.Rect(10, 10, '#ffffff'), px.Rect(10, 10, '#ffffff').setX(15))
let kids = gone.getChild(0)
gone.remove()
print(gone.getNumChildren(), kids.getX())
let emptied = px.Group().setX(20).setY(130)
emptied.add(px.Circle(5, '#ffffff'), px.Circle(5, '#ffffff').setX(12))
emptied.clear()
print(emptied.getNumChildren())
h.add(a)
print(g.getNumChildren(), h.getNumChildren(), a.getX())
a.setX(-20)
"""}, [], 'crc'),
    ('update methods: order, true removes, made and removed during the phase', {'main.sf': """import pixel as px
let log = {}
let others = {}
class Mover(px.Rect)
    let name = ''
    func init(name, x)
        super.init(8, 8, '#ffffff')
        self.name = name
        self.setX(x).setY(40)
    end
    func update(dt)
        log:push('{px.frame()}{self.name}')
        self.setY(self.getY() + 10)
        if self.name == 'b' and px.frame() == 2 then return true end
        if self.name == 'c' and px.frame() == 1 then
            others[0].remove()
            Mover('n', 120)
        end
        return false
    end
end
let a = Mover('a', 20)
Mover('b', 50)
Mover('c', 80)
others:push(a)
let g = px.Group().setX(0).setY(0)
let inside = Mover('g', 0)
g.add(inside)
inside.setX(140).setY(100)
func update(dt)
    log:push('{px.frame()}run')
    if px.frame() == 4 then
        print(log:join(' '))
        px.quit()
    end
end
px.run(update)
"""}, [], 'crc'),
    ('the default screen, 640 x 480, black', {
        'config.sf': "const HOST = 'pixel'\n",
        'main.sf': "import pixel as px\npx.Rect(640, 480, nil).setLineColor('#ffffff')\nprint(px.width(), px.height())\n"},
     [], 'crc'),
    ('the largest screen, 800 x 800', {
        'config.sf': "const HOST = 'pixel'\nconst WIDTH = 800\nconst HEIGHT = 800\nconst BACKGROUND = '#1e6b3a'\n",
        'main.sf': "import pixel as px\npx.Circle(390, nil).setLineColor('#ffffff')\nprint(px.width(), px.height())\n"},
     [], 'crc'),
    ('frames, buttons, pressed and released', {'main.sf': """import pixel as px
let log = {}
let box = px.Rect(10, 10, '#ffffff')
func update(dt)
    for b in {'left', 'a'} do
        if px.pressed(b) then log:push('{px.frame()}+{b}') end
        if px.released(b) then log:push('{px.frame()}-{b}') end
    end
    box.setX(px.frame() * 10)
    if px.frame() == 6 then
        print(log:join(' '), px.time() * 60, dt * 60)
        px.quit()
    end
end
px.run(update)
"""}, ['--buttons', 'left,left+a,a,,a'], 'crc'),
    ('keys, mouse and touch from --keys, --mouse, --touch (a finger is the mouse when no button is down)',
     {'main.sf': """import pixel as px
let log = {'top {px.mouseX()},{px.mouseY()} {px.keyDown('space')} {px.mouseDown('left')} {len(px.touches())}'}
let cursor = px.Rect(3, 3, '#ffffff')
func update(dt)
    let s = '{px.frame()}'
    for k in {'space', 'shift', 'f12', '0', 'a'} do
        if px.keyPressed(k) then s = '{s} +{k}' end
        if px.keyReleased(k) then s = '{s} -{k}' end
    end
    for b in {'left', 'right', 'middle'} do
        if px.mousePressed(b) then s = '{s} +m{b}' end
        if px.mouseReleased(b) then s = '{s} -m{b}' end
    end
    if px.keyDown('shift') then s = '{s} shift' end
    if px.mouseDown('right') then s = '{s} right' end
    if px.mouseWheel() ~= 0 then s = '{s} w{px.mouseWheel()}' end
    s = '{s} @{px.mouseX()},{px.mouseY()}'
    for t in px.touches() do
        s = '{s} t{t.id}:{t.phase}:{t.x},{t.y}'
        px.Circle(2, '#e53b3b').setX(t.x).setY(t.y)
    end
    cursor.setX(px.mouseX()).setY(px.mouseY())
    log:push(s)
    if px.frame() == 8 then
        print(log:join(' | '))
        px.quit()
    end
end
px.run(update)
"""},
     ['--keys', 'space,space+shift,,f12+0', '--mouse', '100:50,100:50+left,left+right,middle+wheel=2,-3:400+wheel=-1.5',
      '--touch', ',1@10:20,1@11:20+2@30:40,2@31:40,,5@200:100'], 'crc'),
    ('pixel.Display: the parent of every kind; hide and show', {'hero.png': HERO, 'main.sf': """import pixel as px
let all = {px.Image('hero.png'), px.DotMap(2, 2), px.Circle(8, '#e53b3b'), px.Rect(10, 10, '#ffffff'),
           px.Text('HI'), px.Group()}
print(all:map(func(o) return isObj(o, px.Display) end):join(' '), type(px.Display), isObj(5, px.Display))
class Ship(px.Rect)
    func init() super.init(12, 6, '#4fb3f0') end
end
print(isObj(Ship(), px.Display), isObj(Ship(), px.Rect))
let a = px.Circle(10, '#f7d84a').setX(30).setY(40).setAlpha(0.5)
a.hide()
print(a.getAlpha())
a.hide()
a.show()
print(a.getAlpha())
a.show()
print(a.getAlpha())
let b = px.Rect(20, 20, '#7fd650').setX(80).setY(40).hide()
print(b.getAlpha())
let c = px.Rect(20, 20, '#ffffff').setX(120).setY(40).hide().setAlpha(0.25)
print(c.getAlpha())
let d = px.Rect(20, 20, '#f07ab4').setX(120).setY(70).setAlpha(0.8).hide().setAlpha(0.25)
d.show()
print(d.getAlpha())
let g = px.Group().setX(60).setY(110)
g.add(px.Circle(12, '#e53b3b'), px.Circle(12, '#4fb3f0'))
g.getChild(1).setX(30)
g.hide()
print(g.getAlpha(), g.getChild(0).getAlpha())
let h = px.Group().setX(60).setY(140)
h.add(px.Rect(40, 8, '#ffffff'))
h.hide().show()
print(pcall(a.setAlpha, 2))
"""}, [], 'crc'),
    ('getGlobalXY and globalToLocal: groups, turning, scaling', {'main.sf': """import pixel as px
func r(v) return math.round(v * 1000) / 1000 end
func p(t) return if t == nil then 'nil' else '{r(t.x)},{r(t.y)}' end
let g = px.Group().setX(80).setY(70).setRot(90).setScaleX(2).setScaleY(2)
let box = px.Rect(10, 6, '#7fd650')
g.add(box)
box.setX(20).setRot(30)
print(p(box.getGlobalXY()), p(box.getGlobalXY(5, 3)), p(g.getGlobalXY()), p(g.getGlobalXY(20, 0)))
for q in {{-5, -3}, {5, -3}, {5, 3}, {-5, 3}} do     -- a red point on each corner of the box, as drawn
    let w = box.getGlobalXY(q[0], q[1])
    px.Circle(0, '#e53b3b').setX(w.x).setY(w.y)
end
let w = box.getGlobalXY(5, 3)
print(p(box.globalToLocal(w.x, w.y)), p(g.globalToLocal(80, 110)))
print(p(px.Rect(4, 4).setScaleX(0).globalToLocal(0, 0)), p(px.Circle(2).getGlobalXY()))
print(pcall(box.getGlobalXY, 1))
let outer = px.Group().setX(40).setY(130)
let inner = px.Group()
outer.add(inner)
inner.setX(30).setRot(-90)
let dot = px.Circle(3, '#f7d84a')
inner.add(dot)
dot.setX(10)
let gp = dot.getGlobalXY()
print(p(gp))
px.Rect(9, 9, nil).setLineColor('#ffffff').setX(gp.x).setY(gp.y)     -- a frame around the dot
"""}, [], 'crc'),
    ('pixel.Timer: timing by frames, count, math.HUGE, true ends, pause, resume, remove, made late', {'main.sf': """import pixel as px
let log = {}
let rows = {=}
func note(name, n)                          -- a log entry and a point: one row a timer, x the frame
    log:push('{name}{n}@{px.frame()}')
    if not rows:has(name) then rows[name] = 10 + len(rows) * 12 end
    px.Rect(2, 6, '#f7d84a').setX(px.frame() + 5).setY(rows[name])
end
let a = px.Timer(0.5, func(n) note('a', n) end, 3)       -- 30 60 90
px.Timer(0.005, func(n) note('b', n) end, 2)                 -- shorter than a frame: 1 2
px.Timer(0.025, func(n) note('c', n) end, 4)                -- a frame and a half: 2 3 5 6
px.Timer(0.1, func(n)                                    -- 6 12, then true ends it
    note('d', n)
    if n == 1 then px.Timer(0.005, func(m) note('e', m) end) end   -- made in a callback: next frame, 7
    return n == 2
end, math.HUGE)
let f = px.Timer(0.05, func(n) note('f', n) end, math.HUGE).pause()
px.Timer(0.2, func(n) f.resume() end)                    -- 12: f counts from 13 on: 15 18 21
let hold = {}
hold:push(px.Timer(0.15, func(n)                          -- 9 18 27, removes itself on the third
    note('g', n)
    if n == 3 then hold[0].remove() end
end, math.HUGE))
px.Timer(0.35, func(n) f.remove() end)                    -- 21, after f's call (made later)
func update(dt)
    if px.frame() == 40 then px.Timer(0.05, func(n) note('h', n) end) end   -- made in update: 43
    if px.frame() == 95 then
        print(log:join(' '))
        print(isObj(a, px.Timer), a.pause() == a, a.resume() == a, px.time())
        px.quit()
    end
end
px.run(update)
"""}, [], 'crc'),
    ('addTimer and removeAfter: a timer of an object ends with it', {'main.sf': """import pixel as px
let log = {}
func note(s) log:push('{s}@{px.frame()}') end
let box = px.Rect(20, 20, '#4fb3f0').setX(30).setY(40)
let bt = box.addTimer(0.05, func(n)                        -- 3 6 9 12, then the box is removed
    box.setRot(box.getRot() + 15)
    note('box{n}')
end, math.HUGE)
print(box.removeAfter(0.2) == box)                       -- 12 (made after bt: bt's call comes first)
let g = px.Group().setX(100).setY(40)
let inner = px.Circle(6, '#e53b3b')
g.add(inner)
inner.addTimer(0.1, func(n) note('in{n}') end, math.HUGE)    -- 6 12, then g.clear() at 15 ends it
px.Timer(0.25, func(n) g.clear() end)
let gone = px.Rect(4, 4, '#ffffff')
gone.remove()
let never = gone.addTimer(0.01, func(n) note('never') end)     -- a removed object's: ended at once
gone.removeAfter(0.01)                                     -- nothing
let blink = px.Rect(12, 12, '#7fd650').setX(40).setY(110)
blink.addTimer(0.1, func(n)                              -- a hidden object's timers go on
    if n % 2 == 1 then blink.hide() else blink.show() end
    note('blink{n}')
end, 4)
px.Circle(8, '#f07ab4').setX(110).setY(110).removeAfter(1)    -- 60: after the last frame here
func update(dt)
    if px.frame() == 40 then
        print(log:join(' '))
        print(isObj(bt, px.Timer), isObj(never, px.Timer), g.getNumChildren(), blink.getAlpha())
        px.quit()
    end
end
px.run(update)
"""}, [], 'crc'),
    ('timers alone keep the frames going; a paused one does not', {'main.sf': """import pixel as px
px.Timer(0.1, func(n) px.Circle(n * 8, nil).setLineColor('#ffffff') end, 3)   -- 6 12 18: the last frame is 18
px.Timer(0.01, func(n) print('paused') end).pause()
"""}, [], 'crc'),
    ('timer and drawing edges: 1/60 s, resume order, a turned circle, huge scales, the right edge', {'main.sf': """import pixel as px
let log = {}
func note(s) log:push('{s}@{px.frame()}') end
px.Timer(1 / 60, func(n) note('tick{n}') end, 2)                 -- one frame (1/60 * 60 is a hair over 1): 1 2
let late = nil
px.Timer(0.2, func(n) late.resume() end)                         -- 12, made before the timer it resumes
late = px.Timer(0.05, func(n) note('late') end).pause()          -- counts from 13: 15
let early = px.Timer(0.05, func(n) note('early') end).pause()    -- made before its resumer: also 15
px.Timer(0.2, func(n) early.resume() end)
for k, r in {0, 3, 45} do                                        -- scale 2 turned: the same circle each time
    px.Circle(4, '#ffffff').setX(30 + k * 40).setY(40).setScaleX(2).setScaleY(2).setRot(r)
end
let huge = px.Rect(4, 4, '#ffffff').setScaleX(1e200).setScaleY(1e200)     -- no finite way back: not drawn
px.DotMap({{'#ffffff', '#e53b3b'}}).setScaleX(1e308).setScaleY(1e-308)    -- finite, drawn: a line one point high
print(huge.globalToLocal(0, 0), px.Rect(2, 2).setX(1e308).setY(1e308).globalToLocal(0, 0) ~= nil)
px.Rect(10, 10, '#e53b3b').setX(153.5).setY(153.5)                -- over the right and bottom edges
func deep(n)        -- addTimer at the limit of calls made inside calls (명세 5.5): that message, once placed
    if n == 0 then return px.Rect(1, 1).addTimer(1, func() end) end
    let _ok, v = pcall(deep, n - 1)
    return v                                    -- the timer, or the first error, passed up
end
let depth = 150
while type(deep(depth)) ~= 'str' do depth += 1 end
print(deep(depth))
func update(dt)
    if px.frame() == 20 then
        print(log:join(' '))
        px.quit()
    end
end
px.run(update)
"""}, [], 'crc'),
    ('pixel.Sound: lengths, isPlaying by the frames, loop, stop, volume, 16 at once', dict(SOUNDS, **{'main.sf': """import pixel as px
for n in {'a16.wav', 'b8.wav', 'c24.wav', 'd32.wav', 'e32.wav', 'x16.wav', 'tone.mp3'} do
    print(n, math.round(px.Sound(n).getLength() * 10000) / 10000)
end
let a = px.Sound('a16.wav')
print(a.play() == a, a.isPlaying(), a.getVolume(), a.setVolume(0.25).getVolume())
let m = px.Sound('tone.mp3').play(true)                 -- over and over until stop()
class Quiet(px.Sound)
    func init() end                                     -- no super.init: not a sound
end
let q = Quiet()
print(q.play() == q, q.isPlaying(), q.getLength(), isObj(q, px.Sound))
let b = px.Sound('b8.wav').play()                       -- 0.25 s from frame 0: frames 0 to 14 (15 / 60 = 0.25)
px.Sound('a16.wav').play()                              -- with no variable: it plays on
let log = {}
func update(dt)
    let f = px.frame()
    if f == 14 or f == 15 then log:push('{f}:{b.isPlaying()}') end
    if f == 30 then log:push('a:{a.isPlaying()}') end   -- 0.5 s: over at frame 30
    if f == 35 then
        m.stop()
        log:push('stop:{m.isPlaying()}')
        let c = px.Sound('c24.wav')
        c.play().play()                                 -- the same sound twice at once
        c.stop()                                        -- both stop
        log:push('two:{c.isPlaying()}')
    end
    if f == 40 then                                     -- 17 at once: the oldest stops
        let first = px.Sound('c24.wav').play()
        let many = {}
        for _ = 1, 16 do many:push(px.Sound('c24.wav').play()) end
        log:push('cap:{first.isPlaying()},{many[0].isPlaying()},{many[15].isPlaying()}')
    end
    if f == 45 then
        print(log:join(' '), m.isPlaying())
        px.quit()
    end
end
px.run(update)
"""}), [], 'crc'),
    ('changes a second (setDx ...), 60 fps', {'main.sf': MOVE}, [], 'crc'),
    ('changes a second (setDx ...), 30 fps: the same as at 60', {'main.sf': MOVE, 'config.sf': CONF + 'const FPS = 30\n'},
     [], 'crc'),
    ('shift: steps, loops, onEnd(o, n), true stops, replaced, stopped, removed, paused, 60 fps', {'main.sf': SHIFT}, [], 'crc'),
    ('shift at 30 fps: the same as at 60', {'main.sf': SHIFT, 'config.sf': CONF + 'const FPS = 30\n'}, [], 'crc'),
    ('setXY, setScale, and shift with scale (both ways)', {'main.sf': """import pixel as px
let a = px.Rect(10, 6, '#7fd650').setXY(40, 30).setScale(3)
let b = px.Rect(10, 6, '#4fb3f0').setX(40).setY(80).setScaleX(3).setScaleY(3)
let c = px.Circle(4, '#e53b3b').setXY(120, 50).setScale(1)
c.shift({{time = 0.5, scale = 4}, {time = 0.5, scaleX = 2}})
px.Text('XY', '#ffffff').setXY(120, 120).setScale(2).setRot(30)
func update(dt)
    if px.frame() == 30 then
        print(c.getScaleX(), c.getScaleY())
    end
    if px.frame() == 60 then
        print(a.getX(), a.getY(), a.getScaleX(), a.getScaleY(), b.getScaleX(), c.getScaleX(), c.getScaleY())
        px.quit()
    end
end
px.run(update)
"""}, [], 'crc'),
    ('a shift alone keeps the frames going; a paused one does not', {'main.sf': """import pixel as px
px.Rect(10, 10, '#7fd650').setX(20).setY(80).shift({time = 0.5, x = 140})     -- the last frame is 30
px.Rect(4, 4, '#ffffff').shift({time = 1, rot = 90}).pauseShift()           -- paused: nothing to do
"""}, [], 'crc'),
    ('removeWhenOut: out of the screen (its box, the anchor, turned), a margin, groups, nothing drawn, hidden, '
     'asked again, removed', {'main.sf': """import pixel as px
let last = {=}
class W(px.Rect)                                             -- notes the last frame it is on the screen
    let name = ''
    func init(name, w, h)
        super.init(w, h, '#ffffff')
        self.name = name
    end
    func update(dt) last[self.name] = px.frame() end
end
class G(px.Group)
    let name = ''
    func init(name)
        super.init()
        self.name = name
    end
    func update(dt) last[self.name] = px.frame() end
end
func report()
    let ks = {}
    for k, v in last do ks:push('{k}={v}') end
    ks:sort()
    print(ks:join(' '))
end
let a = W('a', 10, 10).setXY(150, 20).setDx(60)               -- its box 12 wide: out at x 166, frame 16
print(a.removeWhenOut() == a)
W('b', 10, 10).setXY(150, 40).setDx(60).removeWhenOut(20)     -- margin 20: x 186, frame 36
W('c', 10, 10).setAnchor(0, 0).setXY(10, 60).setDx(-60).removeWhenOut()   -- anchor 0: x -12, frame 22
W('d', 20, 4).setRot(90).setXY(40, 10).setDy(-60).removeWhenOut()   -- turned: 22 high, frame 22
W('d0', 20, 4).setXY(60, 10).setDy(-60).removeWhenOut()       -- not turned: 6 high, frame 14
let g = G('g').setXY(80, 100).setDx(240).removeWhenOut()      -- 4 a frame
let gl = W('gl', 10, 10)
let gr = W('gr', 10, 10).removeWhenOut()
g.add(gl, gr)
gl.setX(-30)                                                -- the group goes with gl: frame 29
gr.setX(30)                                                 -- 14
let g2 = G('g2').setXY(200, 140).removeWhenOut()             -- out with its child at once: 1
g2.add(W('g2k', 4, 4).removeWhenOut())
G('empty-out').setXY(170, 80).removeWhenOut()                 -- no children: its (0, 0)
G('empty-in').setXY(150, 80).removeWhenOut()
W('hid', 6, 6).setXY(-20, 120).hide().removeWhenOut()         -- hidden or not
W('twice', 6, 6).setXY(-10, 130).removeWhenOut(100).removeWhenOut()   -- the last margin
W('far', 6, 6).setXY(-30, 150).setDx(60).removeWhenOut(40)    -- made outside, in its margin: comes in
let gone = W('gone', 4, 4)
gone.remove()
print(gone.removeWhenOut(3) == gone)                          -- removed: nothing
func update(dt)
    if px.frame() == 40 then
        report()
        print(g.getNumChildren())
        px.quit()
    end
end
px.run(update)
"""}, [], 'crc'),
    ('removeWhenOut of a group: out when its last child is (children gone out on two sides), a group in it, turned, '
     'a child its clip hides does not count', {'main.sf': """import pixel as px
let last = {=}
let kids = {=}
class G(px.Group)
    let name = ''
    func init(name)
        super.init()
        self.name = name
    end
    func update(dt)
        last[self.name] = px.frame()
        kids[self.name] = self.getNumChildren()
    end
end
let g1 = G('g1').setXY(80, 40).removeWhenOut()                -- still: a out at 43 (right), b at 87 (left)
let a = px.Rect(10, 10, '#ffffff')
let b = px.Rect(10, 10, '#e53b3b')
g1.add(a, b)
a.setDx(120)
b.setDx(-60)
let g2 = G('g2').setXY(80, 100).setDx(60).removeWhenOut()     -- the rect in its group in it: 126
let s = px.Group()
g2.add(s)
let deep = px.Rect(10, 10, '#4fb3f0')
s.add(deep)
deep.setX(-40)
let g3 = G('g3').setXY(30, 80).setRot(90).setDy(60).removeWhenOut()   -- turned: its child 50 below, 36
let c = px.Rect(10, 10, '#7fd650')
g3.add(c)
c.setX(50)
let g4 = G('g4').setXY(150, 130).setDx(60).setClip(20, 20).removeWhenOut()   -- 16: q is on the screen, clipped
let p = px.Rect(10, 10, '#f7d84a')
let q = px.Rect(10, 10, '#f07ab4')
g4.add(p, q)
q.setX(-100)
func update(dt)
    let f = px.frame()
    if f == 44 then print(f, kids['g1']) end
    if f == 130 then
        let ks = {}
        for k, v in last do ks:push('{k}={v}') end
        ks:sort()
        print(ks:join(' '))
        px.quit()
    end
end
px.run(update)
"""}, [], 'crc'),
    ('removeWhenOut in scenes: a clip, the ui layer, a transition does not count, a hidden scene waits',
     {'main.sf': """import pixel as px
let last = {=}
class W(px.Rect)                                             -- notes the last frame it is on the screen
    let name = ''
    func init(name, w, h)
        super.init(w, h, '#ffffff')
        self.name = name
    end
    func update(dt) last[self.name] = px.frame() end
end
class G(px.Group)
    let name = ''
    func init(name)
        super.init()
        self.name = name
    end
    func update(dt) last[self.name] = px.frame() end
end
func report()
    let ks = {}
    for k, v in last do ks:push('{k}={v}') end
    ks:sort()
    print(ks:join(' '))
end
class S1(px.Scene)
    func init()
        super.init()
        W('keep', 20, 20).setXY(80, 80).removeWhenOut()       -- slid out with its scene: stays
        W('slow', 10, 10).setXY(150, 120).setDx(60).removeWhenOut()   -- hidden at x 164 until 40: 42
    end
end
class S2(px.Scene)
    func init()
        super.init()
        let c = G('clip').setXY(150, 40).setDx(60).setClip(10, 10).removeWhenOut()   -- what its clip shows: 18
        c.add(W('ck', 30, 10))
        let n = G('noclip').setXY(150, 60).setDx(60).removeWhenOut()   -- 29
        n.add(W('nk', 30, 10))
        W('ui', 10, 10).setLayer('ui').setXY(150, 140).setDx(60).removeWhenOut()   -- 19
    end
end
px.goto(S1)
func update(dt)
    let f = px.frame()
    if f == 3 then
        px.goto(S2, 'slideLeft', 0.2)
    elseif f == 40 then
        px.goto(S1)
    elseif f == 70 then
        report()
        px.quit()
    end
end
px.run(update)
"""}, [], 'crc'),
    ('movement alone keeps the frames going', {'main.sf': """import pixel as px
px.Rect(10, 10, '#7fd650').setX(20).setY(80).setDx(120).removeAfter(0.5)   -- the last frame is 30
px.Rect(4, 4, '#ffffff').setDrot(30).stopMove()                            -- stopped: nothing to do
"""}, [], 'crc'),
    ('effects: wave over the values (getX stays, getGlobalXY moves), its rounds, onEnd after the shift\'s, '
     'flash (a group\'s first, alpha kept), blink, both, stopped, shown on the frame it is called',
     {'config.sf': "const HOST = 'pixel'\nconst WIDTH = 320\nconst HEIGHT = 200\nconst BACKGROUND = '#1b2340'\n", 'main.sf': """import pixel as px
func r(v) return math.round(v * 1000) / 1000 end
func gx(o) return r(o.getGlobalXY().x) end
func gy(o) return r(o.getGlobalXY().y) end
let log = {}
func note(s) log:push('{px.frame()}:{s}') end
-- wave over the values: getX stays, the drawn place (getGlobalXY) moves
let a = px.Rect(8, 8, '#e53b3b').setXY(20, 20)
print(a.wave({time = 1, x = 40}, 2) == a)
let b = px.Rect(6, 6, '#4fb3f0').setXY(20, 50).setDx(30)                    -- moves while it waves
b.wave({time = 0.4, y = -10, onEnd = func(o) note('b end {r(o.getX())},{r(o.getY())}') end})
let c = px.Circle(4, '#f7d84a').setXY(20, 80)                                -- shift and wave end on one frame
c.shift({time = 0.4, x = 120, onEnd = func(o, n) note('c shift') end})
c.wave({time = 0.4, scale = 2, onEnd = func(o) note('c wave') end})
let d = px.Rect(4, 4, '#7fd650').setXY(150, 20)
let dn = 0
func again(o)
    dn += 1
    note('d{dn}')
    if dn < 3 then o.wave({time = 0.1, rot = 90, onEnd = again}) end      -- a new wave from its onEnd stays
end
d.wave({time = 0.1, rot = 90, onEnd = again})
let e = px.Rect(4, 4, '#ffffff').setXY(100, 120)
e.wave({time = 0.001, y = 10, onEnd = func(o) note('e end') end})         -- shorter than two frames: two
let s = px.Rect(4, 4, '#ffffff').setXY(200, 20)
s.wave({time = 1, x = 40, onEnd = func(o) note('s (wrong)') end}, math.HUGE)
let lamp = px.Circle(10, '#f28c28').setXY(260, 40).wave({time = 1, alpha = 0.3})
let gw = px.Group().setXY(200, 150).wave({time = 1, x = 20})               -- a group's wave carries its children
let kid = px.Rect(4, 4, '#ffffff')
gw.add(kid)
let gone = px.Rect(4, 4)
gone.remove()
print(gone.wave({time = 1, x = 9}) == gone, gone.flash('#ffffff', 1) == gone, gone.blink(1) == gone)
-- flash and blink (quits on frame 30, 60 fps)
let g = px.Group().setXY(40, 150).flash('#ffffff', 0.4, math.HUGE)         -- halves of 12: on at 30
let k = px.Rect(10, 10, '#e53b3b').flash('#00ff00', 0.1, math.HUGE)
let gc = px.Circle(6, '#4fb3f0')
g.add(k, gc)
gc.setX(16)
let g2 = px.Group().setXY(90, 150).flash('#ffffff', 0.3, math.HUGE)        -- halves of 9: off at 30
let k2 = px.Rect(10, 10, '#4fb3f0').flash('#ff0000', 1)                      -- on 1 to 30
let gc2 = px.Circle(6, '#7fd650')
g2.add(k2, gc2)
gc2.setX(16)
px.Text('HIT', '#ffffff').setXY(140, 150).flash('#ff3030', 1)
px.Rect(12, 8, nil).setXY(170, 150).setLineColor('#ffffff').setLineWidth(2).flash('#f7d84a', 1)
px.Rect(8, 8, '#7fd650').setXY(140, 175).setAlpha(0.5).flash('#ffffff', 1)  -- its alpha kept
px.Rect(8, 8, '#e53b3b').setXY(160, 175).blink(0.2, math.HUGE)              -- halves of 6: hidden at 30
px.Rect(8, 8, '#4fb3f0').setXY(175, 175).blink(0.3, math.HUGE)              -- shown at 30
px.Rect(8, 8, '#f07ab4').setXY(190, 175).flash('#ffffff', 1).blink(0.3, math.HUGE)   -- both: shown, white
let stopped = px.Rect(8, 8, '#a8adb6').setXY(205, 175).flash('#ffffff', 1).blink(0.2, math.HUGE)
let late = px.Rect(8, 8, '#8064d8').setXY(220, 175)
let hid = px.Rect(8, 8, '#ffffff').setXY(235, 175).hide().blink(0.1, 2)     -- hide() stays after a blink
func update(dt)
    let f = px.frame()
    if f <= 2 then note('e {gy(e)}') end
    if f == 12 then note('b {r(b.getX())},{r(b.getY())} at {gx(b)},{gy(b)} c scale {c.getScaleX()}') end
    if f == 15 then
        note('a {a.getX()} at {gx(a)}')
        s.stopWave()
        note('s at {gx(s)}')
        stopped.stopFlash().stopBlink()
    end
    if f == 30 then
        late.flash('#ffffff', 0.5)                                         -- shows on the frame it is called
        note('a at {gx(a)} kid at {gx(kid)} lamp {lamp.getAlpha()} gw {gw.getX()}')
        print(log:join(' '))
        px.quit()
    end
end
px.run(update)
"""}, [], 'crc'),
    ('a flash alone keeps the frames going, to its end',
     {'main.sf': """import pixel as px
px.Rect(10, 10, '#7fd650').setX(40).setY(80).flash('#ffffff', 0.1, 3)   -- on 1-3, 7-9, 13-15; 16 as it was
"""}, [], 'crc'),
    ('a blink alone keeps the frames going, to its end', {'main.sf': """import pixel as px
px.Rect(10, 10, '#7fd650').setX(40).setY(80).blink(0.1, 2)              -- hidden 1-3, 7-9; 10 shown
"""}, [], 'crc'),
    ('a wave alone keeps the frames going, to its end', {'main.sf': """import pixel as px
px.Rect(10, 10, '#7fd650').setX(40).setY(80).wave({time = 0.5, x = 60})  -- frame 30 where it was
"""}, [], 'crc'),
    ('the status layer (--overlay)', {'main.sf': """import pixel as px
let g = px.Group()
g.add(px.Rect(20, 20, '#ffffff'), px.Circle(5, '#e53b3b'))
px.Text('UNDER THE LAYER', '#7fd650').setX(40).setY(10)
px.DotMap(4, 4).remove()
func update(dt)
    if px.frame() == 3 then px.quit() end
end
px.run(update)
"""}, ['--overlay'], 'crc'),
    ('import pixel without as', {'main.sf': "import pixel\npixel.Circle(10, '#ffffff')\nprint(pixel.width())\n"},
     [], 'crc'),
    ('anchors: every kind, turned, scaled, flipped, in a turned group, a wave, a circle about a far point, '
     'values, getGlobalXY, kept on a wrong argument', {'hero.png': HERO, 'main.sf': """import pixel as px
func r(v) return math.round(v * 1000) / 1000 end
func p(t) return if t == nil then 'nil' else '{r(t.x)},{r(t.y)}' end
func mark(x, y) px.Rect(1, 1, '#ffffff').setXY(x + 0.5, y + 0.5) end     -- the point (x, y)
let a = px.Rect(20, 10, '#7fd650').setXY(10, 10).setAnchor(0, 0)
mark(10, 10)
let b = px.Rect(20, 10, '#e53b3b').setXY(60, 25).setAnchor(1, 1).setRot(30)
mark(60, 25)
let c = px.Image('hero.png').setXY(70, 15).setAnchor(0, 0.5).setScale(3)
mark(70, 15)
let d = px.Image('hero.png').setXY(150, 10).setAnchorX(1).setAnchorY(0).setScaleX(-2).setScaleY(2)
mark(150, 10)
let t = px.Text('9').setXY(150, 40).setAnchor(1, 0)
t.setText('10')
mark(150, 40)
px.Text('LEFT').setXY(10, 40).setAnchorX(0).setScale(2)
mark(10, 40)
let dm = px.DotMap({{'#ff0000', nil, '#00ff00'}, {nil, '#0000ff', nil}, {'#00ff00', '#00ff00', '#00ff00'}})
dm.setXY(100, 60).setAnchor(1, 1).setScale(4).setRot(90)
mark(100, 60)
px.Circle(4, '#f7d84a').setXY(40, 100).setAnchor(0.5, 3).setRot(45)
px.Circle(4, '#f7d84a').setXY(40, 100).setAnchor(0.5, 3).setRot(-45).setScale(1.5)
px.Circle(4, '#f7d84a').setXY(40, 100).setAnchor(0.5, 3)
mark(40, 100)
let g = px.Group().setXY(80, 120).setRot(90).setScale(2)
let arm = px.Rect(12, 4, '#a0a0ff').setAnchor(0, 0.5).setRot(-20)
g.add(arm)
arm.setX(5)
mark(80, 120)
let st = px.Star(10, '#ff8000').setXY(130, 140).setAnchor(0.5, 1).wave({time = 1, scaleX = 1.5, scaleY = 1.5})
mark(130, 140)
let sh = px.Shape({{0, 0}, {6, 0}, {0, 6}}, '#40e0d0').setXY(110, 90).setAnchor(0, 0)
sh.setPoints({{0, 0}, {12, 0}, {0, 8}})
mark(110, 90)
px.Rect(4, 4, '#ffffff').setXY(150, 150).setAnchor(0, 0).setScaleX(1e20)      -- from x = 150 to the edge
let far = px.Rect(4, 4, '#ffffff').setXY(20, 150).setAnchorX(1e308)            -- past the numbers: not drawn
print(a.getAnchorX(), a.getAnchorY(), px.Circle(1).getAnchorX(), d.getAnchorX(), d.getAnchorY())
print(p(a.getGlobalXY()), p(a.getGlobalXY(10, 5)), p(a.globalToLocal(10, 10)), p(b.getGlobalXY()))
print(p(c.getGlobalXY(-c.getWidth() * (c.getAnchorX() - 0.5), 0)), p(far.getGlobalXY()), t.getWidth())
let e = px.Rect(2, 2)
print(pcall(e.setAnchor, 0, math.HUGE))
print(e.getAnchorX(), e.getAnchorY(), e.setAnchorX(-1.5).getAnchorX())
"""}, [], 'crc'),
]
for ex in ('01-hello', '02-breakout', '03-dotmap', '04-image', '07-shooter', '08-platformer', '09-runner'):
    DRAW.append((f'example {ex}', ex, ['--frames', '240', '--buttons', ',,a,a,,right+a,right,right,right,up,up,up'],
                 'crc'))
# 13-fireflies is played with the mouse: start, a bigger net (wheel), the lantern, swings where the fireflies gather
DRAW.append(('example 13-fireflies', '13-fireflies', ['--frames', '240', '--mouse', ','.join(
    ['240:200', '240:200+left'] + ['240:200+wheel=1'] * 3 + ['240:200'] * 15 + ['240:200+right'] + ['240:200'] * 100
    + ['240:200+left'] + ['300:180'] * 20 + ['300:180+left'])], 'crc'))

# scenes (규격 7.3): the rules, then the five transitions frame by frame
DRAW.append(('scenes: made by goto, the hooks, the last goto of a frame, the scene shown, a goto during a transition '
             'or from a hook, a hidden scene waits, a scene\'s code makes objects in it', {'main.sf': """import pixel as px
let log = {}
func note(s)
    log:push('{px.frame()}:{s}')
end

class A(px.Scene)
    let box = nil
    let ticks = 0
    func init()
        super.init()
        note('A.init')
        global.A = self
        self.box = px.Rect(20, 20, '#e53b3b').setXY(40, 40).setDx(60)
        self.box.addTimer(1 / 60, func(n)
            self.ticks = n
            if px.frame() == 7 then
                px.Text('MINE', '#f7d84a').setXY(60, 120)   -- A is going out: made in A all the same
            end
        end, math.HUGE)
    end
    func beforeShow() note('A.bs') end
    func afterShow() note('A.as') end
    func beforeHide() note('A.bh') end
    func afterHide()
        note('A.ah')
        px.Text('HIDDEN', '#ffffff').setXY(60, 100)        -- made in A's hook: goes into A
    end
end

class B(px.Scene)
    let shows = 0
    func init()
        super.init()
        note('B.init')
        px.Circle(30, '#4fb3f0').setXY(240, 160)
    end
    func update(dt)
        if px.frame() == 12 then
            note('B.update')
        end
    end
    func beforeShow() note('B.bs') end
    func afterShow()
        self.shows += 1
        note('B.as{self.shows}')
        if self.shows == 2 then
            px.goto(A)                                      -- from a hook: waits for the next frame
        end
    end
    func beforeHide() note('B.bh') end
    func afterHide() note('B.ah') end
end

px.Text('MAIN', '#ffffff')
px.goto(A)
px.goto(B)                                                  -- the last of a frame counts: A is not made
let a = nil
func update(dt)
    let f = px.frame()
    if f == 2 then
        px.goto(B)                                          -- the scene shown: nothing
        px.Rect(8, 8, '#7fd650').setXY(10, 10)              -- made by px.run's function: into B
    elseif f == 3 then
        px.goto(A, 'slideLeft', 0.1)
    elseif f == 5 then
        let p = global.A.box.getGlobalXY()
        note('slide {p.x},{p.y}')
    elseif f == 6 then
        px.goto(B, 'fade', 0.05)                            -- during a transition: it ends at once
    elseif f == 14 then
        note('ticks {global.A.ticks} x {global.A.box.getX()}')
    elseif f == 20 then
        print(log:join(' '))
        px.quit()
    end
end
px.run(update)
"""}, [], 'crc'))
DRAW.append(('scene transitions: fade, slideLeft, slideRight, rotateLeft, rotateRight (each frame)',
             {'main.sf': """import pixel as px
class A(px.Scene)
    func init()
        super.init()
        px.Rect(200, 120, '#203060').setXY(160, 100)
        px.Text('A', '#ffffff').setXY(160, 100).setScale(6)
    end
end
class B(px.Scene)
    func init()
        super.init()
        px.Rect(200, 120, '#603020').setXY(160, 100).setRot(10)
        px.Circle(30, '#f7d84a').setXY(160, 100)
    end
end
let plan = {{f = 2, to = B, fx = 'fade'}, {f = 10, to = A, fx = 'slideLeft'}, {f = 18, to = B, fx = 'slideRight'},
            {f = 26, to = A, fx = 'rotateLeft'}, {f = 34, to = B, fx = 'rotateRight'}}
px.goto(A)
func update(dt)
    for p in plan do
        if px.frame() == p.f then
            px.goto(p.to, p.fx, 0.1)
        end
    end
    if px.frame() == 42 then
        px.quit()
    end
end
px.run(update)
"""}, ['--frame-hashes'], 'crc'))
DRAW.append(('layers: bg under the scenes, ui over them, both always shown and still in a transition; '
             'setLayer, getLayer, an object made by a ui timer, scene keeps its scene, update skipped once in a hidden scene',
             {'config.sf': "const HOST = 'pixel'\nconst WIDTH = 320\nconst HEIGHT = 200\nconst BACKGROUND = '#1b2340'\n", 'main.sf': """import pixel as px
let log = {}
func note(s)
    log:push('{px.frame()}:{s}')
end

class Hud(px.Rect)
    let calls = 0
    func update(dt)
        self.calls += 1
    end
end

class Mover(px.Circle)                                  -- a ui object whose update puts the next one away
    let other = nil
    func update(dt)
        if px.frame() == 9 then
            global.A.grp.add(self.other)                -- into hidden A: its update this frame is skipped
            note('moved {self.other.getLayer()}')
        end
    end
end
class Late(px.Circle)
    func update(dt)
        if px.frame() >= 8 and px.frame() <= 10 then
            note('late')
        end
    end
end

class A(px.Scene)
    let box = nil
    let keep = nil
    let ticks = 0
    let grp = nil
    func init()
        super.init()
        global.A = self
        px.Rect(300, 60, '#203060').setXY(160, 100)                 -- A's own backdrop
        self.box = px.Rect(20, 20, '#e53b3b').setXY(40, 100)
        self.keep = px.Rect(10, 10, '#7fd650').setXY(80, 100).setLayer('scene')   -- in A: stays in A
        self.grp = px.Group().setXY(200, 100)
        let star = px.Rect(16, 16, '#f7d84a').setLayer('ui').setXY(300, 20).setDrot(90)   -- made in A, now ui
        star.addTimer(1 / 60, func(n)
            self.ticks = n
            if n == 3 then
                note('made in ui timer: {px.Text('T', '#ffffff').setXY(300, 40).getLayer()}')
            end
        end, math.HUGE)
        note('A star {star.getLayer()} keep {self.keep.getLayer()}')
    end
end

class B(px.Scene)
    func init()
        super.init()
        px.Rect(300, 60, '#603020').setXY(160, 100)
        let top = px.Circle(12, '#4fb3f0').setXY(10, 10).toFront()   -- the top of B: still under ui
        note('B top {top.getLayer()}')
    end
end

-- bg: a strip across the whole screen, under every scene
let sky = px.Group().setLayer('bg')
sky.add(px.Rect(320, 10, '#334466'))
sky.setXY(160, 20)
note('sky {sky.getLayer()} child {sky.getChild(0).getLayer()}')
px.Rect(40, 80, '#ff8000').setLayer('bg').setXY(160, 100)      -- under every scene's backdrop
let hud = Hud(320, 8, '#ffffff').setXY(160, 196).setLayer('ui')
let mover = Mover(4, '#ff00ff').setXY(5, 190).setLayer('ui')
let late = Late(4, '#00ffff').setXY(15, 190).setLayer('ui')
mover.other = late
let gone = px.Rect(2, 2).setLayer('ui')
gone.remove()
note('removed {gone.setLayer('bg') == gone} {gone.getLayer()}')
note('top level {px.Rect(2, 2).setXY(0, 0).getLayer()}')

px.goto(A)
func update(dt)
    let f = px.frame()
    if f == 2 then
        px.goto(B, 'slideLeft', 0.1)
    elseif f == 4 then
        let p = hud.getGlobalXY()
        let q = global.A.box.getGlobalXY()
        note('slide hud {p.x},{p.y} box {q.x},{q.y} sky {sky.getGlobalXY().x}')
    elseif f == 12 then
        global.A.keep.setLayer('scene')                -- in hidden A: stays there
        note('keep {global.A.keep.getLayer()} ticks {global.A.ticks} hud {hud.calls}')
        global.A.box.setLayer('ui')                     -- out of hidden A into ui: shown, over B
        hud.setLayer('scene')                           -- from ui: into the scene shown (B)
    elseif f == 14 then
        px.goto(A)
    elseif f == 15 then
        note('hud after goto A: {hud.getLayer()} calls {hud.calls}')   -- in hidden B now: no calls
    elseif f == 18 then
        note('hud calls {hud.calls}')
        print(log:join('\\n'))
        px.quit()
    end
end
px.run(update)
"""}, [], 'crc'))
# 16-scenes: the title, a slide to the round, left and right, a pause (the round waits hidden), on again
DRAW.append(('example 16-scenes', '16-scenes', ['--frames', '240', '--buttons', ','.join(
    [''] * 4 + ['a'] + [''] * 35 + ['left'] * 40 + ['right'] * 60 + [''] * 15 + ['start'] + [''] * 20 + ['start']
    + ['right'] * 30)], 'crc'))
# 18-effects: on frame 40 the target flashes (hit on 38), the ship is in a hidden half (32), the star pops (36)
DRAW.append(('example 18-effects', '18-effects', ['--frames', '40', '--buttons', ','.join(
    [''] * 31 + ['b'] + [''] * 3 + ['x'] + [''] + ['a'])], 'crc'))

# shapes (규격.md 6.7): drawn from corner points on a grid centered on the shape, the line inside
DRAW.append(('shapes: a Shape of points, Polygon, Star, Heart, RoundRect, Arrow, lines, turned and scaled, '
             'a class of the program (setPoints), getPoints, sizes, isObj',
             {'config.sf': "const HOST = 'pixel'\nconst WIDTH = 320\nconst HEIGHT = 200\nconst BACKGROUND = '#1b2340'\n",
              'main.sf': """import pixel as px
class Diamond(px.Shape)
    let r = 10
    func init(r, color)
        self.r = r
        super.init(self.corners(), color)
    end
    func corners()
        let r = self.r
        return {{0, -r}, {r, 0}, {0, r}, {-r, 0}}
    end
    func setRadius(r)
        self.r = r
        return self.setPoints(self.corners())
    end
end
let tri = px.Shape({{0, -16}, {14, 12}, {-14, 12}}, '#fde047').setXY(30, 30)
px.Polygon(18, 6, '#38bdf8').setXY(80, 30)
px.Star(20, '#f97316').setXY(130, 30)
px.Heart(20, '#f472b6').setXY(185, 30)
px.RoundRect(40, 26, '#a3e635').setXY(240, 30)
px.Arrow(20, '#e5e7eb').setXY(290, 30)
px.Shape({{0, -16}, {14, 12}, {-14, 12}}).setLineColor('#fde047').setLineWidth(2).setXY(30, 85)
px.Polygon(18, 5, '#0c4a6e').setLineColor('#38bdf8').setLineWidth(3).setXY(80, 85)
let st = px.Star(20, '#7c2d12').setLineColor('#f97316').setSpikes(7).setRatio(0.4).setXY(130, 85)
px.Heart(20, '#831843').setLineColor('#f472b6').setLineWidth(2).setXY(185, 85)
let rr = px.RoundRect(40, 26).setLineColor('#a3e635').setCornerRadius(8).setXY(240, 85)
let ar = px.Arrow(20, '#374151').setLineColor('#e5e7eb').setTailWidth(6).setXY(290, 85)
px.Star(14, '#facc15').setRot(20).setScale(2).setXY(50, 155)
px.Heart(10, '#fb7185').setScale(3).setXY(130, 155)
px.Polygon(12, 3, '#22d3ee').setRot(90).setScaleX(2).setXY(200, 155)
let gem = Diamond(8, '#c084fc').setRadius(16).setXY(270, 155)
let g = px.Group().setXY(160, 185)
g.add(px.Shape({{0, 0}, {30, 0}, {30, 6}, {0, 6}}, '#ffffff'))    -- the same points as Rect(30, 6)
print(isObj(tri, px.Shape), isObj(px.Circle(1).setX(-50), px.Shape), isObj(px.Text('a').setX(-50), px.Shape),
      isObj(gem, px.Shape), isObj(gem, px.Display))
print(tri.getPoints(), tri.getWidth(), tri.getHeight(), gem.getPoints())
print(px.Polygon(10, 4).setX(-50).getPoints())
print(st.getSpikes(), st.getRatio(), st.getRadius(), rr.getCornerRadius(), rr.getWidth(), rr.getHeight())
print(ar.getHeadHeight(), ar.getTailWidth(), ar.getTailHeight(), ar.getWidth(), ar.getHeight())
print(px.Heart(20).setX(-50).getWidth(), px.Circle(5).setX(-50).getWidth(), px.RoundRect(10, 6).setX(-50).getCornerRadius(),
      px.Arrow(10).setX(-50).setTailWidth(30).getTailWidth(), tri.getColor(), tri.getLineColor(), st.getLineWidth())
"""}, [], 'crc'))
DRAW.append(('a shape alone: its line width, points and color changed on later frames', {'main.sf': """import pixel as px
let s = px.Shape({{0, -20}, {20, 20}, {-20, 20}}, '#e53b3b').setLineColor('#ffffff')
let h = px.Heart(12, '#f07ab4').setXY(40, 40)
px.Timer(0.1, func(n)
    let c = '#f07ab4'
    if n % 2 == 1 then c = '#ffffff' end
    s.setLineWidth(n)
    h.setRadius(12 + n).setColor(c)
end, 4)
px.Timer(0.5, func(n) s.setPoints({{0, -10}, {30, 0}, {0, 10}}) end)
"""}, [], 'crc'))
# shapes at the edges (review 2026-12-03): a corner exactly on a cell's center (and flipped), width 0 as a
# Rect, setters that fail leave the shape as it was, far from the origin, a line thicker than the shape,
# corners twice, crossing outlines (nonzero: a star of 5 corners is filled in the middle), corners in a line
DRAW.append(('shapes at the edges: a corner on a center, width 0, failed setters, far points, thick lines, '
             'crossing and flat outlines', {'config.sf': "const HOST = 'pixel'\nconst WIDTH = 240\nconst HEIGHT = 160\n",
                                            'main.sf': """import pixel as px
let notch = {{0, 0}, {4, 0}, {4, 4}, {2.5, 1.5}, {1.5, 2.5}, {0, 1}}
px.Shape(notch, '#ffffff').setScale(6).setXY(20, 20)
px.Shape(notch, '#ffffff').setScale(6).setScaleY(-6).setXY(55, 20)
let rr = px.RoundRect(0, 6, '#ff0000').setXY(80, 20)
let h = px.Heart(12, '#f472b6').setXY(110, 20)
let ok, e = pcall(h.setRadius, 600)
let t = px.Shape({{0, 0}, {16, 0}, {0, 16}}, '#38bdf8').setXY(140, 20)
let ok2, e2 = pcall(t.setPoints, {{0, 0}, {3000, 0}, {0, 10}})
let far = px.Shape({{1e9, 1e9}, {1e9 + 20, 1e9}, {1e9 + 20, 1e9 + 12}}, '#a3e635').setXY(180, 20)
px.Polygon(10, 6, '#0c4a6e').setLineColor('#38bdf8').setLineWidth(50).setXY(215, 20)
px.Shape({{0, 0}, {20, 0}, {20, 0}, {20, 14}, {0, 14}, {0, 0}}, '#f97316').setXY(20, 80)
px.Shape({{0, -20}, {12, 16}, {-19, -6}, {19, -6}, {-12, 16}}, '#facc15').setXY(60, 80)
px.Shape({{0, 0}, {20, 20}, {20, 0}, {0, 20}}, '#c084fc').setXY(100, 80)
let flat = px.Shape({{0, 0}, {10, 0}, {20, 0}}, '#ffffff').setXY(140, 80)
print(rr.getWidth(), rr.getHeight(), ok, h.getRadius(), h.getWidth(), ok2, len(t.getPoints()), t.getWidth())
print(far.getWidth(), far.getHeight(), flat.getWidth(), flat.getHeight(), px.Polygon(0, 5).setX(-50).getWidth())
"""}, [], 'crc'))
# 22-shapes: on frame 90 the polygon has 5 sides (Z on 31 and 52), the heart flashed (X on 53), the arrow points at
# the mouse (400, 300)
DRAW.append(('example 22-shapes', '22-shapes', ['--frames', '90', '--buttons', ','.join(
    [''] * 30 + ['a'] + [''] * 20 + ['a', 'b'] + [''] * 10), '--mouse', ','.join(['400:300'] * 90)], 'crc'))

# ---------------------------------------------------------------- ImageRegion, ImageSheet, Sprite (규격 6.8~6.10)

def sheet_pt(fw, fh, cols, x, y):
    """a point of a sheet of frames fw x fh: each frame k a pattern of its own, some points clear or half"""
    k = (y // fh) * cols + x // fw
    i, j = x % fw, y % fh
    if (i + 2 * j + k) % 9 == 0:
        return [0, 0, 0, 0]
    c = PAL16[1 + (k * 7 + i + j * 3) % 15]
    return [c >> 16 & 255, c >> 8 & 255, c & 255, 255 if (i + j) % 5 else 128]


def sheet_png(x0=0, y0=0, w=None, h=None):
    """the tests' sheet: frames 16 x 8, 4 a row, 2 rows (8 frames), 5 points left at the right and 3 at the
    bottom (69 x 19); or the part w x h of it at (x0, y0), as a PNG of its own"""
    w = 69 if w is None else w
    h = 19 if h is None else h
    return png(w, h, 6, 8, [sheet_pt(16, 8, 4, x0 + x, y0 + y) for y in range(h) for x in range(w)])


SHEET = sheet_png()
SHEET_FILES = {'s.png': SHEET, 'f6.png': sheet_png(32, 8, 16, 8), 'q.png': sheet_png(16, 8, 8, 8)}
# one program, each object made by make(): turned, scaled, flipped, half clear, flashed, in a turned group. Every
# way of showing frame 6 of the sheet (and the 8 x 8 part at (16, 8)) must draw what the cut PNG draws
SAME_PROG = """import pixel as px
let sh = px.ImageSheet('s.png', 16, 8)
let sh8 = px.ImageSheet('s.png', 8, 8)
class Hero(px.Sprite)
    func init(n)
        super.init(sh)
        self.setFrame(n)
    end
end
func make()
    return OBJ
end
make().setXY(30, 25).setScale(3)
make().setXY(105, 30).setRot(33).setScale(2.5)
make().setXY(30, 75).setScaleX(-2).setScaleY(3).setAlpha(0.6)
make().setXY(110, 80).flash('#ff0000', 1)
let g = px.Group().setXY(70, 125).setRot(-20).setScale(1.5)
g.add(make().setRot(10))
make().setXY(135, 130).setRot(90).setScale(1.7)
"""


def same_case(obj):
    return dict(SHEET_FILES, **{'main.sf': SAME_PROG.replace('OBJ', obj)})


# (name, program A, program B, options, the same picture?)
SAME = [(f'frame 6 as {obj}', same_case("px.Image('f6.png')"), same_case(obj), ['--frames', '2'], True) for obj in (
    "px.ImageRegion('s.png', 32, 8, 16, 8)", 'px.Image(sh, 6)', 'px.Sprite(sh).setFrame(6)', 'Hero(6)',
    'px.Sprite(sh).play({time = 0.5, frames = {6}}, px.INF)',
    'px.Sprite(px.ImageSheet(\'s.png\', 16, 8, 7)).play({time = 0.02, frames = {2, 6}})')]   # (6 from frame 1)
SAME += [
    ('the 8 x 8 part at (16, 8) as frame 10 of an 8 x 8 sheet of the same file', same_case("px.Image('q.png')"),
     same_case('px.Image(sh8, 10)'), ['--frames', '2'], True),
    ('frame 5 is not frame 6', same_case("px.Image('f6.png')"), same_case("px.Image(sh, 5)"), ['--frames', '2'], False),
    ('0xRRGGBBAA, #rrggbbaa, px.rgba draw identically across shapes, text, DotMap, flash',
     {'main.sf': """import pixel as px
px.Rect(30, 20, '#ff000080').setXY(30, 30).setLineColor('#ffffffff').setLineWidth(2)
px.Rect(24, 16, '#00ff0080').setXY(30, 70)
px.Circle(12, '#0080ff80').setXY(80, 30).setLineColor('#ffffffcc').setLineWidth(2)
px.Polygon(14, 5, '#ffff0080').setXY(80, 80).setLineColor('#ffffffff').setRot(20)
px.Polygon(10, 4, '#ff00ff80').setXY(120, 80).setLineColor('#ffffff80').setScale(2)
px.Text('HI', '#00ff8080').setXY(120, 30).setAlpha(0.5)
let dm = px.DotMap({{'#ff000080', '#ffffff', '#00000000', nil}})
dm.setXY(60, 120).setScale(4)
px.Rect(12, 12, '#ff000080').setXY(120, 120).flash('#ffffffff', 0.5)
"""},
     {'main.sf': """import pixel as px
px.Rect(30, 20, 0xff000080).setXY(30, 30).setLineColor(px.rgb(255, 255, 255)).setLineWidth(2)
px.Rect(24, 16, px.rgba(0, 255, 0, 128)).setXY(30, 70)
px.Circle(12, 0x0080ff80).setXY(80, 30).setLineColor(px.rgba(255, 255, 255, 204)).setLineWidth(2)
px.Polygon(14, 5, px.rgba(255, 255, 0, 128)).setXY(80, 80).setLineColor(0xffffffff).setRot(20)
px.Polygon(10, 4, 0xff00ff80).setXY(120, 80).setLineColor(0xffffff80).setScale(2)
px.Text('HI', px.rgba(0, 255, 128, 128)).setXY(120, 30).setAlpha(0.5)
let dm = px.DotMap({{px.rgba(255, 0, 0, 128), 0xffffffff, 0x00000000, nil}})
dm.setXY(60, 120).setScale(4)
px.Rect(12, 12, 0xff000080).setXY(120, 120).flash(0xffffffff, 0.5)
"""},
     ['--frames', '1'], True),
    ('alpha fast path matches general path (Rect, Circle, Shape, Text)',
     {'main.sf': """import pixel as px
px.Rect(20, 12, 0xff000080).setXY(30, 30)
px.Rect(20, 12, 0xff000080).setXY(30, 60).setLineColor(0xffffffff).setLineWidth(2)
px.Circle(10, 0x00ff0080).setXY(80, 30).setLineColor(0xffffffff).setLineWidth(2)
px.Polygon(12, 4, 0x0080ff80).setXY(80, 80).setLineColor(0xffffff80)
px.Text('OK', 0xffff0080).setXY(120, 40)
"""},
     {'main.sf': """import pixel as px
px.Rect(20, 12, 0xff000080).setXY(30, 30).setRot(360)
px.Rect(20, 12, 0xff000080).setXY(30, 60).setLineColor(0xffffffff).setLineWidth(2).setRot(360)
px.Circle(10, 0x00ff0080).setXY(80, 30).setLineColor(0xffffffff).setLineWidth(2).setRot(360)
px.Polygon(12, 4, 0x0080ff80).setXY(80, 80).setLineColor(0xffffff80).setRot(360)
px.Text('OK', 0xffff0080).setXY(120, 40).setRot(360)
"""},
     ['--frames', '1'], True),
    ('setColor(0x00000000) draws nothing, same as setColor(nil)',
     {'main.sf': """import pixel as px
px.Rect(20, 20, 0x00000000).setXY(40, 40)
px.Circle(10, 0x00000000).setXY(80, 40).setLineColor(0x00000000)
px.Text('HIDDEN', 0x00000000).setXY(120, 40)
"""},
     {'main.sf': "import pixel as px\npx.Rect(20, 20, nil).setXY(40, 40)\n"},
     ['--frames', '1'], True),
    ('setTint multiply matches px.tint across Rect, Circle, Shape, Text, DotMap, Group',
     {'main.sf': """import pixel as px
px.Rect(20, 14, '#ffffff').setXY(25, 25).setTint('#ff8040')
px.Rect(20, 14, '#80c0ff').setXY(25, 55).setLineColor('#ffffff').setLineWidth(2).setTint('#ff808080')
px.Circle(10, '#ffffff').setXY(75, 25).setLineColor('#80ff80').setLineWidth(2).setTint('#8080ff')
px.Polygon(12, 5, '#ffffff').setXY(75, 65).setRot(15).setTint('#c080ff80')
px.Text('TINT', '#ffffff').setXY(125, 25).setTint('#ff800080')
let dm = px.DotMap({{'#ffffff', '#804020'}}).setXY(125, 65).setScale(4).setTint('#80ff8080')
let g = px.Group().setXY(80, 120).setTint('#80ff80')
let r = px.Rect(30, 16, '#ffffff').setTint('#ff808080')
g.add(r)
"""},
     {'main.sf': """import pixel as px
px.Rect(20, 14, px.tint('#ffffff', '#ff8040')).setXY(25, 25)
px.Rect(20, 14, px.tint('#80c0ff', '#ff808080')).setXY(25, 55).setLineColor(px.tint('#ffffff', '#ff808080')).setLineWidth(2)
px.Circle(10, px.tint('#ffffff', '#8080ff')).setXY(75, 25).setLineColor(px.tint('#80ff80', '#8080ff')).setLineWidth(2)
px.Polygon(12, 5, px.tint('#ffffff', '#c080ff80')).setXY(75, 65).setRot(15)
px.Text('TINT', px.tint('#ffffff', '#ff800080')).setXY(125, 25)
let dm = px.DotMap({{px.tint('#ffffff', '#80ff8080'), px.tint('#804020', '#80ff8080')}}).setXY(125, 65).setScale(4)
let g = px.Group().setXY(80, 120)
let r = px.Rect(30, 16, px.tint(px.tint('#ffffff', '#80ff80'), '#ff808080'))
g.add(r)
"""},
     ['--frames', '1'], True),
    ('flash replaces the color but keeps setTint alpha; tint alpha 0 hides, flashing or not',
     {'main.sf': """import pixel as px
px.Rect(20, 20, '#ff0000').setXY(40, 40).setTint('#00ff0080').flash('#ffffff', 0.5)
px.Rect(20, 20, '#ff0000').setXY(100, 40).setTint(0x00000000)
px.Rect(20, 20, '#ff0000').setXY(100, 100).setTint('#ffffff00').flash('#00ff00', 0.5)
"""},
     {'main.sf': """import pixel as px
px.Rect(20, 20, '#ffffff80').setXY(40, 40)
"""},
     ['--frames', '1'], True),
    ('setGradient upright matches setRot(360) on Rect, Circle, Polygon, Text',
     {'main.sf': """import pixel as px
px.Rect(30, 20).setXY(30, 30).setGradient('#ff0000', '#0000ff', 90).setLineColor('#ffffff')
px.Circle(12).setXY(80, 30).setGradient('#00ff00ff', '#0000ff80', 45)
px.Polygon(14, 5).setXY(40, 90).setGradient('#ffff00', '#ff00ff', 0).setTint('#c0c0ffff')
px.Text('GRAD').setXY(110, 90).setScale(2).setGradient('#ff8000', '#00ffff', 90)
"""},
     {'main.sf': """import pixel as px
px.Rect(30, 20).setXY(30, 30).setGradient('#ff0000', '#0000ff', 90).setLineColor('#ffffff').setRot(360)
px.Circle(12).setXY(80, 30).setGradient('#00ff00ff', '#0000ff80', 45).setRot(360)
px.Polygon(14, 5).setXY(40, 90).setGradient('#ffff00', '#ff00ff', 0).setTint('#c0c0ffff').setRot(360)
px.Text('GRAD').setXY(110, 90).setScale(2).setGradient('#ff8000', '#00ffff', 90).setRot(360)
"""},
     ['--frames', '1'], True),
    ('gradient Circle rotates with setRot(90) == angle+90',
     {'main.sf': "import pixel as px\npx.Circle(14).setXY(80, 80).setGradient('#ff0000', '#0000ff', 0).setRot(90)\n"},
     {'main.sf': "import pixel as px\npx.Circle(14).setXY(80, 80).setGradient('#ff0000', '#0000ff', 90)\n"},
     ['--frames', '1'], True),
    ('gradient on Rect(2, 1) matches DotMap of px.gradient(c1, c2, 2)',
     {'main.sf': "import pixel as px\npx.Rect(4, 1).setXY(80, 80).setScale(6).setGradient('#ff0000', '#0000ff', 0)\n"},
     {'main.sf': "import pixel as px\npx.DotMap({px.gradient('#ff0000', '#0000ff', 4)}).setXY(80, 80).setScale(6)\n"},
     ['--frames', '1'], True),
    ('blend modes add, multiply, screen exact RGB math',
     {'main.sf': """import pixel as px
px.Rect(20, 20, '#804020').setXY(40, 40)
px.Rect(20, 20, '#40c0ff').setXY(40, 40).setBlend('add')
px.Rect(20, 20, '#80ff40').setXY(80, 40)
px.Rect(20, 20, '#8080ff').setXY(80, 40).setBlend('multiply')
px.Rect(20, 20, '#8000ff').setXY(120, 40)
px.Rect(20, 20, '#80ff00').setXY(120, 40).setBlend('screen')
"""},
     {'main.sf': """import pixel as px
px.Rect(20, 20, '#c0ffff').setXY(40, 40)
px.Rect(20, 20, '#408040').setXY(80, 40)
px.Rect(20, 20, '#c0ffff').setXY(120, 40)
"""},
     ['--frames', '1'], True),
    ('multi-stop linear gradient and hard-edge stop match DotMap',
     {'main.sf': """import pixel as px
px.Rect(5, 1).setXY(80, 40).setScale(6).setGradient({'#ff0000', '#00ff00', '#0000ff'}, 0)
px.Rect(4, 1).setXY(80, 90).setScale(6).setGradient({{0.5, '#ff0000'}, {0.5, '#0000ff'}}, 0)
"""},
     {'main.sf': """import pixel as px
px.DotMap({{'#ff0000', '#808000', '#00ff00', '#008080', '#0000ff'}}).setXY(80, 40).setScale(6)
px.DotMap({{'#ff0000', '#ff0000', '#0000ff', '#0000ff'}}).setXY(80, 90).setScale(6)
"""},
     ['--frames', '1'], True),
    ('off-center radial gradient Circle rotates with setRot(90)',
     {'main.sf': "import pixel as px\npx.Circle(14).setXY(80, 80).setRadialGradient('#ffffff', '#000000', 5, 0).setRot(90)\n"},
     {'main.sf': "import pixel as px\npx.Circle(14).setXY(80, 80).setRadialGradient('#ffffff', '#000000', 0, 5)\n"},
     ['--frames', '1'], True),
    ('setTintGradient on DotMap matches fill gradient, and flash keeps the tint gradient alpha',
     {'main.sf': """import pixel as px
px.DotMap({{'#ffffff', '#ffffff', '#ffffff', '#ffffff'}}).setXY(80, 40).setScale(6).setTintGradient('#ff0000', '#0000ff', 0)
px.Rect(20, 20, '#ff0000').setXY(80, 100).setTintGradient('#00ff0080', '#0000ff00', 0).flash('#ffffff', 0.5)
"""},
     {'main.sf': """import pixel as px
px.Rect(4, 1).setXY(80, 40).setScale(6).setGradient('#ff0000', '#0000ff', 0)
px.Rect(20, 20).setXY(80, 100).setGradient('#ffffff80', '#ffffff00', 0)
"""},
     ['--frames', '1'], True),
    ('isolated multiply Group lightmap with add light and empty/offscreen isolated groups',
     {'main.sf': """import pixel as px
px.Rect(60, 60, '#c08040').setXY(80, 32)
let lm = px.Group().setXY(80, 32).setBlend('multiply')
lm.add(px.Rect(60, 60, '#404040'))
lm.add(px.Rect(20, 20, '#c0c0c0').setBlend('add'))
-- empty and offscreen isolated groups: no effect
px.Group().setBlend('multiply')
let off = px.Group().setXY(-200, -200).setBlend('add')
off.add(px.Rect(20, 20, '#ffffff'))
-- isolated Group alpha 0.5 does not double-fade overlapping children
px.Rect(40, 40, '#ffffff').setXY(80, 112)
let g = px.Group().setXY(80, 112).setBlend('multiply').setAlpha(0.5)
let a = px.Rect(24, 24, '#ff0000')
let b = px.Rect(24, 24, '#ff0000')
g.add(a, b)
a.setXY(-4, 0)
b.setXY(4, 0)
"""},
     {'main.sf': """import pixel as px
px.Rect(60, 60, px.tint('#c08040', '#404040')).setXY(80, 32)
px.Rect(20, 20, '#c08040').setXY(80, 32)
px.Rect(40, 40, '#ffffff').setXY(80, 112)
px.Rect(32, 24, '#ff8080').setXY(80, 112)
"""},
     ['--frames', '1'], True),
]

# a Group's clip (규격 6.6) is its box drawn as a Rect of that box: a larger Rect clipped to it is the Rect of the
# box, and that Rect clipped to its own box loses nothing. Turned (33, 61, -20 and 90 degrees), scaled, flipped,
# between points
CLIP_GROUPS = [(40, 40, 0, 1, 1), (110, 45, 33, 1, 1), (45, 110, 90, 2, 2), (115, 115, 180, 1, -1),
               (80, 80, 270, 1.5, 1.5), (30.5, 80.25, -20, 2.5, 2.5), (120.3, 75.7, 61, -1, 2), (80, 20, 0, -3, 1)]


def clip_case(clip, big):
    w, h, dx, dy = 14, 9, 3, -2
    lines = ['import pixel as px']
    for k, (x, y, rot, sx, sy) in enumerate(CLIP_GROUPS):
        lines.append(f'let g{k} = px.Group().setXY({x}, {y}).setRot({rot}).setScaleX({sx}).setScaleY({sy})')
        if clip:
            lines.append(f'g{k}.setClip({w}, {h}, {dx}, {dy})')
        if big:
            lines.append(f"g{k}.add(px.Rect(40, 40, '#ffffff').setRot(7))")
        else:
            lines += [f"let r{k} = px.Rect({w}, {h}, '#ffffff')", f'g{k}.add(r{k})', f'r{k}.setXY({dx}, {dy})']
    return {'main.sf': '\n'.join(lines) + '\n'}


SAME += [
    ('a clip over a larger Rect, as the Rect of its box (turned, scaled, flipped, between points)',
     clip_case(True, True), clip_case(False, False), ['--frames', '2'], True),
    ('the Rect of a clip\'s box in that clip loses no point', clip_case(True, False), clip_case(False, False),
     ['--frames', '2'], True),
    ('the larger Rect without the clip is not it', clip_case(False, True), clip_case(False, False), ['--frames', '2'],
     False),
]

# an anchor, or the anchor 0.5 put where the anchor puts the center: the same picture. Turns of 90 degrees and
# scales of powers of 2 keep every number exact both ways
ANCHOR_PROG = """import pixel as px
let sh = px.ImageSheet('s.png', 16, 8)
func put(o, ax, ay, x, y, a, b, c, d)
    if ANCHORED then
        o.setAnchor(ax, ay).setXY(x, y)
    else
        let ox = (ax - 0.5) * o.getWidth()
        let oy = (ay - 0.5) * o.getHeight()
        o.setXY(x - (a * ox + b * oy), y - (c * ox + d * oy))
    end
    return o
end
let g = px.Group().setXY(120, 120).setRot(90).setScale(2)
"""


def anchor_case(anchored):
    import math
    lines = [ANCHOR_PROG.replace('ANCHORED', 'true' if anchored else 'false')]
    objs = ["px.Image('hero.png')", "px.Rect(7, 4, '#7fd650')", "px.Circle(3, '#f7d84a')", "px.Text('10')",
            "px.DotMap({{'#ff0000', nil, '#00ff00'}, {nil, '#0000ff', nil}, {'#00ff00', '#00ff00', '#00ff00'}})",
            'px.Sprite(sh).setFrame(6)', "px.Star(6, '#ff8000')", "px.ImageRegion('s.png', 32, 8, 16, 8)",
            "px.Arrow(7, '#e0e0ff')"]
    turns = [(0, 1, 1), (90, 2, 2), (180, -1, 1), (270, 1, -2), (90, 0.5, 2), (0, -2, -1)]
    anchors = [(0, 0), (1, 1), (0, 1), (1, 0.25), (-0.5, 2), (0.5, 0)]
    k = 0
    for i, obj in enumerate(objs):
        for j in range(2):
            rot, sx, sy = turns[(i + j) % len(turns)]
            ax, ay = anchors[(i * 2 + j) % len(anchors)]
            sn, co = {0: (0, 1), 90: (1, 0), 180: (0, -1), 270: (-1, 0)}[rot]
            a, b, c, d = co * sx, -sn * sy, sn * sx, co * sy
            x, y = 20 + 34 * (k % 4), 18 + 30 * (k // 4)
            if k == 13:                                 # in the turned group
                lines.append(f'let o = {obj}.setRot({rot}).setScaleX({sx}).setScaleY({sy})')
                lines.append('g.add(o)')                # (add puts it at the group's (0, 0))
                lines.append(f'put(o, {ax}, {ay}, 6, -4, {a}, {b}, {c}, {d})')
            else:
                lines.append(f'put({obj}.setRot({rot}).setScaleX({sx}).setScaleY({sy}), {ax}, {ay}, {x}, {y}, '
                             f'{a}, {b}, {c}, {d})')
            k += 1
    return {'hero.png': HERO, 's.png': SHEET, 'main.sf': '\n'.join(lines) + '\n'}


SAME += [
    ('an anchor draws what the center put there draws (every kind, turned, flipped, scaled, in a group)',
     anchor_case(True), anchor_case(False), ['--frames', '2'], True),
    ('an anchor is not the center at (x, y)', anchor_case(True),
     dict(anchor_case(False), **{'main.sf': anchor_case(False)['main.sf'].replace('o.setXY(x - (a * ox + b * oy), '
                                                                                  'y - (c * ox + d * oy))',
                                                                                  'o.setXY(x, y)')}),
     ['--frames', '2'], False),
]

SPRITE_CLOCK = """import pixel as px
let sh = px.ImageSheet('s.png', 16, 8)
let log = {}
func note(s)
    log:push('{px.frame()}:{s}')
end
let a = px.Sprite(sh).setXY(40, 40).setScale(4)
a.play({time = 0.1, frames = {4, 1, 7, 2}, onEnd = func(o) note('end-a-{o.getFrame()}-{o.isPlaying()}') end})
a.shift({time = 0.1, x = 50, onEnd = func(o, r) note('shift') end})
a.wave({time = 0.1, y = 2, onEnd = func(o) note('wave') end})
px.Timer(0.1, func(n) note('timer') end)
let b = px.Sprite(sh).setXY(120, 40).setScale(4)
func update(dt)
    let f = px.frame()
    if f == 2 then
        b.play({time = 0.1, frames = {4, 1, 7, 2}, onEnd = func(o) note('end-b') end})
    end
    note('{a.getFrame()}{a.isPlaying()}/{b.getFrame()}{b.isPlaying()}')
    if f == 12 then
        print(log:join(' '))
        px.quit()
    end
end
px.run(update)
"""
SPRITE_STATES = """import pixel as px
let sh = px.ImageSheet('s.png', 16, 8)
print(sh.getNumFrames(), sh.getFrameWidth(), sh.getFrameHeight(), px.ImageSheet('s.png', 16, 8, 6).getNumFrames(),
      px.ImageSheet('s.png', 8, 8).getNumFrames(), px.ImageSheet('s.png', 69, 19).getNumFrames(), px.INF == math.HUGE)
let s1 = px.Sprite(sh).setXY(20, 20).play({time = 0.1}, 2)                         -- the sheet's frames, twice
let s2 = px.Sprite(sh).setXY(60, 20).play({time = 0.1, frames = {3, 3, 5}}, px.INF)
let s3 = px.Sprite(sh).setXY(100, 20).play({time = 0.05, frames = {6}})             -- one frame
let s4 = px.Sprite(sh).setXY(140, 20).play({time = 0.01, frames = {1, 2, 3, 4}}, 3) -- faster than the frames
let s5 = px.Sprite(sh).setXY(20, 60).play({time = 0.1}, px.INF)
let s6 = px.Sprite(sh).setXY(60, 60).play({time = 0.1}, px.INF)
let seq = {time = 0.1, frames = {0, 1}}
let s7 = px.Sprite(sh).setXY(100, 60).play(seq, px.INF)
seq.frames[1] = 7                                                                   -- copied: no change
seq.time = 9
let s8 = px.Sprite(sh).setXY(140, 60)
print(s8.getFrame(), s8.isPlaying(), s8.getWidth(), s8.getHeight(), isObj(s8, px.Display), isObj(s8, px.Image))
func st(s)
    if s.isPlaying() then
        return '{s.getFrame()}+'
    end
    return '{s.getFrame()}-'
end
let log = {}
func update(dt)
    let f = px.frame()
    if f == 2 then
        let ok, _e = pcall(s1.play, {time = 0})                                     -- a wrong play: s1 goes on
        print(ok)
    elseif f == 4 then
        s2.pause().pause()
    elseif f == 5 then
        s5.stop()
        s6.setFrame(7)
        s8.pause().resume().stop()                                                  -- not playing: nothing
    elseif f == 8 then
        s2.resume()
    end
    log:push('{f}:{st(s1)}{st(s2)}{st(s3)}{st(s4)}{st(s5)}{st(s6)}{st(s7)}')
    if f == 13 then
        print(log:join(' '))
        px.quit()
    end
end
px.run(update)
"""
DRAW.append(('sprites: frames by the frame clock (time 0.1, frames 4 1 7 2), a play at the top level and in update, '
             'the end with a shift, a wave and a timer', dict(SHEET_FILES, **{'main.sf': SPRITE_CLOCK}), [], 'crc'))
DRAW.append(('sprites at 30 fps: the same frames at the same times', dict(SHEET_FILES, **{
    'main.sf': SPRITE_CLOCK, 'config.sf': CONF + 'const FPS = 30\n'}), [], 'crc'))
DRAW.append(('sprites: the counts of sheets, the sheet\'s frames twice, a repeated frame, one frame, faster than the '
             'frames, pause and resume, stop, setFrame, a wrong play, a copied seq',
             dict(SHEET_FILES, **{'main.sf': SPRITE_STATES}), [], 'crc'))
DRAW.append(('sprites: onEnd cancelled by stop, setFrame, a new play and a group\'s remove in update; a play and a '
             'remove in onEnd', dict(SHEET_FILES, **{'main.sf': """import pixel as px
let sh = px.ImageSheet('s.png', 16, 8)
let log = {}
func note(s)
    log:push('{px.frame()}:{s}')
end
func once(name)
    return {time = 0.05, onEnd = func(o) note(name) end}
end
let e1 = px.Sprite(sh).setXY(20, 20).play(once('e1'))
let e2 = px.Sprite(sh).setXY(50, 20).play(once('e2'))
let e3 = px.Sprite(sh).setXY(80, 20).play(once('e3'))
let g = px.Group()
let e4 = px.Sprite(sh).play(once('e4'))
g.add(e4.setXY(110, 20))
let e5 = px.Sprite(sh).setXY(20, 60).play({time = 0.05, onEnd = func(o)
    note('e5-{o.isPlaying()}-{o.getFrame()}')
    o.play({time = 0.05, frames = {3}, onEnd = func(p) note('e5-again') end})
    note('e5-{o.isPlaying()}-{o.getFrame()}')
end})
let e6 = px.Sprite(sh).setXY(50, 60).play({time = 0.05, frames = {2, 5}, onEnd = func(o)
    o.remove()
    note('e6-{o.getFrame()}-{o.getWidth()}-{o.isPlaying()}')
end})
func update(dt)
    let f = px.frame()
    if f == 3 then
        e1.stop()
        e2.setFrame(1)
        e3.play({time = 0.05, frames = {2}, onEnd = func(o) note('e3-new') end})
        g.remove()
        note('{e1.getFrame()}{e2.getFrame()}{e3.getFrame()}{e4.getFrame()}{e4.isPlaying()}')
    end
    if f == 8 then
        print(log:join(' '))
        px.quit()
    end
end
px.run(update)
"""}), [], 'crc'))
DRAW.append(('sprites: a hidden scene\'s wait, a hidden Sprite goes on', dict(SHEET_FILES, **{'main.sf': """import pixel as px
let sh = px.ImageSheet('s.png', 16, 8)
let log = {}
let ss = {}
class A(px.Scene)
    func init()
        super.init()
        ss:push(px.Sprite(sh).setXY(40, 40).setScale(3).play({time = 0.1}, px.INF))
    end
end
class B(px.Scene)
    func init()
        super.init()
        ss:push(px.Sprite(sh).setXY(120, 40).setScale(3).play({time = 0.1}, px.INF).hide())
    end
end
px.goto(A)
func update(dt)
    let f = px.frame()
    if f == 3 then
        px.goto(B)
    elseif f == 9 then
        px.goto(A)
    end
    if len(ss) == 2 then
        log:push('{f}:{ss[0].getFrame()},{ss[1].getFrame()}')
    elseif len(ss) == 1 then
        log:push('{f}:{ss[0].getFrame()}')
    end
    if f == 12 then
        print(log:join(' '))
        px.quit()
    end
end
px.run(update)
"""}), [], 'crc'))
DRAW.append(('sprites with a tiny or a huge time, for ever or for 2^53 rounds: no hang, no end for ever',
             dict(SHEET_FILES, **{'main.sf': """import pixel as px
let sh = px.ImageSheet('s.png', 16, 8)
let a = px.Sprite(sh).setXY(30, 30).play({time = 1e-300}, px.INF)
let b = px.Sprite(sh).setXY(70, 30).play({time = 1e-300}, 9007199254740992)
let c = px.Sprite(sh).setXY(110, 30).play({time = 1e300}, px.INF)
let d = px.Sprite(sh).setXY(30, 70).play({time = 0.000001, frames = {1, 2, 3}}, px.INF)
let log = {}
func update(dt)
    log:push('{px.frame()}:{a.getFrame()}{a.isPlaying()},{b.getFrame()}{b.isPlaying()},{c.getFrame()}{c.isPlaying()},{d.getFrame()}')
    if px.frame() == 3 then
        print(log:join(' '))
        px.quit()
    end
end
px.run(update)
"""}), [], 'crc'))
DRAW.append(('sprites at 1 fps with a time of 3 / 2^55 or 5 / 2^55: the exact frame and end (no digits lost)',
             dict(SHEET_FILES, **{'config.sf': CONF + 'const FPS = 1\n', 'main.sf': """import pixel as px
let sh = px.ImageSheet('s.png', 16, 8)
let a = px.Sprite(sh).setXY(40, 40).play({time = 3 / math.pow(2, 55), frames = {0, 1, 2, 3}}, px.INF)
let b = px.Sprite(sh).setXY(100, 40).play({time = 5 / math.pow(2, 55)}, 7205759403792794)
let log = {}
func update(dt)
    log:push('{px.frame()}:{a.getFrame()},{b.isPlaying()}')       -- a: 2 then 1; b: 0.4 rounds left on frame 1
    if px.frame() == 2 then
        print(log:join(' '))
        px.quit()
    end
end
px.run(update)
"""}), [], 'crc'))
DRAW.append(('a picture is read again once nothing holds it: after the last remove, after a sheet that failed; not '
             'while an Image holds it', {'a.png': png(64, 8, 0, 1, [[0]] * 512), 'p.png': png(64, 8, 0, 1, [[0]] * 512),
                                         'k.png': png(64, 8, 0, 1, [[0]] * 512), 'b.png': png(72, 8, 0, 1, [[1]] * 576),
                                         'main.sf': """import pixel as px
import file
let im = px.Image('a.png')
im.remove()
file.writeBytes('a.png', file.readBytes('b.png'))
let ok, e = pcall(px.ImageSheet, 'p.png', 8, 8, 99)
file.writeBytes('p.png', file.readBytes('b.png'))
let keep = px.Image('k.png').setXY(40, 20)
file.writeBytes('k.png', file.readBytes('b.png'))
print(px.Image('a.png').setXY(80, 60).getWidth(), ok, px.Image('p.png').setXY(80, 90).getWidth(),
      px.Image('k.png').setXY(80, 120).getWidth())
"""}, [], 'crc'))
DRAW.append(('a PNG of 2048 points a side, its last points through an ImageRegion', {
    'w.png': png(2048, 2, 2, 8, [[x % 256, 255 - x % 256, (x * 37 + y * 90) % 256] for y in range(2) for x in range(2048)]),
    't.png': png(1, 2048, 0, 8, [[y % 256] for y in range(2048)]), 'main.sf': """import pixel as px
let w = px.ImageRegion('w.png', 2040, 0, 8, 2).setScale(10).setXY(80, 40)
let t = px.ImageRegion('t.png', 0, 2040, 1, 8).setScale(10).setXY(80, 110)
print(px.Image('w.png').getWidth(), px.Image('t.png').getHeight(), w.getWidth(), t.getHeight())
"""}, [], 'crc'))
DRAW.append(('an onEnd\'s new object goes to its Sprite\'s layer or scene; ImageRegion is an Image, Sprite is not; '
             'a removed Sprite: play checks, starts nothing, init again keeps it off; getFrame before super.init',
             dict(SHEET_FILES, **{'main.sf': """import pixel as px
let sh = px.ImageSheet('s.png', 16, 8)
let made = {}
func mark(s)
    let r = px.Rect(10, 10, '#ffd34a').setXY(s.getX(), s.getY() + 20)
    made:push(r.getLayer())
end
px.Sprite(sh).setXY(40, 30).setLayer('ui').play({time = 0.05, onEnd = mark}, 1)
px.Sprite(sh).setXY(100, 30).play({time = 0.05, onEnd = mark}, 1)
let r = px.ImageRegion('s.png', 0, 0, 4, 4)
let gone = px.Sprite(sh)
gone.remove()
class Late(px.Sprite)
    func init() end
end
let late = Late()
print(isObj(r, px.ImageRegion), isObj(r, px.Image), isObj(r, px.Display), isObj(px.Sprite(sh).hide(), px.Image),
      gone.play({time = 1}) == gone, gone.isPlaying(), pcall(gone.play, {time = 0}), pcall(gone.init, sh),
      gone.getFrame(), late.getFrame(), late.isPlaying())
func update(dt)
    if px.frame() == 10 then
        print(made:join(' '))
        px.quit()
    end
end
px.run(update)
"""}), [], 'crc'))
DRAW.append(('a Sprite\'s one round alone keeps the frames going, to its end; its sheet in no variable',
             dict(SHEET_FILES, **{'main.sf': """import pixel as px
px.Sprite(px.ImageSheet('s.png', 16, 8)).setScale(5).play({time = 0.25, frames = {0, 5}})  -- 5 on frame 15, the last
"""}), [], 'crc'))
DRAW.append(('a paused Sprite alone does not keep the frames going', dict(SHEET_FILES, **{'main.sf': """import pixel as px
let s = px.Sprite(px.ImageSheet('s.png', 16, 8)).setScale(5).play({time = 0.1}, px.INF)
px.Timer(0.05, func(n) s.pause() end)                                       -- frame 3 (frame 4 shown), the last
"""}), [], 'crc'))
DRAW.append(('sprites on the status layer: one picture for a sheet, its sprites, an Image and an ImageRegion of it',
             dict(SHEET_FILES, **{'big.png': png(256, 128, 2, 8, [[x, y, 128] for y in range(128) for x in range(256)]),
                                  'main.sf': """import pixel as px
let sh = px.ImageSheet('big.png', 32, 32)
for i = 0, 39 do
    px.Sprite(sh).setXY(8 + i % 10 * 16, 100 + i // 10 * 16).setScale(0.5).play({time = 0.5}, px.INF)
end
px.Image('big.png').setScale(0.25).setXY(20, 140)
px.ImageRegion('big.png', 0, 0, 8, 8).setXY(60, 140)
px.Sprite(sh).remove()
func update(dt)
    if px.frame() == 3 then px.quit() end
end
px.run(update)
"""}), ['--overlay'], 'crc'))
# 24-sprites: walks right, jumps over three coins (frame 40), an explosion ahead (X on 51), the coins paused (C on
# 68: they show another frame than going on would), walks back left
DRAW.append(('Group clips: a list scrolling in a window, a turning porthole, a clip in a flipped clip, a wave, a '
             'bar filled by its clip', {'main.sf': """import pixel as px
px.Rect(72, 52, nil).setLineColor('#ffffff').setXY(45, 40)
let win = px.Group().setXY(45, 40).setClip(70, 50)
let items = px.Group()
win.add(items)
for i = 0, 9 do
    let r = px.RoundRect(60, 12, if i % 2 == 0 then '#3f6fd8' else '#4aa85a')
    items.add(r)
    r.setY(-30 + i * 15)
    let t = px.Text('ITEM {i}', '#ffffff')
    items.add(t)
    t.setY(-30 + i * 15)
end
items.setDy(-40)
let port = px.Group().setXY(118, 40).setDrot(40).setScale(1.5).setClip(24, 24)
for i = 0, 5 do
    let s = px.Star(6, '#f7d84a')
    port.add(s)
    s.setXY(-12 + (i % 3) * 12, -8 + math.floor(i / 3) * 16).setDrot(90)
end
let outer = px.Group().setXY(45, 115).setScaleX(-1).setClip(60, 50, 5, 0)
outer.add(px.Rect(80, 80, '#2a3566'))
let inner = px.Group().setRot(30).setClip(30, 20)
outer.add(inner)
inner.setXY(10, 5)
inner.add(px.Circle(30, '#e0525a').setLineColor('#ffffff'))
let wv = px.Group().setXY(118, 100).setClip(30, 30)
wv.add(px.Circle(20, '#7fd6c0'))
wv.wave({time = 0.5, x = 6, rot = 20}, px.INF)
px.Rect(60, 8, nil).setLineColor('#ffffff').setXY(118, 140)
let bar = px.Group().setXY(118, 140)
bar.add(px.Rect(58, 6, '#f08a9a'))
let fill = 0
px.run(func(dt)
    fill = math.min(58, fill + 1)
    bar.setClip(fill, 6, -29 + fill / 2, 0)
end)
"""}, ['--frames', '30'], 'crc'))
DRAW.append(('example 24-sprites', '24-sprites', ['--frames', '100', '--buttons', ','.join(
    ['right'] * 40 + ['right+a'] + ['right'] * 10 + ['b'] + [''] * 15 + ['x'] + [''] * 4 + ['left'] * 25)], 'crc'))

ERRORS = [
    ('setAnchorX of nan', {'main.sf': 'import pixel as px\npx.Rect(2, 2).setAnchorX(0 / 0)\n'},
     'main.sf:2: argument 1 of Rect.setAnchorX must not be nan or math.HUGE (got nan)'),
    ('setAnchor with math.HUGE second', {'main.sf': 'import pixel as px\npx.Circle(2).setAnchor(0, math.HUGE)\n'},
     'main.sf:2: argument 2 of Circle.setAnchor must not be nan or math.HUGE (got inf)'),
    ('setAnchorY of a str', {'main.sf': "import pixel as px\npx.Text('a').setAnchorY('1')\n"},
     "main.sf:2: argument 1 of Text.setAnchorY must be a num (got str)"),
    ('setAnchor of one', {'main.sf': 'import pixel as px\npx.Star(5).setAnchor(0)\n'},
     'main.sf:2: wrong number of arguments to Star.setAnchor (expected 2, got 1)'),
    ('a Group has no anchor', {'main.sf': 'import pixel as px\npx.Group().setAnchor(0, 0)\n'},
     "field 'setAnchor' not found in Group obj"),
    ('Shape of a number', {'main.sf': 'import pixel as px\npx.Shape(5)\n'},
     'main.sf:2: argument 1 of Shape.init must be a list of points like {x, y} (got 5)'),
    ('Shape of two points', {'main.sf': 'import pixel as px\npx.Shape({{0, 0}, {1, 0}})\n'},
     'main.sf:2: argument 1 of Shape.init must have 3 to 100000 points (got 2)'),
    ('a point of three numbers', {'main.sf': 'import pixel as px\npx.Shape({{0, 0}, {1, 0}, {0, 1, 2}})\n'},
     'main.sf:2: point 2 of Shape.init must be {x, y}, two numbers (got a list of 3)'),
    ('a point that is a str', {'main.sf': "import pixel as px\npx.Shape({{0, 0}, {1, 0}, 'a'})\n"},
     "main.sf:2: point 2 of Shape.init must be {x, y}, two numbers (got 'a')"),
    ('a point at infinity', {'main.sf': 'import pixel as px\npx.Shape({{0, 0}, {1, 0}, {0, math.HUGE}})\n'},
     'main.sf:2: point 2 of Shape.init must be {x, y}, two numbers (got inf)'),
    ('setPoints of a class of the program', {'main.sf': 'import pixel as px\nclass T(px.Shape)\n    func init()\n'
                                             '        super.init({{0, 0}, {1, 0}, {0, 1}})\n    end\nend\n'
                                             'T().setPoints({{0, 0}})\n'},
     'main.sf:7: argument 1 of Shape.setPoints must have 3 to 100000 points (got 1)'),
    ('a shape too big', {'main.sf': 'import pixel as px\npx.Heart(600)\n'},
     'main.sf:2: this Heart would be 1133x967 points; a shape is at most 1024 points a side (draw it smaller and use '
     'setScale)'),
    ('a shape far too big', {'main.sf': 'import pixel as px\npx.Shape({{0, 0}, {5000, 0}, {0, 2}})\n'},
     'main.sf:2: this Shape would be 5000x2 points; a shape is at most 1024 points a side'),
    ('a Polygon of two sides', {'main.sf': 'import pixel as px\npx.Polygon(10, 2)\n'},
     'main.sf:2: argument 2 of Polygon.init must be from 3 to 1000 (got 2)'),
    ('a Star ratio of 0', {'main.sf': 'import pixel as px\npx.Star(10).setRatio(0)\n'},
     'main.sf:2: argument 1 of Star.setRatio must be more than 0 and at most 1 (got 0)'),
    ('a Star of one spike', {'main.sf': 'import pixel as px\npx.Star(10).setSpikes(1)\n'},
     'main.sf:2: argument 1 of Star.setSpikes must be from 2 to 1000 (got 1)'),
    ('setPoints of a Circle', {'main.sf': 'import pixel as px\npx.Circle(3).setPoints({{0, 0}, {1, 0}, {0, 1}})\n'},
     'main.sf:2: Circle.setPoints: a Circle is not made of corner points; px.Shape is'),
    ('setPoints of a Heart', {'main.sf': 'import pixel as px\npx.Heart(3).setPoints({{0, 0}, {1, 0}, {0, 1}})\n'},
     'main.sf:2: Heart.setPoints: a Heart makes its own corner points; make a px.Shape for points of your own'),
    ('getPoints of a Rect', {'main.sf': 'import pixel as px\npx.Rect(3, 3).getPoints()\n'},
     'main.sf:2: Rect.getPoints: a Rect is not made of corner points; px.Shape is'),
    ('a corner radius under 0', {'main.sf': 'import pixel as px\npx.RoundRect(10, 10).setCornerRadius(-1)\n'},
     'main.sf:2: argument 1 of RoundRect.setCornerRadius must be from 0 to 1000000 (got -1)'),
    ('a fraction for an arrow', {'main.sf': 'import pixel as px\npx.Arrow(2.5)\n'},
     'main.sf:2: argument 1 of Arrow.init must be an integer (got 2.5)'),
    ('wave of a number', {'main.sf': 'import pixel as px\npx.Rect(1, 1).wave(5)\n'},
     'main.sf:2: argument 1 of Rect.wave must be a dict (got 5)'),
    ('wave: an unknown key', {'main.sf': 'import pixel as px\npx.Circle(1).wave({time = 1, peak = 2})\n'},
     "main.sf:2: argument 1 of Circle.wave has an unknown key 'peak' (the keys are time, x, y, rot, alpha, scale, "
     "scaleX, scaleY, onEnd)"),
    ('wave without time', {'main.sf': 'import pixel as px\npx.Rect(1, 1).wave({x = 2})\n'},
     'main.sf:2: argument 1 of Rect.wave needs time (seconds)'),
    ('wave: loops 0', {'main.sf': 'import pixel as px\npx.Rect(1, 1).wave({time = 1, x = 1}, 0)\n'},
     'main.sf:2: argument 2 of Rect.wave must be an integer 1 or more, or math.HUGE (got 0)'),
    ('flash: no such color', {'main.sf': "import pixel as px\npx.Text('A').flash('red', 1)\n"},
     "main.sf:2: argument 1 of Text.flash must be a color like '#ff8000', '#ff800080', or 0xff8000ff (got 'red')"),
    ('flash of nil', {'main.sf': 'import pixel as px\npx.Rect(1, 1).flash(nil, 1)\n'},
     "main.sf:2: argument 1 of Rect.flash must be a color like '#ff8000', '#ff800080', or 0xff8000ff (got nil)"),
    ('blink: count 1.5', {'main.sf': 'import pixel as px\npx.Rect(1, 1).blink(1, 1.5)\n'},
     'main.sf:2: argument 2 of Rect.blink must be an integer 1 or more, or math.HUGE (got 1.5)'),
    ('setLayer: no such layer', {'main.sf': "import pixel as px\npx.Rect(1, 1).setLayer('hud')\n"},
     "main.sf:2: argument 1 of Rect.setLayer must be 'bg', 'scene' or 'ui' (got 'hud')"),
    ('setLayer of a number', {'main.sf': 'import pixel as px\npx.Circle(1).setLayer(3)\n'},
     'main.sf:2: argument 1 of Circle.setLayer must be a str (got num)'),
    ('setLayer of an object in a group', {'main.sf': "import pixel as px\nlet g = px.Group()\nlet t = px.Text('A')\n"
     "g.add(t)\nt.setLayer('ui')\n"}, 'main.sf:5: Text.setLayer on an object in a group; set the layer of the group'),
    ('a change a second of nan', {'main.sf': 'import pixel as px\npx.Rect(1, 1).setDx(0 / 0)\n'},
     'main.sf:2: argument 1 of Rect.setDx must not be nan or math.HUGE (got nan)'),
    ('a change a second of math.HUGE', {'main.sf': 'import pixel as px\npx.Circle(1).setDalpha(-math.HUGE)\n'},
     'main.sf:2: argument 1 of Circle.setDalpha must not be nan or math.HUGE (got -inf)'),
    ('shift of a number', {'main.sf': 'import pixel as px\npx.Rect(1, 1).shift(5)\n'},
     'main.sf:2: argument 1 of Rect.shift must be a dict (a step) or a list of dicts (steps) (got 5)'),
    ('shift of an empty list', {'main.sf': 'import pixel as px\npx.Rect(1, 1).shift({})\n'},
     'main.sf:2: argument 1 of Rect.shift must not be an empty list (got list)'),
    ('a shift step with no time', {'main.sf': 'import pixel as px\npx.Circle(1).shift({x = 5})\n'},
     'main.sf:2: argument 1 of Circle.shift needs time (seconds)'),
    ('a shift step of 0 seconds', {'main.sf': 'import pixel as px\npx.Rect(1, 1).shift({time = 0, x = 1})\n'},
     'main.sf:2: argument 1 of Rect.shift: time must be more than 0 and less than math.HUGE (got 0)'),
    ('a shift key spelled wrong, in a list', {'main.sf': 'import pixel as px\npx.Rect(1, 1).shift({{time = 1, x = 200}, {time = 1, t = 20}})\n'},
     "main.sf:2: argument 1 of Rect.shift: step 1 has an unknown key 't' (the keys are time, x, y, rot, alpha, scale, scaleX, scaleY, onEnd)"),
    ('a shift step that is not a dict', {'main.sf': 'import pixel as px\npx.Rect(1, 1).shift({{time = 1}, 5})\n'},
     'main.sf:2: argument 1 of Rect.shift: step 1 must be a dict (got 5)'),
    ('a shift alpha over 1', {'main.sf': "import pixel as px\npx.Text('a').shift({time = 1, alpha = 2})\n"},
     'main.sf:2: argument 1 of Text.shift: alpha must be from 0 to 1 (got 2)'),
    ('a shift value of nan', {'main.sf': 'import pixel as px\npx.Group().shift({time = 1, x = 0 / 0})\n'},
     'main.sf:2: argument 1 of Group.shift: x must not be nan or math.HUGE (got nan)'),
    ('a shift value of a str', {'main.sf': "import pixel as px\npx.Rect(1, 1).shift({time = 1, y = '5'})\n"},
     "main.sf:2: argument 1 of Rect.shift: y must be a num (got '5')"),
    ('a shift onEnd that is not a func', {'main.sf': "import pixel as px\npx.Rect(1, 1).shift({{time = 1}, {time = 1, onEnd = 'f'}})\n"},
     "main.sf:2: argument 1 of Rect.shift: onEnd of step 1 must be a func (got 'f')"),
    ('shift loops of 0', {'main.sf': 'import pixel as px\npx.Rect(1, 1).shift({time = 1}, 0)\n'},
     'main.sf:2: argument 2 of Rect.shift must be an integer 1 or more, or math.HUGE (got 0)'),
    ("a removed object's shift is checked too", {'main.sf': 'import pixel as px\nlet r = px.Rect(1, 1)\nr.remove()\nr.shift({time = 1, size = 2})\n'},
     "main.sf:4: argument 1 of Rect.shift has an unknown key 'size' (the keys are time, x, y, rot, alpha, scale, scaleX, scaleY, onEnd)"),
    ('an error in a shift onEnd, frame 6', {'main.sf': "import pixel as px\npx.Rect(1, 1).shift({time = 0.1, x = 9, onEnd = func(o, n)\n    error('late')\nend})\n"},
     'main.sf:3: late'),
    ('a key name that is not one', {'main.sf': "import pixel as px\npx.keyDown('jump')\n"},
     "main.sf:2: argument 1 of pixel.keyDown must be a key name such as 'a', '1', 'f1', 'space', 'shift' (got 'jump')"),
    ("Esc is no key name: the host's", {'main.sf': "import pixel as px\npx.keyPressed('esc')\n"},
     "main.sf:2: argument 1 of pixel.keyPressed must be a key name such as 'a', '1', 'f1', 'space', 'shift' (got 'esc')"),
    ('a mouse button name that is not one', {'main.sf': "import pixel as px\npx.mouseReleased('Left')\n"},
     "main.sf:2: argument 1 of pixel.mouseReleased must be a mouse button name: 'left', 'right', 'middle' (got 'Left')"),
    ('a mouse button must be named', {'main.sf': 'import pixel as px\npx.mouseDown()\n'},
     'main.sf:2: wrong number of arguments to pixel.mouseDown (expected 1, got 0)'),
    ('setXY takes two', {'main.sf': 'import pixel as px\npx.Rect(1, 1).setXY(1)\n'},
     'main.sf:2: wrong number of arguments to Rect.setXY (expected 2, got 1)'),
    ('setXY of nil', {'main.sf': 'import pixel as px\npx.Rect(1, 1).setXY(1, nil)\n'},
     'main.sf:2: argument 2 of Rect.setXY must be a num (got nil)'),
    ('setScale of a str', {'main.sf': "import pixel as px\npx.Circle(1).setScale('2')\n"},
     'main.sf:2: argument 1 of Circle.setScale must be a num (got str)'),
    ('a shift step with scale and scaleX', {'main.sf': 'import pixel as px\npx.Rect(1, 1).shift({time = 1, scale = 2, scaleX = 1})\n'},
     'main.sf:2: argument 1 of Rect.shift: scale goes with neither scaleX nor scaleY (scale is both)'),
    ('a shift step with scaleY and scale, in a list', {'main.sf': 'import pixel as px\npx.Rect(1, 1).shift({{time = 1}, {time = 1, scaleY = 1, scale = 2}})\n'},
     'main.sf:2: argument 1 of Rect.shift: scale of step 1 goes with neither scaleX nor scaleY (scale is both)'),
    ('pixel.goto of a str', {'main.sf': "import pixel as px\npx.goto('Title')\n"},
     'main.sf:2: argument 1 of pixel.goto must be a class (got str)'),
    ('pixel.goto with an unknown effect', {'main.sf': "import pixel as px\nclass T(px.Scene) end\npx.goto(T, 'slide')\n"},
     "main.sf:3: argument 2 of pixel.goto must be an effect: 'fade', 'slideLeft', 'slideRight', 'rotateLeft', 'rotateRight' or nil (got 'slide')"),
    ('pixel.goto of 0 seconds', {'main.sf': "import pixel as px\nclass T(px.Scene) end\npx.goto(T, 'fade', 0)\n"},
     'main.sf:3: argument 3 of pixel.goto must be more than 0 and less than math.HUGE (got 0)'),
    ('pixel.goto of a class that is no scene', {'main.sf': 'import pixel as px\nclass Foo end\npx.goto(Foo)\n'},
     'pixel.goto(Foo): Foo is no scene; a scene class inherits pixel.Scene'),
    ('a scene class whose init does not call super.init', {'main.sf': 'import pixel as px\nclass T(px.Scene)\n    func init()\n    end\nend\npx.goto(T)\n'},
     'pixel.goto(T): T.init must call super.init()'),
    ('a scene made by calling its class', {'main.sf': 'import pixel as px\nclass T(px.Scene) end\nT()\n'},
     'main.sf:3: a scene is made by pixel.goto(SceneClass), not by calling its class'),
    ('an error in a scene init', {'main.sf': "import pixel as px\nclass T(px.Scene)\n    func init()\n        super.init()\n        error('no')\n    end\nend\npx.goto(T)\n"},
     'main.sf:5: no'),
    ('a sound of no file', {'main.sf': "import pixel as px\npx.Sound('none.wav')\n"},
     "main.sf:2: cannot read 'none.wav': no such file"),
    ('a sound file of another kind', {'a.ogg': b'OggS' + bytes(60), 'main.sf': "import pixel as px\npx.Sound('a.ogg')\n"},
     "main.sf:2: cannot read 'a.ogg' as a sound: it is not a WAV or MP3 file"),
    ('an ADPCM WAV', {'a.wav': wav(8000, 1, 16, 0.01, 440).replace(struct.pack('<HH', 1, 1), struct.pack('<HH', 2, 1), 1),
                      'main.sf': "import pixel as px\npx.Sound('a.wav')\n"},
     "main.sf:2: cannot read 'a.wav' as WAV: it is compressed (such as ADPCM); save it as PCM WAV, or use MP3"),
    ('a WAV of 6 channels', {'a.wav': wav(8000, 6, 16, 0.01, 440), 'main.sf': "import pixel as px\npx.Sound('a.wav')\n"},
     "main.sf:2: cannot read 'a.wav' as WAV: it has more than 2 channels; save it as mono or stereo"),
    ('a WAV with no data', {'a.wav': b'RIFF' + struct.pack('<I', 28) + b'WAVEfmt ' + struct.pack('<IHHIIHH', 16, 1, 1, 8000, 16000, 2, 16),
                            'main.sf': "import pixel as px\npx.Sound('a.wav')\n"},
     "main.sf:2: cannot read 'a.wav' as WAV: it has no data chunk"),
    ('a damaged MP3', {'a.mp3': b'\xff\xfb' + bytes(300), 'main.sf': "import pixel as px\npx.Sound('a.mp3')\n"},
     "main.sf:2: cannot read 'a.mp3' as MP3: it is damaged"),
    ('a sound volume over 1', {'a.wav': wav(8000, 1, 16, 0.01, 440), 'main.sf': "import pixel as px\npx.Sound('a.wav').setVolume(2)\n"},
     'main.sf:2: argument 1 of Sound.setVolume must be from 0 to 1 (got 2)'),
    ('config.sf and the old conf.sf together', {'config.sf': "const HOST = 'pixel'\n", 'conf.sf': "const HOST = 'pixel'\n",
                                                'main.sf': 'import pixel\n'},
     'config.sf and the old conf.sf are both here: remove conf.sf, and write import config instead of import conf in the program'),
    ('the settings file spelled Config.sf', {'Config.sf': "const HOST = 'pixel'\n", 'main.sf': 'import pixel\n'},
     'the settings file is named Config.sf; name it config.sf (import config finds only that spelling)'),
    ('the old name conf.sf', {'conf.sf': "const HOST = 'pixel'\n", 'main.sf': 'import pixel\n'},
     'conf.sf is now called config.sf: rename the file, and write import config instead of import conf in the program'),
    ('a timer of 0 seconds', {'main.sf': 'import pixel as px\npx.Timer(0, func() end)\n'},
     'main.sf:2: argument 1 of Timer.init must be more than 0 and less than math.HUGE (got 0)'),
    ('a timer count of 0', {'main.sf': 'import pixel as px\npx.Timer(0.01, func() end, 0)\n'},
     'main.sf:2: argument 3 of Timer.init must be an integer 1 or more, or math.HUGE (got 0)'),
    ('a timer count of a fraction', {'main.sf': 'import pixel as px\npx.Timer(0.01, func() end, 1.5)\n'},
     'main.sf:2: argument 3 of Timer.init must be an integer 1 or more, or math.HUGE (got 1.5)'),
    ('a timer of no function', {'main.sf': 'import pixel as px\npx.Timer(0.01, 5)\n'},
     'main.sf:2: argument 2 of Timer.init must be a func (got num)'),
    ('addTimer of math.HUGE seconds', {'main.sf': 'import pixel as px\npx.Rect(1, 1).addTimer(math.HUGE, func() end)\n'},
     'main.sf:2: argument 1 of Rect.addTimer must be more than 0 and less than math.HUGE (got inf)'),
    ('removeAfter of a negative time', {'main.sf': 'import pixel as px\npx.Circle(1).removeAfter(-5)\n'},
     'main.sf:2: argument 1 of Circle.removeAfter must be more than 0 and less than math.HUGE (got -5)'),
    ('removeWhenOut of a negative margin', {'main.sf': 'import pixel as px\npx.Rect(1, 1).removeWhenOut(-1)\n'},
     'main.sf:2: argument 1 of Rect.removeWhenOut must be 0 or more and less than math.HUGE (got -1)'),
    ('removeWhenOut of math.HUGE', {'main.sf': 'import pixel as px\npx.Group().removeWhenOut(math.HUGE)\n'},
     'main.sf:2: argument 1 of Group.removeWhenOut must be 0 or more and less than math.HUGE (got inf)'),
    ('an error in a timer, frame 6', {'main.sf': "import pixel as px\npx.Timer(0.1, func(n)\n    error('late')\nend)\n"},
     'main.sf:3: late'),
    ('a button name', {'main.sf': "import pixel as px\nprint(px.down('jump'))\n"},
     "main.sf:2: argument 1 of pixel.down must be a button name: 'left', 'right', 'up', 'down', 'a', 'b', 'x', 'y', 'start' (got 'jump')"),
    ('pixel.run twice', {'main.sf': 'import pixel as px\nfunc f(dt) end\npx.run(f)\npx.run(f)\n'},
     'main.sf:4: pixel.run was already called'),
    ('an error in pixel.run, frame 3', {'main.sf': "import pixel as px\nfunc u(dt)\n    if px.frame() == 3 then error('boom') end\nend\npx.run(u)\n"},
     'main.sf:3: boom'),
    ('an error in an update method', {'main.sf': "import pixel as px\nclass B(px.Rect)\n    func update(dt)\n        if px.frame() == 2 then error('bad') end\n    end\nend\nB(1, 1)\n"},
     'main.sf:4: bad'),
    ('a color of a name', {'main.sf': "import pixel as px\npx.Circle(5, 'red')\n"},
     "main.sf:2: argument 2 of Circle.init must be a color like '#ff8000', '#ff800080', or 0xff8000ff or nil (got 'red')"),
    ('a color of a negative number', {'main.sf': "import pixel as px\npx.Text('a').setColor(-1)\n"},
     "main.sf:2: argument 1 of Text.setColor must be a color like '#ff8000', '#ff800080', or 0xff8000ff (got -1)"),
    ('a color over 0xffffffff', {'main.sf': "import pixel as px\npx.Text('a').setColor(0x100000000)\n"},
     "main.sf:2: argument 1 of Text.setColor must be a color like '#ff8000', '#ff800080', or 0xff8000ff (got 4294967296)"),
    ('a color of a fraction', {'main.sf': "import pixel as px\npx.Text('a').setColor(1.5)\n"},
     "main.sf:2: argument 1 of Text.setColor must be a color like '#ff8000', '#ff800080', or 0xff8000ff (got 1.5)"),
    ('a color of a bool', {'main.sf': "import pixel as px\npx.Text('a').setColor(true)\n"},
     "main.sf:2: argument 1 of Text.setColor must be a color like '#ff8000', '#ff800080', or 0xff8000ff (got true)"),
    ('a short color', {'main.sf': "import pixel as px\npx.Rect(1, 1).setLineColor('#fff')\n"},
     "main.sf:2: argument 1 of Rect.setLineColor must be a color like '#ff8000', '#ff800080', or 0xff8000ff or nil (got '#fff')"),
    ('rgb channel out of range', {'main.sf': 'import pixel as px\npx.rgb(256, 0, 0)\n'},
     'main.sf:2: argument 1 of pixel.rgb must be from 0 to 255 (got 256)'),
    ('rgba alpha negative', {'main.sf': 'import pixel as px\npx.rgba(0, 0, 0, -1)\n'},
     'main.sf:2: argument 4 of pixel.rgba must be from 0 to 255 (got -1)'),
    ('mix with nan t', {'main.sf': "import pixel as px\npx.mix('#ff0000', '#0000ff', 0 / 0)\n"},
     'main.sf:2: argument 3 of pixel.mix must not be nan (got nan)'),
    ('tint with bad color', {'main.sf': "import pixel as px\npx.tint('red', '#ffffff')\n"},
     "main.sf:2: argument 1 of pixel.tint must be a color like '#ff8000', '#ff800080', or 0xff8000ff (got 'red')"),
    ('gradient negative count', {'main.sf': "import pixel as px\npx.gradient('#ff0000', '#0000ff', -1)\n"},
     'main.sf:2: argument 3 of pixel.gradient must be from 0 to 65536 (got -1)'),
    ('gradient count over limit', {'main.sf': "import pixel as px\npx.gradient('#ff0000', '#0000ff', 65537)\n"},
     'main.sf:2: argument 3 of pixel.gradient must be from 0 to 65536 (got 65537)'),
    ('setTint of bad color', {'main.sf': "import pixel as px\npx.Rect(4, 4).setTint('red')\n"},
     "main.sf:2: argument 1 of Rect.setTint must be a color like '#ff8000', '#ff800080', or 0xff8000ff or nil (got 'red')"),
    ('setGradient second color nil', {'main.sf': "import pixel as px\npx.Rect(4, 4).setGradient('#ff0000', nil)\n"},
     "main.sf:2: argument 2 of Rect.setGradient must be a color like '#ff8000', '#ff800080', or 0xff8000ff (got nil)"),
    ('setGradient nil with second color', {'main.sf': "import pixel as px\npx.Rect(4, 4).setGradient(nil, '#ff0000')\n"},
     "main.sf:2: argument 1 of Rect.setGradient must be a color like '#ff8000', '#ff800080', or 0xff8000ff (got nil)"),
    ('setGradient nan angle', {'main.sf': "import pixel as px\npx.Text('A').setGradient('#ff0000', '#0000ff', 0 / 0)\n"},
     'main.sf:2: argument 3 of Text.setGradient must not be nan or math.HUGE (got nan)'),
    ('setGradient inf angle', {'main.sf': "import pixel as px\npx.Circle(4).setGradient('#ff0000', '#0000ff', math.HUGE)\n"},
     'main.sf:2: argument 3 of Circle.setGradient must not be nan or math.HUGE (got inf)'),
    ('setBlend invalid mode', {'main.sf': "import pixel as px\npx.Rect(4, 4).setBlend('xor')\n"},
     "main.sf:2: argument 1 of Rect.setBlend must be 'normal', 'add', 'multiply' or 'screen' (got 'xor')"),
    ('setGradient too few stops', {'main.sf': "import pixel as px\npx.Rect(4, 4).setGradient({'#ff0000'})\n"},
     'main.sf:2: argument 1 of Rect.setGradient: needs 2 to 8 stops (got 1)'),
    ('setGradient too many stops', {'main.sf': "import pixel as px\npx.Rect(4, 4).setGradient({'#000000','#111111','#222222','#333333','#444444','#555555','#666666','#777777','#888888'})\n"},
     'main.sf:2: argument 1 of Rect.setGradient: needs 2 to 8 stops (got 9)'),
    ('setGradient decreasing stop position', {'main.sf': "import pixel as px\npx.Rect(4, 4).setGradient({{0.6, '#ff0000'}, {0.4, '#0000ff'}})\n"},
     'main.sf:2: argument 1 of Rect.setGradient: stop 1 position must be 0 to 1 and not less than the previous (got 0.4)'),
    ('setGradient stop position over 1', {'main.sf': "import pixel as px\npx.Rect(4, 4).setGradient({{0, '#ff0000'}, {1.5, '#0000ff'}})\n"},
     'main.sf:2: argument 1 of Rect.setGradient: stop 1 position must be 0 to 1 and not less than the previous (got 1.5)'),
    ('setGradient stop nan position', {'main.sf': "import pixel as px\npx.Rect(4, 4).setGradient({{0 / 0, '#ff0000'}, {1, '#0000ff'}})\n"},
     'main.sf:2: argument 1 of Rect.setGradient: stop 0 position must be 0 to 1 and not less than the previous (got nan)'),
    ('setGradient stops list extra arg', {'main.sf': "import pixel as px\npx.Rect(4, 4).setGradient({'#ff0000', '#0000ff'}, 45, 90)\n"},
     'main.sf:2: Rect.setGradient with a stops list takes at most 2 arguments (stops, angle)'),
    ('setRadialGradient non-positive r', {'main.sf': "import pixel as px\npx.Circle(8).setRadialGradient('#ffffff', '#000000', 0, 0, 0)\n"},
     'main.sf:2: argument 5 of Circle.setRadialGradient must be greater than 0 (got 0)'),
    ('setRadialGradient nan r', {'main.sf': "import pixel as px\npx.Text('A').setRadialGradient({'#ffffff', '#000000'}, 0, 0, 0 / 0)\n"},
     'main.sf:2: argument 4 of Text.setRadialGradient must not be nan or math.HUGE (got nan)'),
    ('setTintRadialGradient negative r', {'main.sf': "import pixel as px\npx.DotMap(4, 4).setTintRadialGradient('#ffffff', '#000000', 0, 0, -2)\n"},
     'main.sf:2: argument 5 of DotMap.setTintRadialGradient must be greater than 0 (got -2)'),
    ('Group has no setTintGradient', {'main.sf': "import pixel as px\npx.Group().setTintGradient('#ffffff', '#000000')\n"},
     "main.sf:2: field 'setTintGradient' not found in Group obj"),
    ('DotMap rows of different lengths', {'main.sf': "import pixel as px\npx.DotMap({{'#000000', nil}, {nil}})\n"},
     'main.sf:2: argument 1 of DotMap.init: row 1 has 1 points; row 0 has 2'),
    ('a bad point in DotMap rows', {'main.sf': "import pixel as px\npx.DotMap({{'#000000', 'bad'}})\n"},
     "main.sf:2: argument 1 of DotMap.init: row 0, point 1 must be a color like '#ff8000', '#ff800080', or 0xff8000ff or nil (got 'bad')"),
    ('DotMap of something else', {'main.sf': "import pixel as px\npx.DotMap('big')\n"},
     "main.sf:2: argument 1 of DotMap.init must be a list of rows or a width (got 'big')"),
    ('DotMap too wide', {'main.sf': 'import pixel as px\npx.DotMap(1025, 1)\n'},
     'main.sf:2: argument 1 of DotMap.init must be from 1 to 1024 (got 1025)'),
    ('DotMap with a width only', {'main.sf': 'import pixel as px\npx.DotMap(5)\n'},
     'main.sf:2: DotMap takes a list of rows, or a width and a height'),
    ('a negative size', {'main.sf': 'import pixel as px\npx.Rect(-1, 5)\n'},
     'main.sf:2: argument 1 of Rect.init must be 0 or more (got -1)'),
    ('alpha out of 0 to 1', {'main.sf': 'import pixel as px\npx.Circle(5).setAlpha(1.5)\n'},
     'main.sf:2: argument 1 of Circle.setAlpha must be from 0 to 1 (got 1.5)'),
    ('a line width of 0', {'main.sf': 'import pixel as px\npx.Circle(5).setLineWidth(0)\n'},
     'main.sf:2: argument 1 of Circle.setLineWidth must be 1 or more (got 0)'),
    ('a text width under a letter', {'main.sf': "import pixel as px\npx.Text('a').setWidth(3)\n"},
     'main.sf:2: argument 1 of Text.setWidth must be from 4 to 100000 (got 3)'),
    ('a fraction for a radius', {'main.sf': 'import pixel as px\npx.Circle(2.5)\n'},
     'main.sf:2: argument 1 of Circle.init must be an integer (got 2.5)'),
    ('pixel.Display made itself', {'main.sf': 'import pixel as px\npx.Display()\n'},
     'main.sf:2: pixel.Display is the parent of the display objects; make an Image, Sprite, DotMap, Shape (Circle, Rect ...), Text or Group'),
    ('a class right under pixel.Display', {'main.sf': 'import pixel as px\nclass Mine(px.Display)\n    let n = 1\nend\nMine()\n'},
     'main.sf:5: pixel.Display is the parent of the display objects; make an Image, Sprite, DotMap, Shape (Circle, Rect ...), Text or Group'),
    ('Group.add of something else', {'main.sf': "import pixel as px\nclass A end\npx.Group().add(A())\n"},
     'main.sf:3: argument 1 of Group.add must be a display object of pixel (got obj)'),
    ('Group.add of a removed object', {'main.sf': "import pixel as px\nlet r = px.Rect(1, 1)\nr.remove()\npx.Group().add(r)\n"},
     'main.sf:4: argument 1 of Group.add was removed; make a new one'),
    ('a group into itself', {'main.sf': "import pixel as px\nlet a = px.Group()\nlet b = px.Group()\na.add(b)\nb.add(a)\n"},
     'main.sf:5: argument 1 of Group.add holds this group; a group cannot go into itself'),
    ('the old module name', {'main.sf': 'import px\n'},
     "module 'px'"),
    ('WIDTH 801', {'config.sf': "const HOST = 'pixel'\nconst WIDTH = 801\n", 'main.sf': 'import pixel\n'},
     'config.sf:2: WIDTH must be an integer from 160 to 800'),
    ('HEIGHT 159', {'config.sf': "const HOST = 'pixel'\nconst HEIGHT = 159\n", 'main.sf': 'import pixel\n'},
     'config.sf:2: HEIGHT must be an integer from 160 to 800'),
    ('SCALE 0', {'config.sf': "const HOST = 'pixel'\nconst SCALE = 0\n", 'main.sf': 'import pixel\n'},
     'config.sf:2: SCALE must be an integer from 1 to 16'),
    ('SCALE 17 (BUG-11 upper bound)', {'config.sf': "const HOST = 'pixel'\nconst SCALE = 17\n", 'main.sf': 'import pixel\n'},
     'config.sf:2: SCALE must be an integer from 1 to 16'),
    ('a bad BACKGROUND', {'config.sf': "const HOST = 'pixel'\nconst BACKGROUND = 'black'\n", 'main.sf': 'import pixel\n'},
     "config.sf:2: BACKGROUND must be a color like '#ff8000'"),
    ('the old PALETTE', {'config.sf': "const HOST = 'pixel'\nconst PALETTE = {'#000000'}\n", 'main.sf': 'import pixel\n'},
     "config.sf:2: PALETTE is no longer used: the screen is RGB and colors are strings like '#ff8000'"),
    ('HOST of another name', {'config.sf': "const HOST = 'gl'\n", 'main.sf': 'import pixel\n'},
     "config.sf:1: HOST must be 'pixel'"),
    ('Image of no file', {'main.sf': "import pixel as px\npx.Image('none.png')\n"},
     "main.sf:2: cannot read 'none.png': no such file"),
    ('Image of a path out of the project', {'main.sf': "import pixel as px\npx.Image('../a.png')\n"},
     "main.sf:2: invalid path '../a.png' in Image.init; '.' and '..' cannot be used"),
    ('Image of a file that is no PNG', {'a.png': b'GIF89a......', 'main.sf': "import pixel as px\npx.Image('a.png')\n"},
     "main.sf:2: cannot read 'a.png' as PNG: it is not a PNG file"),
    ('Image of a damaged PNG', {'a.png': png(4, 4, 6, 8, [[1, 2, 3, 255]] * 16)[:-20] + b'x' * 20,
                                'main.sf': "import pixel as px\npx.Image('a.png')\n"},
     "main.sf:2: cannot read 'a.png' as PNG: the file is damaged"),
    ('Image of an interlaced PNG', {'a.png': png(4, 4, 6, 8, [[1, 2, 3, 255]] * 16, interlace=1),
                                    'main.sf': "import pixel as px\npx.Image('a.png')\n"},
     "main.sf:2: cannot read 'a.png' as PNG: interlaced PNG is not supported; save it without interlacing"),
    ('Image of a PNG too wide', {'a.png': png(2049, 1, 0, 1, [[0]] * 2049),
                                 'main.sf': "import pixel as px\npx.Image('a.png')\n"},
     "main.sf:2: cannot read 'a.png' as PNG: it is larger than 2048 x 2048 points"),
    ('Image of a folder', {'d/x.txt': 'x', 'main.sf': "import pixel as px\npx.Image('d')\n"},
     "main.sf:2: cannot read 'd': "),
]


def sprite_error(name, code, text, line=None):
    """an error case with the tests' sheet s.png and sh = px.ImageSheet('s.png', 16, 8): code from line 3, the
    error on its last line (or line)"""
    line = 3 + code.count(chr(10)) if line is None else line
    return (name, dict(SHEET_FILES, **{'main.sf': "import pixel as px\nlet sh = px.ImageSheet('s.png', 16, 8)\n"
                                       + code + "\n"}), f'main.sf:{line}: ' + text)


ERRORS += [
    sprite_error('ImageRegion at -1', "px.ImageRegion('s.png', -1, 0, 4, 4)",
                 'argument 2 of ImageRegion.init must be 0 or more (got -1)'),
    sprite_error('ImageRegion 0 wide', "px.ImageRegion('s.png', 0, 0, 0, 4)",
                 'argument 4 of ImageRegion.init must be 1 or more (got 0)'),
    sprite_error('ImageRegion outside', "px.ImageRegion('s.png', 60, 0, 16, 8)",
                 "the region 60, 0, 16, 8 of 's.png' goes outside the picture (69 x 19 points)"),
    sprite_error('ImageRegion far outside', "px.ImageRegion('s.png', 0, 9007199254740992, 1, 1)",
                 "the region 0, 9007199254740992, 1, 1 of 's.png' goes outside the picture (69 x 19 points)"),
    sprite_error('ImageRegion of no file', "px.ImageRegion('x.png', 0, 0, 1, 1)", "cannot read 'x.png': no such file"),
    sprite_error('ImageRegion.setFrame is no method', "px.ImageRegion('s.png', 0, 0, 1, 1).setFrame(0)",
                 "field 'setFrame' not found in ImageRegion obj"),
    sprite_error('ImageSheet frames 0 wide', "px.ImageSheet('s.png', 0, 8)",
                 'argument 2 of ImageSheet.init must be 1 or more (got 0)'),
    sprite_error('ImageSheet frames too big', "px.ImageSheet('s.png', 64, 64)",
                 "a frame of 64 x 64 points does not fit in 's.png' (69 x 19 points)"),
    sprite_error('ImageSheet count over its frames', "px.ImageSheet('s.png', 16, 8, 9)",
                 'argument 4 of ImageSheet.init must be from 1 to 8 (got 9)'),
    sprite_error('ImageSheet made twice', "class Sh(px.ImageSheet)\n    func init()\n        super.init('s.png', 16, 8)\n"
                 "        super.init('s.png', 8, 8)\n    end\nend\nSh()",
                 'ImageSheet.init: this sheet is made already; make a new px.ImageSheet', 6),
    sprite_error('ImageSheet into a group', 'px.Group().add(sh)',
                 'argument 1 of Group.add must be a display object of pixel (got obj)'),
    sprite_error('Sprite of a path', "px.Sprite('s.png')",
                 "argument 1 of Sprite.init must be a pixel.ImageSheet (got 's.png')"),
    sprite_error('Sprite of a sheet not made', "class Sh(px.ImageSheet)\n    func init() end\nend\npx.Sprite(Sh())",
                 'argument 1 of Sprite.init must be a pixel.ImageSheet (got obj)'),
    sprite_error('Sprite not made', "class Hero(px.Sprite)\n    func init() end\nend\nHero().play({time = 1})",
                 'Sprite.play: this Sprite is not made yet (call super.init(sheet) in init)'),
    sprite_error('Sprite.play of a number', 'px.Sprite(sh).play(5)', 'argument 1 of Sprite.play must be a dict (got 5)'),
    sprite_error('Sprite.play of {}', 'px.Sprite(sh).play({})', 'argument 1 of Sprite.play must be a dict (got list)'),
    sprite_error('Sprite.play without time', 'px.Sprite(sh).play({frames = {0}})',
                 'argument 1 of Sprite.play needs time (seconds)'),
    sprite_error('Sprite.play time of a str', "px.Sprite(sh).play({time = '1'})",
                 "argument 1 of Sprite.play: time must be a num (got '1')"),
    sprite_error('Sprite.play time 0', 'px.Sprite(sh).play({time = 0})',
                 'argument 1 of Sprite.play: time must be more than 0 and less than math.HUGE (got 0)'),
    sprite_error('Sprite.play time math.HUGE', 'px.Sprite(sh).play({time = math.HUGE})',
                 'argument 1 of Sprite.play: time must be more than 0 and less than math.HUGE (got inf)'),
    sprite_error('Sprite.play frames of a number', 'px.Sprite(sh).play({time = 1, frames = 3})',
                 'argument 1 of Sprite.play: frames must be a list of frame numbers (got 3)'),
    sprite_error('Sprite.play no frames', 'px.Sprite(sh).play({time = 1, frames = {}})',
                 'argument 1 of Sprite.play: frames must not be empty'),
    sprite_error('Sprite.play frame 1.5', 'px.Sprite(sh).play({time = 1, frames = {0, 1, 1.5}})',
                 'argument 1 of Sprite.play: frame 2 of frames must be an integer (got 1.5)'),
    sprite_error('Sprite.play frame 8', 'px.Sprite(sh).play({time = 1, frames = {0, 1, 8}})',
                 'argument 1 of Sprite.play: frame 2 of frames is not in the sheet (0 to 7, got 8)'),
    sprite_error('Sprite.play frame past the count', "px.Sprite(px.ImageSheet('s.png', 16, 8, 6)).play({time = 1, frames = {6}})",
                 'argument 1 of Sprite.play: frame 0 of frames is not in the sheet (0 to 5, got 6)'),
    sprite_error('Sprite.play onEnd of a str', "px.Sprite(sh).play({time = 1, onEnd = 'f'})",
                 "argument 1 of Sprite.play: onEnd must be a func (got 'f')"),
    sprite_error('Sprite.play unknown key', 'px.Sprite(sh).play({time = 1, loop = 2})',
                 "argument 1 of Sprite.play has an unknown key 'loop' (the keys are time, frames, onEnd)"),
    sprite_error('Sprite.play 0 loops', 'px.Sprite(sh).play({time = 1}, 0)',
                 'argument 2 of Sprite.play must be an integer 1 or more, or math.HUGE (got 0)'),
    sprite_error('Sprite.setFrame 8', 'px.Sprite(sh).setFrame(8)', 'argument 1 of Sprite.setFrame must be from 0 to 7 (got 8)'),
    sprite_error('Image of a number', 'px.Image(5)', 'argument 1 of Image.init must be a path or a pixel.ImageSheet (got 5)'),
    sprite_error('Image of a path and a number', "px.Image('s.png', 2)",
                 'Image takes a path, or a pixel.ImageSheet and a frame number'),
    sprite_error('Image of a sheet without a frame', 'px.Image(sh)', 'argument 2 of Image.init must be from 0 to 7 (got nil)'),
    sprite_error('Image of a sheet, frame 8', 'px.Image(sh, 8)', 'argument 2 of Image.init must be from 0 to 7 (got 8)'),
    sprite_error('Image of a sheet, frame 1.5', 'px.Image(sh, 1.5)', 'argument 2 of Image.init must be an integer (got 1.5)'),
    sprite_error('Image of a Rect and a frame', 'px.Image(px.Rect(4, 4), 0)',
                 'argument 1 of Image.init must be a path or a pixel.ImageSheet (got obj)'),
    sprite_error('Sprite of a Timer', 'px.Sprite(px.Timer(1, func() end))',
                 'argument 1 of Sprite.init must be a pixel.ImageSheet (got obj)'),
    sprite_error('Sprite.play frame math.HUGE', 'px.Sprite(sh).play({time = 1, frames = {0, math.HUGE}})',
                 'argument 1 of Sprite.play: frame 1 of frames must be an integer (got inf)'),
    sprite_error('Sprite.setFrame 1.5', 'px.Sprite(sh).setFrame(1.5)', 'argument 1 of Sprite.setFrame must be an integer (got 1.5)'),
    sprite_error('Sprite.setFrame not made', "class Hero(px.Sprite)\n    func init() end\nend\nHero().setFrame(1)",
                 'Sprite.setFrame: this Sprite is not made yet (call super.init(sheet) in init)'),
    sprite_error('ImageSheet count 1.5', "px.ImageSheet('s.png', 16, 8, 1.5)",
                 'argument 4 of ImageSheet.init must be an integer (got 1.5)'),
    sprite_error('ImageRegion at 1.5', "px.ImageRegion('s.png', 1.5, 0, 4, 4)",
                 'argument 2 of ImageRegion.init must be an integer (got 1.5)'),
    sprite_error('ImageRegion.setAlpha of a str', "px.ImageRegion('s.png', 0, 0, 4, 4).setAlpha('x')",
                 'argument 1 of ImageRegion.setAlpha must be a num (got str)'),
]


BIG = "const HOST = 'pixel'\nconst WIDTH = 800\nconst HEIGHT = 800\nconst BACKGROUND = '#1b2340'\n"
BALL = png(24, 24, 6, 8, [[x * 10, y * 10, 200, 255 if (x - 12) ** 2 + (y - 12) ** 2 < 70 else
                           (90 if (x - 12) ** 2 + (y - 12) ** 2 < 130 else 0)] for y in range(24) for x in range(24)])
# The drawing in bands (규격.md 3장): the frames drawn by 1, 3 and 16 workers are the same, point for point
# (--frame-hashes: every frame's CRC). 800 x 800 points: always more than one worker
# anchors point by point: the screen as worked out here (each point the color, or the background). The scaled
# squares are ones where folding the anchor into the transform's move put the corner a hair right of x (it
# lost the first column and row)
def scaled_square(s, w, x0):
    return (f"import pixel as px\npx.Rect({w}, {w}, '#ffffff').setXY({x0}, {x0}).setAnchor(0, 0).setScale({s})\n",
            lambda x, y: 0 <= math.floor((x - x0) / s) < w and 0 <= math.floor((y - x0) / s) < w)


ANCHOR_POINTS = [
    ('a 4 x 2 Rect from its corner at (10, 20)',
     "import pixel as px\npx.Rect(4, 2, '#ffffff').setXY(10, 20).setAnchor(0, 0)\n",
     lambda x, y: 10 <= x <= 13 and 20 <= y <= 21),
    ('turned 90 degrees about that corner',
     "import pixel as px\npx.Rect(4, 2, '#ffffff').setXY(10, 20).setAnchor(0, 0).setRot(90)\n",
     lambda x, y: 8 <= x <= 9 and 20 <= y <= 23),
    ('flipped about that corner',
     "import pixel as px\npx.Rect(4, 2, '#ffffff').setXY(10, 20).setAnchor(0, 0).setScaleX(-1)\n",
     lambda x, y: 6 <= x <= 9 and 20 <= y <= 21),
    ('from its bottom right corner',
     "import pixel as px\npx.Rect(5, 3, '#ffffff').setXY(10, 20).setAnchor(1, 1)\n",
     lambda x, y: 5 <= x <= 9 and 17 <= y <= 19),
    ('in a group turned 90 degrees',
     "import pixel as px\nlet g = px.Group().setXY(80, 80).setRot(90)\n"
     "let r = px.Rect(4, 2, '#ffffff').setAnchor(0, 0)\ng.add(r)\nr.setX(10)\n",
     lambda x, y: 78 <= x <= 79 and 90 <= y <= 93),
    ('a Circle from its corner',
     "import pixel as px\npx.Circle(3, '#ffffff').setXY(20, 30).setAnchor(0, 0)\n",
     lambda x, y: (x - 23) ** 2 + (y - 33) ** 2 <= 12),
    ('an odd Rect on whole points from its corner, an even one from its center',
     "import pixel as px\npx.Rect(5, 5, '#ffffff').setXY(40, 40).setAnchor(0, 0)\npx.Rect(4, 4, '#ffffff').setXY(60, 60)\n",
     lambda x, y: (40 <= x <= 44 and 40 <= y <= 44) or (58 <= x <= 61 and 58 <= y <= 61)),
] + [(f'a {w} x {w} square from its corner at ({x0}, {x0}), scale {s}',) + scaled_square(s, w, x0)
     for s, w, x0 in ((1.1, 7, 6), (2.414, 13, 15), (0.7, 3, 7), (3.3, 4, 13), (1.3, 11, 57), (0.6, 11, 7))]


# a Group's clip point by point (규격 6.6): only the points of its box show (left and top sides in, as a Rect of the
# box: from its corner, each point by the center of its block). A white 60 x 60 Rect in each group
def clip_points(group, want):
    return ('import pixel as px\nlet g = px.Group()' + group + "\ng.add(px.Rect(60, 60, '#ffffff'))\n", want)


CLIP_POINTS = [
    ('a 20 x 10 clip at (40, 40)',) + clip_points('.setXY(40, 40).setClip(20, 10)',
                                                  lambda x, y: 30 <= x <= 49 and 35 <= y <= 44),
    ('moved (10, 5)',) + clip_points('.setXY(40, 40).setClip(20, 10, 10, 5)', lambda x, y: 40 <= x <= 59 and 40 <= y <= 49),
    ('in a group of scale 2',) + clip_points('.setXY(40, 40).setScale(2).setClip(10, 6)',
                                             lambda x, y: 30 <= x <= 49 and 34 <= y <= 45),
    ('flipped: the sides, as a flipped Rect\'s',) + clip_points('.setXY(40, 40).setScaleX(-1).setClip(10, 6, 2, 0)',
                                                                lambda x, y: 33 <= x <= 42 and 37 <= y <= 42),
    ('turned 90 degrees: as a turned Rect',) + clip_points('.setXY(80, 80).setRot(90).setClip(20, 10, 5, 0)',
                                                          lambda x, y: 75 <= x <= 84 and 75 <= y <= 94),
    ('between points',) + clip_points('.setXY(40.5, 40.5).setClip(10, 10)', lambda x, y: 36 <= x <= 45 and 36 <= y <= 45),
    ('a clip in a clip, and an object of the outer one',
     "import pixel as px\nlet g = px.Group().setXY(60, 60).setClip(40, 40)\nlet bar = px.Rect(100, 10, '#ffffff')\n"
     "g.add(bar)\nbar.setY(-15)\nlet h = px.Group().setClip(20, 20)\ng.add(h)\nh.setXY(15, 15)\n"
     "h.add(px.Rect(100, 100, '#ffffff'))\n",
     lambda x, y: (40 <= x <= 79 and 40 <= y <= 49) or (65 <= x <= 79 and 65 <= y <= 79)),
    ('a clip of width 0: nothing',) + clip_points('.setXY(40, 40).setClip(0, 10)', lambda x, y: False),
    ('removeClip',) + clip_points('.setXY(40, 40).setClip(4, 4).removeClip()', lambda x, y: 10 <= x <= 69 and 10 <= y <= 69),
]


# ---------------------------------------------------------------- the fonts of Text (규격 6.5)
# galmuri11-sub.ttf: Galmuri11 (OFL, tests_data/galmuri11-sub-OFL.txt) cut down to the glyphs these tests use
GALMURI_SUB = open(os.path.join(HERE, 'tests_data', 'galmuri11-sub.ttf'), 'rb').read()
# '가' of Galmuri11 as its BDF has it (11 x 11 on the baseline): in a line of 'galmuri' its top is one point below the
# line's top (the baseline is 12 points down)
GA = ['######...#.', '.....#...#.', '.....#...#.', '.....#...#.', '.....#...#.', '....#....##', '....#....#.',
      '...#.....#.', '..#......#.', '##.......#.', '.........#.']
BASIC_A = ['.#.', '#.#', '###', '#.#', '#.#']     # 'A' of the font 'basic' (px_core.c: 25755)


def glyph_at(rows, x0, y0, k=1):
    """the points of a glyph whose top left is (x0, y0), each point k x k"""
    return lambda x, y: (0 <= x - x0 < len(rows[0]) * k and 0 <= y - y0 < len(rows) * k
                         and rows[(y - y0) // k][(x - x0) // k] == '#')


def font_points(text, more, *glyphs):
    return ("import pixel as px\npx.Text(" + text + ", '#ffffff')" + more + "\n",
            lambda x, y: any(g(x, y) for g in glyphs))


FONT_POINTS = [
    ("'가' of galmuri, its line's top left at (10, 10)",) + font_points(
        "'가'", ".setFont('galmuri').setAnchor(0, 0).setXY(10, 10)", glyph_at(GA, 10, 11)),
    ('galmuri at 24: each point 2 x 2',) + font_points(
        "'가'", ".setFont('galmuri', 24).setAnchor(0, 0).setXY(10, 10)", glyph_at(GA, 10, 12, 2)),
    ('two lines 14 + 3 points apart (setLineSpacing(3))',) + font_points(
        "'가\\n가'", ".setFont('galmuri').setLineSpacing(3).setAnchor(0, 0).setXY(10, 10)", glyph_at(GA, 10, 11),
        glyph_at(GA, 10, 28)),
    ('wrapped at the space (width 30): a space of 5 points, Hangul glyphs of 12',) + font_points(
        "'가 가가'", ".setFont('galmuri').setWidth(30).setAnchor(0, 0).setXY(10, 10)", glyph_at(GA, 10, 11),
        glyph_at(GA, 10, 25), glyph_at(GA, 22, 25)),
    ("'A' of basic at 12: each point 2 x 2",) + font_points(
        "'A'", ".setFontSize(12).setAnchor(0, 0).setXY(10, 10)", glyph_at(BASIC_A, 10, 10, 2)),
]


def font_case(text):
    return {'f.ttf': GALMURI_SUB, 'main.sf': 'import pixel as px\n' + text + '\n'}


FONT_TEXT = "'가나다 ABC gjy?\\n안녕 한글 픽셀 글꼴 점수 게임 끝'"
SAME += [
    ('galmuri is Galmuri11.ttf at 12: wrapped, spaced, turned',
     font_case(f"px.Text({FONT_TEXT}).setFont('galmuri').setWidth(70).setLineSpacing(3).setXY(80, 60).setRot(30)"),
     font_case(f"px.Text({FONT_TEXT}).setFont('f.ttf', 12).setWidth(70).setLineSpacing(3).setXY(80, 60).setRot(30)"),
     ['--frames', '2'], True),
    ('galmuri at 24 is Galmuri11.ttf at 24',
     font_case(f"px.Text({FONT_TEXT}).setFont('galmuri', 24).setAnchor(0, 0).setXY(2, 2)"),
     font_case(f"px.Text({FONT_TEXT}).setFont('f.ttf', 24).setAnchor(0, 0).setXY(2, 2)"), ['--frames', '2'], True),
    ('galmuri at 36 is galmuri scaled 3',
     font_case(f"px.Text({FONT_TEXT}).setFont('galmuri', 36).setAnchor(0, 0).setXY(2, 2)"),
     font_case(f"px.Text({FONT_TEXT}).setFont('galmuri').setScale(3).setAnchor(0, 0).setXY(2, 2)"), ['--frames', '2'],
     True),
    ('basic at 12 is basic scaled 2',
     font_case("px.Text('SCORE 120\\nHI 9').setFontSize(12).setAnchor(0, 0).setXY(3, 5)"),
     font_case("px.Text('SCORE 120\\nHI 9').setScale(2).setAnchor(0, 0).setXY(3, 5)"), ['--frames', '2'], True),
    ('back to basic from galmuri: as it was',
     font_case("px.Text('SCORE 120').setFont('galmuri', 24).setFont('basic').setXY(50, 50)"),
     font_case("px.Text('SCORE 120').setXY(50, 50)"), ['--frames', '2'], True),
    ('a glyph galmuri does not have (Hanja) is its U+FFFD',
     font_case("px.Text('漢字').setFont('galmuri').setXY(50, 50)"),
     font_case("px.Text('\uFFFD\uFFFD').setFont('galmuri').setXY(50, 50)"), ['--frames', '2'], True),
    ('Galmuri11.ttf at 13 is not galmuri',
     font_case(f"px.Text({FONT_TEXT}).setFont('galmuri').setXY(80, 60)"),
     font_case(f"px.Text({FONT_TEXT}).setFont('f.ttf', 13).setXY(80, 60)"), ['--frames', '2'], False),
]

# (name, files, the lines printed)
FONT_LINES = [
    ('the values through every setter; a glyph wider than the width; failed setters change nothing', {
        'f.ttf': GALMURI_SUB, 'main.sf': """import pixel as px
let t = px.Text('가A한글 g')
print(t.getFont(), t.getFontSize(), t.getLineSpacing(), t.getWidth(), t.getHeight())
t.setFont('galmuri')
print(t.getFont(), t.getFontSize(), t.getWidth(), t.getHeight())
t.setFontSize(24)
print(t.getFontSize(), t.getWidth(), t.getHeight())
t.setText('가\\n나\\n다').setLineSpacing(-4)
print(t.getWidth(), t.getHeight(), t.getLineSpacing())
t.setLineSpacing(-1000)
print(t.getHeight())
t.setLineSpacing(0).setFont('f.ttf')
print(t.getFont(), t.getFontSize(), t.getWidth(), t.getHeight())
t.setFont('basic', 12).setText('ABCD EFGH').setWidth(40)
print(t.getWidth(), t.getHeight(), t.getFont(), t.getFontSize())
let ok1, e1 = pcall(t.setFont, 'galmuri', 13)
let ok2, e2 = pcall(t.setFont, 'nofile.ttf')
let ok3, e3 = pcall(t.setLineSpacing, 5000)
let ok4, e4 = pcall(t.setFontSize, 7)
print(ok1, ok2, ok3, ok4, t.getFont(), t.getFontSize(), t.getLineSpacing(), t.getWidth(), t.getHeight(), t.getText())
let u = px.Text('가가').setFont('galmuri').setWidth(4)
print(u.getWidth(), u.getHeight())
""" }, ['basic 6 0 24 6', 'galmuri 12 57 14', '24 114 28', '24 76 -4', '30', 'f.ttf 16 16 57', '40 24 basic 12',
       'false false false false basic 12 0 40 24 ABCD EFGH', '4 28']),
    ('0xRRGGBBAA colors: rgb/rgba, white 0xffffffff, 0x00000000 vs nil, DotMap alpha getPoint', {
        'main.sf': """import pixel as px
print(px.rgb(255, 128, 0) == 0xff8000ff, px.rgba(17, 34, 51, 128) == 0x11223380, px.rgb(255, 255, 255) == 0xffffffff)
let r = px.Rect(10, 10, '#ffffff').setLineColor('#11223380')
print(r.getColor() == 0xffffffff, r.getLineColor() == 0x11223380)
r.setColor(0x00000000).setLineColor(nil)
print(r.getColor(), r.getLineColor())
let t = px.Text('A', 0xff000080)
print(t.getColor() == 0xff000080)
let dm = px.DotMap({{'#ff000080', 0xffffffff, 0x00000000, nil}})
print(dm.getPoint(0, 0) == 0xff000080, dm.getPoint(1, 0) == 0xffffffff, dm.getPoint(2, 0), dm.getPoint(3, 0))
dm.point(2, 0, px.rgba(0, 255, 0, 64))
print(dm.getPoint(2, 0) == 0x00ff0040)
"""}, ['true true true', 'true true', '0 nil', 'true', 'true true nil nil', 'true']),
    ('tint and gradient API: px.mix, px.tint, px.gradient, setTint/getTint, setGradient/getGradient, Text, 0-size', {
        'main.sf': """import pixel as px
print(px.mix('#ff0000', '#0000ff', 0) == 0xff0000ff, px.mix('#ff0000', '#0000ff', 1) == 0x0000ffff,
      px.mix('#00000000', '#ffffffff', 0.5) == 0x80808080, px.mix('#ff0000', '#0000ff', -5) == 0xff0000ff,
      px.mix('#ff0000', '#0000ff', 9) == 0x0000ffff)
print(px.tint('#ffffff', '#ff804080') == 0xff804080, px.tint('#ff8000', 0x00000000) == 0,
      px.tint('#80ff00ff', '#8080ffff') == 0x408000ff)
let g0 = px.gradient('#ff0000', '#0000ff', 0)
let g1 = px.gradient('#ff0000', '#0000ff', 1)
let g2 = px.gradient('#ff0000', '#0000ff', 2)
let g3 = px.gradient('#00000000', '#ffffffff', 3)
print(len(g0), len(g1), g1[0] == 0xff0000ff, len(g2), g2[0] == 0xff0000ff, g2[1] == 0x0000ffff,
      len(g3), g3[1] == 0x80808080)
let r = px.Rect(20, 10, '#ff0000')
print(r.getTint(), r.getGradient())
r.setTint('#ff800080')
print(r.getTint() == 0xff800080)
r.setTint(nil)
print(r.getTint())
r.setGradient('#ff0000', '#0000ff')
let gr = r.getGradient()
print(gr[0] == 0xff0000ff, gr[1] == 0x0000ffff, gr[2], r.getColor() == 0xff0000ff)
r.setLineColor('#ffffff')
print(r.getGradient() ~= nil)
r.setGradient('#ff0000', '#0000ff', -90)
print(r.getGradient()[2])
r.setGradient('#ff0000', '#0000ff', 720)
print(r.getGradient()[2])
r.setColor('#00ff00')
print(r.getGradient(), r.getColor() == 0x00ff00ff)
let t = px.Text('HI', '#abcdef').setGradient('#11223344', '#55667788', 45)
let tg = t.getGradient()
print(tg[0] == 0x11223344, tg[1] == 0x55667788, tg[2], t.getColor() == 0xabcdefff)
t.setGradient(nil)
print(t.getGradient(), t.getColor() == 0xabcdefff)
-- 0-size rect and empty text with gradient: safe (no divide by zero)
px.Rect(0, 10).setGradient('#ff0000', '#0000ff')
px.Text('').setGradient('#ff0000', '#0000ff')
"""}, ['true true true true true', 'true true true', '0 1 true 2 true true 3 true', 'nil nil', 'true', 'nil',
       'true true 90 true', 'true', '270', '0', 'nil true', 'true true 45 true', 'nil true']),
    ('blend, radial gradient, multi-stop, tint gradient API round-trip and clearing', {
        'main.sf': """import pixel as px
let r = px.Rect(20, 10, '#ff0000')
print(r.getBlend(), r.setBlend('add').getBlend(), r.setBlend('multiply').getBlend(), r.setBlend('screen').getBlend(), r.setBlend('normal').getBlend())
r.setGradient({'#ff0000', '#00ff00', '#0000ff'}, 45)
let g = r.getGradient()
print(len(g), g[0] == 0xff0000ff, g[1] == 0x0000ffff, g[2], len(g[3]), g[3][1][0], g[3][1][1] == 0x00ff00ff)
r.setRadialGradient({{0, '#ffffff'}, {0.3, '#ffaa00cc'}, {1, '#00000000'}}, 2, -3)
let rg = r.getRadialGradient()
print(r.getGradient(), rg[0], rg[1], rg[2], len(rg[3]), rg[3][1][0])
r.setRadialGradient('#ffffff', '#000000', 1, 2, 12)
print(r.getRadialGradient()[2])
r.setColor('#00ff00')
print(r.getRadialGradient())
let dm = px.DotMap({{'#ffffff'}})
dm.setTint('#ff8080').setTintGradient({'#ffffff', '#808080', '#000000'}, 0)
print(dm.getTint() == 0xff8080ff, len(dm.getTintGradient()), dm.getTintRadialGradient())
dm.setTintRadialGradient('#ffffffff', '#ffffff00', 0, 0, 5)
print(dm.getTintGradient(), dm.getTintRadialGradient()[2], dm.getTint() == 0xff8080ff)
dm.setTintRadialGradient(nil)
print(dm.getTintRadialGradient(), dm.getTint() == 0xff8080ff)
-- 0-size rect and empty text radial safe
px.Rect(0, 10).setRadialGradient('#ffffff', '#000000')
px.Text('').setRadialGradient('#ffffff', '#000000')
"""}, ['normal add multiply screen normal', '4 true true 45 3 0.5 true', 'nil 2 -3 nil 3 0.3', '12', 'nil',
       'true 4 nil', 'nil 5 true', 'nil true']),
]

ERRORS += [(f'font: {e}', {'main.sf': f'import pixel as px\n{e}\n', 'f.ttf': GALMURI_SUB, 'bad.ttf': GALMURI_SUB[:300]},
            f'main.sf:2: {m}') for e, m in [
    ("px.Text('a').setFont('galmury')",
     "argument 1 of Text.setFont must be 'basic', 'galmuri' or the path of a font file like 'fonts/my.ttf' (got 'galmury')"),
    ("px.Text('a').setFont('galmuri', 13)", "argument 2 of Text.setFont must be a multiple of 12 for the font 'galmuri' (got 13)"),
    ("px.Text('a').setFontSize(7)", "argument 1 of Text.setFontSize must be a multiple of 6 for the font 'basic' (got 7)"),
    ("px.Text('a').setFont('f.ttf', 0)", 'argument 2 of Text.setFont must be from 1 to 1000 (got 0)'),
    ("px.Text('a').setFont('f.ttf').setFontSize(1001)", 'argument 1 of Text.setFontSize must be from 1 to 1000 (got 1001)'),
    ("px.Text('a').setFont('none.ttf')", "cannot read 'none.ttf': no such file"),
    ("px.Text('a').setFont('main.sf')", "cannot read 'main.sf' as a font: it is not a TrueType or OpenType font"),
    ("px.Text('a').setFont('bad.ttf')", "cannot read 'bad.ttf' as a font: it is broken (a table goes past its end)"),
    ("px.Text('a').setFont('../f.ttf')", "invalid path '../f.ttf' in Text.setFont; '.' and '..' cannot be used"),
    ("px.Text('a').setLineSpacing(1001)", 'argument 1 of Text.setLineSpacing must be from -1000 to 1000 (got 1001)'),
    ("px.Text('a').setLineSpacing(1.5)", 'argument 1 of Text.setLineSpacing must be an integer (got 1.5)'),
    ("px.Text('가나다라마바사아자차카타파하가나다라마바사아자차카타파하가나다라마바사').setFont('galmuri', 996)",
     'Text is too large (34860 x 1162 points)'),
]]

DRAW.append(('fonts: galmuri, basic at 12, Galmuri11.ttf at 16 and 12, a wrapped paragraph spaced 2, lines spaced -2, '
             'turned at 24, symbols and a missing glyph, a text set again', {
                 'config.sf': "const HOST = 'pixel'\nconst WIDTH = 240\nconst HEIGHT = 160\nconst BACKGROUND = '#1b2340'\n",
                 'f.ttf': GALMURI_SUB, 'main.sf': """import pixel as px
px.Text('한글 글꼴 galmuri', '#ffffff').setFont('galmuri').setXY(120, 10)
px.Text('SCORE 120', '#f7d84a').setFontSize(12).setAnchor(0, 0).setXY(6, 22)
let p = px.Text('픽셀 게임의 한글 글꼴입니다. 너비를 정하면 빈칸에서 줄을 바꿉니다.', '#7fd6c0').setFont('galmuri')
p.setWidth(120).setLineSpacing(2).setAnchor(0, 0).setXY(6, 40)
px.Text('안녕 ABC 16', '#ff9db0').setFont('f.ttf', 16).setAnchor(0, 0).setXY(130, 40)
px.Text('가나\\n다라', '#c0a0ff').setFont('galmuri').setLineSpacing(-2).setAnchor(0, 0).setXY(140, 66)
px.Text('끝!', '#ffffff').setFont('galmuri', 24).setXY(200, 80).setRot(20)
px.Text('漢 ☆ ♥ → ㄱㅏ', '#a0c0ff').setFont('galmuri').setAnchor(0, 0).setXY(6, 118)
let s = px.Text('점수 0', '#ffffff').setFont('f.ttf', 12).setAnchor(1, 1).setXY(234, 154)
s.setText('점수 999')
print(p.getWidth(), p.getHeight(), s.getWidth(), s.getHeight())
"""}, ['--frames', '1'], 'crc'))
# 38-text-lab: galmuri + twice (48), the file + three times (19), the spacing + twice (6), the box twice (page 2 typed)
DRAW.append(('example 38-text-lab', '38-text-lab', ['--frames', '200', '--mouse', ','.join(
    ['302:138+click', '302:138', '302:138+click', '418:138+click', '418:138', '418:138+click', '418:138',
     '418:138+click', '434:296+click', '434:296', '434:296+click', '200:250+click', '200:250', '200:250+click',
     '200:250'])], 'crc'))

# the widgets of example 39: lib/ui, a Sofia library on pixel (discussion/pixel-위젯.md). The tests put its files in
# the project's lib/ui as a game would. WIDGETS: (name, files, options, want) like PRESSES
UI_DIR = os.path.join(EXAMPLES, '39-ui-kit', 'lib', 'ui')
UI_LIB = {f'lib/ui/{n}': open(os.path.join(UI_DIR, n), 'rb').read() for n in ('main.sf', 'click.wav', 'blip.wav')}
UI_CONF = "const HOST = 'pixel'\nconst WIDTH = 240\nconst HEIGHT = 160\nconst BACKGROUND = '#1b2340'\n"
UI_HEAD = "import pixel as px\nimport lib.ui as ui\nfunc log(s) print('{px.frame()} {s}') end\n"   # (3 lines)


def ui_files(prog, **more):
    return dict(UI_LIB, **{'main.sf': UI_HEAD + prog, 'config.sf': UI_CONF}, **more)


def ring_skin(n=12):
    """a 9-slice skin whose rings are each one colour along their length (so a stretch has one right picture), the
    corners told apart"""
    rings = [[20, 10, 30, 255], [240, 200, 90, 255], [170, 110, 40, 255], [60, 40, 30, 255]]
    pts = [rings[min(x, y, n - 1 - x, n - 1 - y)] if min(x, y, n - 1 - x, n - 1 - y) < 4 else [40, 30, 60, 255]
           for y in range(n) for x in range(n)]
    pts[0], pts[n - 1], pts[(n - 1) * n] = [0, 0, 0, 0], [250, 0, 0, 255], [0, 250, 0, 255]
    return pts


def stretched(w, h, n=12, e=4):
    """the skin drawn w x h: corners as they are, the edges and the middle stretched"""
    skin = ring_skin(n)
    pick = lambda i, size: i if i < e else n - (size - i) if i >= size - e else e
    return png(w, h, 6, 8, [skin[pick(j, h) * n + pick(i, w)] for j in range(h) for i in range(w)])


SKIN_PNG = png(12, 12, 6, 8, ring_skin())
WRAP_TEXT = ("'픽셀 마을에 오신 것을 환영합니다. Hello, pixel world! ABCDEFGHIJKLMNOPQRSTUVWXYZABCDEFGHIJ 처럼 "
             "빈칸이 없는 긴 낱말은 글자에서 자릅니다.\\n새 줄. 끝.'")
DIALOG = "let d = ui.Dialog(220, 136)\nd.setXY(120, 76)\n"
SAME += [
    ('lib/ui: a Dialog cuts its lines as Text.setWidth does (spaces, a long word by letters, a new line), typed to the end',
     ui_files(DIALOG + f"d.say({WRAP_TEXT})\n"),
     ui_files(DIALOG + f"d.say(' ')\nui.label({WRAP_TEXT}).setWidth(204).setLineSpacing(2).setAnchor(0, 0).setXY(18, 16)\n"),
     ['--frames', '240'], True),
    ('lib/ui: a page typed to its end is the page shown at once by a key',
     ui_files(DIALOG + f"d.say({WRAP_TEXT})\n"), ui_files(DIALOG + f"d.say({WRAP_TEXT})\n"),
     ['--frames', '400', '--buttons', ',,a'], True),
] + [(f'lib/ui: a Panel of a 12 x 12 skin with edge 4 at {w} x {h} is the skin stretched here',
      ui_files(f"ui.setTheme({{panelSkin = {{path = 'skin.png', edge = 4}}}})\nui.Panel({w}, {h}).setXY({x}, {y})\n",
               **{'skin.png': SKIN_PNG}),
      ui_files(f"px.Image('want.png').setAnchor(0, 0).setXY({x - w // 2}, {y - h // 2})\n",
               **{'want.png': stretched(w, h)}), ['--frames', '1'], True)
     for (w, h, x, y) in ((37, 23, 60, 40), (12, 12, 150, 30), (100, 61, 120, 110))]

WIDGETS = [
    ('a Button: a press let go on it calls onPress; let go off it, disabled, or under a Panel: no',
     ui_files("""
let a = ui.Button('가나', func() log('A') end)
a.setXY(60, 40)
let b = ui.Button('OFF', func() log('B') end).setEnabled(false)
b.setXY(60, 100)
let c = ui.Button('C', func() log('C') end)
c.setXY(180, 100)
ui.Panel(60, 40).setXY(180, 100)
print('{a.getWidth()} {a.getHeight()} {b.isEnabled()} {a.getText()}')
"""), ['--frames', '14', '--mouse',
       '60:40+click,,60:40+left,150:40+left,150:40,,60:100+click,,60:40+left,61:41+left,61:41,,180:100+click,'],
     ['44 24 false 가나', '1 A', '11 A']),
    ('a Menu: down skips a disabled button and wraps, up wraps, A presses the chosen one',
     ui_files("""
let m = ui.Menu({
    ui.Button('하나', func() log('하나') end),
    ui.Button('둘').setEnabled(false),
    ui.Button('셋', func() log('셋') end),
})
m.setXY(120, 80)
let last = -2
px.run(func(dt)
    if m.getSelected() ~= last then
        last = m.getSelected()
        log('sel {last}')
    end
end)
"""), ['--frames', '12', '--buttons', ',down,,down,,up,,a,,,,'], ['1 sel 0', '3 sel 2', '5 sel 0', '7 sel 2', '8 셋']),
    ('a Menu: a button pressed with the mouse is chosen and calls',
     ui_files("""
let m = ui.Menu({
    ui.Button('하나', func() log('하나') end),
    ui.Button('둘', func() log('둘') end),
})
m.setXY(120, 80)
print('{m.getWidth()} {m.getHeight()}')
let last = -2
px.run(func(dt)
    if m.getSelected() ~= last then
        last = m.getSelected()
        log('sel {last}')
    end
end)
"""), ['--frames', '6', '--mouse', ',,120:95+left,120:95,,'], ['44 54', '1 sel 0', '4 둘', '4 sel 1']),
    ('the keys go to one: a menu made later, back on its remove; an open Dialog; a press is not used twice',
     ui_files("""
let popup = nil
let d = nil
let m = ui.Menu({
    ui.Button('열기', func()
        log('open')
        popup = ui.Menu({ui.Button('닫기', func()
            log('close')
            popup.remove()
        end)})
        popup.setXY(180, 60)
    end),
    ui.Button('말', func()
        log('talk')
        d.say('짧은 말', func() log('done') end)
    end),
})
m.setXY(60, 60)
d = ui.Dialog(200, 50)
d.setXY(120, 125)
"""), ['--frames', '16', '--buttons', ',a,,a,,down,,a,,a,,a,,a,,'],
     ['2 open', '4 close', '8 talk', '12 done', '14 talk']),
    ('a Dialog: three lines a page; a click shows the page, the next one turns it; onDone after the last; '
     'closed it takes no clicks',
     ui_files("""
let d = ui.Dialog(200, 64)
d.setXY(120, 80)
d.say('픽셀 마을에 오신 것을 환영합니다. 이 상자는 세 줄씩 보입니다. ABCDEFGHIJKLMNOPQRSTUVWXYZABCDEFGHIJ 처럼 빈칸이 없는 긴 낱말은 글자에서 자릅니다. 끝.', func() log('done {d.isOpen()}') end)
log('open {d.isOpen()} {d.getWidth()} {d.getHeight()}')
"""), ['--frames', '18', '--mouse', ',' + ',,'.join(['120:80+click'] * 8) + ',,'],
     ['0 open true 200 64', '12 done false']),
    ('values: a Bar is kept from 0 to 1; the theme read, set in part, its font in label and Button',
     ui_files("""
let b = ui.Bar(100, 8)
print('{b.setValue(1.5).getValue()} {b.setValue(-2).getValue()} {b.setValue(0.25).getValue()} {b.getWidth()}')
print('{ui.theme(\'font\')} {ui.theme(\'padding\')}')
ui.setTheme({font = 'basic', padding = 4})
let t = ui.label('AB')
print('{t.getFont()} {t.getWidth()} {t.getHeight()} {ui.Button(\'AB\').getWidth()} {ui.Button(\'AB\').getHeight()}')
ui.setTheme({fontSize = 12})
print('{ui.label(\'AB\').getFontSize()}')
"""), ['--frames', '1'], ['1 0 0.25 100', 'galmuri 8', 'basic 8 6 40 12', '12']),
    ('scenes: switching away with px.goto and back yields keys to the shown scene\'s menu even while the other scene keeps its menu',
     ui_files("""
let titleCls = nil
class Sub(px.Scene)
    let m = nil
    func init()
        super.init()
        self.m = ui.Menu({
            ui.Button('돌아가기', func()
                log('back')
                px.goto(titleCls)
            end),
            ui.Button('서브', func() log('sub') end),
        })
        self.m.setXY(120, 80)
    end
end
class Title(px.Scene)
    let m = nil
    func init()
        super.init()
        self.m = ui.Menu({
            ui.Button('서브로', func()
                log('go')
                px.goto(Sub)
            end),
            ui.Button('끝', func() log('title2') end),
        })
        self.m.setXY(120, 80)
    end
end
titleCls = Title
px.goto(Title)
"""), ['--frames', '16', '--buttons', ',,a,,down,,a,up,a,,,down,,a,,'],
     ['3 go', '7 sub', '9 back', '14 title2']),
]

ERRORS += [(f'lib/ui: {e}', ui_files(e + '\n', **{'skin.png': SKIN_PNG}), f'main.sf:4: {m}') for e, m in [
    ("ui.setTheme({fnt = 'basic'})", "ui.setTheme: unknown key 'fnt'"),
    ("ui.setTheme(3)", "ui.setTheme takes a dict of theme keys (got num)"),
    ("ui.setTheme({panelSkin = {path = 'skin.png'}})",
     "ui.setTheme: panelSkin must be false or a dict with path and edge (the corner size)"),
    ("ui.setTheme({buttonSkin = {path = 'skin.png', edge = 6}})",
     "ui.setTheme: the edge of buttonSkin must be a whole number from 1 that leaves a middle in the 12 x 12 picture "
     "(got 6)"),
    ("ui.setTheme({panelSkin = {path = 'skin.png', edge = 1.5}})",
     "ui.setTheme: the edge of panelSkin must be a whole number from 1 that leaves a middle in the 12 x 12 picture "
     "(got 1.5)"),
    ("ui.theme('nope')", "ui.theme: unknown key 'nope'"),
]]

# a screen of widgets: a Menu (down: the third, past the disabled one), a Button held by the mouse, a Bar's trail
# going down, a Dialog typing, a Panel and a Button of a skin
DRAW.append(('lib/ui: a menu, a held button, a bar\'s trail, a dialog typing, a skinned panel and button',
             ui_files("""
let m = ui.Menu({ui.Button('하나'), ui.Button('둘').setEnabled(false), ui.Button('셋')})
m.setXY(60, 50)
let bar = ui.Bar(100, 8, '#e04848')
bar.setXY(180, 12)
bar.setValue(0.4)
ui.Button('눌림').setXY(180, 40)
let d = ui.Dialog(230, 56)
d.setXY(120, 128)
d.say('대화 상자: 미리 줄을 바꿔 한 글자씩 써 나간다')
ui.setTheme({panelSkin = {path = 'skin.png', edge = 4}, buttonSkin = {path = 'skin.png', edge = 4}})
let p = ui.Panel(70, 36)
p.setXY(180, 78)
p.add(ui.Button('그림'))
""", **{'skin.png': SKIN_PNG}), ['--frames', '30', '--buttons', ',down', '--mouse', ','.join(['180:40+left'] * 30)],
             'crc'))
# 39-ui-kit: hits, the dialog's three pages, magic, the pause window (heal), the picture theme, the sound button, a hit
UI_KEYS = {5: 'down', 8: 'a', 12: 'a', 20: 'up', 24: 'a', 60: 'a', 64: 'a', 100: 'a', 104: 'a', 110: 'a', 114: 'a',
           120: 'down', 124: 'down', 128: 'a', 132: 'down', 136: 'a', 144: 'down', 148: 'a', 156: 'down', 160: 'a',
           170: 'down', 174: 'down', 178: 'a', 200: 'up', 204: 'a'}
DRAW.append(('example 39-ui-kit', '39-ui-kit', ['--frames', '240',
             '--buttons', ','.join(UI_KEYS.get(f, '') for f in range(1, 241)),
             '--mouse', ','.join('338:206+click' if f == 190 else '' for f in range(1, 241))], 'crc'))


# Exports of the IDE's dot editor. The plugin tests compare these files with moduleCode() and the original pixels.
def dot_sample(name):
    with open(os.path.join(DOT_SAMPLES, name), 'rb') as f:
        return f.read()


DRAW.append(('IDE dot export: DotMap', {'dot1.sf': dot_sample('dot1.sf'), 'main.sf': """import dot1
let art = dot1.make().setXY(80, 80).setScale(8)
print(art.getWidth(), art.getHeight())
"""}, ['--frames', '1'], 'crc'))
DRAW.append(('IDE dot export: Sprite sheet', {'dog1.sf': dot_sample('dog1.sf'), 'dog1.png': dot_sample('dog1.png'),
             'main.sf': """import dog1
print(dog1.COUNT, dog1.FRAME_W, dog1.FRAME_H)
for i = 0, dog1.COUNT - 1 do
    dog1.sprite().setFrame(i).setXY(40 + (i % 2) * 80, 40 + (i // 2) * 80).setScale(8)
end
"""}, ['--frames', '1'], 'crc'))


WORKERS = [
    ('every kind across the bands: turned, scaled, flipped, translucent, a flashing turning group, effects, layers',
     dict(SHEET_FILES, **{'config.sf': BIG, 'ball.png': BALL, 'main.sf': """import pixel as px
math.randomSeed(3)
let sh = px.ImageSheet('s.png', 16, 8)
px.Rect(800, 40, '#0b1020').setXY(400, 20).setAlpha(0.8).setLayer('ui')
px.Text('BANDS', '#ffd34a').setXY(400, 20).setScale(3).setLayer('ui')
px.Image('ball.png').setXY(400, 400).setScale(30).setAlpha(0.3).setLayer('bg').setDrot(10)
for i = 0, 119 do
    let x = math.random(-40, 840)
    let y = math.random(-40, 840)
    let k = i % 6
    let o = nil
    if k == 0 then o = px.Image('ball.png').setScale(1 + i % 5).setAlpha(0.4 + (i % 6) * 0.1)
    elseif k == 1 then o = px.Star(math.random(6, 30), '#f0c040').setLineColor('#802010').setLineWidth(2)
    elseif k == 2 then o = px.Circle(math.random(2, 25), '#40c0f0').setLineColor('#ffffff').setLineWidth(1)
    elseif k == 3 then o = px.Sprite(sh).setScale(3).play({time = 0.3}, px.INF)
    elseif k == 4 then o = px.Polygon(math.random(8, 40), 3 + i % 6, '#a0f070').setAlpha(0.6)
    else o = px.Rect(math.random(5, 60), math.random(5, 60), '#e05080').setScaleX(-2)
    end
    o.setXY(x, y).setDrot(math.random(-200, 200)).setDx(math.random(-90, 90)).setDy(math.random(-90, 90))
    if i % 9 == 0 then o.wave({time = 0.5, scale = 1.5, alpha = 0.3}, px.INF) end
    if i % 11 == 0 then o.blink(0.2) end
end
let g = px.Group().setXY(400, 400).setDrot(45).setScale(2)
for _ = 0, 29 do
    g.add(px.Circle(math.random(2, 9), '#ffffff').setXY(math.random(-180, 180), math.random(-180, 180)))
end
g.flash('#ff4040', 0.1, px.INF)
px.DotMap({{'#ff0000', nil, '#00ff00'}, {nil, '#0000ff', nil}}).setXY(401, 401).setScale(40).setDrot(5)
func update(dt)
    if px.frame() == 50 then px.quit() end
end
px.run(update)
"""})),
    ('a slide between scenes, objects half off the screen and on the band edges',
     {'config.sf': BIG, 'ball.png': BALL, 'main.sf': """import pixel as px
class A(px.Scene)
    func init()
        super.init()
        for i = 0, 49 do
            px.Image('ball.png').setXY(i * 17, 16 * (i % 50) - 4).setScale(4).setDrot(i * 7)
        end
    end
end
class B(px.Scene)
    func init()
        super.init()
        for i = 0, 49 do
            px.RoundRect(70, 33, '#30a0e0').setCornerRadius(9).setXY(800 - i * 16, i * 16 + 8).setRot(i * 11)
        end
    end
end
px.goto(A)
func update(dt)
    if px.frame() == 3 then px.goto(B, 'slideLeft', 0.3) end
    if px.frame() == 30 then px.quit() end
end
px.run(update)
"""}),
]


WORKERS.append(('clips across the bands: turning, shrinking, flipped, a turned clip in a moving one with a wave, a '
                'flashing clip turned 90 degrees', {'config.sf': BIG, 'main.sf': """import pixel as px
math.randomSeed(5)
func fill(g, n, r)
    for i = 0, n - 1 do
        let k = i % 4
        let o = nil
        if k == 0 then o = px.Circle(math.random(3, 18), '#40c0f0').setLineColor('#ffffff')
        elseif k == 1 then o = px.Star(math.random(6, 22), '#f0c040')
        elseif k == 2 then o = px.Rect(math.random(5, 40), math.random(5, 40), '#e05080').setAlpha(0.7)
        else o = px.Text('CLIP', '#a0f070').setScale(2)
        end
        g.add(o)
        o.setXY(math.random(-r, r), math.random(-r, r)).setDrot(math.random(-120, 120))
    end
end
let a = px.Group().setXY(200, 200).setClip(300, 220).setDrot(25)
fill(a, 120, 200)
let b = px.Group().setXY(560, 260).setScale(2).setClip(120, 90, 10, -5).setDscaleX(-0.6)
fill(b, 80, 90)
let c = px.Group().setXY(400, 600).setClip(500, 160)
fill(c, 120, 260)
let inner = px.Group().setClip(90, 90).setDrot(-70)
c.add(inner)
inner.setXY(40, 0)
fill(inner, 60, 80)
c.setDx(30).wave({time = 0.4, rot = 15, scale = 1.3}, px.INF)
let d = px.Group().setXY(650, 650).setRot(90).setClip(100, 300).setDy(-40)
fill(d, 60, 150)
d.flash('#ff4040', 0.1, px.INF)
func update(dt)
    if px.frame() == 40 then px.quit() end
end
px.run(update)
"""}))
WORKERS.append(('tint and gradient across bands: rotated, scaled, nested groups, Text, flash',
    {'config.sf': BIG, 'ball.png': BALL, 'main.sf': """import pixel as px
px.Rect(800, 800).setXY(400, 400).setGradient('#0b1030', '#38bdf8', 90).setLayer('bg')
let g = px.Group().setXY(400, 400).setDrot(30).setTint('#ffd0c0e0')
let sub = px.Group().setXY(60, -40).setTint('#c0e0ffff')
g.add(sub)
sub.add(px.Rect(140, 80).setGradient('#ff0080ff', '#00ffffff', 45).setLineColor('#ffffffff').setLineWidth(3))
sub.add(px.Circle(50).setXY(-120, 80).setGradient('#ffff00ff', '#ff000080', 135).setDrot(-60))
sub.add(px.Polygon(60, 6).setXY(110, 90).setGradient('#00ff80ff', '#0040ffff', 210).setScale(2))
sub.add(px.Text('GRADIENT', '#ffffff').setXY(0, -110).setScale(4).setGradient('#ff8000', '#00ffff', 0))
sub.add(px.Image('ball.png').setXY(-90, -90).setScale(4).setTint('#ff8080'))
let fl = px.Rect(80, 80, '#ff0000').setXY(200, 200).setTint('#00ff0080')
fl.flash('#ffffff', 0.1, px.INF)
func update(dt)
    if px.frame() == 25 then px.quit() end
end
px.run(update)
"""}))
WORKERS.append(('blend modes, radial/multi-stop gradients, tint gradients, and nested isolated lightmap across bands',
    {'config.sf': BIG, 'ball.png': BALL, 'main.sf': """import pixel as px
px.Rect(800, 800).setXY(400, 400).setGradient({{0, '#102040'}, {0.4, '#38bdf8'}, {1, '#f43f5e'}}, 90).setLayer('bg')
-- sprites and DotMaps with linear and radial tint gradients straddling band edges y=15/16, 31/32
let dm = px.DotMap({{'#ffffff','#cccccc','#888888'},{'#cccccc','#ffffff','#cccccc'},{'#888888','#cccccc','#ffffff'}})
dm.setXY(120, 16).setScale(12).setDrot(25).setTintGradient({'#ff4040', '#ffff40', '#40ffff'}, 30)
px.Image('ball.png').setXY(260, 32).setScale(5).setDrot(-35).setTintRadialGradient('#ffffffff', '#4040ff80', 2, -1)
px.Text('LIGHTMAP', '#ffffff').setXY(400, 80).setScale(4).setBlend('screen').setRadialGradient({'#ffffff', '#ffe066', '#ff4080'})
-- isolated multiply lightmap group with dark ambient, add radial lights, nested add group, and clipped group
let lm = px.Group().setXY(400, 400).setBlend('multiply').setAlpha(0.9)
lm.add(px.Rect(760, 760, '#243050'))
let l1 = px.Circle(110).setRadialGradient({{0, '#ffffffff'}, {0.35, '#ffcc80cc'}, {1, '#ff800000'}}).setBlend('add')
lm.add(l1)
l1.setXY(-120, -140).setDx(45).setDy(35)
let sub = px.Group().setBlend('add').setAlpha(0.8).setClip(260, 260)
lm.add(sub)
sub.setXY(110, 60).setDrot(20)
let l2 = px.Circle(90).setRadialGradient('#80f0ffff', '#0040ff00', 12, -8, 85).setBlend('add')
let l3 = px.Polygon(70, 6).setGradient({'#ff0080ff', '#ffff00ff', '#00ff80ff'}, 45).setBlend('screen')
sub.add(l2, l3)
l2.setXY(-30, -20)
l3.setXY(40, 30).setDrot(-40)
let fg = px.Group().setXY(180, 560).setBlend('screen')
fg.add(px.Star(65).setRadialGradient('#ffffff', '#ff00ff00'))
fg.flash('#ffff80', 0.08, px.INF)
func update(dt)
    if px.frame() == 25 then px.quit() end
end
px.run(update)
"""}))


WORKERS.append(('stage 3 normal maps and hard/soft 2D shadows across bands',
    {'config.sf': BIG, 'main.sf': """import pixel as px
let g = px.Group().setXY(0, 0)
g.setLighting({ambient = '#121828'})
let floor = px.Rect(800, 800, '#78889e')
let map = {
    '########',
    '#......#',
    '#..##..#',
    '#......#',
    '#....#.#',
    '########'
}
let gridOcc = px.occludersFromGrid(map, 100, {height = 60})
let dome = px.Circle(42, '#cc7744').setDome(1.2).setSpecular(1.4, 32).setOccluder({height = 45})
let crate = px.Rect(64, 48, '#6699cc').setBevel(8, 1.5).setSpecular(1.0, 16).setOccluder({height = 55})
let star = px.Star(36, '#ddbb44').setBevel(5, 1.4).setOccluder({height = 35})
let em = px.Circle(16, '#ff4488').setEmissive(1.0)
let p1 = px.PointLight(360, '#ffbb66', {intensity = 1.5, height = 48, castShadow = true, softness = 12})
let s1 = px.SpotLight(420, 55, '#66ddff', {intensity = 1.4, height = 44, castShadow = true})
let d1 = px.DirLight(35, '#cce0ff', {elevation = 45, intensity = 0.5, castShadow = true, softness = 4})
g.add(floor, gridOcc, dome, crate, star, em, p1, s1, d1)
floor.setXY(400, 400)
dome.setXY(250, 260).setDx(30)
crate.setXY(480, 420).setDrot(45)
star.setXY(620, 260).setDrot(-30)
em.setXY(360, 520)
p1.setXY(220, 440).setDx(40)
s1.setXY(600, 540).setRot(215).setDrot(30)
func update(dt)
    if px.frame() == 25 then px.quit() end
end
px.run(update)
"""}))

WORKERS.append(('off-screen items >= PX_PAR_ITEMS alternating with isolated blend and lit groups across bands',
    {'config.sf': BIG, 'main.sf': """import pixel as px
let off = {}
for i = 0, 319 do
    off:push(px.Rect(20, 20, '#ff0000').setXY(-400 - (i % 10) * 30, -300))
end
let extra = nil
let iso = px.Group().setXY(260, 320).setBlend('screen').setAlpha(0.85)
iso.add(px.Circle(90, '#40a0ff'), px.Rect(110, 70, '#ff8040').setRot(25))
let lit = px.Group().setXY(0, 0)
lit.setLighting({ambient = '#202840'})
let box = px.Rect(160, 120, '#88aacc').setBevel(6, 1.3).setXY(540, 420)
let light = px.PointLight(280, '#ffd080', {intensity = 1.4, height = 40}).setXY(500, 380)
lit.add(box, light)
px.run(func(dt)
    let f = px.frame()
    if f % 2 == 1 then
        extra = px.Rect(16, 16, '#00ff00').setXY(1200, 1200)
    elseif extra ~= nil then
        extra.remove()
        extra = nil
    end
    iso.setRot(f * 7)
    light.setX(480 + f * 3)
    if f == 25 then px.quit() end
end)
"""}))

_LIT_WHITE_BASE = """import pixel as px
let g = px.Group().setXY(0, 0)
let r1 = px.Rect(60, 40, '#cc6633')
let c1 = px.Circle(20, '#33aa88')
let r2 = px.Rect(34, 24, '#e8d060')
g.add(r1, c1, r2)
r1.setXY(55, 60)
c1.setXY(110, 95)
r2.setXY(80, 80).setRot(25)
"""

SAME += [
    ('stage 3 invariant: lit Group ambient=#ffffff 0 lights equals plain Group',
     {'main.sf': _LIT_WHITE_BASE},
     {'main.sf': _LIT_WHITE_BASE + "g.setLighting({ambient = '#ffffff'})\n"},
     ['--frames', '1'], True),
    ('stage 3 invariant: setLighting(false) equals plain Group',
     {'main.sf': _LIT_WHITE_BASE},
     {'main.sf': _LIT_WHITE_BASE + "g.setLighting({ambient = '#101010'})\ng.setLighting(false)\n"},
     ['--frames', '1'], True),
    ('stage 3 invariant: light inside enclosing occluder skips that occluder',
     {'main.sf': """import pixel as px
let g = px.Group().setXY(0, 0).setLighting({ambient = '#101828'})
let bg = px.Rect(160, 160, '#8899aa')
let l = px.PointLight(110, '#ffddaa', {intensity = 1.5, castShadow = true})
g.add(bg, l)
bg.setXY(80, 80)
l.setXY(80, 80)
"""},
     {'main.sf': """import pixel as px
let g = px.Group().setXY(0, 0).setLighting({ambient = '#101828'})
let bg = px.Rect(160, 160, '#8899aa')
let enc = px.Occluder('box', 40, 40)
let l = px.PointLight(110, '#ffddaa', {intensity = 1.5, castShadow = true})
g.add(bg, enc, l)
bg.setXY(80, 80)
enc.setXY(80, 80)
l.setXY(80, 80)
"""}, ['--frames', '1'], True),
    ('stage 3 invariant: lightMask excludes mismatched occluder',
     {'main.sf': """import pixel as px
let g = px.Group().setXY(0, 0).setLighting({ambient = '#101828'})
let bg = px.Rect(160, 160, '#8899aa')
let l = px.PointLight(110, '#ffddaa', {intensity = 1.5, castShadow = true, mask = 1})
g.add(bg, l)
bg.setXY(80, 80)
l.setXY(40, 80)
"""},
     {'main.sf': """import pixel as px
let g = px.Group().setXY(0, 0).setLighting({ambient = '#101828'})
let bg = px.Rect(160, 160, '#8899aa')
let occ = px.Occluder('box', 20, 40, {mask = 2})
let l = px.PointLight(110, '#ffddaa', {intensity = 1.5, castShadow = true, mask = 1})
g.add(bg, occ, l)
bg.setXY(80, 80)
occ.setXY(80, 80)
l.setXY(40, 80)
"""}, ['--frames', '1'], True),
]

_STAGE3_ROT_NORMAL = """import pixel as px
let g = px.Group().setXY(0, 0).setLighting({ambient = '#101010'})
let light = px.DirLight(90, '#ffffff', {elevation = 35, intensity = 1.2})
g.add(light)
let nd = px.DotMap(16, 16)
for y = 0, 15 do
    for x = 0, 15 do
        let dx = x - 7.5
        let dy = y - 7.5
        let ax = math.abs(dx)
        let ay = math.abs(dy)
        let nx = 128
        let ny = 128
        let nz = 255
        if ay > 3.5 and ay > ax then
            ny = if dy < 0 then 228 else 28
            nz = 190
        elseif ax > 3.5 and ax > ay then
            nx = if dx < 0 then 28 else 228
            nz = 190
        end
        nd.point(x, y, px.rgb(nx, ny, nz))
    end
end
let nm = px.NormalMap(nd)
nd.remove()
let r = px.Rect(16, 16, '#cccccc').setNormalMap(nm)
g.add(r)
r.setXY(80, 80).setRot(ROT).setScaleX(SX).setScaleY(SY)
"""
for _lbl, _rot, _sx, _sy in (('rot 90', 90, 2, 2), ('rot 180', 180, 2, 2), ('rot 270', 270, 2, 2),
                             ('flipX', 0, -2, 2), ('flipY', 0, 2, -2), ('rot90+flipX', 90, -2, 2)):
    SAME.append((f'stage 3 normal transform invariant: {_lbl} matches rot 0 under top DirLight',
                 {'main.sf': _STAGE3_ROT_NORMAL.replace('ROT', '0').replace('SX', '2').replace('SY', '2')},
                 {'main.sf': _STAGE3_ROT_NORMAL.replace('ROT', str(_rot)).replace('SX', str(_sx)).replace('SY', str(_sy))},
                 ['--frames', '1'], True))

_STAGE3_DRAW_A = """import pixel as px
let g = px.Group().setXY(0, 0).setLighting({ambient = '#182034'})
let bg = px.Rect(160, 160, '#627084')
let dome = px.Circle(20, '#cc7744').setDome(1.2).setSpecular(1.4, 32).setOccluder(true)
let bev = px.Rect(34, 24, '#6699cc').setBevel(5, 1.5).setSpecular(1.0, 16).setOccluder({height = 50})
let star = px.Star(16, '#ddbb44').setBevel(3, 1.4).setOccluder(true)
let em = px.Circle(8, '#ff4488').setEmissive(1.0)
let addg = px.Circle(12, '#3388ff').setBlend('add')
let p1 = px.PointLight(130, '#ffaa55', {intensity = 1.6, height = 28, castShadow = true, softness = 8})
let s1 = px.SpotLight(140, 50, '#88ddff', {intensity = 1.4, height = 26, castShadow = true})
let d1 = px.DirLight(35, '#d0e8ff', {elevation = 45, intensity = 0.5, castShadow = true, softness = 3})
g.add(bg, dome, bev, star, em, addg, p1, s1, d1)
bg.setXY(80, 80)
dome.setXY(45, 78)
bev.setXY(95, 70).setRot(18)
star.setXY(128, 108)
em.setXY(68, 128)
addg.setXY(122, 36)
p1.setXY(60, 48)
s1.setXY(135, 145).setRot(215)
"""

_STAGE3_DRAW_B = """import pixel as px
let g = px.Group().setXY(0, 0).setLighting({ambient = '#101624', quantize = 6})
let floor = px.Rect(160, 160, '#78869a')
let map = {'#####', '#...#', '#.#.#', '#...#', '#####'}
let occ = px.occludersFromGrid(map, 32, {height = 48})
let hf = {}
for y = 0, 15 do
    let row = {}
    for x = 0, 15 do
        row:push(((y % 4 == 0) or ((x + math.floor(y / 4) * 4) % 8 == 0)) and 0.1 or 1.0)
    end
    hf:push(row)
end
let brick = px.Rect(16, 16, '#9a6852').setNormalMap(px.normalFromHeight(hf, 3.0)).setSpecular(0.7, 16)
let badge = px.Star(14, '#e0b840')
badge.setNormalMap(px.normalFromBevel(badge, 4, 2.0)).setSpecular(1.2, 32)
let l1 = px.PointLight(130, '#ffbb66', {intensity = 1.6, height = 28, castShadow = true})
g.add(floor, occ, brick, badge, l1)
floor.setXY(80, 80)
brick.setXY(55, 110).setScale(2)
badge.setXY(112, 112)
l1.setXY(56, 56)
"""

_STAGE3_DUAL_GOTO = """import pixel as px
class S1(px.Scene)
    func init()
        super.init()
        let g = px.Group().setXY(0, 0).setLighting({ambient = '#182038'})
        let bg = px.Rect(160, 160, '#667799')
        let p = px.Rect(24, 24, '#dd8844').setBevel(4, 1.5).setOccluder(true)
        let l = px.PointLight(120, '#ffbb66', {intensity = 1.5, castShadow = true})
        g.add(bg, p, l)
        bg.setXY(80, 80)
        p.setXY(85, 80)
        l.setXY(45, 80)
    end
end
class S2(px.Scene)
    func init()
        super.init()
        let g = px.Group().setXY(0, 0).setLighting({ambient = '#102820'})
        let bg = px.Rect(160, 160, '#558877')
        let c = px.Circle(18, '#44ccff').setDome(1.2).setOccluder(true)
        let l = px.PointLight(120, '#88ffee', {intensity = 1.5, castShadow = true, softness = 6})
        g.add(bg, c, l)
        bg.setXY(80, 80)
        c.setXY(95, 80)
        l.setXY(50, 60)
    end
end
px.goto(S1)
px.Timer(0.05, func()
    px.goto(S2, 'slideLeft', 0.4)
    return true
end)
"""

DRAW.append(('stage 3 lights, normal maps, soft/hard shadows, specular and emissive',
             {'main.sf': _STAGE3_DRAW_A}, ['--frames', '1'], 'crc'))
DRAW.append(('stage 3 occludersFromGrid, normalFromHeight, normalFromBevel and quantize',
             {'main.sf': _STAGE3_DRAW_B}, ['--frames', '1'], 'crc'))
DRAW.append(('stage 3 debug normal view',
             {'main.sf': _STAGE3_DRAW_A + "g.setLighting({ambient = '#182034', debug = 'normal'})\n"}, ['--frames', '1'], 'crc'))
DRAW.append(('stage 3 debug shadow view',
             {'main.sf': _STAGE3_DRAW_A + "g.setLighting({ambient = '#182034', debug = 'shadow'})\n"}, ['--frames', '1'], 'crc'))
DRAW.append(('stage 3 pixel.goto dual-lit scene transition',
             {'main.sf': _STAGE3_DUAL_GOTO}, ['--frames', '10'], 'crc'))

_LIT_GRID = """import pixel as px
let g = px.Group().setXY(0, 0).setLighting({ambient = '#192235'})
let sh = px.ImageSheet('s.png', 16, 8)
let atlas = px.NormalMap('s.png')
let frame = px.NormalMap('f6.png')
let glow = px.Rect(155, 80, '#2080aa').setBlend('add')
let a = px.Sprite(sh).setFrame(6).setNormalMap(atlas).setSpecular(1.2, 32)
let b = px.Image(sh, 6).setNormalMap(frame).setScale(2).setAlpha(0.5)
let c = px.ImageRegion('s.png', 32, 8, 16, 8).setNormalMap(atlas).setScale(4)
let dm = px.DotMap({{1, 2, 3}, {4, 5, 6}}).setScale(4).setEmissive(0.3)
let l = px.PointLight(200, '#ffcc99', {height = 16})
g.add(glow, a, b, c, dm, l)
glow.setXY(80, 80)
a.setXY(16.25, 52.5)
b.setXY(48, 60)
c.setXY(154.75, 90.25)
dm.setXY(70, 84)
l.setXY(64.5, 64.5)
px.run(func(dt)
    a.setFrame(px.frame() % 8)
    b.setAlpha(if px.frame() % 2 == 0 then 0.5 else 1)
    c.setX(154 + px.frame() * 0.25)
    dm.point(1, 1, 1 + px.frame() % 10)
end)
"""

_LIT_DISTANCE = """import pixel as px
let g = px.Group().setXY(0, 0).setLighting({ambient = '#000000'})
let r = px.Rect(161, 161, '#385a74').setDome(1.8).setSpecular(1.4, 32)
g.add(r)
r.setXY(80.5, 80.5)
for z in {1, 2, 16, 17, 32, 4095, 4096, 4097, 4098, 16383, 16384, 16385, 16386, 80000} do
    let l = px.PointLight(6000, '#a0b0ff', {height = z / 16, intensity = 0.16})
    g.add(l)
    l.setXY(53.5, 84.5)
end
"""

LIT_FALLBACK = [
    ('stage 3 lit atlas, alpha cutoff, material and glow parity',
     dict(SHEET_FILES, **{'main.sf': _LIT_GRID}), ['--frames', '8', '--frame-hashes']),
    ('stage 3 distance table boundaries, wide square root and odd pixel count',
     {'main.sf': _LIT_DISTANCE, 'config.sf': CONF.replace('160', '161')}, ['--frames', '1']),
    ('stage 3 lights+normals+soft shadows fallback parity', {'main.sf': _STAGE3_DRAW_A}, ['--frames', '1']),
    ('stage 3 grid+procedural normals fallback parity', {'main.sf': _STAGE3_DRAW_B}, ['--frames', '1']),
    ('stage 3 dual-lit goto transition fallback parity', {'main.sf': _STAGE3_DUAL_GOTO}, ['--frames', '10']),
]

# Stage 3 review fixes (2026-12-07): exact point / spot shadow wedges, lights on an occluder's edge, one-sided grid
# outlines, the light cap counting on-screen lights only, options checked before anything changes, and the
# banded path gathering lights and occluders as the OOM fallback does
_STAGE3_WALL_NEAR = """import pixel as px
let g = px.Group().setXY(0, 0).setLighting({ambient = '#101010', debug = 'shadow'})
let floor = px.Rect(160, 160, '#c0c0c0')
let wall = px.Occluder('box', 150, 6)
let l = px.PointLight(120, '#ffffff', {height = 40, castShadow = true})
g.add(floor, wall, l)
floor.setXY(80, 80)
wall.setXY(80, 50)
l.setXY(80, 40)
"""
_STAGE3_ON_EDGE = """import pixel as px
let ga = px.Group().setXY(0, 0).setLighting({ambient = '#101624', debug = 'shadow'})
let fa = px.Rect(160, 160, '#78869a')
let box = px.Occluder('box', 40, 40)
let la = px.PointLight(150, '#ffffff', {castShadow = true})
ga.add(fa, box, la)
fa.setXY(80, 80)
box.setXY(40, 120)
la.setXY(60, 125)
let gb = px.Group().setXY(170, 0).setLighting({ambient = '#101624', debug = 'shadow'})
let fb = px.Rect(160, 160, '#78869a')
let tri = px.Occluder('polygon', {40, 50, 100, 50, 100, 110})
let lb = px.PointLight(150, '#ffffff', {castShadow = true})
gb.add(fb, tri, lb)
fb.setXY(80, 80)
tri.setXY(0, 0)
lb.setXY(40, 50)
"""
_STAGE3_PARITY = """import pixel as px
let g = px.Group().setXY(0, 0).setLighting({ambient = '#202428'})
let floor = px.Rect(160, 160, '#b0b0b0')
let ghost = px.Rect(60, 8, '#ff0000').setOccluder(true).setTint(px.rgba(255, 255, 255, 0))
let wall = px.Occluder('box', 40, 6)
let grid = px.occludersFromGrid({'#...', '....', '..#.', '....'}, 40, {height = 30})
let l = px.PointLight(130, '#ffffff', {castShadow = true, softness = 4})
let sub = px.Group().setBlend('add').setAlpha(0.5)
let l2 = px.PointLight(70, '#ff8040', {intensity = 1.5, castShadow = true})
let gone = px.Group().setClip(20, 20)
let l3 = px.PointLight(70, '#4080ff', {intensity = 1.5, castShadow = true})
let o3 = px.Occluder('circle', 8)
g.add(floor, ghost, wall, grid, l, sub, gone)
sub.add(l2)
gone.add(l3, o3)
floor.setXY(80, 80)
ghost.setXY(70, 45)
wall.setXY(110, 120)
l.setXY(70, 70)
l2.setXY(130, 40)
gone.setXY(-300, -300)
l3.setXY(340, 410)
o3.setXY(355, 390)
"""
_STAGE3_GRID_PILLAR = """import pixel as px
let g = px.Group().setXY(0, 0).setLighting({ambient = '#101624'})
let floor = px.Rect(160, 160, '#78869a')
let l1 = px.PointLight(130, '#ffbb66', {intensity = 1.6, height = 28, castShadow = true})
OCC
g.add(floor, occ, l1)
floor.setXY(80, 80)
l1.setXY(56, 56)
"""
_STAGE3_CAP = """import pixel as px
let g = px.Group().setXY(0, 0).setLighting({ambient = '#101624'})
let floor = px.Rect(160, 160, '#78869a')
g.add(floor)
floor.setXY(80, 80)
FAR
let l = px.PointLight(90, '#ffcc88', {intensity = 1.4})
g.add(l)
l.setXY(80, 80)
"""
_STAGE3_ATOMIC = """import pixel as px
let g = px.Group().setXY(0, 0).setLighting({ambient = '#101624'})
let floor = px.Rect(160, 160, '#78869a')
let r = px.Rect(30, 30, '#cc8844')
let l = px.PointLight(120, '#ffffff', {castShadow = true})
g.add(floor, r, l)
floor.setXY(80, 80)
r.setXY(90, 80)
l.setXY(40, 80)
"""

DRAW.append(("stage 3 hard shadow of a wide wall right by the light reaches the light's edge",
             {'main.sf': _STAGE3_WALL_NEAR}, ['--frames', '1'], 'crc'))
DRAW.append(("stage 3 a light on an occluder's edge or vertex casts its shadow",
             {'main.sf': _STAGE3_ON_EDGE}, ['--frames', '1'], 'crc'))
DRAW.append(('stage 3 tint-0 occluder, light in an add group with alpha, lights under a clip to nothing',
             {'main.sf': _STAGE3_PARITY}, ['--frames', '1'], 'crc'))
LIT_FALLBACK += [
    ('stage 3 wide wall by the light fallback parity', {'main.sf': _STAGE3_WALL_NEAR}, ['--frames', '1']),
    ('stage 3 light on an occluder edge fallback parity', {'main.sf': _STAGE3_ON_EDGE}, ['--frames', '1']),
    ('stage 3 tint-0 occluder, blend-group light, clipped-out lights fallback parity',
     {'main.sf': _STAGE3_PARITY}, ['--frames', '1']),
]
SAME += [
    ('stage 3 occludersFromGrid outline casts one-sided like a box Occluder (its tiles lit)',
     {'main.sf': _STAGE3_GRID_PILLAR.replace('OCC', "let occ = px.occludersFromGrid({'.....', '.....', '..#..', "
                                                    "'.....', '.....'}, 32, {height = 48})")},
     {'main.sf': _STAGE3_GRID_PILLAR.replace('OCC', "let occ = px.Occluder('box', 32, 32, {height = 48})")
      + "occ.setXY(80, 80)\n"},
     ['--frames', '1'], True),
    ('stage 3 lights off the screen do not count toward the light cap',
     {'main.sf': _STAGE3_CAP.replace('FAR', '')},
     {'main.sf': _STAGE3_CAP.replace('FAR', "for i = 1, 40 do\n    let f = px.PointLight(50, '#ff0000')\n"
                                            "    g.add(f)\n    f.setXY(-400 - i * 10, 80)\nend")},
     ['--frames', '1'], True),
    ('stage 3 a wrong setOccluder option changes nothing',
     {'main.sf': _STAGE3_ATOMIC},
     {'main.sf': _STAGE3_ATOMIC + "let _ok, _e = pcall(r.setOccluder, {height = 50, bogus = 1})\n"},
     ['--frames', '1'], True),
]

ERRORS += [
    ('PointLight.setTint refused', {'main.sf': "import pixel as px\npx.PointLight(50).setTint('#ff0000')\n"},
     'PointLight has no tint'),
    ('PointLight.setBlend refused', {'main.sf': "import pixel as px\npx.PointLight(50).setBlend('add')\n"},
     'PointLight has no blend mode'),
    ('Occluder.setTint refused', {'main.sf': "import pixel as px\npx.Occluder('box', 10, 10).setTint('#ff0000')\n"},
     'Occluder has no tint'),
    ('Group.setLighting bad option', {'main.sf': "import pixel as px\npx.Group().setLighting({bogus = 1})\n"},
     "unknown option 'bogus'"),
    ('Group.setLighting bad quantize', {'main.sf': "import pixel as px\npx.Group().setLighting({quantize = 1})\n"},
     'quantize must be 0 or an integer from 2 to 32'),
    ('Group.setLighting bad debug', {'main.sf': "import pixel as px\npx.Group().setLighting({debug = 'wire'})\n"},
     "debug must be 'none', 'albedo', 'normal', 'lightmap' or 'shadow'"),
    ('setNormalMap rejects string keyword', {'main.sf': "import pixel as px\npx.Rect(10, 10).setNormalMap('sphere')\n"},
     'must be a pixel.NormalMap or nil'),
    ('Occluder invalid kind', {'main.sf': "import pixel as px\npx.Occluder('triangle', 10)\n"},
     "must be 'box', 'circle', 'polygon' or 'segments'"),
    ('Occluder polygon too few points', {'main.sf': "import pixel as px\npx.Occluder('polygon', {0, 0, 10, 0})\n"},
     'polygon needs at least 3 points'),
    ('hits rejects PointLight', {'main.sf': "import pixel as px\npx.Rect(10, 10).hits(px.PointLight(40))\n"},
     'is a PointLight, which has no shape of its own'),
    ('normalFromHeight bad source', {'main.sf': "import pixel as px\npx.normalFromHeight(123)\n"},
     'argument 1 of pixel.normalFromHeight must be'),
    ('occludersFromGrid bad tileSize', {'main.sf': "import pixel as px\npx.occludersFromGrid({'##'}, 0)\n"},
     'argument 2 of pixel.occludersFromGrid must be more than 0'),
    ('occludersFromGrid outline over the segment limit', {'main.sf': """import pixel as px
let m = {}
for y = 0, 63 do
    let row = {}
    for x = 0, 511 do
        row:push((x + y) % 2)
    end
    m:push(row)
end
px.occludersFromGrid(m, 4)
"""}, 'segments (max 16384); split it into several grids'),
    sprite_error('ImageSheet.setNormalMap of another size', 'sh.setNormalMap(px.NormalMap(px.DotMap(4, 4)))',
                 "argument 1 of ImageSheet.setNormalMap must be the sheet's size, 69 x 19 points (got 4 x 4)"),
    sprite_error('Sprite.setNormalMap of another size', 'px.Sprite(sh).setNormalMap(px.NormalMap(px.DotMap(4, 4)))',
                 "argument 1 of Sprite.setNormalMap must be the frame's size, 16 x 8 points, or the whole picture's, "
                 '69 x 19 (got 4 x 4)'),
    sprite_error('Image.setNormalMap of another size', "px.Image('s.png').setNormalMap(px.NormalMap(px.DotMap(4, 4)))",
                 "argument 1 of Image.setNormalMap must be the picture's size, 69 x 19 points (got 4 x 4)"),
]


AUDIO = [
    # (name, program, [(from s, to s, rms low, rms high, frequency or None)]) on the left channel; the sound
    # starts at frame 0 (top level) unless the program waits. Frequencies by zero crossings, +-3 %.
    ('each WAV kind at its rate, mixed to 48000', """import pixel as px
let order = {'b8.wav', 'e32.wav', 'x16.wav', 'd32.wav', 'c24.wav'}
func update(dt)
    let f = px.frame()                                  -- one every 30 frames (0.5 s) from frame 30
    if f % 30 == 0 and f // 30 <= len(order) then px.Sound(order[f // 30 - 1]).play() end
    if f == 210 then px.quit() end
end
px.run(update)
""", [(0.02, 0.48, 0, 0.001, None), (0.52, 0.73, 0.30, 0.40, 220), (1.02, 1.18, 0.30, 0.40, 500),
      (1.52, 1.78, 0.30, 0.40, 600), (1.52 + 0.31, 1.98, 0, 0.001, None), (2.02, 2.08, 0.30, 0.40, 880),
      (2.52, 3.48, 0.30, 0.40, 330)]),
    ('MP3 at half volume, a loop, stop, two voices at once', """import pixel as px
px.Sound('tone.mp3').setVolume(0.5).play()
let loop = px.Sound('a16.wav').setVolume(0.4)
let two = px.Sound('b8.wav').setVolume(0.3)
func update(dt)
    let f = px.frame()
    if f == 60 then loop.play(true) end                 -- 1 s: a 0.5 s sound over and over
    if f == 150 then loop.stop() end                    -- 2.5 s
    if f == 180 then two.play().play() end              -- 3 s: twice at once, twice as loud
    if f == 210 then px.quit() end
end
px.run(update)
""", [(0.05, 0.45, 0.10, 0.15, 440), (0.6, 0.95, 0, 0.001, None), (1.05, 2.45, 0.12, 0.16, 440),
      (2.52, 2.98, 0, 0.001, None), (3.02, 3.23, 0.19, 0.23, 220)]),
]


def check_audio(path, segments):
    """None, or what is wrong with the sound written by --audio-out"""
    import math
    b = open(path, 'rb').read()
    if b[:4] != b'RIFF' or b[8:16] != b'WAVEfmt ' or struct.unpack('<HHI', b[20:28]) != (1, 2, 48000):
        return 'not a 48000 Hz stereo WAV'
    n = (len(b) - 44) // 4
    left = struct.unpack('<%dh' % (n * 2), b[44:44 + n * 4])[0::2]
    for t0, t1, lo, hi, freq in segments:
        x = [v / 32767 for v in left[int(t0 * 48000):int(t1 * 48000)]]
        rms = math.sqrt(sum(v * v for v in x) / max(1, len(x)))
        if not lo <= rms <= hi:
            return f'{t0}-{t1} s: rms {rms:.4f}, want {lo} to {hi}'
        if freq is not None:
            zc = sum(1 for i in range(1, len(x)) if (x[i - 1] < 0) != (x[i] < 0)) / 2 / (t1 - t0)
            if abs(zc - freq) > freq * 0.03:
                return f'{t0}-{t1} s: {zc:.1f} Hz, want {freq}'
    return None


def make(files):
    d = tempfile.mkdtemp(prefix='pxtest')
    if isinstance(files, str):                  # an example folder, or another folder by its full path
        shutil.copytree(os.path.join(EXAMPLES, files), os.path.join(d, 'p'),
                        ignore=shutil.ignore_patterns('build'))
        return os.path.join(d, 'p')
    files = dict(files)
    if not any(k.lower() in ('config.sf', 'conf.sf') for k in files):   # (cases of the settings file's name)
        files['config.sf'] = CONF
    for name, src in files.items():
        full = os.path.join(d, *name.split('/'))
        os.makedirs(os.path.dirname(full), exist_ok=True)
        with open(full, 'wb') as f:
            f.write(src if isinstance(src, bytes) else src.encode('utf-8'))
    return d


# --keys, --mouse, --touch: (options, the message)
SCRIPT_ERRORS = [
    (['--keys', 'space,jump'], "pixel: --keys: frame 2: 'jump' is not a key name"),
    (['--keys', 'a+'], "pixel: --keys: frame 1: '' is not a key name"),
    (['--mouse', '1:2:3'], "pixel: --mouse: frame 1: '1:2:3' is not X:Y, left, right, middle, click or wheel=N"),
    (['--touch', ',1@1:1+1@2:2'],
     "pixel: --touch: frame 2: '1@2:2' is not N@X:Y (N from 1, each finger once, at most 10)"),
]


# the physics (규격 5.5): (name, files, options, check); check(stdout) gives None when right, else what is wrong.
# The checks are numbers worked out by hand (free fall, damping, the frame a sensor is crossed) or bounds around
# where a body must rest, not the engine's digits, so a different compiler may round otherwise and still pass.
PHYS_CONF = "const HOST = 'pixel'\nconst WIDTH = 240\nconst HEIGHT = 240\nconst BACKGROUND = '#1b2340'\n"


def phys(prog, fps=None):
    return {'config.sf': PHYS_CONF + (f'const FPS = {fps}\n' if fps else ''), 'main.sf': prog}


def out_lines(out):
    return [x for x in out.split('\n') if x and not x.startswith('---')]


def out_frame(out):
    m = re.search(r'--- frame (\d+),', out)
    return int(m.group(1)) if m else None


def near(a, b, tol):
    return abs(float(a) - b) <= tol


def lines_are(*want):
    return lambda out: None if out_lines(out) == list(want) else f'got {out_lines(out)}'


def free_fall(fps):
    def check(out):
        rows = [x.split() for x in out_lines(out)]
        for f, y, dy in rows:
            n = int(f) * 240 // fps                 # steps of 1/240 s; y = g h² n (n + 1) / 2, dy = g h n
            if not (near(y, 120 * n * (n + 1) / 2 / 240 ** 2, 1e-5) and near(dy, 120 * n / 240, 1e-9)):
                return f'frame {f}: y {y} dy {dy}, want {120 * n * (n + 1) / 2 / 240 ** 2} {120 * n / 240}'
        return None if len(rows) == (1 if fps == 1 else 2) else f'got {rows}'
    return check


def check_frame(lo, hi):
    return lambda out: None if out_frame(out) is not None and lo <= out_frame(out) <= hi else f'ended on frame {out_frame(out)}'


def check_carry(out):
    rows = [x.split() for x in out_lines(out)]
    if [r[1] for r in rows] != ['75', '90', '105', '120']:          # 30 points a second, exactly
        return f'the platform: {rows}'
    gaps = [float(r[2]) - float(r[1]) for r in rows[1:]]            # the box rides along, a constant gap
    if max(gaps) - min(gaps) > 1e-3 or not all(near(r[3], 141, 0.1) and r[4] == 'true' for r in rows):
        return f'the box: {rows}'


def check_shift(out):
    rows = [x.split() for x in out_lines(out)]
    if rows[2][1] != '160' or rows[3][1] != '160' or not near(rows[3][2], 160, 3):
        return f'got {rows}'


def check_oneway(out):
    rows = [x.split() for x in out_lines(out)]
    top = min(float(r[1]) for r in rows)
    last = rows[-1]
    if not (top < 140 and near(last[1], 141.5, 0.1) and last[2] == '0' and last[3] == 'true'
            and rows[0][3] == 'false'):
        return f'through from below to {top}, then {last}'


def check_stack(out):
    rows = [x.split() for x in out_lines(out)]
    a, b = rows[2], rows[-1]                                        # frame 360 and 600: nothing moves
    if a[1:] != b[1:] or not (near(b[1], 120, 0.1) and near(b[2], 110, 2.5) and near(b[3], 0, 0.5) and near(b[4], 222, 0.5)):
        return f'got {rows}'


def check_corner(out):
    rows = [x.split() for x in out_lines(out)]
    last = rows[-1]
    if not (rows[0][3] == '30' and near(last[2], 220, 0.1) and near(last[3], 0, 0.5) and last[4] == '0'):
        return f'got {rows}'


def check_groups(out):
    w = out_lines(out)[0].split()
    if not (near(w[3], 239.5, 0.1) and near(w[5], float(w[3]) - 10, 1e-6) and near(w[8], 189.5, 0.1)):
        return f'got {w}'


def check_hidden(out):
    rows = [x.split() for x in out_lines(out)]
    if not (rows[0][0] == 'before' and rows[1][0] == 'hidden' and 0 <= float(rows[1][1]) - float(rows[0][1]) < 4):
        return f'got {rows}'


def check_removebody(out):
    w = out_lines(out)
    r = w[1].split()
    if not (w[0] == 'ghost true' and r[-1] == 'nil' and near(r[3], 0, 1e-3) and w[3] == 'static dy 0 static'):
        return f'got {w}'


def check_damping(out):
    w = [x.split() for x in out_lines(out)]
    want = 200 * (1 + 2 / 240) ** -240                              # v / (1 + h c) each step
    if not (near(w[0][2], want, want * 1e-5) and w[1] == ['asleep?', '0'] and float(w[2][1]) > 30):
        return f'got {w}, want dx {want}'


def check_rest(lo, hi):
    def check(out):
        ys = [float(v) for v in out_lines(out)[0].split()]
        return None if all(lo <= y <= hi for y in ys) else f'got {ys}, want each in {lo}..{hi}'
    return check


def check_bullet(out):
    w = out_lines(out)
    return None if w and all(float(x.split()[1]) < 200 for x in w) else f'got {w}'


def check_migrate(out):
    w = out_lines(out)
    if not (len(w) == 3 and w[0].startswith('before') and w[1] == 'moved dynamic 1'):
        return f'got {w}'
    a, b = float(w[0].split()[1]), float(w[2].split()[1])
    return None if a == b else f'it moved while hidden: {w}'


def check_huge(out):
    w = [x.split() for x in out_lines(out)]
    if not (w[0] == ['capped', 'true', 'true', 'true'] and w[1][0] == 'off' and w[2] == ['back', '7'] and w[3] == ['moves', 'true']):
        return f'got {w}'


def check_follow(out):
    w = [x.split() for x in out_lines(out)]
    if not (w[0][0] == 'asleep' and w[1][0] == 'fell' and near(float(w[1][1]) - float(w[0][1]), 50, 0.2)
            and w[2] == ['teleported', 'falls', 'true']):
        return f'got {w}'


def check_stack_oneway(out):
    rows = [x.split() for x in out_lines(out)]
    a, b = rows[2], rows[-1]
    if a[1:] != b[1:] or not (near(b[1], 120, 0.1) and near(b[2], 82, 2.5) and near(b[3], 0, 0.5)):
        return f'got {rows}'


def check_fps1_turn(out):
    w = out_lines(out)[0].split()
    turn = 240 * math.degrees(math.atan(math.radians(270) / 240))     # Box2D turns atan(h w) a step
    return None if near(w[0], turn, 1e-3) and near(w[1], 270, 1e-3) and near(w[2], 2 * turn, 1e-3) else f'got {w}'


PHYSICS = [(f'free fall at {fps} frames a second: the steps of 1/240 s, by the formula', phys(f"""import pixel as px
px.setGravity(0, 120)
let a = px.Circle(1).setXY(20, 0)
a.setBody('dynamic')
px.run(func(dt)
    if px.frame() == {max(1, fps // 2)} or px.frame() == {fps} then print(px.frame(), a.getY(), a.getDy()) end
end)
""", fps), ['--frames', str(fps)], free_fall(fps)) for fps in (1, 30, 50, 60, 120, 240)] + [
    ('without px.run the frames go on until the bodies sleep', phys("""import pixel as px
px.setGravity(0, 900)
px.Circle(6).setXY(100, 40).setBody('dynamic', {bounce = 0.3})
px.Rect(200, 10).setXY(100, 200).setBody('static')
"""), [], check_frame(40, 200)),
    ('static bodies alone keep no frames going', phys("""import pixel as px
px.Rect(200, 10).setXY(100, 200).setBody('static')
"""), [], check_frame(0, 0)),
    ('events: made first called first, a removed self keeps the other\'s call, a removed other ends the rest',
     phys("""import pixel as px
px.setGravity(0, 600)
let floor = px.Rect(240, 10).setXY(120, 200).setTag('floor')
floor.setBody('static', {onHit = func(me, o, nx, ny)
    print('floor hit by', o.getTag(), nx, ny)
end})
let a = px.Rect(10, 10).setXY(60, 180).setTag('a')
a.setBody('dynamic', {onHit = func(me, o, nx, ny)
    print('a hit', o.getTag(), 'and removes itself')
    me.remove()
end})
let b = px.Rect(10, 10).setXY(180, 180).setTag('b')
b.setBody('dynamic', {onHit = func(me, o, nx, ny)
    print('b hit', o.getTag(), 'removes the floor')
    floor.remove()
end})
let c = px.Rect(10, 10).setXY(120, 180).setTag('c')
c.setBody('dynamic', {onHit = func(me, o, nx, ny)
    print('c hit', o.getTag())
end})
px.run(func(dt)
    if px.frame() == 60 then px.quit() end
end)
"""), [], lines_are('floor hit by a 0 1', 'a hit floor and removes itself', 'floor hit by b 0 1',
                     'b hit floor removes the floor')),
    ('a sensor: hit on the frame the edges first overlap, leave when they part (0.3979 s and 0.4354 s at 30 fps)',
     phys("""import pixel as px
px.Rect(40, 4).setXY(120, 120).setTag('gate').setBody('static', {sensor = true})
let ball = px.Circle(2).setXY(120, 20).setTag('ball')
ball.setDy(240)
ball.setBody('dynamic', {onHit = func(me, o, nx, ny)
    print('hit', px.frame(), o.getTag(), nx, ny, me.isOnGround())
end, onLeave = func(me, o)
    print('leave', px.frame(), o.getTag())
end})
px.run(func(dt)
    if px.frame() == 30 then px.quit() end
end)
""", 30), [], lines_are('hit 12 gate 0 0 false', 'leave 14 gate')),
    ('a sensor crossed within one frame: hit and leave on that frame', phys("""import pixel as px
px.Rect(40, 4).setXY(120, 120).setTag('gate').setBody('static', {sensor = true})
let ball = px.Circle(2).setXY(120, 20).setTag('ball')
ball.setDy(1200)
ball.setBody('dynamic', {onHit = func(me, o, nx, ny)
    print('hit', px.frame(), o.getTag())
end, onLeave = func(me, o)
    print('leave', px.frame(), o.getTag())
end})
px.run(func(dt)
    if px.frame() == 10 then px.quit() end
end)
""", 30), [], lines_are('hit 3 gate', 'leave 3 gate')),
    ('a kinematic platform by setDx carries a box; isOnGround', phys("""import pixel as px
px.setGravity(0, 900)
let p = px.Rect(60, 8).setXY(60, 150)
p.setBody('kinematic')
p.setDx(30)
let box = px.Rect(10, 10).setXY(60, 140)
box.setBody('dynamic', {friction = 1})
px.run(func(dt)
    if px.frame() % 30 == 0 then print(px.frame(), p.getX(), box.getX(), box.getY(), box.isOnGround()) end
    if px.frame() == 120 then px.quit() end
end)
"""), [], check_carry),
    ('a kinematic platform by shift ends exactly where the shift does, the box on it', phys("""import pixel as px
px.setGravity(0, 900)
let p = px.Rect(60, 8).setXY(60, 150)
p.setBody('kinematic')
p.shift({time = 1, x = 160})
let box = px.Rect(10, 10).setXY(60, 140)
box.setBody('dynamic', {friction = 1})
px.run(func(dt)
    if px.frame() % 20 == 0 then print(px.frame(), p.getX(), box.getX(), box.getY()) end
    if px.frame() == 80 then px.quit() end
end)
"""), [], check_shift),
    ('oneWay: up through the platform from below, then standing on it', phys("""import pixel as px
px.setGravity(0, 900)
px.Rect(240, 10).setXY(120, 230).setBody('static')
px.Rect(80, 6).setXY(120, 150).setBody('static', {oneWay = true})
let ball = px.Circle(5).setXY(120, 215)
ball.setBody('dynamic')
ball.setDy(-600)
px.run(func(dt)
    if px.frame() % 10 == 0 then print(px.frame(), ball.getY(), ball.getDy(), ball.isOnGround()) end
    if px.frame() == 120 then px.quit() end
end)
"""), [], check_oneway),
    ('eight turning boxes stacked stand still for ten seconds', phys("""import pixel as px
px.setGravity(0, 900)
px.Rect(240, 10).setXY(120, 235).setBody('static')
let boxes = {}
for i = 0, 7 do
    let b = px.Rect(16, 16).setXY(120, 221 - i * 16)
    b.setBody('dynamic', {rotate = true})
    boxes:push(b)
end
px.run(func(dt)
    if px.frame() % 120 == 0 then
        let t = boxes[7]
        print(px.frame(), t.getX(), t.getY(), t.getRot(), boxes[0].getY())
    end
    if px.frame() == 600 then px.quit() end
end)
"""), [], check_stack),
    ('a box falling on its corner turns flat', phys("""import pixel as px
px.setGravity(0, 900)
px.Rect(240, 10).setXY(120, 235).setBody('static')
let b = px.Rect(20, 20).setXY(120, 100).setRot(30)
b.setBody('dynamic', {rotate = true})
px.run(func(dt)
    if px.frame() % 30 == 0 then print(px.frame(), b.getX(), b.getY(), b.getRot(), b.getDrot()) end
    if px.frame() == 240 then px.quit() end
end)
"""), [], check_corner),
    ('a resting body changing its scale: no leave and hit again', phys("""import pixel as px
px.setGravity(0, 900)
px.Rect(240, 10).setXY(120, 235).setBody('static', {onHit = func(me, o, nx, ny) print('floor hit', px.frame(), nx, ny) end, onLeave = func(me, o) print('floor leave', px.frame()) end})
let b = px.Rect(20, 20).setXY(120, 220)
b.setBody('dynamic')
px.run(func(dt)
    if px.frame() > 20 and px.frame() < 40 then b.setScaleX(1 + (px.frame() - 20) / 20) end
    if px.frame() == 60 then px.quit() end
end)
"""), [], lines_are('floor hit 1 0 1')),
    ('a group is a world of its own, moving with the group', phys("""import pixel as px
px.setGravity(0, 900)
px.Rect(240, 10).setXY(120, 200).setBody('static')
let g = px.Group()
g.setXY(0, -100)
let gfloor = px.Rect(240, 10)
g.add(gfloor)
gfloor.setXY(120, 250)
gfloor.setBody('static')
let a = px.Circle(5)
g.add(a)
a.setXY(60, 100)
a.setBody('dynamic')
let b = px.Circle(5).setXY(180, 100)
b.setBody('dynamic')
px.run(func(dt)
    g.setY(-100 + px.frame())
    if px.frame() == 90 then
        print('in group y', a.getY(), 'global', a.getGlobalXY().y, 'scene y', b.getY())
        px.quit()
    end
end)
"""), [], check_groups),
    ('Group.add takes the body into the group\'s world (no floor there)', phys("""import pixel as px
px.setGravity(0, 900)
px.Rect(240, 10).setXY(120, 200).setBody('static')
let g = px.Group()
let a = px.Circle(5).setXY(60, 100)
a.setBody('dynamic')
px.run(func(dt)
    if px.frame() == 5 then
        g.add(a)
        a.setXY(60, 100)
    end
    if px.frame() == 90 then
        print(a.getY() > 400, a.getBody())
        px.quit()
    end
end)
"""), [], lines_are('true dynamic')),
    ('an onHit that moves another body into a group or a layer: that body\'s own events of the frame are skipped', phys("""import pixel as px
px.setGravity(0, 900)
px.Rect(240, 10).setXY(120, 235).setTag('floor').setBody('static')
let g = px.Group()
let a = px.Rect(10, 10).setXY(40, 225).setTag('a')
let b = px.Rect(10, 10).setXY(120, 225).setTag('b')
let c = px.Rect(10, 10).setXY(200, 225).setTag('c')
a.setBody('dynamic', {onHit = func(me, o, nx, ny)
    print('hit a', px.frame(), o.getTag())
    g.add(b)
    c.setLayer('ui')
end})
b.setBody('dynamic', {onHit = func(me, o, nx, ny) print('hit b', px.frame(), o.getTag()) end})
c.setBody('dynamic', {onHit = func(me, o, nx, ny) print('hit c', px.frame(), o.getTag()) end})
px.run(func(dt)
    if px.frame() == 10 then px.quit() end
end)
"""), [], lines_are('hit a 1 floor')),
    ('a hidden scene\'s world stops', phys("""import pixel as px
px.setGravity(0, 900)
class Other(px.Scene)
    func init()
        super.init()
    end
end
let a = px.Circle(5).setXY(60, 10)
a.setBody('dynamic')
px.run(func(dt)
    if px.frame() == 10 then print('before', a.getY()) end
    if px.frame() == 11 then px.goto(Other) end
    if px.frame() == 30 then print('hidden', a.getY()) end
end)
"""), ['--frames', '31'], check_hidden),
    ('ignore; removeBody keeps the speed; setBody(\'static\') stops it', phys("""import pixel as px
px.setGravity(0, 900)
px.Rect(240, 10).setXY(120, 200).setTag('floor').setBody('static')
let ghost = px.Circle(5).setXY(60, 100)
ghost.setBody('dynamic', {ignore = {'floor'}})
let r = px.Circle(5).setXY(120, 100)
r.setBody('dynamic')
px.run(func(dt)
    if px.frame() == 30 then
        print('ghost', ghost.getY() > 200)
        r.removeBody()
        print('after removeBody dy', r.getDy(), r.getBody())
    end
    if px.frame() == 32 then
        print('moves', r.getY())
        r.setBody('static')
        print('static dy', r.getDy(), r.getBody())
        px.quit()
    end
end)
"""), [], check_removebody),
    ('damping by the formula; a sleeping body wakes when the gravity changes', phys("""import pixel as px
let a = px.Circle(5).setXY(20, 100)
a.setBody('dynamic', {damping = 2})
a.setDx(200)
px.run(func(dt)
    if px.frame() == 60 then print('damped dx', a.getDx()) end
    if px.frame() == 200 then
        print('asleep?', a.getDx())
        px.setGravity(0, 100)
    end
    if px.frame() == 260 then
        print('falls', a.getDy())
        px.quit()
    end
end)
"""), [], check_damping),
    ('bounce 1 comes back up to where it fell from, within 2 % of the drop', phys("""import pixel as px
px.setGravity(0, 900)
px.Rect(240, 10).setXY(120, 235).setBody('static')
let b = px.Circle(5).setXY(120, 40)
b.setBody('dynamic', {bounce = 1})
let top = 1000
let down = false
px.run(func(dt)
    if b.getDy() > 0 then down = true end
    if down and b.getDy() < 0 and b.getY() < top then top = b.getY() end
    if px.frame() == 110 then
        print('top', top)
        px.quit()
    end
end)
"""), [], lambda out: None if near(out_lines(out)[0].split()[1], 40, 0.02 * 184.5) else f'got {out_lines(out)}'),
    ('a fast bullet does not pass a thin static wall', phys("""import pixel as px
px.Rect(2, 200).setXY(200, 120).setBody('static')
let b = px.Circle(2).setXY(20, 120)
b.setBody('dynamic')
b.setDx(6000)
px.run(func(dt)
    if px.frame() % 2 == 0 then print(px.frame(), b.getX()) end
    if px.frame() == 10 then px.quit() end
end)
"""), [], check_bullet),
    ('the event table: a dynamic body with all; a sensor with a kinematic body; not static-static, kinematic-static',
     phys("""import pixel as px
let s = px.Rect(20, 20).setXY(120, 120).setTag('s')
s.setBody('static', {onHit = func(me, o) print('s hit', o.getTag()) end})
let k = px.Rect(20, 20).setXY(60, 120).setTag('k')
k.setBody('kinematic', {onHit = func(me, o) print('k hit', o.getTag()) end})
k.setDx(120)
let z = px.Rect(20, 20).setXY(120, 120).setTag('z')
z.setBody('static', {onHit = func(me, o) print('z hit', o.getTag()) end})
let g = px.Rect(20, 20).setXY(120, 40).setTag('g')
g.setBody('kinematic', {sensor = true, onHit = func(me, o, nx, ny) print('g hit', o.getTag(), nx, ny) end})
g.setDy(120)
let d = px.Circle(4).setXY(120, 80).setTag('d')
d.setBody('dynamic', {onHit = func(me, o, nx, ny) print('d hit', o.getTag(), nx, ny) end})
let q = px.Rect(20, 20).setXY(180, 120).setTag('q')
q.setBody('static', {sensor = true, onHit = func(me, o) print('q hit', o.getTag()) end})
px.run(func(dt)
    if px.frame() == 70 then px.quit() end
end)
"""), [], lines_are('g hit d 0 0', 'd hit g 0 0', 'k hit g', 'g hit k 0 0', 'k hit q', 'q hit k')),
    ('changes inside the calls: removeBody, setBody, the caller\'s own body; no onLeave for a body that goes',
     phys("""import pixel as px
px.setGravity(0, 900)
let floor = px.Rect(240, 10).setXY(120, 200).setTag('floor')
floor.setBody('static', {onHit = func(me, o, nx, ny)
    print('floor hit', o.getTag())
    if o.getTag() == 'a' then o.removeBody() end
    if o.getTag() == 'b' then o.setBody('static') end
    if o.getTag() == 'c' then me.removeBody() end
end, onLeave = func(me, o) print('floor leave', o.getTag()) end})
px.Circle(5).setXY(60, 190).setTag('a').setBody('dynamic', {onLeave = func(me, o) print('a leave', o.getTag()) end})
px.Circle(5).setXY(120, 190).setTag('b').setBody('dynamic', {onLeave = func(me, o) print('b leave', o.getTag()) end})
px.Circle(5).setXY(180, 190).setTag('c').setBody('dynamic', {onLeave = func(me, o) print('c leave', o.getTag()) end})
px.run(func(dt)
    if px.frame() == 30 then px.quit() end
end)
"""), [], lines_are('floor hit a', 'floor hit b', 'floor hit c')),
    ('px.goto inside a call', phys("""import pixel as px
px.setGravity(0, 900)
class Other(px.Scene)
    func init()
        super.init()
        print('other')
    end
end
px.Rect(240, 10).setXY(120, 200).setBody('static')
px.Circle(5).setXY(120, 180).setBody('dynamic', {onHit = func(me, o, nx, ny)
    print('hit, goto')
    px.goto(Other)
end})
px.run(func(dt)
    if px.frame() == 30 then px.quit() end
end)
"""), [], lines_are('hit, goto', 'other')),
    ('both removed inside a call', phys("""import pixel as px
px.setGravity(0, 900)
px.Rect(240, 10).setXY(120, 200).setBody('static')
let a = px.Circle(5).setXY(120, 180)
a.setBody('dynamic', {onHit = func(me, o, nx, ny)
    me.remove()
    o.remove()
    print('removed both', me.getBody(), o.getBody())
end})
px.run(func(dt)
    if px.frame() == 30 then
        print('end', a.getBody())
        px.quit()
    end
end)
"""), [], lines_are('removed both nil nil', 'end nil')),
    ('the gravity read back; setBody on a removed object makes nothing', phys("""import pixel as px
print(px.getGravityX(), px.getGravityY())
px.setGravity(3, -4)
print(px.getGravityX(), px.getGravityY())
let r = px.Rect(4, 4)
r.remove()
r.setBody('dynamic')
print('body on removed', r.getBody())
"""), ['--frames', '2'], lines_are('0 0', '3 -4', 'body on removed nil')),
    ('Star, Polygon and Text bodies come to rest on the floor', phys("""import pixel as px
px.setGravity(0, 900)
px.Rect(240, 10).setXY(120, 230).setBody('static')
let s = px.Star(10).setXY(60, 100)
s.setBody('dynamic', {rotate = true})
let p = px.Polygon(10, 6).setXY(120, 100)
p.setBody('dynamic', {rotate = true})
let t = px.Text('HI').setXY(180, 100)
t.setBody('dynamic')
px.run(func(dt)
    if px.frame() == 180 then
        print(s.getY(), p.getY(), t.getY())
        px.quit()
    end
end)
"""), [], check_rest(205, 225)),
    ('anchors (0, 0) and (0.5, 1), setScaleX(-1) and setHitBox: where the boxes rest', phys("""import pixel as px
px.setGravity(0, 900)
px.Rect(240, 10).setXY(120, 235).setBody('static')
let a = px.Rect(20, 20).setAnchor(0, 0).setXY(20, 100)
a.setBody('dynamic')
let b = px.Rect(20, 20).setAnchor(0.5, 1).setXY(80, 100)
b.setBody('dynamic')
let c = px.Rect(20, 10).setScaleX(-1).setXY(140, 100)
c.setBody('dynamic')
let e = px.Rect(20, 20).setHitBox(20, 10, 0, 5).setXY(200, 100)
e.setBody('dynamic')
px.run(func(dt)
    if px.frame() == 120 then
        print(a.getY() - 210, b.getY() - 230, c.getY() - 225, e.getY() - 220)
        px.quit()
    end
end)
"""), [], lambda out: None if all(-0.1 <= float(v) <= 0.1 for v in out_lines(out)[0].split()) else f'got {out_lines(out)}'),
    ('size 0: no shape, the body falls through; a size later gives it its shape', phys("""import pixel as px
px.setGravity(0, 900)
px.Rect(240, 10).setXY(120, 235).setBody('static')
let a = px.Rect(0, 10).setXY(60, 100)
a.setBody('dynamic')
let b = px.Rect(0, 10).setXY(180, 100)
b.setBody('dynamic')
b.setWidth(10)
px.run(func(dt)
    if px.frame() == 120 then
        print(a.getY() > 240, b.getY() - 225)
        px.quit()
    end
end)
"""), [], lambda out: None if out_lines(out)[0].split()[0] == 'true' and near(out_lines(out)[0].split()[1], 0, 0.1)
     else f'got {out_lines(out)}'),
    ('hits and hitsPoint: edges that touch do not overlap, turned, in a scaled group, anchors, ellipses, tags',
     phys("""import pixel as px
let a = px.Rect(10, 10).setXY(50, 50)
let b = px.Rect(10, 10).setXY(60, 50)
print('touching edges', a.hits(b), b.hits(a))
b.setX(59.999)
print('overlap a hair', a.hits(b))
let c = px.Circle(5).setXY(100, 100)
let d = px.Circle(5).setXY(111, 100)
print('circles 11 apart r 5.5', c.hits(d))
d.setX(110.9)
print('circles 10.9 apart', c.hits(d))
let r = px.Rect(20, 4).setXY(150, 150).setRot(45)
let p = px.Rect(2, 2).setXY(157, 157)
print('turned rect, point near its axis', r.hits(p))
p.setXY(157, 143)
print('turned rect, point off its axis', r.hits(p))
let g = px.Group()
g.setXY(100, 0).setScale(2)
let k = px.Rect(4, 4)
g.add(k)
k.setXY(0, 50)
let q = px.Rect(2, 2).setXY(103.5, 100)
print('in a scaled group (8 wide at 100,100)', k.hits(q))
q.setX(105)
print('just outside', k.hits(q))
print('self', a.hits(a))
let e = px.Rect(10, 10).setXY(50, 50)
e.remove()
print('removed', a.hits(e))
let h = px.Rect(10, 10).setXY(50, 50).hide()
print('hidden counts', a.hits(h))
let s = px.Rect(10, 10).setXY(200, 200).setHitBox(4, 4)
let t = px.Rect(10, 10).setXY(208, 200)
print('small hit box', s.hits(t))
s.setHitBox(4, 4, 3, 0)
print('moved hit box', s.hits(t))
s.resetHitShape()
print('reset', s.hits(t))
let an = px.Rect(10, 10).setAnchor(0, 0).setXY(20, 150)
print('anchor 0 0: point 20,150', an.hitsPoint(20, 150), '29.9,159.9', an.hitsPoint(29.9, 159.9), '30,150', an.hitsPoint(30, 150))
let el = px.Circle(10).setXY(100, 200).setScaleX(2)
print('ellipse 120,200', el.hitsPoint(120, 200), '100,211', el.hitsPoint(100, 211), '100,210', el.hitsPoint(100, 210))
let el2 = px.Rect(2, 2).setXY(121, 200)
print('ellipse octagon vs rect', el.hits(el2))
print('tag', a.getTag(), a.setTag('x').getTag(), a.setTag(nil).getTag())
"""), ['--frames', '1'], lines_are(
        'touching edges false false', 'overlap a hair true', 'circles 11 apart r 5.5 false', 'circles 10.9 apart true',
        'turned rect, point near its axis true', 'turned rect, point off its axis false',
        'in a scaled group (8 wide at 100,100) true', 'just outside false', 'self false', 'removed false',
        'hidden counts true', 'small hit box false', 'moved hit box true', 'reset true',
        'anchor 0 0: point 20,150 true 29.9,159.9 true 30,150 false',
        'ellipse 120,200 true 100,211 false 100,210 true', 'ellipse octagon vs rect true', 'tag nil x nil')),
    ('hits sees the wave; the ui layer meets the scene; a hidden scene does not', phys("""import pixel as px
class Other(px.Scene)
    func init()
        super.init()
    end
end
let a = px.Rect(10, 10).setXY(50, 50)
let b = px.Rect(10, 10).setXY(80, 50)
b.wave({time = 1, x = -30})
let u = px.Rect(10, 10).setXY(50, 50).setLayer('ui')
px.run(func(dt)
    if px.frame() == 30 then
        print('wave at its peak', a.hits(b), 'ui with scene', a.hits(u))
        px.goto(Other)
    end
    if px.frame() == 32 then print('hidden scene', u.hits(a)) end
end)
"""), ['--frames', '32'], lines_are('wave at its peak true ui with scene true', 'hidden scene false')),
    ('Group.add in a hidden scene moves the body at once; the old group can go', phys("""import pixel as px
px.setGravity(0, 900)
class Other(px.Scene)
    func init()
        super.init()
    end
end
let g1 = px.Group()
let g2 = px.Group()
let a = px.Circle(5)
g1.add(a)
a.setXY(60, 10)
a.setBody('dynamic')
px.run(func(dt)
    if px.frame() == 5 then px.goto(Other) end
    if px.frame() == 8 then
        let y = a.getY()
        print('before', y)
        g2.add(a)
        a.setXY(60, y)
        g1.remove()
        print('moved', a.getBody(), g2.getNumChildren())
    end
    if px.frame() == 40 then print('after', a.getY()) end
end)
"""), ['--frames', '41'], check_migrate),
    ('huge numbers: the speed and gravity capped, a far place leaves the body out, and back with its speed',
     phys("""import pixel as px
px.setGravity(0, 1e100)
let a = px.Circle(5).setXY(120, 100)
a.setBody('dynamic')
a.setDx(1e39)
px.Rect(240, 4).setScaleX(1e30).setXY(120, 230).setBody('static')
let b = px.Circle(5).setXY(120, 100)
b.setBody('dynamic', {gravityScale = 0})
px.run(func(dt)
    if px.frame() == 2 then
        print('capped', math.abs(a.getDx()) <= 100000, math.abs(a.getDy()) <= 100000, math.abs(a.getX()) < 1e6)
        b.setX(1e100)
        b.setDx(7)
    end
    if px.frame() == 4 then
        print('off', b.getX())
        b.setX(120)
    end
    if px.frame() == 5 then print('back', b.getDx()) end
    if px.frame() == 30 then
        print('moves', b.getX() > 120)
        px.quit()
    end
end)
"""), [], check_huge),
    ('size 0 ends the touching (onLeave), a size again begins it (onHit)', phys("""import pixel as px
px.Rect(60, 60).setXY(120, 120).setTag('zone').setBody('static', {sensor = true})
px.Rect(240, 10).setXY(120, 235).setTag('floor').setBody('static')
let b = px.Rect(10, 10).setXY(120, 120).setTag('box')
b.setBody('dynamic', {onHit = func(me, o, nx, ny) print('hit', px.frame(), o.getTag()) end,
    onLeave = func(me, o) print('leave', px.frame(), o.getTag()) end})
let c = px.Rect(10, 10).setXY(40, 225).setTag('crate')
c.setBody('dynamic', {onHit = func(me, o, nx, ny) print('hit', px.frame(), o.getTag()) end,
    onLeave = func(me, o) print('leave', px.frame(), o.getTag()) end})
px.setGravity(0, 0)
px.run(func(dt)
    if px.frame() == 30 then
        b.setWidth(0)
        c.setScale(0)
    end
    if px.frame() == 40 then
        b.setWidth(10)
        c.setScale(1)
    end
    if px.frame() == 50 then px.quit() end
end)
"""), [], lines_are('hit 1 zone', 'hit 1 floor', 'leave 31 zone', 'leave 31 floor', 'hit 41 zone', 'hit 41 floor')),
    ('a box asleep on a floor falls when the floor moves; a box asleep moved over nothing falls', phys("""import pixel as px
px.setGravity(0, 900)
let floor = px.Rect(100, 10).setXY(60, 150)
floor.setBody('static')
let b = px.Rect(10, 10).setXY(60, 140)
b.setBody('dynamic')
let c = px.Rect(10, 10).setXY(40, 140)
c.setBody('dynamic')
px.run(func(dt)
    if px.frame() == 150 then
        print('asleep', b.getY(), b.getDy())
        floor.setY(200)
        c.setX(200)
    end
    if px.frame() == 210 then
        print('fell', b.getY())
        print('teleported falls', c.getY() > 240)
        px.quit()
    end
end)
"""), [], check_follow),
    ('eight boxes stacked on a oneWay platform stand for ten seconds', phys("""import pixel as px
px.setGravity(0, 900)
px.Rect(240, 6).setXY(120, 205).setBody('static', {oneWay = true})
let boxes = {}
for i = 0, 7 do
    let b = px.Rect(16, 16).setXY(120, 194 - i * 16)
    b.setBody('dynamic', {rotate = true})
    boxes:push(b)
end
px.run(func(dt)
    if px.frame() % 120 == 0 then
        let t = boxes[7]
        print(px.frame(), t.getX(), t.getY(), t.getRot())
    end
    if px.frame() == 600 then px.quit() end
end)
"""), [], check_stack_oneway),
    ('oneWay: a slow body rising from below goes through', phys("""import pixel as px
px.Rect(80, 6).setXY(120, 120).setBody('static', {oneWay = true})
let ball = px.Circle(5).setXY(120, 140)
ball.setBody('dynamic')
ball.setDy(-20)
px.run(func(dt)
    if px.frame() == 120 then
        print(ball.getY() < 108, ball.getDy())
        px.quit()
    end
end)
"""), [], lines_are('true -20')),
    ('isOnGround is false 0.2 points above the floor (Box2D\'s speculative contact), true resting; upside down; never for a static body', phys("""import pixel as px
px.setGravity(0, 120)
px.Rect(240, 10).setXY(120, 230).setBody('static')
let b = px.Rect(10, 10).setXY(120, 219.8)
b.setBody('dynamic')
let ceiling = px.Rect(60, 10).setXY(40, 20)
ceiling.setBody('static')
let up = px.Rect(10, 10).setXY(40, 60)
up.setBody('dynamic', {gravityScale = -1})
px.run(func(dt)
    if px.frame() == 1 or px.frame() == 60 then print(px.frame(), b.isOnGround()) end
    if px.frame() == 60 then
        print('upside down', up.isOnGround(), 'the static ceiling', ceiling.isOnGround())
        px.quit()
    end
end)
"""), [], lines_are('1 false', '60 true', 'upside down true the static ceiling false')),
    ('at 1 frame a second a body turning 270 degrees a second turns 270 a frame (not -90)', phys("""import pixel as px
let a = px.Rect(10, 4).setXY(120, 120)
a.setBody('dynamic', {rotate = true})
a.setDrot(270)
let r1 = 0
px.run(func(dt)
    if px.frame() == 1 then r1 = a.getRot() end
    if px.frame() == 2 then
        print(r1, a.getDrot(), a.getRot())
        px.quit()
    end
end)
""", 1), [], check_fps1_turn),
    ('a step\'s leaves come before its hits, whatever the order of the objects', phys("""import pixel as px
px.Rect(20, 60).setXY(110, 120).setTag('s1').setBody('static', {sensor = true})
px.Rect(20, 60).setXY(141, 120).setTag('s2').setBody('static', {sensor = true})
let ball = px.Circle(5).setXY(126.2, 120)
ball.setBody('dynamic', {onHit = func(me, o, nx, ny) print('hit', px.frame(), o.getTag()) end,
    onLeave = func(me, o) print('leave', px.frame(), o.getTag()) end})
px.run(func(dt)
    if px.frame() == 10 then ball.setDx(-240) end
    if px.frame() == 15 then px.quit() end
end)
"""), [], lines_are('hit 1 s2', 'leave 11 s2', 'hit 11 s1')),
    ('63 tags on objects without bodies leave the bodies\' 63 bits free', phys("""import pixel as px
for i = 1, 70 do px.Rect(2, 2).setTag('plain{i}') end
let tags = {}
for i = 1, 62 do px.Rect(2, 2).setXY(i * 3, 10).setTag('b{i}').setBody('static') end
let a = px.Rect(4, 4).setXY(100, 100).setTag('last')
a.setBody('dynamic', {ignore = {'last', 'b1'}})
print('ok', a.getBody())
"""), ['--frames', '1'], lines_are('ok dynamic')),
    ('Group.add of the two bodies of a list at the last world: one world goes, one comes', phys("""import pixel as px
for i = 1, 127 do
    let g = px.Group()
    let r = px.Rect(2, 2)
    g.add(r)
    r.setBody('static')
end
let a = px.Rect(2, 2).setXY(10, 10)
a.setBody('static')
let b = px.Rect(2, 2).setXY(20, 10)
b.setBody('static')
let g = px.Group()
g.add(a, b)
print('moved', a.getBody(), b.getBody(), g.getNumChildren())
"""), ['--frames', '1'], lines_are('moved static static 2')),
    ('hits far from (0, 0): edges that touch, and a hair over', phys("""import pixel as px
let a = px.Rect(10, 10).setXY(10000000, 0)
let b = px.Rect(10, 10).setXY(10000010, 0)
print(a.hits(b))
b.setX(10000009.99)
print(a.hits(b))
let c = px.Circle(5).setXY(-10000000, 5000000)
let d = px.Rect(4, 4).setXY(-9999993, 5000000).setRot(45)
print(c.hits(d))
"""), ['--frames', '1'], lines_are('false', 'true', 'true')),
    ('speeds up to 100000 points a second (Box2D\'s default stops at 6400 with 16 points a meter)', phys("""import pixel as px
let a = px.Circle(5).setXY(0, 100)
a.setBody('dynamic')
a.setDx(9000)
let b = px.Circle(5).setXY(0, 200)
b.setBody('dynamic')
b.setDx(200000)
px.run(func(dt)
    if px.frame() == 60 then
        print(a.getX(), a.getDx(), b.getDx())
        px.quit()
    end
end)
"""), [], lambda out: None if [round(float(v), 2) for v in out_lines(out)[0].split()] == [9000, 9000, 100000]
     else f'got {out_lines(out)}'),
]

ERRORS += [(f'physics: {e}', {'main.sf': f'import pixel as px\n{e}\n'}, f'main.sf:2: {m}') for e, m in [
    ("px.Rect(4, 4).setBody('dinamic')",
     "argument 1 of Rect.setBody must be 'dynamic', 'static' or 'kinematic' (got 'dinamic')"),
    ("px.Rect(4, 4).setBody('dynamic', {bounse = 1})",
     "argument 2 of Rect.setBody has an unknown key 'bounse' (the keys are bounce, friction, damping, rotate, "
     "sensor, oneWay, ignore, gravityScale, onHit, onLeave)"),
    ("px.Rect(4, 4).setBody('dynamic', {bounce = -1})",
     'argument 2 of Rect.setBody: bounce must be 0 or more and less than math.HUGE (got -1)'),
    ("px.Rect(4, 4).setBody('dynamic', {rotate = 1})", 'argument 2 of Rect.setBody: rotate must be true or false (got 1)'),
    ("px.Rect(4, 4).setBody('dynamic', {oneWay = true})",
     "argument 2 of Rect.setBody: oneWay is for a 'static' or 'kinematic' body (a platform)"),
    ("px.Rect(4, 4).setBody('static', {rotate = true})", "argument 2 of Rect.setBody: rotate is for a 'dynamic' body"),
    ("px.Rect(4, 4).setBody('kinematic', {damping = 1})", "argument 2 of Rect.setBody: damping is for a 'dynamic' body"),
    ("px.Rect(4, 4).setBody('dynamic', {ignore = 'a'})",
     "argument 2 of Rect.setBody: ignore must be a list of tags (got 'a')"),
    ("px.Rect(4, 4).setBody('dynamic', {ignore = {'a', 3}})", 'argument 2 of Rect.setBody: ignore[1] must be a str (got 3)'),
    ("px.Rect(4, 4).setBody('dynamic', {onHit = 3})", 'argument 2 of Rect.setBody: onHit must be a func (got 3)'),
    ("px.Rect(4, 4).setBody('dynamic', {gravityScale = math.HUGE})",
     'argument 2 of Rect.setBody: gravityScale must be a finite number (got inf)'),
    ("px.Rect(4, 4).setBody('dynamic', 5)", 'argument 2 of Rect.setBody must be a dict (got num)'),
    ("px.Rect(4, 4).setBody()", 'wrong number of arguments to Rect.setBody (expected 1 or 2, got 0)'),
    ("px.Rect(4, 4).setBody('static').setDx(3)", 'Rect.setDx on a static body, which does not move (a kinematic body does)'),
    ("px.Rect(4, 4).setBody('dynamic').setDrot(3)",
     'Rect.setDrot on a dynamic body that does not turn (setBody with rotate = true)'),
    ("px.Rect(4, 4).setBody('dynamic').setX(0 / 0)",
     'argument 1 of Rect.setX must not be nan or math.HUGE on an object with a body (got nan)'),
    ("px.Rect(4, 4).setX(0 / 0).setBody('dynamic')",
     'Rect.setBody on an object whose x, y, rot or scale is nan or math.HUGE'),
    ("px.Rect(4, 4).setBody('dynamic').shift({time = 1, x = 3})",
     'Rect.shift of x, y or rot on a dynamic body, which the physics moves (setDx ..., or a kinematic body)'),
    ("px.Rect(4, 4).shift({time = 1, rot = 3}).setBody('static')",
     "Rect.setBody('static') while its shift changes x, y or rot; stopShift first (or a 'kinematic' body)"),
    ("px.Rect(4, 4).hits(px.Group())",
     'argument 1 of Rect.hits is a Group, which has no shape of its own; ask its children'),
    ("px.Rect(4, 4).hits(5)", 'argument 1 of Rect.hits must be an obj (got num)'),
    ("px.Rect(4, 4).setTag(5)", 'argument 1 of Rect.setTag must be a str or nil (got 5)'),
    ("px.Rect(4, 4).setHitBox(-1, 2)", 'argument 1 of Rect.setHitBox must be 0 or more and less than math.HUGE (got -1)'),
    ("px.Rect(4, 4).setHitCircle(2, 0 / 0)", 'argument 2 of Rect.setHitCircle must not be nan or math.HUGE (got nan)'),
    ("px.setGravity(0, math.HUGE)", 'argument 2 of pixel.setGravity must not be nan or math.HUGE (got inf)'),
    ("px.Group().setBody('static')", "field 'setBody' not found in Group obj"),
]] + [('physics: an error inside onHit stops the program with its place', {'main.sf': """import pixel as px
px.setGravity(0, 900)
px.Rect(240, 10).setXY(120, 200).setBody('static')
px.Circle(5).setXY(120, 100).setBody('dynamic', {onHit = func(me, o, nx, ny)
    let k = nil
    print(k + 1)
end})
"""}, 'main.sf:6: cannot add nil and num')]
ERRORS += [(f'physics: {e}', {'main.sf': f'import pixel as px\n{e}\n'}, f'main.sf:2: {m}') for e, m in [
    ("px.Rect(4, 4).setBody('dynamic', {oneWay = false})",
     "argument 2 of Rect.setBody: oneWay is for a 'static' or 'kinematic' body (a platform)"),
    ("for i = 1, 64 do px.Rect(2, 2).setTag('t{i}').setBody('static') end",
     'Rect.setBody: bodies tell 63 tags apart, and its tag is past them'),
]]
ERRORS += [
    ('physics: a new tag in ignore past the 63', {'main.sf': """import pixel as px
for i = 1, 63 do px.Rect(2, 2).setTag('t{i}').setBody('static') end
px.Rect(2, 2).setBody('static', {ignore = {'t1', 'u'}})
"""}, "main.sf:3: argument 2 of Rect.setBody: ignore[1]: bodies tell 63 tags apart, and 'u' is past them"),
    ('physics: Group.add needing a 129th world', {'main.sf': """import pixel as px
for i = 1, 127 do
    let g = px.Group()
    let r = px.Rect(2, 2)
    g.add(r)
    r.setBody('static')
end
let a = px.Rect(2, 2).setBody('static')
px.Rect(2, 2).setBody('static')
px.Group().add(a)
"""}, 'main.sf:10: Group.add: no more physics worlds (bodies in at most 128 lists at once)'),
]

ERRORS += [(f'clip: {e}', {'main.sf': f'import pixel as px\n{e}\n'}, f'main.sf:2: {m}') for e, m in [
    ("px.Group().setClip(-1, 5)", 'argument 1 of Group.setClip must be 0 or more and less than math.HUGE (got -1)'),
    ("px.Group().setClip(5, math.HUGE)", 'argument 2 of Group.setClip must be 0 or more and less than math.HUGE (got inf)'),
    ("px.Group().setClip(5, 5, 0 / 0)", 'argument 3 of Group.setClip must not be nan or math.HUGE (got nan)'),
    ("px.Group().setClip(5)", 'wrong number of arguments to Group.setClip (expected 2 to 4, got 1)'),
    ("px.Rect(5, 5).setClip(5, 5)", "field 'setClip' not found in Rect obj"),
]]

PILE = """import pixel as px
math.randomSeed(7)
px.setGravity(0, 900)
px.Rect(240, 10, '#808890').setXY(120, 235).setBody('static')
px.Rect(10, 240, '#808890').setXY(5, 120).setBody('static')
px.Rect(10, 240, '#808890').setXY(235, 120).setBody('static')
px.Rect(80, 6, '#50a0ff').setXY(120, 120).setRot(-15).setBody('kinematic', {oneWay = true}).setDrot(20)
px.Rect(40, 40, nil).setLineColor('#ffd040').setXY(60, 200).setBody('static', {sensor = true})
px.Rect(10, 10, '#ffffff').setXY(200, 40).setHitBox(6, 6)
for i = 0, 39 do
    let x = math.random(20, 220)
    let y = math.random(-200, 60)
    if i % 2 == 0 then px.Circle(math.random(3, 7), '#40c0f0').setXY(x, y).setBody('dynamic', {bounce = 0.4})
    else px.Rect(math.random(6, 14), math.random(6, 14), '#e05080').setXY(x, y).setRot(i * 9).setBody('dynamic', {rotate = true})
    end
end
func update(dt)
    if px.frame() == FRAMES then px.quit() end
end
px.run(update)
"""
DRAW.append(('physics: a pile of turning boxes and balls, a turning oneWay kinematic platform, a sensor',
             phys(PILE.replace('FRAMES', '150')), [], 'crc'))
DRAW.append(('physics: the body outlines on the status layer (--overlay)',
             phys(PILE.replace('FRAMES', '150')), ['--overlay'], 'crc'))
# 29-physics: walks right onto the lift (frame 61 jumps), takes a coin, jumps again, throws a ball, flips the
# gravity twice (the crates go up and come down); a crate dropped by a click
DRAW.append(('example 29-physics', '29-physics', ['--frames', '240', '--buttons', ','.join(
    ['right'] * 60 + ['right+a'] + ['right'] * 40 + ['a'] + [''] * 20 + ['b'] + [''] * 30 + ['x'] + [''] * 40 + ['x']),
    '--mouse', ','.join([''] * 20 + ['300:60', '300:60+left'])], 'crc'))
# 31-quake-tower: drops a block a second (one turned, two off the base into the sea), glues one with a click,
# reaches level 2
DRAW.append(('example 31-quake-tower', '31-quake-tower', ['--frames', '700', '--buttons', ','.join(
    ([''] * 59 + ['a']) * 3 + [''] * 20 + ['up'] + [''] * 38 + ['a'] + ['left'] * 10 + [''] * 49 + ['a']
    + ['right'] * 10 + [''] * 49 + ['a'] + ([''] * 59 + ['a']) * 6),
    '--mouse', ','.join(['240:200'] * 400 + ['240:200+left'])], 'crc'))
WORKERS.append(('physics: the pile', {'config.sf': PHYS_CONF, 'main.sf': PILE.replace('FRAMES', '600')}))
# 2000 bodies, so that Box2D shares out its steps among the physics' workers (1, 3, 4 of them): the same
# frames and the same events (a sensor, a one-way lift, a turning bar, every body's onHit)
WORKERS.append(('physics: 2000 bodies', {'config.sf': PHYS_CONF.replace('240\nconst HEIGHT = 240', '480\nconst HEIGHT = 320'), 'main.sf': """import pixel as px
px.setGravity(0, 900)
math.randomSeed(7)
px.Rect(480, 10, '#606880').setXY(240, 315).setBody('static')
px.Rect(10, 320, '#606880').setXY(5, 160).setBody('static')
px.Rect(10, 320, '#606880').setXY(475, 160).setBody('static')
let inside = 0
let hits = 0
px.Rect(400, 30, nil).setXY(240, 100).setBody('static', {sensor = true, onHit = func(me, o) inside += 1 end,
    onLeave = func(me, o) inside -= 1 end})
let lift = px.Rect(200, 6, '#a0a0ff').setXY(140, 220).setBody('kinematic', {oneWay = true})
lift.shift({{time = 0.7, y = 160}, {time = 0.7, y = 220}}, px.INF)
px.Rect(160, 8, '#ff8040').setXY(340, 240).setBody('kinematic').setDrot(45)
for i = 0, 1999 do
    let b = i % 3 == 0 and px.Circle(2, '#40c0f0') or px.Rect(4, 4, '#f0d060')
    b.setXY(20 + (i % 75) * 6, 10 + math.floor(i / 75) * 6)
    b.setBody('dynamic', {rotate = true, bounce = (i % 5) / 10, onHit = func(me, o) hits += 1 end})
    b.setDx(math.random(-200, 200))
end
px.run(func(dt)
    if px.frame() % 50 == 0 then print('{px.frame()} {inside} {hits}') end
end)
"""}))


# objects that are pressed (규격 4.2): (name, files, options, want) where want is the printed lines, or check(rc, out,
# err) giving None when right
PRESS_LIB = """import pixel as px
class Tap(px.Rect)
    let name = ''
    func init(name, w, h, x, y)
        super.init(w, h, '#e0c060')
        self.name = name
        self.setXY(x, y)
    end
    func onTap(e)
        print('{px.frame()} tap {self.name} {e.id} {e.x},{e.y}')
    end
end
class Drag(px.Rect)
    let name = ''
    func init(name, w, h, x, y)
        super.init(w, h, '#60c0e0')
        self.name = name
        self.setXY(x, y)
    end
    func onTouch(e)
        print('{px.frame()} {e.phase} {self.name} {e.id} {e.x},{e.y} {e.dx},{e.dy} {e.inside}')
    end
end
class TapC(px.Circle)
    let name = ''
    func init(name, r, x, y)
        super.init(r, '#e0c060')
        self.name = name
        self.setXY(x, y)
    end
    func onTap(e)
        print('{px.frame()} tap {self.name} {e.id} {e.x},{e.y}')
    end
end
class GTap(px.Group)
    func onTap(e)
        print('{px.frame()} tap group {e.id} {e.x},{e.y}')
    end
end
class GDrag(px.Group)
    func onTouch(e)
        print('{px.frame()} {e.phase} group {e.id} {e.x},{e.y} {e.dx},{e.dy} {e.inside}')
    end
end
"""


def press(prog):
    return {'main.sf': PRESS_LIB + prog}


def clicks(*pts):
    return ','.join(f'{x}:{y}+click' for x, y in pts)


def press_grid(rc, out, err):
    """each click: the tap is the top one whose hitsPoint says yes (c over r), else none"""
    taps, hps = {}, {}
    for ln in out_lines(out):
        w = ln.split()
        if w[1] == 'tap':
            taps[w[0]] = w[2]
        elif w[1] == 'hp':
            hps[w[0]] = (w[2] == 'true', w[3] == 'true')
    if rc != 0 or not hps:
        return f'rc={rc} {err[:200]}'
    for f, (r, c) in hps.items():
        want = 'c' if c else 'r' if r else None
        if taps.get(f) != want:
            return f'frame {f}: tap {taps.get(f)}, hitsPoint r {r} c {c}'
    nr, nc = sum(r for r, c in hps.values()), sum(c for r, c in hps.values())
    return None if nr >= 10 and nc >= 10 and len(taps) == sum(r or c for r, c in hps.values()) else f'{nr} {nc} {len(taps)}'


def ends_on(frame, *lines):
    def check(rc, out, err):
        got = (rc, out_frame(out), out_lines(out))
        return None if got == (0, frame, list(lines)) else f'got {got} {err[:200]}'
    return check


def stops_with(text):
    return lambda rc, out, err: None if rc != 0 and text in err else f'rc={rc} {err[:300]!r}'


GRID = ','.join(f'{x}:{y}+click' for y in range(20, 151, 5) for x in range(30, 151, 4))

PRESSES = [
    ('the point is hitsPoint\'s: a box\'s left and top sides in, odd sizes, Circle(0), Circle(5)', press("""
Tap('box', 10, 6, 50, 40)
Tap('odd', 11, 11, 100, 100)
TapC('dot', 0, 30, 100)
TapC('round', 5, 130, 30)
"""), ['--frames', '16', '--mouse', clicks((45, 37), (54, 42), (55, 40), (44, 40), (50, 43), (50, 36), (95, 100),
                                           (105, 100), (94, 100), (106, 100), (30, 100), (31, 100), (135, 30),
                                           (136, 30), (134, 34), (134, 33))],
     ['1 tap box 0 45,37', '2 tap box 0 54,42', '7 tap odd 0 95,100', '8 tap odd 0 105,100', '11 tap dot 0 30,100',
      '13 tap round 0 135,30', '16 tap round 0 134,33']),
    ('presses go where hitsPoint says: a parent group, rotation, scale, flip, anchor, a wave, a hit box', press("""
let g = px.Group().setXY(70, 90).setRot(-20).setScaleX(1.5)
let r = Tap('r', 30, 9, 0, 0)
g.add(r)
r.setXY(10, -6).setRot(35).setScaleY(-2).setAnchor(0.2, 0.7)
r.wave({time = 0.5, x = 12, rot = 20}, math.HUGE)
let c = TapC('c', 6, 120, 40).setScaleX(-1.5)
c.setHitBox(16, 6, 2, 3)
px.run(func()
    if px.mousePressed('left') then
        print('{px.frame()} hp {r.hitsPoint(px.mouseX(), px.mouseY())} {c.hitsPoint(px.mouseX(), px.mouseY())}')
    end
end)
"""), ['--frames', str(GRID.count(',') + 1), '--mouse', GRID], press_grid),
    ('the top one gets it; one without onTap does not stop it; ui, the scene, bg; toFront', press("""
let low = Tap('low', 40, 40, 50, 50)
Tap('high', 20, 20, 55, 55)
px.Rect(40, 40, '#ffffff').setXY(50, 50)
Tap('bg', 40, 40, 120, 110).setLayer('bg')
Tap('scene', 20, 20, 115, 105)
Tap('ui', 10, 10, 120, 110).setLayer('ui')
px.run(func()
    if px.frame() == 8 then low.toFront() end
end)
"""), ['--frames', '9', '--mouse', clicks((35, 35), (50, 50), (64, 64), (65, 65), (102, 92), (106, 96), (118, 108))
       + ',,' + clicks((50, 50))],
     ['1 tap low 0 35,35', '2 tap high 0 50,50', '3 tap high 0 64,64', '4 tap low 0 65,65', '5 tap bg 0 102,92',
      '6 tap scene 0 106,96', '7 tap ui 0 118,108', '9 tap low 0 50,50']),
    ('a group gets the presses on its children (in groups in it too) that none of them takes; not on a hidden child, '
     'nor an empty group; a group keeps its press', press("""
let g = GTap().setXY(0, 0)
let plain = px.Rect(20, 20, '#ffffff')
let inner = Tap('inner', 10, 10, 0, 0)
let mid = px.Group()
let deep = px.Rect(10, 10, '#ffffff')
let shy = px.Rect(10, 10, '#ffffff')
g.add(plain, inner, mid, shy)
mid.add(deep)
plain.setXY(40, 40)
inner.setXY(80, 40)
mid.setXY(100, 100)
shy.setXY(40, 100).hide()
GTap().setXY(130, 130)
let gd = GDrag().setXY(0, 0)
let pad = px.Rect(10, 10, '#ffffff')
gd.add(pad)
pad.setXY(130, 40)
"""), ['--frames', '8', '--mouse', clicks((40, 40), (80, 40), (100, 100), (40, 100), (130, 130))
       + ',130:40+left,150:40+left,150:40'],
     ['1 tap group 0 40,40', '2 tap inner 0 80,40', '3 tap group 0 100,100', '6 begin group 0 130,40 0,0 true',
      '7 move group 0 150,40 20,0 false', '8 end group 0 150,40 0,0 false']),
    ('what is not seen gets nothing: hidden, alpha 0, scale 0, in a hidden group or one of alpha 0, removed; '
     'the effects do not count', press("""
Tap('under', 160, 20, 80, 20)
Tap('hidden', 10, 10, 20, 20).hide()
Tap('alpha0', 10, 10, 40, 20).setAlpha(0)
Tap('scale0', 10, 10, 60, 20).setScaleX(0)
let hg = px.Group().setXY(0, 0).hide()
let a = Tap('in a hidden group', 10, 10, 0, 0)
hg.add(a)
a.setXY(80, 20)
let ag = px.Group().setXY(0, 0).setAlpha(0)
let b = Tap('in a group of alpha 0', 10, 10, 0, 0)
ag.add(b)
b.setXY(100, 20)
Tap('removed', 10, 10, 120, 20).remove()
Tap('blinking', 10, 10, 140, 20).blink(2 / 60, math.HUGE)
Tap('flashing', 10, 10, 140, 60).flash('#ffffff', 2 / 60, math.HUGE)
"""), ['--frames', '9', '--mouse', clicks((20, 20), (40, 20), (60, 20), (80, 20), (100, 20), (120, 20), (140, 20),
                                          (140, 20), (140, 60))],
     ['1 tap under 0 20,20', '2 tap under 0 40,20', '3 tap under 0 60,20', '4 tap under 0 80,20',
      '5 tap under 0 100,20', '6 tap under 0 120,20', '7 tap blinking 0 140,20', '8 tap blinking 0 140,20',
      '9 tap flashing 0 140,60']),
    ('onTouch: begin, a move only when it moved, outside (inside false), end; a short click; a release that moved; '
     'onTouch then onTap; three changes in a frame', press("""
Drag('d', 20, 20, 50, 50)
class Both(Drag)
    func onTap(e)
        print('{px.frame()} tap {self.name} {e.id} {e.x},{e.y}')
    end
end
Both('both', 20, 20, 120, 120)
"""), ['--frames', '11', '--mouse', '50:50+left,50:50+left,55:52+left,70:52+left,70:52,50:50+click,45:45+left,46:47,'
       '120:120+click,50:50+left+click,'],
     ['1 begin d 0 50,50 0,0 true', '3 move d 0 55,52 5,2 true', '4 move d 0 70,52 15,0 false',
      '5 end d 0 70,52 0,0 false', '6 begin d 0 50,50 0,0 true', '6 end d 0 50,50 0,0 true',
      '7 begin d 0 45,45 0,0 true', '8 move d 0 46,47 1,2 true', '8 end d 0 46,47 0,0 true',
      '9 begin both 0 120,120 0,0 true', '9 tap both 0 120,120', '9 end both 0 120,120 0,0 true',
      '10 begin d 0 50,50 0,0 true', '10 end d 0 50,50 0,0 true', '10 begin d 0 50,50 0,0 true',
      '11 end d 0 50,50 0,0 true']),
    ('a kept press: one drawn over it later takes nothing; hidden: cancel; removed (then memory churned): nothing',
     press("""
let a = Drag('a', 20, 20, 30, 30)
let b = Drag('b', 20, 20, 100, 30)
let c = Drag('c', 20, 20, 30, 100)
px.run(func()
    if px.frame() == 2 then Tap('top', 30, 30, 30, 30) end
    if px.frame() == 3 then b.hide() end
    if px.frame() == 4 then
        c.remove()
        c = nil
        for i = 1, 200000 do let _t = {i, 'x{i}'} end
    end
end)
"""), ['--frames', '7', '--touch', '1@30:30+2@100:30+3@30:100,1@31:30+2@101:30+3@31:100,1@32:30+2@102:30+3@32:100,'
       '1@33:30+2@103:30+3@33:100,1@34:30+2@104:30+3@34:100,,'],
     ['1 begin a 1 30,30 0,0 true', '1 begin b 2 100,30 0,0 true', '1 begin c 3 30,100 0,0 true',
      '2 move a 1 31,30 1,0 true', '2 move b 2 101,30 1,0 true', '2 move c 3 31,100 1,0 true',
      '3 move a 1 32,30 1,0 true', '3 move b 2 102,30 1,0 true', '3 move c 3 32,100 1,0 true',
      '4 move a 1 33,30 1,0 true', '4 cancel b 2 103,30 0,0 false', '4 move c 3 33,100 1,0 true',
      '5 move a 1 34,30 1,0 true', '6 end a 1 34,30 0,0 true']),
    ('fingers: two on one object; the finger that is the mouse is sent once (its id); a finger while the mouse '
     'button is held; a lift and a real press in one frame', press("""
Drag('d', 40, 40, 80, 80)
"""), ['--frames', '9', '--mouse', ',,140:140+left,140:140+left,140:140+left,,,75:75+left,',
       '--touch', '1@70:70,1@70:70+2@90:90,1@70:70+2@90:90,,4@75:75,,5@70:70,,'],
     ['1 begin d 1 70,70 0,0 true', '2 begin d 2 90,90 0,0 true', '4 end d 1 70,70 0,0 true',
      '4 end d 2 90,90 0,0 true', '5 begin d 3 75,75 0,0 true', '6 end d 3 75,75 0,0 true',
      '7 begin d 4 70,70 0,0 true', '8 begin d 0 75,75 0,0 true', '8 end d 4 70,70 0,0 true',
      '9 end d 0 75,75 0,0 true']),
    ('scenes: a switch cancels a kept press once; during a transition the scenes and bg get none, ui does', press("""
class Two(px.Scene)
    func init()
        super.init()
        Drag('two', 20, 20, 30, 30)
    end
end
class Three(px.Scene)
    func init()
        super.init()
        Drag('three', 20, 20, 30, 30)
    end
end
Drag('one', 20, 20, 30, 30)
Drag('ui', 20, 20, 130, 130).setLayer('ui')
Tap('bg', 20, 20, 100, 30).setLayer('bg')
px.run(func()
    if px.frame() == 2 then px.goto(Two) end
    if px.frame() == 7 then px.goto(Three, 'fade', 3 / 60) end
end)
"""), ['--frames', '11', '--mouse', '30:30+left,31:30+left,32:30+left,32:30,30:30+click,30:30+left,30:30+left,'
       '30:30+left,' + clicks((100, 30), (100, 30), (100, 30)),
       '--touch', ',,,,,,,1@130:130,1@131:130,1@132:130,'],
     ['1 begin one 0 30,30 0,0 true', '2 move one 0 31,30 1,0 true', '3 cancel one 0 32,30 0,0 false',
      '5 begin two 0 30,30 0,0 true', '5 end two 0 30,30 0,0 true', '6 begin two 0 30,30 0,0 true',
      '8 cancel two 0 30,30 0,0 false', '8 begin ui 1 130,130 0,0 true', '9 move ui 1 131,130 1,0 true',
      '10 move ui 1 132,130 1,0 true', '11 tap bg 0 100,30', '11 end ui 1 132,130 0,0 true']),
    ('in the events: objects made go into the object\'s layer; removed in begin: no onTap; a hidden kept press is '
     'cancelled in the same frame', press("""
class Maker(Tap)
    func onTap(e)
        super.onTap(e)
        let n = Tap('made', 10, 10, e.x, e.y)
        print('{px.frame()} made in {n.getLayer()}')
    end
end
class Quitter(Drag)
    func onTouch(e)
        super.onTouch(e)
        if e.phase == 'begin' then self.remove() end
    end
    func onTap(e)
        print('onTap after its remove')
    end
end
Maker('m', 20, 20, 30, 30).setLayer('ui')
Quitter('q', 20, 20, 80, 30)
let victim = Drag('v', 20, 20, 130, 30)
class Hider(Tap)
    func onTap(e)
        super.onTap(e)
        victim.hide()
    end
end
Hider('h', 20, 20, 30, 80)
"""), ['--frames', '6', '--mouse', ',' + clicks((30, 80), (30, 30), (30, 30), (80, 30), (80, 30)),
       '--touch', '1@130:30,1@130:30,1@130:30,'],
     ['1 begin v 1 130,30 0,0 true', '2 tap h 0 30,80', '2 cancel v 1 130,30 0,0 false', '3 tap m 0 30,30',
      '3 made in ui', '4 tap made 0 30,30', '5 begin q 0 80,30 0,0 true']),
    ('what an onTap starts counts from the next frame (5.1): a shift, a timer', press("""
class Starter(Tap)
    func onTap(e)
        super.onTap(e)
        px.Circle(2, '#ff0000').setXY(5, 5).shift({time = 2 / 60, x = 15, onEnd = func(o) print('{px.frame()} shift end at {o.getX()}') end})
        self.addTimer(1 / 60, func() print('{px.frame()} timer') end)
    end
end
Starter('s', 20, 20, 30, 30)
"""), ['--frames', '4', '--mouse', clicks((30, 30))],
     ['1 tap s 0 30,30', '2 timer', '3 shift end at 15']),
    ('an error in onTap stops with its line', {'main.sf': """import pixel as px
class Bad(px.Circle)
    func onTap(e)
        print(e.nope)
    end
end
Bad(5, '#ffffff').setXY(10, 10)
"""}, ['--frames', '5', '--mouse', ',10:10+left'], stops_with("main.sf:4: key 'nope' not found in dict")),
    ('a screen with a button alone has something to call: it goes on until the press', press("""
class Quit(px.Rect)
    func onTap(e)
        print('{px.frame()} quit')
        px.quit()
    end
end
Quit(20, 20, '#ffffff').setXY(30, 30)
"""), ['--mouse', ',,' + clicks((30, 30))], ends_on(3, '3 quit')),
    ('a hidden one, or a function in a field (not a method), is nothing to call; the field is not called', press("""
class Field(px.Rect)
    let onTap = func(e) print('a field function') end
end
Field(20, 20, '#ffffff').setXY(30, 30)
Tap('hidden', 20, 20, 80, 80).hide()
"""), ['--mouse', clicks((30, 30), (80, 80))], ends_on(0)),
]
PRESSES += [
    ('a clip lets a press through where it lets the point show: elsewhere the one under it gets it', press("""
Tap('under', 100, 100, 80, 80)
let g = px.Group().setXY(80, 80).setClip(40, 20)
g.add(Tap('b', 60, 60, 0, 0))
"""), ['--frames', '7', '--mouse', clicks((60, 70), (99, 89), (100, 80), (59, 80), (80, 69), (80, 90), (80, 80))],
     ['1 tap b 0 60,70', '2 tap b 0 99,89', '3 tap under 0 100,80', '4 tap under 0 59,80', '5 tap under 0 80,69',
      '6 tap under 0 80,90', '7 tap b 0 80,80']),
    ('inside looks at the clip too; a press held goes on outside it', press("""
let g = px.Group().setXY(80, 80).setClip(40, 40)
g.add(Drag('d', 80, 20, 0, 0))
"""), ['--frames', '5', '--mouse', '70:80+left,105:80+left,95:80+left,110:80,'],
     ['1 begin d 0 70,80 0,0 true', '2 move d 0 105,80 35,0 false', '3 move d 0 95,80 -10,0 true',
      '4 move d 0 110,80 15,0 false', '4 end d 0 110,80 0,0 false']),
    ('a group with onTap and a clip, a clip in a clip, a clip turned 90 degrees (its points as drawn)', press("""
let g = GTap().setXY(40, 40).setClip(20, 20)
g.add(px.Rect(60, 60, '#ffffff'))
let o = px.Group().setXY(110, 40).setClip(30, 30)
let i = px.Group().setClip(10, 40)
o.add(i)
i.setX(10)
i.add(Tap('in', 50, 50, 0, 0))
let t = px.Group().setXY(80, 120).setRot(90).setClip(20, 10, 5, 0)
t.add(Tap('turned', 60, 60, 0, 0))
"""), ['--frames', '12', '--mouse', clicks((30, 30), (49, 49), (50, 40), (29, 40), (115, 30), (114, 30), (120, 30),
                                           (115, 24), (75, 115), (74, 115), (84, 134), (85, 134))],
     ['1 tap group 0 30,30', '2 tap group 0 49,49', '5 tap in 0 115,30', '7 tap in 0 120,30',
      '9 tap turned 0 75,115', '11 tap turned 0 84,134']),
]


# hit polygons (setHitPolygon, getHitParts): the box rule, where the bodies rest, the presses, the errors
POLY_BOX = """import pixel as px
let cfgs = {{11, 7, 0.5, 0.5, 1, 1}, {11, 7, 0, 0, 1, 1}, {10, 6, 1, 1, -1, 1}, {9, 8, 0.3, 0.8, 2, -1.5}, {5, 12, 0.5, 0.5, -3, -2}}
let bad = 0
let n = 0
for ci = 0, 4 do
    let c = cfgs[ci]
    let hw = c[0] / 2
    let hh = c[1] / 2
    let a = px.Rect(c[0], c[1]).setAnchor(c[2], c[3]).setScaleX(c[4]).setScaleY(c[5]).setXY(50, 40)
    let p = px.Rect(c[0], c[1]).setAnchor(c[2], c[3]).setScaleX(c[4]).setScaleY(c[5]).setXY(50, 40)
    p.setHitPolygon({{-hw, -hh}, {hw, -hh}, {hw, hh}, {-hw, hh}})
    let q = px.Rect(c[0], c[1]).setAnchor(c[2], c[3]).setScaleX(c[4]).setScaleY(c[5]).setXY(50, 40)
    q.setHitPolygon({{-hw, -hh}, {-hw, hh}, {hw, hh}, {hw, -hh}})
    for yi = 0, 160 do
        for xi = 0, 160 do
            let x = 10 + xi * 0.5
            let y = 0 + yi * 0.5
            n += 1
            let w = a.hitsPoint(x, y)
            if p.hitsPoint(x, y) ~= w or q.hitsPoint(x, y) ~= w then bad += 1 end
        end
    end
end
print(bad, n)
"""
POLY_REST = """import pixel as px
px.setGravity(0, 900)
px.Rect(240, 10).setXY(120, 235).setBody('static')           -- floor top at y = 230
let a = px.Rect(20, 20).setXY(30, 100).setHitPolygon({{-10, 10}, {10, 10}, {0, -10}})         -- a triangle
a.setBody('dynamic')
let b = px.Rect(20, 20).setXY(90, 100).setHitPolygon({{-10, 10}, {10, 10}, {10, -10}}).setScaleX(-2).setScaleY(2)
b.setBody('dynamic')
let c = px.Rect(20, 20).setXY(150, 100)
c.setBody('dynamic')
let e = px.Rect(20, 20).setXY(200, 100).setHitPolygon({{-5, 15}, {5, 15}, {5, -5}, {-5, -5}})
e.setBody('dynamic')
let f = px.Rect(20, 20).setXY(120, 100).setAnchor(0, 1).setHitPolygon({{-10, -10}, {10, -10}, {10, 10}, {-10, 10}})
f.setBody('dynamic')
px.run(func(dt)
    if px.frame() == 150 then
        print(a.getY() - 220, b.getY() - 210, c.getY() - 220, e.getY() - 215, f.getY() - 230, f.getRot(), f.isOnGround())
        px.quit()
    end
end)
"""
POLY_SWITCH = """import pixel as px
px.setGravity(0, 900)
px.Rect(240, 10).setXY(120, 235).setBody('static')
let a = px.Circle(10).setXY(40, 100)
a.setBody('dynamic')
let b = px.Rect(20, 20).setXY(100, 100)
b.setBody('dynamic')
let s = px.Rect(40, 40).setXY(170, 100).setHitPolygon({{-20, -20}, {20, 20}, {20.01, 19.99}})    -- a sliver: no shape
s.setBody('dynamic')
print(a.getHitParts(), b.getHitParts())
px.run(func(dt)
    if px.frame() == 30 then
        a.setHitPolygon({{-10, 10}, {10, 10}, {0, -10}})
        print(a.getHitParts())
    end
    if px.frame() == 60 then
        a.resetHitShape()
        b.setHitCircle(10)
        b.setHitPolygon({{-5, 15}, {5, 15}, {5, -5}, {-5, -5}})
        print(a.getHitParts(), b.getHitParts())
    end
    if px.frame() == 200 then
        print(a.getY() - 220, b.getY() - 215, s.getY() > 1000)
        px.quit()
    end
end)
"""


def check_poly_box(out):
    w = out_lines(out)[0].split()
    return None if w[0] == '0' and int(w[1]) == 5 * 161 * 161 else f'got {out_lines(out)}'


def check_poly_rest(out):
    w = out_lines(out)[0].split()
    ok = (len(w) == 7 and all(near(v, 0, 0.3) for v in w[:5]) and near(w[5], 0, 0.01) and w[6] == 'true')
    return None if ok else f'got {out_lines(out)}'


def check_poly_switch(out):
    ls = out_lines(out)
    ok = (len(ls) == 4 and ls[0] == 'nil nil' and ls[1] == '{{{-10, 10}, {10, 10}, {0, -10}}}'
          and ls[2] == 'nil {{{-5, 15}, {5, 15}, {5, -5}, {-5, -5}}}')
    if ok:
        w = ls[3].split()
        ok = len(w) == 3 and near(w[0], 0, 0.6) and near(w[1], 0, 0.3) and w[2] == 'true'
    return None if ok else f'got {ls}'


PHYSICS += [
    ('hit polygon: a polygon of a box\'s corners (either way round) is that box, as hitsPoint: anchors, flips, scales',
     phys(POLY_BOX), [], check_poly_box),
    ('hit polygon: where triangles, a flipped and scaled one, a low-hanging one and a body of an anchor rest',
     phys(POLY_REST), [], check_poly_rest),
    ('hit polygon: a body changes between circle, polygon and the object\'s own shape; a sliver has no shape; getHitParts',
     phys(POLY_SWITCH), [], check_poly_switch),
]
PRESSES.append(
    ('presses go where hitsPoint says with hit polygons: a triangle in a turned, flipped group and a wave, a quad on a circle',
     press("""
let g = px.Group().setXY(70, 90).setRot(-20).setScaleX(1.5)
let r = Tap('r', 60, 30, 0, 0)
g.add(r)
r.setHitPolygon({{-30, 15}, {30, 15}, {-30, -15}})
r.setXY(10, -6).setRot(35).setScaleY(-2).setAnchor(0.2, 0.7)
r.wave({time = 0.5, x = 12, rot = 20}, math.HUGE)
let c = TapC('c', 6, 120, 40).setScaleX(-1.5)
c.setHitPolygon({{-20, 12}, {22, -8}, {18, 22}, {-10, 25}})
px.run(func()
    if px.mousePressed('left') then
        print('{px.frame()} hp {r.hitsPoint(px.mouseX(), px.mouseY())} {c.hitsPoint(px.mouseX(), px.mouseY())}')
    end
end)
"""), ['--frames', str(GRID.count(',') + 1), '--mouse', GRID], press_grid))
DRAW.append(('hit polygon: the outlines on the status layer (--overlay): a hexagon body, a triangle, a flipped one in a turned group',
             phys("""import pixel as px
px.setGravity(0, 900)
px.Rect(240, 10, '#304050').setXY(120, 235).setBody('static')
let h = px.Polygon(20, 6, '#406080').setXY(60, 120)
h.setHitPolygon({{-20, 0}, {-10, -17}, {10, -17}, {20, 0}, {10, 17}, {-10, 17}})
h.setBody('static')
let t = px.Rect(40, 40, '#806040').setXY(160, 120)
t.setHitPolygon({{-20, 20}, {20, 20}, {0, -20}})
let g = px.Group().setXY(120, 190).setRot(25)
let k = px.Rect(40, 30, '#408060')
g.add(k)
k.setXY(0, 0).setScaleX(-1.5)
k.setHitPolygon({{-20, 15}, {20, 15}, {20, -5}, {0, -15}})
let m = px.Circle(10, '#ffffff').setXY(120, 20)
m.setHitPolygon({{-10, 10}, {10, 10}, {0, -10}})
m.setBody('dynamic')
print(h.hits(t), k.hits(t), m.hits(h))
"""), ['--overlay', '--frames', '60'], 'crc'))
POLY_AREA = ('argument 1 of Rect.setHitPolygon must be a polygon with an area (its points are on one line, '
             'or its edges cross)')
ERRORS += [(f'hit polygon: {e}', {'main.sf': f'import pixel as px\n{e}\n'}, f'main.sf:2: {m}') for e, m in [
    ("px.Rect(10, 10).setHitPolygon(5)",
     'argument 1 of Rect.setHitPolygon must be a list of 3 to 8 points like {x, y} (got 5)'),
    ("px.Rect(10, 10).setHitPolygon({{0, 0}, {5, 0}})", 'argument 1 of Rect.setHitPolygon must have 3 to 8 points (got 2)'),
    ("px.Rect(10, 10).setHitPolygon({})", 'argument 1 of Rect.setHitPolygon must have 3 to 8 points (got 0)'),
    ("px.Rect(10, 10).setHitPolygon({{0, 0}, {5, 0}, {5, 5}, {0, 5}, {-2, 3}, {-3, 2}, {-3, 1}, {-2, -1}, {-1, -2}})",
     'argument 1 of Rect.setHitPolygon must have 3 to 8 points (got 9)'),
    ("px.Rect(10, 10).setHitPolygon({{0, 0}, {5, 0}, 3})",
     'point 2 of Rect.setHitPolygon must be {x, y}, two numbers (got 3)'),
    ("px.Rect(10, 10).setHitPolygon({{0, 0}, {5, 0}, {5}})",
     'point 2 of Rect.setHitPolygon must be {x, y}, two numbers (got a list of 1)'),
    ("px.Rect(10, 10).setHitPolygon({{0, 0}, {5, 0}, {5, 'a'}})",
     "point 2 of Rect.setHitPolygon must be {x, y}, two numbers (got 'a')"),
    ("px.Rect(10, 10).setHitPolygon({{0, 0}, {5, 0}, {5, 0 / 0}})",
     'point 2 of Rect.setHitPolygon must be {x, y}, two numbers (got nan)'),
    ("px.Rect(10, 10).setHitPolygon({{0, 0}, {5, 0}, {1e12, 5}})",
     'point 2 of Rect.setHitPolygon must be within 1e9 of the center (got {1e+12, 5})'),
    ("px.Rect(10, 10).setHitPolygon({{0, 0}, {5, 5}, {10, 10}})", POLY_AREA),
    ("px.Rect(10, 10).setHitPolygon({{0, 0}, {10, 0}, {5, 0}})", POLY_AREA),
    ("px.Rect(10, 10).setHitPolygon({{0, 0}, {10, 10}, {10, 0}, {0, 10}})", POLY_AREA),
    ("px.Rect(10, 10).setHitPolygon({{0, 0}, {5, 0}, {5, 0}, {0, 5}})",
     'points 1 and 2 of Rect.setHitPolygon are the same point'),
    ("px.Rect(10, 10).setHitPolygon({{0, 0}, {10, 0}, {2, 2}, {0, 10}})",
     'argument 1 of Rect.setHitPolygon must be a convex polygon (point 2 turns the other way)'),
    ("px.Rect(10, 10).setHitPolygon({{0, 0}, {0, 10}, {2, 2}, {10, 0}})",
     'argument 1 of Rect.setHitPolygon must be a convex polygon (point 2 turns the other way)'),
    ("px.Rect(10, 10).setHitPolygon({{0, 0}, {10, 0}, {5, 0}, {5, 5}})",
     'argument 1 of Rect.setHitPolygon must be a convex polygon (it doubles back at point 1)'),
    ("px.Rect(10, 10).setHitPolygon({{0, -5}, {3, 4}, {-5, -1}, {5, -1}, {-3, 4}})",
     'argument 1 of Rect.setHitPolygon must be a convex polygon (it goes around more than once)'),
    ("px.Group().setHitPolygon({{0, 0}, {5, 0}, {5, 5}})", "field 'setHitPolygon' not found in Group obj"),
]]
ERRORS.append(('hit polygon: a corner more than once, the edges kept straight on, and getPoints\' list are fine',
               {'main.sf': """import pixel as px
let r = px.Rect(10, 10).setHitPolygon({{0, 0}, {5, 0}, {10, 0}, {10, 10}, {0, 10}})
r.setHitPolygon({{0, 0}, {0, 10}, {10, 10}, {10, 0}})
px.Polygon(10, 8).setHitPolygon(px.Polygon(10, 8).getPoints())
let z = nil
print(z + 1)
"""}, 'main.sf:6: cannot add nil and num'))


def run(files, opts, shot=None, env=None):
    d = make(files)
    cmd = [sys.executable, '-X', 'utf8', PIXEL, '--headless'] + opts + (['--shot', shot] if shot else [])
    t = time.perf_counter()
    r = subprocess.run(cmd + [os.path.join(d, 'main.sf')], capture_output=True, timeout=120,
                       env=None if env is None else dict(os.environ, **env))
    secs = time.perf_counter() - t
    shutil.rmtree(os.path.dirname(d) if isinstance(files, str) else d, ignore_errors=True)
    return (r.returncode, r.stdout.decode('utf-8', 'replace').replace('\r\n', '\n'),
            r.stderr.decode('utf-8', 'replace').replace('\r\n', '\n')), secs


def png_ok(path, w, h):
    """The PNG the host wrote: chunks with good CRCs, the IDAT inflating to h rows of w RGB points."""
    import struct
    b = open(path, 'rb').read()
    i, idat = 8, b''
    while i < len(b):
        n, t = struct.unpack('>I4s', b[i:i + 8])
        d = b[i + 8:i + 8 + n]
        if zlib.crc32(t + d) != struct.unpack('>I', b[i + 8 + n:i + 12 + n])[0]:
            return False
        if t == b'IDAT':
            idat += d
        i += 12 + n
    return len(zlib.decompress(idat)) == h * (w * 3 + 1)

def main(argv):
    expect = '--expect' in argv
    want = {}
    if os.path.exists(EXPECTED) and not expect:
        for line in open(EXPECTED, encoding='utf-8'):
            if '\t' in line:
                k, v = line.rstrip('\n').split('\t', 1)
                want[k] = v
    shots = argv[argv.index('--shots') + 1] if '--shots' in argv else None   # each picture, to look at
    if shots:
        os.makedirs(shots, exist_ok=True)
    got, ok, n = {}, 0, 0
    for k, (name, files, opts, _) in enumerate(DRAW):
        n += 1
        a, secs = run(files, opts, os.path.abspath(os.path.join(shots, f'{k:02}.png')) if shots else None)
        b, _ = run(files, opts)
        m = re.search(r'--- frame (\d+), (\d+x\d+), crc32 ([0-9a-f]{8}) ---', a[1])
        line = f'{m.group(1)} {m.group(2)} {m.group(3)} | ' if m else '<no frame line> | '
        line += ' / '.join(x for x in a[1].split('\n') if x and not x.startswith('---'))
        got[name] = line
        good = a == b and a[0] == 0 and m is not None and (expect or want.get(name) == line)
        if secs > 20:
            good = False
            print(f'  slow: {name} took {secs:.1f}s')
        ok += good
        if not good:
            print(f'FAIL {name}: {line}\n     want {want.get(name)}\n     stderr {a[2][:300]}' + (' (two runs differ)' if a != b else ''))
    for name, files, text in ERRORS:
        n += 1
        (rc, out, err), _ = run(files, [])
        good = rc != 0 and text in err
        ok += good
        if not good:
            print(f'FAIL {name}: rc={rc} stderr={err[:300]!r}\n     want ...{text}...')
    # ImageRegion, Image(sheet, n), Sprite: the same picture as the cut PNG (or not the same)
    for name, fa, fb, opts, same in SAME:
        n += 1
        (ra, _), (rb, _) = run(fa, opts), run(fb, opts)
        ca = re.search(r'crc32 ([0-9a-f]{8})', ra[1])
        cb = re.search(r'crc32 ([0-9a-f]{8})', rb[1])
        good = ra[0] == 0 and rb[0] == 0 and ca is not None and cb is not None and (ca.group(1) == cb.group(1)) == same
        ok += good
        if not good:
            print(f'FAIL {name}: {ra[0]} {ca and ca.group(1)} / {rb[0]} {cb and cb.group(1)} {rb[2][:200]}')
    # the drawing in bands: 1, 3 and 16 workers, every frame the same
    for name, files in WORKERS:
        n += 1
        outs = [run(files, ['--frames', '600', '--frame-hashes'], env={'SOFIA_PIXEL_THREADS': str(w)})[0]
                for w in (1, 3, 16)]
        good = outs[0][0] == 0 and outs[0][1].count('crc32') > 20 and outs[0] == outs[1] == outs[2]
        ok += good
        if not good:
            print(f'FAIL workers {name}: {[o[0] for o in outs]} {outs[0][2][:200]}' + ('' if outs[0] == outs[1] == outs[2]
                                                                                      else ' (the workers differ)'))
    # Stage 3 lighting: banded (1 & 16 workers) must match forced OOM fallback bit-for-bit, and the plain paths
    # (SOFIA_PIXEL_LIGHT_PLAIN) the fast ones; SOFIA_PIXEL_LIGHT_CHECK finds no pixel a span clip leaves out
    for name, files, opts in LIT_FALLBACK:
        n += 1
        a = run(files, opts, env={'SOFIA_PIXEL_THREADS': '1'})[0]
        b = run(files, opts, env={'SOFIA_PIXEL_THREADS': '16'})[0]
        c = run(files, opts, env={'SOFIA_PIXEL_FORCE_FALLBACK': '1'})[0]
        d = run(files, opts, env={'SOFIA_PIXEL_LIGHT_PLAIN': '1'})[0]
        e = run(files, opts, env={'SOFIA_PIXEL_LIGHT_CHECK': '1'})[0]
        good = (a[0] == 0 and a == b == c == d and e[0] == 0 and e[1] == a[1]
                and 'pixel light check: 0 pixel' in e[2])
        ok += good
        if not good:
            print(f'FAIL lit fallback {name}: rc={[a[0], b[0], c[0], d[0], e[0]]}\n  t1={a[1][:120]}\n'
                  f'  t16={b[1][:120]}\n  fb={c[1][:120]}\n  plain={d[1][:120]}\n  check={e[2][-200:]}')
    # anchors, clips and glyphs, read back point by point from the screenshot
    for kind, (name, prog, wantpt) in ([('anchor', c) for c in ANCHOR_POINTS] + [('clip', c) for c in CLIP_POINTS]
                                       + [('font', c) for c in FONT_POINTS]):
        n += 1
        shot = os.path.join(tempfile.mkdtemp(prefix='pxanc'), 'shot.png')
        (rc, out, err), _ = run({'main.sf': prog}, [], shot)
        good = rc == 0
        if good:
            pts = shot_points(shot)
            wrong = [(x, y) for y in range(160) for x in range(160)
                     if pts[y][x] != (0xffffff if wantpt(x, y) else BG)]
            good = not wrong
            if wrong:
                err = f'{len(wrong)} points wrong, the first {wrong[:6]}'
        ok += good
        if not good:
            print(f'FAIL {kind} points {name}: rc={rc} {err[:300]}')
    # PNG files of every kind through pixel.Image, read back point by point from the screenshot (규격 4.1)
    for name, data, wantpt in png_cases():
        n += 1
        w, h = struct.unpack('>II', data[16:24])
        x0, y0 = 50, 40                         # the picture's left top: its center at (x0 + w // 2, y0 + h // 2)
        shot = os.path.join(tempfile.mkdtemp(prefix='pxpng'), 'shot.png')
        (rc, out, err), _ = run({'a.png': data, 'main.sf': f"import pixel as px\n"
                                 f"px.Image('a.png').setX({x0 + w // 2}).setY({y0 + h // 2})\n"}, [], shot)
        good = rc == 0
        if good:
            pts = shot_points(shot)
            for y in range(h):
                for x in range(w):
                    v = wantpt(x, y)
                    if pts[y0 + y][x0 + x] != (BG if v is None else v):
                        good = False
            good = good and pts[y0 - 1][x0] == BG and pts[y0][x0 + w] == BG   # nothing around it
        ok += good
        if not good:
            print(f'FAIL PNG {name}: rc={rc} {err[:300]}')
    # the sound: --audio-out, the same bytes twice, and what is in it
    for name, prog, segments in AUDIO:
        n += 1
        outs = []
        for k in range(2):
            out = os.path.join(tempfile.mkdtemp(prefix='pxsnd'), 'out.wav')
            d = make(dict(SOUNDS, **{'main.sf': prog}))
            cmd = [sys.executable, '-X', 'utf8', PIXEL, '--headless', '--audio-out', out, os.path.join(d, 'main.sf')]
            r = subprocess.run(cmd, capture_output=True, timeout=120)
            shutil.rmtree(d, ignore_errors=True)
            outs.append(open(out, 'rb').read() if r.returncode == 0 and os.path.exists(out) else None)
        bad = 'it did not run' if outs[0] is None else 'two runs differ' if outs[0] != outs[1] else check_audio(out, segments)
        ok += bad is None
        if bad is not None:
            print(f'FAIL sound {name}: {bad}')
    # the input scripts: a wrong part stops before the first frame
    for opts, text in SCRIPT_ERRORS:
        n += 1
        (rc, out, err), _ = run({'main.sf': 'import pixel as px\n'}, opts)
        good = rc == 2 and text in err
        ok += good
        if not good:
            print(f'FAIL {opts}: rc={rc} stderr={err[:300]!r}\n     want ...{text}...')
    # the physics: worked-out numbers and bounds (규격 5.5)
    for name, files, opts, check in PHYSICS:
        n += 1
        (rc, out, err), _ = run(files, opts)
        bad = f'rc={rc} {err[:300]}' if rc != 0 else check(out)
        ok += bad is None
        if bad is not None:
            print(f'FAIL physics {name}: {bad}')
    # objects that are pressed (규격 4.2)
    for name, files, opts, want in PRESSES:
        n += 1
        (rc, out, err), _ = run(files, opts)
        bad = want(rc, out, err) if callable(want) else (
            None if rc == 0 and out_lines(out) == want else f'rc={rc} {out_lines(out)} {err[:300]}')
        ok += bad is None
        if bad is not None:
            print(f'FAIL press {name}: {bad}')
    # the widgets of example 39 (lib/ui)
    for name, files, opts, want in WIDGETS:
        n += 1
        (rc, out, err), _ = run(files, opts)
        bad = None if rc == 0 and out_lines(out) == want else f'rc={rc} {out_lines(out)} {err[:300]}'
        ok += bad is None
        if bad is not None:
            print(f'FAIL widget {name}: {bad}')
    # the fonts' values (규격 6.5)
    for name, files, want in FONT_LINES:
        n += 1
        (rc, out, err), _ = run(files, [])
        bad = None if rc == 0 and out_lines(out) == want else f'rc={rc} {out_lines(out)} {err[:300]}'
        ok += bad is None
        if bad is not None:
            print(f'FAIL font lines {name}: {bad}')
    # the screenshot
    n += 1
    shot = os.path.join(tempfile.mkdtemp(prefix='pxshot'), 'shot.png')
    (rc, out, err), _ = run(DRAW[0][1], ['--frames', '1'], shot)
    good = rc == 0 and os.path.exists(shot) and png_ok(shot, 160, 160)
    ok += good
    if not good:
        print(f'FAIL --shot: rc={rc} {err[:200]}')
    if expect:
        with open(EXPECTED, 'w', encoding='utf-8', newline='\n') as f:
            for k, v in got.items():
                f.write(f'{k}\t{v}\n')
        print(f'wrote {EXPECTED}')
    print(f'pixel 호스트 시험: {ok}/{n} 통과 (그리기 {len(DRAW)}개는 두 번씩 돌려 같음, 오류 {len(ERRORS)}개, '
          f'같은 그림 {len(SAME)}개, 기준점의 점 {len(ANCHOR_POINTS)}개, 클립의 점 {len(CLIP_POINTS)}개, 글꼴의 점 {len(FONT_POINTS)}개, 글꼴의 값 {len(FONT_LINES)}개, 작업자 수 {len(WORKERS)}개, PNG 읽기 {len(png_cases())}개, 소리 {len(AUDIO)}개, 물리 {len(PHYSICS)}개, 누르기 {len(PRESSES)}개, 위젯 {len(WIDGETS)}개, 입력 스크립트 오류 {len(SCRIPT_ERRORS)}개, 화면 PNG 1개)')
    return 0 if ok == n else 1


if __name__ == '__main__':
    if hasattr(sys.stdout, 'reconfigure'):
        sys.stdout.reconfigure(encoding='utf-8')
    sys.exit(main(sys.argv[1:]))
