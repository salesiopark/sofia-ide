"""Run a Sofia program on the pixel host (규격.md next to this file).

    python pixel.py path/to/main.sf                      an SDL3 window of the screen in config.sf
    python pixel.py --headless [--frames N] [--buttons B1,B2,...] [--keys K,...] [--mouse M,...] [--touch T,...] [--shot FILE.png] [--frame-hashes] [--overlay] [--audio-out FILE.wav] main.sf
                                                         no window: a CRC-32 of the last frame on stdout

Steps: read config.sf in the project folder (HOST, WIDTH, HEIGHT, SCALE, TITLE, FPS, BACKGROUND; the
reference interpreter runs it), compile the program for this host into the project's build/ (sofia-script/1-bytecode/run.py
--host-list), then run sofia-host/hosts/pixel/build/pixel.exe. print and errors come through as they happen.
"""

import io
import os
import re
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))


def _is_classic():
    """True in the classic layout (this folder is <Sofia>/2-c/hosts/pixel, the host lies in the core's own tree)."""
    return os.path.isfile(os.path.join(HERE, '..', '..', 'include', 'sofia.h'))


def _find_core():
    """The Sofia core: SOFIA_SCRIPT_DIR (the IDE sets it), else the first folder above this one that holds the core
    (<dir>/sofia-script or <dir> itself), so the host works wherever its folder lies."""
    env = os.environ.get('SOFIA_SCRIPT_DIR')
    if env:
        return os.path.normpath(env)
    d = HERE
    for _ in range(6):
        d = os.path.dirname(d)
        for cand in (os.path.join(d, 'sofia-script'), d):
            if os.path.isdir(os.path.join(cand, '0-AST-interpreter')):
                return os.path.normpath(cand)
    return os.path.normpath(os.path.join(HERE, '..', '..', '..'))


SOFIA = _find_core()
sys.path.insert(0, os.path.join(SOFIA, '0-AST-interpreter'))
from sofia import start_file, run_big_stack, disk_name   # noqa: E402
from sofia.errors import CompileErrors, SofiaError  # noqa: E402
from sofia.interp import Interpreter               # noqa: E402


def _find_exe():
    if os.environ.get('SOFIA_PIXEL_EXE'):
        return os.environ['SOFIA_PIXEL_EXE']
    name = 'pixel' + ('.exe' if os.name == 'nt' else '')
    local_exe = os.path.join(HERE, 'build', name)
    classic_exe = os.path.join(SOFIA, '2-c', 'build', name)
    if os.path.isfile(local_exe):
        return local_exe
    if os.path.isfile(classic_exe):
        return classic_exe
    return classic_exe if _is_classic() else local_exe


EXE = _find_exe()
# (SOFIA_PIXEL_EXE: another build to try, e.g. while the usual pixel.exe is running)
COMPILER = os.path.join(SOFIA, '1-bytecode', 'run.py')
DEFAULTS = {'WIDTH': 640, 'HEIGHT': 480, 'SCALE': None, 'TITLE': 'Sofia pixel', 'FPS': 60, 'BACKGROUND': '000000'}
MINSIZE, MAXSIZE = 160, 800    # WIDTH and HEIGHT (규격.md 2.1)
MAXSCALE = 16                  # SCALE upper bound (BUG-11 / D2)
MAXFRAMES = 1_000_000_000      # --frames upper bound (BUG-08)
COLOR = re.compile(r'#[0-9a-fA-F]{6}\Z')
INT_RE = re.compile(r'^-?[0-9]+\Z')


def settings_file(root):
    """The settings file's name (pixel 규격.md 2장): config.sf, spelled so (import config finds it on every
    system), and not next to the old conf.sf (the host and the program would read different files)."""
    on_disk = disk_name(root, 'config.sf')
    old = disk_name(root, 'conf.sf')
    if on_disk is not None and on_disk != 'config.sf':
        return f'the settings file is named {on_disk}; name it config.sf (import config finds only that spelling)'
    if on_disk is None and old is not None:     # (the name before 2026-12-02)
        return 'conf.sf is now called config.sf: rename the file, and write import config instead of import conf in the program'
    if on_disk is not None and old is not None:
        return 'config.sf and the old conf.sf are both here: remove conf.sf, and write import config instead of import conf in the program'
    return None


def read_conf(root):
    """config.sf's values (DEFAULTS for what it leaves out), or (None, message). It is a Sofia file run on its
    own before the program: write constants there (const WIDTH = 640)."""
    conf = dict(DEFAULTS)
    err = settings_file(root)
    if err:
        return None, err
    if disk_name(root, 'config.sf') is None:
        return conf, None
    interp = Interpreter(root, out=io.StringIO())
    box = {}

    def body():
        try:
            mod = interp.start_module('config.sf')
            if interp.errors:
                raise CompileErrors(interp.errors, interp.warnings)
            interp.execute_module(mod)
            box['values'] = {name: mod.env.vars.get(d) for name, d in mod.exports.items()}
            box['lines'] = {name: d.line for name, d in mod.exports.items()}
        except CompileErrors as e:
            box['error'] = '\n'.join(str(x) for x in e.errors)
        except SofiaError as e:
            box['error'] = e.msg
    run_big_stack(body)
    if 'error' in box:
        return None, box['error']
    vals, lines = box['values'], box['lines']

    def bad(name, what):
        return None, f'config.sf:{lines[name]}: {name} {what}'

    def whole(v):
        return isinstance(v, float) and v == v and v not in (float('inf'), float('-inf')) and v == int(v)

    if 'HOST' in vals and vals['HOST'] != 'pixel':
        return bad('HOST', "must be 'pixel'")
    for name, lo, hi in (('WIDTH', MINSIZE, MAXSIZE), ('HEIGHT', MINSIZE, MAXSIZE), ('FPS', 1, 240)):
        if name in vals:
            v = vals[name]
            if not whole(v) or not lo <= v <= hi:
                return bad(name, f'must be an integer from {lo} to {hi}')
            conf[name] = int(v)
    if 'SCALE' in vals:
        v = vals['SCALE']
        if not whole(v) or not 1 <= v <= MAXSCALE:
            return bad('SCALE', f'must be an integer from 1 to {MAXSCALE}')
        conf['SCALE'] = int(v)
    if 'TITLE' in vals:
        if not isinstance(vals['TITLE'], str):
            return bad('TITLE', 'must be a str')
        conf['TITLE'] = vals['TITLE']
    if 'PALETTE' in vals:                   # (the palette screen before 2026-12-01)
        return bad('PALETTE', "is no longer used: the screen is RGB and colors are strings like '#ff8000'")
    if 'BACKGROUND' in vals:
        v = vals['BACKGROUND']
        if not isinstance(v, str) or not COLOR.match(v):
            return bad('BACKGROUND', "must be a color like '#ff8000'")
        conf['BACKGROUND'] = v[1:]
    return conf, None


def build_dir(root):
    """The project's build/ (a library run alone: the outer project's build/)."""
    lib = os.path.dirname(root)
    outer = os.path.dirname(lib)
    if os.path.basename(lib) == 'lib' and outer != lib and disk_name(outer, 'main.sf') == 'main.sf':
        return os.path.join(outer, 'build'), f'lib.{os.path.basename(root)}.'
    return os.path.join(root, 'build'), ''


def main(argv):
    if hasattr(sys.stdout, 'reconfigure'):
        sys.stdout.reconfigure(encoding='utf-8')
        sys.stderr.reconfigure(encoding='utf-8')
    headless, passed, path = False, [], None
    i = 1
    while i < len(argv):
        a = argv[i]
        if a == '--headless':
            headless = True
        elif a in ('--frame-hashes', '--overlay'):     # (--overlay: the status layer from the start)
            passed.append(a)
        elif a in ('--frames', '--buttons', '--keys', '--mouse', '--touch', '--shot', '--audio-out') and i + 1 < len(argv):
            val = argv[i + 1]
            if a == '--frames':
                if not INT_RE.match(val) or not 1 <= int(val) <= MAXFRAMES:
                    print(f'pixel: --frames must be an integer from 1 to {MAXFRAMES}', file=sys.stderr)
                    return 2
            passed += [a, os.path.abspath(val) if a in ('--shot', '--audio-out') else val]
            i += 1
        elif path is None and not a.startswith('-'):
            path = a
        else:
            print(__doc__, file=sys.stderr)
            return 2
        i += 1
    if path is None:
        print(__doc__, file=sys.stderr)
        return 2
    if not os.path.isfile(path):
        print(f'pixel: no such file: {path}', file=sys.stderr)
        return 2
    if not os.path.isfile(EXE):
        print(f'pixel: {EXE} is not built; run python {os.path.join(HERE, "build.py")}', file=sys.stderr)
        return 1

    root, rel = start_file(path)
    conf, err = read_conf(root)
    if err:
        print(err, file=sys.stderr)
        return 1

    build, prefix = build_dir(root)
    os.makedirs(build, exist_ok=True)
    hostlist = os.path.join(build, 'pixel.hostlist')
    if subprocess.run([EXE, '--hostlist', hostlist]).returncode != 0:
        return 1
    sfc = os.path.join(build, prefix + rel[:-3].replace('/', '.') + '.sfc')
    r = subprocess.run([sys.executable, '-X', 'utf8', COMPILER, '--host-list', hostlist, '--save', sfc,
                        os.path.join(root, rel)], cwd=root, stdout=subprocess.DEVNULL)
    if r.returncode != 0:
        return 1

    cmd = [EXE, '--size', f"{conf['WIDTH']}x{conf['HEIGHT']}", '--fps', str(conf['FPS'])]
    cmd += ['--root', root]                 # pixel.Image, pixel.Sound read from the project folder
    cmd += ['--background', conf['BACKGROUND']]
    if headless:
        cmd += ['--headless']
    else:
        cmd += ['--title', conf['TITLE']]
        if conf['SCALE']:
            cmd += ['--scale', str(conf['SCALE'])]
    sys.stdout.flush()
    return subprocess.run(cmd + passed + [sfc], cwd=root).returncode


if __name__ == '__main__':
    sys.exit(main(sys.argv))
