# lib/ui: pixel 게임의 위젯

pixel 호스트에서 메뉴, 버튼, 막대, 대화 상자, 창을 만드는 Sofia 라이브러리다(첫 판, 2026-12-05). 호스트의 기능이 아니라 `.sf` 파일 하나와 소리 두 개다. 예제는 [39-ui-kit](../../examples/pixel-ex/39-ui-kit/main.sf), 설계 기록은 [discussion/pixel-위젯.md](../../discussion/pixel-위젯.md)에 있다.

## 설치

이 `ui` 폴더를 프로젝트의 `lib/` 아래에 통째로 복사한다.

```
내-게임/
  config.sf
  main.sf
  lib/ui/main.sf, click.wav, blip.wav
```

```lua
import pixel as px
import lib.ui as ui

let hp = ui.Bar(120, 8).setXY(80, 20)
let dialog = ui.Dialog(300, 70).setXY(160, 200)
let menu = ui.Menu({
    ui.Button('이야기', func() dialog.say({'안녕하세요.', '두 번째 쪽입니다.'}) end),
    ui.Button('맞기', func() hp.setValue(hp.getValue() - 0.2) end),
}).setXY(160, 100)
```

라이브러리를 고쳐 쓰고 싶으면 복사한 `lib/ui/main.sf`를 고치면 된다. 프로젝트마다 제 사본을 가진다.

## 규칙

- **위젯은 `px.Group`이다**(`Shade`만 `px.Rect`). 그래서 `setXY`, `setLayer`, `hide`, `setAlpha`, `shift`, `wave`, `flash`, `addTimer`, `remove`가 그대로 된다.
- **(0, 0)은 위젯의 가운데다**(`px.Rect`처럼). 크기는 `getWidth()`, `getHeight()`로 묻는다. 창(`Panel`)에 넣은 것도 창의 가운데가 (0, 0)이다.
- **`add` 뒤에 자리를 정한다.** pixel의 `Group.add`는 자식을 그룹의 (0, 0)으로 옮기므로 `win.add(menu)` 다음에 `menu.setY(12)`처럼 쓴다.
- **눌렸음은 함수로 받는다.** `ui.Button('시작', func() px.goto(Game) end)`. 대화 상자가 닫힌 것은 `say(pages, onDone)`의 `onDone`으로 받는다.
- **테마는 위젯을 만들 때 읽는다.** `ui.setTheme`을 부른 뒤에 만드는 위젯부터 바뀐다. 화면 전체를 바꾸려면 다시 만든다(예제 39의 `switchTheme`).
- **키는 한 위젯만 받는다.** 위·아래와 A·Start는 지금 보이는 장면에 있는 것 가운데 가장 나중에 만들었거나 `activate()`한 메뉴, 또는 열린 대화 상자가 받는다. 그것이 빠지거나(`remove()`, 대화 상자가 닫힘) 다른 장면(`px.goto`)으로 가면 보이는 장면의 앞의 것이 다시 받는다. 주인이 바뀐 프레임에는 아무도 키를 받지 않으므로, 메뉴의 A로 대화 상자를 열 때 같은 누름이 대화 상자의 첫 쪽을 넘기지 않는다.
- **창과 가림막은 누름을 막는다.** `Panel`과 `Shade` 위를 눌러도 그 아래의 것은 눌리지 않는다. pixel의 규칙대로 숨긴 것과 `alpha`가 0인 것은 누름을 받지 않는다(`ui.Shade(0)`은 아무것도 막지 않는다).
- 마우스와 손가락은 키 주인과 상관없이 보이는 위젯을 누른다.

## 테마

| 함수 | 하는 일 |
|---|---|
| `ui.setTheme(t)` | `t`에 있는 키만 바꾼다. 모르는 키나 맞지 않는 스킨이면 아무것도 바꾸지 않고 오류를 낸다 |
| `ui.theme(key)` | 테마의 값 하나(게임이 위젯과 같은 색을 쓸 때: `ui.label('멈춤', ui.theme('focus'))`) |
| `ui.label(s [, color])` | 테마의 글꼴과 글자색으로 쓴 `px.Text` |

| 키 | 처음 값 | 뜻 |
|---|---|---|
| `font`, `fontSize` | `'galmuri'`, `false` | 위젯 글자의 글꼴과 크기(`false`: 그 글꼴의 제 크기). 한글은 `galmuri`로 쓴다 |
| `text`, `textDim` | `'#f4f1e8'`, `'#8a90a8'` | 글자색, 끈 버튼의 글자색 |
| `panel`, `panelLine` | `'#1f2647'`, `'#aab4e0'` | 창과 대화 상자의 바탕과 테두리(스킨이 없을 때) |
| `button`, `buttonLine`, `shadow` | `'#3d55b0'`, `'#9fb2ff'`, `'#0b0e24'` | 버튼의 바탕, 테두리, 아래 그림자(스킨이 없을 때) |
| `focus` | `'#ffd84a'` | 고른 버튼의 테두리, 메뉴의 커서, 대화 상자의 ▼ |
| `barBack`, `barTrail` | `'#141833'`, `'#ffffff'` | 막대의 바탕, 줄어든 값의 잔상 |
| `panelSkin`, `buttonSkin` | `false` | 9-slice 그림 `{path = 'frame.png', edge = 4}`. `false`면 도형으로 그린다 |
| `clickSound`, `blipSound`, `volume` | 이 폴더의 `click.wav`, `blip.wav`, `0.4` | 버튼을 누를 때, 대화 상자가 쓸 때(두 글자마다)의 소리. `false`면 소리 없음 |
| `typeSpeed` | `0.03` | 대화 상자가 한 글자를 쓰는 초 |
| `lineSpacing`, `padding` | `2`, `8` | 대화 상자의 줄 간격, 위젯 안의 여백(점) |

**스킨(9-slice).** `edge`점의 네 모서리는 그대로 두고, 변은 한 방향으로, 가운데는 두 방향으로 늘인다. `edge`는 1 이상의 정수이고 그림의 가로·세로에 가운데가 1점 이상 남아야 한다(12×12 그림이면 5까지). 위젯은 `2 × edge`보다 작게 만들지 않는다. 그림 테마의 버튼에는 아래 그림자가 없다(그림이 직접 그린다). 경로는 `px.Image`처럼 `main.sf`의 폴더가 기준이고, 라이브러리 안의 파일은 `here(...)`로 가리킨다.

## 위젯

### `ui.Panel(w, h)`

바탕만 있는 창. 안의 것은 `panel.add(...)`로 넣는다. 누름을 막는다.
`getWidth()`, `getHeight()`.

### `ui.Button(text [, onPress [, w]])`

누르고 **안에서 떼면** `onPress()`를 부르고 `clickSound`를 낸다. 밖으로 끌고 가서 떼면 부르지 않는다. 누르는 동안 2점 내려간다. `w`를 주지 않으면 글에 맞춘 너비(40점 이상), 높이는 글꼴의 줄 높이 + `padding` + 그림자 2점이다.

| 메서드 | |
|---|---|
| `setText(s)`, `getText()` | 글을 바꾸면 너비도 다시 맞춘다(`w`를 주지 않았을 때) |
| `setWidth(w)`, `getWidth()`, `getHeight()` | |
| `setEnabled(b)`, `isEnabled()` | 끈 버튼은 흐리게 보이고 눌리지 않으며, 메뉴의 커서가 건너뛴다 |
| `setSelected(b)`, `isSelected()` | 고른 테두리(`focus` 색). 메뉴가 쓴다 |
| `press()` | 키로 누르기: 0.1초 눌린 모양을 보이고 `onPress()`를 부른다 |
| `isPressed()` | 마우스나 손가락이 잡고 있는가(키로 누른 것은 아니다) |

### `ui.Menu(buttons [, gap])`

버튼을 위에서 아래로 `gap`(처음 값 6)점 간격, 가장 넓은 버튼의 너비로 놓고, 고른 버튼의 왼쪽에 커서(▶)를 둔다. 처음에는 첫 켜진 버튼을 고르고, 만들면 키를 받는다.

- 키: 위·아래로 고른다(끈 버튼은 건너뛰고 끝에서 처음으로 돈다). A나 Start로 고른 버튼을 `press()`한다.
- 마우스나 손가락으로 버튼을 잡으면 그 버튼을 고른다.
- `select(i)`, `getSelected()`(0부터), `activate()`(이 메뉴가 다시 키를 받게 한다), `getWidth()`, `getHeight()`.

팝업 메뉴를 닫을 때 `remove()`하면 키는 저절로 앞의 메뉴로 돌아간다. 숨기기만 하면 돌아가지 않으므로 앞의 메뉴에 `activate()`를 부른다.

### `ui.Bar(w, h [, color])`

0~1의 값을 보이는 막대(처음 값 1, 색 `'#e04848'`). 값이 줄면 흰 잔상이 0.3초 기다렸다가 초당 1.5씩 따라 줄어 맞은 양이 보인다. 늘면 바로 늘어난다.
`setValue(v)`(0~1로 자른다), `getValue()`, `setColor(c)`, `getWidth()`, `getHeight()`.

### `ui.Dialog(w, h)`

아래에 두는 대화 상자. 처음에는 숨어 있다.

- `say(pages [, onDone])`: 글 하나나 글의 리스트를 받아 열고 키를 가져간다. 글은 상자의 너비에서 **미리** 줄을 바꾸고(`Text.setWidth`와 같은 규칙: 들어가는 마지막 빈칸에서, 빈칸이 없는 긴 낱말은 글자에서, `\n`은 새 줄), 상자에 들어가는 줄 수씩 쪽으로 나눈 다음 한 글자씩 쓴다. 미리 바꾸므로 써 나가는 동안 낱말이 다음 줄로 튀지 않는다.
- 누르거나 A·Start: 쓰는 중이면 그 쪽을 다 보이고, 다 보였으면(▼가 깜박인다) 다음 쪽으로 간다. 마지막 쪽 뒤에 닫고 키를 돌려준 다음 `onDone()`을 부른다.
- `next()`(누른 것과 같다), `isOpen()`, `getWidth()`, `getHeight()`.

### `ui.Shade([alpha])`

화면 전체를 덮는 반투명한 검정(처음 값 0.6). 그 아래의 것은 눌리지 않는다. 팝업의 창 앞에 만든다.

```lua
func openPause()
    let shade = ui.Shade()
    let win = ui.Panel(200, 100).setXY(px.width() / 2, px.height() / 2)
    let menu = ui.Menu({ui.Button('계속하기', func()
        shade.remove()
        win.remove()                    -- 창의 메뉴가 빠지면 키는 앞의 메뉴로 돌아간다
    end)})
    win.add(menu)
end
```

## 오류

| 부른 것 | 메시지 |
|---|---|
| `ui.setTheme(3)` | `ui.setTheme takes a dict of theme keys (got num)` |
| `ui.setTheme({fnt = 'basic'})` | `ui.setTheme: unknown key 'fnt'` |
| `ui.setTheme({panelSkin = {path = 'skin.png'}})` | `ui.setTheme: panelSkin must be false or a dict with path and edge (the corner size)` |
| `ui.setTheme({buttonSkin = {path = 'skin.png', edge = 6}})`(12×12 그림) | `ui.setTheme: the edge of buttonSkin must be a whole number from 1 that leaves a middle in the 12 x 12 picture (got 6)` |
| `ui.theme('nope')` | `ui.theme: unknown key 'nope'` |

이 오류들은 부른 줄을 가리킨다. 그 밖의 잘못은 라이브러리 안에서 pixel이나 Sofia의 오류로 나므로 `lib/ui/main.sf`의 줄을 가리킨다. 예를 들어 `ui.Button(3)`은 `lib/ui/main.sf:64: argument 1 of Text.init must be a str (got num)`, 없는 스킨 그림은 `cannot read 'nope.png': no such file`이다.

## 첫 판에 없는 것

마우스를 올렸을 때의 모양(hover), 키를 누르고 있을 때의 되풀이, 가로 메뉴, 토글·슬라이더·스크롤 목록·인벤토리 칸·가상 조이스틱, 대화 상자의 얼굴 그림과 이름표. 다음 판의 후보는 설계 기록에 있다.
