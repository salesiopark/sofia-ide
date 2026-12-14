# Sofia Pixel 모듈 사용법

작은 등대의 불빛을 그리는 데서 시작해, 마지막에는 크레인을 움직여 구슬을 바구니에 넣는 게임을 만든다. 도형과 글자로 게임을 완성할 수 있고, PNG와 소리를 쓰는 실습에는 저장소에 있는 파일을 사용한다. `let`, `func`, `class`가 낯설다면 [Sofia 기초 문법 튜토리얼](../../../sofia-script/tutorial/sofia문법.md)의 해당 예제를 먼저 실행해 보자.

## 실습 준비

`Sofia` 아래에 `픽셀연습` 폴더를 만들고, 그 안에 UTF-8로 `config.sf`와 `main.sf`를 저장한다. **아래 설정은 한 번만 작성한다. 번호가 붙은 각 예제는 독립된 프로그램이므로 매번 `main.sf`의 전체 내용을 교체한다.**

**config.sf**

```sofia
const HOST = 'pixel'
const WIDTH = 320
const HEIGHT = 200
const SCALE = 3
const FPS = 60
const BACKGROUND = '#142037'
```

`WIDTH`와 `HEIGHT`는 게임 안에서 쓰는 해상도다. `SCALE`은 처음 뜨는 창의 배율이므로, 창을 세 배 키워도 게임의 오른쪽 끝 좌표는 319다. 예제의 `import pixel as px`는 호스트 모듈을 `px`라는 이름으로 쓰겠다는 뜻이다.

**실행.** Sofia IDE에서 `픽셀연습/main.sf`를 열고 F5를 누른다. 터미널에서는 `Sofia` 폴더에서 다음 명령을 실행한다. 소스 체크아웃에 `sofia-host/hosts/pixel/build/pixel.exe`가 아직 없다면 먼저 `python sofia-host/hosts/pixel/build.py`로 빌드한다. 창은 Esc로 닫는다. [IDE 사용법](../ide/IDE.md) · [Pixel 호스트 빌드와 실행](../../README.md)

```powershell
python sofia-host/hosts/pixel/pixel.py 픽셀연습/main.sf
```

## 1. 도형 세 개로 등대 그리기

화면의 왼쪽 위가 `(0, 0)`이고 오른쪽으로 갈수록 `x`, 아래로 갈수록 `y`가 커진다. 도형을 만들면 기본 기준점인 가운데가 화면 중앙에 놓인다. `setXY(x, y)`로 원하는 위치에 옮긴다.

```sofia
import pixel as px

px.Rect(320, 40, '#315879').setXY(160, 180)
px.Rect(16, 48, '#f2e7cb').setXY(80, 136)
px.Circle(8, '#ffcf5b').setXY(80, 108)
px.Text('등대', '#ffffff').setFont('galmuri').setXY(80, 82)
```

**확인** · 화면 아래에 바다가, 그 위에 흰 기둥과 노란 불빛이 보인다. 원의 `x`만 100으로 바꿔 어느 방향으로 움직이는지 확인한다. 객체는 한 번 만들면 다음 프레임에도 남는다. 색은 `'#rrggbb'`로 적는다.

## 2. 기준점으로 체력 막대 만들기

왼쪽 끝이 고정된 막대에는 `setAnchor(0, 0.5)`가 어울린다. 기준점은 너비·높이에 대한 비율이다. `(0, 0)`은 왼쪽 위, `(0.5, 0.5)`는 가운데다.

```sofia
import pixel as px

let hp = 3
const MAX_HP = 5
px.Rect(100, 10, '#414b61').setAnchor(0, 0.5).setXY(16, 28)
let fill = px.Rect(100, 10, '#69d391').setAnchor(0, 0.5).setXY(16, 28)
fill.setScaleX(hp / MAX_HP)
px.Text('HP {hp}/{MAX_HP}').setAnchor(0, 0).setXY(16, 8)
```

**확인** · 초록 막대는 회색 막대와 같은 위치에서 시작해 60점만 채운다. `hp`를 1로 바꾸면 왼쪽 끝은 그대로이고 길이가 20점이 된다.

## 3. 작은 도트 그림에 점 찍기

`DotMap`은 행별 리스트로 만든다. 색이 있는 칸은 불투명한 점이고 `nil`은 투명하다. `.point(x, y, 색)`의 좌표는 그림 안에서 센다.

```sofia
import pixel as px

const Y = '#ffce55'
let gem = px.DotMap({
    {nil, Y, nil},
    {Y,   Y, Y},
    {nil, Y, nil},
}).setScale(8)
gem.point(1, 1, '#ffffff')
```

**확인** · 화면 가운데에 흰 중심이 있는 노란 마름모가 나타난다. `gem.point(1, 1, nil)`로 바꾸면 가운데로 배경이 보인다. 직접 찍어 고칠 그림은 `DotMap`으로, 완성된 그림 파일은 8절의 `Image`로 불러올 수 있다.

## 4. 프레임 시간과 키 입력으로 움직이기

`px.run(update)`는 호스트가 매 프레임 호출할 함수를 등록한다. `dt`의 단위는 초다. 초당 90점으로 움직이려면 이번 프레임의 이동량을 `90 * dt`로 계산한다.

```sofia
import pixel as px
import config (WIDTH)

let ship = px.Rect(20, 10, '#83c9ef').setXY(160, 100)
func update(dt)
    let direction = 0
    if px.down('left') then direction -= 1 end
    if px.down('right') then direction += 1 end
    let x = ship.getX() + direction * 90 * dt
    ship.setX(math.clamp(x, 10, WIDTH - 10))
    if px.keyPressed('space') then ship.flash('#ffffff', 0.15) end
end
px.run(update)
```

**조작** · 방향키를 누르고 있으면 움직이고, 스페이스를 누르는 순간 한 번 번쩍인다. `px.down('right')`는 방향키나 게임패드에 대응하는 논리 버튼의 현재 상태이고, `px.keyPressed('space')`는 실제 키의 누름 순간이다. 배의 반너비 10점까지 고려해 화면 밖으로 나가지 않게 했다.

## 5. 객체를 직접 누르고 끌기

점수 단추와 드래그 조각을 만들어 보자. `onTap`은 누르는 순간 한 번 호출된다. `onTouch`는 같은 누름의 시작·이동·끝·취소를 전달한다. 메서드를 정의한 객체가 이벤트를 받으므로 좌표로 단추를 직접 찾을 필요가 없다.

```sofia
import pixel as px

let score = 0
let label = px.Text('0').setXY(82, 65).setScale(2)
class Button(px.Rect)
    func onTap(e)
        score += 1
        label.setText('{score}')
        self.flash('#ffffff', 0.1)
    end
end
class Chip(px.Circle)
    func onTouch(e)
        if e.phase == 'begin' then self.toFront() end
        if e.phase == 'move' then
            self.setXY(self.getX() + e.dx, self.getY() + e.dy)
        end
    end
end
Button(60, 28, '#5689d0').setXY(82, 100)
Chip(12, '#f49c67').setXY(220, 100)
```

**조작** · 왼쪽 파란 단추를 세 번 누르면 3이 된다. 오른쪽 주황 조각은 누른 채 끌면 따라온다. 손을 떼는 순간에만 동작하는 단추는 `onTouch`에서 `e.phase == 'end' and e.inside`를 검사한다. [눌림·취소·여러 손가락 예제](../../examples/pixel-ex/36-touch-lab/main.sf)

## 6. 여러 도형을 한 그룹으로 움직이기

표지판과 불빛을 그룹으로 묶으면 부모 하나를 움직여 둘을 함께 옮길 수 있다. `group.add()`는 자식의 위치를 그룹 안의 `(0, 0)`으로 옮긴다. 두 자식 사이의 간격은 그룹에 넣은 다음 정한다.

```sofia
import pixel as px

let sign = px.Group().setXY(80, 105)
let plate = px.Rect(42, 18, '#506782')
let light = px.Circle(5, '#ffcf5b')
sign.add(plate, light)
light.setX(12)
sign.shift({{time = 1, x = 240}, {time = 1, x = 80}}, px.INF)
px.Text('STATION').setXY(160, 42).setLayer('ui')
```

**확인** · 표지판은 2초 주기로 왕복하고 불빛은 판 중심에서 오른쪽 12점에 붙어 있다. 고정된 글자는 `ui` 층에 있다. 그룹이 보여 줄 영역까지 제한하려면 `sign.setClip(폭, 높이)`를 쓸 수 있다. [그룹 클립 예제](../../examples/pixel-ex/37-clip-lab/main.sf)

## 7. 타이머로 신호탄 세 발 쏘기

`px.Timer(간격, 함수, 횟수)`는 지정한 초마다 함수를 부른다. 함수가 받는 `n`은 1부터 시작하는 호출 횟수다. 속도가 일정한 움직임은 객체에 초당 변화량을 지정할 수 있다.

```sofia
import pixel as px

let label = px.Text('READY').setXY(160, 26)
px.Timer(0.5, func(n)
    label.setText('SHOT {n}')
    let spark = px.Circle(4, '#ffad60').setXY(100 + n * 30, 150)
    spark.setDy(-80).removeAfter(0.8)
end, 3)
```

**확인** · 0.5초, 1초, 1.5초에 신호탄이 한 발씩 나오고 각 탄은 생긴 뒤 0.8초 후 사라진다. 글자는 `SHOT 3`에 머문다. 특정 객체가 사라질 때 함께 끝낼 타이머라면 `객체.addTimer(…)`를 쓴다.

## 8. PNG 한 장에서 정지 그림과 애니메이션 꺼내기

저장소의 [critter.png](../../examples/pixel-ex/24-sprites/critter.png)를 `픽셀연습/critter.png`에 복사한다. 이 파일에는 16×16 프레임 8개가 들어 있다. 경로는 프로젝트 폴더를 기준으로 쓴다.

```sofia
import pixel as px

let sheet = px.ImageSheet('critter.png', 16, 16)
px.Image(sheet, 0).setXY(100, 100).setScale(3)
let walker = px.Sprite(sheet).setXY(220, 100).setScale(3)
walker.play({time = 0.6, frames = {0, 1, 2, 3}}, px.INF)
```

**확인** · 왼쪽 캐릭터는 첫 프레임에 멈추고 오른쪽은 네 프레임을 0.6초마다 한 바퀴 돈다. 프레임 번호는 0부터다. `play`는 재생을 시작할 때 한 번 호출한다. 통째로 띄울 때는 `px.Image('critter.png')`, 사각형 일부만 잘라 쓸 때는 `px.ImageRegion('critter.png', x, y, w, h)`를 사용한다.

## 9. 스페이스로 효과음 울리기

[catch.wav](../../examples/pixel-ex/16-scenes/catch.wav)를 `픽셀연습/catch.wav`에 복사한다. 소리 객체는 시작할 때 만들어 두고, 입력을 받을 때 재생한다.

```sofia
import pixel as px

let bell = px.Sound('catch.wav')
bell.setVolume(0.5)
let label = px.Text('SPACE').setScale(2)
func update(dt)
    if px.keyPressed('space') then
        bell.play()
        label.flash('#ffcf5b', 0.2)
    end
end
px.run(update)
```

**조작** · 스페이스를 누를 때마다 효과음과 글자의 번쩍임이 함께 시작한다. 배경 음악을 반복할 때는 `play(true)`, 멈출 때는 그 소리 객체의 `stop()`을 사용한다.

## 10. 물리 몸을 붙여 공 튀기기

`hits(other)`는 두 객체가 겹쳤는지 알아보는 검사다. 공이 스스로 떨어지고 바닥에서 튀려면 중력과 물리 몸을 설정한다. `static`은 고정된 바닥, `dynamic`은 중력과 충돌에 반응하는 공에 쓴다.

```sofia
import pixel as px

px.setGravity(0, 520)
px.Rect(240, 12, '#72829c').setXY(160, 172).setTag('floor').setBody('static')
let label = px.Text('DROP').setXY(160, 20)
let ball = px.Circle(9, '#ffd166').setXY(160, 48)
ball.setBody('dynamic', {bounce = 0.75, onHit = func(me, other, nx, ny)
    if other.getTag() == 'floor' then label.setText('BOUNCE') end
end})
```

**확인** · 공이 바닥에 닿으면 글자가 `BOUNCE`로 바뀌고 공이 튄다. 중력의 두 번째 값은 아래 방향 가속도(점/초²)다. 움직이는 승강대에는 `kinematic`, 통과를 허용하면서 접촉만 감지하는 영역에는 `sensor = true`가 어울린다. 충돌시킬 몸은 같은 물리 세계(같은 그룹·씬 등의 소속)에 둔다. [물리 예제](../../examples/pixel-ex/29-physics/main.sf)

## 11. 제목 화면에서 플레이 화면으로 넘어가기

`px.Scene`을 상속하고 `init`에서 그 화면에 필요한 객체를 만든다. 제목과 플레이 화면에 같은 키를 서로 다르게 연결할 수 있다.

```sofia
import pixel as px

class Play(px.Scene)
    func init()
        super.init()
        px.Text('PLAY').setScale(3)
        px.Circle(5, '#ffcf5b').setXY(160, 130)
    end
end
class Title(px.Scene)
    func init()
        super.init()
        px.Text('PRESS SPACE').setScale(2)
    end
    func update(dt)
        if px.keyPressed('space') then px.goto(Play, 'fade') end
    end
end
px.goto(Title)
```

**조작** · 처음에는 `PRESS SPACE`가 보이고 스페이스를 누르면 `PLAY`와 노란 점이 있는 화면으로 전환된다. 여러 화면에서 계속 보여 줄 점수판은 `setLayer('ui')`로 옮긴다. [씬 전환과 수명 예제](../../examples/pixel-ex/16-scenes/main.sf)

## 12. 미니 게임 · 구슬 배송

방향키로 파란 크레인을 움직이고 **스페이스 또는 크레인 클릭**으로 구슬을 떨어뜨린다. 초록 바구니가 구슬을 받으면 다음 자리로 이동한다. 다섯 발 안에 세 번 배달하면 성공이다. 외부 자원 파일은 필요 없다.

```sofia
import pixel as px
import config (WIDTH, HEIGHT)

const STOPS = {160, 216, 104}
let delivered = 0
let shots = 0
let marble = nil
let finished = false
px.setGravity(0, 540)
let hud = px.Text('').setAnchor(0, 0).setXY(8, 8).setLayer('ui')
let basket = px.Rect(32, 8, '#69d391').setXY(STOPS[0], 170)
basket.setTag('basket').setBody('static', {sensor = true})

func showScore()
    hud.setText('DELIVERY {delivered}/3   SHOTS {shots}/5')
end

func finishDrop(caught)
    marble.remove()
    marble = nil
    if caught then delivered += 1 end
    showScore()
    if delivered == len(STOPS) or shots == 5 then
        finished = true
        let result = if delivered == len(STOPS) then 'CLEAR' else 'TRY AGAIN'
        hud.setText('{result} - R: RESTART')
        print(result)
    elseif caught then
        basket.setX(STOPS[delivered])
    end
end

func drop(x)
    if finished or marble ~= nil then return end
    shots += 1
    showScore()
    marble = px.Circle(5, '#ffd166').setXY(x, 55)
    marble.setBody('dynamic', {onHit = func(me, other, nx, ny)
        if other.getTag() == 'basket' then finishDrop(true) end
    end})
end

class Crane(px.Rect)
    func onTap(e)
        drop(self.getX())
    end
end
let crane = Crane(38, 12, '#72a7ff').setXY(160, 40)
showScore()

func update(dt)
    if finished then
        if px.keyPressed('r') then
            delivered = 0
            shots = 0
            finished = false
            basket.setX(STOPS[0])
            crane.setX(160)
            showScore()
        end
        return
    end
    let dir = 0
    if px.down('left') then dir -= 1 end
    if px.down('right') then dir += 1 end
    crane.setX(math.clamp(crane.getX() + dir * 120 * dt, 19, WIDTH - 19))
    if px.keyPressed('space') then drop(crane.getX()) end
    if marble ~= nil and marble.getY() > HEIGHT + 5 then finishDrop(false) end
end
px.run(update)
```

**첫 배달** · 시작할 때 크레인과 바구니는 같은 x좌표에 있다. 이동 없이 스페이스를 누르면 점수가 1이 되고 바구니가 오른쪽으로 간다. 다음 구슬은 앞 구슬이 사라진 뒤에만 쏠 수 있다. 마지막 결과가 나온 뒤 R을 눌러 첫 배치로 돌아간다.

**바꿔 보기** · 바구니의 너비 32를 16으로 줄이면 더 정확히 조준해야 한다. `STOPS`의 세 좌표를 바꾸면 배달 경로가 바뀐다. 중력을 절반으로 줄이고 크레인의 이동 속도는 그대로 둔 뒤, 구슬이 떨어지는 동안 크레인을 얼마나 멀리 움직일 수 있는지 비교해 보자.

## 화면을 파일로 확인하기

미니 게임의 첫 배달은 창 없이도 재현할 수 있다. `Sofia` 폴더에서 다음 명령을 실행하면 첫 프레임에 파란 크레인을 클릭하고, 90번째 프레임의 화면을 PNG로 저장한다. 그림에서 `DELIVERY 1/3   SHOTS 1/5`와 오른쪽으로 옮겨진 바구니를 확인한다.

```powershell
python sofia-host/hosts/pixel/pixel.py --headless --frames 90 --mouse "160:40+click" --shot 픽셀연습/첫배달.png 픽셀연습/main.sf
```

| 막혔을 때 | 확인할 것 |
|---|---|
| `pixel` 모듈을 찾지 못한다 | IDE에서 `main.sf`를 열고 첫 줄의 `import pixel as px`와 설정의 `HOST`를 확인한다. 명령줄 실행기는 `sofia-host/hosts/pixel/pixel.py`다. |
| 한글이 제대로 보이지 않는다 | 한글 `Text`에 `.setFont('galmuri')`를 적용한다. |
| PNG나 WAV를 열지 못한다 | 실습의 `main.sf` 옆에 실제 파일을 복사했는지, 이름과 대소문자가 일치하는지 확인한다. |
| 같은 그림이 프레임마다 늘어난다 | 객체 생성은 초기화 때 하고, `update` 안에서는 기존 객체의 위치와 글자를 갱신한다. 발사체처럼 계속 만드는 객체는 사라질 조건도 둔다. |
| 물리 몸이 예상 위치와 다르다 | 게임 창에서 백틱 키로 상태 표시를 켜고 몸의 윤곽, 기준점, 소속 그룹을 확인한다. |

다음 실습으로는 [기준점](../../examples/pixel-ex/27-anchor/main.sf), [한글과 글꼴](../../examples/pixel-ex/38-text-lab/main.sf), [버튼·메뉴·대화 상자](../../examples/pixel-ex/39-ui-kit/lib/ui/README.md)를 추천한다. 함수의 전체 인자와 프레임 처리 순서는 [Pixel 호스트 규격](../../규격.md)에서 찾을 수 있다.
