"""49-lamplit-billiards의 공 시트 balls.png(240x240)를 만들어 이 폴더에 쓴다. 다시 만들 때만 돌린다:

    python make_sheet.py

15x15 프레임이 한 줄에 16개, 공 종류마다 한 줄(16줄). 위에서 내려다본 공의 색만 그린다(빛과 그림자는
pixel의 조명이 setDome·setSpecular로 입힌다).

- 줄 0: 큐볼(상아색 바탕, 빨간 점 한 쌍)
- 줄 1~7: 단색 1~7번(색 바탕, 상아색 번호 원 한 쌍, 원 가운데 작은 짙은 점)
- 줄 8: 8번(검정 바탕)
- 줄 9~15: 줄무늬 9~15번(상아색 바탕, 1~7번 색의 띠)

프레임 k(0~15)는 무늬의 축(번호 원의 가운데, 또는 줄무늬 띠의 축)이 화면 앞쪽에서 오른쪽(+x)으로
6k도 기운 모습이다. 축이 가리키는 방향은 프로그램이 스프라이트를 setRot으로 돌려 맞춘다. 번호 원과
띠는 공의 맞은편에도 있어(축의 양쪽이 같다) 0~90도만 그리면 된다. 점 하나를 4x4로 나누어 평균한다.
"""
import math
import os
import struct
import zlib

HERE = os.path.dirname(os.path.abspath(__file__))
F = 15                  # 프레임 크기(px.Circle(7)과 같은 15x15)
N = 16                  # 기울기 단계: 0, 6, ..., 90도
R = 7.5                 # 공의 바깥 끝(Circle(7)의 판정 원 반지름)

PAL = ['#f2c230', '#2a5bd0', '#d2362e', '#5e2c8c', '#f07818', '#1f8f4e', '#7c2226']   # main.sf의 PAL과 같다
IVORY = '#f1ece0'
SPOT = '#f4f0e4'
INK = '#2a2420'
CUE = '#f6f3ea'
CUE_DOT = '#d23a3a'
BLACK = '#151515'


def rgb(h):
    v = int(h[1:], 16)
    return (v >> 16, (v >> 8) & 255, v & 255)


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


def spot_ball(base, spot, spot_deg, ink=None, ink_deg=0.0):
    """번호 원(또는 큐볼의 점)이 축의 양쪽에 있는 공"""
    cs, ci = math.cos(math.radians(spot_deg)), math.cos(math.radians(ink_deg))

    def look(p, a):
        d = abs(p[0] * a[0] + p[1] * a[1] + p[2] * a[2])
        if ink is not None and d > ci:
            return ink
        return spot if d > cs else base
    return look


def stripe_ball(base, band, half_deg):
    """축에 수직인 띠(적도 둘레)가 있는 공"""
    sh = math.sin(math.radians(half_deg))

    def look(p, a):
        return band if abs(p[0] * a[0] + p[1] * a[1] + p[2] * a[2]) < sh else base
    return look


def kinds():
    out = [spot_ball(rgb(CUE), rgb(CUE_DOT), 17)]
    for c in PAL:
        out.append(spot_ball(rgb(c), rgb(SPOT), 27, rgb(INK), 9))
    out.append(spot_ball(rgb(BLACK), rgb(SPOT), 27, rgb(INK), 9))
    for c in PAL:
        out.append(stripe_ball(rgb(IVORY), rgb(c), 30))
    return out


def main():
    w = h = F * N
    pix = [(0, 0, 0, 0)] * (w * h)
    c = (F - 1) / 2
    sub = 4
    for row, look in enumerate(kinds()):
        for k in range(N):
            t = math.radians(k * 90 / (N - 1))
            axis = (math.sin(t), 0.0, -math.cos(t))           # z는 화면 안쪽: 앞쪽(보이는 쪽)이 -z
            for py in range(F):
                for px in range(F):
                    if (px - c) ** 2 + (py - c) ** 2 > 56.25:   # Circle(7)이 그리는 점만
                        continue
                    acc = [0, 0, 0]
                    for sy in range(sub):
                        for sx in range(sub):
                            u = (px - c + (sx + 0.5) / sub - 0.5) / R
                            v = (py - c + (sy + 0.5) / sub - 0.5) / R
                            q = u * u + v * v
                            if q > 0.998:                       # 가장자리 칸의 바깥 조각은 테두리로 당긴다
                                s = math.sqrt(0.998 / q)
                                u, v, q = u * s, v * s, 0.998
                            col = look((u, v, -math.sqrt(1 - q)), axis)
                            for i in range(3):
                                acc[i] += col[i]
                    n = sub * sub
                    pix[(row * F + py) * w + k * F + px] = (round(acc[0] / n), round(acc[1] / n),
                                                            round(acc[2] / n), 255)
    write_png('balls.png', w, h, pix)


if __name__ == '__main__':
    main()
