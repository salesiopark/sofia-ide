# pixel 글자의 글꼴 (`setFont`, `setFontSize`, `setLineSpacing`)

2026-12-05. 사용자: "pixel.Text 클래스에 한글출력이 가능하게 하고 폰트종류, 폰트크기, 줄간격을 조절하는 메서드를 추가해줘". 계획 검토 없이 바로 구현했으므로, 아래 3장의 "정한 것"은 Claude가 고른 것이고 사용자가 바꿀 수 있다(6장). 쓰는 법과 규칙의 기준은 [규격.md](../규격.md) 6.5다.

## 1. 지금 있던 것

| 어디 | 내용 |
|---|---|
| 사용자 설계 ([pixel모듈-명세.md](../docs/pixel모듈-명세.md) 4.5) | 내장 글꼴(ASCII 32~126, 3×5점, 한 칸 4×6)로 그린다. 한글 등 다른 글자는 꽉 찬 상자. 크게 쓰려면 배율. 9장: 한글 글꼴은 나중 |
| 규격 9장 | "한글 글꼴(비트맵 한글은 크다)" |
| luasopia | `Text(str, {font, fontSize, color})`, `setFont(name [, size])`, `setFontSize(n)`, `getFontSize()`, `Text.setDefaultFont`·`setDefaultFontSize`. 글꼴은 TTF 다섯(모두 영문), 크기는 픽셀. 줄 간격은 없다 |
| 다른 엔진 | Gideros `TTFont.new(file, size)`와 `TextField:setLayout{lineSpacing = 점}`, Solar2D `display.newText{font, fontSize}`, LÖVE `Font:setLineHeight(배수)`, Godot `Label`의 `line_spacing`(점) |

## 2. 쓰는 꼴

```lua
let title = px.Text('한글 제목', '#ffffff').setFont('galmuri')        -- 내장 한글 글꼴, 12점
let over = px.Text('게임 끝', '#ff8080').setFont('galmuri', 36)       -- 12의 배수: 글꼴의 점 하나가 3 × 3
let talk = px.Text(line, '#ffffff').setFont('galmuri').setWidth(200).setLineSpacing(4)
let mine = px.Text('안녕', '#ffffff').setFont('fonts/my.ttf', 16)     -- 프로젝트의 글꼴 파일
print(talk.getFont(), talk.getFontSize(), talk.getLineSpacing())      -- galmuri 12 4
```

- `setFont(name [, size])`·`getFont()`, `setFontSize(n)`·`getFontSize()`, `setLineSpacing(n)`·`getLineSpacing()`. setter는 객체를 돌려준다.
- 글꼴은 셋이다: 내장 `'basic'`(처음 값, ASCII), 내장 `'galmuri'`(한글), 프로젝트의 글꼴 파일(`.ttf`, `.otf`, `.ttc`의 첫 글꼴). 이름에 `.`이 있으면 파일이다.

## 3. 정한 것과 까닭

**A. 내장 한글 글꼴: 갈무리11.** 실행 파일에 넣을 한글 비트맵 글꼴을 찾았다.

| 후보 | 크기 | 현대 한글 | 라이선스 | 받을 수 있는 꼴 |
|---|---|---|---|---|
| **갈무리11 (고름)** | 12점(한글 11×11, 줄 14) | 11,172자 | OFL 1.1, 예약 글꼴 이름 없음 | TTF, BDF(점 그대로) |
| 갈무리9 | 10점 | 11,172자 | 같다 | 같다 |
| 갈무리7 | 8점 | 4,358자(Adobe-KR-0·1만) | 같다 | 같다 |
| Neo둥근모 | 16점(고정폭 8·16) | | OFL 1.1, 예약 이름 "Neo둥근모"·"NeoDunggeunmo" 등 | TTF, WOFF |
| GNU Unifont | 16점 | 있음(조합으로 만든 것) | GPL2+(글꼴 예외)와 OFL 1.1 | HEX |

- 기본 화면 480×320에 맞는 작은 크기(12점이면 한 줄에 한글 40자)이고, 작은 크기를 위해 그린 글꼴이다.
- 예약 글꼴 이름이 없다. 그래서 이 호스트의 표로 옮긴 것(OFL의 Modified Version: 꼴을 바꾸면 Modified Version이다)을 `'galmuri'`라고 불러도 된다. Neo둥근모는 옮긴 것을 그 이름으로 부를 수 없다.
- BDF가 있어 점을 그대로 옮긴다(TTF를 그려서 얻지 않는다). BDF의 '가'와 TTF를 12점으로 그린 '가'가 같은 것은 시험으로 확인했다.
- 영문은 비례폭이라 한글과 섞어 쓰기 좋다.
- 한자(6,988자)는 뺐다. 넣으면 실행 파일이 약 120KB 더 커진다. 게임에서 드물다. 사용자 영역(PUA)과 제어 문자도 뺐다. 남은 것은 13,977자로, 표는 221KB다(점 187KB, 글자마다 모양 번호 28KB). 글자 13,977개의 모양(너비, 높이, 자리, advance)은 487가지뿐이라 글자마다 2바이트 번호로 적었다. 점은 비트를 이어 붙였고, 32번째 글자마다 시작 비트를 적어 찾는다.

**B. 처음 글꼴은 그대로 `'basic'`.** 글꼴을 바꾸지 않은 프로그램의 그림이 바뀌지 않는다(기존 시험의 기대 값이 그대로). 한글을 쓰는 프로그램은 `setFont('galmuri')`를 부른다. 모든 `Text`의 처음 글꼴을 바꾸는 함수(luasopia의 `Text.setDefaultFont`)는 두지 않았다(6장).

**C. 크기: 내장 글꼴은 제 크기의 배수만.** 점 글꼴을 1.5배로 늘이면 점의 크기가 1·2점으로 고르지 않게 되어 글자 모양이 흐트러진다. 그래서 `'galmuri'`는 12·24·36…, `'basic'`은 6·12·18…만 받고, 그 밖의 크기는 반올림하지 않고 오류를 낸다(`argument 2 of Text.setFont must be a multiple of 12 for the font 'galmuri' (got 13)`). 반올림하면 `getFontSize()`가 준 값과 달라진다. 내장 글꼴의 "제 크기"는 `'basic'`이 칸의 높이 6, `'galmuri'`가 갈무리 자신이 말하는 12px다(글꼴 파일의 em과 같은 뜻이라, 갈무리11.ttf를 12점으로 쓴 것과 같다). 둘 다 대문자 높이 + 1이다. 글꼴 파일은 em의 점 수(CSS의 `font-size`)로 1~1000의 아무 정수다. 크기를 주지 않으면 그 글꼴의 제 크기(파일은 16)이고, 앞의 크기를 이어 쓰지 않는다(`basic`의 6을 `galmuri`에 이어 쓸 수 없다).

**D. 글꼴 파일: stb_truetype, 점의 반 이상이 덮이면 그린다.** stb_truetype v1.28(Sean Barrett, 퍼블릭 도메인 또는 MIT)은 헤더 하나다(dr_mp3처럼 고치지 않고 넣었다). TrueType과 CFF(OpenType)를 읽는다. 그린 농담은 반(128) 이상이면 점으로 한다. 이 호스트는 점을 칸의 가운데로 정하므로(3장의 점 그리기) 그와 가장 가까운 규칙이다. 픽셀 글꼴을 제 크기의 배수로 쓰면 점이 칸을 꽉 덮거나 비우므로 문턱과 상관없이 그 글꼴의 점 그대로다. 문턱 64(4분의 1)와 비교했다. 64에서는 맑은 고딕·굴림 12점의 가는 획이 살지만, 갈무리를 배수가 아닌 16·19점으로 쓰면 획이 뭉개진다. 128에서는 굴림 12점의 획이 끊긴다. 픽셀 호스트에서는 픽셀 글꼴이 먼저라 128로 했다(6장).

**E. 한 줄의 높이: hhea의 ascender와 descender.** 글꼴 파일의 줄 높이는 em의 크기로 바꾼 ascender와 descender를 각각 반올림해 더한 것이다. line gap은 넣지 않았다: 줄 사이는 `setLineSpacing`으로 정한다. 갈무리11.ttf는 1200 단위 em에 ascender 1200·descender −200이라 12점에서 줄 14, 기준선 12다. 내장 `'galmuri'`도 같게 했다: 그래서 `'galmuri'`와 갈무리11.ttf의 12점이 같은 그림이다(시험). BDF의 FONT_ASCENT 14·FONT_DESCENT 2(win 지표, line gap 포함)를 따르면 줄이 16이 되고 한글 위에 빈 줄이 3점 생긴다.

**F. 줄 간격: 더하는 점.** `setLineSpacing(n)`은 줄 높이에 더하는 점이다(Gideros의 `lineSpacing`, Godot의 `line_spacing`과 같다). LÖVE의 배수(`setLineHeight(1.2)`)보다 점을 세는 이 호스트에 맞는다. 음수로 좁힐 수 있고(−1000~1000), 줄과 줄은 1점보다 가까워지지 않는다. 크기에 따라 커지지 않는다(점이다). 높이는 `(줄 수 − 1) × (줄 높이 + n) + 줄 높이`로, 마지막 줄 아래에는 더하지 않는다.

**G. 이름.** luasopia의 `setFont(name [, size])`·`setFontSize`·`getFontSize`를 그대로 썼다. luasopia에 없는 줄 간격은 `setLineSpacing`이다. `getFont()`는 내장 글꼴의 이름이나 준 경로를 돌려준다.

**H. 객체의 크기는 그대로.** `Text`는 RoundRect·Arrow의 칸(`corner`, `head`, `tailw`, `tailh`)을 쓰지 않으므로, 글꼴(포인터)·크기·줄 간격을 그 자리에 함께 둔다(union). `Dobj`는 504바이트 그대로다.

**I. 실패한 setter는 아무것도 바꾸지 않는다.** 새 점을 다 만든 뒤에야 바꾼다. 그래서 `Text is too large`나 메모리 부족 뒤에도 글·글꼴·너비가 그대로다. 전에는 실패한 `setText`·`setWidth` 뒤에 글이나 너비만 바뀌어 있었다(규격 11장).

## 4. 구현

- `px_font.h`, `px_font.c`: 글꼴 셋. 줄 높이와 배율을 주는 `px_font_line`, 글자 하나의 점과 자리를 주는 `px_font_glyph`. 내장 글꼴은 제 크기의 글자를 주고 `Text`가 배율만큼 늘려 찍는다. 글꼴 파일은 크기마다 처음 쓸 때 그려 두는 표(열린 주소 해시, 글꼴마다 64MB를 넘으면 비운다)가 있다. 같은 경로의 파일은 그림처럼(규격 6.1) 쥔 `Text`가 있는 동안 한 번만 읽는다.
- 글꼴 파일은 `px.read_resource`(자원 루트)로 읽는다. 64MB까지 받는다. stb_truetype은 파일 안의 자리를 확인하지 않으므로, 넘기기 전에 표의 목록, 글자의 자리(loca), 너비(hmtx)가 파일 안인지 본다. cmap과 글자 윤곽 안은 확인하지 않는다. 글꼴 파일은 프로그램의 자원으로 믿는다(규격 6.5).
- `px_galmuri.c`: `fonts/make_galmuri.py`가 Galmuri11.bdf에서 만든다. 줄 지표(12·14)는 이 파일이 정하고, 없는 글자는 갈무리의 U+FFFD다.
- `Text`의 배치: 글자마다의 advance를 더해 줄을 재고 바꾼다. 규칙은 전과 같다: 들어가는 마지막 공백에서 바꾸고, 공백이 없는 긴 낱말은 자른다. 내장 `basic`의 advance는 4라서 전과 같은 자리에서 바뀐다(기존 시험 그대로).
- 상태 표시와 오류 글은 그대로 `basic`의 표(`px_glyph`)를 쓴다.

## 5. 라이선스

- 갈무리(Galmuri): Copyright (c) 2019–2025 Lee Minseo, SIL Open Font License 1.1. OFL은 글꼴을 프로그램에 넣어 나눠 주는 것을 허락하고, 복사본마다 저작권 표시와 라이선스를 함께 두라고 한다. 둔 곳은 다섯이다:
  - `px_galmuri.c`의 머리말
  - `hosts/pixel/fonts/Galmuri-OFL.txt`
  - `build.py`가 `pixel.exe` 옆에 두는 `Galmuri-OFL.txt`(VSIX의 runtime에도 들어간다)
  - 시험용 일부 글꼴 옆의 `tests_data/galmuri11-sub-OFL.txt`
  - 예제의 `fonts/OFL.txt`
- 갈무리로 만든 게임의 화면이나 글은 OFL을 따르지 않아도 된다("documents created using the fonts"). 다만 `pixel.exe`를 게임과 함께 나눠 줄 때는 그 안에 글꼴이 들었으므로 `Galmuri-OFL.txt`도 함께 둔다.
- stb_truetype: 퍼블릭 도메인(또는 MIT). 시험과 예제의 일부 글꼴(`galmuri11-sub.ttf` 16KB, `galmuri9-sub.ttf` 3.5KB)은 fontTools로 쓰는 글자만 남긴 것이고, 이름 표의 저작권과 라이선스 문구는 남겼다.

## 6. 사용자가 바꿀 수 있는 것

- 내장 글꼴: 갈무리9(10점)나 갈무리14(15점)를 더 넣기, 다른 글꼴로 바꾸기, 이름(`'galmuri'`).
- 처음 글꼴: 지금은 `'basic'`. 한글을 먼저로 `'galmuri'`를 처음 값으로 하거나, `Text.setDefaultFont`를 두기.
- 배수가 아닌 크기: 지금은 오류. 가장 가까운 배수로 맞추거나, 고르지 않은 점을 받아들이기.
- 글꼴 파일의 문턱: 지금은 반(128). 4분의 1(64)이면 보통 글꼴이 작은 크기에서 덜 끊기고, 픽셀 글꼴의 배수가 아닌 크기는 굵어진다.
- 줄 높이: hhea(갈무리11 12점에서 14)와 win 지표(16) 가운데 고르기, line gap을 넣기.
- 한자를 넣기(약 120KB).
- 줄 간격의 뜻(더하는 점, 배수)과 범위, 글꼴 파일의 처음 크기 16.
- 줄마다 가운데·오른쪽 맞추기, 글자에서 줄 바꾸기(한글은 낱말 안에서도 바꿀 수 있다).

## 7. 확인한 것

- 시험 410개 모두 통과(전의 383개에 27개를 더함): 글꼴의 점 5, 같은 그림 7, 값 1, 오류 12, 그림 2. 기존 기대 값은 상태 표시 셋의 `memory vm` 숫자(451.8 KB → 454.2 KB)만 바뀌었고, 바뀐 점이 그 숫자뿐인 것을 그림으로 확인했다.
- 같은 그림: `'galmuri'`와 갈무리11.ttf(12점, 24점), `'galmuri'` 36점과 `setScale(3)`, `basic` 12점과 `setScale(2)`. 손으로만 본 것: 갈무리11의 글자를 CFF로 옮긴 OTF가 TTF와 12·24·17점에서 같은 그림, 맑은 고딕(TTF 13MB)과 굴림(TTC의 첫 글꼴)을 읽고 그린 화면.
- 실행 파일(릴리스)이 약 255KB 커졌다: 한글 표 221KB, 글꼴 코드(stb_truetype 포함) 34KB. `Dobj`는 504바이트 그대로.
- 예제 [`38-text-lab`](../examples/pixel-ex/38-text-lab/main.sf): 글꼴 셋을 나란히, 배수 크기와 아무 크기의 -/+ 버튼, 한 글자씩 써 나가는 한글 대화 상자와 줄 간격 버튼.
