"""16-scenes의 소리를 합성해 이 폴더에 WAV로 쓴다 (22050 Hz, 모노, 16비트). 다시 만들 때만 돌린다:

    python make_sounds.py

catch.wav(별 받기), bad.wav(빨간 별), swish.wav(씬 바꾸기), timeup.wav(판 끝)
"""
import math
import os
import random
import struct
import wave

RATE = 22050
HERE = os.path.dirname(os.path.abspath(__file__))


def write(name, samples):
    peak = max(1e-9, max(abs(s) for s in samples))
    if peak > 1:
        samples = [s / peak for s in samples]
    with wave.open(os.path.join(HERE, name), 'wb') as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(RATE)
        w.writeframes(b''.join(struct.pack('<h', int(round(s * 32767))) for s in samples))
    print(name, f'{len(samples) / RATE:.2f}s')


def tone(freq, secs, amp, attack=0.004, decay=None, wave_='sine'):
    """a note: a short attack, then an exponential fall (decay: seconds to about 1/20)"""
    n = int(secs * RATE)
    out = []
    for i in range(n):
        t = i / RATE
        ph = (freq * t) % 1.0
        if wave_ == 'sine':
            v = math.sin(2 * math.pi * ph) + 0.2 * math.sin(4 * math.pi * ph)
        elif wave_ == 'triangle':
            v = 4 * abs(ph - 0.5) - 1
        else:
            v = 1.0 if ph < 0.5 else -1.0
        env = min(1.0, t / attack) if attack > 0 else 1.0
        if decay:
            env *= math.exp(-3 * t / decay)
        env *= min(1.0, (n - i) / (0.004 * RATE))          # no click at the end
        out.append(amp * v * env)
    return out


def catch():
    """a bright two-note blip, rising"""
    return tone(1319, 0.04, 0.35, decay=0.05) + tone(1976, 0.12, 0.4, decay=0.08)


def bad():
    """a short buzz falling in pitch"""
    n = int(0.22 * RATE)
    out, ph = [], 0.0
    for i in range(n):
        t = i / RATE
        f = 330 - 200 * (i / n)
        ph = (ph + f / RATE) % 1.0
        v = 1.0 if ph < 0.5 else -1.0
        out.append(0.3 * v * min(1.0, t / 0.005) * (1 - i / n))
    return out


def swish():
    """a whoosh: noise through a low-pass whose cutoff rises and falls"""
    rnd = random.Random(7)
    n = int(0.35 * RATE)
    out, y = [], 0.0
    for i in range(n):
        t = i / n
        a = 0.03 + 0.3 * math.sin(math.pi * t) ** 2
        y += a * (rnd.uniform(-1, 1) - y)
        out.append(1.1 * y * math.sin(math.pi * t) ** 0.8)
    return out


def timeup():
    return (tone(988, 0.12, 0.33, wave_='triangle', decay=0.15) + tone(784, 0.12, 0.33, wave_='triangle', decay=0.15)
            + tone(659, 0.12, 0.33, wave_='triangle', decay=0.15) + tone(523, 0.5, 0.36, wave_='triangle', decay=0.4))


if __name__ == '__main__':
    write('catch.wav', catch())
    write('bad.wav', bad())
    write('swish.wav', swish())
    write('timeup.wav', timeup())
