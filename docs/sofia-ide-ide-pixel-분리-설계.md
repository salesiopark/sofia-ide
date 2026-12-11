# sofia-ide / ide-pixel 분리 설계

> 2026-12-11: ide-pixel은 없앴다. sofia-ide의 호스트 보기에서 pixel을 설치하면 같은 IDE가 되기 때문이다. pixel의 IDE 기능 안내와 계획 문서는 `sofia-host/hosts/pixel/docs/ide/`로 옮겼다. 자동 시험은 `sofia-host/hosts/pixel/ide/tools/selftest.js`로 돈다(설치한 상태). 아래는 분리할 때의 기록이다.

2026-12-10. `Sofia/ide` 하나였던 IDE를 **sofia-ide**(Sofia 기본 문법을 실습하는 IDE, 혼자 실행됨)와 **ide-pixel**(core에 pixel 플러그인을 얹은 IDE)로 나눴다. 나중에 **ide-arduino**도 core 위에 만든다. 이 문서는 무엇을 왜 어떻게 나눴는지, 어떻게 검증했는지, 새 IDE를 만들려면 무엇을 하는지를 적는다. 쓰는 법은 [README](../README.md)에 있다.

(2026-12-11: 폴더와 저장소의 이름을 `ide-core`에서 `sofia-ide`로 바꿨다. 이 문서도 새 이름으로 고쳤고, 테스트 경로 환경변수는 `SOFIA_IDE_CORE_DIR`에서 `SOFIA_IDE_DIR`이 되었다. 제품 이름 "Sofia Core IDE"와 설정 폴더 `%APPDATA%\Sofia Core IDE`는 그대로다.)

## 1. 요약

- 목표: sofia-ide는 sofia-script만 포함하고, ide-pixel은 그 위에서 pixel 모듈을 실행한다. 이어서 ide-arduino를 만들 수 있어야 한다.
- 방법: 클래스 상속이 아니라 **프로필 + 플러그인**(조립)이다. 한 제품은 시작 파일 하나와 플러그인 하나다. 플러그인은 메인 프로세스 쪽(호스트, 채널, 페이지 파일 목록, 프로젝트 틀, 예제, 라이브러리, AI 문서)과 화면 쪽(탭 종류, 파일 열기, 메뉴, 단축키 …)으로 core에 끼어든다.
- 규칙: **의존은 한 방향이다.** 플러그인은 core를 쓰지만 core는 플러그인을 모른다. 자동 시험이 지킨다.
- 결과: 두 형제 폴더. sofia-ide 33 + ide-pixel 58 = 91개 Node 시험, pixel 자동 시험 35개(분리 전과 완전히 같은 결과), core 자동 시험 8개. 묶은 앱의 첫 기동도 확인했다.

## 2. 폴더와 소유

```
Sofia/
  sofia-ide/                       core IDE (혼자 실행: npm start)
    app/   core-main.js  start.js  ide-main.js  preload.js  renderer.js  ide-api.js  plugin-web.js
           index.html  style.css  ai.js  sofia-language.js  sofia-complete.js  stdlib-api.json  selftest-core.js
    core/  runcore.js  stdapi.js   test/ (33개)
    grammar/  tools/make-stdlib.js  docs/  node_modules/  package.json  package-lock.json
  ide-pixel/                      pixel IDE (sofia-ide의 Electron으로 실행)
    app/   main.js  core-ref.js  pixel-plugin.js  pixel-renderer.js  pixel.css  png.js
           dot-core.js dot-anim.js dot-editor.js  shape-core.js shape-editor.js  comp-core.js comp-editor.js  selftest.js
    core/  hosts/pixel.js  pixelapi.js   test/ (58개)
    tools/pack.js  tools/measure.js  docs/(옛 계획 문서)  package.json  main.sf  out/  measure/
```

| 무엇 | 어디 | 이유 |
|---|---|---|
| 편집기, 탭, 트리, 출력·문제 창, Markdown 보기, AI 창 | core | 모든 IDE의 공통 |
| 실행 코어(`runcore.js`), 표준 라이브러리 목록·완성, 문법 | core | 호스트를 하나도 모른 채 시작 |
| Markdown의 상대 경로 그림 읽기(`fs:readImage`) | core | pixel 없이도 Markdown을 본다 |
| PNG 읽기·쓰기, 도트·Shape·복합개체 편집기, 그림·소리 보기 | pixel | pixel 전용 |
| pixel 호스트 정의, `pixel --hostlist` 목록 | pixel | 호스트는 플러그인이 올린다 |
| `node_modules`, `package-lock.json`, `@electron/packager` | core 한 곳 | 아래 D3 |
| 35개 자동 시험(`selftest.js`, 153 KB) | pixel | 아래 D4 |

## 3. 조립 방식

### 3.1 시작 흐름

```
ide-pixel/app/main.js
   └─ fromCore('app/start.js').startIde({ id:'pixel', plugins:[createPixelPlugin], selftest })
        ├─ 프로필 검사(id 이름, plugins는 함수 목록, selftest는 파일)  틀리면 아무것도 싣기 전에 거절
        └─ require('ide-main.js')     ← ide-main은 getProfile()로 프로필을 읽는다. 프로필 없이 require하면 예외
              ├─ 플러그인 만들기 → 호스트 등록(core.registerHost) → 채널·페이지 파일 검사
              ├─ app://ide/ 처리기(core 파일, plugin/<id>/<파일>, index.html의 표시 채우기)
              └─ 창 열기(허용 채널 목록을 --sofia-plugin-ipc로 넘김)

sofia-ide/app/core-main.js   →   startIde({ id:'core', plugins:[] })      (플러그인 없는 core)
```

- `ide-main.js`를 `require`하는 것만으로는 아무것도 시작하지 않는다. 시작은 항상 `startIde`다.
- 제품 이름·버전은 시작한 폴더의 `package.json`을 따른다(`app.getVersion()`). ide-pixel은 `name`·`productName`을 "Sofia IDE" 그대로 둬서 설정과 도트 초안이 있는 `%APPDATA%\Sofia IDE`가 바뀌지 않는다. core는 "Sofia Core IDE"라서 따로 저장한다.

### 3.2 메인 프로세스 쪽 플러그인

`createPlugin(ctx)`가 `{ id, hosts, hostNames, web, ipc, templates, examples, libs, aiDocs, aiExamples }`를 돌려준다(모두 선택). `ctx`는 core가 빌려주는 값이고 모두 **쓸 때 읽는다**(만들 때는 아무것도 읽지 않는다): `app, dialog, sofiaRoot, bundled(), window(), settings(), folder(), testing(), startRun(req)`.

시작할 때 core가 하는 검사: 플러그인 `id`가 겹치지 않는지, 채널 이름이 `소문자:영문`인지, 채널이 core나 다른 플러그인과 겹치지 않는지, 페이지 파일 이름이 안전한지, 호스트가 예약 이름(`ast`·`bytecode`·`c`)이나 남의 id를 쓰지 않는지. 하나라도 어기면 시작하지 않고 이유를 낸다.

### 3.3 화면 쪽 플러그인

플러그인 스크립트가 `SofiaIde.register({ id, setup(ide) })`를 부르면 `renderer.js`가 시작 전에 `setup(ide)`를 한 번 부른다. `ide`로 더할 수 있는 것(자세한 표는 README):

`registerTabKind`, `registerFileHandler(+title)`, `addMenu`, `addProjectTemplate(+example)`, `addRunNote`, `addShortcut(+help)`, `addAiPromptExample`, `onEditorReady`, `hostApis`, `joinLang`, `copyLib`, `testHooks`.

core 화면에는 pixel 문구가 없다. 필요한 문구는 등록 자리가 받는다: PNG 트리 툴팁은 파일 열기 처리기의 `title`, Ctrl+Shift+D 도움말은 `addShortcut`의 `help`, 새 프로젝트 이름 칸의 예는 템플릿의 `example`, 빈 AI 창의 예는 `addAiPromptExample`.

### 3.4 호스트

호스트는 Sofia 프로그램이 자기 실행 도구로 도는 종류다(pixel 창, 나중에 보드). `{ id, toolCandidates, importRe, confRe, missingRe, layout? }`를 `core.registerHost`로 올린다. 판별(`import`, `config.sf`의 `HOST`), 실행기 선택, 단계 계획, 안쪽 모듈에서 호스트를 만났을 때 다시 실행하기, 폴더 배치가 모두 이 목록을 따른다. **실행 코어는 혼자서는 호스트를 하나도 모른다**(`hostOf`는 `null`, 실행기는 `ast`). pixel 호스트는 `registerPixel(core)`로 pixel IDE가 올린다.

### 3.5 페이지 파일 주입

pixel의 화면 스크립트 8개와 `pixel.css`는 core의 `index.html`에 적혀 있지 않다. 플러그인이 `web: { root, scripts, styles }`로 목록을 내면:

1. `plugin-web.js`가 이름을 검사한다: 평범한 `.js`·`.css` 파일 이름만(경로 글자, 따옴표, 상위 이동, 중복 불가), 플러그인 id는 소문자로 시작하는 이름, `root`는 절대 경로.
2. `app://ide/app/index.html`을 낼 때 `<!--SOFIA-PLUGIN-STYLES-->`·`<!--SOFIA-PLUGIN-SCRIPTS-->` 두 표시에 태그를 채운다. 순서는 `ide-api.js` 다음, `renderer.js` 앞이다. 표시가 없는 페이지는 거절한다.
3. `app://ide/plugin/<id>/<파일>`은 **목록에 있는 파일만** 낸다.

플러그인은 HTML 조각이나 임의 URL을 줄 수 없고 파일 이름만 준다. 표시를 채우는 곳과 파일을 내는 곳이 같은 목록을 쓰므로 "HTML이 허용한 것 = 실제로 내는 것"이 같다. 같은 출처(`app://ide`)라서 CSP(`script-src 'self'`)는 바꾸지 않았다. 플러그인은 신뢰하는 앱 코드이고, 설치한 것만 목록에 오른다.

### 3.6 preload와 채널

- core의 `preload.js`에는 core 채널만 있고 pixel 메서드가 하나도 없다.
- 플러그인 채널은 `window.sofia.plugin.invoke(채널, …인자)`로 부른다. 창을 열 때 메인이 **지금 프로필이 실제로 등록한 채널 목록**을 `webPreferences.additionalArguments`의 `--sofia-plugin-ipc=a:b,c:d`로 넘기고, preload는 그 목록에 있는 채널만 보낸다(목록 밖은 즉시 거절, 메인에 닿지 않는다). 샌드박스 preload에서도 `process.argv`를 읽을 수 있다.
- pixel 화면은 12개 채널을 `ask('채널')` 래퍼로 감싸 쓴다. 그래서 `renderer.js`에 가까운 pixel 쪽 코드는 거의 바뀌지 않았다.

### 3.7 프로토콜 `app://ide/`

호스트가 `ide`가 아니면 404, 주소 디코딩이 틀리면 400, 경로는 `path.relative`로 폴더 안쪽인지 확인하고(드라이브 대소문자·UNC·`..` 거절), 폴더 자체는 내지 않는다. core 파일은 sofia-ide 폴더에서, 플러그인 파일은 3.5의 목록에서만 낸다.

## 4. 의존 방향과 시험

`core/test/dependency.test.js`(5개)가 sofia-ide 자신의 소스를 읽는다.

1. **코드(주석 제외)에 pixel 낱말이 없다.** 주석을 걷어낸 뒤 `pixel·도트·게임·dot-editor·shape-core·comp-editor·.shape.json …`을 찾는다(주석은 플러그인을 확장 자리의 예로 들어도 된다). 예외는 "없어야 하는 것"을 확인하는 `selftest-core.js` 하나다. 문자열 검색만으로는 `returnsOf`처럼 단어 없이 박힌 결합을 못 잡으므로 아래 항목이 더 있다.
2. **`require`는 core 자신의 파일, Node, electron, `package.json`에 적은 패키지만** 부른다. 계산된 이름의 `require`는 `ide-main.js`가 제품의 자동 시험 파일을 싣는 한 곳만 허용한다.
3. **`index.html`은 core의 파일만 싣고**, 두 표시가 `ide-api.js` 다음·`renderer.js` 앞에 있다.
4. **preload가 보내는 채널은 core의 메인이 모두 답한다.**
5. **core는 플러그인 없이 시작하고**(`core-main.js`), 플러그인 이름을 딴 파일·패키지가 없다.

이 시험이 정말 누수를 잡는지는 sofia-ide를 임시 폴더에 복사해 누수 4종(코드에 pixel 낱말, core 밖 `require`, preload의 pixel 채널, `index.html`의 플러그인 스크립트 + `plugins`에 플러그인)을 일부러 넣어 보고 5개가 모두 실패하는 것을 확인했다.

sofia-ide의 시험은 pixel을 등록하지 않은 프로세스에서 돈다. 호스트 등록 시험은 가짜 호스트(`board`, `rig`)로 하고, "호스트가 하나도 없는 프로세스"는 자식 프로세스로 따로 확인한다.

## 5. 갈림길과 선택

| | 선택 | 이유 |
|---|---|---|
| D1 시작 파일 | **제품마다 얇은 시작 파일.** `startIde`를 내는 모듈(`start.js`)과 core 단독 실행 파일(`core-main.js`)을 나눈다 | pixel이 core를 `require`할 때 core 창이 먼저 뜨는 사고를 막고, 제품 이름이 곧 `userData` 위치라서 기존 설정이 보존된다 |
| D2 페이지 파일 | **검사한 목록으로 `index.html`의 표시를 채운다** | 스크립트 순서(`marked`·`DOMPurify` → 로더 → `ide-api` → 플러그인 → `renderer`)를 HTML에 그대로 둘 수 있고, 같은 목록으로 내보내기를 막는다. agy는 `boot()`에서 동적 `<script>` 로드를 권했고 Codex는 목록 채우기를 권했다. 순서 보존과 부팅 대기·실패 처리를 새로 짜지 않아도 되는 쪽을 골랐다 |
| D3 패키지 | **`node_modules`는 sofia-ide 한 곳.** ide-pixel은 그 Electron으로 실행 | 검증된 설치를 그대로 옮기면 끝난다. junction은 OneDrive에서 위험하고, 양쪽 설치는 300 MB가 두 벌이며, 루트 workspaces는 C/Python 저장소 루트를 건드린다. ide-pixel에는 npm 의존성이 없다 |
| D4 자동 시험 | **`selftest.js` 35개는 통째로 ide-pixel에, core용 작은 시험을 새로** | 분리 전후의 같은 제품을 비교하는 기준이라서, 쪼개면 원인을 추적하기 어렵다 |
| D5 묶기 | **임시 폴더에 두 제품을 나란히 복사해 묶는다** | `app.asar` 밖의 형제 폴더는 실행 때 보이지 않는다. 링크는 `asar`에서 깨지기 쉽다 |

검토가 권한 더 단순한 길(한 폴더 안에 `plugins/pixel/`을 두고 `--profile=core|pixel`로 고르기)도 있다. 소스 폴더 수준의 독립 배포·버전 관리가 필요 없다면 이쪽이 더 작지만, 두 형제 폴더가 요구사항이라서 택하지 않았다. 단일 폴더 구조는 1단계(제품 이동 전)의 검증 상태로 썼다.

## 6. 진행 순서와 안전망

**1단계(한 폴더 안에서 이음매 만들기).** 탭 종류·파일 열기·메뉴·프로젝트 틀·실행 안내·완성 목록의 등록 자리(`ide` 객체), 메인의 `PROFILE`·`PLUGINS`, `pixel-plugin.js`, `core/hosts/pixel.js`와 `registerHost`, `ide-api.js`·`pixel-renderer.js`. Node 시험 61 → 72, 자동 시험 35 유지.

**2단계(물리 분리).** 폴더를 나누기 전에 한 폴더 안에서 core 단독 결함을 먼저 잡았다(조각마다 두 시험을 돌려 같음을 확인):

| 조각 | 내용 |
|---|---|
| 호스트 등록 | `runcore`가 pixel을 `require`·등록하던 것을 없애고 `registerPixel(core)`로 명시 등록. 시험 7개 파일은 등록 줄을 더했다 |
| `fs:readImage` | pixel 플러그인에서 core로(Markdown 그림 읽기) |
| preload | pixel 채널 12개를 빼고(`fs:readImage`는 core로) `plugin.invoke` + 메인이 넘기는 허용 목록 |
| 페이지 파일 | `plugin-web.js`, `index.html`의 두 표시, `app://ide/plugin/<id>/` |
| CSS | pixel 규칙 188줄을 `pixel.css`로(사용처 기준으로 나눔: `.image-gap`은 core의 AI·Markdown도 쓰므로 core에 남김) |
| 화면 고침 | Markdown 보기 뒤 `.sf` 탭에서 편집기가 숨은 채로 남던 문제, `closeAllTabs`(Markdown 막대 정리, 취소하면 아무것도 닫지 않음), pixel 문구를 플러그인으로 |
| 시작 파일 | `main.js` → `start.js` + `ide-main.js` + 제품별 시작 파일, core 단독 시작(`core-main.js`) |
| core 단독 시험 | `selftest-core.js` 8개와 의존 방향 시험 |
| 이동 | 같은 드라이브 이름 바꾸기(`ide` → `ide-pixel`, 파일 이동) 후 시험을 소유별로 나눔, `pack.js`·`measure.js`·README·바로가기·문서 링크 |

**안전망.** (1) `node --test`의 기준 이름 61개가 두 폴더의 합집합에 모두 있어야 한다. (2) pixel 자동 시험이 기준선과 줄 단위로 같아야 한다(35 ok, diff 0; 시험마다 달라지는 `pixel.exe` 프로세스 번호만 가린다). (3) 이동 직전의 소스를 Sofia 폴더 밖에 해시와 함께 백업했다(Sofia 폴더 안에 두면 자동 시험이 `.sf`를 세는 값이 달라진다). 백업은 세션 임시 폴더에 있어 나중에 지워질 수 있으니 오래 보관하려면 따로 옮긴다. Git 저장소 전체를 되돌리는 것은 다른 사람의 미커밋 변경까지 지우므로 복구 수단이 아니다.

**시험에서 알게 된 것.** 도트 편집기 자동 시험이 가끔 "캔버스에 크기가 없다"로 실패했다. 캔버스는 화면 크기가 정해지기 전에 300 × 150(기본값)이라, 기다림 조건을 `w > 200`으로만 걸면 기본값에 바로 통과한다. 검사와 같은 조건(`w > 200 && h > 150`)으로 기다리게 고친 뒤에는 폴더를 옮기기 전후로 계속 통과했다.

## 7. 두 검토와 반영

검토는 agy(안티그래비티)와 Codex(`--effort high`)가 각각 읽기 전용으로 했다.

| 지적 | 출처 | 처리 |
|---|---|---|
| Markdown 그림 읽기가 pixel에 있어 core 단독에서 실패 | 둘 다 | core로 옮기고 `.catch`를 붙임. 자동 시험이 상대 PNG 그림을 확인 |
| `runcore`가 pixel을 자동 등록해 빈 프로필이 비지 않음, 시험이 그 전역 상태에 기댐 | 둘 다 | 명시 등록으로 바꾸고, 호스트 없는 프로세스를 자식 프로세스로 시험 |
| Markdown 보기 뒤 `.sf` 탭에서 편집기가 영구히 숨음 | agy | 반영 |
| `closeAllTabs`가 Markdown 정리를 빼먹고 취소하면 반쯤 닫힘 | agy | 반영(먼저 묻고, 취소하면 그대로) |
| 패키징 때 `app.asar` 밖의 `../sofia-ide`가 없음 | 둘 다 | 임시 폴더에 복사해 묶음. 묶은 exe의 첫 기동으로 확인(준비 613 ms, 오류 0) |
| 단일 `IDE_ROOT`를 역할별로 나눠야 함 | agy | core 정적 파일(`IDE_ROOT`), Sofia 폴더(`SOFIA_ROOT`), 플러그인 파일(`web.root`), 제품 버전(`app.getVersion()`)으로 나눔 |
| preload에 pixel 채널이 박혀 있음, `invoke`는 허용 목록이 필요 | 둘 다 | 이름 있는 core 메서드 + 허용 목록 `plugin.invoke` |
| 페이지 파일 주입 위험, 프로토콜 경로 탈출 | 둘 다 | 이름 검사, 목록에 있는 파일만, 디코딩 오류 400, `path.relative` |
| 의존 방향 시험이 단어 검색만이면 부족 | Codex | require 그래프, 정적 파일, preload 채널, 패키지, 시작 방식까지 |
| 혼합 시험 파일(`runcore`·`complete`·`hosts`·`plugin-web`·`pixel-plugin`)을 소유별로 | 둘 다 | 나눔. 기준 이름은 모두 보존 |
| 백업은 Sofia 폴더 밖에 | 둘 다 | 반영 |
| PNG 툴팁·단축키 도움말 등 pixel 문구 | 둘 다 | 플러그인이 제공하게 함 |
| `bytecode` 예약, 호스트 필드·id 중복을 등록 때 검출 | Codex | 반영(시험 포함). 화면 쪽 플러그인 id 중복은 아직 |
| `file.save` 메뉴가 도트 탭에서 비활성 | agy | **하지 않음**(원래부터 있던 동작) |
| `fs:write`·`dot:save`가 열린 폴더 밖에도 씀 | agy | **하지 않음**(원래부터 있던 동작) |
| `returnsOf`의 pixel 규칙이 모든 호스트 클래스에 적용됨 | Codex | **하지 않음**(아래) |
| 공개 루트를 `app/`·`grammar/`·`node_modules/`로 좁히고 `realpath` 검사 | 둘 다 | **하지 않음**(아래) |

## 8. 검증 결과

| 항목 | 결과 |
|---|---|
| sofia-ide `node --test` | 33개 통과(실행 코어 10, 호스트 등록 4, 자동완성 3, `joinApis` 3, 플러그인 페이지 파일 5, preload 1, `startIde` 2, 의존 방향 5) |
| ide-pixel `node --test` | 58개 통과 |
| 기준 이름 | 분리 전 61개가 모두 남음, 중복 없음 |
| pixel 자동 시험 | 35 ok, 기준선과 diff 0(분리 후 3번) |
| core 자동 시험 | 8 ok(플러그인 없는 화면, F5(AST)·Ctrl+F5(C)가 명령 줄과 같음, `input()`, 오류 줄 이동, `import pixel`이 호스트 없이 AST로 도는지, Markdown 그림과 편집기 복귀·모두 닫기, PNG에 편집기가 없는지, 페이지 오류 없음) |
| 설정 저장 위치 | pixel `Roaming\Sofia IDE`(전과 같음), core `Roaming\Sofia Core IDE` |
| 묶기 | 임시 폴더 복사 방식으로 빌드, 묶인 exe 첫 기동 성공. `app.asar`에 시험 파일 0개, 패키지 5종(dompurify, marked, monaco-editor, vscode-oniguruma, vscode-textmate) |

## 9. 남은 일

**ide-arduino를 만들기 전에 필요하다고 보는 자리.** Arduino는 유한한 빌드와 업로드, 오래 사는 시리얼 모니터, 자기 오류 해석기가 있다. 지금 실행 계획은 `python <도구> … <파일>` 한 단계라서 가짜 보드가 `board.py`를 한 번 도는 시험은 이 근거가 되지 않는다.

- 호스트가 **실행 단계**(빌드 → 업로드 → 모니터)를 제공하는 자리(`planRun` 훅)
- 호스트별 **오류 해석**(`parseDiagnostics` 교체)
- 실행 전·후, 프로젝트 전환·앱 종료 때 플러그인이 자원을 비동기로 정리하는 훅(`beforeRun`/`afterRun`/`dispose`). 시리얼 포트는 업로드 전에 놓고 끝나면 다시 잡아야 한다
- 아래 창에 **탭 더하기**, 도구 막대에 보드·포트 선택을 붙일 **자리**(지금 pixel은 `btn-ai` 앞에 HTML을 직접 끼운다)
- 실행 옵션(`port`, `fqbn`)을 호스트로 넘기는 길

같은 방식(등록 자리 + 시험)으로 더하고, 시리얼 모니터는 Arduino를 만들 때 포트 소유권·취소·종료를 시험하는 따로 한 세션으로 설계한다.

**이번에 하지 않은 것.**
- `returnsOf`(sofia-complete.js): `addTimer → Timer`, `get·is·hits…`는 값 없음, 나머지는 `self`라는 **pixel 메서드 규칙을 모든 호스트 클래스에 적용**한다. 다른 호스트 API를 넣으면 체인 완성이 틀릴 수 있다. 반환 정보를 호스트 API 데이터에서 받아야 한다.
- core의 프로토콜 공개 범위는 sofia-ide 폴더 전체이고(전에도 그랬다) `realpath` 확인이 없다. 링크·junction을 쓰지 않아 지금은 문제 없지만, 공개 폴더를 `app/`·`grammar/`·`node_modules/`로 좁히는 것이 안전하다.
- `fs:write`(core)와 `dot:save`(pixel)가 열린 폴더 밖의 절대 경로에도 쓴다. 열린 폴더 하위로 제한하는 것을 검토한다.
- `파일 → 저장` 메뉴가 도트 탭(`kind.save`가 있는 탭)에서 꺼져 있다(Ctrl+S는 된다).
- 화면 쪽 플러그인 id 중복, 단축키 덮어쓰기는 검사하지 않는다. 탭 종류가 둘 이상 동시에 참인 경우(`kindOf`는 첫째를 고른다)도 시험하지 않는다. 파일 열기 처리기는 PNG가 일반 그림보다, 전용 처리기가 `asText`보다 먼저여야 한다는 순서가 계약이다.
- `core/hosts/pixel.js`에 실행 코어가 쓰지 않는 `exe`·`tool` 속성이 있다.
- `ide-pixel/docs/`의 옛 계획 문서와 `sofia-script/status/상태-2026-12-09.md`는 `ide/` 경로로 적힌 당시 기록이다.

## 10. 새 IDE 만들기 (ide-arduino 예)

1. `ide-arduino/`를 만든다. `package.json`에 `name`·`productName`·`main: app/main.js`. 의존성은 두지 않는다(Electron은 `../sofia-ide/node_modules/electron/cli.js`).
2. `app/core-ref.js`(ide-pixel의 것을 따라), `app/main.js`:
   ```js
   fromCore('app/start.js').startIde({ id: 'arduino', plugins: [createArduinoPlugin], selftest: path.join(__dirname, 'selftest.js') });
   ```
3. `app/arduino-plugin.js`: 호스트 정의, 채널, 페이지 파일(`web`), 프로젝트 틀, 예제 …
4. `app/arduino-renderer.js`: `SofiaIde.register({ id: 'arduino', setup(ide) { … } })`.
5. 시험: 호스트 등록은 가짜 호스트로 sofia-ide의 `hosts.test.js`가 이미 한다. 플러그인 쪽은 ide-pixel의 `pixel-plugin.test.js`와 `plugin-web-pixel.test.js`를 본뜬다.
6. 9장의 자리 중 필요한 것을 **sofia-ide에** 먼저 더한다(등록 자리 + 시험). 플러그인에 core 코드를 복사하지 않는다.
7. 묶기는 `ide-pixel/tools/pack.js`를 본떠 제품 입력(이름, 시작 파일, 출력 위치)만 바꾼다.

## 11. 활동 막대와 플러그인 설치 (같은 날 뒤에 더함)

요청: sofia-ide 창의 맨 왼쪽에 VS Code 같은 세로 버튼을 두고 파일·라이브러리·호스트를 고르게 하며, 라이브러리와 호스트를 **플러그인 방식으로 골라 설치**할 수 있게 한다. 위 1~10장은 이 일을 하기 전의 상태이고, 시험 개수는 이 장에서 바뀐 값을 적는다.

### 11.1 요청을 어떻게 읽었나

| | 읽은 뜻 | 적용 시점 |
|---|---|---|
| 호스트 | 플러그인 패키지를 IDE에 **설치·제거**한다. 호스트와 라이브러리와 화면 부품은 플러그인이 가져온다 | 다시 시작할 때 |
| 라이브러리 | 불러온 플러그인이 주는 라이브러리를 열린 프로젝트의 `lib/`에 **복사**한다 | 바로 |

호스트 등록, 채널 허용 목록(창을 만들 때 인자로 넘김), 페이지 스크립트 목록(`index.html`의 표시)이 모두 창을 열 때 정해지므로, 실행 중에 플러그인을 끼우지 않고 **다시 시작할 때 적용한다**. 이 읽기가 다르면(예: 다시 시작 없이 바로 켜기) 알려 주세요.

이번에 하지 않은 것(확장 자리로 남긴다): 코드 없이 목록만 있는 **라이브러리 전용 패키지**, 매니페스트로 라이브러리의 원본 경로를 적는 것(지금은 플러그인 코드가 `srcOf()`로 준다), 플러그인이 활동 막대에 **자기 보기를 더하는** 공개 등록 자리(`addActivityView`), 플러그인을 끄고 시작하는 **안전 모드** 옵션(`--plugins=`가 그 구실을 한다).

### 11.2 화면

- 맨 왼쪽 48px 막대(`#activitybar`), 도구 막대 아래에서 상태 표시줄 위까지 전체 높이. 버튼은 파일·라이브러리·호스트이고 `index.html`에 적혀 있다(등록 자리가 아니다).
- 보이는 보기의 버튼을 다시 누르면 사이드바가 접힌다(VS Code와 같다). Ctrl+B, 도구 막대의 `◧ 사이드바`, 보기 메뉴의 `사이드바`는 같은 접기이고, 보기 메뉴의 `파일`·`라이브러리`·`호스트`는 접혀 있어도 그 보기를 연다. 호스트 버튼에는 다시 시작이 필요하면 주황 점이 붙는다.
- 레이아웃: `applyLayout`이 창 폭에서 막대 폭을 뺀다. 그래서 같은 창에서 편집기가 48px 좁아진다.

### 11.3 플러그인 패키지 (`app/plugin-catalog.js`)

패키지는 `sofia-plugin.json`이 있는 폴더다(형식은 README의 "활동 막대와 플러그인 설치"). ide-pixel은 제품이면서 패키지다: `ide-pixel/sofia-plugin.json`이 `app/pixel-plugin.js`의 `createPixelPlugin`을 가리킨다.

- **찾는 곳**: Sofia 폴더 안의 폴더(sofia-ide 옆), `%APPDATA%\Sofia Core IDE\plugins\`, `--plugin-dir=`. 자동 시험은 이 PC에 있는 것을 보지 않고 시험용 패키지와 `--plugin-dir`만 본다(결과가 PC에 따라 달라지지 않도록).
- **설치 목록**: `settings.json`의 `installedPlugins`. `--plugins=a,b`는 한 번의 실행에 한해 이 목록을 덮어쓰고, 그때는 설치·제거 버튼이 이유를 말하며 거절한다.
- **제품이 가진 플러그인**(ide-pixel 안의 pixel)은 "이 IDE에 포함"이고 제거할 수 없다. 같은 id가 설치 목록에 있어도 한 번만 로드한다.

### 11.4 불러오는 순서와 고장 격리

```
ide-main 불러옴
  registerIpc()                      core 채널 먼저 (플러그인 채널이 core 것과 겹치면 거절되도록)
  제품의 플러그인마다 takePlugin     결함이면 시작을 멈춘다(제품의 결함)
  패키지 찾기 → 설치 목록의 것마다   createPlugin(main 불러와 함수 호출) → takePlugin, 실패하면 이유를 적고 건너뜀
  webOf(PLUGINS), 허용 채널 목록     창을 만들 때 쓴다
takePlugin(plugin) = checkPlugin(아무것도 안 바꿈: id, 호스트 전부, 채널, 라이브러리, web)
                   → 채널 열기(ipcMain.handle, 실패하면 연 것을 되돌림) → 호스트 등록 → 기록
```

한 플러그인이 일부만 올라가는 일이 없다는 점이 핵심이다. `registerHost`는 전역 `HOSTS`를 바꾸므로, 호스트 검사를 `core.checkHost`로 떼어 **모두 통과한 뒤에만** 등록한다. 고장 난 설치 플러그인은 시작을 막지 않고 호스트 보기에 이유가 빨갛게 보이며 거기서 제거할 수 있다.

실행 코어가 하나인지도 확인했다. 플러그인은 `core-ref.js`의 경로로, core는 상대 경로로 `runcore.js`를 부르는데, Windows에서 경로 철자가 다르면 모듈이 두 번 로드되어 호스트가 core가 모르는 `HOSTS`에 등록될 수 있다. ide-pixel의 시험이 로드 뒤 `require.cache`에 `runcore.js`가 하나뿐이고 `hostOf`가 pixel을 보는지 단언한다.

### 11.5 채널과 옵션

core 채널(preload에 이름이 있다): `packages:list`·`install`·`uninstall`·`restart`(`sofia.packages`), `lib:list`(`sofia.listLibs`). 의존 방향 시험의 "preload ⊆ 메인의 핸들러" 검사가 그대로 지킨다. 옵션: `--plugins=`, `--plugin-dir=`.

다시 시작: 메인이 `restartAfterClose`를 켜고 `win.close()`한다. 저장 안 한 파일이 있으면 기존 `will-prevent-unload` 질문이 뜨고, **취소하면 그 표시를 끈다**(안 그러면 나중에 손으로 닫을 때 갑자기 다시 시작한다). 창이 모두 닫히면 `app.relaunch()`로 같은 명령 줄로 다시 뜬다. 자동 시험에서는 아무것도 하지 않고 `{restarting: false, test: true}`만 돌려준다.

### 11.6 시험

- `core/test/plugin-catalog.test.js` 10개: 매니페스트(각 결함), 찾기, 명령 줄, 검사가 아무것도 바꾸지 않는지(거절된 플러그인이 호스트를 남기지 않음), 등록, 만들기(export 규칙, id 불일치, 던지는 코드), 불러오기(고장 난 것·없는 것을 건너뛰고 나머지는 올림), 보기의 상태(builtin·installed·adding·removing·error·available)와 다시 시작 필요 여부, 라이브러리 목록.
- 시험용 패키지 `core/test/fixtures/plugins/`: `demo`(설치됨: 호스트와 라이브러리), `broken`(설치됨, 불러올 때 던짐), `extra`(목록에만).
- core 자동 시험 4개 추가(8 → 12): 막대의 위치와 보기 바꾸기·접기, 고장 난 플러그인이 있어도 시작하고 이유가 보이는지와 설치한 플러그인의 호스트로 프로그램이 가는지, 설치·제거·취소와 다시 시작 안내(거절된 것은 다시 시작이 필요 없음), 라이브러리 설치·덮어쓰기 질문·"플러그인 필요" 안내.
- ide-pixel `core/test/plugin-install.test.js` 3개: sofia-ide가 ide-pixel을 패키지로 찾는지, 카탈로그로 로드한 pixel이 실행 코어 하나를 쓰고 호스트·예제·라이브러리·채널이 맞는지, 매니페스트와 플러그인이 같은 말을 하는지.
- **종단 시험**: `npm run selftest:installed`(ide-pixel). 플러그인 없는 core(`id: 'core'`)가 ide-pixel을 패키지로 찾아 설치된 것처럼 불러오고 pixel의 자동 시험 35개를 돌린다. 설치한 pixel이 곧 pixel IDE라는 증거다.

### 11.7 검증 결과

| 항목 | 결과 |
|---|---|
| sofia-ide `node --test` | 43개 통과(33 + 카탈로그 10) |
| ide-pixel `node --test` | 61개 통과(58 + 설치 3) |
| 의존 방향 시험 | 통과. 계산된 `require`는 두 곳만 허용(제품의 자동 시험 파일을 싣는 `ide-main.js`, 플러그인의 main을 싣는 `plugin-catalog.js`) |
| core 자동 시험 | 12개 통과, 고장 난 `broken` 플러그인이 설치된 채로 시작한다 |
| pixel 자동 시험(내장) | 35 ok. 기준선과 다른 것은 아래 둘뿐(통과·실패는 같다) |
| core + 설치한 pixel(`selftest:installed`) | 35 ok, 내장 pixel IDE와 **diff 0**, 플러그인 오류 메시지 없음 |
| 누출 변이(sofia-ide 복사본에 일부러 넣어 봄) | 깨끗한 복사본은 실패 0. 계산된 `require` 추가(`ide-main`, `plugin-catalog`), 플러그인의 계산된 `require` 제거, 코드에 pixel 낱말, preload에 pixel 채널, `index.html`에 플러그인 스크립트: 6종 모두 의존 방향 시험이 실패한다 |
| 실제 다시 시작(DevTools로 창을 조작, 임시 설정 폴더) | 설치 → 다시 시작 → 로드됨 → 제거 → 다시 시작 → 빠짐을 확인. 자동으로 다시 떴고, 설정 파일에 목록이 남음 |
| 묶은 앱(`pack.js`) | 호스트 보기가 asar 안의 매니페스트를 읽어 pixel을 "이 IDE에 포함"으로 보임, 라이브러리 `pixel.ui` 제공, 활동 막대 있음, pixel 채널 열림, 페이지 오류 0. asar에 시험 파일 0개 |

기준선과 달라진 것:
1. **`layout` 시험의 작은 창**: 600×420에서 편집기가 200px 이상이어야 하는데, 막대 48px 때문에 173px이 되어 실패했다. 사이드바 최소 120 + AI 창 최소 260 + 편집기 200 + 막대 48 = 628이라 600으로는 원래부터 못 맞춘다. 시험의 창 폭을 `600 + 막대 폭`으로 바꿔 "같은 편집기 공간"을 시험하게 했다. 이 단언이 실패하면 창 크기를 되돌리지 못해 뒤의 도트·Shape·복합개체 시험 4개가 캔버스 크기 0으로 연쇄 실패하던 것도 `finally`로 막았다.
2. **`minimap` 시험의 설명문 안 숫자**: 시험은 통과하고, 통과 때 적는 설명문의 "click → 5631, drag → 1593"이 "5504, 1469"로 바뀌었다(미니맵을 누르거나 끌었을 때 글이 스크롤된 위치). 막대를 임시로 CSS로 숨기고(`display: none`, 시험 뒤 파일 해시로 원래대로임을 확인) 같은 시험을 돌렸더니 기준선과 **diff 0**(5631, 1593)이 되었다. 그러므로 원인은 막대가 편집기를 48px 좁힌 것이고 다른 변화는 없다. 새 값을 기준으로 삼는다.
3. 시험용 라이브러리의 파일을 `.sf`가 아닌 `kit.txt`로 했다. Sofia 폴더 안의 `.sf`를 세는 문법 시험(214개)이 늘어나 기준선과 달라지기 때문이다.

### 11.8 남은 일

- 저장하지 않은 파일이 있을 때의 다시 시작(질문에서 **취소**하면 다시 시작도 취소되는 것)은 코드로 막았지만 자동으로 시험하지 못했다(네이티브 대화상자). 손으로 확인해야 한다.
- 설치한 플러그인의 라이브러리는 그 플러그인이 `libs`의 `srcOf`로 준다. 코드 없이 데이터만 있는 패키지는 아직 없다.
- 설정 폴더는 시작한 제품의 것이다: sofia-ide에 pixel을 설치해 쓰면 pixel 플러그인의 도트 초안과 완성 목록 캐시는 `%APPDATA%\Sofia Core IDE`에 쌓이고, ide-pixel(`Sofia IDE`)의 것과 따로다. 설치한 플러그인 목록(`installedPlugins`)도 제품마다 따로다.
- 플러그인 코드는 IDE와 같은 권한이다. 지금은 사용자가 둔 폴더만 보지만, 내려받은 패키지를 설치하는 길을 열 때는 출처 확인이 먼저 필요하다.

## 12. 호스트 저장소 sofia-host로 옮기기 (2026-12-10, 같은 날 뒤에 더함)

요청: 호스트들을 저장소 하나(`sofia-host`)에 모으고, sofia-ide의 플러그인 창에 그 안의 호스트가 보이고 하나씩 설치되게 한다. 이 장은 그 1·2단계(구조 만들기, pixel 옮기기)이고, GitHub에서 내려받는 설치(3·4단계)는 아직 하지 않았다. 11장의 "ide-pixel은 제품이면서 패키지다"는 이 장으로 바뀐다: 패키지는 `sofia-host/hosts/pixel`이고, ide-pixel은 제품만 남았다.

### 12.1 배치

```
Sofia/
  sofia-ide/                         core IDE (바뀐 것: toolPaths, 컬렉션, ctx.core, SOFIA_SCRIPT_DIR)
  ide-pixel/                        제품만: app/main.js, app/core-ref.js, tools/, core/test/product.test.js
  sofia-host/                       호스트 저장소 (git init만, 커밋 없음)
    sofia-plugins.json              { "dir": "hosts" }
    hosts/pixel/                    옛 sofia-host-pixel(런타임) + 옛 ide-pixel의 플러그인 코드
      sofia-plugin.json             main: ide/app/pixel-plugin.js
      ide/app/                      pixel-plugin, pixel-renderer, 편집기들, png, selftest, pixel.css
      ide/core/                     hosts/pixel.js, pixelapi.js, test/(10개 + _sofia.js)
      pixel.py, build.py, tests.py, *.c, docs/, examples/, lib/ …
```

### 12.2 위치에 기대지 않기

| 자리 | 전 | 후 |
|---|---|---|
| Python 도구(`pixel.py`·`build.py`·`tests.py`) | 폴더 이름 `sofia-host-pixel`로 배치를 짐작 | 코어는 `SOFIA_SCRIPT_DIR`, 없으면 위로 올라가며 `sofia-script/`를 찾는다. `pixel.exe`는 자기 `build/`. 옛 한 폴더 배치는 `../../include/sofia.h`가 있는지로만 알아본다 |
| IDE의 실행 | 환경변수를 넣지 않음 | `Runner`의 `env`에 `SOFIA_SCRIPT_DIR`(F5·F6·Ctrl+F5, 나중에 호스트로 다시 실행, Shape·복합개체 미리보기 모두 이 한 `Runner`를 지난다) |
| 호스트 도구 찾기 | 프로젝트 폴더에서 위로 상대 후보 | 호스트가 `toolPaths`(절대 경로)를 주면 설정한 경로 다음, 위로 찾기 **전에** 본다. 받은 프로젝트 안의 같은 이름 도구가 호스트의 도구를 가로채지 못한다 |
| 플러그인의 실행 코어 | `core-ref.js`의 경로로 `require` | `ctx.core`로 받는다. 없으면 이유를 말하며 던진다. 경로 철자가 달라 `runcore.js`가 둘로 로드될 일이 없다 |
| pixel 호스트의 폴더 | Sofia 폴더 기준으로 짐작 | `HOST_ROOT`를 `pixel.js`의 자리에서 계산. asar 안이면(묶은 앱) 옛 배치로 폴백한다(외부 프로세스는 asar를 못 읽는다) |
| 패키지 찾기 | Sofia 폴더 안의 폴더 한 층 | 그 폴더가 컬렉션(`sofia-plugins.json`)이면 그 `dir` 안의 폴더들도. core는 저장소 이름을 모른다(의존 방향 시험이 그대로 지킨다) |
| pixel의 Node 시험 | `../../../sofia-ide/…` | `_sofia.js` 하나가 sofia-ide의 자리를 안다(`SOFIA_IDE_DIR`로 바꿀 수 있다) |

`toolPaths`를 `toolCandidates`에 절대 경로 문자열로 섞지 않고 따로 둔 것은, `TOOLS`가 언제나 조각 배열이라는 기존 약속(`ide-main.js`가 도구가 없을 때 `join('/')`로 안내 글을 만든다)을 깨지 않기 위해서다.

### 12.3 검토

agy(gemini neon high, 읽기 전용)에게 계획을 검토받았다. 받아들인 것: `Runner`에 `SOFIA_SCRIPT_DIR`, 폴더 이름 대신 `include/sofia.h`로 옛 배치 알아보기, 위로 올라가며 코어 찾기, 절대 경로 도구를 프로젝트 폴더보다 먼저(하이재킹 방지), `ctx.core`, 컬렉션 매니페스트, 시험의 경로 길잡이 한 곳, `pack.js`는 매니페스트와 `ide/`만 싣고 시험은 빼기, asar 안이면 `HOST_ROOT`를 쓰지 않기, 이동 중 Sofia 안에 사본이 둘 생기지 않게 백업을 Sofia 밖에(`.sf` 개수를 세는 자동 시험), `productName` 단언은 제품에 남기기. 미룬 것은 12.5.

### 12.4 검증 결과

| 항목 | 결과 |
|---|---|
| sofia-ide `node --test` | 45개 통과(43 + `toolPaths` 1 + 컬렉션 1) |
| pixel 패키지 `node --test ide/core/test` | 61개 통과 |
| ide-pixel `node --test core/test` | 2개 통과(제품) |
| core 자동 시험 | 12개 통과 |
| pixel 자동 시험(내장) | 35 ok, 11장의 기준선과 **diff 0** |
| core + 설치한 pixel(`selftest:installed`, `--plugin-dir=sofia-host`) | 35 ok, 내장과 **diff 0** |
| pixel 런타임 `tests.py` | 546/546 |
| 묶은 앱(`pack.js`) | pixel이 "이 IDE에 포함", `pixel.ui` 제공, 활동 막대, pixel 채널, 페이지 오류 0, asar에 시험 파일 0개(`sofia-host`에서는 매니페스트·`sofia-plugins.json`·`ide/app`·`ide/core/{hosts,pixelapi}`만) |

### 12.5 남은 일 (3·4단계에서)

- AI 창의 읽기 권한이 `DOCS_ROOT` 하나다. 사용자 폴더(`%APPDATA%\…\plugins\pixel`)에 설치한 플러그인의 문서·예제를 AI가 읽으려면, 플러그인이 준 문서·예제 폴더만 더 허용해야 한다(플러그인 폴더 전체나 설정 폴더는 안 된다).
- 패키지를 찾는 순서(`--plugin-dir` > 사용자 설치 > 개발 폴더로 바꾸기), 다른 자리의 같은 id는 우선인 것이 조용히 이기게 하기, 묶은 앱에서는 Sofia 폴더를 찾지 않기.
- `insideRoot`에 `realpath` 검사(내려받은 패키지 안의 심볼릭 링크), 사용자 폴더에서는 폴더 이름 == `id`.
- ~~GitHub Releases에서 호스트별 zip과 `catalog.json`: 허용 목록, HTTPS, SHA-256, 설치 동의, Zip Slip 차단, 임시 폴더에 풀고 이름 바꾸기.~~ **2026-12-11에 했다(`app/plugin-remote.js`).**
  - 호스트 보기가 sofia-host의 `catalog.json`을 읽어 이 플랫폼의 호스트를 보인다(10분 기억, ⟳로 다시 읽기).
  - 허용 목록은 목록 주소와 `…/sofia-host/releases/download/`다. 내려받은 파일의 크기와 SHA-256을 목록과 맞춰 본다.
  - zip 리더를 직접 썼다(zlib). 저장·deflate만 읽고, 경로(`..`, 절대 경로, `\`, 드라이브)·링크·대소문자만 다른 같은 이름·CRC를 검사한다. zip 안에는 id 이름의 폴더 하나만 있어야 한다.
  - `plugins/.download-<id>-*`에 풀고 매니페스트 id를 확인한 뒤 이름을 바꾼다. 실패하면 남기는 것이 없다. 업데이트는 전에 내려받은 것(`plugins/` 안)만 하고, 개발 폴더의 같은 id는 바꾸지 않는다.
  - 설치 전에 Windows 대화 상자로 묻는다. `requires.sofia-script`는 최소 버전으로 보고, 런타임(`sofia.py`의 `VERSION`)이 그보다 낮으면 막는다.
  - 시험에는 `SOFIA_PLUGIN_CATALOG`를 쓴다. 자동 시험은 127.0.0.1에 목록을 띄우고, 그 밖에는 인터넷에 나가지 않는다.
  - 남은 것: 받는 동안의 진행률, 서명된 목록(지금은 GitHub HTTPS와 저장소를 믿는다).
- ~~묶은 앱의 런타임은 asar 밖(`resources/runtime`)에 둬야 한다.~~ **2026-12-11, core 제품은 됐다:** `tools/make_release.py`가 sofia-script 릴리스(1.0.1부터 설명서 세 개와 `예제/폴더구조` 포함)를 `resources/runtime`에 넣는다. 묶은 앱에서 시스템 Python 없이 core 자동 시험 12개가 통과하고, `%APPDATA%`에 설치한 pixel 릴리스도 그 Python으로 `pixel.py`를 돌려 플러그인 폴더의 `pixel.exe`로 실행된다. ide-pixel의 `pack.js`는 아직 런타임을 넣지 않는다. 또 sofia-ide를 목록으로 고르지 않고 빼는 방식이라 sofia-ide의 `.git`까지 담을 수 있었다(같은 날 제외 목록에 `.git`, `dist`, `assets`를 더했다). 나중에 sofia-ide의 `pack.js`처럼 넣을 것을 목록으로 정하는 편이 낫다.
- sofia-ide 저장소에 `sofia-script`를 서브모듈로 넣고 `SOFIA_ROOT`가 그것을 먼저 보게 하기.
