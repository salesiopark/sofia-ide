"""61-eclipse-engine: Synthesize 8 steampunk clockwork / physics WAV effects (48kHz mono 16-bit PCM)."""
import math
import os
import random
import struct
import wave

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(os.path.dirname(HERE), 'sounds')
os.makedirs(OUT, exist_ok=True)
SR = 48000


def write_wav(name, samples, peak=0.85):
    m = max(1e-9, max(abs(s) for s in samples))
    k = peak / m
    fade = int(SR * 0.006)
    n = len(samples)
    out = []
    for i, s in enumerate(samples):
        env = min(1.0, (n - i) / fade) if i > n - fade else 1.0
        out.append(struct.pack('<h', int(max(-1.0, min(1.0, s * k * env)) * 32767)))
    path = os.path.join(OUT, name)
    with wave.open(path, 'wb') as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(SR)
        wf.writeframes(b''.join(out))
    print(f'  wrote {name} ({n / SR:.2f}s)')


def modes(secs, parts, seed=0, noise=0.0, noise_decay=400.0, attack=0.0008):
    rng = random.Random(seed)
    n = int(SR * secs)
    out = [0.0] * n
    for i in range(n):
        t = i / SR
        v = 0.0
        for freq, amp, dec in parts:
            v += amp * math.exp(-t * dec) * math.sin(2.0 * math.pi * freq * t)
        if noise:
            v += noise * (rng.random() * 2.0 - 1.0) * math.exp(-t * noise_decay)
        if t < attack:
            v *= t / attack
        out[i] = v
    return out


def make_clinks():
    # Soft brass/iron clink
    s1 = modes(0.11, [(1850, 0.9, 65), (3240, 0.55, 85), (5120, 0.3, 120)], seed=11, noise=0.35, noise_decay=950)
    write_wav('clink_soft.wav', s1, 0.55)
    # Hard metallic ring
    s2 = modes(0.19, [(1420, 1.0, 32), (2680, 0.75, 44), (4410, 0.45, 68), (6900, 0.25, 95)], seed=12, noise=0.6, noise_decay=750)
    write_wav('clink_hard.wav', s2, 0.82)


def make_bumper():
    # Crystalline resonant chime
    s = modes(0.28, [(988, 1.0, 14), (1976, 0.65, 19), (2960, 0.45, 26), (4186, 0.25, 36)], seed=21, noise=0.18, noise_decay=600)
    write_wav('bumper.wav', s, 0.78)


def make_pulse():
    # Electromagnetic shockwave: descending bass boom + harmonic shimmer
    n = int(SR * 0.42)
    rng = random.Random(31)
    out = []
    ph1 = 0.0
    ph2 = 0.0
    lp = 0.0
    for i in range(n):
        t = i / SR
        f1 = 58.0 + 260.0 * math.exp(-t * 14.0)
        f2 = 340.0 + 780.0 * math.exp(-t * 9.0)
        ph1 += 2.0 * math.pi * f1 / SR
        ph2 += 2.0 * math.pi * f2 / SR
        lp += 0.06 * ((rng.random() * 2.0 - 1.0) - lp)
        v = math.sin(ph1) * math.exp(-t * 6.5) + 0.35 * math.sin(ph2) * math.exp(-t * 9.0) + 0.55 * lp * math.exp(-t * 10.0)
        if t < 0.002:
            v *= t / 0.002
        out.append(v)
    write_wav('pulse.wav', out, 0.92)


def make_core_in():
    # Triumphant rising harmonic chord (C5 -> E5 -> G5 -> C6)
    n = int(SR * 0.55)
    out = [0.0] * n
    notes = [(0.00, 523.25), (0.06, 659.25), (0.12, 783.99), (0.19, 1046.50)]
    for t0, f in notes:
        part = modes(0.36, [(f, 1.0, 9.0), (f * 2.0, 0.45, 14.0), (f * 3.0, 0.2, 22.0)], seed=41)
        i0 = int(t0 * SR)
        for j, v in enumerate(part):
            if i0 + j < n:
                out[i0 + j] += v * 0.55
    write_wav('core_in.wav', out, 0.88)


def make_stage_clear():
    # Grand clockwork ignition fanfare
    n = int(SR * 0.95)
    out = [0.0] * n
    chord = [(0.00, 261.63), (0.08, 329.63), (0.16, 392.00), (0.26, 523.25), (0.36, 659.25), (0.46, 783.99)]
    for t0, f in chord:
        part = modes(0.55, [(f, 1.0, 4.5), (f * 1.5, 0.35, 7.0), (f * 2.0, 0.4, 9.0)], seed=51)
        i0 = int(t0 * SR)
        for j, v in enumerate(part):
            if i0 + j < n:
                out[i0 + j] += v * 0.35
    write_wav('stage_clear.wav', out, 0.90)


def make_fail():
    # Winding-down clockwork stall
    n = int(SR * 0.65)
    out = []
    ph = 0.0
    for i in range(n):
        t = i / SR
        f = 240.0 * math.exp(-t * 2.1) + 55.0
        ph += 2.0 * math.pi * f / SR
        v = (math.sin(ph) + 0.35 * math.sin(ph * 2.0)) * math.exp(-t * 3.2)
        if t < 0.004:
            v *= t / 0.004
        out.append(v)
    write_wav('fail.wav', out, 0.82)


def make_gravity():
    # Subtle brass magnetic shift click + airy resonance
    s = modes(0.09, [(420, 0.7, 38), (860, 0.45, 52)], seed=71, noise=0.25, noise_decay=420)
    write_wav('gravity.wav', s, 0.48)


if __name__ == '__main__':
    print('Generating 61-eclipse-engine sounds...')
    make_clinks()
    make_bumper()
    make_pulse()
    make_core_in()
    make_stage_clear()
    make_fail()
    make_gravity()
    print('Done!')
