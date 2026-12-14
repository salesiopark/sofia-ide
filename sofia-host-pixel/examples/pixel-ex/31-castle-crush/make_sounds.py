"""Synthesize 7 crisp retro WAV sound effects for 31-castle-crush (48kHz mono 16-bit PCM)."""
import math
import os
import random
import struct
import wave

HERE = os.path.dirname(os.path.abspath(__file__))
SR = 48000


def write_wav(name, samples):
    path = os.path.join(HERE, name)
    with wave.open(path, 'wb') as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(SR)
        buf = bytearray()
        for s in samples:
            v = max(-1.0, min(1.0, s))
            buf.extend(struct.pack('<h', int(v * 32767)))
        wf.writeframes(bytes(buf))


def make_fire():
    rng = random.Random(11)
    dur = 0.22
    n = int(SR * dur)
    out = []
    phase = 0.0
    for i in range(n):
        t = i / SR
        env = math.exp(-t * 17.0)
        freq = 165.0 * math.exp(-t * 10.0) + 45.0
        phase += 2.0 * math.pi * freq / SR
        noise = (rng.random() * 2.0 - 1.0) * math.exp(-t * 32.0) * 0.45
        out.append(0.7 * (env * math.sin(phase) + noise))
    write_wav('fire.wav', out)


def make_wood():
    rng = random.Random(22)
    dur = 0.12
    n = int(SR * dur)
    out = []
    phase = 0.0
    lp = 0.0
    for i in range(n):
        t = i / SR
        env = math.exp(-t * 32.0)
        freq = 280.0 * math.exp(-t * 12.0) + 120.0
        phase += 2.0 * math.pi * freq / SR
        raw = rng.random() * 2.0 - 1.0
        lp = lp * 0.72 + raw * 0.28
        out.append(0.55 * env * (0.55 * math.sin(phase) + 0.8 * lp))
    write_wav('wood.wav', out)


def make_ice():
    rng = random.Random(33)
    dur = 0.16
    n = int(SR * dur)
    out = []
    for i in range(n):
        t = i / SR
        env = math.exp(-t * 26.0)
        s = (
            math.sin(2.0 * math.pi * 1760.0 * t) * 0.45
            + math.sin(2.0 * math.pi * 2480.0 * t) * 0.35
            + math.sin(2.0 * math.pi * 3320.0 * t) * 0.2
        )
        sparkle = (rng.random() * 2.0 - 1.0) * math.exp(-t * 45.0) * 0.25
        out.append(0.45 * (env * s + sparkle))
    write_wav('ice.wav', out)


def make_boom():
    rng = random.Random(44)
    dur = 0.42
    n = int(SR * dur)
    out = []
    phase = 0.0
    lp = 0.0
    for i in range(n):
        t = i / SR
        env = math.exp(-t * 7.5)
        freq = 115.0 * math.exp(-t * 6.0) + 28.0
        phase += 2.0 * math.pi * freq / SR
        raw = rng.random() * 2.0 - 1.0
        lp = lp * 0.88 + raw * 0.12
        out.append(0.85 * (env * math.sin(phase) * 0.65 + lp * math.exp(-t * 6.5) * 1.3))
    write_wav('boom.wav', out)


def make_bounce():
    dur = 0.11
    n = int(SR * dur)
    out = []
    phase = 0.0
    for i in range(n):
        t = i / SR
        env = math.exp(-t * 26.0)
        freq = 440.0 + 480.0 * (1.0 - math.exp(-t * 28.0))
        phase += 2.0 * math.pi * freq / SR
        out.append(0.42 * env * math.sin(phase))
    write_wav('bounce.wav', out)


def make_pop():
    dur = 0.16
    n = int(SR * dur)
    out = []
    phase = 0.0
    for i in range(n):
        t = i / SR
        env = math.exp(-t * 18.0)
        freq = 520.0 + 660.0 * (t / dur)
        phase += 2.0 * math.pi * freq / SR
        out.append(0.48 * env * (math.sin(phase) + 0.25 * math.sin(phase * 2.0)))
    write_wav('pop.wav', out)


def make_win():
    notes = [523.25, 659.25, 783.99, 1046.50]
    step = 0.11
    dur = step * len(notes) + 0.24
    n = int(SR * dur)
    out = [0.0] * n
    for idx, freq in enumerate(notes):
        start = int(idx * step * SR)
        length = int(0.32 * SR)
        for j in range(length):
            k = start + j
            if k >= n:
                break
            t = j / SR
            env = math.exp(-t * 8.0) * min(1.0, t * 80.0)
            out[k] += 0.36 * env * (math.sin(2.0 * math.pi * freq * t) + 0.25 * math.sin(4.0 * math.pi * freq * t))
    write_wav('win.wav', out)


if __name__ == '__main__':
    make_fire()
    make_wood()
    make_ice()
    make_boom()
    make_bounce()
    make_pop()
    make_win()
    print('Wrote 7 WAV files.')
