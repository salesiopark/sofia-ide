# pixel 플러그인의 IDE 기능

pixel 호스트 패키지(`sofia-host/hosts/pixel`)는 sofia-ide의 **플러그인**이기도 하다. sofia-ide(편집, AST·C 실행, AI 창)에 이 플러그인을 설치하면 다음이 더해진다: pixel 게임 실행, 그림·소리 보기, 도트·Shape·복합개체 편집기, 게임 프로젝트 틀, pixel 예제, pixel 모듈 자동완성. 이 문서는 그 화면과 키, 설정, 파일, 시험을 적는다. 편집기·실행·AI 창 자체는 [sofia-ide의 README](https://github.com/salesiopark/sofia-ide/blob/main/README.md)에 있다.

이 문서에서 `ide/…`는 이 패키지의 `ide/` 폴더(`sofia-host/hosts/pixel/ide/`)다. 같은 폴더에 계획 문서가 있다: 방향은 [전용IDE개발방향.md](전용IDE개발방향.md), 단계와 완료 기준은 [전용IDE제작계획.md](전용IDE제작계획.md), 편집기마다 계획 하나.

> 2026-12-11까지는 sofia-ide에 이 플러그인을 넣어 묶은 제품 **ide-pixel**("Sofia IDE", 설정 폴더 `%APPDATA%\Sofia IDE`)이 따로 있었다. 지금은 sofia-ide에 설치해서 쓴다. 이 문서는 그 제품의 README에서 왔다.

## 설치와 실행

- **배포판:** [sofia-ide 릴리스](https://github.com/salesiopark/sofia-ide/releases/latest)를 실행한다. 왼쪽 활동 막대의 **호스트** 보기에서 Pixel을 **내려받아 설치**하고 다시 시작한다.
- **소스 폴더에서:** sofia-ide를 `npm start`로 실행한다. 옆의 `sofia-host/`(이 저장소, 패키지 모음 `sofia-plugins.json`)를 찾아 호스트 보기에 Pixel을 보인다. 설치하면 이 폴더의 개발 중인 코드를 그대로 쓴다. 설치 목록은 `%APPDATA%\Sofia Core IDE\settings.json`의 `installedPlugins`다.
- 소스 폴더에서는 실행 도구가 Sofia 폴더의 것이다. Python은 `SOFIA_PYTHON` 또는 PATH의 `python`이다. 배포판은 `resources\runtime`의 것을 쓴다.

## 화면과 키

| 자리 | 하는 일 |
|---|---|
| 맨 위 메뉴바 | **파일 · 편집 · 실행 · 보기 · 도구 · Lib · 예제 · 도움말** 드롭다운 메뉴 (**새 프로젝트**, 새 파일, **최근 폴더**, 저장/모두 저장, 편집·찾기, 실행/멈춤, 보기 전환, **도구 → 새 도트 그림...**, **도구 → 새 Shape 모양...**, **도구 → 새 복합개체...**, **Lib → pixel.ui**(위젯 라이브러리를 열린 폴더의 `lib/ui`에 복사, `lib`이 없으면 만들고, 이미 있으면 덮어쓸지 묻는다), **예제 → sofia / pixel** 바로 열기(pixel은 주제별 묶음과 **전체 (번호 순)**, 아래), 단축키 안내) |
| 메뉴바 아래 툴바 | 묶음마다 단추가 모여 있다: 파일(새 파일. 폴더 열기·저장·실행 취소·찾기는 단추 없이 메뉴와 단축키로), 실행(실행·프로젝트·C 실행·멈춤), 보기(탐색기·패널 토글·출력 지움), **Pixel**(**🧩 새 복합개체**, **🎨 새 도트 그림**), **🤖 AI**(AI 창 토글). 오른쪽에 실행 대상(`F5: game/battle.sf   F6: main.sf`)이 보인다. 묶음 왼쪽의 손잡이(⋮)를 끌어 묶음의 자리를 바꾼다(보기 → 툴바 순서 초기화) |
| 왼쪽 | 폴더 트리. 생성물인 `build/`는 흐리게 보인다. **파일·폴더를 마우스로 끌어 다른 폴더에 놓으면 옮겨진다**(폴더 위에 놓기, 파일 위에 놓으면 그 파일이 든 폴더, 빈 곳에 놓으면 연 폴더). 놓을 수 있는 폴더는 파랗게 강조된다. 연 폴더 밖으로는 못 옮기고, 폴더를 자기 안으로, 또는 이미 있는 폴더로 옮기는 것은 안 되며, 같은 이름이 있으면 덮지 않고 알린다. 옮기는 파일이 열려 있으면 먼저 저장하고, 탭이 새 자리로 따라간다. 옮겨도 `import` 경로나 `here()` 경로는 고쳐지지 않으니(`.sf`·폴더는 출력 창이 알려 준다) 직접 맞춘다 |
| 가운데 | 탭과 편집기(Monaco). `.sf`는 TextMate 문법(`grammar/`)으로 색칠한다. 그림 파일(`.png`, `.jpg`, `.gif`, `.bmp`, `.webp`)은 그림으로 보인다(아래). 소리 파일(`.wav`, `.mp3`, `.ogg`)을 누르면 편집창 자리에 작은 플레이어가 뜬다. ▶/⏸ 버튼으로 재생하고 멈추며, 슬라이더로 재생 위치와 소리 크기를 고르고, 🔁 반복을 켤 수 있다. 다른 탭으로 가면 소리가 멈추고, 탭을 닫으면 소리를 놓는다. `이름.shape.json`은 **Shape 편집기**로, `ani-이름.json`은 **복합개체 편집기**로 열린다(아래). 오른쪽 가장자리의 **미니맵**에 코드 전체가 작게 보이고, 지금 보이는 곳이 밝은 띠로 표시된다. 미니맵을 누르면 그곳으로 가고, 띠를 끌면 따라 움직인다. **보기 → 미니맵**으로 끄고 켜며, 고른 것은 설정 파일에 남는다 |
| 오른쪽 | **AI 창**(Claude / Gemini / Codex와 대화, 아래). 툴바의 **🤖 AI**, **보기 → AI 창**, Ctrl+Shift+A로 열고 닫는다 |
| 아래 | 출력 창과 문제 창 |

**예제 메뉴의 묶음.** 예제 폴더(`sofia-host/hosts/pixel/examples/pixel-ex` 등)에 `categories.json`이 있으면 그 종류의 예제를 주제별 하위 메뉴로 나눈다. `groups`(`[{ "name": 묶음 이름, "items": [폴더 이름…] }]`)의 순서대로 나오고, 메뉴에서 폴더 이름 오른쪽에 `titles`(`{ 폴더 이름: 한 줄 설명 }`)의 설명이 흐리게 붙는다. 어느 묶음에도 없는 폴더(새로 만든 예제)는 맨 끝 **기타**에 저절로 들어가고, 없는 폴더 이름은 건너뛴다. 맨 아래 **전체 (번호 순)**에는 모든 예제가 있다. 파일이 없거나 읽지 못하면 예전처럼 한 줄 목록이다(지금 sofia). 예제 메뉴를 열 때마다 목록을 다시 읽는다.

트리와 편집기 사이, 편집기와 AI 창 사이, 편집기와 출력 창 사이의 경계선을 끌면 크기가 바뀐다. 경계선을 두 번 누르면 처음 크기로 돌아간다. 바꾼 크기는 설정 파일에 남아 다음에 열 때도 쓰인다. 창이 작아져도 트리, 편집기, 출력 창이 저마다 조금씩은 보이게 남는다.

트리에서 그림 파일을 한 번 누르면 탭에 그림이 보인다. 점이 번지지 않게 정수 배로 창에 맞춰 키우고(최대 32배, 창보다 크면 줄인다), 투명한 곳은 바둑판 무늬다. 위 막대에 이름·크기·파일 크기가 있고, −/+ 단추나 마우스 휠로 확대를 바꾸며 **맞춤**은 창에 맞춘 크기로 돌아간다. 그림 탭에서는 저장·편집 단추가 꺼진다.

**도트 편집기(IDE 안).** PNG는 트리에서 **한 번 누르면** 편집창 자리에 도트 편집기가 열린다(`ide/app/dot-editor.js`, 규칙은 `ide/app/dot-core.js`, AI 창에서 [`/dotmap`으로 그리기](AI-도트-그리기-계획.md)). 위 막대에서 연필(B)·지우개(E)·채우기(F)·색 집기(I, Alt+클릭)·선(L)·사각형(R)·타원(O)을 고르고(Shift: 곧은 선·정사각형·원, T: 속 빈/속 찬), 왼쪽 단추는 왼쪽 색, 오른쪽 단추는 오른쪽 색(처음엔 투명이라 지우개)으로 그린다. 거울(M: 좌우·상하·네 방향), 격자(G), 양파 껍질(K, 앞뒤 프레임을 흐리게), 휠 확대·가운데 단추나 Space+끌기 이동, 0은 맞춤. 화살표는 그림 밀기(가장자리로 돌아 나온다), A는 뒤집기·밀기·비우기를 모든 프레임에, PageUp/PageDown은 프레임 이동, N/D는 새 프레임/복사. 오른쪽 칸에 색(RGB 막대·#rrggbb·팔레트 64색·방금 쓴 색·밝기 16단계), **애니메이션**(＋ 새 애니메이션: 이름·프레임 차례·간격·되풀이, ▶ 미리 보기), 미리 보기(P 재생, 배경 바꾸기)가 있고, 아래 띠에 프레임이 늘어선다. 실행 취소는 Ctrl+Z / Ctrl+Y(그림·프레임·애니메이션 모두, 200번까지).
- **저장은 Ctrl+S**(탭에 ●가 있는 동안은 파일이 그대로다). PNG 하나가 곧 그림이다: 프레임 크기·장수·애니메이션은 PNG 안의 `tEXt` 글 덩이(키 `sofia-dot`, ASCII JSON)에 적히므로 다른 프로그램은 보통 PNG로 읽고, 편집기는 그 덩이로 같은 모양으로 다시 연다. 덩이가 없는 PNG는 프레임 크기를 먼저 묻는다(짐작한 값이 들어 있다. **한 장으로 열기**, **이미지로 보기**도 있다). 화면은 가로·세로 128점, 64프레임, 애니메이션 16개까지다.
- 반투명한 점이 있는 PNG는 열 때 막대로 몇 개인지 알리고(알파 128 이상은 불투명, 아래는 투명이 된다), 처음 저장할 때 한 번 더 묻는다.
- 고친 것은 2.5초 뒤 프로젝트 밖(사용자 폴더 `dot-drafts`)에 **초안**으로 따로 적힌다. IDE가 저장 없이 끝났다면 다음에 그 PNG를 열 때 "복구 / 버리기" 막대가 뜬다. 저장하거나 탭을 닫으면 초안이 지워진다. 창으로 돌아올 때 디스크의 PNG가 바뀌었으면(다른 프로그램, AI) 고친 것이 없는 탭은 다시 읽고, 있는 탭은 그대로 둔다.
- **.sf 내보내기**(Ctrl+E): PNG 옆에 `이름.sf`를 쓴다. 프레임 하나에 애니메이션이 없으면 `px.DotMap` 모듈(`이름.make()`), 아니면 스프라이트 모듈(`이름.sprite()`, `이름.play(s, '이름')`, 저장된 PNG를 `here('이름.png')`로 읽는다). 파일 이름이 모듈 이름 규칙(영문 소문자로 시작, 소문자·숫자·_ 24자까지)에 맞아야 하고, DotMap 모듈만은 이름을 따로 물어본다. 이미 있는 파일이 편집기가 만든 것이 아니면 덮어쓸지 묻는다. **코드 복사**는 같은 글을 클립보드에 넣는다.
- 128점보다 큰 그림·사진처럼 색이 많은 PNG는 편집기 대신 이전처럼 그림으로 열고, 위 막대의 **✎ 편집**을 누르면 편집기로 연다. **도구 → 새 도트 그림...**(Ctrl+Shift+D)은 이름과 크기를 받아 새 PNG를 만들어 연다.

**Shape 편집기.** `이름.shape.json`을 열면(트리에서 누르기, 또는 **도구 → 새 Shape 모양...**으로 만들기) 편집창 자리에 꼭짓점 편집기가 뜬다. 설계와 규칙은 [Shape편집기-계획.md](Shape편집기-계획.md).
- 캔버스: **✎ 그리기**(V, 점 찍기. 첫 점을 누르거나 Enter로 닫기. 닫은 뒤에는 변을 눌러 점 끼우기), **✥ 옮기기**(S, 점·변 끌기, 빈 곳 끌면 화면 이동), **✕ 지우기**(D). 휠은 확대, 가운데·오른쪽 단추나 Space+끌기는 화면 이동, F는 맞춤, 화살표는 고른 점 이동, Ctrl+Z / Ctrl+Y는 실행 취소 / 다시 실행. 칠한 모양은 `px.Shape`의 채우기 규칙과 점마다 같다(호스트 그림과 비교해 시험한다).
- 검사: 자기교차·되돌아가는 꼭짓점·넓이 0·같은 점 등을 오른쪽 **도형** 칸에 띄우고 누르면 그 점·변이 붉게 표시된다. 오류가 있으면 내보내기와 미리보기가 꺼진다.
- **판정 모양**: 도형대로 / 직접 그리기(볼록 3~8점) / 상자 / 원 / 바꾸지 않음. 호스트는 볼록 다각형 하나만 받으므로(`setHitPolygon`), 오목하거나 꼭짓점이 8개를 넘는 도형은 볼록 껍질(8점 이하로 줄인 것)을 판정으로 보내고 그 사실을 알린다. 정확한 볼록 조각은 색칠해 보이고 `HIT_PARTS` 자료로만 내보낸다.
- **몸**: 없음 / static / dynamic / kinematic, bounce·friction·sensor, dynamic에서만 damping·rotate·gravityScale, 이름표(`setTag`).
- **저장**: 고칠 때마다 조금 뒤에 같은 파일에 저절로 쓴다(저장 단추도, 저장하지 않은 표시도 없다. 점이 3개 미만이면 쓰지 않는다). 탭을 닫거나 다른 탭으로 가거나 Ctrl+S를 누르면 기다리던 것을 바로 쓴다.
- **내보내기**: 같은 폴더에 `이름.sf`(모듈)를 쓴다. 쓰는 법은 `import 이름` 다음 `이름.spawn()`(그림만은 `이름.make()`). 이미 있는 파일이 Shape 편집기가 만든 것이 아니면 덮어쓸지 묻는다. **코드 복사**는 같은 글을 클립보드에 넣는다.
- **▶ 떨어뜨려 보기**: 바닥·비탈·벽이 있는 작은 프로그램을 임시 폴더(`%TEMP%\sofia-shape-preview`)에 만들어 pixel 호스트로 돌린다. 클릭하면 하나 더 떨어지고 `를 누르면 몸 테두리가 보인다. 출력 창과 Shift+F5는 다른 실행과 같다.

**복합개체 편집기.** 여러 그림·스프라이트·도형을 묶어 한 개체로 만들고, 부품의 자세와 움직임(클립)을 짜서 게임이 `import`해 쓰는 모듈로 내보낸다. `ani-이름.json`을 열면(트리에서 한 번 누르기, 더블클릭도 같다. 또는 **도구 → 새 복합개체...**) 편집창 자리에 편집기가 뜬다. 설계는 [복합개체편집기-계획.md](복합개체편집기-계획.md).
- **폴더 규칙.** 결과물은 `main.sf`가 있는 폴더 아래 `ani/이름/`에 모인다: `ani-이름.json`(모델), `이름.sf`(내보낸 클래스 모듈), 부품 파일(PNG, `.shape.json`). 부품 파일은 이 폴더로 **복사**되어 폴더 하나를 통째로 옮겨도 된다. 이름은 모듈 이름 규칙(영문 소문자로 시작, 소문자·숫자·_ 24자까지)이다. 게임에서는 `import ani.이름.이름` 다음 `let h = 이름.spawn(x, y)`, `h.play('클립')`.
- **화면.** 왼쪽 **부품 트리**(묶음·그림·스프라이트·도형, 끌어서 부모·차례 바꾸기, 부모는 묶음만), 가운데 **무대**, 오른쪽 **자세 칸**(이름, x·y·회전·배율·투명도·보임·기준점, 값마다 ◇ 키 단추), 아래 **시간 띠**(클립, 길이, 되풀이, 재생, 이름표, 키 마름모). 시간은 모두 정수 **프레임**이고 파일의 FPS(`config.sf`의 FPS와 같아야 하며 다르면 아래 줄에 노란 글로 알린다)로 읽는다.
- **배치 / 움직임.** **배치**에서는 부품을 끌면 처음 자세가 바뀌고, **움직임**에서는 클립의 프레임을 고르고 부품을 끌면 그 프레임에 키가 찍힌다(처음 키가 없으면 프레임 0에 시작값도 함께). 도구: ✥ 옮기기(V), ⟳ 돌리기(R, Shift 15도씩), ⤢ 크기(S), ◎ 기준점(P, 배치에서만). 선택한 부품의 상자 안을 누르면 겹친 다른 부품이 있어도 그 부품이 끌린다. 키마다 **보간**(직선·천천히 시작·천천히 끝·양쪽 천천히·계단)을 고르고, K는 고른 부품의 모든 값을(Shift+K: 모든 부품) 지금 프레임의 키로 찍는다. 이름표(`＋이름표`)는 게임이 `h.onEvent(이름)`으로 받는다. 되풀이 클립은 마지막 프레임이 처음 자세로 이어진다.
- **부품 더하기.** `＋묶음`, `＋그림·도형…`(PNG는 도트 편집기가 저장한 프레임 정보가 있으면 스프라이트, 없으면 그림. `.shape.json`은 도형). `✎ 원본 편집`은 그 파일을 도트 편집기·Shape 편집기 탭으로 연다. 원본을 고친 뒤 **원본 다시 읽기**(탭으로 돌아올 때도 저절로)로 반영한다.
- **저장·내보내기.** 고칠 때마다 조금 뒤에 `ani-이름.json`과 `이름.sf`가 함께 저절로 쓰인다(저장 단추 없음. 모델에 문제가 있으면 쓰지 않고 아래 줄에 알린다. 탭을 닫거나 다른 탭으로 가거나 Ctrl+S에서는 바로 쓴다). `이름.sf`의 첫 줄 머리글이 없는 파일은 한 번 묻고 덮는다. **▶ 호스트에서 보기**는 진짜 pixel 호스트로 내보낸 모듈을 임시 폴더(`%TEMP%\sofia-comp-preview`)에서 돌린다(클릭: 다음 클립). **코드 복사**는 내보낼 글을 클립보드에 넣는다.
- **키.** Space 재생·멈춤, ←/→ 한 프레임, Home/End, Delete(무대: 고른 부품, 시간 띠: 고른 키), Ctrl+Z / Ctrl+Y, F 맞춤, Esc 선택 풀기, 휠 확대, 가운데 단추나 Space+끌기 이동.

**Markdown 보기.** `.md` 파일을 열면 편집기 위에 **✎ 편집 / 👁 보기** 막대가 생긴다. **Ctrl+Shift+V**(또는 **보기 → Markdown 보기 / 편집**)로 오간다. 보기는 저장하지 않은 고침까지 그려 보이고(`marked`로 그리고 `DOMPurify`로 스크립트와 이벤트 속성을 걸러 낸다), 코드 블록 중 `sofia`·`sf`·`lua`는 편집기와 같은 색으로 칠한다. 오갈 때 보던 자리가 이어지고, 보기에서 문단을 **두 번 누르면** 그 문단의 첫 줄에 커서를 두고 편집으로 돌아간다. 링크: `#제목`은 그 제목으로, 상대 경로는 IDE에서 열고(`.md`면 보기로, `#제목`까지), `http(s)`는 브라우저로 연다. 그림은 md 파일의 폴더 기준으로 읽는다. 다음에 여는 `.md`는 마지막에 둔 쪽(편집이나 보기)으로 열린다. 글자 크기(Ctrl+휠, Ctrl+=/−)는 편집기와 같이 바뀐다.

**AI 창.** 편집기 오른쪽 창에 요청을 쓰고 Enter(줄 바꿈은 Shift+Enter)를 누르면, 창 위쪽 메뉴에서 고른 **Claude**(`claude`) , **Gemini**(`gemini` CLI 또는 Antigravity CLI `agy`), **Codex**(`codex`) 중 하나가 열린 폴더에서 일하고 그 결과가 바로 프로젝트에 들어간다.
- 창 위쪽의 **Claude / Gemini / Codex** 선택 상자와 그 옆의 **세부 모델 선택 상자**로 원하는 모델(예: Claude의 `Sonnet (최신)`·`Opus (최신)`·`Haiku (최신)`·`Fable (최신)`, Gemini의 `Gemini 4 Neon`·`Gemini 4 Carbon`·`Gemini 4 Hydrogen`, Codex의 `GPT-6.2-Sol`·`GPT-6.2-Astra` 등)을 고를 수 있다(실행 중에는 잠긴다). Codex를 고르면 모델 옆에 **추론 강도 선택 상자**(`추론 기본`·`low`·`medium`·`high`·`xhigh`…, 그 모델이 지원하는 것만)가 나타난다.
- IDE를 열 때와 `↻` 단추를 누를 때 각 CLI(`claude --help`, `agy models`, `codex debug models`)에서 최신 모델 목록을 동적으로 받아와 캐시(`ai-models.json`)하므로 항상 각 계열의 최신 버전이 뜬다. 고른 제공자(`aiProvider`)와 세부 모델(`aiModel`, `geminiModel`, `codexModel`)·Codex 추론 강도(`codexEffort`)는 설정 파일에 저장되며, 제공자마다 대화 세션이 따로 유지된다.
- **Claude**: Claude Code가 설치되어 로그인되어 있으면 된다(`npm install -g @anthropic-ai/claude-code` 다음 터미널에서 `claude`를 한 번 실행).
- **Gemini**: `@google/gemini-cli`(`npm install -g @google/gemini-cli`) 또는 Antigravity CLI(`agy`)가 설치되어 로그인되어 있으면 자동으로 찾아 쓴다. 쓰는 만큼 각 계정의 사용량이 든다.
- **Codex**: `@openai/codex`(`npm install -g @openai/codex`)가 설치되어 로그인되어 있으면 자동으로 찾아 쓴다. `codex exec --json`으로 불러, 새 요청은 `exec`, 이어지는 요청은 `exec resume <대화 ID>`로 보낸다. 모델을 `자동 (codex 설정)`으로 두면 `~/.codex/config.toml`의 모델과 추론 강도를 그대로 쓴다. 명령 실행 허용을 끄면 샌드박스 `workspace-write`(어디서나 읽고 프로젝트 폴더에만 쓰며 네트워크는 막힘), 켜면 `danger-full-access`(샌드박스 없음)로 돌고, 사람의 승인을 기다리지 않게 `approval_policy=never`를 붙인다. 쓰는 만큼 OpenAI 계정의 사용량이 든다.
- 요청에는 지금 편집기의 파일, 커서 줄, 고른 부분이 함께 간다(`[IDE: 지금 편집기의 파일 main.sf, 커서 12줄 …]`). 그래서 "이 부분을 고쳐 줘"라고 써도 된다.
- 보내기 전에 저장하지 않은 파일을 모두 저장한다(Claude Code는 디스크의 파일을 읽는다).
- 답은 쓰이는 대로 Markdown으로 보인다. 쓴 도구가 줄마다 보이고(`📄 읽음`, `✎ 고침`, `✎ 씀`, `🔍 찾음`, `$ 명령`), 파일이 있는 줄을 누르면 그 파일이 열린다.
- AI가 파일을 고치면 열어 둔 탭은 곧바로 다시 읽고(**Ctrl+Z**로 AI가 바꾼 것을 되돌린다), 트리도 새로 고친다. 저장하지 않은 고침이 있는 탭은 덮지 않고 알린다.
- 허락하는 것: 열린 폴더 안의 파일을 읽고 고치고 만드는 일(`--permission-mode acceptEdits`), Sofia 설명서(`언어명세.md`, `표준함수.md`, `표준함수모듈.md`, `sofia-host/hosts/pixel/docs/pixel모듈-명세.md`, `sofia-host/hosts/pixel/규격.md`)와 `예제/`를 읽는 일. 명령 실행(Bash)은 창 아래 **명령 실행 허용**을 켰을 때만 된다. 막힌 일은 창에 노란 글로 알린다.
- 이어서 요청하면 앞의 대화를 이어 간다(`--resume`). **새 대화**로 처음부터 시작하고, 다른 폴더를 열면 새 대화가 된다. **멈춤**은 Claude Code를 끝낸다(그때까지 고친 파일은 남는다).
- 일이 끝나면 걸린 시간과 비용이 보인다(Claude Code가 알려 준 값).

**최근 폴더.** **파일 → 최근 폴더**에 연 폴더가 최근 것부터 10개까지 보인다(폴더 이름과, 오른쪽에 그 폴더가 있는 곳). 누르면 바로 그 폴더가 열린다. 지금 연 폴더에는 ✓이 있다. 없어진 폴더를 누르면 목록에서 빠지고 출력 창에 알린다. **최근 목록 지우기**로 비운다. 목록은 설정 파일의 `recentFolders`에 남는다.

**자동완성.** 표준 라이브러리와 pixel 모듈의 이름을 서명과 함께 보여 준다. 고르면 괄호까지 들어가고 매개변수 안내가 열린다. 괄호 안에서는 매개변수 안내가 지금 인자를 짚고, 이름 위에 마우스를 올리면 서명과 설명이 보인다.

- **표준 라이브러리.** `math.`(미리 준비된 모듈)는 언제나, `json.`·`os.`·`bit.`·`file.`은 `import`한 파일에서만(`import json as j`면 `j.`, `import os (time)`이면 `time`). 낱말을 치면 `print`, `len`, `toNum` 같은 기본 함수, `global`, 모듈 이름이 그 파일의 낱말과 함께 나온다. `import ` 뒤에는 가져올 수 있는 모듈이 나온다.
- **`:` 함수.** `s:`, `l:`, `d:` 뒤에 문자열·리스트·딕셔너리 함수가 나온다. 값의 종류를 아는 경우(`'a,b':`, `let s = 'abc'` 뒤의 `s:`, `{1, 2}:`, `{x = 1}:`, `s:split(','):`처럼 표에 `→ 리스트`라고 적힌 함수의 결과)는 그 종류의 함수만, 모르면 셋을 모두 종류를 붙여 보인다.
- 표준 라이브러리 목록은 sofia-ide의 `app/stdlib-api.json`이다. 이름은 VM(`2-c/src/sf_lib.c`)의 목록이고, 매개변수와 설명과 돌려주는 것은 `표준함수모듈.md` 3~8장과 `표준함수.md` 0장의 표에서 가져온다. VM이 인자를 스스로 확인하는 함수들이라 매개변수에 자료형은 없다. 이름이나 문서가 바뀌면 sofia-ide에서 `node tools/make-stdlib.js`로 다시 만든다(sofia-ide의 시험이 최신인지 본다).

pixel은 `import pixel as px`(또는 `import pixel`, `import pixel (Rect, Circle as C)`)를 쓴 파일에서 다음이 된다.

- `px.`를 치면 pixel의 함수·상수·클래스가 서명과 함께 나온다(`Circle(r, [color])`, `Timer(secs, f, [count])`, `DotMap(rows) | (w, h)`). 고르면 괄호까지 들어가고 매개변수 안내가 열린다.
- 객체 뒤의 점: `let r = px.Rect(4, 4)` 뒤의 `r.`, `self.box = px.Circle(2)` 뒤의 `self.box.`, `px.Rect(4, 4).setXY(1, 2).`처럼 이어 부른 것, `class Ship(px.Image)` 안의 `self.`·`super.`(그 클래스의 메서드·필드와 `Image`의 메서드), `Ship()`으로 만든 객체. pixel의 메서드는 객체 자신을 돌려주므로 이어 부르기를 따라간다. `get…`·`is…`·`hits…`·`remove`·`globalToLocal`은 따라가지 않고, `addTimer`는 `Timer`를 준다(호스트에서 확인했다).
- 괄호 안에서는 매개변수 안내가 지금 인자를 짚는다(`Rect.setXY(x: num, y: num)`). 이름 위에 마우스를 올리면 서명과 명세의 설명이 보인다.
- 목록은 `pixel.exe --hostlist`(컴파일러가 보는 호스트 등록 목록)에서 만든다. 그래서 호스트에 함수가 늘면 자동완성에도 늘어난다. 매개변수 이름과 설명은 `sofia-host/hosts/pixel/docs/pixel모듈-명세.md` 10장에서 가져오되, 서명의 개수와 맞을 때만 쓰고 아니면 자료형(`int`, `num`, `str`, `any` …)만 보인다. 목록은 `%APPDATA%\Sofia Core IDE\pixel-api.json`에 두었다가 `pixel.exe`나 명세가 바뀌면 다시 만든다.
- 파일을 실행하지 않고 글만 읽고 짐작한다. 함수의 매개변수나 리스트의 항목처럼 알 수 없는 것 뒤에서는 Monaco가 원래 보여 주는 낱말 목록이 나온다.

출력 창 아래의 입력칸에 쓴 줄은 `input()`으로 간다. **입력 끝**을 누르면 `input()`이 nil을 받는다. 문제 창에서 문제를 누르면 그 파일, 그 줄로 간다.

| 키 | 동작 |
|---|---|
| F5 | 지금 파일을 시작 파일로 실행한다(그 파일의 `func main()`이 시험 코드로 돈다) |
| F6 | 연 폴더의 `main.sf`(프로젝트)를 실행한다 |
| Ctrl+F5 | 지금 파일을 C 실행기로 실행한다 |
| Shift+F5 | 멈춘다. 게임 창까지 닫는다 |
| Ctrl+Shift+N | 새 프로젝트 만들기 (상위 폴더 선택 → 이름 입력 → `main.sf` 생성 후 열기) |
| Ctrl+N | 새 파일 만들기 |
| Ctrl+S / Ctrl+Shift+S | 저장 / 모두 저장 |
| Ctrl+W | 탭 닫기 |
| Ctrl+O | 폴더 열기 |
| Ctrl+B / Ctrl+J | 탐색기 사이드바 / 하단 패널 토글 |
| Ctrl+Shift+D | 새 도트 그림 (PNG를 만들어 도트 편집기 탭에서 연다) |
| Ctrl+E | (도트 편집기 탭) `.sf` 내보내기 |
| Ctrl+Shift+A | AI 창 열고 닫기 |
| Alt+Z | 자동 줄바꿈 전환 |
| Ctrl+= / Ctrl+- / Ctrl+0 | 편집기 글자 크기 키우기 / 줄이기 / 처음 크기(14)로 |
| Ctrl+마우스 휠 | 편집기 위에서 글자 크기 키우기(위로) / 줄이기(아래로). 8~40이고, 바꾼 크기는 설정 파일에 남아 다음에 열 때도 쓰인다. 지금 크기는 상태 줄의 `글자 N`이다 |
| F12 | 개발자 도구(문제를 찾을 때) |

- 실행하기 전에 바뀐 파일을 모두 저장한다. 하나라도 저장하지 못하면 실행하지 않는다.
- 실행 중에 F5를 다시 누르면, 앞 실행을 끝낸 것을 확인한 뒤 새로 실행한다.
- 한글을 조합하는 중에 단축키를 누르면, 글자 조합이 끝난 다음에 그 단축키를 처리한다.
- 파일은 UTF-8로 읽고 쓴다. BOM이 있던 파일은 BOM을 그대로 두고, 줄 끝도 파일의 것을 지킨다. 새 파일은 LF로 시작한다.
- 저장하지 않은 파일이 있으면 창을 닫을 때 묻는다.

## 설정

설정 파일은 sofia-ide의 것(`%APPDATA%\Sofia Core IDE\settings.json`)이다. 아직 설정 화면이 없어서, 이 파일을 직접 고친다. 아래는 pixel IDE 시절의 표다. 지금 키는 [sofia-ide의 README](https://github.com/salesiopark/sofia-ide/blob/main/README.md)가 기준이다.

| 키 | 뜻 | 처음 값 |
|---|---|---|
| `python` | 도구를 돌릴 Python | `SOFIA_PYTHON` 또는 `python` |
| `runner` | F5의 실행기: `ast`, `c` | `ast` |
| `grammar` | 색칠: `textmate`(TextMate 문법 그대로), `monarch` | `textmate` |
| `layout` | 트리 너비, 출력 창 높이, AI 창 너비(`{"sidebar": 240, "panel": 230, "ai": 380}`). 경계선을 끌면 저장된다 | 없음 |
| `editContext` | 편집기 입력: `true`(Chromium EditContext), `false`(숨은 textarea) | `true` |
| `fontSize` | 편집기 글자 크기(8~40). Ctrl+휠, Ctrl+= / Ctrl+-로 바꾸면 저장된다 | 14 |
| `minimap` | 오른쪽 미니맵. 보기 → 미니맵으로 바꾸면 저장된다 | `true` |
| `aiOpen` | AI 창을 보일지. 열고 닫으면 저장된다 | `true` |
| `aiProvider` | AI 창에서 고른 모델 제공자: `claude`, `gemini`, `codex`. 창 위쪽 선택 상자로 바꾸면 저장된다 | `claude` |
| `claudePath` | Claude Code 실행 파일. 없으면 npm 전역 폴더, `~/.local/bin`, `~/.claude/local`, PATH에서 찾는다 | 없음 |
| `aiModel` | Claude Code가 쓸 모델(`--model`에 그대로: `sonnet`, `opus`, `haiku` 같은 별명이나 모델 ID). 별명은 Claude Code가 그 계열의 최신 모델로 바꾼다. 쓰는 모델은 AI 창 머리에 보인다 | `sonnet`(최신 Sonnet) |
| `geminiPath` | Gemini CLI(`gemini`) 또는 Antigravity CLI(`agy`) 실행 파일. 없으면 npm 전역 폴더, PATH, `%LOCALAPPDATA%\agy\bin`에서 찾는다 | 없음 |
| `geminiModel` | Gemini가 쓸 모델(`--model`에 그대로). 비어 있으면 CLI의 기본 모델을 쓴다 | 없음 |
| `codexPath` | Codex CLI(`codex`) 실행 파일 또는 `codex.js`. 없으면 npm 전역 폴더의 `@openai/codex`, PATH에서 찾는다 | 없음 |
| `codexModel` | Codex가 쓸 모델(`-m`에 그대로). 비어 있으면 `config.toml`의 모델을 쓴다 | 없음 |
| `codexEffort` | Codex 추론 강도(`model_reasoning_effort`). 비어 있으면 모델·설정의 기본값 | 없음 |
| `recentFolders` | 파일 → 최근 폴더의 목록(최근 것부터 10개). 폴더를 열면 저장된다 | 없음 |
| `astPath`, `bytecodePath`, `cPath`, `pixelPath` | 도구 경로 | 위쪽 Sofia 폴더에서 찾음 |

환경 변수로 위 설정 일부를 덮을 수 있다. 측정과 시험에 쓴다.
- `SOFIA_IDE_GRAMMAR`: 색칠 방식.
- `SOFIA_IDE_EDITCONTEXT`: `0` 또는 `1`.
- `SOFIA_IDE_HOST_ARGS`: 호스트 실행 도구에 줄 인자. JSON 배열이다(예: `["--headless"]`).
- `SOFIA_IDE_NO_GPU=1`: 그래픽 카드 없이 그린다.
- `SOFIA_CLAUDE_EXE`: AI 창이 부를 Claude Code(`claudePath`가 없을 때). `.js`면 Electron을 Node로 써서 돌린다(시험의 대역).
- `SOFIA_GEMINI_EXE`: AI 창이 부를 Gemini CLI / `agy`(`geminiPath`가 없을 때). `.js`면 Electron을 Node로 써서 돌린다(시험의 대역).
- `SOFIA_CODEX_EXE`: AI 창이 부를 Codex CLI(`codexPath`가 없을 때). `.js`면 Electron을 Node로 써서 돌린다(시험의 대역).

## 파일

편집기·실행·AI 창·자동완성·표준 라이브러리 목록·문법·실행 코어(`runcore.js`)는 [sofia-ide의 README](https://github.com/salesiopark/sofia-ide/blob/main/README.md)에 있다.

**pixel 호스트 패키지의 IDE 쪽 파일**(`sofia-host/hosts/pixel/`)

| 파일 | 하는 일 |
|---|---|
| `sofia-plugin.json` | 패키지 매니페스트(id `pixel`, 메인 `ide/app/pixel-plugin.js`, 호스트·라이브러리의 이름) |
| `ide/app/pixel-plugin.js` | pixel 플러그인의 메인 프로세스 쪽: pixel 호스트, 그림·소리 읽기, 도트·Shape·복합개체 편집기의 파일 일, 게임 프로젝트 틀, pixel 예제, `pixel.ui` 복사, AI 창에 줄 명세·안내서·예제, 페이지에 더할 파일 목록(`web`). 실행 코어는 `ctx.core`로 받는다(직접 `require`하지 않는다) |
| `ide/core/hosts/pixel.js` | pixel 호스트 하나의 정의(`import pixel` 판별, 없는 모듈 오류 글, 폴더 배치). 패키지 폴더(`HOST_ROOT`)를 자기 파일 위치로 알고, 실행 도구 `pixel.py`의 절대 경로를 `toolPaths`로 준다. `registerPixel(core)`로 실행 코어에 올린다. 실행 코어는 이것을 모른다 |
| `ide/app/pixel-renderer.js`, `ide/app/pixel.css` | 화면 플러그인: 그림·소리 탭, Shape·도트·복합개체 편집기 탭, 도구·Lib 메뉴, 게임 프로젝트 틀, Ctrl+Shift+D, pixel 모듈 완성. sofia-ide가 `app://ide/plugin/pixel/…`로 내고 `index.html`의 두 표시 자리에 끼워 넣는다 |
| `ide/core/pixelapi.js` | pixel의 목록: `pixel --hostlist`를 읽고 명세 10장의 이름·설명을 붙인다. 캐시 |
| `ide/app/png.js` | PNG 읽기·쓰기(Node의 zlib만): 회색·RGB·팔레트·RGBA, 1~16비트, 인터레이스, `tEXt` 덩이. 쓸 때는 8비트 RGBA를 압축해 쓴다 |
| `ide/app/dot-core.js`, `ide/app/dot-anim.js`, `ide/app/dot-editor.js` | 도트 편집기: 그림 규칙(붓·채우기·거울·실행 취소·프레임·애니메이션·시트·`.sf` 내보내기. 기준 그림과 내보낸 모듈을 대조한다), 애니메이션 대화상자, 캔버스·패널 화면 |
| `ide/app/shape-core.js`, `ide/app/shape-editor.js` | Shape 편집기: 모양 규칙(검사, 볼록 분해, 판정, 내보낼 모듈, 미리보기 프로그램 만들기; 화면이 없어 `node --test`로 시험한다)와 캔버스·패널 화면 |
| `ide/app/comp-core.js`, `ide/app/comp-editor.js` | 복합개체 편집기: 모델 규칙(부품 트리, 클립·키, 자세 계산, 변환, 검사, 내보낼 모듈과 미리보기 프로그램 만들기; 화면이 없어 `node --test`로 시험하고, 내보낸 모듈을 pixel 호스트로 돌려 프레임마다 자세를 비교한다)와 무대·트리·시간 띠·자세 칸 화면 |
| `ide/app/selftest.js`, `ide/tools/selftest.js` | IDE 자동 시험과 그것을 sofia-ide에 pixel을 설치한 상태로 돌리는 시작 파일 |
| `ide/core/test/` | Node 시험 61개와 그 길잡이 `_sofia.js`(sofia-ide의 자리: `SOFIA_WORKSPACE_DIR`·`SOFIA_IDE_DIR`로 바꿀 수 있다) |

도트 편집기는 Pixel 플러그인의 IDE 탭에서만 제공한다. `ide/core/test/dot-core.test.js`는 [기준 자료](../../tests_data/dot-samples/)로 획·색·실행 취소·프레임·내보내기를 검증한다. `tests.py`는 여기서 내보낸 두 모듈을 Pixel로 실행한다.

## 실행 코어

실행 코어(sofia-ide의 `core/runcore.js`)는 호스트를 하나도 모른 채 시작한다. pixel 플러그인을 설치한 IDE는 시작할 때 플러그인이 가진 호스트를 `registerHost`로 올린다. 그러면 `import pixel`이나 `config.sf`의 `HOST = 'pixel'`을 가진 프로그램은 어떤 실행기를 골랐든 pixel 호스트로 돈다. 함수와 `Runner`의 동작은 [sofia-ide의 README](https://github.com/salesiopark/sofia-ide/blob/main/README.md)에 있다.

## 시험

| 명령 | 시험 |
|---|---|
| `node --test ide/core/test/*.test.js` (`sofia-host-pixel/`에서) | 81개. 플러그인 설치와 등록, 실행과 중지, 자동완성, 도트·Shape·복합개체 편집기, PNG와 내보낸 모듈을 검증한다. |
| `node ../sofia-ide/node_modules/electron/cli.js ide/tools/selftest.js --selftest` (`sofia-host-pixel/`에서) | IDE 37개(`/dotmap`, Shape·도트·복합개체 편집기, 트리 끌어 옮기기, Codex AI 창 각 1개 포함). 플러그인 없는 sofia-ide에 pixel을 **설치한 상태**로, 보이지 않는 창에서 |
| `npm test` (`sofia-ide/`에서) | core 시험 60개와 core 자동 시험 17개(플러그인 없이 도는지, 의존 방향, 활동 막대, 플러그인 설치, 툴바 묶음 포함): [sofia-ide의 README](https://github.com/salesiopark/sofia-ide/blob/main/README.md) |

IDE 자동 시험이 확인하는 것:

- **편집기와 색칠.** 편집기와 문법을 읽는다. Sofia 파일 155개에서 TextMate와 Monarch의 색이 같은지 본다.
- **화면.** 트리에서 파일을 누르면 편집기에 그 파일이 그려지는지 본다. 편집기 위를 덮은 것이 없어야 한다. 출력·문제 탭을 바꾸는 것도 본다.
- **실행.** 공백·한글이 든 경로에 복사한 `예제/폴더구조`를 F5·F6·Ctrl+F5로 실행한다. 결과가 명령 줄 실행과 같아야 한다.
- **오류.** 다른 모듈에 오류를 넣으면 저장 → 표시 → 문제를 눌러 그 줄로 가는지 본다.
- **입력.** 입력칸의 줄과 입력 끝이 `input()`에 전달되는지 본다.
- **게임 멈춤.** pixel 예제를 헤드리스로 띄우고, Shift+F5와 실행 중 F5로 `pixel.exe`가 끝나는지 본다.
- **한글 입력 7가지.** 조합, 조합 중 Ctrl+S, 조합 뒤 Enter 들여쓰기, 괄호 자동 닫기, 되돌리기, 조합 뒤 Tab, 한글 붙여넣기와 그 되돌리기를 본다. 붙여넣기는 페이지 안에서 붙여넣기 사건을 만들어 시험한다. 사용자의 클립보드는 건드리지 않는다.
- **경계선.** 마우스로 트리와 출력 창의 경계선을 끌고 두 번 누른다. 편집기 크기가 따라 바뀌는지, 끝까지 끌어도 편집기가 남는지, 창을 줄였다 늘려도 크기가 돌아오는지 본다.
- **자동완성.** 편집기에 `px.`와 `r.setX`를 쳐서 목록을 보고, `setXY`를 고르면 `r.setXY()`가 되고 매개변수 안내가 열려 둘째 인자를 짚는지, `px.Circle` 위의 마우스 올림을 본다. `math.cl`, 문자열 변수의 `s:sp`(리스트 함수는 나오지 않아야 한다)와 `s:split`의 안내도 본다.
- **최근 폴더.** 연 폴더가 목록 맨 위에 오는지, 메뉴의 항목을 누르면 그 폴더가 열리는지, 없어진 폴더가 목록에서 빠지는지, 목록 지우기를 본다.
- **미니맵.** 400줄 파일에서 미니맵을 누르고 띠를 끌어 스크롤이 따라가는지, 보기 메뉴로 끄고 켜는지 본다.
- **AI 창(Codex).** 가짜 `codex`(`SOFIA_CODEX_EXE`)로 `codex debug models`의 모델·추론 강도 목록(숨김 모델 제외), `exec --json`의 인자(샌드박스·승인·`-m`·추론 강도·stdin 요청), 파일 고침·명령 사건 줄, 다음 요청의 `exec resume`과 명령 허용 때 `danger-full-access`, 강도를 모르는 모델로 바꾸면 강도가 풀리는지를 본다.
- **AI 창.** Claude Code 대신 가짜 `claude`(시험이 만든 `.js`, `SOFIA_CLAUDE_EXE`)를 쓴다. 툴바 단추로 창이 닫히고 열리는지, 저장하지 않은 탭이 먼저 저장되는지, 요청에 파일·커서가 붙는지, 가짜가 고친 `main.sf`를 탭이 다시 읽고(더럽지 않고, Ctrl+Z 한 번에 되돌아가고) 새로 쓴 `new.sf`가 트리에 나오는지, 도구 줄·답(Markdown)·막힌 명령 안내가 보이는지, 다음 요청이 `--resume`과 명령 허용(`Bash`)을 넘기는지, 새 대화와 멈춤이 되는지 본다.
- **페이지 콘솔.** 오류가 없어야 한다.

한글 시험은 `editContext`가 `true`일 때와 `false`일 때(`SOFIA_IDE_EDITCONTEXT=0`) 모두 통과한다. 한글 시험은 Chrome DevTools Protocol의 입력기 호출(`Input.imeSetComposition`, `Input.insertText`)로 조합을 흉내 낸다. 이 시험은 조합 사건을 페이지가 어떻게 다루는지까지만 확인한다. Windows 한글 입력기 자체는 사람이 직접 쳐서 확인해야 한다(제작 계획 1단계의 "직접 확인"). 키 사이에는 사람이 치는 속도로 60ms씩 둔다.

- `SOFIA_SELFTEST_ONLY=정규식`: 이름이 맞는 시험만 돈다.
- `SOFIA_SELFTEST_TRACE=1`: 한글 시험의 단계마다 문서 내용을 찍는다. 화면을 그리는 간격과 페이지 오류 수도 찍는다.

시험 창은 화면에 띄우되 투명하게 하고, 마우스와 포커스를 받지 않으며 작업 표시줄에도 나오지 않는다. 띄우지 않은 창은 Chromium이 1초에 한 번쯤만 그린다. 그러면 Monaco가 새로 연 파일을 늦게 그려서, 실제로 쓸 때와 다른 결과가 나온다.
