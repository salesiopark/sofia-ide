"""59-core-breaker: 절차적 효과음 WAV 생성기 (stdlib only)"""
import math
import os
import random
import struct
import wave

SR = 22050
OUT_DIR = os.path.dirname(os.path.abspath(__file__))


def write_wav(name, samples):
    path = os.path.join(OUT_DIR, name)
    with wave.open(path, 'wb') as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(SR)
        buf = bytearray(len(samples) * 2)
        for i, s in enumerate(samples):
            v = max(-1.0, min(1.0, s))
            struct.pack_into('<h', buf, i * 2, int(v * 32767))
        wf.writeframes(buf)


def gen_cannon():
    rng = random.Random(101)
    n = int(SR * 0.14)
    out = []
    for i in range(n):
        t = i / SR
        f = 185 * math.exp(-t * 18) + 48
        thump = math.sin(2 * math.pi * f * t) * math.exp(-t * 20)
        noise = (rng.random() * 2 - 1) * math.exp(-t * 36) * 0.45
        out.append((thump * 0.72 + noise) * 0.75)
    write_wav('cannon.wav', out)


def gen_rocket():
    # 점화 순간의 저음과 짧게 퍼지는 배기음
    rng = random.Random(5901)
    out = []
    hiss = 0.0
    for i in range(int(SR * 0.34)):
        t = i / SR
        burst = math.sin(math.tau * (66 * t + 3.1 * (1 - math.exp(-40 * t))))
        hiss = hiss * 0.65 + rng.uniform(-1, 1) * 0.35
        env = (1 - math.exp(-95 * t)) * math.exp(-9 * t)
        out.append(0.56 * burst * math.exp(-22 * t) + hiss * env * 1.25)
    write_wav('rocket.wav', out)


def gen_punch():
    # 철권이 부딪힐 때의 둔탁한 충격과 금속 울림
    rng = random.Random(5902)
    out = []
    for i in range(int(SR * 0.24)):
        t = i / SR
        thud = math.sin(math.tau * (54 * t + 2.3 * (1 - math.exp(-80 * t))))
        ring = math.sin(math.tau * 421 * t) + math.sin(math.tau * 982 * t)
        crack = rng.uniform(-1, 1) * math.exp(-78 * t)
        out.append((0.68 * thud + 0.10 * ring) * math.exp(-19 * t) + 0.4 * crack)
    write_wav('punch.wav', out)


def gen_collapse():
    # 바닥판이 부딪히는 저음과 시간차를 두고 뒤따르는 콘크리트 부스러기
    rng = random.Random(5903)
    out = []
    rumble = 0.0
    for i in range(int(SR * 0.84)):
        t = i / SR
        rumble = rumble * 0.965 + rng.uniform(-1, 1) * 0.035
        body = math.sin(math.tau * (39 * t + 2 * (1 - math.exp(-25 * t))))
        fall = (body * 0.49 * math.exp(-10 * t) + rumble * 2.4 * math.exp(-3.8 * t))
        grit = sum(math.exp(-47 * (t - s)) for s in (0, .056, .13, .24, .31, .48) if t >= s)
        fall += rng.uniform(-1, 1) * 0.28 * grit * math.exp(-3 * t)
        out.append(fall * min(1, t * 180, (0.84 - t) * 12))
    write_wav('collapse.wav', out)


def gen_boom():
    rng = random.Random(202)
    n = int(SR * 0.36)
    out = []
    lp = 0.0
    for i in range(n):
        t = i / SR
        raw = rng.random() * 2 - 1
        lp = lp * 0.84 + raw * 0.16
        sub = math.sin(2 * math.pi * (95 * math.exp(-t * 7) + 32) * t)
        env = math.exp(-t * 8.5)
        out.append((sub * 0.65 + lp * 1.15) * env * 0.85)
    write_wav('boom.wav', out)


def gen_brick():
    rng = random.Random(303)
    n = int(SR * 0.11)
    out = []
    for i in range(n):
        t = i / SR
        cr = (rng.random() * 2 - 1) * math.exp(-t * 38)
        knock = math.sin(2 * math.pi * (310 * math.exp(-t * 14)) * t) * math.exp(-t * 28)
        out.append((cr * 0.55 + knock * 0.55) * 0.65)
    write_wav('brick.wav', out)


def gen_glass():
    rng = random.Random(404)
    n = int(SR * 0.14)
    out = []
    for i in range(n):
        t = i / SR
        env = math.exp(-t * 26)
        chim = (
            math.sin(2 * math.pi * 2450 * t) * 0.4
            + math.sin(2 * math.pi * 3680 * t) * 0.35
            + (rng.random() * 2 - 1) * 0.35
        )
        out.append(chim * env * 0.52)
    write_wav('glass.wav', out)


def gen_rail():
    rng = random.Random(505)
    n = int(SR * 0.19)
    out = []
    for i in range(n):
        t = i / SR
        f = 1650 * math.exp(-t * 15) + 180
        zap = math.sin(2 * math.pi * f * t) * 0.55 + math.sin(2 * math.pi * f * 2.01 * t) * 0.25
        crack = (rng.random() * 2 - 1) * math.exp(-t * 45) * 0.4
        out.append((zap * math.exp(-t * 14) + crack) * 0.65)
    write_wav('rail.wav', out)


def gen_saw():
    n = int(SR * 0.11)
    out = []
    for i in range(n):
        t = i / SR
        f = 620 + 240 * math.sin(2 * math.pi * 28 * t)
        s = (2 * ((f * t) % 1.0) - 1) * 0.45 + math.sin(2 * math.pi * f * 1.5 * t) * 0.35
        out.append(s * math.exp(-t * 22) * 0.52)
    write_wav('saw.wav', out)


def gen_dash():
    rng = random.Random(606)
    n = int(SR * 0.12)
    out = []
    lp = 0.0
    for i in range(n):
        t = i / SR
        lp = lp * 0.65 + (rng.random() * 2 - 1) * 0.35
        whoosh = math.sin(2 * math.pi * (420 * math.exp(-t * 16) + 140) * t) * 0.35
        out.append((lp * 0.7 + whoosh) * math.exp(-t * 22) * 0.62)
    write_wav('dash.wav', out)


def gen_hit():
    rng = random.Random(707)
    n = int(SR * 0.18)
    out = []
    for i in range(n):
        t = i / SR
        f = 150 * math.exp(-t * 12) + 55
        s = (2 * ((f * t) % 1.0) - 1) * 0.5 + (rng.random() * 2 - 1) * 0.35
        out.append(s * math.exp(-t * 16) * 0.72)
    write_wav('hit.wav', out)


def gen_core():
    n = int(SR * 0.42)
    notes = [523.25, 659.25, 783.99, 1046.5]
    out = []
    for i in range(n):
        t = i / SR
        idx = min(len(notes) - 1, int(t / 0.075))
        lt = t - idx * 0.075
        f = notes[idx]
        s = math.sin(2 * math.pi * f * t) * 0.55 + math.sin(2 * math.pi * f * 2 * t) * 0.25
        env = math.exp(-lt * 10) * math.exp(-t * 2.2)
        out.append(s * env * 0.65)
    write_wav('core.wav', out)


def gen_upgrade():
    n = int(SR * 0.28)
    notes = [587.33, 880.0, 1174.66]
    out = []
    for i in range(n):
        t = i / SR
        idx = min(len(notes) - 1, int(t / 0.065))
        f = notes[idx]
        s = math.sin(2 * math.pi * f * t) * 0.55 + math.sin(2 * math.pi * f * 1.5 * t) * 0.2
        out.append(s * math.exp(-t * 8.5) * 0.62)
    write_wav('upgrade.wav', out)


def gen_win():
    n = int(SR * 0.68)
    notes = [523.25, 659.25, 783.99, 1046.5, 1318.5]
    out = []
    for i in range(n):
        t = i / SR
        idx = min(len(notes) - 1, int(t / 0.1))
        f = notes[idx]
        s = (
            math.sin(2 * math.pi * f * t) * 0.5
            + math.sin(2 * math.pi * f * 2 * t) * 0.22
            + math.sin(2 * math.pi * f * 0.5 * t) * 0.2
        )
        out.append(s * math.exp(-t * 3.2) * 0.68)
    write_wav('win.wav', out)


if __name__ == '__main__':
    gen_cannon()
    gen_rocket()
    gen_punch()
    gen_collapse()
    gen_boom()
    gen_brick()
    gen_glass()
    gen_rail()
    gen_saw()
    gen_dash()
    gen_hit()
    gen_core()
    gen_upgrade()
    gen_win()
    print('Generated 14 WAV files in', OUT_DIR)
