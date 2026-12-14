"""Regression test suite for Pixel C runtime & CLI fixes (BUG-01, BUG-07/N4, BUG-08/N3, BUG-09, BUG-10, BUG-11, OPT-02~05).

Run: python tests_regressions.py
"""
import hashlib
import os
import re
import shutil
import struct
import subprocess
import sys
import tempfile
import zlib

HERE = os.path.dirname(os.path.abspath(__file__))
EXE = os.path.join(HERE, 'build', 'pixel' + ('.exe' if os.name == 'nt' else ''))
PIXEL_PY = os.path.join(HERE, 'pixel.py')
MP3_SAMPLE = os.path.join(HERE, 'tests_data', 'tone440.mp3')
TOUCH_SFC = os.path.join(HERE, 'examples', 'pixel-ex', '36-touch-lab', 'build', 'main.sfc')


def check(cond, msg):
    if not cond:
        raise AssertionError(msg)


def compile_sf(td, code, extra_files=None):
    sf = os.path.join(td, 'main.sf')
    with open(sf, 'w', encoding='utf-8') as f:
        f.write(code)
    if extra_files:
        for name, data in extra_files.items():
            p = os.path.join(td, name)
            if isinstance(data, bytes):
                with open(p, 'wb') as f:
                    f.write(data)
            else:
                with open(p, 'w', encoding='utf-8') as f:
                    f.write(data)
    return sf


def test_bug01_mp3_alloc_free_and_wav_identity():
    print('[1/7] BUG-01 & OPT-05: MP3 overlapping playback alloc==free audit + voice stealing + WAV byte identity ...', flush=True)
    with tempfile.TemporaryDirectory(prefix='px-b01-') as td:
        shutil.copy2(MP3_SAMPLE, os.path.join(td, 'tone440.mp3'))
        # 1) 600 frames overlapping every 5 frames (natural voice expiration while other voices still active!)
        sf = compile_sf(td, (
            'import pixel as px\n'
            'let s = px.Sound("tone440.mp3")\n'
            'func update(dt)\n'
            '    if px.frame() % 5 == 0 and px.frame() <= 500 then\n'
            '        s.play()\n'
            '    end\n'
            'end\n'
            'px.run(update)\n'
        ))
        wav = os.path.join(td, 'out600.wav')
        env = dict(os.environ, SOFIA_PIXEL_SOUND_AUDIT='1')
        r = subprocess.run([sys.executable, PIXEL_PY, '--headless', '--frames', '600', '--audio-out', wav, sf],
                           capture_output=True, text=True, env=env, timeout=60)
        check(r.returncode == 0, f'MP3 600f run failed: {r.stderr}')
        m = re.search(r'sound-audit dec_alloc=(\d+) dec_free=(\d+) buf_alloc=(\d+) buf_free=(\d+)', r.stderr)
        check(m is not None, f'Missing sound-audit line in stderr:\n{r.stderr}')
        da, df, ba, bf = map(int, m.groups())
        check(da == 100 and da == df and ba == 100 and ba == bf,
              f'BUG-01 leak detected! dec={da}/{df} buf={ba}/{bf}')

        # 2) Voice-stealing burst (> PX_VOICES = 16 simultaneously on one frame)
        sf_steal = compile_sf(td, (
            'import pixel as px\n'
            'let s = px.Sound("tone440.mp3")\n'
            'for i = 1, 40 do s.play() end\n'
            'px.run(func(dt) end)\n'
        ))
        r2 = subprocess.run([sys.executable, PIXEL_PY, '--headless', '--frames', '20', sf_steal],
                            capture_output=True, text=True, env=env, timeout=30)
        check(r2.returncode == 0, f'Voice steal run failed: {r2.stderr}')
        m2 = re.search(r'sound-audit dec_alloc=(\d+) dec_free=(\d+) buf_alloc=(\d+) buf_free=(\d+)', r2.stderr)
        check(m2 is not None, f'Missing sound-audit in steal test:\n{r2.stderr}')
        da2, df2, ba2, bf2 = map(int, m2.groups())
        check(da2 == 40 and da2 == df2 and ba2 == 40 and ba2 == bf2,
              f'BUG-01 voice-steal leak! dec={da2}/{df2} buf={ba2}/{bf2}')

        # 3) OPT-05 streaming WAV byte-for-byte identity against BEFORE baseline (200f every 5f up to 150)
        sf_ref = compile_sf(td, (
            'import pixel as px\n'
            'let s = px.Sound("tone440.mp3")\n'
            'func update(dt)\n'
            '    if px.frame() % 5 == 0 and px.frame() <= 150 then\n'
            '        s.play()\n'
            '    end\n'
            'end\n'
            'px.run(update)\n'
        ))
        wav_ref = os.path.join(td, 'ref200.wav')
        r3 = subprocess.run([sys.executable, PIXEL_PY, '--headless', '--frames', '200', '--audio-out', wav_ref, sf_ref],
                            capture_output=True, text=True, timeout=30)
        check(r3.returncode == 0, f'WAV ref run failed: {r3.stderr}')
        wb = open(wav_ref, 'rb').read()
        sha = hashlib.sha256(wb).hexdigest()[:16]
        check(len(wb) == 643244 and sha == '3ce31fa763841a87',
              f'OPT-05 WAV mismatch! size={len(wb)} sha={sha} (expected 643244 / 3ce31fa763841a87)')
    print(f'  OK dec={da}/{df} buf={ba}/{bf}, steal={da2}/{df2}, streaming WAV sha={sha} exact match!', flush=True)


def test_bug07_bidirectional_mouse_touch():
    print('[2/7] BUG-07 & N4: bidirectional mouse + touch left-button composition & coordinate ownership ...', flush=True)
    with tempfile.TemporaryDirectory(prefix='px-b07-') as td:
        sf = compile_sf(td, (
            'import pixel as px\n'
            'func update(dt)\n'
            '    print("{px.frame()}:{px.mouseDown(\'left\')}:{px.mouseX()},{px.mouseY()}")\n'
            'end\n'
            'px.run(update)\n'
        ))
        # Direction A: f1 finger down -> f2 physical mouse left down -> f3 finger up (mouse still held!) -> f4 mouse up
        rA = subprocess.run([
            sys.executable, PIXEL_PY, '--headless', '--frames', '4',
            '--touch', '1@50:60,1@55:65,,',
            '--mouse', ',120:130+left,125:135+left,125:135',
            sf,
        ], capture_output=True, text=True, timeout=30)
        check(rA.returncode == 0, f'BUG-07 Dir A failed: {rA.stderr}')
        linesA = [ln for ln in rA.stdout.splitlines() if ':' in ln and not ln.startswith('---')]
        check(linesA == ['1:true:50,60', '2:true:120,130', '3:true:125,135', '4:false:125,135'],
              f'BUG-07 Dir A wrong states: {linesA}')

        # Direction B (N4): f1 finger down -> f2 mouse left down -> f3 mouse left up (finger still held!)
        # -> f4 finger up (stays at finger release pos) -> f5 physical mouse move (resumes mouse tracking)
        rB = subprocess.run([
            sys.executable, PIXEL_PY, '--headless', '--frames', '5',
            '--touch', '1@50:60,1@55:65,1@70:80,,',
            '--mouse', ',120:130+left,120:130,120:130,140:150',
            sf,
        ], capture_output=True, text=True, timeout=30)
        check(rB.returncode == 0, f'BUG-07 Dir B failed: {rB.stderr}')
        linesB = [ln for ln in rB.stdout.splitlines() if ':' in ln and not ln.startswith('---')]
        check(linesB == ['1:true:50,60', '2:true:120,130', '3:true:70,80', '4:false:70,80', '5:false:140,150'],
              f'BUG-07 Dir B wrong states: {linesB}')
    print('  OK Both finger-up-while-mouse-held and mouse-up-while-finger-held verified!', flush=True)


def test_bug08_strict_cli_args():
    print('[3/7] BUG-08 & N3: strict --frames / --fps / --scale parsing (exit 2, no silent fallback or hang) ...', flush=True)
    with tempfile.TemporaryDirectory(prefix='px-b08-') as td:
        sf = compile_sf(td, 'import pixel as px\npx.run(func(dt) end)\n')
        subprocess.run([sys.executable, PIXEL_PY, '--headless', '--frames', '1', sf],
                       check=True, stdout=subprocess.DEVNULL)
        sfc = os.path.join(td, 'build', 'main.sfc')

        # Direct pixel.exe bad args must exit immediately with code 2 (never hang!)
        bad_exe_cases = [
            ['--frames', '-1'], ['--frames', '0'], ['--frames', 'foo'],
            ['--frames', '2wrong'], ['--frames', '3.5'],
            ['--fps', '0'], ['--fps', '241'], ['--fps', 'abc'],
            ['--scale', '0'], ['--scale', '17'], ['--scale', '2x'],
        ]
        for args in bad_exe_cases:
            r = subprocess.run([EXE, '--headless'] + args + [sfc],
                               capture_output=True, text=True, timeout=5)
            check(r.returncode == 2, f'BUG-08 pixel.exe {args} expected rc=2, got rc={r.returncode} err={r.stderr}')

        # pixel.py must also reject bad --frames immediately with rc=2
        for bad_f in ['-1', '0', 'foo', '2wrong', '3.5']:
            r = subprocess.run([sys.executable, PIXEL_PY, '--headless', '--frames', bad_f, sf],
                               capture_output=True, text=True, timeout=5)
            check(r.returncode == 2, f'BUG-08 pixel.py --frames {bad_f} expected rc=2, got rc={r.returncode}')
    print('  OK All 11 pixel.exe + 5 pixel.py invalid numeric CLI args rejected with exit code 2!', flush=True)


def test_bug09_runtime_crc_rejection():
    print('[4/7] BUG-09: C runtime rejects CRC-corrupted PNG consistently with IDE png.js ...', flush=True)
    with tempfile.TemporaryDirectory(prefix='px-b09-') as td:
        # Build a valid 1x1 RGBA PNG, then flip 1 bit in IHDR CRC
        sig = b'\x89PNG\r\n\x1a\n'

        def mk_chunk(ctype, data):
            crc = zlib.crc32(ctype + data) & 0xFFFFFFFF
            return struct.pack('>I', len(data)) + ctype + data + struct.pack('>I', crc)

        ihdr = struct.pack('>IIBBBBB', 1, 1, 8, 6, 0, 0, 0)
        idat = zlib.compress(b'\x00\xff\x00\x00\xff')
        good_png = sig + mk_chunk(b'IHDR', ihdr) + mk_chunk(b'IDAT', idat) + mk_chunk(b'IEND', b'')
        bad_png = bytearray(good_png)
        bad_png[8 + 4 + 4 + 13 + 3] ^= 0x01  # flip 1 bit in IHDR CRC

        sf = compile_sf(td, 'import pixel as px\npx.Image("bad.png")\n', {'bad.png': bytes(bad_png)})
        r = subprocess.run([sys.executable, PIXEL_PY, '--headless', '--frames', '1', sf],
                           capture_output=True, text=True, timeout=15)
        check(r.returncode != 0, 'BUG-09: C runtime must reject CRC-corrupted PNG')
    print('  OK C runtime rejected corrupted PNG CRC cleanly!', flush=True)


def test_bug10_exact_64mib_boundary():
    print('[5/7] BUG-10: exact 64 MiB resource is NOT rejected as too big, 64 MiB + 1 byte IS rejected ...', flush=True)
    limit = 64 * 1024 * 1024
    with tempfile.TemporaryDirectory(prefix='px-b10-') as td:
        exact_path = os.path.join(td, 'exact_limit.wav')
        over_path = os.path.join(td, 'over_limit.wav')
        with open(exact_path, 'wb') as f:
            f.seek(limit - 1)
            f.write(b'\x00')
        with open(over_path, 'wb') as f:
            f.seek(limit)
            f.write(b'\x00')

        # Exact 64 MiB: read_resource MUST succeed -> fails as format error ("not a WAV"), NOT "too large" / "64 MB"!
        sf1 = compile_sf(td, 'import pixel as px\npx.Sound("exact_limit.wav")\n')
        r1 = subprocess.run([sys.executable, PIXEL_PY, '--headless', '--frames', '1', sf1],
                            capture_output=True, text=True, timeout=30)
        check(r1.returncode != 0 and 'not a WAV or MP3' in r1.stderr and 'too' not in r1.stderr.lower(),
              f'BUG-10: exact 64 MiB file was wrongly rejected as too large! stderr={r1.stderr}')

        # 64 MiB + 1 byte: read_resource MUST reject as too large!
        sf2 = compile_sf(td, 'import pixel as px\npx.Sound("over_limit.wav")\n')
        r2 = subprocess.run([sys.executable, PIXEL_PY, '--headless', '--frames', '1', sf2],
                            capture_output=True, text=True, timeout=30)
        check(r2.returncode != 0 and ('too' in r2.stderr.lower() or 'large' in r2.stderr.lower() or 'big' in r2.stderr.lower() or '64' in r2.stderr),
              f'BUG-10: 64 MiB + 1 byte file was NOT rejected as too large! stderr={r2.stderr}')
    print('  OK Exact 64 MiB passed resource size check; 64 MiB + 1 byte rejected as too big!', flush=True)


def test_bug11_scale_bounds():
    print('[6/7] BUG-11: SCALE upper bound (1..16) enforced in config.sf and CLI ...', flush=True)
    with tempfile.TemporaryDirectory(prefix='px-b11-') as td:
        sf = compile_sf(td, 'import pixel as px\n', {'config.sf': "const HOST = 'pixel'\nconst SCALE = 10000000\n"})
        r = subprocess.run([sys.executable, PIXEL_PY, '--headless', '--frames', '1', sf],
                           capture_output=True, text=True, timeout=15)
        check(r.returncode == 1 and 'from 1 to 16' in r.stderr,
              f'BUG-11: huge SCALE in config.sf not rejected cleanly: rc={r.returncode} err={r.stderr}')
    print('  OK SCALE upper bound enforced cleanly!', flush=True)


def test_determinism_and_opt04_error_frame():
    print('[7/7] OPT-02/03/04 & Determinism: threads 1/4/fallback bit-identical & error frame shot clean ...', flush=True)
    if not os.path.isfile(TOUCH_SFC):
        subprocess.run([sys.executable, PIXEL_PY, '--headless', '--frames', '1',
                        os.path.join(HERE, 'examples', 'pixel-ex', '36-touch-lab', 'main.sf')],
                       check=True, stdout=subprocess.DEVNULL)
    hashes = {}
    for label, extra in [
        ('threads=1', {'SOFIA_PIXEL_THREADS': '1'}),
        ('threads=4', {'SOFIA_PIXEL_THREADS': '4'}),
        ('fallback=1', {'SOFIA_PIXEL_FORCE_FALLBACK': '1'}),
        ('light_plain=1', {'SOFIA_PIXEL_LIGHT_PLAIN': '1'}),
        ('light_check=1', {'SOFIA_PIXEL_LIGHT_CHECK': '1'}),
    ]:
        env = dict(os.environ, **extra)
        r = subprocess.run([
            EXE, '--headless', '--frames', '120', '--frame-hashes',
            '--mouse', '100:100,100:100+left,150:120+left',
            '--touch', '1@50:50+2@200:200,1@60:55+2@210:190',
            TOUCH_SFC,
        ], capture_output=True, text=True, env=env, check=True)
        hashes[label] = hashlib.sha256(r.stdout.encode()).hexdigest()[:16]
    check(len(set(hashes.values())) == 1 and hashes['threads=1'] == '4b971684a5e10d14',
          f'Determinism mismatch vs BEFORE baseline! got={hashes}')

    # OPT-04 safety: if an error happens on frame 1 with --frame-hashes, app_end must STILL re-render with with_error=0!
    with tempfile.TemporaryDirectory(prefix='px-opt04-') as td:
        sf = compile_sf(td, (
            'import pixel as px\n'
            'px.Rect(20, 20, "#ff0000")\n'
            'px.run(func(dt) error("boom") end)\n'
        ))
        r1 = subprocess.run([sys.executable, PIXEL_PY, '--headless', '--frames', '2', '--frame-hashes', sf],
                            capture_output=True, text=True, timeout=15)
        r2 = subprocess.run([sys.executable, PIXEL_PY, '--headless', '--frames', '2', sf],
                            capture_output=True, text=True, timeout=15)
        check(r1.returncode == 1 and r2.returncode == 1, 'Expected runtime error rc=1')
        # Final --- frame ... crc32 ... --- line must be IDENTICAL with or without --frame-hashes (no error text baked in!)
        end1 = [ln for ln in r1.stdout.splitlines() if ln.startswith('---')][-1]
        end2 = [ln for ln in r2.stdout.splitlines() if ln.startswith('---')][-1]
        check(end1 == end2, f'OPT-04 error frame leaked into final headless CRC! {end1} vs {end2}')
    print(f'  OK Determinism exact ({hashes["threads=1"]}) & OPT-04 error-frame cleanliness verified!', flush=True)


def main():
    test_bug01_mp3_alloc_free_and_wav_identity()
    test_bug07_bidirectional_mouse_touch()
    test_bug08_strict_cli_args()
    test_bug09_runtime_crc_rejection()
    test_bug10_exact_64mib_boundary()
    test_bug11_scale_bounds()
    test_determinism_and_opt04_error_frame()
    print('\nALL 7 PIXEL C RUNTIME REGRESSION SUITES PASSED!', flush=True)


if __name__ == '__main__':
    main()
