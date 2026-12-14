# pixel의 충돌 판정과 물리

2026-12-04. 사용자: "충돌판정을 포함한 물리엔진을 pixel에 구현할 방법을 설계해줘. solar2d의 물리엔진을 참고하되 필수 기능만 골라서 구현하고 사용법은 더 간단하면 좋겠어. 설계안을 agy와 codex의 비교를 받아줘". 1~5장은 Claude의 설계 초안이고, 7장이 agy와 Codex(effort high)의 검토, 8장이 검토를 반영한 설계다. 초안과 다른 곳은 8장이 앞선다. 같은 날 사용자가 엔진 A(Box2D)로 정했다("A안으로 가고 다 구현이 되면 codex와 agy의 검토도 받아줘"). 10장이 구현, 11장이 구현의 검토다. 규칙의 기준은 [규격 5.5](../규격.md)다.

## 1. Solar2D의 물리 (참고한 것)

Solar2D(옛 Corona)의 `physics`는 Box2D 2.x를 감싼 것이다. 쓰는 차례:

```lua
local physics = require("physics")
physics.start()
physics.setGravity(0, 9.8)                       -- m/s², 픽셀은 setScale(30)으로 미터에 맞춘다
physics.addBody(crate, "dynamic", {density = 1, friction = 0.3, bounce = 0.2})
physics.addBody(ground, "static", {friction = 0.5})
physics.addBody(ball, {radius = 10, bounce = 0.8})
crate:setLinearVelocity(100, 0); crate:applyLinearImpulse(0, -20, crate.x, crate.y)
local function onCollision(self, event)
    if event.phase == "began" then ... elseif event.phase == "ended" then ... end
end
crate.collision = onCollision; crate:addEventListener("collision")
```

| 묶음 | Solar2D |
|---|---|
| 세계 | `start`, `pause`, `stop`, `setGravity`, `setScale`(픽셀/미터), `setDrawMode`(디버그), `setTimeStep`, 반복 횟수 |
| 몸 | `addBody(obj, type, element…)`, `removeBody`. 종류 `dynamic`·`static`·`kinematic` |
| 모양(element) | 사각형(객체 크기, 또는 `box`), 원(`radius`), 볼록 다각형(`shape`, 8꼭짓점까지), 외곽선(`outline`), 체인, 한 몸에 여러 element |
| 재질 | `density`, `friction`, `bounce` |
| 몸의 성질 | `isSensor`, `isBullet`(연속 충돌), `isFixedRotation`, `gravityScale`, `linearDamping`, `angularDamping`, `isSleepingAllowed`, `isAwake`, `isBodyActive` |
| 움직이기 | `setLinearVelocity`, `getLinearVelocity`, `angularVelocity`, `applyForce`, `applyLinearImpulse`, `applyTorque`, `applyAngularImpulse` |
| 거르기 | `filter = {categoryBits, maskBits, groupIndex}` (16비트) |
| 사건 | `collision`(`began`·`ended`, 상대, element 번호), `preCollision`(접촉을 끌 수 있다: 한쪽으로만 지나가는 발판), `postCollision`(힘) |
| 그 밖 | 관절 10여 종(`newJoint`), `rayCast`, `queryRegion`, `reflectRay` |

Solar2D를 쓰며 흔히 걸리는 것:
- 충돌 사건 안에서 몸을 지우거나 바꾸면 안 된다(`timer.performWithDelay(1, …)`로 미룬다).
- 미터 단위와 `setScale`, `density`로 정해지는 질량이 직관적이지 않다.
- 몸을 넣은 그룹을 옮기면(카메라) 몸들은 같은 그룹 안에 있어야 한다.
- 플랫폼 게임의 주인공이 벽에 달라붙거나(마찰), 타일 이음새에 걸린다(유령 충돌).
- 거르기의 비트 마스크는 초보에게 어렵다.

## 2. pixel의 조건

- **그림이 바이트까지 같다**(규격 3장, 시험의 CRC): 같은 입력이면 같은 결과. 시험은 창 없는 모드에서 프레임의 CRC를 맞춘다. 물리도 결정적이어야 한다(스레드 수, 기계와 상관없이 같은 빌드면 같게).
- **시간은 프레임으로 센다**: `dt`는 늘 `1 / FPS`, `FPS`는 1~240. 초당 변화량은 "FPS를 30, 60, 120으로 바꿔도 같은 시간에 같은 자리"(규격 5.1)를 지킨다.
- **단위는 점과 초**: 자리는 점, 속도는 점/초(`setDx`), 각도는 도.
- **코어는 SDL이 없는 C11**(`px_dobj.c` 등), `-Wall -Wextra -Werror`. 내려받아 넣은 C 라이브러리는 `dr_mp3`가 있다(고치지 않고 넣음).
- **스크롤은 그룹을 옮겨서 한다**(카메라가 없다). 객체는 그룹 안에 있을 수 있고 그룹은 돌고 늘어난다.
- **기준점**(5장, 2026-12-03): 객체의 `(x, y)`는 기준점, 돌기도 기준점을 축으로.
- **변화량, `shift`, `wave`**: `wave`는 그리는 모양만 바꾸고 값은 그대로다. `shift`와 `setDx`는 값을 바꾼다.
- **콜백**: 사전으로 넘기는 `onEnd`(`shift`, `play`), 상속한 클래스의 메서드 `update(dt)`(`true`를 돌려주면 `remove()`).
- **예제가 직접 만든 충돌**: `04-game1-인베이더`·`05-game2`·`06-game3`의 `overlap(ax, ay, aw, ah, bx, by, bw, bh)`, `08-platformer`의 타일 겹침 `hits(x, y)`, `02-breakout`의 `hitBrick()` 등. 가장 흔한 것은 **두 상자가 겹치는가**와 **타일에 겹치는가**다.
- 규격 9장에 남은 것: 부딪힘 검사(`a.hits(b)`), 부딪힘에서 빼기(`nohit`), 이름표(`tag`), 객체 누르기(`onTap`)의 히트 판정.

## 3. 제안: 두 층

1. **겹침 검사**(물리 없이): `a.hits(b)`. 슈팅·퍼즐처럼 움직임은 직접 하고 맞았는지만 알면 되는 게임.
2. **물리 몸**: `obj.setBody(kind [, opts])`. 중력, 부딪혀 멈추기·튀기, 미끄러짐, 사건. 플랫폼·공 게임.

둘은 같은 **판정 모양**(3.1)을 쓴다.

### 3.1 판정 모양

- 처음 모양은 객체의 종류에서 온다:
  - `Circle`: 원(반지름 `r + 0.5`, 점 격자 `2r + 1`을 덮는 원).
  - 그 밖(`Rect`, `Image`, `ImageRegion`, `Sprite`, `DotMap`, `Text`, `Shape`와 그 종류): 점 격자(`getWidth() × getHeight()`)의 사각형.
  - `Group`: 모양이 없다(검사와 몸이 안 된다, 오류).
- 모양은 객체와 함께 옮겨지고 돌고 늘어난다: 기준점, `rot`, `scaleX`·`scaleY`, 부모 그룹들의 변환(그리기와 같은 `world` 변환, 규격 3장). 돌린 사각형은 돌린 사각형으로 친다. 고르지 않게 늘인 원을 어떻게 볼지는 3.6의 질문 5다.
- 크기를 바꾸면(`setText`, `setRadius`, `setScale`, 프레임) 모양도 따라간다(매번 지금 값으로 계산).
- **판정 상자를 따로**: 그림보다 작게 맞게 하려면 `opts`의 `w`, `h`(사각형) 또는 `r`(원)과 `dx`, `dy`(가운데에서 비낀 자리). luasopia의 `setHitCircle`·`setHitPoint`와 같은 몫. 메서드로는 `obj.setHitBox(w, h [, dx, dy])`, `obj.setHitCircle(r [, dx, dy])`(3.6의 질문 4).
- 꼭짓점 도형(`Shape`)의 꼭짓점을 그대로 쓰는 볼록 다각형은 나중(9장).

### 3.2 겹침 검사

```lua
if bullet.hits(enemy) then enemy.remove() end
for e in enemies do if ship.hits(e) then gameOver() end end
```

| 메서드 | 뜻 |
|---|---|
| `a.hits(b)` → `true`/`false` | 두 판정 모양이 겹치는가(경계만 닿는 것은 겹침이 아니다). 둘 다 화면(씬)의 좌표로 바꿔 본다. 다른 씬에 있거나, 숨겼거나(`hide`), 빠진(`remove`) 객체도 모양으로만 본다(3.6의 질문 6) |

- 사각형끼리(돌린 것 포함)는 분리축, 원과 사각형은 가장 가까운 점, 원끼리는 거리.
- 점 하나가 맞았는지(`px.mouseX()`)는 `obj.hitsPoint(x, y)`(3.6의 질문 4).

### 3.3 물리 몸: 쓰는 법

```lua
px.setGravity(0, 900)                                   -- 점/초², 처음은 (0, 0)

let ground = px.Rect(480, 20, '#3a5').setXY(240, 310).setBody('static')
let ball = px.Circle(6, '#fd4').setXY(100, 50).setBody('dynamic', {bounce = 0.8})
let hero = Hero().setXY(60, 200).setBody('dynamic', {friction = 0, tag = 'hero',
    onHit = func(me, other) if other.getTag() == 'coin' then other.remove() end end})
let coin = px.Image('coin.png').setXY(300, 250).setBody('static', {sensor = true, tag = 'coin'})
let lift = px.Rect(40, 8).setXY(200, 200).setBody('kinematic').setDx(40)

-- 점프: 속도는 setDx·setDy 그대로
if px.pressed('a') and hero.onGround() then hero.setDy(-360) end
```

| 메서드 | 뜻 |
|---|---|
| `px.setGravity(gx, gy)`, `px.getGravity()` → `{x, y}` | 중력(점/초²). 처음 `(0, 0)`: 위에서 보는 게임은 그대로, 옆에서 보는 게임은 정한다 |
| `obj.setBody(kind [, opts])` | 몸을 단다. `kind`는 `'dynamic'`(힘을 받아 움직인다), `'static'`(움직이지 않는다), `'kinematic'`(정한 속도로만 움직이고 밀리지 않는다: 움직이는 발판). 다시 부르면 바꾼다. 객체를 돌려준다 |
| `obj.removeBody()` | 몸을 뗀다(객체는 그대로) |
| `obj.hasBody()` → 종류 문자열 또는 `nil` | |
| `obj.onGround()` → `true`/`false` | 아래쪽(중력의 반대쪽이 법선인) 접촉이 있는가. 중력이 0이면 늘 `false` |
| `obj.getTag()` | `opts.tag` (없으면 `nil`) |

`opts`(사전, 모두 생략 가능):

| 키 | 처음 값 | 뜻 |
|---|---|---|
| `bounce` | 0 | 튀는 정도 0~1(1이면 같은 속도로 튄다). 두 몸 중 큰 값 |
| `friction` | 0.3 | 미끄러짐을 막는 정도 0 이상. 두 몸의 곱의 제곱근(Box2D와 같다) |
| `density` | 1 | 무게 = density × 넓이(점²). dynamic끼리 밀 때만 뜻이 있다 |
| `rotate` | `false` | `true`면 부딪혀 돈다(공, 굴러가는 상자). 처음은 돌지 않는다(점 그림 게임에 흔한 것) |
| `sensor` | `false` | 겹침만 알리고 밀어내지 않는다(동전, 구역) |
| `oneWay` | `false` | (static·kinematic) 아래에서는 지나가고 위에서만 선다(발판) |
| `tag` | `nil` | 이름표(문자열). 거르기와 사건에 쓴다 |
| `ignore` | `nil` | 부딪히지 않을 이름표의 리스트: `{'bullet', 'hero'}`. 한쪽이 상대를 거르면 둘은 지나간다(사건도 없다) |
| `gravity` | 1 | 중력을 받는 배수(0이면 떠 있다) |
| `w`, `h`, `r`, `dx`, `dy` | 객체에서 | 판정 모양(3.1) |
| `onHit` | `nil` | `func(me, other)`: 닿기 시작한 프레임에 한 번. `true`를 돌려주면 `me`를 `remove()`한다(총알) |
| `onPart` | `nil` | `func(me, other)`: 떨어진 프레임에 한 번 |

- **속도는 `setDx`, `setDy`, `setDrot`이다.** 몸이 있으면 이 값을 물리가 쓰고 바꾼다(중력, 부딪힘). 점프는 `setDy(-360)`, 멈춤은 `setDx(0)`. Solar2D의 `setLinearVelocity`·`applyLinearImpulse`에 해당한다. 무게를 따르는 밀기 `obj.push(ix, iy)`(충격량: 속도에 `i / 무게`를 더한다)는 질문 7.
- **자리**: 물리가 `x`, `y`(와 `rotate`면 `rot`)를 바꾼다. 몸의 가운데는 판정 모양의 가운데이고, 기준점이 가운데가 아니면 그만큼 비켜 `x`, `y`를 쓴다. `setX`로 옮기면 순간 이동(속도는 그대로).
- `setDalpha`, `setDscaleX`·`Y`는 지금처럼 값을 바꾼다(배율이 바뀌면 모양도).
- `shift`: static·kinematic에는 그대로(발판을 길을 따라 옮기기). dynamic에 걸면 그 프레임의 자리를 순간 이동으로 친다(3.6의 질문 8).
- `wave`, `flash`, `blink`: 그리는 모양만 바꾸므로 물리와 상관없다.
- `remove()`하면 몸도 빠진다(`onPart`는 부르지 않는다).

### 3.4 세계와 차례

- **같은 목록 안의 몸끼리만 부딪힌다**: 같은 그룹의 자식끼리, 또는 그룹에 없는 같은 씬(층)의 객체끼리. 그 목록의 좌표에서 계산한다. 그래서 `world` 그룹을 옮겨 스크롤해도(카메라) 물리는 그대로다. 그룹을 돌리거나 늘이면 그 안의 세계 전체가 돌고 늘어 보인다(중력도 그 좌표의 아래). Solar2D의 "몸은 같은 그룹에"를 규칙으로 만든 것.
- 숨은 씬의 몸은 멈춰 있다(7.3의 다른 움직임과 같다).
- **언제**: 7장의 2(초당 변화량과 같은 단계)에서, 몸이 없는 객체가 한 프레임 움직인 다음 몸들을 한 프레임 나아간다. **사건(`onHit`, `onPart`)은 7장의 5에서** `shift`·`wave`·`play`의 `onEnd` 앞에 부른다. 차례: 닿은 쌍마다, 쌍은 (앞서 만든 객체, 나중 객체) 순으로 정렬해 앞의 객체의 콜백, 뒤의 객체의 콜백.
  - 그래서 사건 안에서 몸을 지우고 바꾸고 새로 만들어도 된다(Solar2D처럼 미룰 필요가 없다). 바뀐 것은 다음 프레임의 걸음부터.
- **고정된 물리 시간**: 몸들은 **1/240초 걸음**으로 나아간다. 프레임 `f`까지의 걸음 수는 `floor(f · 240 / FPS)`(정수 셈). 그래서 FPS 30, 60, 120에서 같은 시각에 같은 자리다(5.1의 원칙). 240을 나누지 않는 FPS(예: 50)는 프레임마다 걸음 수가 4나 5로 바뀐다(결정적).
- 걸음마다: 중력 → 속도 → 접촉 풀기(아래 4장) → 자리. 빠른 몸이 얇은 벽을 지나가지 않게, 한 걸음에 가장 작은 몸의 반보다 더 움직이는 몸이 있으면 그 걸음을 더 나눈다(연속 충돌 대신).
- 잠자기(sleep)는 두지 않는다(몸이 수백 개를 넘는 게임은 대상이 아니다. 9장).

### 3.5 오류와 경계

- `setBody`의 `kind`가 틀리면 `argument 1 of Rect.setBody must be 'dynamic', 'static' or 'kinematic' (got 'dynamik')`. 모르는 키는 `wave`처럼 오류(`unknown key 'bounse'`).
- 수치는 유한해야 하고 범위 밖이면 오류(`bounce` 0~1, `friction`·`density` 0 이상, `density`가 0인 dynamic은 오류).
- `Group.setBody`, `Group.hits`: 없는 메서드.
- 크기 0인 객체의 몸: 부딪히지 않는다(오류는 아니다).

### 3.6 검토에 묻는 것 (초안이 정하지 못한 것)

1. 엔진: 4장의 A(Box2D v3을 넣는다), B(직접 작은 엔진), C(돌지 않는 상자·원만의 아케이드 물리) 가운데 무엇인가.
2. 사용법: `setBody(kind, opts)` 하나와 속도를 `setDx`로 쓰는 것이 Solar2D보다 정말 쉬운가. 빠진 필수 기능, 없어도 될 기능.
3. 사건: `opts`의 `onHit`·`onPart`인가, 상속한 클래스의 메서드(`update`처럼 `hit(other)`)인가, 둘 다인가. 닿은 쪽(법선)을 넘길 것인가.
4. 판정 상자를 바꾸는 법: `opts`의 키인가, 메서드(`setHitBox`)인가. `hitsPoint(x, y)`.
5. 고르지 않게 늘인 원, 돌린 원의 판정.
6. `hits`가 숨긴 객체, 다른 씬의 객체, 다른 그룹의 객체를 어떻게 다룰지.
7. `push`(충격량), 힘, 감쇠(`linearDamping`), `rayCast`·`queryRegion`, 관절: 필수인가.
8. dynamic 몸에 건 `shift`, `setX`(순간 이동), 기준점이 가운데가 아닌 몸.
9. 결정성: 같은 빌드에서 같은 결과로 충분한가, 다른 컴파일러·CPU에서도 같아야 하는가(시험의 기대 CRC를 기계마다 쓰는 일).
10. 타일 지도(플랫폼): 단단한 칸마다 static 몸을 만들면 이음새에 걸린다. DotMap이나 격자로 정적 몸 하나를 만드는 `setBody('static', {cells = …})`가 처음부터 필요한가.

## 4. 엔진을 어떻게 만드나

### A. Box2D v3을 넣는다

- Erin Catto의 Box2D v3(C, MIT). README: "Written in portable C17", "Cross platform determinism", SIMD(SSE2·AVX2·Neon)는 `BOX2D_DISABLE_SIMD`로 끌 수 있다. 3.1(2025-04)은 연속 충돌이 빨라지고 센서가 끝에 돌아 사건이 늦지 않다고 한다. 3.2가 최근(2026).
- 좋은 점: 쌓기·회전·연속 충돌·관절·레이캐스트가 이미 단단하다. 결정성을 엔진이 약속한다. Solar2D의 기능 대부분을 뒤에 둘 수 있다.
- 나쁜 점: **C17**이라 코어의 C11을 넘는다(그 파일만 `-std=c17`로, MinGW gcc는 된다). 코드가 크다(수만 줄). 미터 단위라 점을 미터로 바꿔야 한다(예: 32점 = 1m, 0.1~10m가 잘 맞는 크기). 플랫폼 게임의 주인공 조작(벽 마찰, 이음새)은 직접 다듬어야 한다. 하나의 걸음 안의 콜백(pre-solve)이 필요하면 `oneWay`를 그 위에 만든다. 내부 작업자(스레드)는 쓰지 않는다(한 스레드).
- pixel 쪽 일: 바인딩(`px_physics.c`, 몸·모양 만들기, 걸음, 사건 배열을 읽어 7장의 5에서 부르기), 빌드(`build.py`에 소스 넣기, SHA-256 확인), 고치지 않고 넣기(`dr_mp3`처럼).

### B. 직접 작은 엔진 (`px_physics.c`, C11, SDL 없이)

- 모양: 원, (돌릴 수 있는) 사각형. 나중에 볼록 다각형.
- 넓은 단계: 몸들을 x로 정렬해 쓸어 가기(sort and sweep). 몸 수백 개까지 충분.
- 좁은 단계: 분리축(사각형끼리), 가장 가까운 점(원과 사각형), 거리(원끼리). 접촉점 1~2개와 법선, 깊이.
- 풀기: 순차 충격량(sequential impulses), 쌓인 충격량을 잘라 쓰기, 8번 되풀이, 지난 걸음의 충격량으로 시작(warm start, 접촉 id로), 겹침은 위치로 조금씩 밀어내기(Baumgarte나 split impulse), 튀기(접근 속도가 작으면 튀지 않게), 쿨롱 마찰. `rotate = false`면 관성을 무한대로.
- `oneWay`: 걸음마다 접촉의 법선과 상대 속도로 끈다(Solar2D의 preCollision을 안에 둔 것).
- 크기: 1,500~2,500줄로 본다. 결정성: 정렬과 반복 차례를 객체를 만든 차례로 고정하면 같은 빌드에서 같다(다른 컴파일러에서는 `fma` 합치기 등을 막아야 같다, `-ffp-contract=off`).
- 좋은 점: C11, 점과 초 단위, pixel의 규칙(차례, 걸음, 오류)과 꼭 맞게. 작다. 조작감(플랫폼)을 직접 정한다.
- 나쁜 점: 높이 쌓은 상자의 안정, 빠르게 도는 몸, 관절은 Box2D만 못하다. 버그를 우리가 고친다.

### C. 아케이드 물리 (돌지 않는 상자·원)

- 몸은 돌지 않는 상자(AABB)와 원뿐. 축마다 움직이고 겹치면 되돌리는 방식(Phaser의 Arcade, 많은 점 그림 게임). 튀기와 마찰은 단순한 식.
- 좋은 점: 가장 작고(수백 줄), 조작감이 또렷하고, 타일 지도와 잘 맞는다. 결정성이 쉽다.
- 나쁜 점: 돌지 않는다(공이 굴러가지 않는다), dynamic끼리 미는 것이 거칠다, 돌린 객체의 판정이 맞지 않는다. Solar2D의 느낌과 멀다.

### 초안의 권고

**B**. 사용법(3장)은 엔진과 떼어 두어 나중에 A로 바꿀 수 있게 한다. 까닭: pixel의 결정성·차례·단위·C11을 그대로 지키고, 필요한 것(상자·원, 선택적 회전, 센서, 한쪽 발판, 사건)만 작게 만든다. 쌓기와 관절이 필수가 되면 A로 간다. 겹침 검사(3.2)는 엔진과 상관없이 먼저 만든다(예제들이 바로 쓴다).

## 5. 구현 차례 (검토 뒤)

1. 판정 모양과 `hits`(+ 시험: 돌린 사각형·원·그룹·기준점, 예제의 `overlap`을 바꿔 같은 결과).
2. 몸·중력·static과 dynamic의 상자·원(돌지 않음), 사건, 거르기, 센서.
3. `rotate`, kinematic, `oneWay`, `onGround`.
4. 예제: 공 튀기기, 플랫폼(타일), 쌓인 상자.
5. 시험: 자유 낙하의 자리(식과 같게), 튀는 높이, 쉬는 몸이 떨리지 않음, 빠른 총알과 얇은 벽, FPS 30·60·120에서 같은 자리, 사건의 차례와 그 안의 `remove`, 카메라 그룹, 오류.

## 6. 자료 (초안)

- Solar2D 문서: Physics Setup, `physics.addBody`, Collision Detection 안내(docs.coronalabs.com).
- Box2D: README(C17, MIT, cross platform determinism, `BOX2D_DISABLE_SIMD`), [Box2D 3.1](https://box2d.org/posts/2025/04/box2d-3.1), [v3.2.0 릴리스](https://newreleases.io/project/github/erincatto/box2d/release/v3.2.0).
- luasopia의 충돌: `luasopia_2023/luasp/lib/06_ishit.lua`(분리축, 원, 점), API `api/lib/11_collision.md`.

## 7. 검토 (2026-12-04)

agy(`--mode plan --effort high`, 읽기 전용)와 Codex(`--effort high`)에게 이 초안과 규격.md, `px_dobj.c`, `px_core.c`, `pixel.c`, `build.py`, `!설계철학.md`, 예제, luasopia의 `06_ishit.lua`·`11_collision.md`의 사본을 주고 3.6의 열 질문과 엔진 비교를 물었다. 둘 다 서로의 답을 보지 않았다.

### 7.1 엔진

| | agy | Codex |
|---|---|---|
| 권고 | **A**(Box2D v3). 회전·쌓기를 포기하면 C | **C**(아케이드). 회전하며 쌓이는 상자가 첫 출시의 조건이면 A |
| B(초안의 권고) | "A와 C 사이의 가장 위험한 어중간한 함정". 제대로 만들면 2,500~4,000줄, 떨림·침하, 교차 결정성은 `sin`·`cos`까지 직접 짜야 | 근거가 약하다. 법선만으로는 쌓기가 부족하고, 회전하는 모서리와 얇은 벽은 따로 연속 검사가 든다 |
| "나중에 B → A" | 함정: API는 남아도 궤적·반발·마찰이 달라 물리 시험의 CRC와 게임의 조작감이 모두 바뀐다 | (같은 취지) |
| A의 조건 | 고치지 않고 SHA-256 고정, `build.py`가 `-std=c17 -DBOX2D_DISABLE_SIMD -ffp-contract=off`로 따로 정적 라이브러리를 빌드, 한 스레드, `b2SetLengthUnitsPerMeter`로 점 단위, Box2D 헤더는 `px_physics.c`에만 | 센서는 한 걸음 사이에 지나가면 놓칠 수 있다 |
| C의 조건 | 8비트 아케이드·플랫폼이면 C가 맞다 | 처음에는 dynamic 대 static만, 그다음 kinematic. 빠른 몸은 얇은 정적 벽까지의 첫 닿는 시각을 구한다(끝 자리만 보면 뚫는다) |

**둘 다 B를 버리라고 한다.** 갈리는 것은 A와 C의 순서뿐이고, 기준은 같다: 회전하며 쌓이는 강체가 필요한가.

### 7.2 열 질문

| 질문 | agy | Codex | 8장의 결정 |
|---|---|---|---|
| 2. 사용법 | 뼈대 유지. 법선, `push`, `damping`, 몸 단위 연속 충돌, 디버그 표시를 더하고 `density`·opts의 모양 키를 뺀다 | 뼈대 유지. 지금 예제에는 `push`·힘·감쇠·관절·`rayCast`가 필수가 아니다. `density`는 질량 차를 약속할 때에야 | 뼈대 유지, `density`·모양 키 뺌, `damping`만 더함 |
| 3. 사건 | opts의 `onHit`·`onLeave` 하나, `onHit(me, other, nx, ny)` | opts의 `onHit`·`onSeparate` 하나, 반환값으로 지우기 없음(`me.remove()`), 법선은 나중에 | `onHit(me, other, nx, ny)`·`onLeave(me, other)`, 반환값 없음 |
| 4. 판정 상자 | 메서드 `setHitBox`·`setHitCircle`·`resetHitShape`, opts 키 없음 | 메서드 한 길. opts의 `dx`는 속도의 `setDx`와 겹친다 | 메서드만 |
| 5. 고르지 않은 원 | `hits`는 8각 볼록 다각형, `hitsPoint`는 정확한 타원 | 내접원: 합성 행렬의 가장 작은 특이값 × 반지름 | 8각(8.2) |
| 6. `hits`의 범위 | 숨긴 것 판정함, 다른 그룹 화면 좌표로, `remove()`된 것 false(`take_off`가 `parent = NULL`), 숨은 씬·전환 중 다른 씬 false, `bg`·`ui`와 보이는 씬은 됨 | 같은 씬·같은 층이면 부모가 달라도, 다른 씬·층·지운 것·자기 자신 false, 숨긴 것 판정함 | 8.2 |
| 7. `push` 등 | `push`와 `damping`만 첫 단계에 | 모두 필수 아님 | `damping`만 |
| 8. `shift`·`setX`·기준점 | dynamic의 위치 `shift`는 오류 또는 순간 이동 + 속도 0, static의 `shift` 오류, kinematic의 `shift`는 변위를 속도로 | dynamic의 위치 `shift` 오류, `setX`는 속도를 지키는 순간 이동 | 8.3 |
| 9. 결정성 | 다른 컴파일러·CPU에서도 같게(A가 받쳐 준다) | 출시 조건은 같은 빌드. 교차는 함께 쓰는 기대값으로 확인하되 기계마다 CRC를 두지 않는다 | 8.5 |
| 10. 타일 | 처음에는 없이, 플랫폼을 옮기는 단계에서 격자 정적 몸(A면 `b2ChainId`) | 처음에는 없이, 단단한 칸들을 긴 정적 상자로 합친다 | 처음에는 없이 |

### 7.3 둘이 함께 짚은 초안의 잘못

- **`px_has_updates`**: 중력과 dynamic 몸만 있는 프로그램(초안의 첫 예)은 창 없이 0프레임에 끝난다. 확인: `px_dobj.c:3255`의 `px_has_updates`는 몸을 모른다(아직 없으니 당연하지만, 넣을 때 빠뜨리기 쉽다).
- **움직임 단계의 나눔**: 몸이 있어도 `dalpha`·`dsx`·`dsy`·`shift`·`wave`·`flash`·`blink`·`play`는 지금처럼 돌고, `dx`·`dy`·`drot`만 물리가 맡는다. `d->moving` 비트를 물리와 맞춘다.
- **사건은 걸음마다 모은다**: 30 FPS의 한 프레임(1/240초 걸음 8번) 안에 닿았다 떨어지면, 프레임 끝의 접촉만 비교할 때 사건이 사라진다.
- **걸음 수는 세계(씬)마다 센다**: 전역 `px.frame()`이 아니라. 숨은 씬은 따라잡지 않는다.
- **"가장 작은 몸의 반" 재분할은 버린다**: 작은 파편 하나가 세계 전체를 쪼개고, 무관한 장면의 CRC를 바꾸고, 크기 0 근처에서 끝나지 않는다.
- **자유 낙하 시험**: 해석해 ½gt²가 아니라 반-오일러의 이산식(`y₀ + n·h·v₀ + g·h²·n(n+1)/2`)으로.
- **`wave`**: `local()`(`px_dobj.c:3394`)에 `wave`가 들어 있다(확인함). 초안은 "그리기와 같은 변환"(3.1)과 "`wave`는 물리와 상관없다"(3.3)가 어긋난다.
- **`remove()`된 객체의 `hits`**: `take_off`(`px_dobj.c:268`)가 `d->parent = NULL`(285행)로 끊으므로(확인함) 모양이 엉뚱한 자리에 간다. false.
- **opts의 모양 키(`w`·`h`·`r`·`dx`·`dy`)**: 메서드와 겹친다(!설계철학 1장, 한 가지 일에 한 가지 방법).
- **이름**: `hasBody()`가 문자열을 돌려주는 것, `onPart`.

### 7.4 둘이 갈린 곳

- **엔진**: 7.1.
- **`hits`와 `wave`**: agy는 `hits`·`hitsPoint` 모두 보이는 자리, 몸은 바탕 값. Codex는 `hits`와 몸은 바탕 값, `hitsPoint`만 보이는 자리(클릭한 그림을 찾게).
- **사건을 부르는 때**: agy는 2단계(움직임) 바로 뒤, 3단계(`px.run`) 앞. 까닭: 맞은 적의 `update`가 먼저 돌아 쏘고, 동전을 먹은 점수가 한 프레임 늦게 바뀐다. Codex는 5단계에서 사건 → 기존 `onEnd` → 타이머 → 씬 차례.
- **법선**: agy는 처음부터(벽돌깨기의 면 반사, 밟기, 벽 점프). Codex는 나중에(Sofia 함수는 남는 인자를 버리므로 나중에 더해도 깨지지 않는다).
- **`push`**: agy는 첫 단계, Codex는 필수 아님.
- **고르지 않은 원**: 8각 근사(agy)와 내접원(Codex). agy의 지적: 도는 동전(`setScaleX(cos)`)은 내접원이면 납작해질 때 세로 판정까지 0이 된다.

### 7.5 한쪽만 짚은 것 (받아들임)

- agy: 사건 안에서 A가 스스로 지워져도 B가 살아 있으면 `B.onHit(B, A)`는 부른다(만든 차례에 따라 적이 안 맞는 버그를 막는다). B가 지워지거나 몸을 뗐을 때만 건너뛴다. 사건을 부를 때 `cur = scene_of(me)`, 끝나면 되돌린다(만든 파편이 그 씬에 들어가게). `setBody` 뒤 `Group.add`·`setLayer`로 목록이 바뀌면 몸도 새 세계로 옮긴다. 오류는 기존 꼴(`argument 2 of Rect.setBody has an unknown key 'bounse' (the keys are …)`). `Group`에는 메서드가 없게 `ANCHOR`처럼 따로 매크로. `a.hits(group)`의 오류. 몸이 있는 객체의 `nan`·`inf`. `px.getGravity()` 대신 `getGravityX/Y`. opts의 `gravity`는 `gravityScale`(배수인데 `900`을 넣기 쉽다). `setBody`를 다시 부르면 완전히 바꾼다. 판정 모양을 눈으로 보는 디버그 표시. 센서와 static끼리 사건이 나는가(충돌 표).
- Codex: 사건은 걸음 번호 → 걸음 안의 닿은 시각 → 만든 차례의 쌍으로 보낸다. 사건에는 객체 번호와 세대를 담아 부르기 전에 다시 확인하고, 지우거나 몸을 바꾸면 남은 사건을 버린다. 판정 중심은 기준점에서 `((0.5-ax)·W + offX, (0.5-ay)·H + offY)`. 부모의 고르지 않은 배율에 자식의 회전이 겹치면 상자는 평행사변형이므로 변의 법선으로 분리축을 쓴다(두 축에 자르는 원-상자 식은 틀린다). `Circle(0)`은 반지름 0.5의 원. 접선(맞닿은 변)은 `hits`에서 false지만 물리의 받침 접촉은 유지. 지지 판정은 중력 반대 방향과의 내적이 문턱을 넘는 고체 접촉, 벽·센서 빼고, 중력 0이면 false. 시험에 FPS 1·30·50·60·120·240. 인베이더의 적은 Group, 방패는 점을 깎으므로 기존 예제의 CRC를 그대로 신탁으로 쓸 수 없다.

### 7.6 Claude가 확인한 것과 판단

- 확인함: `px_has_updates`(`px_dobj.c:3255`), `take_off`의 `parent = NULL`(`px_dobj.c:285`), `local()`의 `wave`(`px_dobj.c:3398`), 그리기의 회전이 `libm`의 `sin`·`cos`를 쓴다는 것(`px_dobj.c:3389`, 직각은 따로).
- Box2D v3의 README가 "Cross platform determinism"과 `BOX2D_DISABLE_SIMD`를 말하는 것은 초안 때 확인했다. agy가 든 `b2SetLengthUnitsPerMeter`, `b2ChainId`(이음새 없는 사슬 모양), 자체 `b2ComputeCosSin`은 Box2D v3의 API로 알고 있으나 이번에 소스로 다시 보지는 않았다. A를 고르면 구현 전에 확인한다.
- 판단: 두 검토가 B를 버리라는 데 같고 그 까닭(쌓기·떨림·교차 결정성·나중의 교체 비용)이 맞다. 초안의 B 권고를 거둔다. A와 C는 회전 강체가 필요한가로 정해지며, 이는 사용자의 범위 결정이다(8.1). 첫 단계(8.2, 겹침 검사)는 어느 엔진이든 같으므로 엔진을 정하기 전에 만들 수 있다.

## 8. 검토를 반영한 설계

### 8.1 엔진: 사용자가 정할 것

- **A (Box2D v3)**: 공이 구르고, 상자가 기울어 쓰러지고 쌓이고, 경사면을 미끄러지는 Solar2D의 느낌. 바인딩 700~1,000줄(agy 추정), 외부 코드 수만 줄을 고치지 않고 넣는다(C17, 따로 빌드한 정적 라이브러리, pixel 코어는 C11 그대로). 관절·`rayCast`를 나중에 얇게 더할 수 있다.
- **C (아케이드)**: 돌지 않는 상자와 원. 벽돌깨기·플랫폼·슈팅 같은 지금의 예제에 맞고, 수백 줄, 외부 의존 없음, 결정성이 쉽다. 굴러가는 공·기울어진 상자는 없다.
- Claude의 권고: 사용자의 요청이 "Solar2D의 물리엔진을 참고"이고 Solar2D의 물리가 회전 강체(Box2D)이므로, 그 느낌을 원하면 **A**. 지금의 예제 같은 게임이 목표면 **C**. 어느 쪽이든 아래 사용법은 같다(엔진 사이의 차이: C에서는 `rotate = true`와 돌린 몸이 오류).

### 8.2 첫 단계: 몸 없는 겹침 검사 (엔진과 상관없이)

- 판정 모양: `Circle`은 반지름 `r + 0.5`의 원(`Circle(0)`은 0.5), 나머지는 점 격자(`getWidth() × getHeight()`)의 상자. 중심은 기준점에서 `((0.5-ax)·W, (0.5-ay)·H)`.
- 바꾸기: `obj.setHitBox(w, h [, dx, dy])`, `obj.setHitCircle(r [, dx, dy])`, `obj.resetHitShape()`. `dx, dy`는 판정 중심을 그림의 중심에서 옮기는 양(자기 좌표). opts에는 모양 키가 없다.
- `obj.setTag(name)`, `obj.getTag()`: 물리 없는 게임도 쓴다. `ignore`(8.3)가 이것을 본다.
- `a.hits(b)`: 그리는 것과 같은 변환(`world`, `wave` 포함), 곧 **화면에 보이는 자리**로 판정한다. 까닭: 겹침 검사는 "보이는 것이 닿았나"이고, `getGlobalXY`·`hitsPoint`와 같은 규칙 하나가 쉽다. 몸(8.3)은 바탕 값을 쓴다 — 물리가 흔들기 효과에 끌려가지 않게.
  - 상자는 네 꼭짓점(부모의 고르지 않은 배율이면 평행사변형), 변의 법선으로 분리축. 원은 균일 배율이면 원, 고르지 않으면 8각 볼록 다각형. 배율 0이면 빈 모양(false). 맞닿기만 하면 false. `a.hits(b) == b.hits(a)`.
  - 숨긴 객체(`hide`, `alpha = 0`, `blink`)도 판정한다. 부모가 달라도 된다. `remove()`된 객체, 자기 자신, 숨은 씬의 객체, 전환 중 서로 다른 두 씬의 객체는 false. `bg`·`ui` 층과 보이는 씬 사이는 된다.
- `a.hitsPoint(x, y)`: 화면 좌표의 점. 고르지 않은 원은 역변환으로 정확한 타원.
- `Group`에는 이 메서드들이 없다(`ANCHOR`처럼 따로 매크로). `a.hits(group)`은 인자 오류.
- 시험: 돌린 사각형·원·그룹·기준점·전단·`wave`·씬 전환, 접선, `Circle(0)`, 배율 0·−1, 대칭, `setText`·`setRadius`·`setFrame` 뒤 모양, 예제 복사본의 `overlap`을 바꾼 결과.

### 8.3 물리 몸: 사용법

```
px.setGravity(0, 900)                    -- 점/초², 처음 (0, 0). px.getGravityX(), px.getGravityY()
var ball = px.Circle(6).setXY(240, 40)
ball.setBody('dynamic', {bounce = 0.8, onHit = func(me, other, nx, ny) ... })
px.Rect(480, 20).setXY(240, 300).setBody('static')
ball.setDx(120)                          -- 속도는 지금의 setDx/setDy/setDrot
```

- `obj.setBody(kind, opts)`: `kind`는 `'dynamic'`·`'static'`·`'kinematic'`. 다시 부르면 완전히 바꾼다(생략한 키는 처음 값). `obj.removeBody()`, `obj.getBody()`(종류 문자열 또는 `nil`, `setLayer`/`getLayer`처럼), `obj.isOnGround()`.
- opts: `bounce = 0`, `friction = 0.3`, `damping = 0`(초당 감쇠, 탑다운용), `rotate = false`(A에서만 true 가능), `sensor = false`, `oneWay = false`(static·kinematic만, dynamic이면 오류), `ignore`(태그 리스트, 어느 한쪽이 걸면 반응과 사건 모두 없음), `gravityScale = 1`, `onHit`, `onLeave`. 모르는 키는 기존 꼴의 오류.
- 뺀 것: `density`(질량은 넓이 비례), `tag`(→ `setTag`), opts의 모양 키, `onHit`의 반환값으로 지우기(→ `me.remove()`), `push`·힘·관절·`rayCast`(다음 단계).
- `onHit(me, other, nx, ny)`: `(nx, ny)`는 상대에서 나를 향하는 단위 법선(부모 좌표), 센서는 `0, 0`. 남는 인자는 안 받아도 된다. `onLeave(me, other)`.
- 사건 충돌 표: dynamic은 모두와, kinematic은 dynamic과, static끼리·kinematic–static·kinematic끼리는 없다. 센서는 dynamic·kinematic과 겹침 사건만(반응 없음), static 센서와 static은 없다. 센서는 `isOnGround()`를 참으로 만들지 않는다.
- 같은 직접 부모의 목록에 있는 몸끼리만 부딪힌다(카메라 그룹 안의 세계). `setBody` 뒤 `Group.add`·`setLayer`로 목록이 바뀌면 몸도 그 세계로 옮긴다.

### 8.4 세계와 차례

- 움직임 단계(규격 7장 2단계)에서 몸 없는 객체가 지금처럼 움직이고, 몸이 있는 객체도 `dx`·`dy`·`drot` 말고는(`dalpha`·`dsx`·`dsy`·`shift`·`wave`·`flash`·`blink`·`play`) 지금처럼 돈다. 그다음 세계마다 몸들이 1/240초 걸음으로 나아가고, 결과(위치·회전·속도)를 객체에 쓴다. `d->moving`을 맞춘다.
- 걸음 수: 세계(씬)마다 센 프레임 `f`로 `floor(f·240/FPS) − floor((f−1)·240/FPS)`. 숨은 씬은 멈추고 따라잡지 않는다. FPS 240을 넘으면 걸음 0인 프레임이 있다.
- **사건은 2단계 바로 뒤, 3단계(`px.run`) 앞**에 부른다(agy). 그래서 같은 프레임의 `px.run`과 `update`가 맞은 뒤의 상태(점수, 죽은 적)를 본다. 부르는 동안 `in_phase`라 그 안의 `remove`·`setBody`·`removeBody`·새 객체가 안전하다. `cur = scene_of(me)`.
- 사건은 걸음마다 접촉 집합의 차이로 모은다(한 프레임 안에 닿았다 떨어지면 `onHit`과 `onLeave`가 차례로). 차례: 걸음 번호 → 걸음 안의 닿은 시각 → 먼저 만든 객체의 쌍, 쌍 안에서는 먼저 만든 것이 먼저. 사건마다 객체와 세대를 담아 부르기 전에 확인한다: 상대가 지워졌거나 몸을 뗐으면 건너뛴다(내가 지워진 것은 상대의 사건을 막지 않는다).
- 빠른 몸: 전역 재분할은 없다. dynamic 몸이 static 몸을 지나지 않게 걸음 안에서 첫 닿는 시각을 구한다(A는 엔진이 한다).
- `px_has_updates`: 보이는 세계에 dynamic 몸이나 속도가 있는 kinematic 몸이 있으면 참. static만이면 지금처럼.
- 쉬는 몸: 잠자기는 넣지 않되(A면 엔진의 잠자기를 쓴다), C에서는 받침 위에서 속도가 문턱보다 작으면 0으로.

### 8.5 그 밖의 규칙

- `setX`·`setY`·`setXY`·`setRot`: 순간 이동, 속도는 그대로. 몸이 있는 객체에 `nan`·`math.HUGE`면 오류(몸이 없으면 지금처럼 그리기만 건너뜀).
- `shift`: dynamic·static의 위치·회전 `shift`는 오류(움직이는 발판은 kinematic). kinematic의 위치·회전 `shift`는 프레임의 변위를 속도로 바꿔 걸음에 넘긴다(탄 몸이 함께 간다). `alpha`·`scale`의 `shift`는 모두 된다. static에 `setDx`·`setDy`·`setDrot`는 오류.
- 결정성: 출시 조건은 **같은 빌드에서 같은 결과**(규격 8장의 스레드 수와 상관없이). 다른 컴파일러·CPU에서 같은 것은 목표로 하되, 물리 시험은 기계마다 다른 CRC를 두지 않고 축에 맞고 나누어떨어지는 장면과 수치 기대값(자리, 걸음 수)으로 확인한다. 그리기의 회전부터 `libm`을 쓰므로 지금도 교차 동일은 약속이 아니다.
- 디버그: 상태 표시(백틱 오버레이)에서 판정 모양과 몸의 테두리를 보는 토글(두 번째 단계).
- 타일: 첫 단계에는 없다. C는 축마다 풀어 이음새에 덜 걸린다. 플랫폼을 옮기는 단계에서 격자를 받는 정적 몸(A면 `b2ChainId`)을 정한다.

### 8.6 구현 차례

1. 8.2(겹침 검사, 판정 모양, 태그)와 시험. 엔진을 정하기 전에 해도 된다.
2. 엔진(8.1)을 정한 뒤: 중력, dynamic·static 몸(돌지 않음), 사건과 그 차례, 거르기, 센서, `damping`, `px_has_updates`, 디버그 표시.
3. kinematic(`setDx`와 `shift`), `oneWay`, `isOnGround()`, A면 `rotate`.
4. 예제(새로 만드는 것): 공 튀기기, 플랫폼, A면 쌓인 상자. 기존 예제는 복사본으로만 견준다.
5. 시험: 7.5의 목록 — FPS 1·30·50·60·120·240의 자리(이산식), 한 프레임 안의 닿고 떨어짐, 사건 안의 `remove`·`setBody`·`Group.add`·`px.goto`, `cur`, 숨은 씬 멈춤과 복귀, 전환 중 두 씬, 세계 옮기기, 기준점 `(0, 0)`·`(0.5, 1)`, `setScaleX(-1)`, 센서와 `isOnGround`, kinematic 위의 몸, `oneWay`, 이음새, `nan`·크기 0, 스레드 1과 16의 CRC, 오류 전수.

## 9. 자료 (검토)

- [Box2D 3.1 릴리스 글](https://box2d.org/posts/2025/04/box2d-3.1), [Box2D v3.2.0 릴리스](https://newreleases.io/project/github/erincatto/box2d/release/v3.2.0), Box2D README(github.com/erincatto/box2d).
- [Solar2D 충돌 사건 안내](https://docs.coronalabs.com/guide/physics/collisionDetection/index.html) (Codex가 든 것).
- 검토 원문(`agy-result.md`, `codex-result.md`)은 임시 폴더에 두었고 지금은 남아 있지 않다.

## 10. 구현 (2026-12-04, 엔진 A)

8장을 모두 넣었다. 규칙과 오류 메시지는 규격 5.5, 여기는 구현하며 정한 것과 확인한 것이다. 이 장은 검토 전의 첫 구현이고, 검토로 바뀐 줄에는 **(→ 11.3)**을 달았다.

**엔진과 빌드**

- Box2D v3.2.0(MIT). `build.py`가 [릴리스 압축](https://github.com/erincatto/box2d/archive/refs/tags/v3.2.0.zip)을 처음 한 번 내려받아 SHA-256(`ed94013e…029e`)을 확인하고 `.box2d/`에서 `src/*.c`를 C17로 컴파일해 `libbox2d-<키>.a`로 묶는다(키는 컴파일러·판·옵션의 해시). 옵션 `-O2 -DNDEBUG -DBOX2D_DISABLE_SIMD -ffp-contract=off`: SIMD와 FMA 합치기를 꺼서 같은 빌드면 같은 결과다. **(→ 12: SIMD를 켰다. 결과는 같다)** Box2D의 헤더는 C11로도 읽혀 `px_body.c`는 다른 파일처럼 C11이다.
- `px_body.c`/`px_body.h`가 Box2D를 감싼 얇은 층이다(세계, 몸 하나에 모양 하나, 걸음, 사건, 한쪽 발판). `px_dobj.c`는 Box2D의 형을 보지 않는다. 겹침 검사(8.2)는 Box2D 없이 `px_dobj.c`의 분리축 검사다.
- 단위: `b2SetLengthUnitsPerMeter(16)`으로 엔진의 길이가 점이다(16점이 1m라 정하면 슬롭 등 엔진의 문턱이 점 게임에 맞는다). 작업자 1 **(→ 12: 작업자 4개까지)**, 잠자기와 연속 충돌은 엔진 기본(켬). 걸음은 `b2World_Step(1/240, 1)`(하위 걸음 1, 걸음 자체가 짧다).
- 회전의 cos·sin은 `b2ComputeCosSin`(근사)이 아니라 그리기와 같은 `sincos_deg`(90도의 배수는 정확)로 구해 넘긴다. dynamic 몸의 `rot`은 걸음 전후 회전의 차이를 `atan2`로 더한다(여러 바퀴 돈 각도가 이어지고, 바퀴 수가 사라지지 않는다). **(→ 11.3: 프레임 전후가 아니라 걸음마다)**

**객체와 몸 사이**

- 2단계 끝(`bodies_frame`): 보이는 씬의 몸마다 프로그램이 바꾼 것을 몸에 넘기고(`body_sync`: 목록이 바뀌었으면 세계 옮기기 **(→ 11.3: `Group.add`·`setLayer`가 그때 옮긴다)**, 끝없는 값이나 백만 점 밖이면 쉬기, 모양, dynamic·static의 자리, dynamic의 속도), 보이는 세계마다 걸음을 돌린 뒤 dynamic 몸(걸음 전이나 뒤에 깨어 있던 것)의 자리·회전·속도를 객체에 쓴다. 바뀐 것만 넘기므로(지난번 값과 견준다) 쉬는 몸을 깨우지 않는다.
- kinematic: `move_list`가 자리·회전을 지금처럼 움직이고, 프레임의 변위 ÷ 프레임의 걸음 시간을 그 걸음들의 속도로 준 뒤 걸음 끝에 정확한 자리로 놓는다. 그래서 `shift`가 끝나는 자리가 정확히 그 값이다(시험: 160).
- 몸의 모양은 판정 모양 × 객체 자신의 배율. 원은 가로세로 배율의 절댓값이 같을 때만 원, 아니면 내접 8각형. 상자의 반폭·반높이 0.05점(0.003m) 미만, 반지름 0.05점 미만은 모양 없음이고, dynamic이면 질량 1을 줘서 중력대로 떨어진다(질량 0이면 Box2D에서 뜬다. 시험에서 찾았다). **(→ 11.3: 모양을 지우지 않고 거르기를 끈다)**
- 이름표 → 거르기 비트: 이름표 없음이 비트 0, 이름마다 비트 하나로 63개 **(→ 11.3: 몸이 쓰는 이름만)**. `ignore`는 마스크 `~비트들`. Box2D의 규칙(서로의 마스크에 서로의 범주가 있어야)이 "어느 한쪽이 걸면 없음"과 같다.
- 세계는 목록마다 하나로 처음 몸이 생길 때 만들고 마지막 몸이 떠나면 지운다. Box2D의 `B2_MAX_WORLDS`가 128이라 한도가 128이다.

**사건**

- 걸음마다 Box2D의 접촉 사건(시작, 끝)과 센서 사건을 모아 쌍(먼저 만든 객체가 a)의 걸음 전후 상태를 비교하고, 바뀐 쌍만 사건으로 둔다. 걸음 안에서 **끝을 먼저** 처리한다: `b2Shape_SetPolygon`은 접촉을 지웠다가 다시 만들어 같은 걸음에 끝과 시작이 오는데, 시작을 먼저 하면 쉬는 몸의 배율만 바꿔도 `onLeave`와 `onHit`이 났다(시험에서 찾음, 지금은 없다). **(→ 11.3: 걸음의 떨어짐을 모두 먼저)**
- 사건이 나는 쌍: 한쪽이 dynamic이거나, 한쪽이 센서이고 다른 쪽이 kinematic. Box2D의 센서는 static 몸과 다른 센서도 본다(소스의 `b2SensorQueryCallback`은 세 나무를 모두 묻고 센서를 거르지 않는다). 그래서 8.3의 표대로 kinematic 센서와 static 몸 사이는 `px_dobj.c`가 거른다. 센서끼리는 한쪽이 dynamic이면 사건이 난다(8.3에 없던 것, 규격에 적었다).
- 법선: Box2D의 `b2Contact_GetData`의 법선(모양 A→B)을 사건의 a→b로 맞추고, 받는 쪽마다 "상대에서 나로" 뒤집는다. `-0`이 출력되지 않게 `0.0 - x`.
- 부르기: 2단계 뒤 `px_body_events`가 `in_phase` 안에서 부른다. 사건마다 두 몸이 살아 있는지 보고, 먼저 불린 쪽이 자기를 지워도 상대는 부른다. 부르는 동안 빠진 몸은 무덤 목록에 두었다가 끝에 놓는다(사건이 가리키는 몸이 그 사이에 풀리지 않게).
- 한쪽 발판: Box2D의 사전 해결 콜백(`enablePreSolveEvents`, 접촉점 수를 0으로)과 연속 충돌 콜백. 발판의 위(`(0, −1)`을 발판과 함께 돌린 것)와 법선이 45도 안이고, 상대가 발판에 대해 올라가지 않고 **(→ 11.3: 닿는 점의 속도로)**, 들어간 깊이가 `1 + 2·|올라가는 빠르기|·h`점보다 얕을 때만 받친다(아래에서 올라와 반쯤 들어간 몸은 계속 지나간다).
- `isOnGround` **(→ 11.3: 0.1점 안의 점만, dynamic만)**: 몸의 접촉 목록에서 접촉점이 있고 상대에서 나로의 법선이 중력의 반대쪽과 45도 안인 것이 있으면 참. Box2D의 센서는 접촉을 만들지 않으므로 센서는 들지 않는다.

**확인한 것** (시험 327개 모두 통과, 물리 34개와 오류 27개를 더했다)

- 자유 낙하: 중력 120에서 1초 뒤 `y = 60.25`, `dy = 120`. 1/240초 반암시적 오일러의 식 `g·h²·n(n+1)/2`와 같고, FPS 1·30·50·60·120·240에서 모두 같다.
- `damping 2`로 1초 뒤 속도가 `200·(1 + 2/240)^−240`(27.29)과 같다. 센서를 지나는 프레임(30FPS, 0.3979초와 0.4354초 → 12, 14프레임).
- 쌓인 상자 여덟이 10초 동안 그대로(압축 약 1.8점), 모서리로 떨어진 상자가 눕는다, kinematic 발판의 상자가 같은 간격으로 실려 간다, `oneWay`를 아래에서 지나 위에 선다, `bounce 1`이 떨어진 높이의 2% 안으로 돌아온다(184.5점에서 2.3점 모자람: 부드러운 접촉의 손실), 6000점/초의 총알이 2점 벽을 지나지 않는다.
- 몸이 400개인 더미 600프레임이 0.6초(창 없는 모드, 그리기 포함).
- 기존 시험의 그림은 상태 표시의 `memory vm` 숫자 말고 그대로다(그 두 그림은 점마다 견줘 그 숫자의 칸만 다름을 확인하고 기대 값을 고쳤다).
- 예제 `29-physics`(새로 만든 것): 벽·`oneWay` 선반·튀는 판, `isOnGround`로 뛰는 주인공, 쌓인 상자와 공, 승강대, 센서 동전과 구역, 몸 없는 `hits`, 중력 뒤집기.

**8장과 달라진 것**

- 8.3의 "센서는 dynamic·kinematic과"를 쌍의 규칙으로 정확히 했다(위). 센서끼리도 사건이 난다.
- 크기 0의 dynamic 몸은 모양 없이 떨어진다(8장에 없던 것).
- `remove()`·`removeBody`·`setBody`로 몸이 없어지면 `onLeave` 없이 끝난다(8.4의 "건너뛴다"를 넓혔다).

## 11. 구현의 검토 (2026-12-04, Codex·agy)

10장의 구현을 Codex(GPT, `--effort high`)와 agy(Antigravity, 읽기 전용 `--mode plan --effort high`)에게 같은 요청서로 따로 맡겼다. 요청서는 정확성(메모리 안전, 상태 전이, 사건의 차례), 규격 5.5와 다른 곳, Box2D v3.2.0을 잘못 쓴 곳(소스로 확인), 결정성, 사용성, 시험의 빈틈을 보아 달라고 했다. 둘에게 같은 파일(소스, 규격, 이 문서, Box2D 원본)을 주었다.

### 11.1 둘의 비교

| 문제 | Codex | agy | 확인 |
|---|---|---|---|
| 숨은 씬으로 옮긴 몸이 옛 세계에서 움직이고, 옛 그룹을 지우면 해제된 메모리를 읽을 수 있다 | 2 (높음) | 1 (높음) | 코드로 확인. `world_shown`이 지운 그룹을 본다 |
| `double`은 유한해도 `float`로는 무한(1e39, 1e100): 무효한 세계·몸·모양 ID | 1 (높음) | 2 (높음) | 코드로 확인 |
| 닿은 채 크기 0이 되면 `onLeave`가 없고, 남은 쌍 때문에 다음 `onHit`도 없다 | 4 (높음) | 3 (높음) | 시험으로 확인 |
| 잠든 몸을 옮기거나 받침을 옮겨도 깨지 않아 공중에 뜬다 | 3 (높음) | 4 (높음) | 시험으로 확인(바닥을 옮겨도 상자가 `y = 90`에 떠 있었다) |
| 백만 점 밖에서 돌아온 몸의 속도가 사라지고, kinematic은 첫 프레임에 `nan` | 5 | 7 | 코드로 확인 |
| FPS 1에서 프레임 전후의 `atan2`: 초당 270도가 −90도가 된다 | 6 | 8 | 시험으로 확인 |
| 세계 128개에서 `Group.add`가 몸을 조용히 잃는다, `setBody`가 실패 전에 옛 몸을 지운다 | 7 | 9 | 코드로 확인 |
| 도는 `oneWay` 발판에서 중심의 속도만 본다 | 8 | 5-3 | 코드로 확인 |
| 작은 타원은 엔진이 꼭짓점을 합쳐 모양이 사라진다. 문턱은 전체가 아니라 반폭 | 11 | 10-4 | `hull.c`로 확인 |
| `Group.add`가 (0, 0)에 놓는데 규격은 "x, y 그대로" | 7 끝 | 10-2 | 규격의 잘못 |
| 빠른 kinematic: 엔진의 기본 최고 속도가 400 × 16 = 6400점/초([types.c:26](https://github.com/erincatto/box2d/blob/v3.2.0/src/types.c#L26)) | 9 | 13-1 | 소스로 확인 |
| 원점에서 먼 `hits`가 반올림으로 뒤집힌다 | 10 | — | 코드로 확인 |
| 상태 표시의 테두리가 엔진의 몸과 다를 수 있고, 4096점이 넘는 선은 통째로 빠진다 | 12 | — | 코드로 확인 |
| 메모리 부족이 "닿지 않음"이나 사건 누락으로 바뀐다 | 13 | — | 코드로 확인 |
| 쌓인 상자의 압축이 1점을 넘으면 `oneWay`가 놓친다 | — | 5-1 | 시험: 여덟 개가 1.8점 눌려도 선다(아래) |
| 접촉 재활용이 사전 해결 콜백을 건너뛴다 | — | 5-2 | 소스로 확인했으나 문제 아님(아래) |
| 예측 접촉(0.32점 앞)이 `isOnGround`를 참으로 만든다 | — | 6 | 시험으로 확인 |
| `touch_order`의 "떨어짐 먼저"가 다른 쌍 사이에는 안 된다 | — | 10-1 | 코드로 확인 |
| 몸 없는 객체의 이름표도 63자리를 쓴다 | — | 10-3 | 코드로 확인 |
| `oneWay = false`가 dynamic에 통과(다른 키는 `given`으로 오류), static 천장의 `isOnGround`가 참, 상태 표시의 줄 순서, "FPS가 240을 넘으면" 문구(FPS는 1~240), "그룹의 변환으로 끝없는 값" 문구 | — | 11 | 확인 |
| 감싼 층에 `-ffp-contract=off`가 없다 | — | 12 | 아래 |
| `bounce`의 문턱(16점/초), `oneWay`에서 내려오기, kinematic 되감기의 돌진, `ignore` 파싱 오류의 자리 누수 | — | 13 | 제안으로 남김(아래) |

- **같은 것**: 높음으로 본 넷(세계 옮기기, 큰 수, 크기 0, 잠든 몸)과 중간의 다섯은 둘이 같다. 둘 다 고칠 방법도 같다(목록을 바꿀 때 그 자리에서 몸을 옮기기, 엔진 입력을 자르고 ID를 확인하기, 걸음마다 회전을 더하기).
- **Codex만**: 실제로 래퍼를 따로 빌드해 숫자를 재어 보였다(FPS 1에서 −90.035도, 바닥을 옮긴 뒤 `y = −100, awake = 0, onGround = 1`). 원점에서 먼 `hits`, 상태 표시, 메모리 부족처럼 Box2D 밖의 코드를 더 넓게 봤다.
- **agy만**: Box2D의 내부 동작(접촉 재활용, 예측 접촉, 센서의 대상)을 더 깊이 읽었고, 규격 문구와 사용성을 더 많이 짚었다. 그중 둘(5-1, 5-2)은 확인해 보니 지금 구현에서 일어나지 않았다.

### 11.2 확인하고 고치지 않은 것

- **`oneWay` 위의 더미(agy 5-1)**: `oneWay` 발판 위에 16점 상자 여덟을 쌓아 10초 돌렸다. 맨 위 상자의 자리가 2초부터 10초까지 그대로이고, 압축은 바닥 위와 같은 약 1.8점이다. 그 압축은 여덟 층에 나뉘어 발판에 닿는 점의 깊이는 1점보다 훨씬 얕다. 시험으로 남겼다.
- **접촉 재활용(agy 5-2)**: [`physics_world.c`](https://github.com/erincatto/box2d/blob/v3.2.0/src/physics_world.c#L528-L575)는 닿아 있는 접촉의 상대 변위가 `B2_CONTACT_RECYCLE_DISTANCE`(10 × 슬롭 = 0.8점) 안이면 접촉을 다시 계산하지 않아 사전 해결 콜백도 부르지 않는다. 그러나 [`contact.c`](https://github.com/erincatto/box2d/blob/v3.2.0/src/contact.c#L609-L625)는 콜백이 접촉을 끄면 재활용 표시(`b2_simRelativeTransformValid`)를 지운다. 그래서 재활용되는 것은 발판이 **받친** 접촉뿐이고, 받친 접촉이 0.8점 안에서 계속 받쳐지는 것은 바라는 동작이다. 지나가는 중인 몸은 매 걸음 콜백을 거친다. 아래에서 천천히(초당 20점) 올라오는 공이 지나가는 것을 시험했다.
- **감싼 층의 `-ffp-contract=off`(agy 12)**: 규격의 약속은 "같은 빌드에서 같은 결과"다. FMA로 합칠지는 컴파일할 때 정해지므로 같은 실행 파일 안에서는 결과가 늘 같다. x86-64의 기본 대상에는 FMA 명령이 없어 지금의 빌드에서는 차이도 없다. 다른 빌드 사이의 같음은 약속하지 않으므로 옵션은 그대로 두었다. Box2D에만 준 것은 엔진 안에서 SIMD 경로와 스칼라 경로가 섞이지 않게 하려는 것이다.

### 11.3 고친 것

| 고친 것 | 어디 |
|---|---|
| `Group.add`·`setLayer`가 **그 자리에서** 몸을 옛 세계에서 빼고 새 세계에 넣는다(숨은 씬에서도). 그 전에 세계 수를 세어(옮겨서 비는 세계는 빼고, 새로 필요한 세계는 더해서) 넘으면 아무것도 옮기지 않고 `Group.add: no more physics worlds …`·`Rect.setLayer: …` 오류. 여러 인자는 먼저 모두 빼고 나서 넣는다(한 목록의 몸 둘을 마지막 세계에서 옮길 수 있다) | `px_dobj.c` `worlds_room`, `body_move_out`, `body_move_in` |
| `setBody`는 검사와 할당을 모두 끝낸 뒤 새 몸을 옛 몸 옆(같은 세계)에 만들고 나서 옛 몸을 지운다. 새 몸을 못 만들면 객체의 속도와 이름표 자리를 되돌린다 | `m_setBody` |
| 엔진에 주는 값을 모두 자른다: 중력·속도·감속은 ±10⁶, 자리가 백만 점 밖이면 (0, 0)에 만들어 끈다, 상자의 중심과 다각형의 꼭짓점도 검사. 세계·몸·모양의 ID를 `b2World_IsValid` 등으로 확인한 뒤에만 쓴다 | `px_body.c` `fl`, `pxb_world_new`, `pxb_body_new`, `make_polygon` |
| 최고 속도를 초당 100000점으로(`b2WorldDef.maximumLinearSpeed`). 빠른 kinematic이 6400점/초에서 잘리지 않는다 | `pxb_world_new` |
| 크기 0: 모양을 지우지 않고 거르기(범주·마스크)를 0으로 한다. [`b2Shape_SetFilter`](https://github.com/erincatto/box2d/blob/v3.2.0/src/shape.c#L1447-L1470)가 프록시를 다시 만들며 접촉의 끝 사건을 살아 있는 모양 ID로 내므로 `onLeave`가 오고, 크기가 돌아오면 거르기를 켜 `onHit`이 온다. 처음부터 크기 0인 몸은 반지름 0.05의 원을 거르기 0으로 둔다(질량이 있어 떨어진다) | `put_shape` |
| 몸을 옮기거나(`setX` 등) 모양을 바꾸거나 거르기를 바꾸거나 끄기 전에, 그 몸과 닿아 있는 몸을 모두 깨운다. 바뀌지 않은 값(1/1000점 안)으로 옮기면 깨우지 않는다(되돌아온 kinematic 발판이 탄 몸을 깨우지 않게) | `wake_touching`, `pxb_set_pose` |
| 백만 점 밖에서 돌아오면 그때 객체의 자리로 놓고, dynamic은 객체의 속도를 다시 준다. kinematic은 돌아온 프레임에 옮김이 없다 | `body_sync` |
| 회전과 깨어 있음을 **걸음마다** 본다: 걸음마다 회전의 차이를 `atan2`로 더하고(한 걸음의 회전은 반 바퀴보다 훨씬 작다), 한 번이라도 깨어 있었으면 자리를 쓴다. 세계의 dynamic 몸만 모은 배열로 돌아 비용이 작다 | `world_frame` |
| 한쪽 발판의 "올라옴"을 닿는 점에서 두 몸의 속도(`b2Body_GetWorldPointVelocity`, 회전 포함)로 본다. 사전 해결은 가장 깊은 점의 앵커, 연속 충돌은 넘겨받은 점 | `let_through` |
| `isOnGround`는 0.1점 안의 접촉점만 센다(예측 접촉은 0.32점 앞에서 생긴다, [`constants.h`](https://github.com/erincatto/box2d/blob/v3.2.0/include/box2d/constants.h#L61)). dynamic 몸만 참이 될 수 있고, 몸의 `gravityScale`을 넣은 중력으로 본다 | `pxb_on_ground`, `m_isOnGround` |
| 한 걸음 안에서 **떨어짐을 모두 먼저**, 그다음 닿음(저마다 객체를 만든 순서). 규격의 "떨어짐 먼저"가 다른 쌍 사이에도 지켜진다 | `touch_order` |
| 이름표의 63자리는 몸이 쓰는 이름(몸이 있는 객체의 이름표, `ignore`의 이름)만 받는다. `ignore`는 먼저 필요한 자리 수만 세고, 몸을 만들 때 자리를 준다(검사에서 실패하면 자리를 쓰지 않는다) | `tag_take`, `m_setBody` |
| `hits`의 분리축 검사를 두 모양 중 하나의 첫 꼭짓점을 원점으로 옮겨 계산한다(원점에서 천만 점 떨어져도 맞닿음과 겹침을 가린다) | `hulls_overlap` |
| 엔진이 꼭짓점을 합쳐 다각형이 못 되는 작은 모양은 둘레의 상자로 | `make_polygon` |
| 사건을 모으다가 메모리가 모자라면 사건 단계에서 `not enough memory`로 멈춘다. `isOnGround`도 | `body_oom`, `px_body_events` |
| 상태 표시의 선은 화면 안 부분만 그린다(4096점 한도를 없앴다) | `line` |
| `oneWay`는 dynamic에 `false`도 오류(다른 키처럼 준 것을 본다) | `m_setBody` |
| 규격 5.5: `Group.add`의 자리, 옮기면 `onLeave` 없이 끝남, 최고 속도와 값의 한도, 크기 0의 사건, 반폭 문턱과 작은 다각형, 사건의 차례, 이름표 자리, `isOnGround`, 쉬었다 돌아오기, 깨우기, 연속 충돌의 범위(아래), 상태 표시의 줄 순서와 테두리, "FPS가 240을 넘으면" 문구 삭제 | `규격.md` |

고치다가 Box2D 소스에서 새로 확인한 것:

- **빠른 몸과 센서**: Box2D 3.2의 연속 충돌은 빠른 dynamic 몸이 한 걸음에 지나친 센서를 [`solver.c`](https://github.com/erincatto/box2d/blob/v3.2.0/src/solver.c#L294-L310)에서 "센서 맞음"으로 적고, [`sensor.c`](https://github.com/erincatto/box2d/blob/v3.2.0/src/sensor.c#L156-L164)는 그것을 다음 겹침 계산에 한 번 더한다. 그래서 얇은 센서를 한 걸음에 지나가도 `onHit`과 `onLeave`가 오지만, 그런 빠른 몸이 센서에서 나갈 때의 `onLeave`는 한 걸음 늦을 수 있다(초당 4320점의 공으로 확인). 센서가 붙은 빠른 몸은 연속 충돌을 하지 않는다(Codex 9). 규격에 적었다.
- **kinematic은 연속 충돌이 없다**: 초당 9000점의 kinematic 막대(폭 10점)가 반지름 5점의 공을 그냥 지나갔다. 연속 충돌은 dynamic과 static 사이뿐이다. 규격에 적었다.
- **회전의 적분**: Box2D는 걸음마다 회전을 `q + h·ω·q⊥`를 정규화해 나아가므로 한 걸음에 `atan(h·ω)`만큼 돈다. FPS 1에서 초당 270도로 1초 돌면 269.965도다(시험은 이 식으로 본다).

### 11.4 시험

시험이 327개에서 344개가 되었다(물리 34 → 47, 오류 185 → 189). 새로 넣은 것: 숨은 씬에서 `Group.add`로 옮기고 옛 그룹 지우기, 1e100의 중력·1e39의 속도·1e30 배율의 바닥·1e100의 자리에서 쉬었다 돌아오기(속도 그대로), 크기 0이 되면 센서와 바닥 모두 `onLeave`, 다시 커지면 `onHit`, 잠든 상자 밑의 바닥을 옮기거나 잠든 상자를 허공으로 옮기기, `oneWay` 위의 더미 여덟, 아래에서 천천히 올라오는 공, 바닥 0.2점 위의 `isOnGround`, 거꾸로 선 몸과 static 천장의 `isOnGround`, FPS 1의 회전, 한 걸음의 떨어짐이 닿음보다 먼저(뒤에 만든 센서에서 나가고 먼저 만든 센서에 들어가기), 몸 없는 이름표 70개 뒤의 몸, 마지막 세계에서 한 목록의 몸 둘 옮기기, 원점에서 천만 점 떨어진 `hits`, 초당 9000점과 100000점의 빠르기. 오류: dynamic의 `oneWay = false`, 64번째 몸 이름표, `ignore`의 64번째 이름, 129번째 세계가 필요한 `Group.add`.

그림이 바뀐 것은 물리의 셋(더미, 상태 표시의 테두리, 예제 `29-physics`)뿐이다. 회전을 걸음마다 더하고 깨우기가 바뀐 만큼이고, 셋 모두 눈으로 확인했다(더미가 도는 발판 위를 구르고, 테두리가 몸과 맞고, 주인공이 승강대에 서 있다).

### 11.5 제안으로 남긴 것

agy 13의 사용성 셋은 API를 늘리거나 엔진 기본값을 바꾸는 것이라 사용자가 정할 일이다.

- **`bounce`의 문턱**: Box2D의 `restitutionThreshold`는 1m/s(16점/초)라, 그보다 느리게 부딪히면 `bounce = 1`이어도 튀지 않는다. 벽돌 깨기처럼 느린 공을 튀기는 게임이면 낮추는 편이 낫다(예: 1점/초). 지금 시험의 튐(184.5점에서 2% 안)에는 영향이 없을 것으로 보지만, 더미의 그림은 바뀐다.
- **`oneWay`에서 내려오기**: 지금은 `setBody`를 다시 불러 `ignore`를 바꿔야 한다. 몸에 `dropThrough()`(그 순간 받치던 `oneWay`를 그 몸이 떠날 때까지 지나가게) 같은 메서드 하나면 플랫포머의 "아래 + 점프"가 된다.
- **kinematic 되감기**: kinematic의 `setX`는 언제나 그 프레임의 속도로 바뀌어, 오른쪽 끝의 발판을 `setX(0)`으로 되돌리면 그 길의 몸을 쓸고 간다. 순간 이동을 뜻하는 방법(예: `setXY` 다음 한 프레임은 옮김 없음으로 보는 `teleport(x, y)`)이 있으면 좋다.
- 검토 파일(`codex-result.md`, `agy-result.md`)은 임시 폴더에 두었고 지금은 남아 있지 않다.

## 12. CPU 가속 (2026-12-04)

사용자가 받아 온 의견(GPU보다 먼저 Box2D의 CPU 가속 셋: ① 멀티스레드 ② SIMD ③ 1/240초 네 번 대신 `b2World_Step(1/60, 4)`)을 Codex와 Claude가 검토하고, 사용자가 ①②를 적용하고 규격을 고치라고 정했다.

### 12.1 잰 것

i7-10700F(논리 코어 16), 창 없는 모드. 임시 사본에 걸음 시간을 재는 코드를 넣어 쟀다(그 사본은 남아 있지 않다). 결정적인 장면: 몸 2000개(상자와 원, 센서, `oneWay` 승강대, 도는 kinematic 막대, 몸마다 `onHit`), 400프레임 = 1600걸음.

| 빌드 | 물리 걸음 | 배 | 결과 |
|---|---|---|---|
| 전 (SIMD 끔, 1 스레드) | 2769ms | 1 | CRC `728dcdf3`, 사건 66840 |
| SIMD (이 CPU에서는 Box2D가 실행할 때 AVX2를 고른다 → 13) | 1510ms | 1.8 | 같음 |
| SIMD, `-mavx2`로 빌드 (같은 AVX2 경로) | 1510ms | 1.8 | 같음 |
| 4 스레드 | 1043ms | 2.7 | 같음 |
| 8 스레드 | 903ms | 3.1 | 같음 |
| SIMD + 4 스레드 | 685ms | 4.0 | 같음 |
| SIMD + 8 스레드 | 676ms | 4.1 | 같음 |
| SIMD + 한 번에 4 서브스텝(③) | 564ms | 4.9 | 다름(사건 70519) |

- `30-physics-storm`의 몸 4200개(시작 2200개에 Z를 여러 번): 전에는 물리만 프레임당 13.7ms로 60FPS의 예산(16.7ms)을 거의 다 썼다. SIMD + 4 스레드로 3.6ms.
- `31-quake-tower`는 물리가 걸음당 1µs도 안 되어 차이가 없다.
- 주의: `30-physics-storm`은 `math.random`을 시드 없이 써서 한 스레드에서도 실행마다 그림이 다르다. 결정성은 위의 장면과 시험으로 봤다.

### 12.2 판정

- **②SIMD**: Box2D의 스칼라 경로도 4칸을 같은 연산, 같은 차례로 흉내 내고(`contact_solver_wide.inl`, FMA 없음) `-ffp-contract=off`이므로, 스칼라·SSE2·AVX2의 결과가 비트까지 같았다. 10장에서 SIMD를 끈 까닭("SIMD 경로와 스칼라 경로가 섞이지 않게")은 실제로는 없는 걱정이었다. ~~AVX2는 더 빠르지 않고 AVX2가 없는 CPU에서 돌지 않으므로 기본(SSE2)으로 둔다.~~ **(→ 13: 틀렸다. 기본 빌드도 Box2D가 실행할 때 AVX2를 고르므로 두 빌드가 같은 경로를 돌았다)**
- **①멀티스레드**: Box2D 3.2는 콜백 없이 `workerCount > 1`이면 내장 스케줄러를 쓰지만(Codex가 짚었다, `physics_world.c:294-301`), 그 스케줄러는 **세계마다** 스레드를 만든다. pixel은 목록마다 세계라 128개까지 생기므로, 모든 세계가 함께 쓰는 작업자를 `px_window.c`에 두고 `enqueueTask`·`finishTask`로 준다. 세계들은 어차피 차례로 걸음을 돈다. Box2D 3.2의 작업은 스스로 일을 나눠 가지고, 부른 스레드가 0번 일꾼으로 늘 앞으로 나아가므로(`solver.c:1027-1043`) 작업이 늦게 시작되거나 스레드가 적어도 맞게 끝난다.
- 콜백의 안전: pre-solve는 접촉을 찾는 단계에서 불려 두 몸을 읽기만 한다(그 단계에서 몸은 바뀌지 않는다). pre-continuous는 bullet이 아닌 빠른 몸이 static 몸과 부딪힐 때만 불린다(`solver.c:200`). static 몸은 걸음 동안 바뀌지 않고 빠른 몸은 그 스레드가 맡고 있다. pixel에는 bullet이 없다.
- **③서브스텝**: 빠르지만 사건을 1/240초마다 보던 것이 프레임마다가 되고 FPS에 따라 결과가 달라진다(규격 5.5의 약속과 FPS 1~240의 시험). 연속 충돌과 잠듦의 때도 바뀐다. 최적화가 아니라 규격의 결정이라 하지 않았다.
- 의견의 "상태 표시의 `update`는 물리+스크립트"는 코드와 맞았다(`pixel.c`의 재는 구간이 `px_move`부터). 규격 8.1의 설명("`update`와 타이머")이 좁아서 고쳤다.

### 12.3 넣은 것

- `build.py`: Box2D 옵션에서 `-DBOX2D_DISABLE_SIMD`를 뺐다(`-ffp-contract=off`는 그대로). 라이브러리 이름의 해시가 옵션에서 오므로 다시 빌드된다.
- `px_window.c`·`px_window.h`: 물리의 작업자 `pxw_jobs`·`pxw_job_start`·`pxw_job_finish`. 스레드 수는 그리기와 같은 수(`SOFIA_PIXEL_THREADS` 또는 논리 코어)에서 4개까지(`PXW_MAX_JOBS`: 4와 8의 차이가 작았다. 8 스레드면 제약을 풀 때 기다리며 도는 일꾼만 는다). 큐는 256칸(Box2D가 한 걸음에 128개까지 낸다 **→ 13: 256개(`B2_MAX_TASKS`)이고 한꺼번에는 몇 개뿐**), 넘치면 부른 스레드가 바로 돈다. `pxw_job_finish`는 아직 아무도 가져가지 않은 작업을 직접 돈다 **(→ 13: 기다리는 동안 다른 작업도 돈다)**. `pxw_workers_end`가 함께 멈춘다.
- `px_body.c`: `workerCount = pxw_jobs()`, 2 이상이면 작업 콜백. 머리 주석에 콜백의 안전을 적었다.
- 시험: "작업자 수"에 몸 2000개를 물리 스레드 1, 3, 4개로 600프레임 돌려 프레임마다 CRC와 사건 수가 같은지(346개). 다른 시험의 기대 값은 하나도 바뀌지 않았다.
- 결과(창 없는 모드, 프레임 전체, 시작 시간 포함): 몸 2000개 장면 3.29 → 1.31초, `30-physics-storm` 2200개 5.05 → 2.29초, 4200개 10.38 → 4.44초, `31-quake-tower` 0.20 → 0.20초.

### 12.4 남긴 것 (Codex)

- 세계마다 전체 몸 배열을 다시 훑는 것(`world_frame`, `bodies_frame`), 걸음마다 dynamic 몸의 깨어 있음과 회전을 Box2D의 함수로 묻는 것(Box2D의 몸 사건 `b2World_GetBodyEvents`로 움직인 몸만 볼 수 있다 **→ 13에서 바꿨다**), 사건이 몰릴 때 쌍을 선형으로 찾고 `memmove`하는 것. 위의 장면에서 물리 걸음 밖의 시간은 스크립트까지 프레임당 약 1.4ms라 급하지 않다.
- 창 모드의 그리기(`draw`)는 창 없는 모드에서 재지 못했다(합성을 건너뛴다).

## 13. 가속 뒤의 검토와 고침 (2026-12-04)

사용자가 "개선 후에도 성능이 별로 좋아진 것 같지 않다"며 물리 구현 전체의 검토를 Codex와 agy에게 맡겼다(검토 파일 `codex-report.md`, `agy-report.md`는 임시 폴더에 두었고 지금은 남아 있지 않다). 둘의 결과를 Claude가 소스로 확인하고 정리한 것 중에서, 사용자가 정확성 1~5와 성능 1~3을 고르라고 정했다.

### 13.1 왜 덜 빨라 보였나

- 창 모드에서 `30-physics-storm`(2200개)은 가속 전에도 프레임 일이 16.7ms 안이라 60FPS였다. 남는 시간은 vsync를 기다리는 시간(`present` 약 10ms)으로 바뀔 뿐 눈에 보이지 않는다. 4200개쯤 되어야 가속 전의 물리(13.7ms)가 예산을 넘었다.
- `29-physics`, `31-quake-tower`는 물리가 프레임당 0.03ms도 안 되어 처음부터 차이가 없다.

### 13.2 정확성

1. **pre-solve의 닿는 점**: 콜백 때 `manifold.points[].anchorA`는 몸 A의 **원점**에서 잰 것이다(`contact.c:563`의 `transformA.p`; 질량 중심으로 옮기는 것은 콜백 뒤 `contact.c:649`). `b2Body_GetWorldCenter`를 더하던 것을 `b2Body_GetPosition`으로 고쳤다. 판정 모양이 가운데에서 벗어난 몸(`setHitBox`의 `dx`, `dy`)이 도는 발판에 닿을 때만 차이가 난다.
2. **`oneWay`와 접촉 재활용**: Box2D 3.2는 거의 움직이지 않는 접촉의 점을 다시 쓰며 pre-solve를 건너뛴다(`physics_world.c:531`, `docs/simulation.md`). 그래서 한 번 내린 판정(떨어뜨림 또는 받침)이 굳었다. 발판 몸만 `enableContactRecycling = false`(두 몸이 모두 켜야 재활용한다, `contact.c:287`).
   - 끄자 숨어 있던 버그가 드러났다: 발판에 가만히 놓인 상자를 접촉이 아주 조금(초당 0.016점) 밀어 올리면 "올라가는 중"으로 보고 놓아 주어, 조금씩 빠지다가 떨어졌다(시험 "eight boxes stacked on a oneWay platform"이 잡았다). Box2D의 잠듦 기준 속도(0.05m/s = 초당 0.8점)보다 빠를 때만 올라옴으로 본다(`PXB_REST_SPEED`).
   - 기대 값 셋이 바뀌었다: 도는 `oneWay` 발판이 있는 더미, 그 상태 표시, `29-physics`. 그림을 보고 확인했다: `29-physics`는 거의 같고, 더미는 쌓인 모양만 다르다(둘 다 자연스럽다).
3. **사건 단계에서 옮긴 몸**: `onHit`에서 다른 몸을 `Group.add`·`setLayer`로 옮기면 그 몸은 세계를 떠나고 접촉도 끝나는데, 그 프레임의 남은 사건은 그대로 불렸다(agy, `px_dobj.c`의 `alive`만 보던 곳). 몸에 자리 번호(`Body.place`, 세계를 떠날 때마다 1 늘어남)를 두고 사건에 그때의 번호를 적어, 다르면 건너뛴다. 시험을 더했다(347개).
4. **AVX2**: 12장에서 "AVX2는 더 빠르지 않다"고 했으나 틀렸다. Box2D는 `contact_solver_w8.c`를 GCC의 대상 지정으로 AVX2로 따로 컴파일해 두고, 실행할 때 CPUID로 골라 쓴다(`simd.c`의 `b2HasAVX2`, `b2GetSIMDWidth`). 이 PC의 기본 빌드도 AVX2 경로를 돌았으므로 `-mavx2`와 시간이 같았다. AVX2가 없는 CPU에서는 SSE2 경로로 돈다. 12.1의 표와 `build.py`, `px_body.c`, 규격 1장의 글을 고쳤다.
5. **작업 큐**: 주석의 "128개"는 256개(`B2_MAX_TASKS`, `constants.h:32`)였다. 한꺼번에 큐에 있는 것은 몇 개뿐이다(병렬 for의 일꾼 수, 트리 작업, 섬 나누기). 그리고 작업이 끝나면(`JOB_DONE`) 칸이 비었다고 보아, `finish` 전에 다른 작업이 그 칸에 들어가면 손잡이가 다른 작업을 가리킬 수 있었다. `JOB_FREE`를 두어 칸은 그 손잡이의 `finish`만 비운다. `finish`는 기다리는 동안 큐의 다른 작업을 돈다(agy: 병렬 for에서 부른 스레드가 이미 가져간 작업을 기다리느라 놀아, 사실상 3 스레드였다).

### 13.3 성능

1. **몸 사건**: 걸음마다 모든 dynamic 몸에 깨어 있음과 회전을 묻던 것(Box2D 함수 3번)을 `b2World_GetBodyEvents`로 바꿨다. 걸음에서 깨어 있던 몸만 온다(`solver.c:622`, 연속 충돌 뒤의 자리로 고쳐져 온다 `solver.c:458`). 결과가 비트까지 같은 근거:
   - 걸음 전에 깨어 있던 몸은 그 걸음에 사건이 있다. 걸음 안에서 깨어난 몸은 잠듦 시간이 0이 되어(`solver_set.c:55`) 그 걸음에 다시 잠들지 않는다. 그래서 "걸음 전이나 뒤에 깨어 있었다"는 "사건이 있었거나, 마지막 걸음 뒤에 깨어 있다"와 같다. 마지막 것은 그대로 묻는다.
   - 사건이 없는 걸음에서 몸은 돌지 않았으므로 그 걸음의 각도 차 `atan2(s·c0 − c·s0, …)`는 정확히 +0이고, 더해도 합이 바뀌지 않는다(호스트는 `-std=c11`이라 GCC가 곱셈과 덧셈을 합치지 않는다).
2. **듣는 몸이 없는 쌍**: `onHit`·`onLeave`가 있는 몸만 Box2D에 접촉 사건을 켜고(`enableContactEvents`. 한쪽만 켜도 사건이 난다, `contact.c:294`), 센서의 사건은 호스트가 거른다. 그런 쌍은 사건이 생기지 않으므로 쌍 목록에도 넣지 않는다. 몸의 함수는 `setBody` 때 정해져 바뀌지 않으므로 사건의 짝이 어긋나지 않는다.
3. **그리기의 띠**: 객체마다 걸치는 띠를 미리 적어 두어(그리는 순서대로) 띠는 자기 객체만 본다. 전에는 띠마다 모든 객체를 훑었다.

확인: `oneWay`의 세 고침(13.2의 1, 2)만 되돌린 빌드가 전의 시험 346개를 모두 통과했다. 곧 성능의 고침과 작업 큐는 그림과 사건을 비트까지 바꾸지 않는다.

### 13.4 잰 것

i7-10700F, 창 없는 모드, 프레임마다 합성(`--frame-hashes`), 그리기 16 스레드·물리 4 스레드, 프레임당 ms(두 번 잰 범위). `30-physics-storm`은 임시 사본에 `math.randomSeed(11)`을 넣어 결정적으로 했다. "걸음"은 `pxb_step` 전체라 13.3의 1로 옮겨 간 회전 누적(`atan2`)이 이제 여기 든다.

| 장면 | 전: 걸음 / 호스트 / 합 | 뒤: 걸음 / 호스트 / 합 |
|---|---|---|
| 몸 2000개(모두 `onHit`, 모두 돈다) | 1.83 / 0.76 / 2.59 | 2.23~2.59 / 0.22~0.29 / 2.44~2.88 |
| storm 2200개 | 2.05~2.65 / 1.07~1.51 / 3.12~4.16 | 2.38~2.71 / 0.11~0.18 / 2.49~2.89 |
| storm 4200개 | 4.19~4.31 / 2.39 / 6.58~6.70 | 4.78~4.83 / 0.25~0.26 / 5.04~5.09 |

- 호스트 쪽 루프는 2.4ms에서 0.26ms가 되었다(4200개). 합으로는 약 1.6ms(24%) 줄었다. 몸 2000개 장면은 몸마다 `onHit`가 있고 모두 돌아서(걸음마다 `atan2`) 잡음 안의 차이다.
- `finish`가 다른 작업을 도는 것만 뺀 빌드와 비교: 0~0.25ms 차이로 잡음 수준이다.
- 합성(compose)은 그대로다(1.16 → 1.17~1.20, 2.10 → 2.13). 이 화면들(240·320줄, 띠 15~20개)에서는 띠마다 모든 객체를 훑는 것이 원래 싸서 띠 분류의 이득이 보이지 않는다. 화면이 크고 객체가 많을 때를 위한 것이다.
- 남은 큰 몫은 Box2D의 걸음 자체(4200개에서 약 4.5ms)와 합성이다.
