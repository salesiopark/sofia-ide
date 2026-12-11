"""Make the Windows release of sofia-ide: one zip with the IDE and the Sofia runtime, nothing to install.

    python tools/make_release.py --runtime sofia-script-<ver>-win-x64.zip [--out DIR] [--no-7z]

1. node tools/pack.js makes the program folder (out/<productName>-win32-x64: the .exe, Electron, resources/app.asar).
2. The sofia-script release zip goes in unpacked, without its top folder, as resources/runtime: Python, the three runners,
   sofia.exe, the examples and the manuals. The IDE looks there when it does not lie in a Sofia folder. When SHA256SUMS.txt
   lies beside the runtime zip (as the sofia-script release has it), the zip is checked against it first. Of its Python the
   parts that nothing run here imports are left out (RUNTIME_LEAVE_OUT: ssl and its OpenSSL, sqlite3; hashlib keeps its
   built-in sha2/md5/sha1/sha3/blake2).
3. README.txt, LICENSE-sofia-ide.txt and licenses/ (those of the libraries inside app.asar) are put at the top.
4. <out>/sofia-ide-<ver>-win-x64.zip (one folder of that name inside), the same as .7z (LZMA2, about a third smaller: 7-Zip or
   NanaZip's 7z on PATH; --no-7z leaves it out) and <out>/SHA256SUMS.txt (default out: dist/).
"""

import argparse
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import zipfile

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

# what the IDE needs of the runtime (ide-main.js: BUNDLED, pythonCommand, listExamples, DOCS_ROOT)
RUNTIME_NEEDS = ['0-AST-interpreter/run.py', '1-bytecode/run.py', '2-c/build/sofia.exe', 'python/python.exe',
                 '예제/sofia-ex', '예제/폴더구조/main.sf', '언어명세.md', '표준함수.md', '표준함수모듈.md']
# what of the runtime's Python is left out (paths inside the runtime): nothing that runs in the IDE imports them (the runners,
# sofia.exe's tools, the pixel host's pixel.py); without them urllib cannot open https and sqlite3 cannot be imported
RUNTIME_LEAVE_OUT = ['python/_ssl.pyd', 'python/libssl-3.dll', 'python/_hashlib.pyd', 'python/libcrypto-3.dll',
                     'python/_sqlite3.pyd', 'python/sqlite3.dll']
LICENSE_RE = re.compile(r'^(licen[cs]e|notices?|thirdpartynotices)', re.I)

README = '''{product} {ver} (Windows x64)
{line}

SofiaScript(.sf) 프로그램을 쓰고 실행하는 IDE다. 설치할 것이 없다. 압축을 푼 폴더에서 "{product}.exe"를 실행한다.
처음 실행할 때 Windows가 "PC 보호" 경고를 띄우면 "추가 정보 > 실행"을 누른다 (서명하지 않은 프로그램이다).

  F5          AST 인터프리터로 실행
  Ctrl+F5     C VM으로 실행
  예제 메뉴   sofia-ex 예제, 폴더구조 예제

SofiaScript 실행 도구가 resources\\runtime에 들어 있다 (sofia-script {rtver}: Python, 실행기 세 개, sofia.exe, 예제, 설명서).
Python을 따로 설치하지 않아도 된다. 크기를 줄이려고 이 Python에서는 ssl(OpenSSL)과 sqlite3을 뺐다.

AI 창은 이 PC에 설치하고 로그인한 Claude Code, Gemini CLI 또는 Codex CLI를 부른다. 이 프로그램들은 들어 있지 않다.

호스트 (pixel, rp2040 등): IDE 왼쪽 활동 막대의 호스트 보기를 열면 GitHub의 sofia-host 목록에서 받을 수 있는 호스트가 보인다.
"내려받아 설치"를 누르고 "지금 다시 시작"을 누른다. (인터넷 없이: https://github.com/salesiopark/sofia-host 에서 연결된 각
호스트 저장소 릴리스의 zip을 %APPDATA%\\{product}\\plugins\\ 에 풀어 plugins\\pixel 처럼 되게 하고 호스트 보기에서 설치한다.)

설정과 최근 폴더는 %APPDATA%\\{product}\\ 에 저장된다. 지우려면 그 폴더와 압축을 푼 폴더를 지운다.

들어 있는 것과 라이선스
  {product}.exe, resources\\app.asar     IDE (MIT: LICENSE-sofia-ide.txt)
  resources\\runtime\\                    sofia-script (MIT: resources\\runtime\\LICENSE)
  resources\\runtime\\python\\             python.org의 embeddable Python (PSF: resources\\runtime\\python\\LICENSE.txt)
  licenses\\                             IDE에 든 라이브러리: {libs}
  LICENSE, LICENSES.chromium.html       Electron, Chromium

소스와 문서: https://github.com/salesiopark/sofia-ide
'''


def sha256(path):
    h = hashlib.sha256()
    with open(path, 'rb') as f:
        for block in iter(lambda: f.read(1 << 20), b''):
            h.update(block)
    return h.hexdigest()


def check_runtime_zip(path):
    """The runtime zip's version, after checking it against the SHA256SUMS.txt beside it (when there is one)."""
    m = re.search(r'^sofia-script-(\d+\.\d+\.\d+)-win-x64\.zip$', os.path.basename(path))
    if not m:
        sys.exit('--runtime: expected sofia-script-X.Y.Z-win-x64.zip (the sofia-script release)')
    sums = os.path.join(os.path.dirname(os.path.abspath(path)), 'SHA256SUMS.txt')
    if os.path.isfile(sums):
        with open(sums, encoding='ascii') as f:
            want = {name.strip(): digest for digest, name in (line.split(None, 1) for line in f if line.strip())}
        if os.path.basename(path) not in want:
            sys.exit(f'{sums} has no line for {os.path.basename(path)}')
        if sha256(path) != want[os.path.basename(path)]:
            sys.exit(f'{os.path.basename(path)} does not match {sums}')
        print(f'runtime zip checked against {sums}')
    return m.group(1)


def unpack_runtime(zpath, dest):
    """The zip's one top folder, unpacked as `dest`, without RUNTIME_LEAVE_OUT."""
    with zipfile.ZipFile(zpath) as z:
        names = [i.filename for i in z.infolist()]
        tops = {n.split('/', 1)[0] for n in names}
        if len(tops) != 1:
            sys.exit(f'the runtime zip should have one top folder, not {sorted(tops)}')
        top = tops.pop() + '/'
        left_out = set()
        for info in z.infolist():
            rel = info.filename[len(top):]
            if not rel or info.is_dir():
                continue
            if rel.startswith('/') or '..' in rel.split('/') or ':' in rel:
                sys.exit(f'a strange path in the runtime zip: {info.filename}')
            if rel in RUNTIME_LEAVE_OUT:
                left_out.add(rel)
                continue
            out = os.path.join(dest, *rel.split('/'))
            os.makedirs(os.path.dirname(out), exist_ok=True)
            with z.open(info) as src, open(out, 'wb') as dst:
                shutil.copyfileobj(src, dst)
    missing = [p for p in RUNTIME_NEEDS if not os.path.exists(os.path.join(dest, *p.split('/')))]
    if missing:
        sys.exit('the runtime lacks what the IDE needs: ' + ', '.join(missing))
    if left_out != set(RUNTIME_LEAVE_OUT):           # (a runtime of another Python: look at the list again)
        sys.exit('the runtime has not all of RUNTIME_LEAVE_OUT: ' + ', '.join(sorted(set(RUNTIME_LEAVE_OUT) - left_out)))


def main():
    ap = argparse.ArgumentParser(description=__doc__.split('\n')[0])
    ap.add_argument('--runtime', required=True, help='sofia-script-X.Y.Z-win-x64.zip (the sofia-script release)')
    ap.add_argument('--out', default=os.path.join(ROOT, 'dist'))
    ap.add_argument('--no-7z', action='store_true', help='make only the zip')
    args = ap.parse_args()

    with open(os.path.join(ROOT, 'package.json'), encoding='utf-8') as f:
        pkg = json.load(f)
    ver, product = pkg['version'], pkg['productName']
    rtver = check_runtime_zip(args.runtime)
    sevenzip = None if args.no_7z else shutil.which('7z') or next(
        (p for p in (os.path.join(os.environ.get(v, ''), '7-Zip', '7z.exe') for v in ('ProgramFiles', 'ProgramFiles(x86)'))
         if os.path.isfile(p)), None)
    if not args.no_7z and not sevenzip:
        sys.exit('no 7z (7-Zip or NanaZip) on PATH: install one, or give --no-7z')

    # 1. the program folder
    subprocess.run(['node', os.path.join(ROOT, 'tools', 'pack.js')], cwd=ROOT, check=True)
    app = os.path.join(ROOT, 'out', f'{product}-win32-x64')
    if not os.path.isfile(os.path.join(app, f'{product}.exe')):
        sys.exit(f'pack.js made no {product}.exe in {app}')

    # 2. the runtime beside app.asar
    unpack_runtime(args.runtime, os.path.join(app, 'resources', 'runtime'))

    # 3. the notes at the top
    libs = []
    for dep in sorted(pkg.get('dependencies', {})):
        src = os.path.join(ROOT, 'node_modules', dep)
        found = [n for n in sorted(os.listdir(src)) if LICENSE_RE.match(n) and os.path.isfile(os.path.join(src, n))]
        if not found:
            sys.exit(f'node_modules/{dep} has no license file')
        os.makedirs(os.path.join(app, 'licenses', dep), exist_ok=True)
        for n in found:
            shutil.copyfile(os.path.join(src, n), os.path.join(app, 'licenses', dep, n))
        libs.append(dep)
    shutil.copyfile(os.path.join(ROOT, 'LICENSE'), os.path.join(app, 'LICENSE-sofia-ide.txt'))
    title = f'{product} {ver} (Windows x64)'
    readme = README.format(product=product, ver=ver, line='=' * len(title), rtver=rtver, libs=', '.join(libs))
    with open(os.path.join(app, 'README.txt'), 'w', encoding='utf-8', newline='\r\n') as f:
        f.write(readme)

    # 4. the zip (and the 7z)
    top = f'sofia-ide-{ver}-win-x64'
    os.makedirs(args.out, exist_ok=True)
    for d, dirs, files in os.walk(app):           # (Python's caches, if anything ran the runtime in place)
        if '__pycache__' in dirs:
            shutil.rmtree(os.path.join(d, '__pycache__'))
            dirs.remove('__pycache__')
    zpath = os.path.join(args.out, top + '.zip')
    part = zpath + '.part'                    # a failed run leaves no zip that looks finished
    count = 0
    with zipfile.ZipFile(part, 'w', zipfile.ZIP_DEFLATED, compresslevel=9) as z:
        for d, dirs, files in os.walk(app):
            dirs.sort()
            for n in sorted(files):
                full = os.path.join(d, n)
                rel = os.path.relpath(full, app).replace(os.sep, '/')
                if '__pycache__' in rel or rel.endswith('.pyc'):
                    continue
                z.write(full, f'{top}/{rel}')
                count += 1
    os.replace(part, zpath)
    made = [zpath]
    if sevenzip:
        spath = os.path.join(args.out, top + '.7z')
        for p in (spath, spath + '.part'):
            if os.path.exists(p):
                os.remove(p)
        named = os.path.join(os.path.dirname(app), top)   # (the folder inside is named as in the zip)
        if os.path.exists(named):
            shutil.rmtree(named)
        os.rename(app, named)
        try:
            subprocess.run([sevenzip, 'a', '-t7z', '-mx=9', '-m0=lzma2', '-mmt=on', '-bd', '-bso0', '-bsp0',
                            os.path.abspath(spath + '.part'), top], cwd=os.path.dirname(named), check=True)
        finally:
            os.rename(named, app)
        os.replace(spath + '.part', spath)
        made.append(spath)
    sums = {p: sha256(p) for p in made}
    with open(os.path.join(args.out, 'SHA256SUMS.txt'), 'w', encoding='ascii', newline='\n') as f:
        for p in made:
            f.write(f'{sums[p]}  {os.path.basename(p)}\n')
    print(f'{count} files, runtime: sofia-script {rtver}')
    for p in made:
        print(f'{p}\n  {os.path.getsize(p) / 1e6:.1f} MB, sha256 {sums[p]}')


if __name__ == '__main__':
    main()
