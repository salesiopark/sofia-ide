# sofia-ide

Sofia IDE의 **core**다. Sofia 파일을 편집하고(Monaco, TextMate 문법, 자동완성), F5·F6·Ctrl+F5로 AST 인터프리터와 C VM에서 실행하고, 오류가 난 줄로 가고, AI 창(Claude·Gemini·Codex)을 쓴다. **플러그인 없이 혼자서 돈다.**

pixel 게임, 도트·Shape·복합개체 편집기, Arduino 같은 것은 core가 모른다. 그런 것은 **호스트 플러그인**으로 설치한다(왼쪽 활동 막대의 호스트 보기).

| 폴더 | 무엇 |
|---|---|
| `sofia-ide/` (여기) | core IDE. `npm start`로 혼자 실행 |
| `../sofia-host-pixel/` | pixel 게임 호스트, 도트·Shape·복합개체 편집기([IDE 기능 안내](https://github.com/salesiopark/sofia-host-pixel/blob/main/docs/ide/IDE.md)) |
| `../sofia-host-chaino/` | MCU 보드 호스트 패키지 모음 (`hosts/rp2040/` 등) |
| `../sofia-host/` | 공식 호스트 레지스트리 (`catalog.json`) |

왜 이렇게 나눴는지, 갈림길의 선택, 검토 결과, 남은 일은 [설계 문서](docs/sofia-ide-ide-pixel-분리-설계.md)에 있다. 그때는 core에 pixel을 내장한 제품 ide-pixel이 따로 있었다. 호스트 보기에서 설치할 수 있게 되어 2026-12-11에 없앴다.

**의존은 한 방향이다.** 플러그인은 core를 쓰지만 core는 플러그인을 모른다. `core/test/dependency.test.js`가 지킨다: 코드(주석 제외)에 pixel 낱말이 없는지, core 밖의 파일을 `require`하지 않는지, `index.html`이 core의 파일만 싣는지, preload가 core의 메인이 답하는 채널만 부르는지, core가 플러그인 없이 시작하는지.

## Windows 프로그램으로 받기

[Releases](https://github.com/salesiopark/sofia-ide/releases/latest)에서 `sofia-ide-<버전>-win-x64.7z`(Windows 11 23H2 이상의 탐색기, 7-Zip, NanaZip으로 푼다)을 받아 압축을 풀고 루트 폴더의 `Sofia Core IDE.exe`를 실행한다. 실행에 필요한 파일은 모두 `bin\` 폴더에 들어 있어 설치할 것이 없다. SofiaScript 실행 도구가 `bin\resources\runtime`에 들어 있다(sofia-script 릴리스: Python, 실행기 세 개, `sofia.exe`, 예제, 설명서).

- 서명하지 않은 프로그램이라 처음 실행할 때 Windows가 "PC 보호" 경고를 띄울 수 있다("추가 정보 → 실행").
- 받은 파일은 같은 릴리스의 `SHA256SUMS.txt`로 확인할 수 있다: `certutil -hashfile sofia-ide-<버전>-win-x64.7z SHA256`.
- AI 창은 이 PC에 설치하고 로그인한 Claude Code, Gemini CLI 또는 Codex CLI를 부른다. 이 프로그램들은 들어 있지 않다.
- AI 입력칸에 클립보드 그림을 **Ctrl+V**로 붙여 넣거나, **＋ 그림**을 눌러 파일을 고른다. 탐색기나 IDE의 파일 목록에서 AI 창으로 끌어 놓아도 된다. PNG, JPG, WebP, GIF, BMP를 한 번에 4장까지 첨부할 수 있다(한 장당 5 MB, BMP는 PNG로 변환). 미리보기의 **×**로 뺄 수 있다. 그림만 보내면 설명을 요청한다. Gemini와 agy는 임시 파일을 읽는 도구가 필요하며, 선택한 모델이 그림 입력을 지원해야 한다.
- 설치한 플러그인이 제공하는 명령은 AI 입력칸에 `/명령 내용`으로 입력한다. 예를 들어 Pixel 플러그인의 `/dotmap 물고기를 32x32로 그려줘`는 새 도트 탭에서 그림을 그린다. 이 요청은 기존 대화와 별도로 처리한다. Gemini 4 Neon의 경우 `agy`는 그림 요청에만 Low를 사용하고 일반 대화에서는 선택한 설정을 유지한다.
- 호스트(pixel, rp2040 등)는 왼쪽 활동 막대의 호스트 보기에서 고른다. [sofia-host](https://github.com/salesiopark/sofia-host) 목록에서 받을 수 있는 호스트가 보이고, **내려받아 설치**를 누른 뒤 다시 시작하면 된다. (손으로 하려면 각 호스트 저장소 [sofia-host-pixel](https://github.com/salesiopark/sofia-host-pixel/releases), [sofia-host-chaino](https://github.com/salesiopark/sofia-host-chaino/releases)의 릴리스 zip을 `%APPDATA%\Sofia Core IDE\plugins\`에 풀고 호스트 보기에서 설치한다.)

## 받아서 실행하기 (소스)

IDE는 언어 저장소 [sofia-script](https://github.com/salesiopark/sofia-script)의 실행기로 프로그램을 돌린다. 두 저장소를 한 폴더에 나란히 받는다. pixel이나 보드 같은 호스트를 소스로 함께 쓰려면 [sofia-host-pixel](https://github.com/salesiopark/sofia-host-pixel), [sofia-host-chaino](https://github.com/salesiopark/sofia-host-chaino)도 옆에 둔다.

```
Sofia/
  sofia-ide/            이 저장소
  sofia-script/         언어: AST 인터프리터, 바이트코드 컴파일러, C VM (2-c/build.py로 sofia.exe를 빌드)
  sofia-host-pixel/     (골라서) pixel 호스트 플러그인 패키지
  sofia-host-chaino/    (골라서) MCU 보드 호스트 패키지 컬렉션 (hosts/rp2040 등)
```

```
git clone https://github.com/salesiopark/sofia-ide.git
git clone https://github.com/salesiopark/sofia-script.git
cd sofia-ide
npm install
npm start
```

- **Python 3.10 이상**이 PATH에 있어야 한다(외부 패키지 없음). 다른 Python을 쓰려면 환경변수 `SOFIA_PYTHON`에 그 경로를 적는다.
- **C VM으로 실행(Ctrl+F5)** 하려면 `sofia.exe`가 필요하다. `sofia-script`에서 `python 2-c/build.py`로 빌드하거나(gcc), [sofia-script 릴리스](https://github.com/salesiopark/sofia-script/releases)의 zip을 풀어 그 폴더 이름을 `sofia-script`로 바꿔 둔다(배치가 같다). 릴리스에 든 Python을 쓰려면 `SOFIA_PYTHON`에 `…\sofia-script\python\python.exe`를 적는다.

## 실행

Node 18 이상. 패키지(Electron, Monaco 등)는 이 폴더에 한 번만 설치한다. 호스트 패키지의 자동 시험(예: `sofia-host-pixel/ide/tools/selftest.js`)도 이 폴더의 Electron으로 돈다.

```
npm install                       # Electron, Monaco, vscode-textmate, vscode-oniguruma ...
npm start                         # core IDE (지난번에 연 폴더가 열린다)
npx electron . --open 폴더 [파일]  # 이 폴더(와 파일)를 열고 시작
npm test                          # core 시험(node --test), 그다음 core 자동 시험(보이지 않는 창)
npm run stdlib                    # app/stdlib-api.json을 VM의 이름과 문서에서 다시 만든다
npm run pack                      # Windows 프로그램 폴더 out/Sofia Core IDE-win32-x64 (실행 도구는 넣지 않는다)
```

`Sofia Core IDE.lnk` 바로 가기를 두 번 누르면 콘솔 창 없이 `npm start`와 같이 뜬다. 이 바로 가기는 `node_modules/electron/dist/electron.exe`를 가리키고 이 PC의 절대 경로가 들어 있어서 저장소에는 넣지 않는다(`.gitignore`의 `*.lnk`).

### 릴리스 만들기

```
python tools/make_release.py --runtime sofia-script-<버전>-win-x64.zip
```

1. `node tools/pack.js`로 프로그램 폴더를 만든다(`out/Sofia Core IDE-win32-x64`). asar에는 `app/`, `core/runcore.js`·`stdapi.js`, `grammar/`, `LICENSE`, 화면이 싣는 패키지 파일만 넣는다. Monaco의 언어 워커(ts·css·html·json: 모든 언어에 editor 워커를 쓴다)와 한국어 밖의 메시지 파일은 뺀다. Chromium의 `locales/`는 `en-US.pak`, `ko.pak`만 남긴다. exe의 아이콘은 `assets/icon.ico`다(`python tools/make_icon.py`로 다시 그린다).
2. sofia-script 릴리스 zip을 최상위 폴더 없이 `bin/resources/runtime`에 푼다. zip 옆에 `SHA256SUMS.txt`가 있으면 먼저 맞춰 본다. Python에서 여기서 돌리는 코드가 쓰지 않는 ssl(OpenSSL)과 sqlite3은 뺀다(`RUNTIME_LEAVE_OUT`). IDE는 Sofia 폴더 안에 있지 않으면 여기서 Python, 실행기, 예제, 설명서를 찾는다.
3. `README.txt`, `LICENSE-sofia-ide.txt`, `licenses/`(asar에 든 라이브러리의 라이선스)를 `bin/` 안에 두고, `tools/launcher.c`를 `assets/icon.ico`와 함께 컴파일해 루트 폴더에는 실행 아이콘 `Sofia Core IDE.exe` 하나와 `bin/` 폴더만 둔다.
4. `dist/sofia-ide-<버전>-win-x64.7z`(LZMA2, PATH의 7-Zip 또는 NanaZip `7z`)와 `dist/SHA256SUMS.txt`를 만든다(`.zip`은 만들지 않는다).

묶은 프로그램도 자동 시험을 돌릴 수 있다: `"Sofia Core IDE.exe" --selftest --plugin-dir=<core/test/fixtures/plugins의 복사본>`. 시험용 플러그인은 asar에 넣지 않으므로 이렇게 건넨다.

## 활동 막대와 플러그인 설치

창의 맨 왼쪽에 VS Code처럼 세로 버튼이 있고, 버튼마다 사이드바의 보기가 하나씩 열린다. 보이는 보기의 버튼을 다시 누르면 사이드바가 접힌다(Ctrl+B, 도구 막대의 ◧, 보기 메뉴도 같다).

| 버튼 | 보기 | 하는 일 |
|---|---|---|
| 파일 | 프로젝트 폴더의 트리 | 전과 같다 |
| 라이브러리 | 플러그인이 주는 라이브러리 | **설치** 한 번으로 열린 프로젝트의 `lib/`에 복사한다(이미 있으면 덮어쓸지 먼저 묻는다). 설치하지 않은 플러그인의 라이브러리는 흐리게 "플러그인 필요"로 보인다 |
| 호스트 | 플러그인 패키지 | 위에는 이 PC의 패키지, 아래에는 **GitHub의 [sofia-host](https://github.com/salesiopark/sofia-host)에서 받을 수 있는 호스트**가 보인다. **내려받아 설치**·**업데이트**·**설치**·**제거**한다. 호스트와 라이브러리는 플러그인이 가져온다. 바꾼 것은 **IDE를 다시 시작해야** 적용된다(보기 위의 "지금 다시 시작", 저장 안 한 파일이 있으면 먼저 묻고, 취소하면 다시 시작도 취소된다) |

**GitHub에서 받기.** 호스트 보기를 열면 IDE가 sofia-host의 `catalog.json`(`https://raw.githubusercontent.com/salesiopark/sofia-host/main/catalog.json`, sofia-host의 `tools/make_release.py`가 만든다)을 읽어 이 PC의 플랫폼(`win-x64`)에 맞는 호스트를 보인다(`app/plugin-remote.js`).
- **보이는 것:** 아직 없는 호스트는 **내려받아 설치**, 전에 내려받은 것보다 새 버전이면 **업데이트**로 보인다. 개발 폴더나 사용자가 직접 둔 같은 id의 패키지는 내려받은 것으로 바꾸지 않는다. 목록은 10분 동안 기억하고, 보기 위의 ⟳는 다시 읽는다.
- **설치하기 전에 묻는다:** 받는 곳, 파일, 크기를 보이고, 호스트는 IDE와 같은 권한으로 도는 프로그램이라고 알린다.
- **믿는 곳:** 목록의 주소(`sofia-host`)와 `https://github.com/salesiopark/sofia-host(-<이름>)/releases/download/` 아래의 파일만 받는다. 다른 곳을 가리키는 항목은 목록에서 뺀다.
- **받은 파일의 검사:** 크기와 SHA-256이 목록과 같아야 한다. zip 안에는 id 이름의 폴더 하나만 있어야 한다(`..`, 절대 경로, 링크, 깨진 파일은 거절한다).
- **설치:** `%APPDATA%\Sofia Core IDE\plugins\` 안의 숨긴 폴더에 먼저 풀고, 그 `sofia-plugin.json`의 id가 맞으면 `plugins\<id>`로 이름을 바꾼다. 실패하면 아무것도 남기지 않고, 이미 있던 버전도 건드리지 않는다. 내려받은 것은 바로 설치 목록에 들어가고 다시 시작하면 불러온다.
- **sofia-script 버전:** 항목의 `requires.sofia-script`가 IDE가 쓰는 sofia-script보다 새것이면 설치할 수 없다고 보인다.
- **시험이나 직접 만든 목록:** `SOFIA_PLUGIN_CATALOG=주소`로 다른 목록을 쓴다. 그 목록의 zip은 목록과 같은 폴더 아래에 있어야 하고, http는 이 PC(127.0.0.1)에서만 된다.
- **자동 시험은 인터넷에 나가지 않는다:** 스스로 띄운 127.0.0.1의 목록만 읽는다.

**플러그인 패키지**는 `sofia-plugin.json`이 있는 폴더다. core는 Sofia 폴더 안의 폴더(sofia-ide 옆), `%APPDATA%\Sofia Core IDE\plugins\`, `--plugin-dir=폴더`에서 찾는다. 예: `sofia-host-pixel/sofia-plugin.json`.

**컬렉션**은 여러 패키지를 한곳에 둔 폴더다(MCU 보드 호스트 저장소 `sofia-host-chaino/`). 그 폴더의 `sofia-plugins.json`이 패키지들이 든 하위 폴더를 알려 준다: `{ "dir": "hosts" }`면 `hosts/` 안의 폴더 하나하나가 패키지다. 컬렉션은 위 자리들 바로 아래에 있어도, `--plugin-dir`로 줘도 찾는다. core는 저장소 이름을 모른다.

```json
{ "id": "pixel", "name": "Pixel", "version": "0.1.0", "description": "…",
  "main": "ide/app/pixel-plugin.js", "export": "createPixelPlugin",
  "hosts": [{ "id": "pixel", "label": "Pixel 게임 창" }], "libs": [{ "name": "pixel.ui", "description": "…" }] }
```

| 키 | 뜻 |
|---|---|
| `id`, `name`, `main` | 꼭 있어야 한다. `main`은 패키지 폴더 안의 `.js` 파일이고, 플러그인을 만드는 함수(`createPlugin(ctx)`, 위 표의 모양)를 내보낸다 |
| `export` | 그 함수의 이름(없으면 `createPlugin`, 아니면 내보낸 것 자체) |
| `version`, `description`, `hosts`, `libs` | 설치하기 전에 목록에 보일 것뿐이다. 실제로 무엇이 있는지는 플러그인이 말한다 |

- **설치 목록**은 `settings.json`의 `installedPlugins`다. 설치한 플러그인은 IDE를 시작할 때 불러온다. 제품이 시작 파일에서 이미 가진 플러그인(`startIde`의 `plugins`)은 "이 IDE에 포함"으로 보이고 제거할 수 없다.
- **고장 난 플러그인이 IDE를 막지 않는다.** 설치한 플러그인의 매니페스트·코드·호스트·채널에 문제가 있으면 그 플러그인만 빼고 시작하고, 호스트 보기에 이유가 빨갛게 보이고 거기서 제거할 수 있다. 플러그인은 먼저 모두 검사한 뒤에 등록하므로, 거절된 플러그인은 호스트도 채널도 남기지 않는다. 제품이 시작할 때 넣은 플러그인의 결함은 제품의 결함이라 시작을 멈춘다.
- **플러그인은 IDE와 같은 권한으로 도는 코드다.** 사용자가 위 폴더들에 둔 것만 불러온다.
- **플러그인은 어느 폴더에 있어도 돈다.** 실행 코어는 `ctx.core`로 받고(직접 `require`하면 경로 철자가 다를 때 모듈이 둘이 될 수 있다), 자기 파일은 자기 위치로 찾는다. 호스트의 실행 도구에는 IDE가 `SOFIA_SCRIPT_DIR`(Sofia 코어의 폴더)을 넣어 준다.

명령 줄 옵션: `--plugins=a,b`(이번 실행의 설치 목록을 이것으로 하고 저장한 목록은 쓰지 않는다; `--plugins=`는 하나도 없음), `--plugin-dir=폴더`(패키지를 더 찾을 폴더, 여러 번 가능). 자동 시험(`--selftest`)은 이 PC에 있는 것을 보지 않고 시험용 패키지(`core/test/fixtures/plugins`)나 `--plugin-dir`에 준 폴더만 본다.

새 채널(core 것): `packages:list`·`install`·`uninstall`·`restart`(preload의 `sofia.packages`), `lib:list`(`sofia.listLibs(프로젝트 폴더)`). 이 모듈은 `app/plugin-catalog.js`다.

소스 폴더에서 실행하면 core는 Sofia 폴더의 실행 도구를 쓰고, Python은 `SOFIA_PYTHON` 또는 PATH의 `python`이다. 묶은 프로그램은 `resources/runtime`의 실행 도구와 Python을 쓴다(`SOFIA_PYTHON`이 있으면 그것). 설정과 최근 폴더는 `%APPDATA%\Sofia Core IDE`에 저장한다(예전 ide-pixel은 `Sofia IDE`였다. 그 설정은 옮겨지지 않는다).

## 파일

| 파일 | 하는 일 |
|---|---|
| `app/core-main.js` | core 단독 시작 파일: 플러그인 없이 `startIde`를 부른다 |
| `app/start.js` | `startIde(profile)`: 한 제품이 시작할 때 맨 먼저 부르는 곳. 프로필(`{id, plugins, selftest?}`)을 검사하고 `ide-main.js`를 싣는다 |
| `app/ide-main.js` | 메인 프로세스: 창, 파일 읽기·쓰기, 실행, 프로젝트, AI. 페이지 파일은 `app://ide/…`로 내고, 플러그인의 페이지 파일은 `app://ide/plugin/<id>/<파일>`로 낸다. `require`만으로는 아무것도 시작하지 않는다 |
| `app/plugin-web.js` | 플러그인의 페이지 파일(스크립트·스타일)의 이름 검사, `index.html`의 두 표시 채우기, 목록에 있는 파일만 내기 |
| `app/plugin-catalog.js` | 플러그인 패키지(`sofia-plugin.json`): 찾기, 매니페스트 검사, 플러그인 검사(`checkPlugin`: 아무것도 바꾸지 않음)와 등록, 설치한 것 불러오기(고장 난 것은 건너뜀), 호스트·라이브러리 보기의 목록 |
| `app/plugin-remote.js` | GitHub의 호스트: sofia-host의 `catalog.json` 읽기와 검사, 내려받기(크기·SHA-256), zip 읽기(경로·링크·CRC 검사), 플러그인 폴더에 풀어 넣기 |
| `app/preload.js` | 페이지가 메인 프로세스에 부탁할 수 있는 것(파일, 실행, AI). 플러그인의 채널은 이름을 적지 않고 `sofia.plugin.invoke`로 부르며, 창이 열릴 때 메인이 준 목록(`--sofia-plugin-ipc`)에 있는 것만 지나간다 |
| `app/index.html`, `style.css`, `renderer.js` | 화면: 트리, 탭, 편집기, 출력·문제 창, Markdown 보기, 키. 플러그인이 더하는 자리(`ide` 객체)를 둔다 |
| `app/ide-api.js` | 화면 플러그인의 등록 자리(`SofiaIde.register`) |
| `app/ai.js` | AI 창의 메인 프로세스 쪽: Claude Code·Gemini·Codex를 불러 그 줄들을 화면의 사건으로 바꾼다. 플러그인이 AI에게 줄 문서·예제를 더할 수 있다 |
| `app/sofia-language.js`, `grammar/` | Monaco 언어 등록, TextMate 문법과 언어 설정 |
| `app/sofia-complete.js` | 자동완성: 파일 글의 분석과 Monaco의 완성·매개변수 안내·마우스 올림. 호스트의 모듈은 `joinApis(std, [{module, prefix, api}])`로 더한다 |
| `app/stdlib-api.json`, `core/stdapi.js`, `tools/make-stdlib.js` | 표준 라이브러리의 목록과 그것을 VM의 이름과 문서에서 만드는 코드 |
| `core/runcore.js` | 실행 코어: 실행 규칙과 프로세스 관리 (아래) |
| `app/selftest-core.js` | core의 자동 시험(`--selftest`) |
| `core/test/` | `node --test`로 도는 시험 |
| `tools/pack.js`, `tools/make_release.py` | Windows 프로그램 폴더 만들기, 실행 도구를 넣은 릴리스 zip 만들기 |
| `assets/icon.ico`, `icon.png`, `tools/make_icon.py` | 프로그램 아이콘과 그것을 그리는 코드(Pillow) |

## 플러그인 만들기

호스트 플러그인은 패키지 하나다: 매니페스트 `sofia-plugin.json`, 메인 프로세스 쪽 `createPlugin(ctx)`, 페이지 쪽 스크립트. 호스트 보기에서 설치하면 IDE가 다음 시작에 불러온다. [sofia-host-pixel](https://github.com/salesiopark/sofia-host-pixel)이 본보기다.

플러그인의 자동 시험은 core를 플러그인 없이 시작하고, 그 패키지를 설치한 것처럼 불러와서 돌린다(`sofia-host-pixel/ide/tools/selftest.js`):

```js
process.argv.push('--plugins=pixel', `--plugin-dir=${'<sofia-host-pixel>'}`);
require('<sofia-ide>/app/start.js').startIde({ id: 'core', plugins: [], selftest: '<자기 자동 시험 파일>' });
```

플러그인을 내장한 제품을 따로 만들 수도 있다: `startIde({ id, plugins: [createPlugin], selftest })`.

**메인 프로세스 쪽 플러그인** — `createPlugin(ctx)`가 돌려주는 것(모두 없어도 된다):

| 키 | 뜻 |
|---|---|
| `id` | 이름(소문자·숫자·`-_`, 플러그인마다 달라야 한다) |
| `hosts`, `hostNames` | 호스트(아래 `registerHost`)와 실행 창에 보일 이름. 시작할 때 실행 코어에 올린다 |
| `web` | 페이지에 더할 파일: `{ root, scripts: ['x.js'], styles: ['x.css'] }`. 이름은 평범한 `.js`·`.css` 파일 이름만 되고, 목록에 있는 파일만 낸다 |
| `ipc` | 페이지가 부를 채널: `{ 'owner:action': (event, ...args) => 값 }`. 이름이 `소문자:영문`이 아니거나 겹치면 시작할 때 거절한다 |
| `templates`, `examples`, `libs` | 새 프로젝트 틀, 예제 폴더, `Lib` 메뉴로 복사할 라이브러리 |
| `aiDocs`, `aiExamples` | AI 창이 읽을 문서와 예제 |

`ctx`는 core가 빌려주는 것이다(값은 쓸 때 읽는다): `app`, `dialog`, `sofiaRoot`, `bundled()`, `window()`, `settings()`, `folder()`, `testing()`, `startRun(req)`.

**페이지 쪽 플러그인** — 스크립트가 `SofiaIde.register({ id, setup(ide) })`를 부르고, `renderer.js`가 시작 전에 `setup(ide)`를 한 번 부른다. `ide`로 더할 수 있는 것:

| 이름 | 뜻 |
|---|---|
| `registerTabKind(kind)` | 탭의 종류(그림, 소리, 편집기 탭 …): `{ id, field, show, isDirty?, save?, onClose?, beforeUnload?, onFocus?, status?, reload? … }` |
| `registerFileHandler(h)` | 파일을 여는 법: `{ id, test(file, opts), open(file, opts), title? }`. 먼저 맡겠다고 한 것이 연다. `title`은 트리에서 그 파일에 마우스를 올릴 때의 안내 |
| `addMenu(def, beforeId)` | 메뉴 막대에 메뉴 하나 |
| `toolbarGroup()` | 툴바에서 이 플러그인의 묶음(`div.tb-group`, 처음 부를 때 AI 묶음 앞에 만든다). 버튼은 여기에 넣는다. 다른 곳(core의 묶음 안이나 묶음 사이)에 넣은 것도 `setup`이 끝나면 이 묶음으로 옮긴다. 묶음 이름은 패키지의 `name`이다 |
| `addProjectTemplate({ id, label, example? })`, `addRunNote(runner, text)` | 새 프로젝트의 종류(`example`은 이름 칸의 예), 그 실행기로 돌릴 때 출력 창 첫머리의 안내 |
| `addShortcut(key, f, help?)` | 키(`'Ctrl+Shift+KeyD'`). `help`는 `[쓰는 법, 하는 일]`로 단축키 안내 창에 올라간다 |
| `addAiPromptExample(text)` | 빈 AI 창에 보일 요청의 예 |
| `registerAiCommand(name, handler)` | `/name`으로 시작하는 요청을 처리한다. `handler({ argument, folder, signal, stop })`는 `{ prompt, write(text, whole, msgId), finish() }`를 반환한다. `whole`이 참이면 해당 메시지의 전체 내용이 오며 이전 내용이 반복될 수 있다. `finish()`가 돌려주는 완료 문구를 AI 창에 표시한다. 시작과 완료는 비동기 처리할 수 있다. 취소와 오류는 `signal`로 알린다. |
| `onEditorReady(f)`, `hostApis`, `joinLang`, `copyLib` | 편집기가 만들어질 때, 호스트 모듈의 완성 목록, 언어 연결, `Lib` 복사 |
| `testHooks` | 자동 시험이 쓸 `window.ideTest`에 더할 것 |
| `S`, `$`, `state`, `openFile`, `openModal` … | 페이지의 부분(플러그인이 쓰는 것만) |

**툴바의 묶음** — 툴바는 묶음의 줄이다. core의 묶음 넷(`file`, `run`, `view`, `ai`)과 툴바에 무엇을 넣은 플러그인마다 하나(`plugin:<id>`)가 있다. 묶음 왼쪽의 손잡이(⋮)를 끌거나, 손잡이에 포커스가 있을 때 ←/→/Home/End로 자리를 옮긴다. 순서는 설정의 `toolbarOrder`에 남아 다음 시작에 돌아온다. 지금 없는 플러그인의 자리도 남겨서, 다시 설치하면 그 자리로 간다. 목록에 없는 묶음(새로 설치한 플러그인)은 처음 순서에서 앞에 있던 묶음 뒤에 들어간다. **보기 > 툴바 순서 초기화**는 처음 순서로 되돌린다.

**호스트** — 호스트는 Sofia 프로그램이 자기 실행 도구로 도는 종류다(pixel 창, 나중에 보드). 정의는 `{ id, toolCandidates, toolPaths?, importRe, confRe, missingRe, layout? }`이고 `core.registerHost(host)`로 올린다(예: pixel 패키지의 `ide/core/hosts/pixel.js`). `toolPaths`는 호스트가 자기 폴더에서 아는 실행 도구의 절대 경로다. `findTool`은 사용자가 설정한 경로 다음, 프로젝트 폴더에서 위로 찾기 **전에** 이것을 본다(프로그램 폴더에 같은 이름의 도구가 있어도 호스트 자신의 것을 쓴다). 실행 코어 혼자서는 호스트를 하나도 모른다.

**아직 없는 것**(Arduino를 만들 때 필요하다고 보는 것): 실행 단계를 플러그인이 바꾸는 자리(`planRun`의 단계 훅), 호스트 쪽 오류 해석(`parseDiagnostics`), 실행 전후·끝낼 때 훅(`beforeRun`/`afterRun`/`dispose`), 아래 창의 탭 더하기, 실행 옵션 대화상자. 필요가 생길 때 같은 방식(등록 자리 + 시험)으로 더한다.

## 실행 코어 `core/runcore.js`

".sf 파일 하나를 실행한다"는 요청을 프로세스로 바꾸는 규칙과, 그 프로세스를 돌리고 멈추는 일을 맡는다. 편집기 API는 쓰지 않는다. 도구를 찾는 설정, 출력 창, 오류 줄 표시는 부르는 쪽의 일이다.

| 함수 | 하는 일 |
|---|---|
| `findProjectRoot(dir)` | 위로 올라가며 처음 만나는, `main.sf`가 있는 폴더(언어명세 7.3) |
| `hostOf(root, source)`, `chooseRunner(asked, root, source)` | 호스트 판별(시작 파일의 `import`, 그다음 `config.sf`의 `HOST`). 호스트용 프로그램은 무엇을 골랐든 그 호스트로. 호스트가 없으면 항상 `null`·`ast` |
| `registerHost(host)` | 호스트를 하나 더한다(`{id, toolCandidates, importRe, confRe, missingRe, layout}`). 판별·단계 계획·재시도·폴더 배치가 이 목록(`HOSTS`)을 따른다. `ast`·`bytecode`·`c`는 예약된 이름이고, 같은 객체를 다시 올리는 것은 무시하며, 다른 호스트가 쓰는 id는 거절한다 |
| `findTool(dir, rel, configured, bundled)` | 설정한 경로, 호스트가 준 자기 경로(`toolPaths`), 위쪽 Sofia 폴더, 함께 설치된 것 순서 |
| `sfcPathFor(file, root)` | C 모드 산출물(`build/game.battle.sfc`, 라이브러리 단독 실행은 바깥 프로젝트의 `build/lib.fx.main.sfc`) |
| `parseDiagnostics(stderr, root)` | `파일:줄: 내용`, `warning: …`, Windows 전체 경로(`C:\…\main.sf:3: …`)를 파일별 `{line, severity, message}`로 |
| `planRun({file, rootDir, runner, python, tools, hostArgs})` | 실행 단계(명령, 인자 배열, 폴더). `hostArgs`는 호스트 실행 도구의 옵션 |
| `new Runner({onOutput, input, env})` | 실행 한 번에 하나. `run(plan, hooks)`, `stop()`, `send(line)`, `endInput()`. IDE는 `env`에 `SOFIA_SCRIPT_DIR`을 더해 준다 |

`Runner`의 동작:

- **멈추면 그 실행이 띄운 프로세스를 모두 끝낸다.** 호스트의 도구가 다른 프로그램을 띄우므로 Python만 끝내면 그것이 남는다. Windows에서는 `taskkill /T /F`로 끝낸다. 다른 OS에서는 프로세스 그룹으로 끝낸다.
- **새 실행은 앞 실행이 끝난 것을 확인한 뒤 시작한다.** 앞 실행이 늦게 보낸 출력은 버린다.
- **출력은 만들어지는 대로 온다.** Python에는 `PYTHONUNBUFFERED=1`을 준다. `sofia.exe`는 출력이 파이프면 줄마다 내보낸다.
- **입력.** `input: 'none'`이면 콘솔 프로그램의 `input()`이 바로 nil을 받는다(입력칸이 없는 출력 창). `'pipe'`이면 `send(line)`으로 한 줄씩 주고, `endInput()`으로 끝을 알린다(IDE 입력칸).
- **나중에 호스트를 찾은 경우.** 안쪽 모듈이 호스트의 모듈을 `import`해서 `module '…' not found`가 나면, 그 호스트로 한 번 다시 실행한다(`hooks.onSwitch`).

## 시험

| 명령 | 시험 |
|---|---|
| `npm test`의 앞쪽, `node --test core/test` | 52개: 실행 코어 10개(규칙, AST·C 실제 실행, 호스트 없는 계획), 호스트 등록 5개(가짜 호스트 `board`·`rig`, `toolPaths`가 프로젝트 폴더보다 먼저인지, 호스트가 하나도 없는 프로세스), 자동완성 3개(`stdlib-api.json`이 최신인지, 표준 라이브러리의 완성·매개변수 안내), `joinApis` 3개, 플러그인 페이지 파일 5개(이름 검사, 표시 채우기, 낼 파일, 폴더 안쪽 검사), preload 1개(플러그인 채널의 허용 목록), `startIde` 프로필 2개, **의존 방향 5개**, **플러그인 패키지 11개**(매니페스트, 찾기, 컬렉션, 명령 줄, 검사가 아무것도 바꾸지 않는지, 불러오기, 고장 난 것 건너뛰기, 보기의 목록), **GitHub의 호스트 7개**(목록의 주소, 목록 검사와 뺀 항목, 버전, 설치·업데이트·그대로 둘 것, zip 읽기와 거절, 내려받기의 크기·SHA-256·https, 숨긴 폴더를 거친 설치와 교체) |
| `electron . --selftest` | core 자동 시험 13개, 보이지 않는 창에서: 플러그인이 없는 화면(메뉴 6개, pixel 부분·채널·예제 없음), 새 콘솔 프로젝트를 F5(AST)·Ctrl+F5(C)로 실행해 명령 줄과 같은지, `input()`과 입력 끝, 오류 줄로 가기, `import pixel`이 호스트 없이 AST로 도는지, Markdown의 그림과 편집기 되돌아옴·모두 닫기, PNG에 편집기가 없는지, **활동 막대(위치, 보기 바꾸기, 접기)**, **고장 난 플러그인이 있어도 시작하고 호스트 보기에 이유가 보이는지, 설치한 플러그인의 호스트로 프로그램이 가는지**, **설치·제거·취소와 다시 시작 안내**, **GitHub 목록에서 내려받아 설치**(127.0.0.1에 띄운 목록: 보이는 항목, SHA-256이 다른 파일 거절, 새 sofia-script가 필요한 것은 막힘, 플러그인 폴더에 설치), **라이브러리 설치와 덮어쓰기 질문**, 페이지 콘솔 오류 없음 |

시험이 쓰는 외부 값: `SOFIA_PYTHON`(Python), `SOFIA_REQUIRE_TOOLS=1`(C 실행기가 없으면 건너뛰지 않고 실패).

## 라이선스

[MIT](LICENSE). `npm install`로 받는 패키지(Electron, Monaco, vscode-textmate, vscode-oniguruma, marked, DOMPurify 등)는 각자의 라이선스를 따른다.
