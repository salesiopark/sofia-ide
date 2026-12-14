"""13-fireflies의 소리를 합성해 이 폴더에 WAV로 쓴다 (22050 Hz, 모노, 16비트). 다시 만들 때만 돌린다:

    python make_sounds.py

swing.wav(그물), catch.wav(한두 마리), combo.wav(세 마리 넘게, 시작), moth.wav(나방), lamp.wav(등불),
timeup.wav(끝), crickets.wav(풀벌레, 되풀이해 울리는 배경)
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


def silence(secs):
    return [0.0] * int(secs * RATE)


def tone(freq, secs, amp, attack=0.005, decay=None, wave_='sine'):
    """a note: a short attack, then an exponential fall (decay: seconds to about 1/20)"""
    n = int(secs * RATE)
    out = []
    for i in range(n):
        t = i / RATE
        ph = (freq * t) % 1.0
        if wave_ == 'sine':
            v = math.sin(2 * math.pi * ph) + 0.25 * math.sin(4 * math.pi * ph)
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


def mix(*parts):
    n = max(len(p) for p in parts)
    return [sum(p[i] for p in parts if i < len(p)) for i in range(n)]


def swing():
    """a soft whoosh: noise, low-passed with a sweeping cutoff"""
    rnd = random.Random(1)
    n = int(0.16 * RATE)
    out, y = [], 0.0
    for i in range(n):
        t = i / n
        a = 0.05 + 0.25 * math.sin(math.pi * t)              # the cutoff rises and falls
        y += a * (rnd.uniform(-1, 1) - y)
        out.append(0.9 * y * math.sin(math.pi * t) ** 0.7)
    return out


def catch():
    return tone(1568, 0.05, 0.35, decay=0.05) + tone(2093, 0.18, 0.4, decay=0.12)


def combo():
    notes = [1047, 1319, 1568, 2093]                         # C6 E6 G6 C7
    out = []
    for k, f in enumerate(notes):
        out += tone(f, 0.06 if k < 3 else 0.3, 0.38, decay=0.06 if k < 3 else 0.2)
    return out


def moth():
    """a low buzz falling in pitch, wobbling 30 times a second"""
    n = int(0.3 * RATE)
    out, ph = [], 0.0
    for i in range(n):
        t = i / RATE
        f = 220 - 110 * (i / n)
        ph = (ph + f / RATE) % 1.0
        v = (1.0 if ph < 0.5 else -1.0) * (0.6 + 0.4 * math.sin(2 * math.pi * 30 * t))
        out.append(0.28 * v * min(1.0, t / 0.01) * (1 - i / n))
    return out


def lamp():
    """a warm swell: two notes with a slow attack and a little vibrato"""
    n = int(0.8 * RATE)
    out = []
    for i in range(n):
        t = i / RATE
        vib = 1 + 0.004 * math.sin(2 * math.pi * 5 * t)
        v = math.sin(2 * math.pi * 523.25 * vib * t) + 0.7 * math.sin(2 * math.pi * 783.99 * vib * t)
        env = min(1.0, t / 0.2) * min(1.0, (n - i) / (0.4 * RATE))
        out.append(0.22 * v * env)
    return out


def timeup():
    return (tone(784, 0.16, 0.35, wave_='triangle', decay=0.2) + tone(659, 0.16, 0.35, wave_='triangle', decay=0.2)
            + tone(523, 0.45, 0.38, wave_='triangle', decay=0.35))


def crickets():
    """2 seconds of two crickets chirping; quiet at both ends so it loops without a seam"""
    out = silence(2.0)

    def chirp(at, freq, pulses):
        for p in range(pulses):
            start = int((at + p * 0.035) * RATE)
            for i, v in enumerate(tone(freq, 0.02, 0.12, attack=0.003, decay=0.03)):
                if start + i < len(out):
                    out[start + i] += v

    for at in (0.10, 0.55, 1.00, 1.45):
        chirp(at, 4200, 3)
    for at in (0.30, 1.25):
        chirp(at, 3700, 4)
    return out


if __name__ == '__main__':
    write('swing.wav', swing())
    write('catch.wav', catch())
    write('combo.wav', combo())
    write('moth.wav', moth())
    write('lamp.wav', lamp())
    write('timeup.wav', timeup())
    write('crickets.wav', crickets())
