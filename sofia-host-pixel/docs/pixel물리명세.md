# pixel 물리 명세 — 판정과 물리 몸의 사용법

pixel 모듈의 겹침 검사(`hits`)와 물리 몸(`setBody`)을 쓰는 사람을 위한 문서다. 규칙의 정본은 [규격.md 5.5](../규격.md)이고, 이 문서는 그 규칙을 차례대로 풀어 쓰고 쓰는 법과 요령을 더한다. 둘이 어긋나면 규격.md가 맞다.

- 물리 엔진: [Box2D v3.2.0](https://github.com/erincatto/box2d)(MIT). 프로그램은 Box2D를 보지 않는다. 몸, 세계, 사건은 모두 pixel의 객체와 메서드로 다룬다.
- 설계와 검토의 기록: [discussion/pixel-물리엔진.md](../discussion/pixel-물리엔진.md)
- 예제: [29-physics](../examples/pixel-ex/29-physics/main.sf)(기능을 하나씩), [31-quake-tower](../examples/pixel-ex/31-quake-tower/main.sf)(물리를 많이 쓰는 게임). 13장 끝의 표.

차례

1. 빠른 시작
2. 단위와 좌표
3. 판정 모양과 겹침 검사 (`hits`)
4. 물리 몸 (`setBody`)
5. 몸이 있는 객체의 메서드
6. 세계
7. 한 프레임 안의 물리
8. 사건 (`onHit`, `onLeave`)
9. 이름표와 `ignore`
10. 모양의 세부와 엔진의 한계
11. 상태 표시와 오류 메시지
12. 요령과 패턴
13. 없는 것, Solar2D와 견주기

---

## 1. 빠른 시작

```lua
import pixel as px

px.setGravity(0, 900)                                        -- 아래로 900점/초² (처음은 0, 0)
px.Rect(240, 10, '#808890').setXY(120, 155).setTag('floor').setBody('static')

let ball = px.Circle(6, '#40c0f0').setXY(60, 20)
ball.setBody('dynamic', {bounce = 0.5, onHit = func(me, other, nx, ny)
    print('hit {other.getTag()} {nx} {ny}')                  -- hit floor 0 -1
end})
ball.setDx(60)                                               -- 몸의 속도는 초당 변화량 그대로

px.run(func(dt)
    if px.pressed('a') and ball.isOnGround() then ball.setDy(-300) end
end)
```

- 몸을 붙이는 것은 `setBody` 하나다. 몸이 붙은 뒤에도 객체는 그대로 디스플레이 객체이고, 물리가 `x`, `y`, `rot`과 초당 변화량(`dx`, `dy`, `drot`)을 써 준다.
- 몸끼리 부딪히는 일은 엔진이 하고, 프로그램은 `onHit`·`onLeave`로 알림을 받는다.
- 몸이 필요 없고 겹침만 보면 되는 게임(슈팅의 총알과 적)은 `a.hits(b)`만 쓴다(3장).

## 2. 단위와 좌표

| 것 | 단위 |
|---|---|
| 길이, 자리 | 점(화면의 한 점). 엔진 안에서도 점을 그대로 쓴다(16점을 1m로 본다) |
| 시간 | 초 |
| 각도 | 도. 시계 방향이 `+`(화면의 `y`가 아래로 늘기 때문) |
| 속도 `dx`, `dy` | 점/초 |
| 각속도 `drot` | 도/초 |
| 중력 | 점/초². `+y`가 아래 |

- 화면의 왼쪽 위가 `(0, 0)`이고 `y`는 아래로 는다. 그래서 "위로 뛰기"는 `setDy(-300)`이고, 바닥 위에 선 몸의 법선은 `(0, -1)`이다.
- 물리 세계의 좌표는 그 몸의 **직접 부모**의 좌표다(6장). 씬과 층에 바로 놓인 몸은 화면 좌표와 같고, 그룹 안의 몸은 그룹의 좌표다.
- 걸음은 1/240초다. 60FPS면 프레임마다 4걸음, 30FPS면 8걸음을 돌아, FPS를 바꿔도 같은 시각의 자리가 같다(7장).
- 중력의 크기는 게임의 느낌으로 고른다. 높이 160~320점의 화면에서 `600`~`1200`이 흔하다. 점프 높이는 `v² / (2g)`: 중력 900에 `setDy(-380)`이면 약 80점 뛰어오른다.

## 3. 판정 모양과 겹침 검사 (`hits`)

크기가 있는 객체(`Group`과 `px.Display` 말고 모두)는 **판정 모양**을 하나 가진다. 겹침 검사(`hits`, `hitsPoint`)와 물리 몸이 함께 이 모양을 쓴다.

| 메서드 | 뜻 |
|---|---|
| `obj.setHitBox(w, h [, dx, dy])` | 판정 모양을 `w × h` 상자로. `dx, dy`는 점 격자의 가운데에서 옮기는 양(객체 자기 좌표, 생략하면 0) |
| `obj.setHitCircle(r [, dx, dy])` | 반지름 `r`의 원으로 |
| `obj.setHitPolygon(points)` | 볼록 다각형으로. `points`는 `{x, y}` 꼭짓점 3~8개의 리스트, 점 격자의 가운데에서 잰 객체 자기 좌표 |
| `obj.getHitParts()` → 리스트 또는 `nil` | 다각형의 조각들 `{{{x, y}, ...}}`(지금은 조각 하나). 다각형이 아니면 `nil` |
| `obj.resetHitShape()` | 처음 모양으로 |
| `a.hits(b)` → 불리언 | 두 판정 모양이 겹치는가 |
| `obj.hitsPoint(x, y)` → 불리언 | 화면의 점 `(x, y)`가 판정 모양 안인가 |
| `obj.setTag(name)`, `obj.getTag()` | 이름표(문자열 또는 `nil`). 9장 |

`set…`과 `resetHitShape`, `setTag`는 객체를 돌려주므로 이어 쓸 수 있다.

### 3.1 처음 모양

| 객체 | 처음 판정 모양 |
|---|---|
| `Circle(r)` | 반지름 `r + 0.5`의 원(점으로 그린 원의 바깥 끝). `Circle(0)`은 0.5 |
| 나머지 모두 | 점 격자 `getWidth() × getHeight()`의 상자. 꼭짓점 도형(`Polygon`, `Star`, `Heart` …)과 글자도 상자다 |

- 가운데는 점 격자의 가운데다. 그래서 기준점(`setAnchor`)을 옮기면 판정 모양도 객체의 `(x, y)`에서 비켜 간다(그림과 함께).
- 크기가 바뀌면(`setText`, `setRadius`, `setWidth`, 스프라이트의 프레임) 처음 모양은 따라간다. `setHitBox`·`setHitCircle`로 정한 모양은 크기와 상관없이 그대로다.
- 그림보다 너그러운 판정(플랫포머의 주인공), 그림보다 작은 판정(탄막 게임의 몸통)은 `setHitBox`·`setHitCircle`로 정한다.

```lua
let hero = px.Image('hero.png').setHitBox(10, 14, 0, 2)     -- 그림보다 좁고, 2점 아래로
let bullet = px.Rect(2, 6, '#ffe080').setHitCircle(1)
```

- `w`, `h`, `r`은 0 이상이고 `math.HUGE`보다 작은 수, `dx`, `dy`는 유한한 수다.

**다각형 판정 모양** (`setHitPolygon`): 삼각형이나 육각형처럼 꼭짓점대로 부딪히고 눌리는 모양이 필요할 때 쓴다.

```lua
let tri = px.Rect(20, 20, '#e0a040').setXY(60, 40)
tri.setHitPolygon({{-10, 10}, {10, 10}, {0, -10}})      -- 꼭짓점은 점 격자의 가운데에서 잰다
tri.setBody('dynamic')                                  -- 몸도 이 삼각형이다
```

- 꼭짓점은 3~8개, **볼록**, 시계 방향이든 반시계 방향이든 된다. 오목하거나 변이 가로지르거나 되돌아가거나 같은 점이 이어지거나 넓이가 0이면 오류다(엔진이 오목한 모양을 몰래 볼록 껍질로 바꾸어 판정과 몸이 어긋나는 것을 막는다). 오목한 모양은 볼록 조각으로 나누어야 하는데, 한 몸으로 묶는 `setHitParts`는 아직 없다.
- 좌표의 기준은 점 격자의 가운데(기준점을 따른다)다. `px.Shape`의 `getPoints()`는 도형을 만든 때의 좌표를 돌려주므로 상자 가운데를 빼서 넘긴다.
- `hitsPoint`의 변 규칙은 상자와 같다(왼쪽·위 안, 오른쪽·아래 밖). 상자의 네 꼭짓점으로 만든 다각형은 `setHitBox`와 점마다 같다.
- 그림, 그림자, 조명(`setOccluder` 등)은 그대로다. 판정과 몸만 바뀐다.
- `getHitParts()`가 꼭짓점을 돌려준다(`{{{x, y}, ...}}`). 다각형이 아니면 `nil`.

### 3.2 `hits`의 규칙

- **화면에 보이는 자리로 본다**: 그리기와 같은 변환(부모 그룹의 자리·회전·배율, `wave`, 씬 전환의 자리). 부모가 서로 달라도 된다.
- 상자는 네 꼭짓점으로 본다(돌면 돈 상자, 부모의 배율이 고르지 않으면 평행사변형). 원은 가로세로 배율이 같으면 원, 다르면 그 타원에 내접하는 8각형이다.
- 변이나 점이 맞닿기만 한 것은 겹침이 아니다. `a.hits(b)`와 `b.hits(a)`는 같다. 배율 0이나 크기 0이면 아무것과도 겹치지 않는다.
- 숨긴 객체(`hide`, alpha 0, `blink`)도 판정한다. 숨긴 것을 빼려면 프로그램이 따로 거른다.
- `false`인 것: 자기 자신, `remove()`한 객체(어느 쪽이든), 숨은 씬의 객체, 전환 중 서로 다른 두 씬의 객체. `bg`·`ui` 층과 보이는 씬 사이는 판정한다.
- 몸이 없어도 된다. 몸이 있어도 `hits`는 몸과 상관없이 판정 모양만 본다(센서 대신 쓸 수 있다).

```lua
for b in bullets do
    for e in enemies do
        if b.hits(e) then
            e.remove()
            b.remove()
        end
    end
end
```

### 3.3 `hitsPoint`

- 화면 좌표의 점으로 본다. 그래서 그룹(카메라) 안의 객체도 `px.mouseX()`, `px.mouseY()`를 그대로 넣는다.
- 상자는 왼쪽·위 변이 안, 오른쪽·아래 변이 밖(점 격자의 칸처럼). 원은 거꾸로 변환해 정확한 원·타원으로 본다.
- 뺀 객체, 숨은 씬의 객체는 `false`.

```lua
if px.mousePressed('left') then
    for c in cards do
        if c.hitsPoint(px.mouseX(), px.mouseY()) then pick(c) end
    end
end
```

### 3.4 그룹

`Group`은 자기 모양이 없다. `group.hits`는 없고(`field 'hits' not found in Group obj`), `a.hits(group)`은 오류다(`argument 1 of Rect.hits is a Group, which has no shape of its own; ask its children`). 자식마다 묻는다.

## 4. 물리 몸 (`setBody`)

| 함수, 메서드 | 뜻 |
|---|---|
| `px.setGravity(gx, gy)` | 중력(점/초²). 처음 `(0, 0)`. 모든 세계에 같고, 바꾸면 잠든 몸도 깨어난다 |
| `px.getGravityX()`, `px.getGravityY()` | 지금의 중력 |
| `obj.setBody(kind [, opts])` | 몸을 붙인다. 객체를 돌려준다 |
| `obj.removeBody()` | 몸을 뗀다. 객체를 돌려준다 |
| `obj.getBody()` | 몸의 종류(`'dynamic'`, `'static'`, `'kinematic'`) 또는 `nil` |
| `obj.isOnGround()` | dynamic 몸이 무엇에 받쳐 서 있는가(4.4) |

### 4.1 몸의 종류

| 종류 | 누가 움직이나 | 쓰는 곳 |
|---|---|---|
| `'dynamic'` | 물리: 중력, 부딪힘, 튐, 마찰 | 주인공, 상자, 공, 파편 |
| `'static'` | 움직이지 않는다(프로그램이 순간 이동은 시킬 수 있다) | 벽, 바닥, 동전 센서 |
| `'kinematic'` | 프로그램: 초당 변화량, `shift`, `setX`. 물리에 밀리지 않는다 | 움직이는 발판, 승강기, 회전 날개, 흔들리는 받침 |

- **dynamic**: 객체의 자리·회전·속도(`getX`, `getRot`, `getDx`, `getDrot`)는 걸음마다 물리가 쓴 값이다. 프로그램의 `setDx`는 속도를 주는 것이고, `setX`는 순간 이동이다.
- **static**: 붙이면 초당 변화량이 0이 되고, `setDx`·`setDy`·`setDrot`에 0이 아닌 값은 오류다. `setX` 등으로 옮길 수는 있다(순간 이동. 닿아 있던 몸이 깨어난다).
- **kinematic**: 몸 없는 객체처럼 초당 변화량·`shift`·`setX`로 움직이고, 그 프레임의 변위를 그 프레임 걸음들의 속도로 넘겨 위에 탄 몸을 마찰로 함께 나른다. 프레임 끝에는 정확히 프로그램이 정한 자리에 있다. 중력을 받지 않고 무엇에도 밀리지 않는다.

질량은 넓이에 비례한다(밀도는 모두 같다). 큰 상자는 작은 공보다 무겁다. 무게를 바꾸는 키는 없다(13장).

### 4.2 `setBody`를 부르는 규칙

- 다시 부르면 **새 몸으로 바꾼다**. 생략한 키는 처음 값이다(앞의 opts를 이어받지 않는다). 종류도 바꿀 수 있다: 떨어지던 상자를 `setBody('static')`으로 그 자리에 굳힌다.
- 몸을 바꾸거나 떼면 닿아 있던 것은 `onLeave` 없이 끝난다(8.5).
- 뺀(`remove()`) 객체에 부르면 인자만 검사하고 아무 일도 없다.
- 자리, 회전, 배율에 `nan`·`math.HUGE`가 있는 객체에 부르면 오류다.
- `shift`가 `x`, `y`, `rot`을 바꾸는 중인 객체를 `'static'`·`'dynamic'`으로 만들면 오류다(`stopShift` 먼저, 또는 kinematic).
- 몸이 있는 목록(세계)은 한 번에 128개까지다(6장).

### 4.3 opts

| 키 | 처음 값 | 종류 | 뜻 |
|---|---|---|---|
| `bounce` | 0 | 모두 | 튀는 정도. 0 이상의 유한한 수. 1이면 떨어진 높이 가까이 튀어 오른다. 두 몸 중 큰 값을 쓴다 |
| `friction` | 0.3 | 모두 | 마찰. 0 이상의 유한한 수. 0이면 미끄러지고, 1 가까이면 잘 붙는다 |
| `damping` | 0 | dynamic | 초당 감속. 걸음마다 속도를 `1 / (1 + damping / 240)`배. 탑다운 게임의 미끄러짐, 물속. 0 이상의 유한한 수 |
| `rotate` | `false` | dynamic | `true`면 부딪혀 돈다(쌓인 상자, 구르는 공). `false`면 돌지 않는다 |
| `sensor` | `false` | 모두 | 밀어내지 않고 겹침 사건만 낸다(동전, 문턱, 구역) |
| `oneWay` | `false` | static, kinematic | 한쪽으로 지나가는 발판(4.5) |
| `ignore` | 없음 | 모두 | 이름표의 리스트. 그 이름표의 몸과는 부딪힘도 사건도 없다(9장) |
| `gravityScale` | 1 | dynamic | 중력의 배. 유한한 수. 0이면 뜨고, 음수면 거꾸로 떨어진다 |
| `onHit` | 없음 | 모두 | `onHit(me, other, nx, ny)`: 닿기 시작했을 때(센서는 겹치기 시작했을 때) |
| `onLeave` | 없음 | 모두 | `onLeave(me, other)`: 떨어졌을 때 |

- 두 몸의 마찰은 `sqrt(f1 · f2)`로 섞인다(Box2D의 기본). 그래서 `friction = 0`인 주인공은 어떤 바닥에서도 미끄러진다: 걷기를 `setDx`로 직접 정하는 플랫포머에 맞다.
- 종류에 맞지 않는 키는 값이 처음 값과 같아도 오류다. dynamic에 `oneWay = false`, static에 `rotate = false`도 오류.
- 모르는 키는 오류다(`… has an unknown key 'bounse' (the keys are …)`). 철자를 잡아 준다.
- `rotate = false`인 dynamic 몸에 `setDrot`(0이 아닌 값)은 오류다. `setRot`은 된다(그 각도로 순간 이동).
- dict 리터럴에 `nil` 값은 넣을 수 없으므로, 함수가 없으면 키를 빼고 쓴다.

### 4.4 `isOnGround()`

- dynamic 몸이 센서가 아닌 몸과 **0.1점 안으로** 닿아 있고, 그 접촉이 미는 방향이 그 몸의 중력(`gravityScale` 포함)의 반대쪽과 45도 안이면 `true`.
- 그래서 중력을 뒤집거나(`px.setGravity(0, -900)`) `gravityScale`이 음수이면 천장이 땅이다. 45도보다 가파른 비탈과 벽은 땅이 아니다.
- 몸이 없거나, dynamic이 아니거나, 그 몸의 중력이 0이면 `false`.
- 닿음은 엔진의 예측 접촉이라 실제로 맞닿기 조금 전에 시작한다(8.1). 그 틈이 0.1점보다 크면 땅으로 치지 않아, 떨어지는 중에 땅 바로 위에서 뛰는 일이 없다.
- 지금의 접촉을 그때그때 본다. `onHit`과 `onLeave`로 수를 세는 것보다 정확하다(모양이 바뀌어도, 몸을 옮겨도 맞다).

```lua
if px.pressed('a') and hero.isOnGround() then hero.setDy(-380) end
```

### 4.5 `oneWay` 발판

- static·kinematic 몸에만 쓴다. 발판의 **위**(자기 좌표의 `-y`. 발판을 돌리면 함께 돈다)에서 내려온 몸은 그 위에 서고, 아래나 옆에서 올라오는 몸은 지나간다.
- "올라옴"은 닿는 점에서 두 몸의 속도(발판의 움직임과 회전 포함)로 본다. 그래서 올라가는 승강대에 선 몸도 떨어지지 않는다. 초당 0.8점보다 느리면 올라옴이 아니다(발판에 놓인 몸이 접촉에 밀려 아주 조금 뜨는 것).
- 발판에서 아래로 내려오기는 API가 없다. 그 몸의 `setBody`를 다시 불러 `ignore`에 발판의 이름표를 넣었다가 지나간 뒤 되돌린다(제안: [pixel-물리엔진.md 11.5](../discussion/pixel-물리엔진.md)).

### 4.6 `removeBody()`

몸을 뗀다. 객체의 자리와 속도는 그대로라, 그다음은 몸 없는 객체로서 초당 변화량대로 날아간다(중력은 더 받지 않는다). 몸이 없으면 아무 일도 없다. 닿아 있던 몸은 깨어나고(받침이 사라진 상자가 떨어진다), 그 접촉은 `onLeave` 없이 끝난다.

## 5. 몸이 있는 객체의 메서드

몸이 붙어도 객체의 메서드는 모두 그대로다. 다만 자리와 회전을 쥔 쪽이 바뀌므로 몇은 뜻이 달라진다.

| 메서드 | dynamic | static | kinematic |
|---|---|---|---|
| `setX`, `setY`, `setXY`, `setRot` | 순간 이동(속도는 그대로) | 순간 이동 | 움직임: 다음 걸음들 동안 그 자리로 간다(탄 것을 나른다) |
| `setDx`, `setDy` | 속도 | 0이 아니면 오류 | 초당 변화량(몸 없는 객체처럼) |
| `setDrot` | 각속도(`rotate = true`만, 아니면 0이 아닌 값은 오류) | 0이 아니면 오류 | 초당 변화량 |
| `shift`의 `x`, `y`, `rot` | 오류 | 오류 | 된다 |
| `shift`의 `alpha`, `scale…` | 된다 | 된다 | 된다 |
| `setScale…`, `setHitBox`, `setText` … | 다음 걸음에 몸의 모양이 바뀐다 | 같다 | 같다 |
| `getX`, `getRot`, `getDx`, `getDrot` | 물리가 쓴 값 | 객체의 값 | 객체의 값 |
| `wave` | 그림만 흔들린다. 물리는 바탕 값으로 본다(6.3) | 같다 | 같다 |
| `remove()` | 몸도 없어진다(접촉은 `onLeave` 없이 끝) | 같다 | 같다 |

- kinematic의 `setX`는 순간 이동이 아니다. 오른쪽 끝의 발판을 `setX(0)`으로 되돌리면 그 길의 몸을 쓸고 간다. 한 프레임에 초당 100000점보다 빠른 만큼은 순간 이동이 되지만, 그것에 기대지 않는다. 되돌리려면 `removeBody()`, `setX`, `setBody('kinematic', …)` 차례로 다시 붙인다.
- 몸이 있는 객체의 `setX`·`setY`·`setRot`·`setScaleX`·`setScaleY`(`setXY`, `setScale`)에 `nan`·`math.HUGE`는 오류다.
- `setAnchor`: 몸의 원점은 객체의 `(x, y)`, 즉 기준점이다. 모양은 점 격자의 가운데에 있으므로, `setAnchor(0, 0.5)`인 발판은 `x`에서 오른쪽으로 뻗는다. 돌 수 있는 dynamic 몸은 물리적으로 질량 중심을 축으로 돈다.

## 6. 세계

### 6.1 같은 목록끼리만 부딪힌다

**같은 직접 부모의 목록에 있는 몸끼리만 부딪힌다.** 목록 하나가 세계 하나다.

- 씬마다 하나, `bg` 층 하나, `ui` 층 하나, 그리고 몸이 있는 자식을 가진 그룹마다 하나.
- 씬의 주인공과 그 씬 안 그룹의 벽은 **부딪히지 않는다**(세계가 다르다). 부딪혀야 하는 것은 한 목록에 모은다. 겹침만 보면 되면 `hits`는 부모가 달라도 된다.
- 세계의 좌표는 그 부모의 좌표다. 카메라 그룹을 옮기거나 돌리면 그 안의 세계가 통째로 따라가고, 중력도 그룹 좌표의 방향이다(그룹을 90도 돌리면 그 안에서는 옆으로 떨어진다).
- 한 번에 몸이 있는 목록은 128개까지다. 넘으면 `Rect.setBody: no more physics worlds (bodies in at most 128 lists at once)`(`Group.add: …`, `Rect.setLayer: …`도).

### 6.2 옮기기

- 몸이 있는 객체를 `Group.add`·`setLayer`로 다른 목록에 옮기면 몸도 **그때** 새 세계로 옮긴다(숨은 씬에서도).
- 자리는 그 함수가 정한 대로 새 부모의 좌표에서다: `Group.add`는 그룹의 (0, 0)에 놓고, `setLayer`는 `x`, `y`를 그대로 둔다. 속도는 그대로다.
- 닿아 있던 것은 `onLeave` 없이 끝난다.
- 128개를 넘을 옮기기는 옮기기 전에 오류가 나므로, 오류면 아무것도 옮기지 않는다.

그래서 카메라 그룹에 몸을 넣을 때는 `add` 다음에 자리를 준다.

```lua
let world = px.Group()
func put(o, x, y)
    world.add(o)                  -- 그룹의 (0, 0)에 놓인다
    return o.setXY(x, y)          -- 그 뒤에 그룹 좌표의 자리를 준다
end
put(px.Rect(400, 12, '#606880'), 200, 300).setBody('static')
let hero = put(px.Rect(12, 16, '#f0d060'), 40, 260).setBody('dynamic')
```

### 6.3 바탕 값

몸은 **바탕 값**으로 움직인다. `wave`와 씬 전환의 자리는 물리에 들지 않는다(그림만 흔들린다). 그래서 화면을 흔드는 `world.wave(…)`는 물리를 건드리지 않고 안전하다. 그 대신 `hits`(보이는 자리)와 몸의 닿음은 효과가 걸린 동안 다를 수 있다.

## 7. 한 프레임 안의 물리

한 프레임의 차례(규격 7장)에서 물리가 드는 곳:

1. 입력을 읽는다.
2. 객체마다 초당 변화량, `shift`, 효과, `play`가 한 프레임 나아간다. 몸이 있는 객체도 자리와 회전 말고는(`dalpha`, `dscale`, `shift`의 `alpha`·`scale`, 효과, `play`) 그대로 돈다. kinematic 몸은 자리와 회전까지 몸 없는 객체처럼 움직인다.
   - **2단계의 끝에서** 보이는 세계마다 1/240초 걸음을 돌리고, dynamic 몸의 자리·회전·속도를 객체에 쓴다.
   - 그다음 이 프레임의 `onHit`·`onLeave`를 부른다(8장).
3. `px.run`의 함수.
4. `update(dt)` 메서드들.
5. `onEnd`, 타이머, 씬 전환.
6. 그린다.

- 3~5에서 프로그램이 바꾼 것(`setX`, `setDx`, `setScale`, `setHitBox`, `setBody` …)은 **다음 프레임의 걸음 전에** 몸에 간다.
- 걸음 수: 세계가 걸음을 돈 `f`번째 프레임은 `floor(f · 240 / FPS) − floor((f − 1) · 240 / FPS)`걸음이다. FPS 30·60·120에서 같은 시각의 자리가 같다. FPS 1이면 한 프레임에 240걸음을 돌고, 그동안 반 바퀴 넘게 돈 각도도 그대로 `getRot`에 쌓인다.
- **숨은 씬의 세계는 멈춘다.** 다시 보이면 이어 간다(밀린 걸음을 따라잡지 않는다). 메뉴 씬으로 갔다 오면 게임 씬의 상자는 그 자리에 떠 있다가 이어 떨어진다.
- 프레임이 늦어도 걸음을 몰아서 돌리지 않는다. 결과는 늘 같다(같은 빌드에서 같은 입력이면 같은 그림. 시험이 이것을 본다).

### 7.1 잠자기

- 한동안 가만히 있는 몸은 엔진이 재운다. 잠든 몸은 계산하지 않아 빠르다. 그 프레임 내내 잠든 몸의 객체 값은 그대로다.
- 깨우는 것: 부딪힘, `setDx` 등으로 속도를 줌, `px.setGravity`(모든 몸), static·dynamic 몸을 `setX` 등으로 옮김, 모양을 바꿈, 몸을 뗌(그 몸과 닿아 있던 몸이 깨어난다).
- 깨어 있는 dynamic 몸은 "부를 것"이다(규격 7장): `px.run` 없이 공을 떨어뜨리는 프로그램은 공이 잠들 때까지 돌고 그 뒤 화면을 그대로 둔다. static 몸만 있는 프로그램은 프레임을 돌지 않는다.

## 8. 사건 (`onHit`, `onLeave`)

```lua
coin.setBody('static', {sensor = true, onHit = func(me, other)
    if other.getTag() == 'hero' then me.remove() end
end})
```

### 8.1 언제 오나

- 걸음마다 닿기 시작한 쌍과 떨어진 쌍을 모은다(센서는 겹침). 한 프레임의 걸음들 안에서 닿았다 떨어지면 `onHit`과 `onLeave`가 차례로 온다.
- 닿음은 엔진의 **예측 접촉**이라 실제로 맞닿기 0.32점쯤 전에 시작할 수 있다.
- 한 걸음에 센서를 통째로 지나가는 빠른 몸에도 `onHit`과 `onLeave`가 온다(엔진의 연속 충돌이 센서도 본다). 그 대신 그런 빠른 몸이 센서에서 나갈 때의 `onLeave`는 한 걸음 늦을 수 있다.
- 사건이 나는 쌍:

| 쌍 | 사건 |
|---|---|
| 한쪽이 dynamic | 언제나(센서끼리도) |
| 센서와 kinematic | 난다(움직이는 발판이 문턱 센서를 지날 때) |
| static끼리 | 없다 |
| kinematic과 static | 없다(센서가 kinematic 쪽에 있어도) |
| 센서 아닌 kinematic끼리 | 없다 |
| `ignore`로 거른 쌍 | 없다 |

### 8.2 언제 부르나, 어떤 차례로

- **2단계 바로 뒤, `px.run`의 함수 앞**에 부른다. 그래서 같은 프레임의 `px.run`과 `update`는 맞은 뒤의 상태(점수, 지운 적)를 본다.
- 차례: 세계를 만든 순서 → 걸음 → 걸음 안에서는 떨어짐을 모두 먼저, 그다음 닿음 → 저마다 객체를 만든 순서로 쌍마다 → 쌍 안에서는 먼저 만든 객체가 먼저.
- 한 쌍의 두 객체가 **저마다** 자기 함수를 받는다. 공의 `onHit`은 `(me = 공, other = 바닥)`, 바닥의 `onHit`은 `(me = 바닥, other = 공)`이다. 한쪽에만 함수를 달아도 된다.

### 8.3 법선 `(nx, ny)`

- **상대에서 나를 향하는** 단위 법선이다(세계의 좌표).
- 바닥 위에 내려앉은 공의 `onHit`은 `(0, -1)`, 바닥의 것은 `(0, 1)`이다.
- 센서가 낀 쌍은 `(0, 0)`이다.
- 받지 않아도 된다: `func(me, other)`.

법선으로 부딪힌 쪽을 안다(중력이 아래일 때):

| 내 `onHit`의 법선 | 뜻 |
|---|---|
| `ny < -0.7` | 내가 상대 위에 내려앉았다(밟기) |
| `ny > 0.7` | 내 머리가 상대의 아래에 부딪혔다 |
| `math.abs(nx) > 0.7` | 옆으로 부딪혔다(벽) |

### 8.4 함수 안에서 해도 되는 것

- `remove()`, `setBody`, `removeBody`, 새 객체, `Group.add`, `setLayer`, `px.goto`는 안전하다. 새 객체는 `me`의 씬(또는 층)에 생긴다.
- 차례가 오기 전에 쌍의 어느 한쪽이 빠지거나(`remove()`) 몸을 떼거나 바꿨거나 다른 목록으로 옮겼으면(`Group.add`, `setLayer`) 그 쌍은 건너뛴다. 다만 한 쌍에서 먼저 불린 쪽이 자기를 지우거나 옮겨도 상대는 불린다.
- `me.getDx()` 등은 이 프레임의 걸음이 다 끝난 뒤의 값이다(튄 뒤의 속도일 수 있다).
- 함수에서 오류가 나면 다른 함수처럼 그 프레임에서 멈춘다.

### 8.5 `onLeave`가 오지 않는 때

몸이 없어지거나 세계를 옮기면 닿아 있던 것은 `onLeave` 없이 끝난다: `remove()`, `removeBody`, `setBody`로 바꾸기, `Group.add`·`setLayer`. 센서 안에 있는 것의 수를 `onHit`·`onLeave`로 세는 프로그램은 이때 수를 직접 고친다(또는 리스트에 넣고 `getBody() == nil`인 것을 거른다).

크기가 0이 되는 것은 다르다: 모양이 없어지며 `onLeave`가 오고, 다시 크기가 생기면 `onHit`이 온다(10.1).

## 9. 이름표와 `ignore`

```lua
drop.setTag('spray').setBody('dynamic', {ignore = {'spray', 'block', 'goal'}})
```

- 이름표는 문자열 또는 `nil`(처음 값)이다. 프로그램이 상대를 가릴 때(`other.getTag()`) 쓰고, 몸의 `ignore`가 본다.
- `ignore`의 이름표를 가진 몸과는 부딪힘도 사건도 없다. **어느 한쪽이 걸면** 된다. 자기 이름표를 넣으면 같은 무리끼리 지나간다(파편, 물방울, 아군 총알).
- 이름표나 `ignore`를 바꾼 뒤에는 그것이 다음 걸음부터 적용된다. `ignore`는 `setBody`를 다시 불러 바꾼다.
- 몸은 서로 다른 이름표를 실행 동안 **63개까지** 가린다. 몸이 쓰는 이름(몸이 있는 객체의 이름표, `ignore`의 이름)이 쓰인 차례대로 자리를 받고, 몸이 없어져도 돌려주지 않는다. 64번째 이름을 몸이 쓰면 오류다:
  - 몸이 있는 객체에 `setTag`: `Rect.setTag: bodies tell 63 tags apart, and this is a new one past them`
  - 그런 이름의 객체에 `setBody`: `Rect.setBody: bodies tell 63 tags apart, and its tag is past them`
  - `ignore`에 그런 이름: `argument 2 of Rect.setBody: ignore[1]: bodies tell 63 tags apart, and 'u' is past them`
- 몸 없는 객체의 이름표는 수에 한이 없고 그 자리를 쓰지 않는다. 그래서 `'enemy-{id}'`처럼 객체마다 다른 이름표는 몸 없는 객체에만 쓴다. 몸이 있는 객체는 무리의 이름(`'enemy'`)을 쓰고, 객체를 가릴 때는 `isSame`이나 리스트를 쓴다.

## 10. 모양의 세부와 엔진의 한계

### 10.1 몸의 모양

- 몸의 모양은 판정 모양에 객체 자신의 배율(뒤집기 포함)을 곱한 것이다. 원은 가로세로 배율이 다르면 내접 8각형이다.
- 크기·배율·판정 모양이 바뀌면 다음 걸음에 몸의 모양도 바뀐다. 닿아 있던 것은 사건 없이 그대로 닿아 있다(커지는 풍선이 상자를 밀어낸다).
- **크기 0**: 반폭·반높이나 반지름이 0.05점보다 작은 모양은 모양이 없는 몸이다. 무엇과도 부딪히지 않고(닿아 있던 것은 `onLeave`), dynamic이면 중력과 속도대로 움직인다. 다시 크기가 생기면 모양이 돌아온다(겹친 것에 `onHit`). `setScale(0)`으로 잠깐 사라지는 몸을 만들 수 있다.
- 아주 작은 다각형(작은 원의 8각형 등)은 엔진이 꼭짓점을 합쳐 다각형이 못 되면 그 둘레의 상자가 된다. 그 상자가 가로나 세로 1점을 넘으면(`setHitPolygon`의 길고 가는 쪼가리) 상자는 너무 크므로 모양이 없는 몸이다(위의 크기 0과 같다).
- `Polygon`, `Star`, `Heart`의 몸은 처음에는 점 격자의 상자다. 꼭짓점 모양대로 부딪히게 하려면 `setHitPolygon`(3장)을 쓴다(볼록 8꼭짓점까지). 둥근 것은 `setHitCircle`.
- `setHitPolygon`의 몸은 그 다각형이고, 객체의 배율(뒤집기 포함)과 기준점을 따른다. 원과 다각형 사이를 오가거나 `resetHitShape`로 돌아가면 다음 걸음에 엔진의 모양이 바뀐다.

### 10.2 빠르기와 연속 충돌

- 빠르기는 초당 100000점까지다. 더 빠른 값은 엔진이 줄인다.
- 연속 충돌(빠른 몸이 얇은 벽을 뚫지 않게 하는 것)은 **dynamic 몸과 static 몸 사이에만** 있다.
  - 빠른 dynamic 몸끼리, 또는 kinematic과 dynamic 사이는 한 걸음(1/240초)에 제 크기보다 많이 가면 지나칠 수 있다. 걸음은 FPS와 상관없이 1/240초라, 지름 8점의 공은 초당 약 1900점까지 서로 지나치지 않는다.
  - 센서가 붙은 빠른 몸은 한 걸음에 지나친 몸을 보지 못한다(센서 쪽이 느리고 빠른 dynamic이 지나가는 경우는 8.1처럼 본다).
- 그래서 총알은 몸 없이 `hits`로 보거나, 넉넉한 크기로 만들거나, 벽은 static으로 만든다.

### 10.3 큰 값

- 중력, 속도 같은 값은 ±백만 안으로 잘라 엔진에 준다.
- kinematic의 초당 변화량 등으로 자리가 끝없는 값이 되거나 그 세계의 원점(부모의 좌표)에서 백만 점 넘게 가면 그 몸은 **쉰다**: 부딪힘도 사건도 없다. 돌아오면 그때 객체의 자리에서 객체의 속도로 다시 움직인다(kinematic은 돌아온 프레임에 옮김이 없다).

### 10.4 엔진의 성질

- 회전 적분: 엔진은 걸음마다 `atan(h · ω)`만큼 돈다(`h` = 1/240초). 그래서 `setDrot(90)`인 dynamic 몸이 3초 뒤 정확히 270도가 아니라 269.97도쯤이다. 정확한 각도가 필요한 회전은 kinematic이나 몸 없는 객체로 한다.
- 겹침 허용(slop)은 0.08점이다. 쌓인 상자는 서로 0.08점쯤 파고든 채 쉰다.
- `bounce`의 문턱: 초당 16점(1m/s)보다 느리게 부딪히면 `bounce = 1`이어도 튀지 않는다(엔진의 기본. [pixel-물리엔진.md 11.5](../discussion/pixel-물리엔진.md)에 제안으로 남겼다).
- 같은 빌드, 같은 입력이면 결과가 늘 같다. 엔진은 작업자 스레드(코어 수, 6개까지)로 걸음을 나눠 돌지만, 스레드가 몇이든 자리·사건·그림이 같다. 다른 컴파일러·다른 CPU에서는 부동소수의 차이로 달라질 수 있다.
- 몸이 많을수록 비싸다. 이 PC(i7-10700F)에서 깨어 있는 몸 2000개가 프레임당 물리 약 1.7ms, 4200개가 약 3.5ms(60FPS, 4걸음)다. 잠든 몸은 거의 들지 않는다. 깨어 있는 dynamic 몸이 수천이면 상태 표시의 `update`를 본다(11.1).

## 11. 상태 표시와 오류 메시지

### 11.1 상태 표시

창에서 **백틱(`)** 키(창 없는 모드는 `--overlay`)를 누르면 상태 표시가 켜지고, 몸의 모양을 테두리로 보인다.

| 색 | 것 |
|---|---|
| 회색 | static |
| 파랑 | kinematic |
| 초록 | dynamic |
| 노랑 | 센서 |
| 흰색 | 몸 없이 `setHitBox`·`setHitCircle`·`setHitPolygon`으로 정한 판정 모양(`hits`가 보는 자리) |

- 몸의 테두리는 그리는 때의 객체 값(`wave` 없이)으로 그린다. 그 프레임에 프로그램이 바꾼 것은 다음 걸음에 몸에 가므로, 그만큼 엔진의 몸보다 앞설 수 있다.
- 판에 `bodies N  worlds M` 줄이 나온다(몸이 있을 때만): 물리 몸의 수와 세계의 수.
- `update`는 물리의 걸음과 사건, 프로그램의 `update`, 타이머를 합친 시간이고, `draw`는 합성의 시간이다. 물리가 무거운지는 몸을 줄여 보거나 `update`의 변화를 본다.
- 판정이 이상할 때 가장 먼저 켜 본다: 기준점 때문에 비켜 간 모양, 그룹이 달라 부딪히지 않는 몸, 그림보다 큰 상자가 보인다.

### 11.2 오류 메시지

| 잘못 | 메시지 |
|---|---|
| 종류 | `argument 1 of Rect.setBody must be 'dynamic', 'static' or 'kinematic' (got 'dinamic')` |
| opts | `argument 2 of Rect.setBody must be a dict (got num)`, `argument 2 of Rect.setBody has an unknown key 'bounse' (the keys are bounce, friction, damping, rotate, sensor, oneWay, ignore, gravityScale, onHit, onLeave)` |
| 값 | `argument 2 of Rect.setBody: bounce must be 0 or more and less than math.HUGE (got -1)`, `…: rotate must be true or false (got 1)`, `…: gravityScale must be a finite number (got inf)`, `…: onHit must be a func (got 3)`, `…: ignore must be a list of tags (got 'a')`, `…: ignore[1] must be a str (got 3)` |
| 종류에 맞지 않는 키 | `argument 2 of Rect.setBody: oneWay is for a 'static' or 'kinematic' body (a platform)`, `…: rotate is for a 'dynamic' body` (`damping`, `gravityScale`도) |
| 움직이지 않는 몸 | `Rect.setDx on a static body, which does not move (a kinematic body does)`, `Rect.setDrot on a dynamic body that does not turn (setBody with rotate = true)` |
| `shift` | `Rect.shift of x, y or rot on a dynamic body, which the physics moves (setDx ..., or a kinematic body)`, `Rect.setBody('static') while its shift changes x, y or rot; stopShift first (or a 'kinematic' body)` |
| 끝없는 값 | `argument 1 of Rect.setX must not be nan or math.HUGE on an object with a body (got nan)`, `Rect.setBody on an object whose x, y, rot or scale is nan or math.HUGE`, `argument 2 of pixel.setGravity must not be nan or math.HUGE (got inf)` |
| 세계 | `Rect.setBody: no more physics worlds (bodies in at most 128 lists at once)` |
| 이름표 | 9장 |
| 판정 | `argument 1 of Rect.hits must be an obj (got num)`, `argument 1 of Rect.setHitBox must be 0 or more and less than math.HUGE (got -1)`, `argument 1 of Rect.setTag must be a str or nil (got 5)` |
| 그룹 | `field 'hits' not found in Group obj`, `argument 1 of Rect.hits is a Group, which has no shape of its own; ask its children` |
| 메모리 | 사건을 모으다가 메모리가 모자라면 그 프레임의 사건 단계에서 `not enough memory`로 멈춘다(사건을 몰래 잃지 않는다). `isOnGround`도 같다 |

메시지의 `Rect`는 그 객체의 종류(`Circle`, `Image`, 사용자의 클래스 이름 …)로 바뀐다.

## 12. 요령과 패턴

### 12.1 플랫포머의 주인공

```lua
let hero = px.Rect(12, 18, '#7fd650').setXY(40, 200).setTag('hero')
hero.setBody('dynamic', {friction = 0})        -- 돌지 않고, 벽에 붙지 않는다

px.run(func(dt)
    let vx = 0
    if px.down('left') then vx -= 130 end
    if px.down('right') then vx += 130 end
    hero.setDx(vx)                             -- 가로 속도는 프로그램이 정하고
    if px.pressed('a') and hero.isOnGround() then
        hero.setDy(-380)                       -- 세로는 점프만 주고 나머지는 중력에 맡긴다
    end
end)
```

- `rotate`를 켜지 않으면(처음 값) 넘어지지 않는다.
- `friction = 0`이면 벽에 밀착한 채 떨어질 때 벽에 걸리지 않는다. 대신 바닥에서 멈추는 것은 `setDx(0)`이 한다.
- 뛰기를 짧게 끊으려면(버튼을 일찍 떼면 낮게) `px.released('a')`에서 `getDy() < 0`이면 `setDy(getDy() * 0.5)`.
- 밟기: 주인공의 `onHit`에서 `other.getTag() == 'enemy' and ny < -0.7`이면 밟은 것이다(8.3).

### 12.2 동전과 구역 (센서)

```lua
let coin = px.Circle(4, '#f7d84a').setXY(120, 150).setTag('coin')
coin.setBody('static', {sensor = true, onHit = func(me, other)
    if other.getTag() == 'hero' then
        me.remove()
        score += 1
    end
end})
coin.wave({time = 1, scaleX = 0.2}, px.INF)     -- 도는 것처럼(그림만, 몸은 그대로)
```

- 센서는 밀어내지 않으므로 static이어도 된다. 움직이는 센서는 kinematic(발판이 문턱을 지날 때 사건이 난다).
- 구역 안의 몸을 세려면 `onHit`에서 리스트에 넣고 `onLeave`에서 빼고, 그 사이에 지워진 것(`getBody() == nil`)은 거른다(8.5).

### 12.3 움직이는 발판 (kinematic)

```lua
let lift = px.Rect(60, 8, '#50a0ff').setXY(100, 200).setBody('kinematic', {oneWay = true})
lift.shift({{time = 2.5, x = 220}, {time = 2.5, x = 100}}, px.INF)
```

- 탄 몸은 마찰로 함께 간다. 주인공이 `friction = 0`이면 승강대의 가로 움직임에 끌려가지 않으므로, 가로로 움직이는 발판 게임에서는 주인공의 마찰을 조금 주거나 발판의 `getDx()`를 주인공의 `setDx`에 더한다.
- 도는 날개: `px.Rect(80, 6, '#ff8040').setXY(240, 160).setBody('kinematic').setDrot(90)`.
- 흔들리는 받침: `shift`의 `x`와 `rot`을 짧게 오가게 하면 그 위에 쌓인 것들이 함께 흔들린다(31-quake-tower의 지진).

### 12.4 쌓기와 무너짐

```lua
func crate(x, y)
    return px.Rect(18, 18, '#c98a4b').setXY(x, y).setTag('crate')
        .setBody('dynamic', {rotate = true, friction = 0.6})
end
```

- 쌓는 것은 `rotate = true`로 해야 기울고 넘어진다. 마찰이 크면(0.6~0.9) 탑이 오래 선다.
- 무거운 것을 만들려면 크게 만든다(질량은 넓이에 비례). 같은 크기에서 더 무겁게 할 수는 없지만 `gravityScale`을 키우면 더 세게 떨어진다(쇠모루).
- 쌓인 것을 그 자리에 굳히기: `b.setBody('static', {friction = 0.6})`. 위에 얹힌 것은 그대로 그 위에 있다.

### 12.5 카메라와 스크롤

- 세계 전체를 그룹 하나에 넣고(6.2의 `put`), 그룹을 옮겨 스크롤한다: `world.setY(camY)`. 몸은 그룹 좌표에서 움직이므로 물리는 영향을 받지 않는다.
- 화면 흔들기는 `world.wave({time = 0.05, y = 3}, 3)`: 그림만 흔들리고 물리는 그대로다.
- HUD는 `setLayer('ui')`에 둔다. `ui` 층은 다른 세계라 게임의 몸과 부딪히지 않는다.
- 클릭으로 고르기는 `hitsPoint(px.mouseX(), px.mouseY())`: 그룹 안에서도 화면 좌표 그대로다.

### 12.6 탑다운 게임

```lua
px.setGravity(0, 0)                               -- 처음 값
let car = px.Rect(10, 16, '#e04040').setXY(120, 80)
    .setBody('dynamic', {damping = 3, rotate = true, bounce = 0.3})
```

- 중력 없이 `damping`으로 미끄러지다 멈춘다. `damping = 3`이면 1초에 속도가 약 1/20이 된다(`e^-3`).
- 방향키로 `setDx`, `setDy`를 더해 가속한다: `car.setDx(car.getDx() + ax * dt)`.

### 12.7 중력을 바꾸기

- 바람: `px.setGravity(wind, 900)`. 가로 성분이 모든 dynamic 몸을 민다(잠든 것도 깨어난다).
- 중력 뒤집기: `px.setGravity(0, -900)`. `isOnGround`는 천장을 땅으로 본다.
- 몸마다 다르게: `gravityScale = 0`(떠 있는 풍선), `0.5`(가벼운 판), `-0.2`(천천히 떠오르는 거품).

### 12.8 장식 입자

```lua
func splash(x, y)                                -- (x, y)에서 튀는 물방울 여덟
    for _ = 1, 8 do
        let d = px.Circle(1, '#a0d8ff').setXY(x, y).setTag('spray')
        d.setBody('dynamic', {ignore = {'spray', 'crate', 'goal'}})
        d.setDx(math.random(-80, 80)).setDy(math.random(-160, -60))
        d.removeAfter(1)
    end
end
```

- `ignore`로 무리끼리, 그리고 게임의 몸과 부딪히지 않게 하면 사건도 내지 않고 게임을 방해하지 않는다.
- 아주 많은 입자는 몸 없이 초당 변화량으로만 움직이는 편이 싸다.

### 12.9 몸 없는 판정과 섞어 쓰기

- 슈팅의 총알처럼 빠wlrma르고 많은 것은 몸 없이 `hits`로 본다(연속 충돌이 필요 없고, 세계와 상관없다).
- 몸이 있는 객체도 `hits`로 볼 수 있다. 사건의 차례에 기대지 않고 "지금 겹쳐 있나"만 알고 싶을 때 편하다.
- 몸에 장식을 붙이기: 장식은 몸 없는 객체로 두고 `px.run`에서 몸의 자리(`getX`, `getY`, `getRot`)를 따라가게 한다. 몸과 장식을 한 그룹에 묶어 그룹을 움직이는 식은 맞지 않는다: 몸이 그룹의 자식이 되면 그 그룹의 세계로 가서 바깥의 몸과 부딪히지 않는다(6.1).

## 13. 없는 것, Solar2D와 견주기

| Solar2D | pixel |
|---|---|
| `physics.start()`, `physics.setScale` | 없다. 늘 켜져 있고 단위는 점이다 |
| `physics.setGravity(gx, gy)` | `px.setGravity(gx, gy)`(점/초²) |
| `physics.addBody(obj, 'dynamic', {…})` | `obj.setBody('dynamic', {…})` |
| `physics.removeBody(obj)` | `obj.removeBody()` |
| `isSensor = true` | `sensor = true` |
| `isFixedRotation = true` | `rotate = false`(처음 값) |
| `linearDamping` | `damping` |
| `bounce`, `friction` | 같은 이름 |
| `gravityScale` | 같은 이름 |
| `filter = {categoryBits, maskBits}` | 이름표와 `ignore` |
| `collision` 사건의 `began` / `ended` | `onHit` / `onLeave` |
| `isBullet` | 없다. dynamic과 static 사이는 늘 연속 충돌 |
| 한쪽 발판(`preCollision`에서 `contact.isEnabled = false`) | `oneWay = true` |
| `setLinearVelocity(vx, vy)`, `getLinearVelocity()` | `setDx`, `setDy`, `getDx`, `getDy` |
| 물리 세계 하나 | 직접 부모의 목록마다 세계 하나 |

아직 이른 것으로 미룬 것(규격 9장): 힘·충격(`push`. 지금은 속도를 직접 바꾼다), 관절, 광선 검사(`rayCast`), 영역 묻기(지금은 `hits`·`hitsPoint`로 대신한다), 타일 격자의 정적 몸(사슬 모양, 이음새), 몸마다 밀도(지금은 질량이 넓이에 비례), 사건의 닿은 점과 세기, 연속 충돌을 몸마다 켜기(총알), 세계마다 중력.

그 밖에 지금 없는 것: 오목한 모양과 여러 조각의 몸(`setHitParts`, 3장), 회전 감속(`angularDamping`), `oneWay`에서 내려오기(4.5), kinematic 순간 이동(5장).

luasopia와 다른 점: luasopia에는 물리가 없고 `isHit`류의 겹침 검사가 있었다. 그 자리가 `hits`다.

### 예제

| 예제 | 보여 주는 것 |
|---|---|
| [29-physics](../examples/pixel-ex/29-physics/main.sf) | 기능을 하나씩: static 벽과 `oneWay` 선반, 튀는 판, 돌지 않는 주인공과 `isOnGround`, 쌓인 상자, kinematic 승강대, 동전과 구역 센서, 법선으로 머리 박기, 몸 없는 `hits`, 중력 뒤집기 |
| [31-quake-tower](../examples/pixel-ex/31-quake-tower/main.sf) | 물리를 많이 쓰는 게임: 카메라 그룹 세계, 지진(kinematic 받침의 `shift`), 바람(`setGravity`), 목표 센서와 `onHit`/`onLeave`로 센 무리, `gravityScale`, `setBody('static')`로 굳히기, `ignore`의 물보라 |
| [30-ore-sorter](../examples/pixel-ex/30-ore-sorter/main.sf), [30-physics-storm](../examples/pixel-ex/30-physics-storm/main.sf) | 물리를 쓰는 다른 예제 |
