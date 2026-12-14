# pixel 모듈 명세 (초안 3)

> **반영됨 (2026-12-01)**: 이 문서와 8장의 의견(DotMap의 `line`도 뺌, Text는 `setWidth`로 너비를 정해 줄을 바꿈, `getChild`는 0부터, 테두리는 안쪽)대로 [sofia-host/hosts/pixel/규격.md](../규격.md)를 다시 쓰고 구현했다. 이제 규칙은 그 규격이 정한다. 이 문서는 설계를 정한 기록으로 남긴다.

> **10장 (2026-12-02)**: 그 뒤 지금까지 구현한 내용(공통 부모 `px.Display`, `hide`·`show`, `getGlobalXY`, 점 그리기, 타이머, 소리, 초당 변화량, 상태 표시, `config.sf` 등)을 10장에 자세히 적었다. 0~9장은 처음 설계의 기록이라 그대로 두었다. 규칙이 다르면 10장과 규격이 맞다.

- 작성: 2026-12-01. 사용자의 결정(0장)을 모두 반영해 정리했다. 초안 2의 7장 의견도 본문에 넣었다.
- 지금 구현: [sofia-host/hosts/pixel/규격.md](../규격.md)(모듈 `px`, 팔레트 화면, 즉시 그리기, `px.DotMap`, `px.Image`). 이 문서가 정해지면 그 규격을 이 문서대로 바꾼다.
- 읽는 법: 본문은 정한 규칙이다. Claude가 채운 세부 사항은 **(제안)**, 사용자 의견을 Claude가 풀어 쓴 곳은 **(해석)** 으로 표시했다. 8장은 확인할 것이고, 항목 아래 `> 의견:` 줄에 적는다.

---

## 0. 정한 것 (사용자)

| 항목 | 정한 것 |
|---|---|
| 모듈 이름 | `pixel`. 쓸 때는 `import pixel as px`를 권장한다 |
| 화면 크기 | 160~800점, `conf.sf`에 없으면 **480×320** |
| 그리는 방식 | dobj 하나로 통일한다. 화면에 보이는 것은 모두 dobj다. 화면에 직접 그리는 함수는 없앤다 |
| dobj 종류 | `Image`, `DotMap`, `Circle`, `Rect`, `Text`, `Group` |
| 색 | 화면은 RGB다(팔레트를 없앤다). 색은 **`'#ff8000'` 문자열 한 가지**로 쓴다 |
| DotMap | 중첩 리스트로도, 크기로도 만든다. 점을 찍는 것만 남기고 도형·글자 그리기 메서드는 두지 않는다. 큰 그림은 PNG(`px.Image`)를 권한다 |
| 도형 | `Circle`, `Rect`는 채우기와 **테두리**를 갖는다 |
| 글자 | `px.Text(s, color)`와 `setText(s)`. 글의 너비는 Text 객체마다 잰다 |
| 좌표 | 모두 화면 좌표다. 스크롤은 `Group`으로 한다 |
| Group | **luasopia와 같게** 한다 |
| update | 메서드다. `true`를 돌려주면 그 dobj를 `remove()`한다 |
| 나중에 | 스프라이트 시트·애니메이션, 부딪힘 검사, 마우스·터치, 소리 |
| 대상 | PC. 작은 기기(MCU)에서는 pixel을 쓰지 않는다 |

---

## 1. 모듈과 창

```lua
import pixel as px

let ship = px.Image('ship.png')
```

- 모듈 이름은 `pixel`이다. 예제와 문서는 `import pixel as px`로 쓴다(명세 7.2의 `as`). `import pixel`로 쓰면 `pixel.Image(…)`다.
- pixel 호스트로 실행하면 프로그램보다 먼저 `conf.sf`의 크기로 창이 열린다. 가로·세로 각각 160~800점이고, 없으면 480×320이다. 어떤 호스트로 실행할지는 시작 파일의 `import pixel`로 고른다.
- 프로그램의 최상위와 `main()`이 끝나면 호스트가 `FPS`(1~240, 없으면 60)마다 한 프레임씩 돌린다(5장). 실행 흐름은 하나라서, 최상위에서 끝없이 도는 반복문이 있으면 프레임이 시작하지 않는다.
- 작은 기기(MCU)는 이 모듈의 대상이 아니다. 회전·배율·반투명을 마음껏 쓴다.

## 2. 화면과 색

- 화면은 **RGB**다. 지금의 팔레트(색 번호, `conf.sf`의 `PALETTE`)는 없앤다.
- **색은 `'#rrggbb'`, `'#rrggbbaa'` 문자열 또는 4바이트 숫자 `0xRRGGBBAA` (`0x00000000`~`0xFFFFFFFF`)다.** 6자리 문자열 `'#ff8000'`은 알파 `ff`(불투명)로 읽고, 대소문자를 가리지 않는다. `px.rgb(r, g, b)`·`px.rgba(r, g, b, a)`로 4바이트 색 숫자를 만들 수 있다. 돌려주는 색(`getColor`, `getLineColor`, `getPoint`)은 언제나 `0xRRGGBBAA` 숫자다(없거나 투명한 점은 `nil`).
- 틀린 색은 오류다: `argument 2 of Circle.init must be a color like '#ff8000', '#ff800080', or 0xff8000ff or nil (got 'red')`.
- 이름을 붙여 쓰려면 상수로 쓴다: `const ORANGE = 0xff8000ff` (또는 `'#ff8000'`).
- **배경**: 프레임마다 화면을 배경색으로 채운 뒤 dobj를 그린다. 배경색은 `config.sf`의 `BACKGROUND`(`'#rrggbb'`, 불투명)이고, 없으면 `'#000000'`이다.
- 반투명(색의 알파 `AA / 255`와 객체의 `alpha`를 곱한 값)은 실제로 섞는다. 화면의 색은 dobj의 색을 섞은 값이 된다.

## 3. dobj의 공통 규칙

- 만든 dobj는 모두 pixel 모듈 안의 목록에 **만든 순서로** 들어가고, 프레임마다 그 순서로 그려진다(뒤의 것이 위에). 화면에 있는 동안은 변수가 없어도 사라지지 않는다.

| 메서드 | 뜻 |
|---|---|
| `obj.remove()` | 화면(과 속한 그룹)에서 빼고 호스트가 놓는다. 그 뒤의 setter·getter는 되지만 다시 보이지 않는다. 두 번 불러도 된다 |
| `obj.toFront()`, `obj.toBack()` | 그리는 순서의 맨 위로, 맨 아래로 (그룹 안이면 그 그룹 안에서) |
| `obj.update(dt)` | 사용자가 상속한 클래스에 쓰는 **메서드**다. 있으면 호스트가 프레임마다 부른다(5장). `true`를 돌려주면 그 dobj를 `remove()`한다 |

**공통 특성**

| 특성 | setter / getter | 처음 값 | 규칙 |
|---|---|---|---|
| x, y | `setX(x)`, `getX()`, `setY(y)`, `getY()` | 화면 가운데 | 객체의 **가운데**가 (x, y)에 온다. 회전과 배율도 가운데를 축으로 한다. 화면 좌표다(카메라 없음). 그룹 안에서는 그룹 기준이다(4.6) |
| rot | `setRot(d)`, `getRot()` | 0 | 도, **양수가 시계 방향**. `getRot`은 넣은 값 그대로 |
| alpha | `setAlpha(a)`, `getAlpha()` | 1 | 0~1, 밖이면 오류: `argument 1 of Image.setAlpha must be from 0 to 1 (got 1.5)`. 0이면 보이지 않는다(따로 `visible`을 두지 않는다) |
| scaleX, scaleY | `setScaleX(s)`, `getScaleX()`, `setScaleY(s)`, `getScaleY()` | 1 | 음수는 그 축으로 뒤집기, 0이면 보이지 않는다. 늘이거나 줄인 점은 가장 가까운 점으로 고른다(점 그림답게, 섞지 않는다) |

- setter는 객체를 돌려준다: `ship.setX(10).setY(20).setRot(90)`.
- 필드(`obj.x = 3`)가 아니라 메서드다. 호스트 API로는 필드가 바뀌는 순간을 알 수 없기 때문이다.
- `setScale(s)`, `setXY(x, y)`처럼 둘을 한 번에 바꾸는 것은 두지 않는다(같은 일의 두 번째 방법).
- 모든 dobj 클래스는 상속할 수 있다: `class Ship(px.Image)`. `update`는 이렇게 상속한 클래스에 쓴다.

## 4. dobj 종류

### 4.1 `px.Image(path)` — PNG 그림

- PNG 파일을 읽어 띄운다. 경로는 프로젝트 기준이고 `here()` 규칙을 따른다(지금과 같다).
- 파일의 색 그대로 그린다. PNG의 알파도 그대로 섞는다(dobj의 `alpha`와 곱한다).
- 따로 갖는 것: `getWidth()`, `getHeight()`. (제안)
- **큰 그림(배경, 지도, 여러 점으로 된 그림)은 DotMap보다 PNG로 쓰기를 권한다.** DotMap을 중첩 리스트로 만들면 점마다 리스트의 원소가 하나씩 생긴다.

### 4.2 `px.DotMap` — 점 그림

```lua
let R = '#ff0000'
let W = '#ffffff'
let flag = px.DotMap({
    {R, R, W, W},
    {R, nil, nil, W},       -- nil: 투명한 점
})
let canvas = px.DotMap(32, 32)      -- 투명한 빈 그림
canvas.point(3, 4, '#00ff00')
```

- 두 가지로 만든다.
  - `px.DotMap(rows)`: 중첩 리스트로 만든다. 행의 리스트이고, 행은 색의 리스트다. 투명한 점은 `nil`이다.
  - `px.DotMap(w, h)`: 크기로 만든다. 모든 점이 투명하다.
- 크기는 가로·세로 1~1024점이다. 행의 길이는 모두 같아야 하고, 다르면 오류다: `argument 1 of DotMap.init: row 2 has 3 points; row 1 has 4`. (제안)
- 리스트로 만들 때 점들을 **복사한다**. 그 뒤에 리스트를 바꿔도 그림은 바뀌지 않는다. 바꾸려면 메서드를 쓴다.

| 메서드 | 뜻 |
|---|---|
| `getWidth()`, `getHeight()` | 크기 |
| `point(x, y, color)` | 점 하나를 그 색으로. `color`가 `nil`이면 투명하게. 그림 밖이면 아무 일도 없다 |
| `getPoint(x, y)` | 점의 색 `0xRRGGBBAA` 숫자. 투명하거나 그림 밖이면 `nil` |
| `clear([color])` | 모든 점을 그 색으로(없으면 투명) |
| `line(x0, y0, x1, y1, color)` | 선 (두 끝 포함) |

- 좌표는 점 그림의 왼쪽 위가 (0, 0)이다(그림 안의 좌표). 화면에서 어디에 보일지는 dobj의 x, y, rot, scale이 정한다.
- 도형과 글자 그리기 메서드(`rect`, `fillRect`, `circle`, `fillCircle`, `text`)는 두지 않는다. 도형은 `px.Circle`·`px.Rect`, 글자는 `px.Text`를 쓴다. (해석: 사용자 의견은 "`rect()`, `circle()`, `text()` 삭제"다. 같은 종류인 `fillRect`, `fillCircle`도 뺐고, 언급이 없는 `line`은 남겼다. 8.1)
- 지금의 `paint(글)`(16진 글자 = 팔레트 번호)와 `draw`·`drawPart`·`flipX`·`flipY`는 없앤다. 뒤집기는 `setScaleX(-1)`이다.

### 4.3 `px.Circle(r, color)` — 원

| 메서드 | 뜻 |
|---|---|
| `setRadius(r)`, `getRadius()` | 반지름 (0 이상) |
| `setColor(c)`, `getColor()` | 채우는 색. `nil`이면 채우지 않는다 |
| `setLineColor(c)`, `getLineColor()` | 테두리 색. 처음에는 `nil`(테두리 없음) |
| `setLineWidth(w)`, `getLineWidth()` | 테두리 두께(점, 1 이상의 정수). 처음에는 1 |

- `px.Circle(r, color)`의 `color`는 채우는 색이다. 테두리만 있는 원: `px.Circle(10, nil).setLineColor('#ffffff')`. (제안)
- 테두리는 도형의 안쪽으로 그린다(테두리 때문에 크기가 커지지 않는다). (제안)

### 4.4 `px.Rect(w, h, color)` — 사각형

| 메서드 | 뜻 |
|---|---|
| `setWidth(w)`, `getWidth()`, `setHeight(h)`, `getHeight()` | 크기 (0 이상) |
| `setColor(c)`, `getColor()` | 채우는 색. `nil`이면 채우지 않는다 |
| `setLineColor(c)`, `getLineColor()`, `setLineWidth(w)`, `getLineWidth()` | 테두리. Circle과 같다 |

### 4.5 `px.Text(s, color)` — 글자

| 메서드 | 뜻 |
|---|---|
| `setText(s)`, `getText()` | 쓸 글 |
| `setColor(c)`, `getColor()` | 글자 색 |
| `getWidth()`, `getHeight()` | 지금 글의 너비와 높이(점). 내장 글꼴로 잰다. 여러 줄이면 가장 긴 줄의 너비 |

- 내장 글꼴(ASCII 32~126, 3×5점, 한 칸 4×6)로 그린다. `\n`은 다음 줄이다. 다른 글자(한글 등)는 꽉 찬 상자로 그린다(지금과 같다).
- 크게 쓰려면 `setScaleX`·`setScaleY`를 쓴다.
- 글의 너비는 `px.textWidth` 대신 그 Text 객체의 `getWidth()`로 잰다. (해석: 의견 "Text객체마다 textWidth를 지정한다"를 "객체마다 너비를 잰다"로 읽었다. 8.2)

### 4.6 `px.Group()` — 그룹 (luasopia와 같게)

```lua
let world = px.Group()              -- 화면 가운데에 생긴다
world.add(ship, rock)               -- 둘 다 그룹 기준 (0, 0), 곧 그룹의 자리로 옮겨진다
rock.setX(40)                       -- 그룹 기준 40
world.setX(world.getX() - 1)        -- 안의 것이 함께 옮겨진다 (스크롤)
```

| 메서드 | 뜻 |
|---|---|
| `g.add(obj, …)` | 하나 이상을 그룹에 넣고 그룹을 돌려준다. 넣은 객체는 **그룹 기준 (0, 0)으로 옮겨진다**(luasopia와 같다). 다른 그룹에 있던 것이면 옮겨 온다 |
| `g.clear()` | 안의 것을 모두 `remove()`한다. 그룹은 남는다 |
| `g.getChild(k)` | k번째 객체(0부터, 그리는 순서). 없으면 `nil` (제안: luasopia는 1부터지만 Sofia는 0부터) |
| `g.getNumChildren()` | 안에 든 개수 |

- 그룹도 dobj라서 공통 특성을 갖는다. 처음 자리는 화면 가운데다.
- 그룹의 (x, y)가 안의 것의 기준 (0, 0)이다. 그룹의 rot, scale은 그 점을 축으로 안의 것 모두에 적용되고, alpha는 곱해진다.
- 안의 것끼리는 넣은 순서로 그려진다. `toFront`·`toBack`은 그룹 안에서 순서를 바꾼다.
- 그룹 안에 그룹을 넣을 수 있다. 자기 자신이나 자기를 품은 그룹은 넣을 수 없다(오류).
- 그룹을 `remove()`하면 안의 것도 모두 `remove()`된다.

## 5. 한 프레임의 차례

1. 버튼을 읽는다.
2. `px.run(update)`에 넘긴 함수를 부른다(있으면). `dt`는 언제나 `1 / FPS`다.
3. dobj마다 그리는 순서대로 `update(dt)` 메서드를 부른다(있는 것만). `true`를 돌려주면 그 dobj를 `remove()`한다.
4. 배경색으로 채우고, dobj를 그리는 순서대로 그려 화면에 낸다.

- 3에서 새로 만든 dobj는 그 프레임에 그려지고, `update`는 다음 프레임부터 받는다. 3에서 지운 dobj는 그 자리에서 빠진다.
- `update`에서 오류가 나면 그 프레임에서 멈추고, 메시지를 화면과 stderr에 낸다(지금과 같다).
- `px.run`의 둘째 인자 `draw`는 없앤다. 화면에 직접 그리는 일이 없기 때문이다.

## 6. 지금 구현에서 바뀌는 것

| 지금 (`px`, 규격 6장) | 바뀜 |
|---|---|
| `import px` | `import pixel as px` |
| 기본 화면 320×160 | 480×320 |
| 팔레트: `conf.sf`의 `PALETTE`, `px.colors`, `px.swapColor`, `px.transparent`, `px.resetColors` | 없앤다. 색은 `'#rrggbb'`, 배경은 `conf.sf`의 `BACKGROUND` |
| 화면에 직접 그리기: `px.clear`, `px.point`, `px.getPoint`, `px.line`, `px.rect`, `px.fillRect`, `px.circle`, `px.fillCircle`, `px.text`, `px.textWidth` | 없앤다. 점과 선은 DotMap, 도형은 `Circle`·`Rect`, 글자는 `Text`(`getWidth`) |
| `px.camera`, `px.clip` | 없앤다. 스크롤은 `px.Group` |
| `px.DotMap(w, h)`, `paint`, `draw`, `drawPart` | `px.DotMap(rows)`와 `px.DotMap(w, h)`, 4.2의 메서드 |
| `px.Image(path)`: 팔레트로 바꿔 그리기, `setX`·`setY`·`setRot`·`remove` | 파일의 색 그대로. 공통 특성과 메서드를 모두 갖는다 |
| `px.run(update, draw)` | `px.run(update)` |
| 남는 것 | `px.width()`, `px.height()`, `px.down`·`px.pressed`·`px.released`, `px.frame()`, `px.time()`, `px.quit()` |
| 예제 4개 (`01-hello` ~ `04-image`) | 새 규칙으로 다시 쓴다 |

## 7. 나중에 할 것

- 스프라이트 시트와 애니메이션(예: `px.Image('hero.png', 16, 16)`과 `setFrame(n)`)
- 부딪힘 검사(`a.hits(b)`)
- 마우스·터치로 dobj 누르기(`onTap`)
- 소리

---

## 8. 확인할 것

**8.1 DotMap에 남길 메서드.** 의견은 "`rect()`, `circle()`, `text()` 삭제"였다. 같은 종류인 `fillRect`, `fillCircle`도 빼고, 언급이 없는 `line`은 남겼다. `line`도 뺄지.

> 의견: line도 빼줘

**8.2 Text의 너비.** "Text객체마다 textWidth를 지정한다"를 "객체마다 `getWidth()`로 지금 글의 너비를 잰다"로 읽었다. 혹시 "너비를 정해 두고(`setWidth`) 그 안에서 줄을 바꾸거나 자른다"는 뜻이었다면 알려 달라.

> 의견: "너비를 정해 두고(`setWidth`) 그 안에서 줄을 바꾸거나 자른다"는 뜻이었다

**8.3 Group의 `getChild` 번호.** luasopia는 1부터 센다. Sofia는 리스트처럼 0부터 세므로 0부터로 했다.

> 의견: 0부터

**8.4 도형의 테두리 모양.** 테두리를 도형의 안쪽으로 그리고(크기가 커지지 않는다), 테두리만 있는 도형은 채우는 색을 `nil`로 해서 만든다.

> 의견: 그대로

---

## 9. 정해지면 할 일

1. `sofia-host/hosts/pixel/규격.md`를 이 문서대로 다시 쓴다(모듈 `pixel`, RGB 화면, 색 문자열, dobj, 프레임 차례, 오류 메시지).
2. 구현한다. RGB 화면, dobj 목록과 공통 특성, 회전·배율·반투명 합성, `Image`·`DotMap`·`Circle`·`Rect`·`Text`·`Group`, `update` 메서드 호출, `remove`·`toFront`·`toBack`을 만든다.
3. 시험을 고친다. 창 없이 돌려 프레임 해시를 비교하고, 그림은 눈으로 확인하고, 오류 문구를 맞춘다.
4. 예제 4개를 새 규칙으로 다시 쓰고, VS Code 확장의 호스트 고르기(`import px` → `import pixel`)를 고친다.

---

## 10. 지금까지 구현된 내용 (2026-12-05 기준)

이 장은 2026-12-05까지 구현한 pixel 모듈을 한곳에 모아 적은 것이다. 낱낱의 규칙과 오류 메시지는 [sofia-host/hosts/pixel/규격.md](../규격.md)가 기준이고, 결정의 까닭은 [discussion/픽셀-게임-플랫폼.md](../discussion/픽셀-게임-플랫폼.md)에 날짜별로 있다. 쓰는 법은 [sofia-host/hosts/pixel/README.md](../README.md), 예제는 [sofia-host/hosts/pixel/examples/pixel-ex](../examples/pixel-ex/README.md)다.

### 10.1 한눈에

```lua
import pixel as px
import config (WIDTH, HEIGHT)

let ship = px.Image('ship.png').setX(WIDTH / 2).setY(HEIGHT - 30)
let shot = px.Sound('shot.wav').setVolume(0.5)
px.Circle(40, nil).setLineColor('#ffffff').setDrot(90)          -- 초당 90도씩 저절로 돈다

func update(dt)
    if px.down('left') then ship.setX(ship.getX() - 120 * dt) end
    if px.down('right') then ship.setX(ship.getX() + 120 * dt) end
    if px.pressed('a') then
        px.Rect(2, 6, '#7fd650').setX(ship.getX()).setY(ship.getY() - 10).setDy(-300).removeAfter(1)
        shot.play()
    end
end
px.run(update)
```

| 무리 | 이름 |
|---|---|
| 모듈 함수 | `px.width()`, `px.height()`, `px.rgb(r, g, b)`, `px.rgba(r, g, b, a)`, `px.mix(c1, c2, t)`, `px.tint(color, tintColor)`, `px.gradient(c1, c2, count)`, `px.run(update)`, `px.down(b)`, `px.pressed(b)`, `px.released(b)`, `px.frame()`, `px.time()`, `px.quit()`, `px.goto(SceneClass [, effect [, secs]])`, `px.setGravity(gx, gy)`·`px.getGravityX()`·`px.getGravityY()`, 상수 `px.INF`(`math.HUGE`) |
| 디스플레이 객체 | `px.Display`(공통 부모), `px.Image(path)`/`px.Image(sheet, n)`, `px.ImageRegion(path, x, y, w, h)`, `px.Sprite(sheet)`, `px.DotMap(rows)`/`px.DotMap(w, h)`, 도형 `px.Shape(points [, color])`와 그 종류 `px.Circle(r [, color])`, `px.Rect(w, h [, color])`, `px.Polygon(r, sides [, color])`, `px.Star`, `px.Heart`, `px.RoundRect`, `px.Arrow`, `px.Text(s [, color])`, `px.Group()` |
| 공통 특성 | `x`, `y`, `rot`, `alpha`, `tint`, `blend`, `scaleX`, `scaleY` (각각 `set…`/`get…`) |
| 초당 변화량 | `dx`, `dy`, `drot`, `dalpha`, `dscaleX`, `dscaleY` (각각 `setD…`/`getD…`), `stopMove()` |
| 정한 시간에 목표로 | `shift(steps [, loops])`, `stopShift()`, `pauseShift()`, `resumeShift()` |
| 공통 메서드 | `remove()`, `toFront()`, `toBack()`, `setLayer(name)`, `getLayer()`, `hide()`, `show()`, `getGlobalXY([x, y])`, `globalToLocal(x, y)`, `addTimer(secs, f [, count])`, `removeAfter(secs)`, `removeWhenOut([margin])`, `wave(dict [, loops])`·`stopWave()`, `flash(color, secs [, count])`·`stopFlash()`, `blink(secs [, count])`·`stopBlink()`, 사용자가 쓰는 `update(dt)`, `onTap(e)`, `onTouch(e)` |
| 판정과 물리 (Group 말고) | `hits(o)`, `hitsPoint(x, y)`, `setHitBox(w, h [, dx, dy])`, `setHitCircle(r [, dx, dy])`, `setHitPolygon(points)`, `getHitParts()`, `resetHitShape()`, `setTag(name)`·`getTag()`, `setBody(kind [, opts])`, `removeBody()`, `getBody()`, `isOnGround()` |
| 타이머 | `px.Timer(secs, f [, count])`, `t.pause()`, `t.resume()`, `t.remove()` |
| 그림 시트, 애니메이션 | `px.ImageSheet(path, fw, fh [, count])`(`getNumFrames()` …), `sprite.play(seq [, loops])`, `pause()`, `resume()`, `stop()`, `setFrame(n)`, `getFrame()`, `isPlaying()` |
| 소리 | `px.Sound(path)`, `s.play([loop])`, `s.stop()`, `s.isPlaying()`, `s.setVolume(v)`, `s.getVolume()`, `s.getLength()` |
| 씬 | `px.Scene`을 상속한 클래스: `init()`, `update(dt)`, `beforeShow()`, `afterShow()`, `beforeHide()`, `afterHide()` |

- **시간은 모두 초다**: `px.time()`, `update(dt)`의 `dt`, 타이머, `removeAfter`, 초당 변화량, `shift`의 `time`, 소리의 길이. 실제 시계가 아니라 **프레임으로 센다**(`px.time() = px.frame() / FPS`). 그래서 창 없는 시험에서도 매번 같고, `FPS`를 바꿔도 같은 시간에 같은 일이 일어난다.
- setter는 객체를 돌려주므로 잇는다: `ship.setX(10).setY(20).setRot(90)`. 함께 바꾸는 것은 `setXY(x, y)`, `setScale(s)`(가로세로 같은 배율), 기준점의 `setAnchor(ax, ay)` 셋뿐이다. `set({…})`, `getXY`, `getScale`은 두지 않는다(10.13).

### 10.2 실행과 설정

**프로젝트 폴더**: `main.sf`와 설정 파일 `config.sf`. VS Code에서 `main.sf`를 열고 F5를 누르면 창이 뜬다(VS Code 확장 0.10.1). 명령 줄로는 `python sofia-host/hosts/pixel/pixel.py main.sf`.

```lua
-- config.sf
const HOST = 'pixel'
const WIDTH = 640           -- 160~800, 없으면 640
const HEIGHT = 480          -- 160~800, 없으면 480
const SCALE = 2             -- 처음 창의 배율. 없으면 화면에 들어가는 가장 큰 정수 배
const TITLE = '내 게임'      -- 없으면 'Sofia pixel'
const FPS = 60              -- 1~240, 없으면 60
const BACKGROUND = '#1b2340'    -- 없으면 '#000000'
```

- 실행 도구가 프로그램보다 먼저 `config.sf`만 실행해 값을 읽고, 프로그램도 `import config (WIDTH, HEIGHT)`로 같은 값을 쓴다. 화면 크기는 `px.width()`·`px.height()`로 읽는 것이 기본이다(`config.sf`가 없거나 값을 빼도 맞다). `import config`는 `config.sf`에 적은 값과 게임 상수를 이름 그대로 쓰는 방법이다. 설정을 담은 dict(`px.config`)는 두지 않는다(규격 2장, 2026-12-05 사용자).
- 값이 틀리면 실행 전에 멈춘다: `config.sf:2: WIDTH must be an integer from 160 to 800`.
- 파일 이름은 대소문자까지 `config.sf`다(처음에는 `conf.sf`였다, 10.13). 예전 `conf.sf`만 있거나, 둘이 함께 있거나, `Config.sf`처럼 다르게 적혀 있으면 실행 전에 이름을 고치라는 오류를 낸다.
- **어느 호스트로**: 시작 파일 상단에 `import pixel`이 있거나 `config.sf`에 `const HOST = 'pixel'`이 있으면 Pixel로 실행한다. 그 밖에는 선택한 실행기를 쓴다.
- **창**: SDL3. 창의 테두리를 끌어 크기를 바꾸면 그림은 비율을 지켜 가장 크게 늘고 남는 곳은 검정이다(레터박스). 점은 흐리게 섞지 않는다. Esc나 창 닫기로 끝난다.
- **수직 동기**(규격 2.1): 어느 모니터에서든 수직 동기를 켜서 그림이 찢어지지 않는다(드라이버에 적응형만 있으면 늦은 프레임은 찢어질 수 있다). 주사율이 `FPS`와 0.5% 안이면(59.94Hz나 60Hz에 60) 주사가 곧 프레임의 때이고, 아니면(144Hz에 60, 더 느린 모니터, 모르는 주사율) 시계(`SDL_DelayPrecise`)가 `FPS`로 잰다. 모니터가 `FPS`보다 느리면 화면을 내느라 기다린 시간만큼 몇 프레임을 그리지 않고 건너뛰어 게임 속도를 지킨다(60Hz에 `FPS` 120: 120프레임을 돌고 60개쯤 보인다). 게임의 일이 한 프레임보다 오래 걸려 늦은 것은 메우지 않고 느려진다. 창을 다른 모니터로 옮기면 다시 고른다. 게임의 시간은 프레임으로 세므로 어느 쪽이든 결과는 같다.
- **버튼**: `'left'` `'right'` `'up'` `'down'`(화살표, WASD, 방향 패드, 왼쪽 스틱), `'a'` `'b'` `'x'` `'y'`(Z, X, C, V, 게임패드의 아래·오른쪽·왼쪽·위 단추), `'start'`(Enter, Start). 프레임이 시작할 때 한 번 읽는다.
- **키보드, 마우스, 터치**(규격 4.1): 9버튼과 따로 읽는다. 키는 자판의 자리로 정한 이름(`'a'`~`'z'`, `'0'`~`'9'`, `'f1'`~`'f12'`, `'space'`, `'enter'`, `'shift'` …), 좌표는 게임 화면의 정수 좌표다. 두 프레임 사이에 눌렀다 뗀 것도 그 프레임에 `Pressed`·`Released`로 나온다. 터치 화면에서는 첫 손가락이 마우스의 `'left'`가 된다.
- **창 없는 모드**(시험): `--headless`로 기다림 없이 프레임을 돌리고 마지막 화면의 CRC-32를 출력한다. `--frames N`, `--buttons ,right,right+a`(프레임마다 누른 버튼), `--keys`·`--mouse`·`--touch`(프레임마다 키, 마우스, 손가락: `--mouse 120:80+left`, `--touch 1@100:200`), `--shot 파일.png`, `--frame-hashes`, `--overlay`(상태 표시를 켠 채로), `--audio-out 파일.wav`(섞인 소리). 환경 변수 `SOFIA_PIXEL_EXE`로 다른 빌드를 쓸 수 있다.

### 10.3 화면, 색, 좌표, 그리기

- **화면**은 RGB다. 프레임마다 `BACKGROUND`로 채우고 객체를 그리는 순서대로 그린다(뒤의 것이 위).
- **색**은 `'#rrggbb'`, `'#rrggbbaa'` 문자열(6자리는 알파 `ff` 자동, 대문자 허용) 또는 4바이트 정수 `0xRRGGBBAA` (`0`~`0xFFFFFFFF`)다. `px.rgb(r, g, b)`·`px.rgba(r, g, b, a)`(각 채널 `0`~`255` 정수)로 `0xRRGGBBAA` 숫자를 만든다. `getColor()`, `getLineColor()`, `DotMap.getPoint()`는 `0xRRGGBBAA` 숫자(없거나 투명한 점은 `nil`)를 돌려준다. 색의 알파(`AA / 255`)는 객체의 `alpha`와 곱해져 섞인다. 틀리면 `argument 2 of Circle.init must be a color like '#ff8000', '#ff800080', or 0xff8000ff or nil (got 'red')`. `config.sf`의 `BACKGROUND`는 불투명 `'#rrggbb'`만 받는다.
- **좌표**: 왼쪽 위가 `(0, 0)`, `x`는 오른쪽, `y`는 아래. 객체의 `(x, y)`는 객체의 **기준점**(처음에는 가운데)이다. 카메라는 없고 스크롤은 그룹을 옮겨서 한다.
- **변환**: 기준점을 축으로 `scaleX`·`scaleY`배 늘이고, `rot`도만큼 **시계 방향**으로 돌린 뒤 `(x, y)`로 옮긴다. 그룹 안이면 그룹의 변환이 다시 걸린다. 음수 배율은 뒤집기, 0이면 보이지 않는다.
- **점 그리기**: 객체의 점 하나는 돌려도 마름모가 되지 않고 **언제나 화면 축에 바로 선 직사각형**(`bw × bh`점)으로 보인다. 돌리면 점의 자리만 돈다. 배율 4의 그림을 돌리면 작은 그림을 점 격자 위에서 돌린 다음 4배로 늘린 모양이다.
  - 돌리지 않으면 점과 칸이 꼭 맞고, 뒤집은 객체도 뒤집지 않은 것과 같은 자리를 차지한다.
  - 원은 가로·세로 배율이 같으면 돌려도 모양이 그대로다(도는 그룹 안의 원도 흔들리지 않는다).
  - 칸마다 점을 한 번만 고르도록 최적화했다. 배율 4로 도는 16×16 그림 200개(800×800)의 그리기가 프레임당 약 11.7ms에서 3.5ms가 되었고, 그림은 한 점도 바뀌지 않았다.
  - 화면을 16줄의 띠로 나눠 여러 스레드(논리 코어 수, 16개까지, 환경 변수 `SOFIA_PIXEL_THREADS`)가 함께 그린다(2026-12-03). 스레드마다 하나를 끝내면 다음 띠를 가져가므로 빠르고 느린 코어가 섞여도 고르게 나뉜다. 그림은 스레드 수와 상관없이 점 하나까지 같다. 도형 5,000여 개의 `23-shape-storm`(640×480)은 합성이 프레임당 약 30ms에서 5ms가 되어, 창에서 600프레임이 19.6초(절반 속도)에서 10.6초(60FPS)로 돈다. 그릴 점이 10만 개보다 적은 작은 프레임은 한 스레드로 그린다.
- **투명도**: `alpha`(0~1)는 실제로 섞는다. 그룹의 `alpha`, PNG의 알파, 색의 알파(`AA / 255`)가 곱해진다.
- 아주 먼 자리, `nan`·무한대, 너무 큰 배율(`1e200`)의 객체는 그리지 않는다(멈추지 않는다).

### 10.4 모듈 함수

| 함수 | 뜻 |
|---|---|
| `px.width()`, `px.height()` | 화면 크기(점) |
| `px.rgb(r, g, b)` | 0~255 정수로 불투명 색 숫자(`0xRRGGBBFF`)를 만든다 |
| `px.rgba(r, g, b, a)` | 0~255 정수로 알파 포함 색 숫자(`0xRRGGBBAA`)를 만든다 |
| `px.mix(c1, c2, t)` | 두 색을 비율 `t`(0~1, 범위 밖은 잘라 맞춤)로 4채널 선형 보간한 색 숫자를 돌려준다 |
| `px.tint(color, tintColor)` | 두 색을 채널별 곱셈(Multiply)한 색 숫자를 돌려준다 |
| `px.gradient(c1, c2, count)` | `c1`에서 `c2`까지 `count`(0~65536)단계로 선형 보간한 색 숫자 리스트를 돌려준다 |
| `px.run(update)` | 프레임마다 `update(dt)`를 부른다. 한 번만 부를 수 있다 |
| `px.down(b)`, `px.pressed(b)`, `px.released(b)` | 버튼이 눌려 있는가, 이 프레임에 눌렸는가, 떼었는가 |
| `px.keyDown(k)`, `px.keyPressed(k)`, `px.keyReleased(k)` | 키보드의 키. 버튼과 같은 뜻 |
| `px.mouseX()`, `px.mouseY()` | 마우스의 화면 좌표(정수, 아직 못 봤으면 -1) |
| `px.mouseDown(b)`, `px.mousePressed(b)`, `px.mouseReleased(b)` | `'left'`, `'right'`, `'middle'` |
| `px.mouseWheel()` | 이 프레임의 세로 휠(위로 양수) |
| `px.touches()` | 손가락마다 `{id, x, y, phase}`(`'begin'`, `'move'`, `'end'`)의 리스트 |
| `px.frame()` | 프레임 번호(최상위를 실행하는 동안 0, 첫 프레임이 1) |
| `px.time()` | `px.frame() / FPS`초 |
| `px.quit()` | 이 프레임 뒤에 끝낸다 |
| `px.goto(SceneClass [, effect [, secs]])` | 씬을 바꾼다(아래 10.10의 씬) |
| `px.setGravity(gx, gy)`, `px.getGravityX()`, `px.getGravityY()` | 물리 몸의 중력(점/초², 처음 0, 10.5의 판정과 물리) |
| `px.INF` | 상수, `math.HUGE`와 같다. 끝없는 횟수·바퀴에 쓴다(`px.Timer(0.5, f, px.INF)`, `hero.play(RUN, px.INF)`) |

### 10.5 디스플레이 객체의 공통 규칙

- 만든 객체는 모두 화면의 목록(만든 순서)이나 그룹의 목록(넣은 순서)에 들어가 그려진다. **화면에 있는 동안은 변수가 없어도 사라지지 않는다**(호스트가 붙잡고 있다).
- **`px.Display`**: 모든 디스플레이 객체(`Image`와 그 하위 `ImageRegion`, `Sprite`, `DotMap`, `Shape`와 그 종류, `Text`, `Group`)의 공통 부모 클래스다. `isObj(o, px.Display)`로 디스플레이 객체인지 묻는다. 그 자신은 만들 수 없다. 이름이 `_Display`가 아닌 까닭은 `_`로 시작하는 이름은 모듈 밖에서 쓸 수 없기 때문이다.
- 모든 종류는 상속할 수 있다: `class Ship(px.Image)`. 상속한 클래스의 `init`은 `super.init(…)`을 불러야 화면에 나온다.
- 공통 메서드의 오류 메시지는 종류의 이름을 쓴다: `argument 1 of Circle.setAlpha must be from 0 to 1 (got 1.5)`.

**공통 특성**

| 특성 | setter / getter | 처음 값 | 규칙 |
|---|---|---|---|
| x, y | `setX`, `getX`, `setY`, `getY` | 화면 가운데 | 객체의 기준점이 오는 자리. 그룹 안이면 그룹 기준 |
| anchorX, anchorY (Group 말고) | `setAnchorX`, `getAnchorX`, `setAnchorY`, `getAnchorY`, 함께 `setAnchor(ax, ay)` | 0.5 | 점 격자(`getWidth() × getHeight()`)의 비율. 기준점이 `(x, y)`에 오고 돌고 늘어나는 축이다. 유한한 수 무엇이든 |
| rot | `setRot`, `getRot` | 0 | 도, 시계 방향 |
| alpha | `setAlpha`, `getAlpha` | 1 | 0~1, 밖이면 오류 |
| tint | `setTint(color)`, `getTint()` | `nil` | 채널별 곱셈(Multiply) 색조. `nil`이면 해제. 그룹에 걸면 자식에게 누적 곱셈(`flash` 중에는 `flash`가 우선) |
| tintGradient (Group 말고) | `setTintGradient(c1 [, c2 [, angle]])`, `getTintGradient()`, `setTintRadialGradient(c1 [, c2 [, cx [, cy [, r]]]])`, `getTintRadialGradient()` | `nil` | `Image`·`Sprite`·`DotMap`·`Shape`·`Text`에 선형·방사형 곱셈 그라데이션 색조를 입힌다(2~8색 멀티스톱 리스트 지원, `setTint`와 누적 곱셈, `nil`로 해제) |
| blend | `setBlend(mode)`, `getBlend()` | `'normal'` | 픽셀 합성 방식: `'normal'`, `'add'`, `'multiply'`, `'screen'`. `Group`에 `'normal'` 외의 모드를 걸면 해당 그룹이 오프스크린 레이어로 격리 합성된다(라이트맵 용도) |
| 노멀·재질·차폐 (Group 말고) | `setNormalMap(nm)`, `getNormalMap()`, `setDome([s])`, `setBevel(d [, s])`, `clearNormal()`, `setSpecular(s [, sh])`, `getSpecular()`, `setEmissive(e)`, `getEmissive()`, `setOccluder(v)`, `getOccluder()` | 평면 / 0 / `nil` | 3단계 조명 `Group` 안에서 적용되는 법선 맵(OpenGL `+Y up` 기본)·해석식 돔/베벨·Blinn-Phong 스페큘러·자발광(`0..1`)·2D 그림자 오클루더(`{selfShadow, opacity, height, mask}`) |
| 그룹 조명 (`Group` 전용) | `setLighting(opts \| bool \| nil)`, `getLighting()`, `setAmbient(color)` | 꺼짐 | 그룹 스코프 지연 조명 패스 활성화(`{ambient, quantize, debug = 'none'\|'albedo'\|'normal'\|'lightmap'\|'shadow'}`). 내부 `PointLight`·`SpotLight`·`DirLight`와 오클루더만 해당 그룹에 작용 |
| scaleX, scaleY | `setScaleX`, `getScaleX`, `setScaleY`, `getScaleY` | 1 | 음수는 뒤집기 |
| (함께) | `setXY(x, y)`, `setScale(s)` | | `setX(x).setY(y)`, `setScaleX(s).setScaleY(s)`와 같다 |

**공통 메서드**

| 메서드 | 뜻 |
|---|---|
| `remove()` | 화면(과 그룹)에서 뺀다. 그룹이면 안의 것도. 두 번 불러도 된다. 뺀 객체는 다시 넣을 수 없다 |
| `toFront()`, `toBack()` | 자기 목록에서 맨 위로, 맨 아래로 |
| `hide()`, `show()` | 숨기기와 다시 보이기. 숨긴 동안 `alpha`는 저장된 채로 남고, 숨긴 동안 `setAlpha`를 부르면 저장된 값이 바뀌며(숨긴 채로) `show()`하면 그 값으로 보인다. 따로 `visible`은 없다 |
| `getGlobalXY([x, y])` → `{x = …, y = …}` | 객체 자기 좌표의 점(인자가 없으면 `(0, 0)`, 기준점)이 화면에서 오는 자리. 부모 그룹들의 자리·회전·배율을 모두 따른다 |
| `globalToLocal(x, y)` → `{x = …, y = …}` | 거꾸로: 화면의 점이 객체 자기 좌표에서 어디인가. 되돌릴 수 없으면(배율 0) `nil` |
| `addTimer(secs, f [, count])` | 이 객체에 묶인 타이머(10.8). 객체가 빠지면 함께 끝난다 |
| `removeAfter(secs)` | `secs`초 뒤에 `remove()`. 객체를 돌려준다 |
| `removeWhenOut([margin])` | 화면 밖으로 완전히 나가면 프레임의 끝에 저절로 `remove()`. `margin`(점, 생략하면 0)만큼 화면을 사방으로 넓혀 본다. 그리는 상자(기준점·회전·배율·부모 그룹)로 보고, 그룹은 안의 것 하나하나를 보아 마지막 것이 나갈 때 빠진다(클립이 가린 것은 치지 않는다). 보이는 씬과 층의 것만, 전환이 옮기는 자리는 치지 않는다. 화면 밖에서 만든 것은 `margin` 안이어야 남는다. 객체를 돌려준다(규격 5장, 2026-12-06) |
| `update(dt)` | **사용자가 상속한 클래스에 쓰는 메서드**. 있으면 프레임마다 불린다. `true`를 돌려주면 그 객체를 뺀다 |
| `onTap(e)`, `onTouch(e)` | 사용자가 쓰는 메서드. 마우스의 왼쪽 버튼이나 손가락으로 그 객체를 누르면 불린다(아래의 객체 누르기) |

**판정과 물리** (규격 5.5, 2026-12-04. 설계와 검토는 [discussion/pixel-물리엔진.md](../discussion/pixel-물리엔진.md))

```lua
if bullet.hits(enemy) then enemy.remove() end            -- 몸 없이 겹침만
px.setGravity(0, 900)
px.Rect(480, 20, '#808890').setXY(240, 310).setBody('static')
let ball = px.Circle(6, '#40c0f0').setXY(240, 40)
ball.setBody('dynamic', {bounce = 0.8, onHit = func(me, other, nx, ny) print('bump') end})
```

- **겹침 검사**: `a.hits(b)`는 두 판정 모양이 화면에 보이는 자리(그룹, `wave`까지)에서 겹치는가(맞닿기만 하면 아니다). `hitsPoint(x, y)`는 화면의 점. 판정 모양은 처음에 `Circle`이 반지름 `r + 0.5`의 원, 나머지는 점 격자의 상자이고, `setHitBox`·`setHitCircle`·`setHitPolygon`(볼록 다각형, 꼭짓점 3~8개)으로 바꾼다. 이름표 `setTag(name)`은 상대를 가리고 `ignore`가 본다.
- **물리 몸**: `setBody('dynamic' | 'static' | 'kinematic' [, opts])`. dynamic은 물리가 움직이고(자리·회전·속도를 걸음마다 객체에 쓴다), static은 벽, kinematic은 프로그램이 `setDx`·`shift`로 움직이는 발판(탄 몸을 나른다). opts: `bounce`, `friction`(0.3), `damping`, `rotate`(dynamic이 돌기), `sensor`, `oneWay`(아래에서 지나가는 발판), `ignore`(이름표 리스트. 몸이 쓰는 이름표는 실행 동안 63개까지), `gravityScale`, `onHit(me, other, nx, ny)`, `onLeave(me, other)`.
- **세계**는 직접 부모의 목록(씬, 층, 그룹)마다 하나라, 카메라 그룹을 옮기면 그 안의 세계가 따라간다. 몸은 효과 없는 바탕 값으로 움직인다.
- **걸음**은 1/240초: 세계가 돈 `f`번째 프레임에 `floor(f·240/FPS) − floor((f−1)·240/FPS)`번. 그래서 FPS 30·60·120에서 같은 시각의 자리가 같다. 숨은 씬의 세계는 멈춘다.
- **사건**은 프레임의 2단계(움직임과 걸음) 바로 뒤, `px.run`의 함수 앞에 부른다. 걸음마다 닿고 떨어진 쌍을 세계·걸음·만든 순서로. 함수 안의 `remove`·`setBody`·새 객체·`px.goto`는 안전하다.
- 엔진은 Box2D v3.2.0(MIT): 빌드가 처음 한 번 내려받아 SHA-256을 확인하고 컴파일한다. 상태 표시를 켜면 몸의 테두리가 보인다.
- 물리는 엔진의 SIMD와 작업자 스레드(6개까지)로 돈다(2026-12-04). 결과는 스레드 수와 상관없이 같다. 몸 2000~4200개의 장면에서 물리의 시간이 약 4분의 1이 되었다.

**객체 누르기** (규격 4.2, 2026-12-05. 설계와 agy의 검토는 [discussion/pixel-객체-누르기.md](../discussion/pixel-객체-누르기.md))

```lua
class Button(px.RoundRect)
    func onTap(e)                       -- 누르는 순간 한 번: e = {id, x, y}
        self.flash('#ffffff', 0.15)
    end
end

class Card(px.Rect)
    func onTouch(e)                     -- e.phase: 'begin', 'move', 'end', 'cancel'
        if e.phase == 'move' then self.setXY(self.getX() + e.dx, self.getY() + e.dy) end
    end
end
```

- 누른 점이 판정 모양(`hitsPoint(x, y)`) 안인 객체 가운데 **그려진 차례의 맨 위** 하나가 받는다(`ui`, 씬, `bg`). 메서드가 없는 객체는 막지 않는다(버튼 위의 글자). 그룹에 메서드가 있으면 안의 것을 누를 때 그룹이 받는다(안에서 받은 것이 없을 때).
- 보이는 것만 받는다: 숨김(`hide`), alpha 0, 배율 0, 숨은 씬은 받지 않는다. 겉모양 효과는 보지 않는다. 씬의 전환 중에는 `ui` 층만 받는다.
- `onTouch`의 `'begin'`을 받은 객체가 그 누름을 잡는다: 밖으로 끌어도 `'move'`·`'end'`가 그 객체에 오고, 밖인지는 `e.inside`로 안다. 잡은 객체가 숨거나 씬이 바뀌면 `'cancel'`이 한 번 온다. `remove()`하면 아무것도 오지 않는다.
- `id`는 마우스 0, 손가락은 `px.touches()`의 `id`. 마우스 노릇을 하는 손가락은 손가락으로 한 번만 온다. 짧은 클릭도 놓치지 않는다.

**3단계 조명: Normal Map + 2D 동적 그림자** (2026-12-06)

```lua
let world = px.Group().setXY(0, 0).setLighting({ambient = '#182238'})
let brickNM = px.normalFromHeight('brick_h.png', 2.5)
let wall = px.Rect(64, 64, '#9a6852').setNormalMap(brickNM).setSpecular(0.8, 32).setOccluder({height = 48})
let orb = px.Circle(18, '#cc7744').setDome(1.2).setSpecular(1.4, 32).setOccluder(true)
let torch = px.PointLight(200, '#ffaa44', {intensity = 1.6, height = 36, castShadow = true, softness = 8})
let spot = px.SpotLight(260, 50, '#88ddff', {innerCone = 24, castShadow = true})
let sun = px.DirLight(35, '#fff0d0', {elevation = 45, castShadow = true, softness = 3})
let mapOcc = px.occludersFromGrid(gridRows, 32, {height = 48})
world.add(wall, orb, torch, spot, sun, mapOcc)
```

- **조명 그룹(`Group.setLighting`)**: 조명은 `Group` 단위로 격리된다(`bg`, 후처리 `'add'` 블룸 그룹, `ui`는 자동 비조명). 옵션: `ambient`(환경광 색), `quantize`(0 또는 2~32 픽셀아트 계조화), `debug`(`'none'`, `'albedo'`, `'normal'`, `'lightmap'`, `'shadow'`). `ambient`를 주지 않으면 `setLighting(true)`이든 옵션 표든 흰색이다. 중첩 lit `Group`은 일반 그룹으로 처리된다. 한 조명 그룹에서 화면에 닿는 광원 32개(화면 밖의 광원은 세지 않는다), 오클루더 4096개까지 쓰고, 광원마다 하드 그림자 변 1024개·소프트 오클루더 256개까지 그린다. 광원과 오클루더는 그룹의 클립과 상관없이 치고, 알파 0의 색조를 건 객체는 오클루더로 치지 않는다.
- **광원(`Display` 서브클래스)**: `px.PointLight(radius [, color, opts])`, `px.SpotLight(radius, outerCone [, color, opts])`, `px.DirLight(angle [, color, opts])`. 이동·회전(`rot`이 `SpotLight`/`DirLight` 진행 방향)·`shift`·`wave`·`hide`/`show`·`removeAfter`를 그대로 상속한다. 공통 메서드: `setColor`/`getColor`, `setIntensity`/`getIntensity`, `setCastShadow`/`getCastShadow`(기본 `false`), `setSoftness`/`getSoftness`(점·스포트 광원 반경 px / 방향광 각도 도), `setLightMask`/`getLightMask`. 점·스포트: `setRadius`, `setHeight`, `setFalloff` (`'linear'`/`'quad'`/`'cubic'` 또는 `1..3`). 스포트: `setCone(inner, outer)`. 방향광: `setElevation(deg)`.
- **Normal Map & 재질**: `px.NormalMap(path | dotMap [, {flipY = false}])`는 straight RGB(OpenGL 기본 `+Y up`, DirectX는 `flipY = true`)를 참조 카운팅 공유하며, `ImageSheet.setNormalMap(nm)`(시트 그림 전체와 같은 크기의 맵만 받는다)은 그 뒤에 그 시트로 만든 `Sprite`·`Image(sheet, n)`에 프레임마다 잘려 적용된다(이미 만든 것은 그대로). `Image`·`Sprite`의 `setNormalMap`은 프레임 크기의 맵이나 그 프레임을 잘라 온 그림 전체 크기의 맵만 받는다(다른 크기는 오류). 자동 생성기 `px.normalFromHeight(path | DotMap | Image | Sprite | 2D리스트 [, strength])`, `px.normalFromBevel(path | 크기 있는 Display [, depth, strength])`와 해석식 `setDome([strength])`·`setBevel(depth [, strength])`, `setSpecular(strength [, shininess])`, `setEmissive(0..1)`을 제공한다. 회전·좌우반전(`scaleX < 0`)·비균일 배율에는 역전치 행렬이 자동 적용된다.
- **2D 동적 그림자 & 오클루더**: 크기 있는 객체의 `setOccluder(true | false | {selfShadow, opacity, height, mask})`는 이동·회전·Box2D 물리를 자동 추적하며 기본은 후면 변 연장(`selfShadow = false`: 기둥 윗면은 밝게 유지). 비가시/타일맵용 `px.Occluder('box'|'circle'|'polygon'|'segments', …)`(`setSelfShadow`·`setOpacity`·`setHeight`·`setOccluderMask`)와 타일맵 내부 변 제거·병합 헬퍼 `px.occludersFromGrid(grid, tileSize [, opts])`를 제공한다(바깥 변은 타일 밖을 향한 한쪽 면 오클루더라 다각형처럼 타일 윗면은 밝다. 변이 16384개를 넘으면 오류이니 그리드를 나눈다). 오클루더 내부 광원은 자동 스킵되고, 광원이 변·꼭짓점 위에 있으면 그 변을 앞면으로 보아 그림자를 드리우며, `softness > 0`이면 거리 비례 소프트 페넘브라, `DirLight`는 오클루더별 `height × cot(elevation)` 길이로 그림자를 드리운다.
- 프레임의 2단계 끝(물리의 사건 뒤, `px.run`의 함수 앞)에 부른다. 사건에서 만든 객체는 그 객체의 씬·층에 들어간다.
- 보이는 받는 객체가 있으면 부를 것이 있다: 버튼만 있는 메뉴 화면이 첫 클릭에 끝나지 않는다.
- 없는 것: 빈 곳(화면 전체)의 누르기, 끄고 켜기(`stopTap` …), 올려놓기(hover), 오른쪽 버튼, 길게·두 번 누르기.

### 10.6 초당 변화량과 `shift`

```lua
px.Circle(4, '#fde047').setDy(-360).removeAfter(1)                          -- 위로 날아가는 총알
px.Circle(6, nil).setLineColor('#f97316').setDscaleX(4).setDscaleY(4).setDalpha(-2).removeAfter(0.5)
px.Image('star.png').setDrot(90)                                            -- 1초에 90도
```

| 특성 | setter / getter | 뜻 |
|---|---|---|
| dx, dy | `setDx`, `getDx`, `setDy`, `getDy` | 초당 x, y 변화(점) |
| drot | `setDrot`, `getDrot` | 초당 회전(도, 시계 방향) |
| dalpha | `setDalpha`, `getDalpha` | 초당 alpha 변화. alpha는 0과 1에서 멈춘다 |
| dscaleX, dscaleY | `setDscaleX`, `getDscaleX`, `setDscaleY`, `getDscaleY` | 초당 배율 변화. 0을 지나면 뒤집힌다 |

- `stopMove()`는 여섯을 모두 0으로 한다. `setDx(0)`은 그 하나를 멈춘다. 처음 값은 모두 0이다.
- **초당이다(프레임당이 아니다).** luasopia의 `setDx`는 프레임당이었다. 같은 프로그램을 60FPS와 30FPS로 돌리면 같은 시간에 같은 자리다(시험이 값과 화면 CRC가 같은 것을 확인한다).
- 프레임의 **맨 앞**에서 모든 객체를 한 프레임만큼 움직인다(10.10). 그래서 프레임 `f`의 코드와 그림은 `px.time() = f / FPS`의 자리를 보고, 그 코드가 바꾼 변화량은 그때부터 센다. 프레임 중에 만든 객체는 다음 프레임부터 움직인다.
- 그룹에 주면 그룹째 움직이고 돈다. 숨긴 객체도 움직인다. 값은 유한한 수여야 한다(`nan`, `math.HUGE`는 오류).
- 없는 것: `setDxDy`, `setDscale`, `pauseMove`·`resumeMove`.

**`shift(steps [, loops])`** — 정한 시간에 목표 값으로 (luasopia의 `shift`를 초 단위로)

```lua
d.shift({time = 1, x = 20})                                                  -- dict 하나: 걸음 하나
d.shift({time = 2, scaleX = 0.1, rot = 180, onEnd = func(o) o.remove() end}) -- 끝나면 onEnd(o, n)
t.shift({
    {time = 1, x = 200},
    {time = 1, y = 200},
    {time = 1, x = 20},
    {time = 1, y = 20},
}, math.HUGE)                                                                -- 리스트: 차례로, 끝없이 되풀이
```

- 걸음은 dict다. `time`(초, 0보다 큼)은 꼭 있어야 하고, 목표 값 `x`, `y`, `rot`, `alpha`(0~1), `scale`(둘 다, `scaleX`·`scaleY`와 함께 쓰면 오류), `scaleX`, `scaleY`와 그 걸음이 끝나면 부를 `onEnd`를 넣는다. 다른 키는 오류다(`step 1 has an unknown key 't'`). `time`만 있는 걸음은 기다리기다.
- 둘째 인자 `loops`는 모든 걸음을 몇 바퀴 할지다(타이머의 `count`와 같다: 1 이상의 정수, 없으면 1, `math.HUGE`면 끝없이). Sofia는 리스트에 이름 붙은 키를 섞을 수 없어서 luasopia처럼 표 안에 넣지 않고 둘째 인자로 받는다.
- 걸음은 **시작하는 프레임의 값**에서 출발해 프레임마다 `시작 + (목표 - 시작) × k / n`으로 가고, 마지막 프레임에 목표 값 그대로가 된다. 다음 걸음은 다음 프레임에 그때의 값에서 시작하므로, `onEnd`에서 `o.setX(0)`처럼 옮기면 거기서 출발한다.
- 끝나는 시각은 타이머와 같은 프레임 셈이고 남은 프레임 조각을 다음 걸음으로 넘긴다(30FPS에서 0.25초 걸음은 8, 7프레임). 그래서 `FPS`를 바꿔도 같다(시험이 60과 30FPS의 값과 그림을 맞춘다).
- `onEnd(o, n)`(`n`은 바퀴 번호)은 그 프레임의 타이머 단계에서 타이머보다 먼저 부른다. `true`를 돌려주면 shift가 끝난다. 그 전에 `stopShift()`, 새 `shift()`, `remove()`가 되면 불리지 않는다.
- 걸음이 시작할 때 그 걸음이 정하는 특성의 초당 변화량은 0이 된다. 정하지 않는 특성은 변화량대로 움직인다.
- 새 `shift()`는 돌던 것을 바꿔 낀다. 한 객체에 하나뿐이라, 다른 주기로 둘을 하려면 그룹과 안의 것에 따로 건다.
- 검사는 부르는 줄에서 모두 한다(리스트의 모든 걸음). 뺀 객체에 부르면 검사만 한다.
- 없는 것: easing.

**겉모양 효과 `wave` · `flash` · `blink`** (규격 5.4, 2026-12-03) — luasopia의 흔들기 7개와 `flash`·`blink`를 옮겼다

```lua
coin.wave({time = 1, y = -4}, math.HUGE)              -- 4점 위로 갔다가 돌아오기를 끝없이
heart.wave({time = 0.6, scale = 1.25}, math.HUGE)     -- 1.25배로 부풀었다 돌아오기
jelly.setDy(24).wave({time = 1.6, x = 24}, math.HUGE) -- 내려오면서 흔들기
enemy.flash('#ffffff', 0.1, 3)                        -- 하얗게 세 번
ship.blink(0.1, 10)                                   -- 1초 동안 깜박이기
```

- **값은 바꾸지 않고 그리는 모양만 바꾼다.** `getX()` 등은 바탕 값 그대로이고, 그리기와 `getGlobalXY`는 효과가 얹힌 자리다. 그래서 `setX`·초당 변화량·`shift`와 함께 된다.
- `wave(dict [, loops])`: `x`·`y`·`rot`는 바탕에 더하는 양, `scale`·`scaleX`·`scaleY`·`alpha`는 바탕에 곱하는 배다(`shift`의 같은 키는 목표 값). 한 바퀴에 0 → 1 → 0으로 나갔다 돌아온다(`(1 − cos) / 2`). 한 바퀴는 적어도 두 프레임이고, `onEnd(obj)`는 마지막 바퀴가 끝나면 그 객체의 `shift` 걸음의 `onEnd` 다음에 부른다. `stopWave()`.
- `flash(color, secs [, count])`: 번쩍이는 반 주기에 보이는 점을 모두 한 색(RGB)으로 그린다(실루엣, `color`의 알파는 무시하고 점의 투명도는 그대로). 그룹이 번쩍이는 동안은 그룹의 색이 안의 것보다 앞선다. `blink(secs [, count])`는 번쩍이는 대신 숨는다(`hide()`와 따로). 둘 다 부른 프레임부터 보이고, `count`번째 번쩍임(숨음)이 끝나면 끝난다. `stopFlash()`, `stopBlink()`.
- 같은 효과는 한 객체에 하나(다시 부르면 바꿔 낀다), 서로 다른 효과는 함께 된다. 숨은 씬에서는 멈추고, 효과만 있는 프로그램도 효과가 끝날 때까지 돈다.

### 10.7 종류

**`px.Image(path)`** — PNG 그림
- 경로는 프로젝트 기준이고 `here()`와 같은 규칙이다(`px.Image(here('logo.png'))`).
- 파일의 색 그대로 그리고 PNG의 알파를 섞는다. `getWidth()`, `getHeight()`.
- PNG는 호스트가 직접 읽는다(zlib 없이, `px_png.c`). 모든 색 형식과 비트 수(1~16), `tRNS`를 읽고, PC의 PNG 278개를 Pillow와 점마다 맞춰 보았다. 2048×2048점까지(2026-12-03에 1024에서 올렸다), 인터레이스는 읽지 않는다.
- 같은 경로의 그림은 한 번만 읽어 `Image`·`ImageRegion`·`ImageSheet`·`Sprite`가 함께 쓴다. 쓰는 것이 모두 없어지면 풀린다.
- `px.Image(sheet, n)`: 시트의 프레임 `n`(0부터)을 정지 그림으로.
- 오류 예: `cannot read 'ship.png': no such file`, `cannot read 'a.png' as PNG: interlaced PNG is not supported; save it without interlacing`.

**`px.ImageRegion(path, x, y, w, h)`** — 그림의 한 부분 (규격.md 6.8, 2026-12-03)
- 아틀라스에서 `(x, y)`부터 `w × h`점만 보인다. `Image`의 자식이고, 부분 밖은 돌려도 늘려도 비치지 않는다.

**`px.ImageSheet(path, fw, fh [, count])`** — 프레임 시트 (규격.md 6.9)
- 그림을 `fw × fh` 칸으로 나눈다. 프레임은 왼쪽 위가 0, 줄을 따라 센다. 화면에 없는 값이고, 한 번 만들면 바뀌지 않는다. `getNumFrames()`, `getFrameWidth()`, `getFrameHeight()`.

**`px.Sprite(sheet)`** — 애니메이션 (규격.md 6.10)
- 처음에는 프레임 0. `play({time = 초, frames = {…}, onEnd = f} [, loops])`: `time`은 필수, `frames`를 빼면 시트의 모든 프레임, `loops`는 기본 1이고 `px.INF`면 끝없이. 끝나면 마지막 프레임에 머물고 `onEnd(o)`. `pause`·`resume`·`stop`·`setFrame(n)`·`getFrame()`·`isPlaying()`.
- 프레임 시계로 센다: 보이는 것은 `frames[floor(t × n / (time × FPS)) mod n]`. 60과 30FPS에서 같은 시각에 같은 프레임이고, 같은 때 만든 `Timer`·`shift`와 같은 프레임에 끝난다. 숨은 씬에서는 멈춘다.

**`px.DotMap(rows)`, `px.DotMap(w, h)`** — 점 그림
- 행의 리스트(색이나 `nil`=투명)로 만들거나, 크기로 만든다(모두 투명). 1~1024점. 리스트는 만들 때 복사한다.
- `point(x, y, color)`, `getPoint(x, y)`, `clear([color])`, `getWidth()`, `getHeight()`. 좌표는 그림의 왼쪽 위가 `(0, 0)`.
- 선·도형·글자 그리기는 없다(8.1의 의견대로 `line`도 뺐다).

**`px.Circle(r [, color])`**, **`px.Rect(w, h [, color])`** — 도형
- `color`는 채우는 색(`nil`이면 채우지 않음). 테두리는 `setLineColor(c)`, `setLineWidth(w)`(1 이상)이고 **안쪽으로** 그린다.
- 원: `setRadius`, `getRadius`(0 이상의 정수). 한 변 `2r + 1`점의 점 격자 위에 둥글게 그리고, 반지름 0은 점 하나다. 소수 자리여도 모양이 같다.
- 사각형: `setWidth`, `setHeight`(0 이상의 정수), getter도 있다.
- 둘 다 `setColor`/`getColor`, `setGradient(c1 [, c2 [, angle]])`/`getGradient()`(선형 그라데이션: 2색 또는 2~8개 정지점 리스트 `{{pos, color}, …}`/`{c0, c1, …}`, 각도 기본 90도=위→아래, `setGradient(nil)`이나 `setColor`로 해제), `setRadialGradient(c1 [, c2 [, cx [, cy [, r]]]])`/`getRadialGradient()`(방사형 그라데이션: 중심 오프셋 `(cx, cy)` 기본 `(0, 0)`, 반지름 `r` 생략 시 원은 반지름·나머지는 격자 대각선 절반, `{cx, cy, r, stops}` 또는 `nil`), `setLineColor`/`getLineColor`, `setLineWidth`/`getLineWidth`, `getWidth`/`getHeight`(원은 `2r + 1`).

**`px.Shape(points [, color])`** — 꼭짓점으로 만든 도형 (규격.md 6.7)
- 모든 도형의 부모 클래스: `Circle`, `Rect`, `Polygon`, `Star`, `Heart`, `RoundRect`, `Arrow`가 자식이다. 상속해서 프로그램이 도형을 만들 수 있다(`super.init(points, color)`).
- 꼭짓점은 `{{x, y}, …}`(3개 이상). 꼭짓점을 감싸는 상자의 가운데가 `(x, y)`이자 도는 축이다. `setPoints`, `getPoints`.
- 상자의 가운데에 맞춘 점 격자에 놓는다: 칸의 가운데가 안에 있으면(감긴 수가 0이 아니면) 도형의 점. 테두리는 안쪽으로. 대칭인 도형은 점으로도 대칭이고, 꼭짓점 넷의 사각형은 `Rect`와 점 하나까지 같다. 가로세로 1024점까지.
- `px.Polygon(r, sides)`(`setSides`), `px.Star(r)`(`setSpikes`, 처음 5, `setRatio`, 처음 0.5), `px.Heart(r)`(luasopia의 식), `px.RoundRect(w, h)`(`setCornerRadius`, 처음 짧은 변의 20%), `px.Arrow(w)`(위를 가리킨다, `setHeadHeight`·`setTailWidth`·`setTailHeight`). 다섯은 꼭짓점을 스스로 만들어 `setPoints`가 오류다. Circle·Rect의 `setPoints`·`getPoints`도 오류다.

**`px.Text(s [, color])`** — 글자
- `setText`, `getText`, `setColor`, `getColor`(처음 흰색), `setGradient(c1 [, c2 [, angle]])`, `getGradient()`, `setRadialGradient(c1 [, c2 [, cx [, cy [, r]]]])`, `getRadialGradient()`(선형·방사형·2~8색 멀티스톱 그라데이션, `nil`이나 `setColor`로 해제), `getWidth`, `getHeight`.
- `setWidth([w])`: 너비를 `w`점으로 정하면 그 안에서 줄을 바꾼다(마지막 공백에서, 긴 낱말은 자른다). 인자가 없으면 `\n`에서만 바꾼다(8.2의 의견대로).
- **글꼴** (규격 6.5, 2026-12-05. 설계는 [discussion/pixel-글꼴.md](../discussion/pixel-글꼴.md)): `setFont(name [, size])`·`getFont()`, `setFontSize(n)`·`getFontSize()`, `setLineSpacing(n)`·`getLineSpacing()`(줄 사이에 더하는 점, 음수면 좁힌다, 처음 0).
  - `'basic'`(처음 값): ASCII 32~126, 글자 3×5점을 4×6 칸에. 이 호스트를 위해 그렸다. 한글 등 다른 글자는 꽉 찬 상자다. 제 크기 6.
  - `'galmuri'`: 내장 한글 글꼴. 갈무리11(Galmuri11, SIL Open Font License 1.1)에서 현대 한글 11,172자와 자모, ASCII·라틴·그리스·키릴·가나·기호 13,977자를 옮겼다(한자는 없다, 없는 글자는 물음표 상자). 제 크기 12, 줄 높이 14.
  - 글꼴 파일: 프로젝트의 `.ttf`·`.otf`(`.ttc`는 첫 글꼴)를 경로로(`setFont('fonts/my.ttf', 16)`). 아무 크기(em의 점 수, 주지 않으면 16)이고, 점의 반 이상이 덮이면 그린다(농담 없음). 픽셀 글꼴을 제 크기로 쓰면 그 점 그대로다.
  - 내장 글꼴은 제 크기의 배수로만 그린다(`setFont('galmuri', 24)`는 점 하나가 2×2). 크기를 주지 않으면 그 글꼴의 제 크기다. 크게 쓰는 다른 길은 배율(`setScale`)이다.
  ```lua
  let talk = px.Text('안녕하세요! 여기는 픽셀 마을입니다.', '#ffffff').setFont('galmuri')
  talk.setWidth(200).setLineSpacing(4)                       -- 200점에서 빈칸에 맞춰 줄을 바꾸고 줄 사이를 4점 더
  px.Text('GAME OVER', '#ff8080').setFont('galmuri', 36)     -- 12의 배수
  ```

**`px.Group()`** — 그룹 (luasopia와 같다)
- `add(obj, …)`(넣은 객체는 그룹 기준 `(0, 0)`으로 옮겨진다, 다른 목록에서 빠진다), `clear()`, `getChild(k)`(0부터), `getNumChildren()`, `setClip(w, h [, dx, dy])`·`removeClip()`(아래).
- 그룹의 `(x, y)`가 안의 것의 기준이고, `rot`·배율은 그 점을 축으로 걸리고, `alpha`는 곱해진다. `setBlend('add' | 'multiply' | 'screen')`을 걸면 자식들을 밴드 단위 격리 레이어(최대 4단 중첩)에 먼저 합성한 뒤 그룹의 `alpha`와 블렌드 모드로 부모에 한 번에 합성한다(어두운 배경 `Rect` + `'add'` 원형 빛으로 2D 라이트맵 구성 가능). 그룹 안에 그룹을 넣을 수 있다(자기 자신이나 자기를 품은 그룹은 오류).
- **클립** (규격 6.6, 2026-12-05. 설계는 [discussion/pixel-그룹-클립.md](../discussion/pixel-그룹-클립.md)): `g.setClip(w, h [, dx, dy])`이면 그룹 기준 `(0, 0)`을 가운데로 한 `w × h` 상자(`dx, dy`만큼 옮긴 것) 안의 것만 보인다. `setHitBox`와 같은 꼴이고, 왼쪽 위를 `(0, 0)`에 두려면 `setClip(w, h, w / 2, h / 2)`. 상자는 그룹과 함께 옮겨지고 돌고 늘어나므로, 그룹을 창으로 두고 안에 넣은 그룹을 옮기면 창 안에서 스크롤된다. 보이는 점은 상자를 그 크기의 `Rect`처럼 그렸을 때 덮는 점이라, 같은 자리의 같은 크기 `Rect`는 돌리거나 뒤집어도 한 점도 잘리지 않는다. 클립 안의 클립은 겹친 곳만 보인다. 클립이 가린 점은 안의 객체를 누르지 않고 `e.inside`도 클립을 본다. `hits`·`hitsPoint`·물리는 클립을 보지 않는다.
  ```lua
  let win = px.Group().setXY(240, 160).setClip(200, 120)   -- 화면의 x 140~339, y 100~219만 보인다
  let items = px.Group()
  win.add(items)
  items.setY(items.getY() - 1)                             -- 창 안에서 스크롤
  ```

### 10.8 타이머 `px.Timer(secs, f [, count])`

```lua
px.Timer(0.5, func(n) Rock() end, math.HUGE)            -- 0.5초마다 끝없이
enemy.addTimer(0.2, func(n) enemy.shoot() end, 3)       -- 0.2초마다 세 번, enemy가 빠지면 함께 끝
bullet.removeAfter(1.5)
```

- `secs`초마다 `f(n)`을 부른다(`n`은 몇 번째, 1부터). `count`번 부르면 끝난다: 1 이상의 정수(없으면 1) 또는 `math.HUGE`(끝없이). `f`가 `true`를 돌려주면 끝난다.
- `t.pause()`, `t.resume()`(다시 움직이면 다음 프레임부터 센다), `t.remove()`. `isObj(t, px.Timer)`, 상속할 수 있다.
- **프레임으로 센다**: 만든 다음 프레임부터 세어 지난 시간이 `secs` 이상인 첫 프레임에 부른다(10억분의 1 안쪽의 소수 오차는 같은 것으로 친다: `1/60`초 타이머는 60FPS에서 프레임마다). 한 프레임에 많아야 한 번이다.
- 만든 순서대로 부르고, 돌고 있는 타이머는 변수가 없어도 사라지지 않는다. 숨긴 객체의 타이머도 돈다.
- 오류 예: `argument 1 of Timer.init must be more than 0 and less than math.HUGE (got 0)`.

### 10.9 소리 `px.Sound(path)`

```lua
let shot = px.Sound('shot.wav').setVolume(0.5)
shot.play()                                     -- 겹쳐 울려도 된다
px.Sound('music.mp3').play(true)                -- stop()까지 되풀이
```

- WAV(PCM 8·16·24·32비트, 32비트 실수, 모노·스테레오)는 호스트가 직접 읽고, MP3는 dr_mp3(v0.7.4, 퍼블릭 도메인 또는 MIT-0, 고치지 않고 넣음)로 푼다. 어느 쪽인지는 파일 내용으로 가린다. 64MB까지.
- WAV는 읽을 때 풀어 두고, MP3는 울리면서 푼다(긴 배경 음악은 MP3가 메모리를 적게 쓴다).
- `play([loop])`, `stop()`, `isPlaying()`, `setVolume(v)`(0~1), `getVolume()`, `getLength()`(초). `play()`할 때마다 하나 더 울린다. 모두 합쳐 16개까지이고, 넘으면 가장 오래된 것이 멈춘다.
- `isPlaying()`은 **프레임으로 센다**: 창에서도, 창 없는 모드에서도, 소리 장치가 없어도 같다. 소리 장치가 없으면 소리만 나지 않는다.
- 48000Hz 스테레오로 섞는다(모노는 양쪽, 다른 샘플링 주파수는 맞춰서).
- 오류 예: `cannot read 'a.ogg' as a sound: it is not a WAV or MP3 file`, `cannot read 'a.wav' as WAV: it is compressed (such as ADPCM); save it as PCM WAV, or use MP3`.

### 10.10 한 프레임의 차례

1. 버튼, 키, 마우스, 손가락을 읽는다(다 울린 소리를 정리한다).
2. 층 `bg`, 보이는 씬, 층 `ui`의 객체를 초당 변화량만큼 한 프레임 움직이고 `shift`의 걸음과 겉모양 효과, 스프라이트의 `play`를 한 프레임 나아간다. 씬의 전환 중이면 두 씬을 옮긴다. 끝으로 보이는 세계마다 물리 몸의 걸음을 돌린다. 그다음 닿고 떨어진 몸의 `onHit`·`onLeave`를 부르고, 객체 누르기의 `onTouch`·`onTap`을 부른다(마우스, 손가락의 차례).
3. `px.run(update)`의 함수를 부른다(`dt`는 언제나 `1 / FPS`).
4. 보이는 씬의 `update(dt)`, 그다음 객체마다 그리는 순서대로(`bg`, 씬들, `ui`) `update(dt)` 메서드를 부른다.
5. 이 프레임에 끝난 `shift` 걸음, `wave`, 스프라이트 `play`의 `onEnd`를 부르고(한 객체에서는 그 차례로), 울리는 타이머를 만든 순서대로 부른다. 그다음 씬을 바꾼다(끝난 전환, `px.goto`). 끝으로 `removeWhenOut`한 객체 가운데 화면 밖으로 나간 것을 뺀다.
6. 배경을 채우고 `bg`, 보이는 씬, `ui`의 객체를 차례로 그려 화면에 낸다.

- 4·5에서 만든 객체는 그 프레임에 그려지고, `update`와 움직임은 다음 프레임부터다.
- 프레임이 늦어도 몰아서 여러 번 돌리지 않는다(게임이 느려질 뿐 결과는 같다).
- 오류가 나면 그 프레임에서 멈추고 메시지를 화면 아래와 출력 창에 낸다.
- 부를 것(`px.run`, `update` 메서드, 멈추지 않은 타이머, 움직이는 객체, 멈추지 않은 `shift`, 돌고 있는 효과, 멈추지 않은 스프라이트, 깨어 있는 dynamic 몸, 누를 수 있는 보이는 객체, 기다리는 `px.goto`와 전환)이 없으면 화면을 그대로 보이고 아무 키나 누르거나 클릭하면 끝난다. 부를 것이 있던 프레임의 키와 클릭은 세지 않는다(마지막 버튼을 누른 클릭으로 끝나지 않는다).

#### 씬 (`px.Scene`, 규격 7.3, 2026-12-03)

luasopia의 씬을 옮겼다. 씬 하나가 `px.Scene`을 상속한 클래스 하나이고, `px.goto(SceneClass [, effect [, secs]])`로 오간다. 효과는 `'fade'`, `'slideLeft'`, `'slideRight'`, `'rotateLeft'`, `'rotateRight'`(기본 0.3초)이고, 씬 클래스에는 `init()`(처음 갈 때 한 번, `super.init()` 필수), `update(dt)`(보이는 동안), `beforeShow`·`afterShow`·`beforeHide`·`afterHide`를 쓴다.

- 씬은 클래스마다 하나로, 처음 갈 때 만들어 남는다. 숨은 씬은 객체의 움직임·`update`·객체 타이머가 멈추고, 다시 보이면 이어진다.
- 새 객체는 그것을 만든 코드의 씬에 들어간다(씬의 `init`·메서드, 그 씬 객체의 `update`·`onEnd`·`addTimer` 함수). 최상위·`px.run`·`px.Timer`가 만든 것은 보이는 씬에.
- `px.goto`는 그 프레임의 마지막(5 다음)에 바뀌고, 효과는 다음 프레임들의 2에서 두 씬을 옮긴다. 4에서는 보이는 씬의 `update`를 객체의 것보다 먼저 부른다.

#### 층 (`bg` · `scene` · `ui`, 규격 5.3, 2026-12-03)

화면은 아래에서 위로 바탕색, `bg` 층, 씬들, `ui` 층, 호스트 층(상태 표시, 오류 띠)이다. `obj.setLayer('bg' | 'scene' | 'ui')`로 옮기고 `obj.getLayer()`로 묻는다.

- `bg`와 `ui`는 숨지 않는 씬과 같다: 늘 그려지고 늘 돌며(움직임, `update`, 객체 타이머), 전환 효과가 옮기지 않는다. 모든 씬 아래의 하늘, 모든 씬 위의 점수판·커서를 둔다.
- 층 객체의 코드가 만든 객체는 그 층에 들어간다. `setLayer('scene')`은 씬에 있는 객체를 그 씬에 그대로 두고, `bg`·`ui`의 객체는 새 객체가 들어갈 씬으로 보낸다.
- 자리는 그대로다. 그룹을 옮기면 안의 것이 따라가고, 그룹 안의 객체에 부르면 오류다.

### 10.11 상태 표시 (` 키)

창에서 백틱(`) 키를 누르면 화면 맨 위에 상태가 보이고 다시 누르면 사라진다. 게임의 객체가 아니라 호스트가 그리는 층이다.

```
STATUS  (` to hide)
screen 480x320  background #1b2340
fps 60 (now 59.9)
frame 1234  time 20.57 s
update 0.42 ms  draw 0.31 ms
objects 146  timers 4  sounds 2
  Image 1  Sprite 8  DotMap 3
  Circle 20  Rect 100  Shape 6
  Text 5  Group 3
memory vm 1.23 MB  points 0.31 MB
memory process 46.22 MB  sound 3.10 MB
bodies 12  worlds 1
```

마지막 줄은 물리 몸이 있을 때만 보이고, 판 아래에 몸의 테두리(static 회색, kinematic 파랑, dynamic 초록, 센서 노랑)를 그린다. 창 없는 모드에서는 재는 값(`fps`의 지금 값, `update`, `draw`, `memory process`)을 `-`로 보여 시험의 그림이 매번 같다.

### 10.12 시험과 예제

- **시험** `python sofia-host/hosts/pixel/tests.py`: 436개.
  - 그리기 85개: 마지막 화면의 CRC를 맞추고 두 번 돌려 같아야 한다. 그림은 눈으로 확인한 뒤 기대 값을 쓴다.
  - 오류 214개: 메시지를 맞춘다.
  - 물리 48개: 엔진의 숫자가 아니라 손으로 구한 값(FPS 1~240의 자유 낙하, `damping`, 센서를 지나는 프레임, FPS 1의 회전)과 몸이 있어야 할 범위, 사건의 차례, `hits`·`hitsPoint`. 구현 검토(Codex·agy)에서 나온 경우(숨은 씬에서 세계 옮기기, 아주 큰 값, 크기 0의 떨어짐, 잠든 몸, `oneWay` 위의 더미, 예측 접촉의 `isOnGround`, 이름표 자리, 세계 한도)도 시험한다.
  - 작업자 수 4개: 800×800 화면과 물리의 더미를 1, 3, 16 스레드로 600프레임까지 그려 프레임마다 CRC가 같은지. 그리고 몸 2000개를 물리의 스레드 1, 3, 4개로 600프레임 돌려 프레임마다 같은지.
  - 기준점의 점 13개: 기준점을 준 사각형과 원의 화면을 점마다 계산한 것과 맞춘다.
  - 같은 그림 10개: 시트의 한 프레임을 `ImageRegion`, `Image(sheet, n)`, `Sprite` 등으로 보인 화면이 그 부분만 잘라 만든 PNG의 화면과 같은지(돌리기·배율·뒤집기·반투명·번쩍임·그룹 안에서).
  - 글자의 글꼴 27개: `'galmuri'`의 '가'와 `basic`의 'A'를 크기·줄 간격·줄 바꾸기와 함께 점마다, `'galmuri'`가 같은 글꼴의 TTF(12점·24점)와, 배수 크기가 `setScale`과 같은 그림인지, 없는 글자, setter마다의 값과 실패한 setter, 오류 12개, 그림 둘(글꼴 장면, 예제 `38-text-lab`).
  - 그룹의 클립 22개: 클립한 그룹의 화면을 점마다(정수 자리, 옮긴 상자, 배율, 뒤집기, 90도, 점 사이, 클립 안의 클립, 너비 0, `removeClip`), 돌리고 늘이고 뒤집은 그룹 여덟에서 클립한 큰 사각형이 클립 상자만 한 사각형과 같은 그림인지, 작업자 1·3·16명이 600프레임 같은 그림인지, 클립을 거친 누르기 3개, 오류 5개, 그림 하나.
  - 누르기 14개: `print`한 사건을 손으로 정한 줄과 맞춘다. 판정 점이 `hitsPoint`와 같은지(경계, 홀수 크기, `Circle(0)`, 그룹·회전·배율·뒤집기·기준점·`wave`·`setHitBox`를 거친 837점 격자), 위의 것과 층, 그룹, 보이지 않는 것, `onTouch`의 차례, 잡기와 `'cancel'`, 손가락, 씬과 전환, 사건 안의 바뀜, 부를 것.
  - 위젯 라이브러리 `lib/ui` 19개(예제 39의 라이브러리를 시험 프로젝트의 `lib/ui`에 넣어): 대화 상자의 줄이 같은 글을 `Text.setWidth`로 쓴 것과 같은 그림인지, 끝까지 써 나간 쪽이 키로 한 번에 보인 쪽과 같은지, 9-slice 창 셋이 Python이 늘려 만든 PNG와 같은지, 버튼·메뉴(키와 마우스)·키 주인·대화 상자의 쪽·값을 `print`한 줄로, `setTheme`·`theme`의 오류 6개, 그림 둘(위젯 장면, 예제 `39-ui-kit`).
  - 입력 스크립트 오류 4개: `--keys`·`--mouse`·`--touch`의 틀린 것은 첫 프레임 전에 멈춘다.
  - PNG 읽기 10개: 시험이 만든 여러 형식의 PNG를 점마다 맞춘다.
  - 소리 2개: `--audio-out`으로 쓴 소리를 구간마다 크기와 주파수로 맞춘다.
  - 화면 PNG 1개.
- **예제** `sofia-host/hosts/pixel/examples/pixel-ex/`:
  - `01-hello`, `02-breakout`, `03-dotmap`, `04-image`: 기본 예제.
  - `07-shooter`(떨어지는 돌을 쏘는 슈팅: 객체마다 `update`, `setDrot`로 도는 방패 그룹, `getGlobalXY`, `shift`로 떠오르는 점수 글자, `addTimer`로 깜빡이기, 소리 셋), `08-platformer`(글자 지도, 그룹 스크롤), `09-runner`(여우, 겹친 배경), `13-fireflies`(마우스로 반딧불 잡기: 그물, 휠로 크기, 등불, 효과음과 풀벌레 소리), `16-scenes`(별 받기를 씬 넷으로: 제목·판·멈춤·결과, 효과 다섯, 숨은 판이 멈춰 기다리기, `bg` 층의 하늘과 `ui` 층의 마우스 별), `18-effects`(겉모양 효과: 동전·하트·등불·간판·해파리의 `wave`, 시작을 엇갈린 글자 물결, 과녁의 `flash`와 떨림, 배의 `blink`, 별의 한 번 톡), `22-shapes`(꼭짓점 도형: 리스트로 만든 집, 꼭짓점이 느는 다각형, 바뀌는 별, 하트, 둥근 사각형, 마우스를 가리키는 화살표, `px.Shape`를 상속한 마름모), `24-sprites`(그림 시트와 애니메이션: 걷고 서고 뛰는 생물, `Sprite`를 상속해 엇갈려 도는 동전, `onEnd`로 사라지는 폭발, 아틀라스의 `ImageRegion` 아이콘, `Image(sheet, n)`), `29-physics`(판정과 물리: 벽과 `oneWay` 선반, 튀는 판, `isOnGround`로 뛰는 주인공, 쌓인 상자와 공, 탄 것을 나르는 승강대, 센서 동전과 구역, 몸 없는 `hits`, 중력 뒤집기), `31-quake-tower`(물리를 많이 쓰는 탑 쌓기: 여섯 종류의 덩어리, 지진에 흔들리는 kinematic 받침, `setGravity`의 바람, 목표선·바다 센서, `setBody('static')`로 굳히기, `ignore`한 물보라, 그룹 세계를 카메라로), `36-touch-lab`(객체 누르기: `onTap` 버튼, 끌어 옮기는 카드, 그룹이 받는 버튼, 밖에서 떼면 눌리지 않는 버튼, 손가락 여럿), `37-clip-lab`(그룹의 클립: 끌어 스크롤하는 목록 창, 도는 둥근 창, 클립으로 채우는 체력 막대, 클립 안의 클립), `38-text-lab`(글꼴 셋을 나란히, 배수 크기와 아무 크기, 한 글자씩 써 나가는 한글 대화 상자와 줄 간격 버튼), `39-ui-kit`(위젯 라이브러리 `lib/ui`: 메뉴, 막대의 잔상, 미리 줄을 바꾸는 대화 상자, 가림막 위의 멈춤 창, 도형·9-slice 테마).
  - 사용자가 만든 `04-game1-인베이더`, `05-game2`, `06-game3`, `10-xevious`, `11-test`도 이 폴더에 있다(설정 파일 이름만 `config.sf`로 바꿨다).
- **도트 편집기**는 [Sofia IDE의 Pixel 플러그인](ide/IDE.md)에 들어 있다. PNG를 열거나 Ctrl+Shift+D로 새 그림을 만든다. Ctrl+S로 PNG를 저장하고 Ctrl+E로 `px.DotMap` 또는 `px.Sprite` 모듈을 내보낸다.

### 10.13 이 문서(0~9장)와 달라지거나 더해진 것

| 0~9장 | 지금 | 언제, 왜 |
|---|---|---|
| 화면 크기: 설정 파일에 없으면 480×320(0장 표, 1장) | 없으면 640×480 | 2026-12-05, 사용자: "기본해상도를 640x480으로 변경해줘". 크기를 적은 프로젝트는 그대로 |
| 설정 파일 `conf.sf` | `config.sf`, `import config` | 2026-12-02, 사용자: `config.sf`를 만들었는데 창 크기가 적용되지 않아 혼동이 있었다 |
| DotMap의 `line` | 없음 | 8.1의 의견 |
| Text의 너비 | `setWidth([w])`로 정한 너비 안에서 줄 바꾸기 | 8.2의 의견 |
| (없음) | 공통 부모 `px.Display` | 2026-12-02, agy 제안을 사용자가 정함 |
| alpha 0으로 숨기기 | `hide()`·`show()`(alpha를 기억), 숨긴 동안의 `setAlpha`는 저장된 값을 바꾼다 | 2026-12-02, 사용자 |
| (없음) | `getGlobalXY`, `globalToLocal` | 2026-12-02, 사용자 |
| 점을 가장 가까운 점으로 고름 | 점은 돌려도 바로 선 직사각형(점 그리기), 원은 돌려도 그대로 | 2026-12-02, 사용자: "도트가 회전한다고 마름모모양이 되면 안된다" |
| 7장: 나중에 소리 | `px.Sound`(WAV, MP3) | 2026-12-02, 사용자: pixel 안에 넣기로 |
| (없음) | 타이머 `px.Timer`, `addTimer`, `removeAfter`(초 단위) | 2026-12-02, agy 제안, 사용자가 초 단위로 정함 |
| (없음) | `removeWhenOut([margin])`: 화면(과 여유) 밖으로 완전히 나간 객체를 저절로 뺀다 | 2026-12-06, 사용자: "n이 생략되면 dobj의 모든 부분이 화면에서 완전히 벗어나는 즉시 제거". luasopia의 이름 `removeIfOut`은 "지금 밖이면 한 번"으로 읽힐 수 있어 사용자가 `removeWhenOut`으로 바꿈 |
| (없음) | 초당 변화량 `setDx` …, `stopMove()` | 2026-12-02, luasopia의 d 특성을 조사해 설계 |
| (없음) | 상태 표시(` 키) | 2026-12-02, 사용자 |
| (없음) | `shift(steps [, loops])`, `stopShift`·`pauseShift`·`resumeShift` | 2026-12-03, 사용자가 문법을 정함(처음에는 두지 않기로 했다가 Display 메서드로 넣기로) |
| 4.5: 내장 글꼴(ASCII)로만 그리고 한글 등은 꽉 찬 상자, 크게 쓰려면 배율. 9장: 한글 글꼴은 나중에 | 처음 글꼴은 그대로 `'basic'`. 더해서 내장 한글 글꼴 `'galmuri'`(갈무리11, OFL)와 프로젝트의 글꼴 파일(TTF·OTF)을 `setFont(name [, size])`로 고르고, `setFontSize`(내장 글꼴은 제 크기의 배수), `setLineSpacing` | 2026-12-05, 사용자: "pixel.Text 클래스에 한글출력이 가능하게 하고 폰트종류, 폰트크기, 줄간격을 조절하는 메서드를 추가해줘". 이름은 luasopia의 `setFont`·`setFontSize`를 따랐다. 내장 글꼴의 선택(갈무리11)과 크기 규칙은 Claude가 골랐다([discussion/pixel-글꼴.md](../discussion/pixel-글꼴.md)) |
| 6장: `px.clip` 없앰, 스크롤은 `px.Group` | 그룹마다의 클립 `g.setClip(w, h [, dx, dy])`·`removeClip()`. 화면 전체의 클립과 카메라는 여전히 없다 | 2026-12-05, 사용자: "클리핑(Group 영역 자르기)를 구현해줘". 꼴은 `setHitBox`를 따랐다([discussion/pixel-그룹-클립.md](../discussion/pixel-그룹-클립.md)) |
| 7장: 나중에 마우스·터치 | 키보드·마우스·터치를 프레임마다 읽는 함수(`keyDown` …, `mouseX` …, `touches`). 객체 누르기는 클래스의 메서드 `onTap(e)`(누르는 순간)과 `onTouch(e)`(`'begin'`·`'move'`·`'end'`·`'cancel'`, 누른 객체가 잡고 `e.inside`로 밖을 안다). 위의 하나만 받고 메서드 없는 것은 막지 않으며 그룹도 받는다 | 2026-12-03, 사용자: 입력만 먼저. 2026-12-05 객체 누르기: 계획을 agy가 검토하고 사용자가 제안대로 정함([discussion/pixel-객체-누르기.md](../discussion/pixel-객체-누르기.md)) |
| 3장: 둘을 한 번에 바꾸는 것은 없다 | `setXY(x, y)`와 `setScale(s)`만 둔다(`shift`에 `scale` 키도). `set({…})`, `getXY`, `getScale`, `setScale(sx, sy)`는 없다 | 2026-12-02 `set({…})`는 두지 않기로, 2026-12-03 사용자가 `setXY`·`setScale`을 넣기로 |
| (없음) | `px.Scene`을 상속한 클래스와 `px.goto(SceneClass [, effect [, secs]])`(luasopia의 씬, 효과 다섯). 씬 파일 주소 대신 클래스, 씬의 `update(dt)` | 2026-12-03, 사용자: luasopia의 scene 기능을 구현하기로 |
| 객체의 `(x, y)`는 가운데 | 기준점 `anchorX`·`anchorY`(처음에는 가운데, `setAnchor(ax, ay)`). 객체 자기 좌표의 `(0, 0)`도 기준점. Group에는 없다 | 2026-12-03, 사용자: luasopia의 기준점을 넣기로, Codex·agy 검토, `setAnchor`는 사용자가 넣기로 정함([pixel-기준점-anchor.md](../discussion/pixel-기준점-anchor.md)) |
| (없음) | 화면 층 `bg`·`scene`·`ui`와 `setLayer(name)`·`getLayer()` | 2026-12-03, 사용자: bg-scene-ui 셋으로 정하고 Codex·agy 검토를 받아 진행 |
| (없음) | 겉모양 효과 `wave(dict [, loops])`(luasopia의 `waveX` … 7개를 하나로), `flash(color, secs [, count])`, `blink(secs [, count])`. 값은 바꾸지 않고 그리는 모양만 바꾼다 | 2026-12-03, 사용자: 7개를 `wave` 하나로 합치고 `flash`를 넣기로, 설계안을 Codex·agy 검토를 받아 진행 |
| 7장: 나중에 스프라이트 시트와 애니메이션(`px.Image('hero.png', 16, 16)`과 `setFrame(n)`) | luasopia를 따른 `px.ImageSheet(path, fw, fh [, count])`, `px.Sprite(sheet)`(`play(seq [, loops])`, 초 단위, 프레임 번호 0부터, `loops` 기본 1), `px.ImageRegion(path, x, y, w, h)`, `px.Image(sheet, n)`. 그림은 경로마다 한 번 읽는다. PNG 한도 2048점, 상수 `px.INF` | 2026-12-03, 사용자: luasopia의 ImageRegion과 Sprite를 넣기로. 계획을 Codex·agy 검토를 받아 고친 뒤, 크기 2048·`Image(sheet, n)`·`px.INF`를 정함([discussion/pixel-스프라이트-계획.md](../discussion/pixel-스프라이트-계획.md)) |
| 7장: 나중에 부딪힘 검사 | 겹침 검사 `hits`·`hitsPoint`, 판정 모양 `setHitBox`·`setHitCircle`, 이름표 `setTag`, 물리 몸 `setBody(kind [, opts])`(Box2D v3.2.0)와 사건 `onHit`·`onLeave`, `px.setGravity`. Solar2D의 `physics.addBody`를 객체의 메서드 하나로 줄이고, 충돌 사건을 객체마다의 함수 둘로 | 2026-12-04, 사용자: 충돌판정을 포함한 물리엔진을 Solar2D를 참고해 필수만, 더 간단하게. 설계를 Codex·agy가 견주고 사용자가 엔진 A(Box2D)로 정함([discussion/pixel-물리엔진.md](../discussion/pixel-물리엔진.md)). 쓰는 법은 [pixel물리명세.md](pixel물리명세.md) |
| 도형은 `Circle`, `Rect`뿐 | 도형의 부모 `px.Shape(points [, color])`와 `Polygon`·`Star`·`Heart`·`RoundRect`·`Arrow`. 꼭짓점은 중첩 리스트, 처음 기준점은 상자의 가운데. luasopia의 `Polygon`의 꼭짓점 수와 `Star`의 `setPoints(n)`은 `setSides`·`setSpikes`로 | 2026-12-03, 사용자: 모두 C에, 중첩 리스트, 상자의 가운데, 다섯 모두로 정함 |
| (없음) | 위젯 라이브러리 `lib/ui`(`Panel`, `Button`, `Menu`, `Bar`, `Dialog`, `Shade`, `label`, `setTheme`): 호스트의 기능이 아니라 `px.Group`을 상속한 Sofia 클래스이고, 프로젝트마다 `lib/ui` 폴더를 복사해 쓴다. 호스트는 그대로다 | 2026-12-05, 사용자: agy의 위젯 조사를 검토하고 방향을 제시해 달라고 한 뒤 "진행해줘". 위치·알림 방식·기준점·기본 스킨은 Claude가 추천한 쪽(복사하는 라이브러리, 함수 인자, 가운데, 도형). 설계는 [discussion/pixel-위젯.md](../discussion/pixel-위젯.md) |

### 10.14 아직 하지 않은 것

- 스프라이트: `tint`, 프레임마다 다른 시간, 거꾸로·왕복 재생, 시트의 여백·간격, 그림을 다시 읽는 함수
- 객체 누르기: 빈 곳(화면 전체)의 누르기, 끄고 켜기, 상속 없이 쓰는 꼴, 올려놓기(hover), 오른쪽 버튼, 길게·두 번 누르기, 끌어 놓을 곳, 두 손가락 확대
- 도형: 선(`Line`), 테두리를 바깥이나 가운데에 긋기, 꼭짓점을 판정과 몸의 모양으로 쓰기
- 입력: 글자 입력(IME), 기호 키, 왼쪽·오른쪽 보조 키 구분, 커서 숨기기, 가로 휠
- 물리: 힘·충격(`push`), 관절, 광선 검사, 영역 묻기, 타일 격자의 정적 몸, 몸마다 밀도, 사건의 닿은 점과 세기, 세계마다 중력
- 씬: 버리기, 처음 씬으로 돌아가기, 전환 중 입력 막기(객체 누르기는 막는다), 다른 효과
- 클립: 둥근 클립이나 그림으로 가리기(마스크), 씬·층의 클립, `getClip`, 클립을 보는 `hits`·`hitsPoint`
- 실행 중에 바탕색 바꾸기(`px.setBackground`, 넣는다면 전역 하나)
- 후보: `onRemove()`, `stopUpdate()`·`resumeUpdate()`, `getParent()`, `isRemoved()`, `addTo(group)`
- 타이머: 끝날 때 부르는 함수, `isPaused()`·`isRemoved()`
- 겉모양 효과: 번쩍임의 세기, `setTint`, `wave`의 `phase`와 키마다 다른 주기, `pauseWave`, `flash`·`blink`의 `onEnd`
- 소리: `pause`·`resume`, 높낮이·좌우, 전체 크기, OGG
- 글자: 모든 `Text`의 처음 글꼴(`Text.setDefaultFont`), 줄마다 가운데·오른쪽 맞추기, 한자, 내장 글꼴 더, 커닝, 글자마다 다른 색, 테두리·그림자, 글자에서 줄 바꾸기
- 위젯(`lib/ui`): 토글, 슬라이더, 스크롤 목록, 인벤토리 칸, 가상 조이스틱, 가로 메뉴와 격자 포커스, 키 되풀이, 대화 상자의 얼굴 그림과 이름표. 호스트로 올릴 후보(써 보고 필요할 때만): 앞의 n자만 보이는 글자, 한 점을 누르면 받을 객체 묻기(hover)
- 저장 데이터, 2인용 버튼, 웹 내보내기, 화면 안 편집기
- GPU 합성, 모바일(Android, iOS) 빌드: 원칙은 [discussion/pixel-GPU와-모바일-포팅.md](../discussion/pixel-GPU와-모바일-포팅.md)(첫 모바일 버전은 지금의 CPU 합성으로, GPU는 실기기 측정 뒤 CPU와 바이트가 같은 선택적 합성기로만)
