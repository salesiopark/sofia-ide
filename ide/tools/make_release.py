"""Make the Windows release of sofia-ide: one .7z archive with a clean root launcher and bin/ folder, nothing to install.

    python tools/make_release.py --runtime sofia-script-<ver>-win-x64.zip [--out DIR]

Release folder layout when unpacked:
    sofia-ide-<ver>-win-x64/
      Sofia Core IDE.exe        tiny native Win32 launcher (assets/icon.ico embedded) -> bin\\Sofia Core IDE.exe
      bin/                      Electron runtime, resources/app.asar, resources/runtime, README.txt, licenses

Steps:
1. node tools/pack.js makes the program folder (out/<productName>-win32-x64: the .exe, Electron, resources/app.asar).
2. The sofia-script release zip goes in unpacked, without its top folder, as bin/resources/runtime: Python, the three
   runners, sofia.exe, the examples and the manuals. When SHA256SUMS.txt lies beside the runtime zip, the zip is checked
   against it first. RUNTIME_LEAVE_OUT drops unused Python parts (ssl/OpenSSL, sqlite3).
3. README.txt, LICENSE-sofia-ide.txt and licenses/ (those of the libraries inside app.asar) are placed inside bin/.
4. tools/launcher.c is compiled (gcc + windres) with assets/icon.ico into the root <productName>.exe.
5. <out>/sofia-ide-<ver>-win-x64.7z (LZMA2 via 7-Zip or NanaZip) and <out>/SHA256SUMS.txt (default out: dist/).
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

SofiaScript(.sf) 프로그램을 쓰고 실행하는 IDE다. 설치할 것이 없다.
압축을 푼 폴더의 "{product}.exe"를 실행한다. 실행에 필요한 모든 파일은 bin\\ 폴더에 들어 있다.
처음 실행할 때 Windows가 "PC 보호" 경고를 띄우면 "추가 정보 > 실행"을 누른다 (서명하지 않은 프로그램이다).

  F5          AST 인터프리터로 실행
  Ctrl+F5     C VM으로 실행
  예제 메뉴   sofia-ex 예제, 폴더구조 예제

SofiaScript 실행 도구가 bin\\resources\\runtime에 들어 있다 (sofia-script {rtver}: Python, 실행기 세 개, sofia.exe, 예제, 설명서).
Python을 따로 설치하지 않아도 된다. 크기를 줄이려고 이 Python에서는 ssl(OpenSSL)과 sqlite3을 뺐다.

AI 창은 이 PC에 설치하고 로그인한 Claude Code, Gemini CLI 또는 Codex CLI를 부른다. 이 프로그램들은 들어 있지 않다.

호스트 (pixel, rp2040 등): IDE 왼쪽 활동 막대의 호스트 보기를 열면 GitHub의 sofia-host 목록에서 받을 수 있는 호스트가 보인다.
"내려받아 설치"를 누르고 "지금 다시 시작"을 누른다. (인터넷 없이: https://github.com/salesiopark/sofia-host 에서 연결된 각
호스트 저장소 릴리스의 zip을 %APPDATA%\\{product}\\plugins\\ 에 풀어 plugins\\pixel 처럼 되게 하고 호스트 보기에서 설치한다.)

설정과 최근 폴더는 %APPDATA%\\{product}\\ 에 저장된다. 지우려면 그 폴더와 압축을 푼 폴더를 지운다.

들어 있는 것과 라이선스
  {product}.exe                              실행 런처 (MIT: bin\\LICENSE-sofia-ide.txt)
  bin\\{product}.exe, bin\\resources\\app.asar  IDE 본체 (MIT: bin\\LICENSE-sofia-ide.txt)
  bin\\resources\\runtime\\                    sofia-script (MIT: bin\\resources\\runtime\\LICENSE)
  bin\\resources\\runtime\\python\\             python.org의 embeddable Python (PSF: bin\\resources\\runtime\\python\\LICENSE.txt)
  bin\\licenses\\                             IDE에 든 라이브러리: {libs}
  bin\\LICENSE, bin\\LICENSES.chromium.html    Electron, Chromium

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


def find_7z():
    found = shutil.which('7z')
    if found:
        return found
    for env_var in ('ProgramFiles', 'ProgramFiles(x86)'):
        cand = os.path.join(os.environ.get(env_var, ''), '7-Zip', '7z.exe')
        if os.path.isfile(cand):
            return cand
    return None


def _rc_escape(s):
    return s.replace('\\', '\\\\').replace('"', '""')


def build_launcher(out_exe, product, ver, pkg_name, copyright_line, holder):
    """Compile tools/launcher.c + assets/icon.ico into a tiny standalone Win32 GUI launcher .exe.

    Uses an ASCII temporary directory so MinGW gcc/windres never fails on non-ASCII workspace paths.
    """
    gcc = shutil.which('gcc')
    windres = shutil.which('windres')
    if not gcc or not windres:
        sys.exit('gcc and windres (MinGW-w64) are required on PATH to build the root launcher .exe')

    launcher_src = os.path.join(ROOT, 'tools', 'launcher.c')
    icon_src = os.path.join(ROOT, 'assets', 'icon.ico')
    if not os.path.isfile(launcher_src):
        sys.exit(f'launcher source not found: {launcher_src}')
    if not os.path.isfile(icon_src):
        sys.exit(f'icon file not found: {icon_src}')

    nums = [int(x) for x in re.findall(r'\d+', ver)[:4]]
    while len(nums) < 4:
        nums.append(0)
    ver_csv = ','.join(str(x) for x in nums)

    rc_text = f'''#include <winver.h>
1 ICON "icon.ico"

1 VERSIONINFO
FILEVERSION {ver_csv}
PRODUCTVERSION {ver_csv}
FILEOS VOS__WINDOWS32
FILETYPE VFT_APP
BEGIN
    BLOCK "StringFileInfo"
    BEGIN
        BLOCK "040904B0"
        BEGIN
            VALUE "CompanyName", "{_rc_escape(holder)}"
            VALUE "FileDescription", "{_rc_escape(product)}"
            VALUE "FileVersion", "{_rc_escape(ver)}"
            VALUE "InternalName", "{_rc_escape(pkg_name)}"
            VALUE "LegalCopyright", "{_rc_escape(copyright_line)}"
            VALUE "OriginalFilename", "{_rc_escape(product)}.exe"
            VALUE "ProductName", "{_rc_escape(product)}"
            VALUE "ProductVersion", "{_rc_escape(ver)}"
        END
    END
    BLOCK "VarFileInfo"
    BEGIN
        VALUE "Translation", 0x0409, 1200
    END
END
'''

    td = tempfile.mkdtemp(prefix='sofia-launcher-')
    try:
        shutil.copyfile(launcher_src, os.path.join(td, 'launcher.c'))
        shutil.copyfile(icon_src, os.path.join(td, 'icon.ico'))
        with open(os.path.join(td, 'launcher.rc'), 'w', encoding='utf-8', newline='\n') as f:
            f.write(rc_text)
        subprocess.run([windres, 'launcher.rc', '-O', 'coff', '-o', 'launcher.res'], cwd=td, check=True)
        out_tmp = os.path.join(td, 'launcher.exe')
        subprocess.run([
            gcc, '-std=c11', '-Wall', '-Wextra', '-Os', '-s',
            '-mwindows', '-municode',
            f'-DSOFIA_TARGET_EXE=L"{product}.exe"',
            'launcher.c', 'launcher.res',
            '-o', out_tmp,
        ], cwd=td, check=True)
        os.makedirs(os.path.dirname(os.path.abspath(out_exe)), exist_ok=True)
        shutil.copyfile(out_tmp, out_exe)
    finally:
        shutil.rmtree(td, ignore_errors=True)


def main():
    ap = argparse.ArgumentParser(description=__doc__.split('\n')[0])
    ap.add_argument('--runtime', required=True, help='sofia-script-X.Y.Z-win-x64.zip (the sofia-script release)')
    ap.add_argument('--out', default=os.path.join(ROOT, 'dist'))
    args = ap.parse_args()

    with open(os.path.join(ROOT, 'package.json'), encoding='utf-8') as f:
        pkg = json.load(f)
    ver, product, pkg_name = pkg['version'], pkg['productName'], pkg['name']
    with open(os.path.join(ROOT, 'LICENSE'), encoding='utf-8') as f:
        lic_text = f.read()
    m_copy = re.search(r'^Copyright .*$', lic_text, re.M)
    copyright_line = m_copy.group(0) if m_copy else ''
    holder = re.sub(r'^Copyright\s*(\(c\))?\s*[\d-]+\s*', '', copyright_line, flags=re.I)

    rtver = check_runtime_zip(args.runtime)
    sevenzip = find_7z()
    if not sevenzip:
        sys.exit('no 7z (7-Zip or NanaZip) on PATH: install 7-Zip or NanaZip to build the .7z release')

    # 1. build into an isolated temporary folder so a running IDE in out/ never locks the release build
    top = f'sofia-ide-{ver}-win-x64'
    os.makedirs(args.out, exist_ok=True)
    spath = os.path.join(args.out, top + '.7z')
    part = spath + '.part'
    for p in (spath, part):
        if os.path.exists(p):
            os.remove(p)

    work = tempfile.mkdtemp(prefix='sofia-release-')
    try:
        pack_out = os.path.join(work, 'pack')
        subprocess.run(['node', os.path.join(ROOT, 'tools', 'pack.js'), '--out', pack_out], cwd=ROOT, check=True)
        app = os.path.join(pack_out, f'{product}-win32-x64')
        if not os.path.isfile(os.path.join(app, f'{product}.exe')):
            sys.exit(f'pack.js made no {product}.exe in {app}')

        # 2. the runtime beside app.asar (bin/resources/runtime)
        unpack_runtime(args.runtime, os.path.join(app, 'resources', 'runtime'))

        # 3. notes and licenses inside bin/ (so the release root holds only the launcher .exe + bin/)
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

        for d, dirs, files in os.walk(app):           # (Python's caches, if anything ran the runtime in place)
            if '__pycache__' in dirs:
                shutil.rmtree(os.path.join(d, '__pycache__'))
                dirs.remove('__pycache__')
            for n in files:
                if n.endswith('.pyc'):
                    os.remove(os.path.join(d, n))

        # 4. assemble release tree (<top>/<product>.exe + <top>/bin/...) and pack .7z only
        stage_root = os.path.join(work, 'stage')
        stage_top = os.path.join(stage_root, top)
        os.makedirs(stage_top, exist_ok=True)
        launcher_exe = os.path.join(stage_top, f'{product}.exe')
        build_launcher(launcher_exe, product, ver, pkg_name, copyright_line, holder)

        stage_bin = os.path.join(stage_top, 'bin')
        os.rename(app, stage_bin)
        count = sum(len(files) for _, _, files in os.walk(stage_top))
        subprocess.run([sevenzip, 'a', '-t7z', '-mx=9', '-m0=lzma2', '-mmt=on', '-bd', '-bso0', '-bsp0',
                        os.path.abspath(part), top], cwd=stage_root, check=True)
    finally:
        shutil.rmtree(work, ignore_errors=True)

    os.replace(part, spath)
    digest = sha256(spath)
    with open(os.path.join(args.out, 'SHA256SUMS.txt'), 'w', encoding='ascii', newline='\n') as f:
        f.write(f'{digest}  {os.path.basename(spath)}\n')
    print(f'{count} files, runtime: sofia-script {rtver}')
    print(f'{spath}\n  {os.path.getsize(spath) / 1e6:.1f} MB, sha256 {digest}')


if __name__ == '__main__':
    main()
