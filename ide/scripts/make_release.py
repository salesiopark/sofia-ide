"""Build a portable Windows x64 .7z release of Sofia Pixel IDE (Tauri v2 + Rust + embedded Pixel host).

Usage:
    python ide/scripts/make_release.py [--stage-only DIR] [--out DIR] [--python DIR] [--sofia-script DIR]

Release layout inside sofia-ide-pixel-<ver>-win-x64.7z:
    sofia-ide-pixel-<ver>-win-x64/
      Sofia Pixel IDE.exe        Tauri v2 + Rust native GUI executable
      WebView2Loader.dll         WebView2 loader DLL
      README.txt
      LICENSE
      규격.md
      runtime-manifest.json
      licenses/                  Third-party frontend licenses (Monaco, marked, DOMPurify, ...)
      runtime/
        python/                  Embeddable Python (without unused ssl/sqlite3)
        sofia.py
        0-AST-interpreter/
        1-bytecode/
        2-c/build/sofia.exe
        예제/
        언어명세.md, 표준함수.md, 표준함수모듈.md, LICENSE
        pixel/
          pixel.py
          build/pixel.exe, SDL3.dll, pixel.hostlist, *-LICENSE.txt, Galmuri-OFL.txt
          examples/pixel-ex/
          lib/ui/
          docs/pixel모듈-명세.md
          규격.md
          LICENSE
"""

import argparse
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
IDE_ROOT = os.path.dirname(SCRIPT_DIR)
REPO_ROOT = os.path.dirname(IDE_ROOT)
SOFIA_ROOT = os.path.dirname(REPO_ROOT)

PYTHON_LEAVE_OUT = {
    '_ssl.pyd', 'libssl-3.dll', '_hashlib.pyd', 'libcrypto-3.dll',
    '_sqlite3.pyd', 'sqlite3.dll',
}
LICENSE_RE = re.compile(r'^(licen[cs]e|notices?|thirdpartynotices)', re.I)

README_TXT = '''{product} {ver} (Windows x64)
{line}

SofiaScript(.sf)와 2D Pixel 게임 호스트가 하나로 통합된 전용 IDE입니다 (Tauri v2 + Rust 네이티브 백엔드).
설치할 것이 없으며, 압축을 푼 폴더에서 "{product}.exe"를 바로 실행하면 됩니다.

  F5          지금 파일 실행 (Pixel 게임은 자동으로 Pixel 창에서 실행)
  F6          프로젝트 실행 (main.sf)
  Ctrl+F5     C VM으로 실행
  Shift+F5    실행 멈춤
  Ctrl+Shift+D 새 도트 그림 만들기

내장 구성:
  - SofiaScript {rtver} (AST 인터프리터 · 바이트코드 컴파일러 · C VM sofia.exe · embeddable Python)
  - Pixel 2D 게임 호스트 (AVX2 조명 최적화 pixel.exe · SDL3 · 도트/Shape/복합개체 편집기 · pixel.ui · 예제)

참고:
  - 서명하지 않은 프로그램이라 처음 실행할 때 Windows "PC 보호" 경고를 띄우면 "추가 정보 > 실행"을 누르세요.
  - Windows 10/11 기본 내장 Microsoft Edge WebView2 런타임을 사용합니다.
    (구형 PC에서 WebView2가 없으면 https://developer.microsoft.com/microsoft-edge/webview2/ 에서 설치하세요.)
  - AI 창은 이 PC에 설치하고 로그인한 Claude Code, Gemini CLI(또는 agy), Codex CLI를 호출합니다.
  - 설정과 도트 복구 초안은 %APPDATA%\\dev.sofia.ide-pixel\\ 에 저장됩니다.

소스와 문서: https://github.com/salesiopark/sofia-ide-pixel
'''


def sha256_file(path):
    h = hashlib.sha256()
    with open(path, 'rb') as f:
        for chunk in iter(lambda: f.read(1 << 20), b''):
            h.update(chunk)
    return h.hexdigest()


def read_sofia_version(sofia_script_dir):
    py = os.path.join(sofia_script_dir, 'sofia.py')
    if os.path.isfile(py):
        with open(py, encoding='utf-8') as f:
            for line in f:
                if line.startswith('VERSION = '):
                    return line.split('=', 1)[1].strip().strip("'\"")
    return 'unknown'


def copy_tree_filtered(src, dst, skip_dirs=None, skip_files=None):
    skip_dirs = set(skip_dirs or ())
    skip_files = set(skip_files or ())
    os.makedirs(dst, exist_ok=True)
    for root, dirs, files in os.walk(src):
        dirs[:] = [d for d in dirs if d not in skip_dirs and not d.startswith('.')]
        rel = os.path.relpath(root, src)
        out_dir = dst if rel == '.' else os.path.join(dst, rel)
        os.makedirs(out_dir, exist_ok=True)
        for fn in files:
            if fn in skip_files or fn.endswith(('.pyc', '.pyo', '.o', '.obj', '.sfc')):
                continue
            shutil.copy2(os.path.join(root, fn), os.path.join(out_dir, fn))


def find_7z():
    found = shutil.which('7z')
    if found:
        return found
    for env_var in ('ProgramFiles', 'ProgramFiles(x86)'):
        cand = os.path.join(os.environ.get(env_var, ''), '7-Zip', '7z.exe')
        if os.path.isfile(cand):
            return cand
    return None


def find_embedded_python(given):
    cands = []
    if given:
        cands.append(given)
    cands.extend([
        os.path.join(IDE_ROOT, 'runtime', 'python'),
        os.path.join(SOFIA_ROOT, 'sofia-ide', 'out', 'Sofia Core IDE-win32-x64', 'resources', 'runtime', 'python'),
    ])
    for c in cands:
        if os.path.isfile(os.path.join(c, 'python.exe')):
            return c
    sys.exit('embeddable Python folder not found (pass --python DIR)')


def find_node_modules():
    for c in (os.path.join(IDE_ROOT, 'node_modules'), os.path.join(SOFIA_ROOT, 'sofia-ide', 'node_modules')):
        if os.path.isdir(c):
            return c
    return None


def stage_release(stage_top, pkg, sofia_script_dir, python_dir):
    ver = pkg['version']
    product = pkg['productName']
    rtver = read_sofia_version(sofia_script_dir)

    exe_src = os.path.join(IDE_ROOT, 'out', 'ide-pixel.exe')
    dll_src = os.path.join(IDE_ROOT, 'out', 'WebView2Loader.dll')
    if not os.path.isfile(exe_src):
        sys.exit(f'release binary not found: {exe_src} (run `npm run build` first)')

    os.makedirs(stage_top, exist_ok=True)
    exe_dst = os.path.join(stage_top, f'{product}.exe')
    shutil.copy2(exe_src, exe_dst)
    if os.path.isfile(dll_src):
        shutil.copy2(dll_src, os.path.join(stage_top, 'WebView2Loader.dll'))

    # Top-level docs
    shutil.copy2(os.path.join(REPO_ROOT, 'LICENSE'), os.path.join(stage_top, 'LICENSE'))
    guide_src = os.path.join(REPO_ROOT, '규격.md')
    if os.path.isfile(guide_src):
        shutil.copy2(guide_src, os.path.join(stage_top, '규격.md'))
    title = f'{product} {ver} (Windows x64)'
    with open(os.path.join(stage_top, 'README.txt'), 'w', encoding='utf-8', newline='\r\n') as f:
        f.write(README_TXT.format(product=product, ver=ver, line='=' * len(title), rtver=rtver))

    # Runtime: Python + sofia-script
    rt_dir = os.path.join(stage_top, 'runtime')
    copy_tree_filtered(python_dir, os.path.join(rt_dir, 'python'),
                       skip_dirs={'__pycache__'}, skip_files=PYTHON_LEAVE_OUT)
    for sub in ('0-AST-interpreter', '1-bytecode'):
        copy_tree_filtered(os.path.join(sofia_script_dir, sub), os.path.join(rt_dir, sub),
                           skip_dirs={'__pycache__', 'test', 'tests', 'build'})
    sofia_exe_src = os.path.join(sofia_script_dir, '2-c', 'build', 'sofia.exe')
    if not os.path.isfile(sofia_exe_src):
        sys.exit(f'sofia.exe not found: {sofia_exe_src}')
    os.makedirs(os.path.join(rt_dir, '2-c', 'build'), exist_ok=True)
    shutil.copy2(sofia_exe_src, os.path.join(rt_dir, '2-c', 'build', 'sofia.exe'))
    for f in ('sofia.py', '언어명세.md', '표준함수.md', '표준함수모듈.md', 'LICENSE'):
        sp = os.path.join(sofia_script_dir, f)
        if os.path.isfile(sp):
            shutil.copy2(sp, os.path.join(rt_dir, f))
    for ex_sub in ('sofia-ex', '폴더구조'):
        sp = os.path.join(sofia_script_dir, '예제', ex_sub)
        if os.path.isdir(sp):
            copy_tree_filtered(sp, os.path.join(rt_dir, '예제', ex_sub), skip_dirs={'__pycache__', 'build'})

    # Runtime: embedded Pixel host
    px_src = os.path.join(IDE_ROOT, 'sofia-host-pixel')
    px_dst = os.path.join(rt_dir, 'pixel')
    os.makedirs(os.path.join(px_dst, 'build'), exist_ok=True)
    shutil.copy2(os.path.join(px_src, 'pixel.py'), os.path.join(px_dst, 'pixel.py'))
    shutil.copy2(os.path.join(px_src, 'LICENSE'), os.path.join(px_dst, 'LICENSE'))
    if os.path.isfile(guide_src):
        shutil.copy2(guide_src, os.path.join(px_dst, '규격.md'))
    for b in ('pixel.exe', 'SDL3.dll', 'pixel.hostlist', 'SDL3-LICENSE.txt', 'Box2D-LICENSE.txt', 'Galmuri-OFL.txt'):
        bp = os.path.join(px_src, 'build', b)
        if not os.path.isfile(bp):
            sys.exit(f'missing pixel runtime file: {bp}')
        shutil.copy2(bp, os.path.join(px_dst, 'build', b))
    spec_src = os.path.join(px_src, 'docs', 'pixel모듈-명세.md')
    if os.path.isfile(spec_src):
        os.makedirs(os.path.join(px_dst, 'docs'), exist_ok=True)
        shutil.copy2(spec_src, os.path.join(px_dst, 'docs', 'pixel모듈-명세.md'))
    copy_tree_filtered(os.path.join(px_src, 'examples', 'pixel-ex'),
                       os.path.join(px_dst, 'examples', 'pixel-ex'),
                       skip_dirs={'__pycache__', 'build'})
    copy_tree_filtered(os.path.join(px_src, 'lib', 'ui'),
                       os.path.join(px_dst, 'lib', 'ui'),
                       skip_dirs={'__pycache__', 'build'})

    # Third-party JS licenses
    nm = find_node_modules()
    if nm:
        for dep in sorted(pkg.get('dependencies', {})):
            dsrc = os.path.join(nm, dep)
            if not os.path.isdir(dsrc):
                continue
            found = [n for n in sorted(os.listdir(dsrc)) if LICENSE_RE.match(n) and os.path.isfile(os.path.join(dsrc, n))]
            if found:
                os.makedirs(os.path.join(stage_top, 'licenses', dep), exist_ok=True)
                for n in found:
                    shutil.copy2(os.path.join(dsrc, n), os.path.join(stage_top, 'licenses', dep, n))

    # Runtime manifest
    manifest = {
        'product': product,
        'version': ver,
        'sofiaScriptVersion': rtver,
        'files': {
            f'{product}.exe': sha256_file(exe_dst),
            'runtime/2-c/build/sofia.exe': sha256_file(os.path.join(rt_dir, '2-c', 'build', 'sofia.exe')),
            'runtime/pixel/build/pixel.exe': sha256_file(os.path.join(px_dst, 'build', 'pixel.exe')),
            'runtime/pixel/build/SDL3.dll': sha256_file(os.path.join(px_dst, 'build', 'SDL3.dll')),
        },
    }
    with open(os.path.join(stage_top, 'runtime-manifest.json'), 'w', encoding='utf-8', newline='\n') as f:
        json.dump(manifest, f, indent=2, ensure_ascii=False)
        f.write('\n')

    return rtver


def main():
    ap = argparse.ArgumentParser(description='Build portable Windows x64 .7z release of Sofia Pixel IDE')
    ap.add_argument('--out', default=os.path.join(IDE_ROOT, 'dist'))
    ap.add_argument('--python', default=None, help='Path to embeddable python directory')
    ap.add_argument('--sofia-script', default=os.path.join(SOFIA_ROOT, 'sofia-script'))
    ap.add_argument('--stage-only', default=None, help='Stage unpacked release folder here without invoking 7z')
    args = ap.parse_args()

    with open(os.path.join(IDE_ROOT, 'package.json'), encoding='utf-8') as f:
        pkg = json.load(f)
    ver = pkg['version']
    top = f'sofia-ide-pixel-{ver}-win-x64'
    python_dir = find_embedded_python(args.python)

    if args.stage_only:
        stage_top = os.path.join(os.path.abspath(args.stage_only), top)
        if os.path.exists(stage_top):
            shutil.rmtree(stage_top)
        rtver = stage_release(stage_top, pkg, os.path.abspath(args.sofia_script), python_dir)
        count = sum(len(files) for _, _, files in os.walk(stage_top))
        print(f'Staged {count} files (sofia-script {rtver}) -> {stage_top}')
        return

    sevenzip = find_7z()
    if not sevenzip:
        sys.exit('7z (7-Zip or NanaZip) not found on PATH')

    os.makedirs(args.out, exist_ok=True)
    archive_path = os.path.join(args.out, f'{top}.7z')
    part_path = archive_path + '.part'
    for p in (archive_path, part_path):
        if os.path.exists(p):
            os.remove(p)

    work = tempfile.mkdtemp(prefix='sofia-pixel-release-')
    try:
        stage_top = os.path.join(work, top)
        rtver = stage_release(stage_top, pkg, os.path.abspath(args.sofia_script), python_dir)
        count = sum(len(files) for _, _, files in os.walk(stage_top))
        subprocess.run([sevenzip, 'a', '-t7z', '-mx=9', '-m0=lzma2', '-mmt=on', '-bd', '-bso0', '-bsp0',
                        os.path.abspath(part_path), top], cwd=work, check=True)
    finally:
        shutil.rmtree(work, ignore_errors=True)

    os.replace(part_path, archive_path)
    digest = sha256_file(archive_path)
    with open(os.path.join(args.out, 'SHA256SUMS.txt'), 'w', encoding='ascii', newline='\n') as f:
        f.write(f'{digest}  {os.path.basename(archive_path)}\n')
    print(f'{count} files, runtime: sofia-script {rtver}')
    print(f'{archive_path}\n  {os.path.getsize(archive_path) / 1e6:.2f} MB, sha256 {digest}')


if __name__ == '__main__':
    main()
