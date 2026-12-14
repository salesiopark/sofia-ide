# Sofia Pixel 물리 튜토리얼

공 하나를 떨어뜨리는 장면에서 시작해, 마지막에는 움직이는 경사판으로 화물을 두 집하장에 나누어 보내는 게임을 만든다. 중간에 한 가지만 골라 실습해도 된다. **예제 1~22는 각각 완전한 `main.sf`**이며 그림·소리 파일이 필요 없다. Sofia의 변수와 함수가 낯설다면 [기초 문법](../../../sofia-script/tutorial/sofia문법.md), 화면 좌표와 객체 생성은 [Pixel 모듈 사용법](pixel모듈사용법.md)을 함께 보자.

| 단계 | 실습 | 다루는 질문 |
|---|---|---|
| [기초](#기초) | 1 가장 작은 장면, 2 다시 놓기, 3 반발, 4 마찰, 5 무중력과 감속, 6 겹침 판정, 7 클릭해서 쌓기 | 중력과 속도는 누가 적용할까? 미끄러짐과 튐은 무엇이 정할까? 그림 일부만 맞았다고 볼 수 있을까? |
| [게임 동작](#게임-동작) | 8 점프, 9 충돌 방향, 10 센서, 11 동전 줍기, 12 충돌 필터, 13 움직이는 발판, 14 돌아가는 날개 | 밟기·통과·줍기·탑승을 어떻게 구분할까? |
| [응용](#응용) | 15 볼록 다각형, 16 중력 반전, 17 카메라, 18 부력, 19 대량 강체, 20 대포 궤적 | 그림의 빗면으로 굴리고, 세계를 옮기고, 물속과 포물선을 만들려면? |
| [종합](#종합) | 21 벽돌깨기, 22 화물 분류 게임 | 입력·물리·점수·재시작을 한 게임으로 어떻게 연결할까? |

## 실습 준비

`Sofia` 아래에 `물리연습` 폴더를 만든다. 다음 내용을 **`물리연습/config.sf`**에 한 번만 저장한다. 그 옆에 `main.sf`를 만들고, 실습할 때마다 해당 예제의 코드로 그 파일 전체를 바꾼다.

```sofia
const HOST = 'pixel'
const WIDTH = 320
const HEIGHT = 200
const SCALE = 3
const FPS = 60
const TITLE = 'Pixel 물리 실험실'
const BACKGROUND = '#162438'
```

Sofia IDE에서 `main.sf`를 열고 **F5**를 누른다. 터미널에서는 `Sofia` 폴더를 기준으로 아래처럼 실행한다. 저장소에서 처음 실행하고 `sofia-host/hosts/pixel/build/pixel.exe`가 없다면 `python sofia-host/hosts/pixel/build.py`로 먼저 빌드한다. [Pixel 호스트 빌드와 실행](../../README.md)

```powershell
python sofia-host/hosts/pixel/pixel.py 물리연습/main.sf
```

화면 왼쪽 위가 `(0, 0)`이고 오른쪽이 `+x`, 아래가 `+y`다. 예제의 도형은 기본적으로 가운데가 기준점이다. 길이는 점, 속도는 점/초, 중력은 점/초², 회전 속도는 도/초로 쓴다. 창을 세 배 키워도 물리 좌표는 320×200 그대로다. 예제 창에서 **백틱 키**를 한 번 누르면 그림 위에 실제 충돌 윤곽이 표시된다. 예제 6과 15에서 켜 보면 그림과 판정 범위를 비교하기 쉽다.

예제마다 **관찰**에서 무엇이 보여야 하는지, **바꿔 보기**에서 한 줄만 고쳐 어떻게 달라지는지 적었다. 읽기만 하지 말고 값을 바꿔서 실행해 보면 각 옵션이 무엇을 하는지 가장 빨리 익힌다.

## 기초

### 1. 가장 작은 물리 장면: 바닥과 공

물리 장면에는 세 가지 재료가 필요하다. 아래로 당기는 **중력**, 제자리를 지키는 **`static` 몸**(바닥), 중력을 받아 움직이는 **`dynamic` 몸**(공)이다. 그림을 만든 도형 뒤에 `setBody`를 이어 붙이면 그 도형이 몸을 갖는다. 입력이 없으므로 `px.run`도 필요 없다.

```sofia
import pixel as px

px.setGravity(0, 500)
px.Rect(300, 12, '#708297').setXY(160, 180).setBody('static')
px.Circle(10, '#ffd166').setXY(160, 30).setBody('dynamic')
```

**관찰** · 공이 떨어져 바닥 위에 멈춘다. 바닥 윗면은 `180 - 12 / 2 = 174`이고 공의 반지름은 10이므로, 멈춘 공의 중심은 약 `163.5`다(원의 판정은 그림보다 0.5점 크다).

**바꿔 보기** · ① `px.setGravity` 줄을 지우면 공은 제자리에 떠 있다. 중력의 처음 값은 `(0, 0)`이다. ② 바닥의 `'static'`을 `'dynamic'`으로 바꾸면 바닥도 공과 함께 떨어져 화면 밖으로 사라진다. ③ 공의 `.setBody('dynamic')`을 지우면 몸이 없으니 그림만 제자리에 그려진다.

### 2. 공을 떨어뜨리고 같은 자리에서 다시 놓기

Pixel의 처음 중력은 `(0, 0)`이다. 아래로 중력을 주고, 공에는 물리가 움직이는 `dynamic` 몸을, 바닥에는 제자리를 지키는 `static` 몸을 붙인다. `setBody`를 호출한 도형 자체에서 위치와 속도를 읽을 수 있다. 이번에는 **R** 키로 공을 처음 자리에 되돌리는 `px.run` 콜백을 더한다.

```sofia
import pixel as px

px.setGravity(0, 600)
px.Rect(300, 12, '#708297').setXY(160, 176).setBody('static')
let ball = px.Circle(9, '#ffd166').setXY(160, 26).setBody('dynamic')

px.run(func(dt)
    if px.keyPressed('r') then
        ball.setXY(160, 26)
        ball.setDx(0).setDy(0)
    end
end)
```

**관찰** · 공은 처음에 천천히, 이어서 빠르게 떨어지고 바닥 위에 멈춘다. 바닥 윗면은 `176 - 12 / 2 = 170`이므로 멈춘 공의 **중심**은 170보다 위에 있다. 떨어지는 도중 **R**을 누르면 처음 높이에서 다시 출발한다. `setXY`는 위치만 옮기므로, 처음 상태로 되돌리려면 속도도 초기화해야 한다.

**바꿔 보기** · `ball.setDx(0).setDy(0)` 줄을 지우고 떨어지는 도중 **R**을 눌러 보자. 위치는 되돌아가지만 이미 붙은 속도로 곧바로 빠르게 떨어진다.

### 3. 같은 높이에서 세 공의 반발 비교하기

`bounce`는 충돌 직후 얼마나 튈지를 정한다. 실험에서는 바닥·공의 크기·출발 높이를 고정하고 공의 반발만 바꾼다.

```sofia
import pixel as px

px.setGravity(0, 600)
px.Rect(300, 10, '#708297').setXY(160, 185).setBody('static')
func drop(x, bounce, color)
    px.Text('{bounce}', color).setXY(x, 15)
    px.Circle(8, color).setXY(x, 38).setBody('dynamic', {bounce = bounce})
end
drop(70,  0,   '#a9bdce')
drop(160, 0.5, '#57c1ba')
drop(250, 0.9, '#ffd166')
```

**관찰** · 세 공은 함께 바닥에 도착하지만 오른쪽 공이 가장 높이 되튄다. 물리 몸은 스스로 갱신되므로 입력이나 추가 로직이 없는 이 예제에는 `px.run` 콜백이 필요 없다. **바꿔 보기** · 바닥에도 `{bounce = 0.9}`를 주면 세 공의 차이가 거의 사라진다. 두 몸 중 **더 큰 반발 값**을 쓰기 때문이다. 잘 미끄러지는 정도는 다음 예제의 `friction`, 공중에서도 속도가 줄어드는 정도는 예제 5의 `damping`으로 따로 조절한다.

### 4. 같은 경사면에서 마찰 비교하기

`friction`은 닿은 면이 얼마나 덜 미끄러지는지를 정한다. 두 몸의 값은 `sqrt(f1 × f2)`로 섞인다. 경사판의 마찰은 `0.5`로 같게 두고 상자의 마찰만 `0`, `0.1`, `0.9`로 바꿔 18도 경사에 하나씩 올린다. `setRot`의 각도는 도 단위이고 양수이면 오른쪽 끝이 내려간다. 상자는 `rotate = true`여야 경사면에 맞게 기운다.

```sofia
import pixel as px

px.setGravity(0, 500)
px.Rect(320, 8, '#617689').setXY(160, 196).setBody('static')
px.Rect(8, 200, '#617689').setXY(316, 100).setBody('static')
func lane(y, friction, color)
    let ramp = px.Rect(170, 8, '#708297').setXY(130, y).setRot(18)
    ramp.setBody('static', {friction = 0.5})
    px.Text('f {friction}', color).setXY(24, y)
    px.Rect(16, 16, color).setXY(75, y - 35)
        .setBody('dynamic', {friction = friction, rotate = true})
end
lane(35, 0, '#a9bdce')
lane(95, 0.1, '#57c1ba')
lane(155, 0.9, '#ffd166')
```

**관찰** · `f 0` 상자는 곧바로 가속하며 경사판 끝에서 떨어지고, `f 0.1` 상자는 느리게 따라 내려간다. `f 0.9` 상자는 제자리에 남는다. 섞인 마찰은 각각 `0`, 약 `0.22`, 약 `0.67`이다. 경사각의 `tan`(18도에서 약 `0.32`)보다 섞인 마찰이 작으면 미끄러진다고 기억하면 된다.

**바꿔 보기** · 경사판의 `friction`을 `0.05`로 바꾸면 섞인 마찰이 `0.9` 상자에서도 약 `0.21`로 떨어져 이 상자도 미끄러진다. 반대로 상자의 마찰을 `0`으로 둔 채 경사판을 아무리 거칠게 만들어도 섞인 값이 `0`이라 미끄러진다.

### 5. 무중력에서 속도를 주고 `damping`으로 멈추기

중력의 처음 값은 `0`이다. 탑다운 게임처럼 위아래가 없는 장면에서는 `setDx`·`setDy`로 속도를 직접 주면 된다. 아무것도 하지 않으면 그 속도로 계속 간다. `damping`은 매 초 속도를 줄여 천천히 멈추게 한다. 세 원반에 같은 속도를 주고 `damping`만 바꿔 얼마나 멀리 가는지 비교한다.

```sofia
import pixel as px

px.Rect(8, 200, '#708297').setXY(316, 100).setBody('static')
let pucks = {}
func puck(y, damping, color)
    px.Text('damping {damping}', color).setXY(70, y - 16)
    pucks:push(px.Circle(7, color).setXY(24, y)
        .setBody('dynamic', {damping = damping}).setDx(200))
end
puck(40, 0, '#a9bdce')
puck(100, 1, '#57c1ba')
puck(160, 3, '#ffd166')
px.run(func(dt)
    if px.keyPressed('r') then
        for i = 0, 2 do pucks[i].setXY(24, 40 + 60 * i).setDx(200) end
    end
end)
```

**관찰** · `damping 0` 원반은 줄지 않는 속도로 오른쪽 벽까지 가서 멈춘다. `damping 1`은 `x = 224` 근처, `damping 3`은 `x = 91` 근처에서 멈춘다. 속도가 `e^(-damping × 시간)`처럼 줄어들기 때문에 멈출 때까지 가는 거리는 대략 **처음 속도 ÷ damping**이다(`200 ÷ 1 = 200`, `200 ÷ 3 ≈ 67`). **R**을 누르면 세 원반이 다시 출발한다.

**바꿔 보기** · 중력을 `px.setGravity(0, 600)`으로 주고 같은 장면을 실행하면 원반이 아래로 떨어진다. 마찰과 `damping`의 차이는 이렇다. 마찰은 **닿아 있을 때만** 작용하고, `damping`은 **공중에서도** 속도를 줄인다.

### 6. 마우스가 가리킨 점과 두 물체의 겹침 구별하기

원형 조준경을 마우스로 움직여 보자. 바깥 테두리는 그림이고 안쪽의 작은 원이 실제 판정 범위다. `hitsPoint`는 좌표 한 점을, `hits`는 크기가 있는 두 판정 모양을 검사한다. 둘 다 물리 몸을 붙이기 전부터 사용할 수 있다.

```sofia
import pixel as px

let target = px.Rect(70, 48, '#56738c').setXY(160, 100)
let ring = px.Circle(15, nil).setLineColor('#f2c879').setHitCircle(6)
let info = px.Text('', '#ffffff').setXY(160, 24)
px.run(func(dt)
    let x, y = px.mouseX(), px.mouseY()
    ring.setXY(x, y)
    let inside = target.hitsPoint(x, y)
    let overlap = ring.hits(target)
    info.setText('POINT {inside}    OVERLAP {overlap}')
    target.setColor(if overlap then '#3ab69e' else '#56738c')
end)
```

**관찰** · 포인터를 사각형의 바깥쪽 가장자리에 천천히 가져간다. 중심은 아직 밖이라 `POINT false`여도 반지름 6의 판정 원이 들어가면 `OVERLAP true`가 된다. 맞닿기만 한 두 모양은 `hits`에서 겹침으로 세지 않는다. 사각 캐릭터의 발만 검사할 때는 `setHitBox(12, 4, 0, 8)`처럼 폭·높이 뒤에 중심에서의 오프셋을 준다. `resetHitShape()`로 기본 모양을 복원한다.

### 7. 클릭한 곳에서 상자를 떨어뜨려 쌓기

마우스 버튼은 `px.mousePressed('left')`처럼 이름으로 읽는다. 버튼을 **누른 프레임에만** `true`이고, 포인터 좌표는 `px.mouseX()`, `px.mouseY()`다. 클릭할 때마다 새 `dynamic` 몸을 만들어 목록에 보관한다. 오른쪽 버튼을 누르면 목록의 상자를 모두 `remove()`하고 목록도 비운다.

```sofia
import pixel as px

px.setGravity(0, 600)
px.Rect(320, 10, '#708297').setXY(160, 195).setBody('static')
for x in {4, 316} do
    px.Rect(8, 200, '#708297').setXY(x, 100).setBody('static')
end
let sizes = {12, 18, 24}
let colors = {'#ffd166', '#57c1ba', '#f4a259'}
let crates = {}
let info = px.Text('CRATES 0', '#ffffff').setXY(160, 14)
px.run(func(dt)
    if px.mousePressed('left') then
        let n = len(crates)
        let s = sizes[n % 3]
        crates:push(px.Rect(s, s, colors[n % 3]).setXY(px.mouseX(), 40)
            .setBody('dynamic', {rotate = true, friction = 0.6}))
        info.setText('CRATES {len(crates)}')
    end
    if px.mousePressed('right') then
        for c in crates do c.remove() end
        crates = {}
        info.setText('CRATES 0')
    end
end)
```

**관찰** · 같은 곳을 여러 번 눌러 보자. 상자가 위로 쌓이면서 조금씩 기울고, 높아질수록 윗부분이 한쪽으로 휜다. 크기가 다른 상자가 번갈아 나오므로 층이 고르지 않다. 오른쪽 클릭 뒤에는 새로 시작한다.

**바꿔 보기** · `rotate = true`를 지우면(처음 값은 `false`) 상자가 회전하지 않아 기울지 않는 곧은 탑이 선다. `friction = 0.6`을 `0`으로 바꾸면 상자끼리 미끄러져 쌓이지 못하고 바닥에 흩어져 눕는다. 마우스 입력은 `px.mouseDown('left')`로도 읽을 수 있지만, 이 함수는 버튼을 **누르고 있는 모든 프레임**에서 `true`라 한 번 클릭에 상자가 여럿 생긴다.

## 게임 동작

### 8. 점프해서 아래에서 통과하는 발판에 착지하기

좌우 이동은 키를 **누르고 있는 동안** 속도를 주고, 점프는 키를 **처음 누른 순간**에만 시작한다. `isOnGround()`로 공중에서 두 번 뛰는 것을 막는다.

```sofia
import pixel as px

px.setGravity(0, 650)
px.Rect(320, 12, '#65778a').setXY(160, 188).setBody('static')
px.Rect(100, 6, '#65c9ae').setXY(160, 126).setBody('static', {oneWay = true})
let hero = px.Rect(14, 20, '#ffd166').setXY(160, 165).setBody('dynamic')

px.run(func(dt)
    let speed = 0
    if px.keyDown('left') and hero.getX() > 8 then speed -= 100 end
    if px.keyDown('right') and hero.getX() < 312 then speed += 100 end
    hero.setDx(speed)
    if px.keyPressed('space') and hero.isOnGround() then hero.setDy(-340) end
end)
```

**관찰** · 바닥에 선 후 **Space**를 누르면 초록 발판의 밑면을 통과해 윗면에 착지한다. **← →**로 발판 끝에서 걸어 내려올 수 있다. 점프 최고 높이는 대략 `340² / (2 × 650) ≈ 89점`이다. 점프 속도를 `-200`으로 바꾸면 약 31점이라 이 발판에 오르지 못한다. `setDy`는 속도를 직접 지정하므로 여기에 `dt`를 곱하지 않는다.

### 9. 충돌한 방향으로 바닥과 벽 구별하기

공을 오른쪽 아래로 보내면 먼저 바닥을 치고 나중에 오른쪽 벽을 친다. 공에 등록한 `onHit(me, other, nx, ny)`의 법선은 **상대 표면에서 공 쪽을 향하는 방향**이다.

```sofia
import pixel as px

px.setGravity(0, 450)
px.Rect(320, 12, '#708297').setXY(160, 182).setTag('floor').setBody('static')
px.Rect(10, 200, '#708297').setXY(306, 100).setTag('wall').setBody('static')
let info = px.Text('READY', '#ffffff').setXY(160, 18)
func contact(me, other, nx, ny)
    if ny < -0.7 then info.setText('FLOOR')
    elseif math.abs(nx) > 0.7 then info.setText('WALL') end
    print(other.getTag(), math.round(nx), math.round(ny))
end
px.Circle(8, '#ffb56b').setXY(60, 75)
    .setBody('dynamic', {bounce = 0.7, friction = 0, onHit = contact}).setDx(190)
```

**관찰** · 출력 창에서 바닥은 대체로 `floor 0 -1`, 오른쪽 벽은 `wall -1 0`이다. 반대로 바닥에 콜백을 달면 법선 부호도 반대다. `onHit`는 접촉이 **시작될 때** 온다. 서 있는 동안 매 프레임 필요한 점프 판정은 예제 8처럼 묻는다.

### 10. 멈추지 않고 통과하는 검문소 만들기

`sensor = true`를 주면 겹침의 시작과 끝을 받으면서 상자를 통과시킬 수 있다. 상자가 지나간 횟수는 매 프레임 겹침을 더하지 않고, **입장 사건에서 한 번만** 센다.

```sofia
import pixel as px

let info = px.Text('WAIT', '#ffffff').setXY(160, 32)
let trips = 0
let gate = px.Rect(52, 70, '#35576d').setXY(160, 110)
gate.setBody('static', {
    sensor = true,
    onHit = func(me, other)
        if other.getTag() == 'parcel' then
            trips += 1
            info.setText('ENTER {trips}')
            me.setColor('#55af9d')
        end
    end,
    onLeave = func(me, other)
        if other.getTag() == 'parcel' then
            info.setText('EXIT')
            me.setColor('#35576d')
        end
    end
})
let parcel = px.Rect(16, 16, '#ffd166').setXY(40, 110).setTag('parcel')
parcel.setBody('dynamic').setDx(90)
px.run(func(dt)
    if parcel.getX() > 280 then parcel.setDx(-90) end
    if parcel.getX() < 40 then parcel.setDx(90) end
end)
```

**관찰** · 상자가 검문소에 들어갈 때 `ENTER 1`, `ENTER 2`…로 횟수가 오르고 나올 때 `EXIT`가 표시된다. 왕복하므로 오른쪽으로 갈 때도 왼쪽으로 돌아올 때도 한 번씩 센다. 속도는 검문소에서 바뀌지 않는다. 센서의 접촉 법선은 `(0, 0)`이다. 동전처럼 수집 즉시 `me.remove()`하는 경우에는 제거한 접촉의 `onLeave`가 오지 않으므로 점수나 목록도 수집 시점에 정리한다. 다음 예제가 그런 경우다.

### 11. 센서 동전을 모아 점수 올리기

동전은 몸이 `static`인 센서다. 주인공은 동전을 밀지 않고 통과하면서 겹침 사건만 일으킨다. 주인공에 이름표를 붙여 두고 동전의 `onHit`에서 이름표를 확인한 뒤 점수를 올리고 `me.remove()`로 동전을 치운다. 이동과 점프는 예제 8의 코드를 그대로 쓴다.

```sofia
import pixel as px

px.setGravity(0, 650)
px.Rect(320, 12, '#65778a').setXY(160, 188).setBody('static')
px.Rect(90, 6, '#65c9ae').setXY(215, 130).setBody('static', {oneWay = true})
let score = 0
let hud = px.Text('COINS 0 / 6', '#ffffff').setXY(160, 14)

func collect(me, other)
    if other.getTag() == 'hero' then
        score += 1
        hud.setText(if score == 6 then 'ALL COINS!' else 'COINS {score} / 6')
        me.remove()
    end
end
func coin(x, y)
    px.Circle(5, '#ffd166').setXY(x, y).setBody('static', {sensor = true, onHit = collect})
end
for x = 60, 140, 40 do coin(x, 168) end
for x = 185, 245, 30 do coin(x, 112) end

let hero = px.Rect(14, 20, '#f4f1de').setXY(24, 172).setTag('hero').setBody('dynamic')
px.run(func(dt)
    let speed = 0
    if px.keyDown('left') and hero.getX() > 8 then speed -= 100 end
    if px.keyDown('right') and hero.getX() < 312 then speed += 100 end
    hero.setDx(speed)
    if px.keyPressed('space') and hero.isOnGround() then hero.setDy(-340) end
end)
```

**관찰** · **← →**로 걷고 **Space**로 뛰어 바닥의 동전 세 개와 초록 발판 위의 동전 세 개를 모두 모으면 `ALL COINS!`가 된다. 발판은 아래에서 통과하므로 바닥에서 바로 뛰어 올라갈 수 있다. 점프의 곡선 때문에 공중에서 지나친 동전은 발판에 내려앉아 걸어서 줍는다.

**바꿔 보기** · `me.remove()`를 `me.hide()`로 바꾸면 그림은 사라지지만 몸이 남아, 같은 자리를 다시 지날 때마다 점수가 또 오른다. 센서는 겹침만 알려 줄 뿐 받침이 아니므로, 동전이 몸을 가진 채 남아도 주인공이 그 위에 서지는 않는다.

### 12. 같은 벽을 한 물체만 통과시키기

두 소포를 같은 속도로 보낸다. 필터를 설정할 때는 **통과할 상대**의 이름표를 `ignore`에 넣는다. 중력의 기본값이 0이어서 수평 이동만 관찰할 수 있다.

```sofia
import pixel as px

px.Rect(10, 134, '#a2b6c9').setXY(160, 105).setTag('screen').setBody('static')
px.Rect(10, 134, '#65778a').setXY(290, 105).setBody('static')
px.Rect(16, 16, '#ffa868').setXY(40, 75).setBody('dynamic').setDx(110)
px.Rect(16, 16, '#66d6c2').setXY(40, 137)
    .setBody('dynamic', {ignore = {'screen'}}).setDx(110)
```

**관찰** · 주황 소포는 첫 벽에서, 초록 소포는 오른쪽 끝 벽에서 멈춘다. `ignore`는 한쪽에만 있어도 양쪽의 충돌 반응과 사건을 함께 거른다. 같은 파편끼리 통과시키려면 모두에게 `setTag('shard')`와 `ignore = {'shard'}`를 준다. 물리 이름표는 실행 동안 서로 다른 이름을 63개까지 쓰므로 객체 번호보다 용도별 이름을 쓴다.

### 13. 상자를 태우고 왕복하는 발판

정해진 궤도를 따라가면서 승객을 밀어야 하는 발판에는 `kinematic`을 쓴다. 상자는 발판 위에 놓기만 하고, 가로 위치는 직접 갱신하지 않는다.

```sofia
import pixel as px

px.setGravity(0, 600)
let ferry = px.Rect(92, 8, '#60c4b2').setXY(70, 144)
ferry.setBody('kinematic', {friction = 0.9})
ferry.shift({{time = 2, x = 250}, {time = 2, x = 70}}, px.INF)
px.Rect(18, 18, '#ffd166').setXY(70, 126)
    .setBody('dynamic', {friction = 0.9, rotate = true})
px.Rect(320, 8, '#617689').setXY(160, 192).setBody('static')
```

**관찰** · 발판은 2초 동안 오른쪽으로 이동하고 2초 동안 되돌아온다. 상자가 발판을 따라가는 힘은 접촉면의 마찰에서 나온다. **바꿔 보기** · 상자의 `friction`을 `0`으로 바꾸면 발판이 상자 밑에서 옆으로 빠져나가고, 상자는 `x = 70` 근처에 남아 바닥으로 떨어진다. 두 몸의 마찰은 곱의 제곱근으로 섞이므로 한쪽이 0이면 가로로 실어 나르는 효과가 사라진다.

| 몸 | 위치와 회전을 결정하는 쪽 | 예제에서 쓰는 조작 |
|---|---|---|
| `static` | 프로그램이 자리를 정하고 고정 | 바닥·벽·검문소. 이동하는 승강대는 아래 행의 몸을 사용 |
| `kinematic` | 프로그램이 이동 경로를 정하고 엔진이 접촉을 계산 | `shift`, `setDx`, `setDrot`, `setRot`. 움직이는 도중에도 다른 몸에 밀리지 않음 |
| `dynamic` | 엔진이 중력·속도·접촉을 적분 | `setDx`, `setDy`로 속도 지정. 회전이 필요하면 `rotate = true` |

동적 몸의 회전은 기본적으로 잠겨 있다. `rotate = true`를 켜면 충돌로 회전하거나 `setDrot(90)`으로 초당 90도의 각속도를 줄 수 있다. 동적 몸의 위치를 `shift`로 움직이면 오류다. `removeBody()`는 그림과 기존 속도를 남기고 몸을 떼며, `remove()`는 그림과 몸을 함께 지운다. 옵션을 바꾸려고 `setBody`를 다시 부를 때는 계속 필요한 옵션과 콜백도 함께 넘긴다.

### 14. 돌아가는 날개로 공 튕겨 내기

`kinematic` 몸에 `setDrot`으로 각속도를 주면 엔진이 일정한 속도로 돌리고, 닿은 공은 밀려나지만 날개는 밀리지 않는다. 위에서 공을 계속 떨어뜨리되 몸이 끝없이 늘지 않도록 **공 16개만 만들어 돌려 쓴다.** 25프레임마다 목록에서 가장 오래된 공을 꺼내 위로 옮기고 속도를 0으로 되돌린다.

```sofia
import pixel as px

px.setGravity(0, 400)
px.Rect(320, 8, '#617689').setXY(160, 196).setBody('static')
for x in {4, 316} do
    px.Rect(8, 200, '#617689').setXY(x, 100).setBody('static')
end
let blade = px.Rect(130, 6, '#ffc56c').setXY(160, 105).setBody('kinematic', {friction = 0.3})
blade.setDrot(90)
px.Circle(5, '#8da2b3').setXY(160, 105)

let balls = {}
let n = 0
px.run(func(dt)
    if px.frame() % 25 == 0 then
        let x = 125 + 20 * (n % 4)
        if len(balls) < 16 then
            balls:push(px.Circle(5, '#57c1ba').setXY(x, 20).setBody('dynamic', {bounce = 0.5}))
        else
            balls[n % 16].setXY(x, 20).setDx(0).setDy(0)
        end
        n += 1
    end
end)
```

**관찰** · 날개는 `90도/초`이므로 4초에 한 바퀴 돈다. 공은 날개 윗면에 맞아 양쪽 벽으로 튕겨 나간다. 백틱 키로 `bodies`를 보면 공 16개가 모두 만들어진 뒤(약 7초 뒤) `20`에서 멈춘다. 바닥·벽 두 개·날개의 네 개에 공 16개를 더한 값이다. 날개 가운데의 작은 원은 장식이라 몸이 없다.

**바꿔 보기** · `setDrot(-90)`이면 반대로 돌고 `setDrot(180)`이면 두 배 빠르다. `else` 가지를 지우고 25프레임마다 새 공을 계속 만들기만 하면 몸이 끝없이 늘어나 장면이 점점 느려진다.

## 응용

### 15. 삼각형 경사면에서 육각 너트 굴리기

`px.Shape`로 그린 삼각형도 기본 물리 모양은 그림을 감싸는 **상자**다. 그림에 보이는 대각선 위로 물체가 굴러가려면 `setHitPolygon`으로 그 빗면을 실제 몸에 넣어야 한다. 아래 예제에서는 도형의 경계 상자 가운데를 `(0, 0)`으로 잡고, 같은 꼭짓점 목록을 그림과 판정에 함께 쓴다.

```sofia
import pixel as px

px.setGravity(0, 560)
let triangle = {{-64, -32}, {64, 32}, {-64, 32}}
let ramp = px.Shape(triangle, '#76aaae').setXY(112, 111)
ramp.setHitPolygon(triangle).setBody('static', {friction = 0.6})
px.Rect(320, 10, '#617689').setXY(160, 181).setBody('static')
px.Rect(8, 72, '#617689').setXY(306, 145).setBody('static')

let hex = {{-12, 0}, {-6, -10}, {6, -10}, {12, 0}, {6, 10}, {-6, 10}}
let nut = px.Shape(hex, '#ffbd70').setXY(72, 52)
nut.setHitPolygon(hex).setBody('dynamic', {rotate = true, friction = 0.55})
print('너트 꼭짓점 수', len(nut.getHitParts()[0]))
```

**비교 실험** · 백틱 키로 몸의 윤곽을 본다. 삼각형일 때 너트는 빗면을 따라 오른쪽으로 굴러간다. `ramp.setHitPolygon(triangle).setBody(...)`에서 `.setHitPolygon(triangle)`만 빼고 다시 실행하면 너트가 경사로의 수평 상단에 걸린다. 전체 그림을 바꾸지 않고 충돌 모양의 효과만 비교하는 방법이다.

꼭짓점은 외곽을 따라 순서대로 **3~8개**, 모양은 **볼록**이어야 한다. 시계·반시계 방향 모두 된다. 오목한 별이나 자기 교차 모양은 오류다. 그림을 `(0, 0), (128, 64), (0, 64)`로 설계했다면 경계 상자의 중심 `(64, 32)`를 각 점에서 빼면 위의 `triangle`이 된다. 객체의 화면 위치를 각 꼭짓점에 또 더할 필요는 없다. 도형을 돌리거나 뒤집으면 몸도 그 변환을 따른다. 쐐기돌의 빗면끼리 맞물려 하중을 받는 예제에도 같은 원리를 쓴다. [쐐기돌 아치 시험장](../../examples/pixel-ex/51-keystone-arch/main.sf)

### 16. 세계 중력을 뒤집고 물체마다 다르게 적용하기

`px.setGravity`는 모든 물리 세계의 중력을 바꾼다. 개별 물체가 받는 가속도는 그 값에 몸의 `gravityScale`을 곱한 것이다.

```sofia
import pixel as px

let g = 350
px.setGravity(0, g)
px.Rect(320, 8, '#829bad').setXY(160, 18).setBody('static')
px.Rect(320, 8, '#829bad').setXY(160, 182).setBody('static')
func sample(x, scale, color)
    px.Circle(7, color).setXY(x, 100).setBody('dynamic', {gravityScale = scale})
end
sample(62, 1, '#ffc969')
sample(127, 0.3, '#f5997e')
sample(192, 0, '#99aaba')
sample(257, -1, '#72dac0')
px.run(func(dt)
    if px.keyPressed('g') then
        g = -g
        px.setGravity(0, g)
    end
end)
```

**관찰** · 처음에는 노랑이 주황보다 빨리 떨어지고, 회색은 제자리, 초록은 천장으로 간다. **G**를 누르면 바닥과 천장의 역할이 바뀐다. `isOnGround()`도 각 몸에 적용되는 중력의 반대 방향을 기준으로 받침을 찾는다. 중력이 0인 몸은 벽에 닿아 있어도 이 값이 `false`다.

### 17. 카메라가 따라가도 주인공과 벽이 함께 움직이게 하기

옆으로 긴 방을 만들고 주인공을 따라 화면을 옮겨 보자. **같은 직접 부모 목록의 몸끼리** 충돌한다. 바닥과 주인공을 같은 그룹에 넣고 그룹을 카메라처럼 옮기면, 화면에 보이는 위치가 달라져도 둘 사이의 물리 관계는 그대로다.

```sofia
import pixel as px

px.setGravity(0, 600)
let room = px.Group().setXY(0, 0)
func put(obj, x, y)
    room.add(obj)
    return obj.setXY(x, y)
end
put(px.Rect(600, 12, '#728599'), 300, 178).setBody('static')
for x in {6, 594} do
    put(px.Rect(12, 96, '#829bad'), x, 128).setBody('static')
end
for x = 60, 560, 100 do
    put(px.Rect(3, 26, '#486472'), x, 159)
end
let hero = put(px.Rect(14, 22, '#ffd166'), 54, 150).setBody('dynamic')
px.run(func(dt)
    let speed = 0
    if px.keyDown('right') then speed += 130 end
    if px.keyDown('left') then speed -= 130 end
    hero.setDx(speed)
    room.setX(-math.clamp(hero.getX() - 110, 0, 280))
end)
```

**관찰** · **→**를 누르고 있으면 주인공이 화면 왼쪽에서 약 110점 되는 곳에 도달한 뒤 표지들이 왼쪽으로 흐른다. 오른쪽 벽에서 주인공이 멈춘다. `Group.add`는 자식을 그룹 원점에 놓으므로 이 예제는 **추가 후** 방 좌표를 지정한다. 바닥만 방 밖에 만들면 화면에서 겹쳐 보여도 서로 다른 물리 세계에 속해 주인공이 빠져나간다. 반면 예제 6의 `hits`는 화면에 보이는 자리에서 겹침을 검사한다.

### 18. 물에 뜨는 코르크와 가라앉는 쇠구슬

수면의 높이를 알고 있다면 물속에서만 작용하는 힘을 직접 근사할 수 있다. 여기서는 원의 지름 중 물에 잠긴 **높이 비율**을 0~1로 계산한다. 실제 잠긴 원의 넓이를 구하는 대신, 몇 줄의 코드로 잠길수록 커지는 부력을 만든다.

```sofia
import pixel as px

const G = 430
const WATER = 100
const R = 10
px.setGravity(0, G)
px.Rect(320, 100, '#27546e').setXY(160, 150)
px.Rect(320, 2, '#73cfca').setXY(160, WATER)
px.Rect(320, 8, '#75858e').setXY(160, 190).setBody('static')
let cork = px.Circle(R, '#ffc67a').setXY(95, 30).setBody('dynamic')
let iron = px.Circle(R, '#b8cbd4').setXY(225, 30).setBody('dynamic')

func waterStep(ball, lift, dt)
    let wet = math.clamp((ball.getY() + R - WATER) / (2 * R), 0, 1)
    if wet > 0 then
        let vy = ball.getDy() - G * lift * wet * dt
        ball.setDy(vy * math.exp(-3 * wet * dt))
    end
end
px.run(func(dt)
    waterStep(cork, 2.0, dt)
    waterStep(iron, 0.55, dt)
end)
```

**관찰** · 코르크는 수면을 지나 잠시 잠겼다가 떠오르고, 결국 중심이 수면 높이(`y = 100`) 근처에서 위아래로 흔들리다 멈춘다. 절반쯤 잠기면 `2.0 × 0.5 = 1`이라 중력과 부력이 같아지기 때문이다. 쇠구슬은 다 잠겨도 부력이 중력의 55%라 바닥까지 내려간다. 여기서는 기존 `vy`에 **가속도 × 경과 시간**을 더하므로 `dt`를 곱한다. 물의 저항도 잠긴 동안에만 적용한다. 같은 몸 크기에서 서로 다른 뜨는 성질을 스크립트로 모델링한 것이다. [물속 이동과 부력을 사용하는 진주 잠수부](../../examples/pixel-ex/32-pearl-diver/main.sf)

### 19. 수문을 열어 1,024개의 알갱이 쏟기

작은 몸이 많아지면 엔진의 충돌 계산과 스크립트의 일을 구분해 보자. 아래에서는 32줄 × 32열의 알갱이를 처음 한 번 만들고, 프레임 함수는 수문을 여는 입력만 처리한다. 알갱이의 위치를 갱신하는 반복문은 필요 없다.

```sofia
import pixel as px

px.setGravity(0, 280)
func wall(w, h, x, y)
    return px.Rect(w, h, '#72899b').setXY(x, y).setBody('static')
end
wall(320, 10, 160, 195)
wall(8, 200, 4, 100)
wall(8, 200, 316, 100)
let gate = wall(220, 6, 160, 126)
gate.setColor('#f3b562')
wall(74, 6, 136, 158).setRot(-16)
let colors = {'#74c9c2', '#f4c477', '#9cb9d1'}
for row = 0, 31 do
    for col = 0, 31 do
        let x = 75 + 5.4 * col + (row % 2)
        let y = 9 + 3.4 * row
        px.Circle(1, colors[(row + col) % 3]).setXY(x, y)
            .setHitCircle(1.35).setBody('dynamic', {friction = 0.3})
    end
end
let open = false
px.run(func(dt)
    if not open and px.keyPressed('space') then
        gate.remove()
        open = true
    end
end)
```

**관찰** · 백틱 키를 켜면 처음에 `bodies 1029`가 보인다. 알갱이 1,024개에 바닥·좌우 벽·수문·경사판 다섯 개를 더한 값이다. **Space**를 한 번 누르면 수문 하나가 사라지고 알갱이가 비탈에 부딪혀 바닥으로 퍼진다.

**측정해 보기** · 같은 기기에서 `31`을 두 반복문 모두 `15`로 바꿔 256개와 비교한다. 상태 표시의 `update`에는 물리와 스크립트 실행이, `draw`에는 그리기가 포함된다. 흘러내리는 동안과 바닥에서 안정된 뒤도 비교해 보자. 정지한 몸은 엔진이 재울 수 있다. 단지 반짝이는 장식이라면 물리 몸을 붙이지 않아도 된다. [물리 모래시계](../../examples/pixel-ex/35-hourglass-physics/main.sf)

### 20. 마우스로 조준하는 대포와 궤적 미리 보기

중력만 받는 공의 위치는 `x = x₀ + vx·t`, `y = y₀ + vy·t + g·t²/2`다. 엔진이 쓰는 식과 같으므로 이 식으로 12개의 점을 찍으면 발사하기 전에 궤적을 보여 줄 수 있다. 점은 장식이라 몸을 붙이지 않는다. 마우스 쪽으로 속력 `SPEED`의 속도를 주고, 공은 6개만 만들어 돌려 쓴다. 주황 목표에 닿을 때마다 `HITS`가 오른다.

```sofia
import pixel as px

const G = 500
const SPEED = 280
const SX = 30
const SY = 165
px.setGravity(0, G)
px.Rect(320, 10, '#617689').setXY(160, 195).setBody('static')
px.Rect(14, 44, '#e07a5f').setXY(285, 168).setTag('target').setBody('static')
px.Circle(6, '#ffd166').setXY(SX, SY)
let dots = {}
for _ = 1, 12 do
    dots:push(px.Circle(2, '#9fb4c6').setXY(-10, -10))
end
let hud = px.Text('HITS 0', '#ffffff').setXY(160, 14)
let balls = {}
let shots, hits = 0, 0

func velocity()
    let dx, dy = px.mouseX() - SX, px.mouseY() - SY
    let d = math.sqrt(dx * dx + dy * dy)
    if d < 1 then return {SPEED, 0} end
    return {dx / d * SPEED, dy / d * SPEED}
end
func touch(me, other)
    if other.getTag() == 'target' then
        hits += 1
        hud.setText('HITS {hits}')
    end
end
px.run(func(dt)
    let v = velocity()
    for i = 0, 11 do
        let t = 0.1 * (i + 1)
        dots[i].setXY(SX + v[0] * t, SY + v[1] * t + G * t * t / 2)
    end
    if px.mousePressed('left') then
        if len(balls) < 6 then
            balls:push(px.Circle(5, '#ffd166').setXY(SX, SY)
                .setBody('dynamic', {bounce = 0.3, onHit = touch}))
        end
        balls[shots % 6].setXY(SX, SY).setDx(v[0]).setDy(v[1])
        shots += 1
    end
end)
```

**관찰** · 마우스를 움직이면 점선이 따라 움직이고, 클릭하면 공이 점선 위를 지난다. 마우스가 `(200, 60)`에 있을 때 발사한 공의 0.6초 뒤 위치는 `(173, 167)`로, 점선의 여섯 번째 점과 같았다. 바닥이나 목표에 닿은 뒤에는 점선과 달라진다. 상단의 `HITS`는 공이 목표에 **닿기 시작한 횟수**다.

**바꿔 보기** · `G`나 `SPEED`를 바꾸면 점선과 공이 함께 달라진다. 점이 엔진과 같은 `G`를 쓰기 때문이다. 이 식은 **중력만 받는 비행**에만 맞다. 공의 `setBody`에 `damping = 1`을 더하면 공이 점선보다 짧게 날아가 두 궤적이 어긋난다.

## 종합

### 21. 벽돌깨기

마우스로 패들을 옮기고 **Space**(또는 클릭)로 공을 발사한다. 공을 놓치면 목숨이 하나 줄고, 36개의 벽돌을 모두 깨면 `CLEAR!`다. 전체가 지금까지 쓴 부품의 조합이다.

- 공은 `bounce = 1`, `friction = 0`이라 벽·벽돌·패들에서 속도를 거의 잃지 않는다.
- 패들은 `kinematic`이다. `setX`로 목표 자리를 주면 엔진이 그 자리로 옮긴다.
- 패들에 닿으면 `onHit`에서 맞은 위치로 반사각을 새로 정한다. 가운데는 거의 수직으로, 가장자리는 비스듬히 튄다.
- 벽돌은 `onHit`에서 `hide()`와 `removeBody()`로 그림과 몸을 함께 거둔다. 객체는 목록에 남겨 두므로 **R**을 누르면 `show()`와 `setBody('static')`으로 다시 세운다.
- 공이 거의 수평으로만 날면 위아래로 오가지 못한다. 매 프레임 수직 속도의 크기가 `SPEED`의 25% 아래로 내려가지 않게 한다.

```sofia
import pixel as px

const SPEED = 170
let paddle = px.Rect(40, 6, '#ffd166').setXY(160, 186).setTag('paddle').setBody('kinematic')
func wall(w, h, x, y)
    return px.Rect(w, h, '#708297').setXY(x, y).setBody('static')
end
wall(320, 8, 160, 4)
wall(8, 200, 4, 100)
wall(8, 200, 316, 100)

let colors = {'#e07a5f', '#f2cc8f', '#81b29a', '#6c9bcf'}
let bricks = {}
for row = 0, 3 do
    for col = 0, 8 do
        bricks:push(px.Rect(30, 10, colors[row]).setXY(32 + 32 * col, 30 + 14 * row)
            .setTag('brick').setBody('static'))
    end
end

let score, lives = 0, 3
let held = true
let hud = px.Text('', '#ffffff').setXY(160, 16)
func showHud()
    if score == len(bricks) then hud.setText('CLEAR!   R restart')
    elseif lives == 0 then hud.setText('GAME OVER   R restart')
    else hud.setText('SCORE {score}   LIVES {lives}') end
end

func hit(me, other)
    let tag = other.getTag()
    if tag == 'brick' then
        other.hide()
        other.removeBody()
        score += 1
        showHud()
    elseif tag == 'paddle' then
        let off = math.clamp((me.getX() - other.getX()) / 20, -1, 1)
        let vx = off * SPEED * 0.8
        me.setDx(vx).setDy(-math.sqrt(SPEED * SPEED - vx * vx))
    end
end
let ball = px.Circle(5, '#ffffff').setXY(160, 176)
    .setBody('dynamic', {bounce = 1, friction = 0, onHit = hit})

px.run(func(dt)
    if px.keyPressed('r') then
        for b in bricks do
            b.show()
            b.setBody('static')
        end
        score, lives, held = 0, 3, true
        showHud()
    end
    let x = math.clamp(px.mouseX(), 28, 292)
    paddle.setX(x)
    if lives == 0 or score == len(bricks) then
        ball.setDx(0).setDy(0)
    elseif held then
        ball.setXY(x, 176).setDx(0).setDy(0)
        if px.keyPressed('space') or px.mousePressed('left') then
            held = false
            ball.setDx(SPEED * 0.4).setDy(-SPEED * 0.9)
        end
    else
        let vy = ball.getDy()
        if math.abs(vy) < SPEED * 0.25 then
            ball.setDy(if vy < 0 then -SPEED * 0.25 else SPEED * 0.25)
        end
        if ball.getY() > 210 then
            lives -= 1
            held = true
            showHud()
        end
    end
end)
showHud()
```

**관찰** · 처음에는 공이 패들 위에 붙어 마우스를 따라온다. **Space**를 누르면 오른쪽 위로 날아가 벽돌에 닿는 즉시 벽돌이 사라지고 `SCORE`가 오른다. 패들의 왼쪽 끝으로 받으면 공이 왼쪽으로, 가운데로 받으면 거의 수직으로 올라간다. 놓치면 `LIVES`가 줄고 공이 다시 패들 위로 돌아온다. 목숨이 0이면 `GAME OVER`가 되어 공이 멈추고, **R**로 벽돌과 점수를 모두 새로 한다.

**바꿔 보기** · `SPEED`를 `240`으로 올리면 훨씬 어려워진다. 벽돌 줄 수를 `for row = 0, 5 do`로 늘려도 `len(bricks)`로 클리어를 판정하므로 다른 줄은 고치지 않는다(색은 4개뿐이라 `colors[row]`도 함께 늘린다). `hit` 함수의 `elseif tag == 'paddle'` 가지를 지우면 공이 거울처럼 같은 각도로만 튀어, 패들의 맞는 위치로는 방향을 바꿀 수 없다.

### 22. 화물 분류 게임

상단의 목적지를 읽고 **← / →**로 분류판이 낮아지는 쪽을 정한 뒤 **Space**로 육각 화물을 투하한다. 다섯 번 중 목적지와 일치한 횟수가 점수다. **R**은 운송 중에도 새 판을 시작한다.

예제 13의 `kinematic` 분류판이 경사를 만들고, 예제 15의 볼록 육각형이 그 위에서 굴러간다. 예제 10의 센서가 실제 도착지를 알려 주므로, 점수는 플레이어가 누른 키가 아니라 **화물이 들어간 집하장**으로 결정된다.

```sofia
import pixel as px

px.setGravity(0, 550)
let orders = {'왼쪽', '오른쪽', '오른쪽', '왼쪽', '오른쪽'}
let hex = {{-9, 0}, {-5, -8}, {5, -8}, {9, 0}, {5, 8}, {-5, 8}}
let done, score = 0, 0
let cargo = nil
let hud = px.Text('', '#ffffff').setFont('galmuri').setXY(160, 14)
let ramp = px.Rect(142, 7, '#ffc56c').setXY(160, 105).setRot(-26)
ramp.setBody('kinematic', {friction = 0.35})

func showOrder()
    if done == len(orders) then
        hud.setText('분류 완료  {score} / {done}     R 재시작')
    else
        hud.setText('화물 {done + 1} / {len(orders)}    목적지 {orders[done]}    점수 {score}')
    end
end
func arrive(me, other)
    if other.getTag() == 'parcel' and cargo ~= nil then
        if me.getTag() == orders[done] then score += 1 end
        other.remove()
        cargo = nil
        done += 1
        showOrder()
    end
end
func bin(x, name, color)
    px.Rect(154, 22, color).setXY(x, 181).setTag(name)
        .setBody('static', {sensor = true, onHit = arrive})
    px.Text(name, '#ffffff').setFont('galmuri').setXY(x, 181)
end
bin(80, '왼쪽', '#32768a')
bin(240, '오른쪽', '#925c45')
for x in {4, 316} do
    px.Rect(8, 140, '#637789').setXY(x, 128).setBody('static')
end
showOrder()
px.run(func(dt)
    if px.keyPressed('r') then
        if cargo ~= nil then cargo.remove() end
        cargo, done, score = nil, 0, 0
        ramp.setRot(-26)
        showOrder()
    elseif cargo == nil and done < len(orders) then
        if px.keyPressed('left') then ramp.setRot(-26) end
        if px.keyPressed('right') then ramp.setRot(26) end
        if px.keyPressed('space') then
            cargo = px.Shape(hex, '#ffe2a5').setXY(160, 42).setTag('parcel')
            cargo.setHitPolygon(hex).setBody('dynamic', {rotate = true, friction = 0.35})
        end
    end
end)
```

**첫 배달 확인** · 기본 분류판은 왼쪽으로 기울어 있다. 첫 주문에서 **Space**만 누르면 화물이 왼쪽으로 굴러 센서에서 사라지고, `화물 2 / 5`, `점수 1`로 바뀐다. 다음 주문에서 분류판을 그대로 두면 점수는 올라가지 않아도 운송 횟수는 늘어난다. 한 번에 화물 하나만 보내도록 `cargo`로 투하와 분류판 조작을 잠갔다. 수거 시에는 `remove()`로 몸과 그림을 동시에 정리한다.

같은 첫 배달을 창 없이 재현하려면 다음을 `Sofia` 폴더에서 실행한다. 이 명령의 `main.sf`에는 예제 22가 들어 있어야 한다. 첫 프레임에 Space를 누르고 3초 뒤 화면을 PNG로 저장한다.

```powershell
python sofia-host/hosts/pixel/pixel.py --headless --frames 180 --keys space --shot 물리연습/첫분류.png 물리연습/main.sf
```

## 동작이 예상과 다를 때

한 프레임에서 **입력 읽기 → 물리 걸음 → 충돌 콜백 → `px.run` 콜백 → 그리기** 순서를 기억하면 원인을 좁히기 쉽다. 물리 걸음은 1/240초여서 60FPS에서는 프레임당 네 번 돈다. `px.run`에서 지정한 속도는 다음 물리 걸음부터 쓰인다. 충돌 콜백에서 읽은 속도는 이미 충돌을 해결한 뒤의 값일 수 있다. [프레임 처리와 물리 명세](../pixel물리명세.md)

| 보이는 현상 | 확인할 것 |
|---|---|
| 공이 떠 있거나 바닥을 지나간다 | 중력의 부호·크기, 공의 `dynamic`, 바닥의 `static`을 확인한다(예제 1). 백틱으로 두 몸의 윤곽을 확인한 후 같은 직접 부모에 있는지 본다. |
| 움직이는 발판에서 상자가 미끄러진다 | 발판을 `kinematic`으로 만들고 두 몸에 모두 마찰을 준다(예제 4, 13). 발판을 한 프레임에 반대편 끝으로 되감으면 그 사이의 물체를 밀 수 있으므로 왕복 경로를 만든다. |
| 그림은 삼각형인데 허공에 착지한다 | 상태 표시의 회색·초록 윤곽이 직사각형이면 기본 상자가 남아 있다. 예제 15처럼 중심 기준 꼭짓점을 `setHitPolygon`에 넘긴다. |
| 착지했는데 점프가 되지 않는다 | 센서는 받침이 아니다. `isOnGround()`는 동적 몸의 중력이 0이 아니고 접촉이 그 반대 방향에서 45도 안에 있을 때 받침으로 판단한다. 가파른 벽에서는 점프 입력을 무시하는 것이 정상이다. |
| 숨긴 물체에 계속 걸린다 | `hide()`는 표시만 숨긴다. 몸만 떼려면 `removeBody()`, 물체를 없애려면 `remove()`를 쓴다(예제 21). 접촉 중에 몸을 떼거나 세계를 옮기면 기존 접촉은 `onLeave` 없이 끝난다. |
| 클릭 한 번에 상자가 여러 개 생긴다 | `px.mouseDown('left')`는 누르고 있는 모든 프레임에서 `true`다. 한 번만 처리하려면 `px.mousePressed('left')`를 쓴다(예제 7). 키의 `keyDown`과 `keyPressed`도 같은 관계다. |
| 장면이 점점 느려진다 | 사라진 물체는 `remove()`하고, 날아가 없어지는 공이나 파편은 예제 14·20처럼 몇 개만 만들어 `setXY`로 돌려 쓴다. 장식에는 몸을 붙이지 않는다(예제 19). |
| 빠른 두 물체가 간혹 통과한다 | 동적 몸과 고정 벽 사이에는 연속 충돌을 쓴다. 동적 몸끼리는 한 걸음에 이동하는 거리(`속도 / 240`)를 작은 몸의 폭과 비교한다. 속도를 낮추거나 판정 폭을 키워 같은 장면을 시험한다. |
| 탑다운 게임에서 벽을 떠나도 끝없이 미끄러진다 | `friction`은 접촉면에 작용한다. 무중력 공간에서 속도 자체를 줄이려면 동적 몸에 `damping`을 준다(예제 5). [무중력 원반 게임](../../examples/pixel-ex/33-puck-rush/main.sf) |

복합 장면에서 규칙을 하나씩 바꿔 보고 싶다면 [29-physics](../../examples/pixel-ex/29-physics/main.sf), 다각형과 상자의 차이를 같은 장면에서 비교하려면 [볼록 다각형 물리 공방](../../examples/pixel-ex/50-polygon-physics/main.sf)을 열어 보자. 옵션의 허용값과 충돌 사건의 정확한 순서는 [Pixel 호스트 규격 5.5](../../규격.md)에 정리되어 있다.
