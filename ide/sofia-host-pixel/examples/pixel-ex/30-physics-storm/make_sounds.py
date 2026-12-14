"""Synthesize crisp retro WAV sound effects for 30-physics-storm (48kHz mono 16-bit PCM)."""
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


def make_bump():
    dur = 0.085
    n = int(SR * dur)
    out = []
    phase = 0.0
    for i in range(n):
        t = i / SR
        env = math.exp(-t * 42.0)
        freq = 520.0 + 380.0 * math.exp(-t * 35.0)
        phase += 2.0 * math.pi * freq / SR
        out.append(0.45 * env * (math.sin(phase) + 0.3 * math.sin(phase * 2.0)))
    write_wav('bump.wav', out)


def make_warp():
    dur = 0.12
    n = int(SR * dur)
    out = []
    phase = 0.0
    for i in range(n):
        t = i / SR
        env = math.sin(math.pi * t / dur) * 0.4
        freq = 360.0 + 780.0 * (t / dur)
        phase += 2.0 * math.pi * freq / SR
        out.append(env * math.sin(phase))
    write_wav('warp.wav', out)


def make_cannon():
    rng = random.Random(42)
    dur = 0.22
    n = int(SR * dur)
    out = []
    phase = 0.0
    for i in range(n):
        t = i / SR
        env = math.exp(-t * 16.0)
        freq = 155.0 * math.exp(-t * 9.0) + 42.0
        phase += 2.0 * math.pi * freq / SR
        noise = (rng.random() * 2.0 - 1.0) * math.exp(-t * 28.0) * 0.45
        out.append(0.65 * (env * math.sin(phase) + noise))
    write_wav('cannon.wav', out)


def make_blast():
    rng = random.Random(99)
    dur = 0.32
    n = int(SR * dur)
    out = []
    phase = 0.0
    lp = 0.0
    for i in range(n):
        t = i / SR
        env = math.exp(-t * 10.5)
        freq = 120.0 * math.exp(-t * 7.0) + 32.0
        phase += 2.0 * math.pi * freq / SR
        raw = rng.random() * 2.0 - 1.0
        lp = lp * 0.86 + raw * 0.14
        out.append(0.75 * (env * math.sin(phase) * 0.6 + lp * math.exp(-t * 8.0) * 1.1))
    write_wav('blast.wav', out)


if __name__ == '__main__':
    make_bump()
    make_warp()
    make_cannon()
    make_blast()
    print('Wrote 4 WAV files.')
