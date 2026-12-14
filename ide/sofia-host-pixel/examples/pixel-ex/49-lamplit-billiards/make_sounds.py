"""49-lamplit-billiards의 효과음 9개를 합성해 이 폴더에 WAV(48kHz 모노 16비트 PCM)로 쓴다.
다시 만들 때만 돌린다:

    python make_sounds.py

모두 이 예제를 위해 새로 합성한 소리다. 난수는 씨앗을 고정해 매번 같은 파일이 나온다.
- clack_soft / clack_mid / clack_hard.wav: 공끼리 부딪히는 딱 소리(세기 셋. 셀수록 밝고 길다)
- cushion_soft / cushion.wav: 고무 쿠션에 맞는 둔한 소리
- cue.wav: 큐 끝(가죽 팁)이 큐볼을 치는 소리
- pocket.wav: 공이 가죽 포켓에 떨어져 구르다 멈추는 소리
- bead.wav: 점수 주판 알이 놋쇠 줄을 미끄러져 가서 탁 닿는 소리(주판 알의 shift 0.45초에 맞췄다)
- rack.wav: 공을 삼각 틀에 모아 놓는 달그락 소리
"""
import math
import os
import random
import struct
import wave

HERE = os.path.dirname(os.path.abspath(__file__))
SR = 48000


def write_wav(name, samples, peak):
    """가장 큰 값이 peak가 되게 맞추고, 끝 5ms를 줄여 끊기는 딸깍 소리를 없앤 뒤 쓴다"""
    m = max(1e-9, max(abs(s) for s in samples))
    k = peak / m
    fade = int(SR * 0.005)
    samples = [s * min(1.0, (len(samples) - i) / fade) for i, s in enumerate(samples)]
    with wave.open(os.path.join(HERE, name), 'wb') as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(SR)
        wf.writeframes(b''.join(struct.pack('<h', int(max(-1.0, min(1.0, s * k)) * 32767)) for s in samples))
    print(name, f'{len(samples) / SR:.2f}s')


def blank(secs):
    return [0.0] * int(SR * secs)


def add(buf, at, part, gain=1.0):
    i0 = int(at * SR)
    for i, s in enumerate(part):
        if i0 + i < len(buf):
            buf[i0 + i] += s * gain


def modes(secs, parts, seed=0, noise=0.0, noise_decay=300.0, fade_in=0.0004):
    """감쇠하는 사인 여럿(주파수, 크기, 초당 감쇠) + 처음의 잡음 한 번"""
    rng = random.Random(seed)
    out = []
    for i in range(int(SR * secs)):
        t = i / SR
        s = sum(a * math.exp(-t * d) * math.sin(2 * math.pi * f * t) for f, a, d in parts)
        if noise:
            s += noise * (rng.random() * 2 - 1) * math.exp(-t * noise_decay)
        if t < fade_in:
            s *= t / fade_in
        out.append(s)
    return out


def lowpass(samples, a):
    out, y = [], 0.0
    for s in samples:
        y += a * (s - y)
        out.append(y)
    return out


def clack(level, seed):
    """페놀 수지 공끼리: 아주 짧고 밝은 딱. level 0~1"""
    ring = 70 - 30 * level            # 셀수록 오래 울린다
    parts = [(2950, 1.0, ring), (4420, 0.7, ring * 1.3), (6610, 0.45 + 0.3 * level, ring * 1.6),
             (8150, 0.25 * level, ring * 2.0)]
    return modes(0.14, parts, seed, noise=0.6 + 0.8 * level, noise_decay=900)


def thump(secs, f0, f1, decay, seed, noise=0.5):
    """고무·가죽의 둔한 소리: 낮아지는 사인 + 걸러 낸 잡음"""
    rng = random.Random(seed)
    out, ph, lp = [], 0.0, 0.0
    for i in range(int(SR * secs)):
        t = i / SR
        f = f1 + (f0 - f1) * math.exp(-t * 35)
        ph += 2 * math.pi * f / SR
        lp += 0.08 * ((rng.random() * 2 - 1) - lp)
        s = math.exp(-t * decay) * math.sin(ph) + noise * lp * math.exp(-t * decay * 1.8)
        if t < 0.0008:
            s *= t / 0.0008
        out.append(s)
    return out


def make_clacks():
    write_wav('clack_soft.wav', clack(0.0, 1), 0.55)
    write_wav('clack_mid.wav', clack(0.5, 2), 0.8)
    write_wav('clack_hard.wav', clack(1.0, 3), 0.98)


def make_cushions():
    hard = thump(0.2, 210, 95, 26, 4, noise=0.7)
    add(hard, 0.0, clack(0.2, 5), 0.18)          # 천을 씌운 고무라 공의 딱 소리가 조금 묻어난다
    write_wav('cushion.wav', hard, 0.85)
    write_wav('cushion_soft.wav', thump(0.15, 170, 90, 34, 6, noise=0.5), 0.5)


def make_cue():
    tok = modes(0.11, [(1150, 1.0, 75), (2380, 0.55, 95), (330, 0.35, 40)], 7, noise=0.5, noise_decay=500)
    add(tok, 0.0, clack(0.3, 8), 0.25)
    write_wav('cue.wav', lowpass(tok, 0.55), 0.85)


def make_pocket():
    buf = blank(0.45)
    add(buf, 0.0, clack(0.1, 9), 0.3)                         # 포켓 입구의 테를 스친다
    add(buf, 0.03, thump(0.25, 150, 70, 18, 10, noise=0.9))    # 가죽 바닥에 떨어진다
    add(buf, 0.15, thump(0.15, 140, 80, 30, 11, noise=0.8), 0.45)
    add(buf, 0.23, thump(0.12, 130, 80, 40, 12, noise=0.8), 0.22)
    write_wav('pocket.wav', buf, 0.9)


def make_bead():
    rng = random.Random(13)
    buf = blank(0.56)
    lp, bp = 0.0, 0.0
    for i in range(int(SR * 0.4)):                            # 놋쇠 줄을 미끄러지는 사각 소리
        t = i / SR
        env = math.sin(math.pi * t / 0.4) ** 2
        lp += 0.35 * ((rng.random() * 2 - 1) - lp)
        bp += 0.05 * (lp - bp)
        buf[i] += 0.18 * env * (lp - bp)
    click = modes(0.1, [(1650, 1.0, 90), (2730, 0.6, 120), (4100, 0.3, 160)], 14, noise=0.4, noise_decay=700)
    add(buf, 0.42, click)                                     # 앞 알에 탁
    add(buf, 0.455, click, 0.3)                               # 살짝 되튄다
    write_wav('bead.wav', buf, 0.8)


def make_rack():
    rng = random.Random(15)
    buf = blank(0.8)
    t = 0.0
    k = 0
    while t < 0.55:
        add(buf, t, clack(rng.random() * 0.4, 100 + k), 0.25 + rng.random() * 0.35)
        k += 1
        t += 0.015 + rng.random() * 0.06 * (1 - t / 0.6)
    add(buf, 0.6, modes(0.18, [(210, 1.0, 22), (430, 0.5, 30), (980, 0.25, 50)], 16, noise=0.3), 0.8)  # 나무 틀
    write_wav('rack.wav', buf, 0.75)


if __name__ == '__main__':
    make_clacks()
    make_cushions()
    make_cue()
    make_pocket()
    make_bead()
    make_rack()
