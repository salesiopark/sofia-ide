"""Makes px_galmuri.c, the built-in font 'galmuri' of pixel.Text (규격.md 6.5), from Galmuri11.bdf.

    python make_galmuri.py Galmuri11.bdf ../px_galmuri.c

Galmuri11.bdf comes with Galmuri 2.40.3 (https://github.com/quiple/galmuri, the npm package galmuri@2.40.3,
dist/Galmuri11.bdf). Galmuri is Copyright (c) 2019-2025 Lee Minseo and licensed under the SIL Open Font License
1.1 (Galmuri-OFL.txt here); it has no Reserved Font Name. px_galmuri.c is a Modified Version under the same
license: the glyphs of Galmuri11 without the CJK ideographs (Hanja) and the private use area, in pixel's own
format.

The format (px_font.h PxBitmapData): runs of code points (the first, how many, its first glyph); for each glyph a class number into a table of
metrics (w, h, x, y, adv: y down from the top of the line, the baseline 12 points down); its points one after
another, w x h bits row by row, from the top bit of 32-bit words; where every 32nd glyph's bits start.

The line: Galmuri11.ttf has 1200 units per em, hhea ascender 1200 and descender -200, so at its size 12 the
baseline is 12 points from the top of the line and the line is 14 points (the BDF's FONT_ASCENT 14 and
FONT_DESCENT 2 are the win metrics with the line gap). pixel lays a font file out by hhea the same way, so
Text.setFont('Galmuri11.ttf', 12) draws what 'galmuri' draws.
"""
import sys

SIZE, ASCENT, LINE = 12, 12, 14
STEP = 32


def parse(path):
    """{code point: (w, h, xoff, yoff, adv, rows)} of a BDF file"""
    glyphs = {}
    with open(path, encoding='utf-8') as f:
        lines = f.read().split('\n')
    i = 0
    while i < len(lines):
        if lines[i].startswith('STARTCHAR'):
            fields = {}
            i += 1
            while not lines[i].startswith('BITMAP'):
                k, _, v = lines[i].partition(' ')
                fields[k] = v
                i += 1
            i += 1
            rows = []
            while not lines[i].startswith('ENDCHAR'):
                rows.append(lines[i].strip())
                i += 1
            cp = int(fields['ENCODING'].split()[0])
            w, h, xo, yo = map(int, fields['BBX'].split())
            adv = int(fields['DWIDTH'].split()[0])
            if cp >= 0:
                glyphs[cp] = (w, h, xo, yo, adv, rows)
        i += 1
    return glyphs


def kept(cp):
    """not the CJK ideographs (Hanja), the private use area, or the control characters"""
    return not (cp < 32 or 0x7F <= cp < 0xA0 or 0x3400 <= cp <= 0x4DBF or 0x4E00 <= cp <= 0x9FFF
                or 0xF900 <= cp <= 0xFAFF or 0xE000 <= cp <= 0xF8FF or cp > 0xFFFF)


def main(src, dst):
    glyphs = parse(src)
    cps = sorted(cp for cp in glyphs if kept(cp))
    for need in list(range(32, 127)) + list(range(0xAC00, 0xD7A4)) + [0xFFFD]:
        if need not in glyphs:
            sys.exit(f'make_galmuri: {src} has no U+{need:04X}')
    ranges = []
    for n, cp in enumerate(cps):
        if ranges and ranges[-1][0] + ranges[-1][1] == cp:
            ranges[-1][1] += 1
        else:
            ranges.append([cp, 1, n])
    classes, cls, bits, starts = {}, [], [], []
    maxw = maxh = 0
    for n, cp in enumerate(cps):
        w, h, xo, yo, adv, rows = glyphs[cp]
        m = (w, h, xo, ASCENT - (yo + h), adv)
        if any(not -128 <= v <= 127 for v in m):
            sys.exit(f'make_galmuri: U+{cp:04X} has metrics {m}')
        cls.append(classes.setdefault(m, len(classes)))
        maxw, maxh = max(maxw, w), max(maxh, h)
        if n % STEP == 0:
            starts.append(len(bits))
        if len(rows) != h:
            sys.exit(f'make_galmuri: U+{cp:04X} has {len(rows)} rows, not {h}')
        for r in rows:
            v = int(r, 16) if r else 0
            nb = len(r) * 4
            bits.extend((v >> (nb - 1 - x)) & 1 for x in range(w))
    words = []
    for k in range(0, len(bits), 32):
        chunk = bits[k:k + 32] + [0] * (32 - len(bits[k:k + 32]))
        v = 0
        for b in chunk:
            v = v << 1 | b
        words.append(v)
    missing = cps.index(0xFFFD)
    nl = chr(10)

    def table(items, per, fmt):
        out = []
        for k in range(0, len(items), per):
            out.append('    ' + ', '.join(fmt(x) for x in items[k:k + per]) + ',')
        return nl.join(out)

    text = [
        '/* px_galmuri.c: the built-in font \'galmuri\' of pixel.Text (규격.md 6.5): made by fonts/make_galmuri.py from',
        '   Galmuri11.bdf of Galmuri 2.40.3 (https://github.com/quiple/galmuri). Do not edit; make it again.',
        '',
        '   Galmuri: Copyright (c) 2019-2025 Lee Minseo (quiple@quiple.dev). This Font Software is licensed under the',
        '   SIL Open Font License, Version 1.1 (fonts/Galmuri-OFL.txt, with the license text). This file is a Modified',
        '   Version of it under the same license: the glyphs of Galmuri11 without the CJK ideographs and the private use',
        f'   area ({len(cps)} glyphs, {len(ranges)} runs of code points), in the format of px_font.h. */',
        '#include "px_font.h"',
        '',
        f'static const uint32_t RANGES[{len(ranges)}][3] = {{',
        table(ranges, 5, lambda r: f'{{0x{r[0]:04X}, {r[1]}, {r[2]}}}'),
        '};',
        '',
        f'static const int8_t METRICS[{len(classes)}][5] = {{',
        table(sorted(classes, key=classes.get), 6, lambda m: '{' + ', '.join(str(v) for v in m) + '}'),
        '};',
        '',
        f'static const uint16_t CLASS[{len(cls)}] = {{',
        table(cls, 20, str),
        '};',
        '',
        f'static const uint32_t STARTS[{len(starts)}] = {{',
        table(starts, 12, str),
        '};',
        '',
        f'static const uint32_t BITS[{len(words)}] = {{',
        table(words, 10, lambda v: f'0x{v:08X}'),
        '};',
        '',
        'const PxBitmapData px_galmuri = {',
        f'    {SIZE}, {ASCENT}, {LINE}, {maxw}, {maxh}, {len(ranges)}, RANGES, CLASS, METRICS, STARTS, {STEP}, BITS, {missing}}};',
        '',
    ]
    tmp = dst + '.tmp'
    with open(tmp, 'w', encoding='utf-8', newline='') as f:
        f.write(nl.join(text))
    import os
    os.replace(tmp, dst)
    print(f'{dst}: {len(cps)} glyphs, {len(ranges)} runs, {len(classes)} metrics, {len(words) * 4} bytes of points, '
          f'largest {maxw} x {maxh}')


if __name__ == '__main__':
    if len(sys.argv) != 3:
        sys.exit(__doc__)
    main(sys.argv[1], sys.argv[2])
