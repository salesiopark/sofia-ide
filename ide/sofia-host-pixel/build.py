"""Build the pixel host: python sofia-host/hosts/pixel/build.py [--out DIR] [--release]   ->  DIR/pixel(.exe)

The runtime in sofia-script/2-c/src, this host's C files, SDL3 (규격.md 1장) and Box2D (the physics, 규격.md 5.5). On
Windows SDL3 is the MinGW package of the SDL project's release (downloaded once into .sdl3/, its SHA-256
checked); SDL3.dll is copied next to pixel.exe. Elsewhere SDL3 comes from the system (pkg-config sdl3).
Box2D is its release's source as it comes (downloaded once into .box2d/, its SHA-256 checked), built apart
as C17 with its SIMD (on x86-64 SSE2, and AVX2 which Box2D picks at run time where the CPU has it; Neon on
ARM64; Box2D's wide and plain paths give the same numbers)
and without fused multiply-add (the same steps on every machine), into a static library there; only px_body.c includes it, and the host stays C11.

    --out DIR     where pixel(.exe) goes (default sofia-host/hosts/pixel/build)
    --release     -O3 -s (build_vsix.py; -ffp-contract=off said for compilers where it is not the C11 default,
                  바이트코드.md 9.5); the default build keeps -O2 -g like 2-c/build.py
"""
import glob
import hashlib
import os
import platform
import shutil
import subprocess
import sys
import urllib.request
import zipfile

HERE = os.path.dirname(os.path.abspath(__file__))


def _is_classic():
    """True in the classic layout (this folder is <Sofia>/2-c/hosts/pixel, the host lies in the core's own tree)."""
    return os.path.isfile(os.path.join(HERE, '..', '..', 'include', 'sofia.h'))


def _find_c_dir():
    """The core's 2-c folder: SOFIA_SCRIPT_DIR/2-c (the IDE sets it), else the classic place, else the first folder above this one
    that holds it (<dir>/sofia-script/2-c or <dir>/2-c), so the host builds wherever its folder lies."""
    env = os.environ.get('SOFIA_SCRIPT_DIR')
    if env:
        return os.path.join(os.path.normpath(env), '2-c')
    if _is_classic():
        return os.path.normpath(os.path.join(HERE, '..', '..'))
    d = HERE
    for _ in range(6):
        d = os.path.dirname(d)
        for cand in (os.path.join(d, 'sofia-script', '2-c'), os.path.join(d, '2-c')):
            if os.path.isfile(os.path.join(cand, 'include', 'sofia.h')):
                return os.path.normpath(cand)
    return os.path.normpath(os.path.join(HERE, '..', '..'))


C = _find_c_dir()
CC = os.environ.get('CC', 'gcc')

SDL_VERSION = '3.4.20'
SDL_ZIP = f'SDL3-devel-{SDL_VERSION}-mingw.zip'
SDL_URL = f'https://github.com/libsdl-org/SDL/releases/download/release-{SDL_VERSION}/{SDL_ZIP}'
SDL_SHA256 = '5d321d3d2d499cfabad3023921e4b56bbec03558060f4e195ce626d200126442'
CACHE = os.path.join(HERE, '.sdl3')
SDL_DIR = os.path.join(CACHE, f'SDL3-{SDL_VERSION}', 'x86_64-w64-mingw32')

BOX2D_VERSION = '3.2.0'
BOX2D_ZIP = f'box2d-{BOX2D_VERSION}.zip'
BOX2D_URL = f'https://github.com/erincatto/box2d/archive/refs/tags/v{BOX2D_VERSION}.zip'
BOX2D_SHA256 = 'ed94013e8d16b19876757920bfa6d7663358aef8ba9407cc18146da6b714029e'
BOX2D_CACHE = os.path.join(HERE, '.box2d')
BOX2D_DIR = os.path.join(BOX2D_CACHE, f'box2d-{BOX2D_VERSION}')
BOX2D_FLAGS = ['-std=c17', '-O2', '-DNDEBUG', '-ffp-contract=off']


def fetch(url, zpath, sha256, into):
    """url's zip into the folder into (once): its SHA-256 checked, nothing written outside into."""
    os.makedirs(into, exist_ok=True)
    if not os.path.isfile(zpath):
        print('downloading', url)
        with urllib.request.urlopen(url) as r, open(zpath + '.part', 'wb') as f:
            shutil.copyfileobj(r, f)
        os.replace(zpath + '.part', zpath)
    with open(zpath, 'rb') as f:
        digest = hashlib.sha256(f.read()).hexdigest()
    if digest != sha256:
        sys.exit(f'pixel build: {zpath} is not the file expected (sha256 {digest}); delete it and try again')
    root = os.path.realpath(into)
    with zipfile.ZipFile(zpath) as z:
        for info in z.infolist():
            dst = os.path.realpath(os.path.join(into, *info.filename.split('/')))
            if not dst.startswith(root + os.sep):
                sys.exit(f'pixel build: {info.filename} would go outside {into}')
            if info.is_dir():
                continue
            os.makedirs(os.path.dirname(dst), exist_ok=True)
            with z.open(info) as s, open(dst, 'wb') as o:
                shutil.copyfileobj(s, o)


def box2d():
    """(compile flags, the static library): built once for this compiler and these flags"""
    if not os.path.isfile(os.path.join(BOX2D_DIR, 'include', 'box2d', 'box2d.h')):
        fetch(BOX2D_URL, os.path.join(BOX2D_CACHE, BOX2D_ZIP), BOX2D_SHA256, BOX2D_CACHE)
    key = hashlib.sha256(' '.join([CC, BOX2D_VERSION] + BOX2D_FLAGS).encode()).hexdigest()[:12]
    lib = os.path.join(BOX2D_CACHE, f'libbox2d-{key}.a')
    inc = ['-I' + os.path.join(BOX2D_DIR, 'include')]
    if not os.path.isfile(lib):
        objdir = os.path.join(BOX2D_CACHE, f'obj-{key}')
        os.makedirs(objdir, exist_ok=True)
        objs = []
        for c in sorted(glob.glob(os.path.join(BOX2D_DIR, 'src', '*.c'))):
            o = os.path.join(objdir, os.path.splitext(os.path.basename(c))[0] + '.o')
            r = subprocess.run([CC] + BOX2D_FLAGS + inc + ['-I' + os.path.join(BOX2D_DIR, 'src'), '-c', c, '-o', o])
            if r.returncode != 0:
                sys.exit(f'pixel build: Box2D did not compile ({c})')
            objs.append(o)
        r = subprocess.run([os.environ.get('AR', 'ar'), 'rcs', lib + '.part'] + objs)
        if r.returncode != 0:
            sys.exit('pixel build: ar failed for Box2D')
        os.replace(lib + '.part', lib)
    return inc, lib


def sdl_windows():
    """(compile flags, link flags, the DLL) of the SDL3 MinGW package."""
    if not os.path.isfile(os.path.join(SDL_DIR, 'bin', 'SDL3.dll')):
        fetch(SDL_URL, os.path.join(CACHE, SDL_ZIP), SDL_SHA256, CACHE)
    # MinGW ld can lose non-ASCII characters in an absolute -L path. GCC runs in C.
    libdir = os.path.join(SDL_DIR, 'lib')
    if os.path.splitdrive(libdir)[0].lower() == os.path.splitdrive(C)[0].lower():
        libdir = os.path.relpath(libdir, C)
    return (['-I' + os.path.join(SDL_DIR, 'include')], ['-L' + libdir, '-lSDL3'],
            os.path.join(SDL_DIR, 'bin', 'SDL3.dll'))


def sdl_system():
    try:
        cflags = subprocess.run(['pkg-config', '--cflags', 'sdl3'], capture_output=True, text=True, check=True).stdout
        libs = subprocess.run(['pkg-config', '--libs', 'sdl3'], capture_output=True, text=True, check=True).stdout
    except (OSError, subprocess.CalledProcessError):
        sys.exit('pixel build: SDL3 not found (install it so that pkg-config sdl3 finds it)')
    return cflags.split(), libs.split(), None


def main(argv):
    out_dir = os.path.join(C, 'build') if _is_classic() else os.path.join(HERE, 'build')
    if '--out' in argv:
        out_dir = os.path.abspath(argv[argv.index('--out') + 1])
    release = '--release' in argv
    os.makedirs(out_dir, exist_ok=True)
    cflags, libs, dll = sdl_windows() if os.name == 'nt' else sdl_system()
    b2inc, b2lib = box2d()
    exe = os.path.join(out_dir, 'pixel' + ('.exe' if os.name == 'nt' else ''))
    flags = ['-std=c11', '-Wall', '-Wextra', '-Werror', '-ffp-contract=off',
             '-I' + os.path.join(C, 'include'), '-I' + HERE]
    flags += ['-O3', '-DNDEBUG', '-s'] if release else ['-O2', '-g']
    src = sorted(glob.glob(os.path.join(C, 'src', '*.c'))) + [os.path.join(HERE, n) for n in
                                                             ('px_core.c', 'px_dobj.c', 'px_light.c', 'px_body.c', 'px_shape.c', 'px_png.c', 'px_sound.c', 'px_mp3.c',
                                                              'px_font.c', 'px_galmuri.c', 'px_window.c', 'pixel.c')]
    extra = ['-lm', '-lshell32'] if os.name == 'nt' else ['-lm']     # CommandLineToArgvW
    avx2_objs = []
    if platform.machine().lower() in ('x86_64', 'amd64') and os.path.isfile(os.path.join(HERE, 'px_light_avx2.c')):
        avx2_obj = os.path.join(out_dir, 'px_light_avx2.o')
        r_avx = subprocess.run(
            [CC] + flags + ['-DPXL_HAS_AVX2=1', '-mavx2', '-c', os.path.join(HERE, 'px_light_avx2.c'), '-o', avx2_obj],
            cwd=C)
        if r_avx.returncode != 0:
            return r_avx.returncode
        avx2_objs.append(avx2_obj)
        flags = flags + ['-DPXL_HAS_AVX2=1']
    r = subprocess.run([CC] + flags + cflags + b2inc + src + avx2_objs + ['-o', exe, b2lib] + libs + extra, cwd=C)
    for o in avx2_objs:
        try:
            os.remove(o)
        except OSError:
            pass
    if r.returncode != 0:
        return r.returncode
    if dll is not None:
        shutil.copyfile(dll, os.path.join(out_dir, 'SDL3.dll'))
    # the built-in font 'galmuri' (px_galmuri.c) is Galmuri11 under the SIL Open Font License: its license goes
    # with every copy of the program
    shutil.copyfile(os.path.join(HERE, 'fonts', 'Galmuri-OFL.txt'), os.path.join(out_dir, 'Galmuri-OFL.txt'))
    # so do the licenses of Box2D (linked in, MIT) and of the SDL3.dll copied above (zlib)
    shutil.copyfile(os.path.join(BOX2D_DIR, 'LICENSE'), os.path.join(out_dir, 'Box2D-LICENSE.txt'))
    if dll is not None:
        shutil.copyfile(os.path.join(CACHE, f'SDL3-{SDL_VERSION}', 'LICENSE.txt'), os.path.join(out_dir, 'SDL3-LICENSE.txt'))
    print(exe)
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
