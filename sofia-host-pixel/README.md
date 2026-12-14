# pixel 호스트

Sofia 프로그램이 **픽셀 화면**(가로·세로 160~800점, 없으면 640×480, RGB)에 디스플레이 객체(PNG 그림과 그 한 부분, 애니메이션 스프라이트, 점 그림, 도형, 글자, 그룹)를 띄우고 버튼·키보드·마우스·터치를 읽는 게임 호스트다. 객체는 한 번 만들면 떠 있고, 위치·회전·배율·투명도를 바꾸면 그대로 보인다. 창은 SDL3이고, 창 크기를 마우스로 바꾸면 비율을 지켜 꽉 채우고 남는 곳은 검정이다(레터박스). 규칙은 [규격.md](규격.md)에 있다.

## 받아서 쓰기 (Windows)

[Releases](https://github.com/salesiopark/sofia-host-pixel/releases)에서 `pixel-<버전>-win-x64.zip`을 받는다. 빌드한 `pixel.exe`가 들어 있어서 컴파일러가 필요 없다.

- **IDE에서:** sofia-ide의 호스트 보기에서 Pixel의 **내려받아 설치**를 누르고 다시 시작한다. 손으로 하려면 zip을 플러그인 폴더(`%APPDATA%\Sofia Core IDE\plugins\`)에 풀어 `plugins\pixel`이 되게 하고 호스트 보기에서 설치한다.
- **명령 줄에서:** [sofia-script 릴리스](https://github.com/salesiopark/sofia-script/releases)를 푼 폴더 안에 풀어 `pixel\`이 그 폴더 바로 아래에 오게 한다. 그러면 sofia-script 릴리스에 든 Python과 컴파일러를 쓴다:

  ```
  pixel\pixel.cmd pixel\examples\pixel-ex\02-breakout\main.sf
  pixel\pixel.cmd --headless --frames 60 main.sf        (창 없이: 마지막 프레임의 CRC-32)
  ```

  PowerShell에서는 `.\pixel\pixel.cmd …`라고 쓴다. 다른 자리에 풀었다면 환경변수 `SOFIA_SCRIPT_DIR`에 sofia-script 폴더를, `SOFIA_PYTHON`에 Python을 적는다.

## 파일

| 파일 | 하는 일 |
|---|---|
| `px_core.c`, `px_core.h` | 모듈 `pixel`의 함수(크기, 버튼, 키보드·마우스·터치, 프레임, `run`), 내장 글꼴, CRC-32와 PNG 쓰기 (OS·SDL 없음) |
| `px_sound.c`, `px_mp3.c`, `dr_mp3.h` | 소리(`px.Sound`): WAV 읽기, 16개까지 섞기, MP3는 dr_mp3 v0.7.4(David Reid, 퍼블릭 도메인 또는 MIT No Attribution, github.com/mackron/dr_libs 커밋 aec2dd2, 고치지 않음)로 푼다 |
| `tests_data/tone440.mp3` | 시험용 MP3(440Hz 0.5초, 여기서 LAME로 만들었다) |
| `tests_data/galmuri11-sub.ttf` | 시험용 글꼴: 갈무리11에서 시험이 쓰는 글자만 남긴 것(fontTools, OFL: `galmuri11-sub-OFL.txt`) |
| `px_dobj.c` | 디스플레이 객체(그림·그림의 부분·스프라이트·점 그림·도형·글자·그룹)와 그림 시트, 경로마다 한 번 읽는 그림, 그리는 목록, `update` 부르기, 타이머, 씬(`px.Scene`, `px.goto`)과 층(`setLayer`), 겉모양 효과(`wave`, `flash`, `blink`), 회전·배율·투명도 합성 (OS·SDL 없음) |
| `px_body.c`, `px_body.h` | 물리 엔진 Box2D v3.2.0(Erin Catto, MIT, github.com/erincatto/box2d)을 감싼 얇은 층: 세계, 몸과 모양, 1/240초 걸음, 닿음 사건, 한쪽 발판 (OS 없음). `px_dobj.c`의 겹침 검사(`hits`)는 Box2D를 쓰지 않는다 |
| `px_font.c`, `px_font.h`, `stb_truetype.h` | `Text`의 글꼴(규격 6.5): 내장 `'basic'`·`'galmuri'`와 글꼴 파일(TTF·OTF). 글꼴 파일은 stb_truetype v1.28(Sean Barrett, 퍼블릭 도메인 또는 MIT, github.com/nothings/stb, 고치지 않음)로 그린다 (OS 없음) |
| `px_galmuri.c`, `fonts/` | 내장 한글 글꼴 `'galmuri'`의 표: `fonts/make_galmuri.py`가 갈무리11(Galmuri 2.40.3, Lee Minseo, SIL Open Font License 1.1)의 BDF에서 만든다. 라이선스는 `fonts/Galmuri-OFL.txt`이고, `build.py`가 `pixel.exe` 옆에 둔다 |
| `px_png.c`, `px_png.h` | PNG 읽기: zlib 없이 inflate와 행 필터, 모든 색 형식 (OS 없음) |
| `px_window.c`, `px_window.h` | SDL3 창: 레터박스, 키보드·게임패드, 프레임 시계, 그리기의 작업자 스레드(`pxw_parallel`), 물리의 작업자 스레드(`pxw_job_start`·`pxw_job_finish`, Box2D의 작업 시스템) |
| `pixel.c` | `pixel.exe`: 인자, 시작, 한 프레임, 끝(규격 1장), 자원 루트(`--root`)에서 자원 읽기, 창 없는 모드 |
| `pixel.py` | 실행 도구: `config.sf` 읽기 → 이 호스트용으로 `build/`에 컴파일 → `pixel.exe` 실행 |
| `pixel.cmd` | `pixel.py`를 부르는 명령. Python은 `SOFIA_PYTHON`, 없으면 바깥 폴더의 `python\python.exe`(sofia-script 릴리스), 없으면 `python` |
| `release.json` | 릴리스 zip에서 뺄 것과 빌드 명령, 릴리스 저장소(`sofia-host/tools/make_release.py`가 읽는다) |
| `build.py` | `sofia-host-pixel/build/pixel.exe`와 `SDL3.dll` 빌드. SDL3 MinGW 패키지는 처음 한 번 `.sdl3/`에, Box2D 소스는 `.box2d/`에 내려받아(둘 다 SHA-256 확인) Box2D는 정적 라이브러리로 컴파일해 둔다. 갈무리 글꼴의 라이선스 `fonts/Galmuri-OFL.txt`와 Box2D·SDL3의 라이선스를 `pixel.exe` 옆에 복사한다 |
| `tests.py`, `tests_expected.txt` | 시험 (창 없는 모드의 프레임 CRC, 오류 메시지, PNG 읽기, 물리) |
| `sofia-plugin.json`, `ide/` | 이 폴더를 **IDE 플러그인 패키지**로 만든다: `ide/app/`(메인 프로세스의 플러그인 `pixel-plugin.js`, 화면 쪽 `pixel-renderer.js`·`pixel.css`, 도트·Shape·복합개체 편집기, PNG 읽기·쓰기, IDE 자동 시험 `selftest.js`), `ide/tools/selftest.js`(그 시험을 sofia-ide에 설치한 상태로 돌리는 시작 파일), `ide/core/`(실행 코어에 올리는 호스트 정의 `hosts/pixel.js`, 완성 목록 `pixelapi.js`, Node 시험 `test/`). sofia-ide의 호스트 보기에서 설치한다. 화면·키·편집기·시험은 [IDE 기능 안내](docs/ide/IDE.md), 그 계획 문서도 `docs/ide/`에 있다 |

## 쓰는 법

```
python sofia-host-pixel/build.py                                 # 한 번 (C 소스를 고친 뒤에도)
python sofia-host-pixel/pixel.py sofia-host-pixel/examples/pixel-ex/02-breakout/main.sf
python sofia-host-pixel/tests.py
(cd sofia-host-pixel && node --test ide/core/test/*.test.js)     # IDE 플러그인의 시험 (sofia-ide가 Sofia 폴더에 있어야 한다)
(cd sofia-host-pixel && node ../sofia-ide/node_modules/electron/cli.js ide/tools/selftest.js --selftest)
```

**이 폴더가 놓인 자리를 추측하지 않는다.** `pixel.py`·`build.py`·`tests.py`는 Sofia 코어를 환경변수 `SOFIA_SCRIPT_DIR`(IDE가 실행할 때 넣어 준다)에서, 없으면 위쪽 폴더의 `sofia-script/`에서 찾고, `pixel.exe`는 이 폴더의 `build/`에 둔다(옛 한 폴더 배치 `<Sofia>/2-c/hosts/pixel`만 예외로 `2-c/build/`). 그래서 `Sofia/sofia-host-pixel`에서도, 설치한 플러그인 폴더에서도 같은 코드가 돈다.

VS Code에서는 F5다. 시작 파일에 `import pixel`이 있거나 `config.sf`에 `const HOST = 'pixel'`이 있으면 확장이 이 호스트로 실행한다.

## 가장 작은 프로그램

```lua
-- config.sf
const HOST = 'pixel'
const BACKGROUND = '#1b2340'
```

```lua
-- main.sf
import pixel as px

let ball = px.Circle(8, '#f7d84a')          -- 만들면 화면 가운데에 뜬다
px.Text('HELLO', '#ffffff').setY(10)

func update(dt)
    if px.down('left') then ball.setX(ball.getX() - 2) end
    if px.down('right') then ball.setX(ball.getX() + 2) end
end

px.run(update)
```

setter는 객체를 돌려주므로 잇는다. 자리와 크기는 `setXY`, `setScale`로 한 번에 바꾼다(규격 5장): `px.Text('HI').setXY(60, 20).setScale(2).setRot(15)`.

물체마다 움직임을 따로 두려면 클래스를 상속하고 `update` 메서드를 쓴다(호스트가 프레임마다 부른다).

```lua
class Ship(px.Image)
    func init()
        super.init('ship.png')
    end
    func update(dt)
        self.setRot(self.getRot() + 3)
        if px.pressed('a') then return true end     -- true: 화면에서 빠진다
    end
end

Ship()
```

정해진 시간마다 할 일은 타이머로 한다(프레임으로 세므로 창 없는 시험에서도 매번 같다, 규격 7.1).

```lua
px.Timer(0.5, func(n) Rock() end, math.HUGE)        -- 0.5초마다 끝없이 (시간은 초 단위)
enemy.addTimer(0.2, func(n) enemy.shoot() end, 3)   -- enemy가 빠지면 함께 끝난다
bullet.removeAfter(1.5)                             -- 1.5초 뒤에 remove()
```

`Circle`, `Rect` 말고도 꼭짓점으로 만든 도형이 있다(규격 6.7). 모두 `px.Shape`의 자식이고, 꼭짓점을 감싸는 상자의 가운데가 `(x, y)`다.

```lua
px.Shape({{0, -16}, {14, 12}, {-14, 12}}, '#fde047')   -- 꼭짓점 리스트로
px.Polygon(18, 6, '#38bdf8')                           -- 반지름, 꼭짓점 수
px.Star(20, '#f97316').setSpikes(7).setRatio(0.4)
px.Heart(20, '#f472b6').setLineColor('#ffffff').setLineWidth(2)
px.RoundRect(40, 26, '#a3e635').setCornerRadius(8)
px.Arrow(20, '#e5e7eb')                                -- 위를 가리킨다, setRot로 돌린다
```

걷기·폭발처럼 프레임을 넘기는 그림은 시트와 스프라이트다(규격 6.8~6.10). 같은 크기의 프레임이 격자로 놓인 PNG를 `ImageSheet`로 나누고(프레임 번호는 왼쪽 위가 0), `Sprite`가 시퀀스 dict를 `play`한다. 시트 하나를 스프라이트 여럿이 함께 써도 그림은 한 벌이다.

```lua
let sheet = px.ImageSheet('hero.png', 16, 16)          -- 16×16 프레임들
let WALK = {time = 0.5, frames = {0, 1, 2, 3}}         -- 한 바퀴 0.5초
let hero = px.Sprite(sheet).setScale(3)
hero.play(WALK, px.INF)                                -- 끝없이 (px.INF는 math.HUGE)
px.Sprite(boomSheet).setXY(x, y).play({time = 0.5, onEnd = func(o) o.remove() end})   -- 한 번 돌고 사라진다
px.ImageRegion('items.png', 11, 0, 9, 11)              -- 아틀라스의 한 부분 (x, y, w, h)
px.Image(coinSheet, 0)                                 -- 시트의 한 프레임을 정지 그림으로
```

`update`에서 프레임마다 `play`를 부르면 늘 처음 프레임으로 돌아간다. 걷기·서기·뛰기 같은 상태가 바뀔 때만 부른다. luasopia에서 옮길 때는 아래 표를 본다.

| luasopia | pixel |
|---|---|
| `Sprite(sheet, {time = 800, loops = 1}):play()` (ms, `loops` 기본 끝없이) | `px.Sprite(sheet).play({time = 0.8})` (초, `loops`는 둘째 인자이고 기본 1) |
| `Sprite(sheet, {walk = {...}, jump = {...}}):play('jump')` | `let JUMP = {...}`, `hero.play(JUMP)` (시퀀스 이름은 변수) |
| 프레임 번호 1부터, `setFrame(1)`이 처음 | 0부터, `setFrame(0)`이 처음 |
| `Image(sheet, n)` | `px.Image(sheet, n - 1)` |
| `ImageRegion(url, {x = 32, y = 0, width = 16, height = 16})` | `px.ImageRegion(path, 32, 0, 16, 16)` |
| `setAnchor(ax, ay)` | 같다(규격 5장). `getAnchor()`는 `getAnchorX()`, `getAnchorY()` |
| `tint` | 아직 없다 |

같은 속도로 움직이거나 도는 것은 `update` 없이 초당 변화량으로 한다(규격 5.1): `px.Circle(4, '#fde047').setDy(-360).removeAfter(1)`, `star.setDrot(90)`.

정한 시간에 목표 값으로 가는 것은 `shift`다(규격 5.2). dict 하나는 한 걸음, dict의 리스트는 차례로 하는 걸음들이고, 둘째 인자는 바퀴 수다.

```lua
px.Text('+10').setX(x).setY(y).shift({time = 0.4, y = y - 20, alpha = 0, onEnd = func(o) o.remove() end})
guard.shift({{time = 1, x = 400}, {time = 1, x = 80}}, math.HUGE)     -- 끝없이 왕복
```

출렁이기·번쩍이기·깜박이기는 겉모양 효과다(규격 5.4). 객체의 값(`getX()` 등)은 그대로 두고 그리는 모양만 바꾸므로, 움직이는 객체에도 함께 건다. `wave`의 `x`·`y`·`rot`는 더하는 양, `scale`·`alpha`는 곱하는 배다(`shift`의 같은 키는 목표 값).

```lua
coin.wave({time = 1, y = -4}, math.HUGE)              -- 4점 위로 갔다가 돌아오기를 끝없이
heart.wave({time = 0.6, scale = 1.25}, math.HUGE)     -- 1.25배로 부풀었다 돌아오기
enemy.flash('#ffffff', 0.1, 3)                        -- 맞았을 때: 하얗게 세 번
ship.blink(0.1, 10)                                   -- 1초 동안 깜박이기
```

키보드, 마우스, 터치는 `update`에서 읽는다(규격 4.1). 터치 화면에서는 첫 손가락이 마우스의 `'left'`가 되므로, 마우스로 만든 게임이 그대로 돈다. 여러 손가락이 필요하면 `px.touches()`를 쓴다.

```lua
if px.keyPressed('space') then jump() end                     -- 키 이름: 'a'~'z', '0'~'9', 'f1'~'f12', 'space', 'shift' …
if px.mousePressed('left') then shoot(px.mouseX(), px.mouseY()) end
for t in px.touches() do print(t.id, t.x, t.y, t.phase) end    -- phase: 'begin', 'move', 'end'
```

소리는 `px.Sound`다(WAV, MP3, 규격 7.2). 파일을 한 번 읽어 두고 필요할 때마다 `play()`한다.

```lua
let shot = px.Sound('shot.wav')
shot.play()                                         -- 겹쳐 울려도 된다
px.Sound('music.mp3').setVolume(0.6).play(true)     -- 배경 음악: 끝없이 되풀이
```

제목·판·결과처럼 화면을 나누려면 씬을 쓴다(규격 7.3, luasopia와 같다). 씬 하나가 `px.Scene`을 상속한 클래스 하나이고, `init`에서 만든 객체가 그 씬에 들어간다. 숨은 씬은 그대로 멈춰 있다가 다시 보이면 이어진다.

```lua
class Title(px.Scene)
    func init()
        super.init()
        px.Text('MY GAME', '#ffffff').setScale(4)
    end
    func update(dt)                                 -- 이 씬이 보이는 동안
        if px.pressed('a') then px.goto(Play, 'fade') end      -- 효과: 'fade', 'slideLeft', 'slideRight', 'rotateLeft', 'rotateRight'
    end
end
px.goto(Title)
```

모든 씬 아래나 위에 늘 남을 것은 층으로 옮긴다(규격 5.3). `bg`와 `ui`는 숨지 않고, 씬이 바뀌는 동안에도 제자리에 있다.

```lua
px.Rect(480, 40, '#334466').setXY(240, 300).setLayer('bg')          -- 모든 씬 아래
let score = px.Text('0', '#ffffff').setXY(40, 10).setLayer('ui')    -- 모든 씬 위
```

부딪힘은 두 가지다(규격 5.5). 겹침만 보려면 `hits`, 떨어지고 튀고 쌓이는 것은 물리 몸이다.

```lua
if bullet.hits(enemy) then enemy.remove() end                       -- 보이는 모양이 겹치는가
px.setGravity(0, 900)                                               -- 점/초²
px.Rect(480, 20, '#808890').setXY(240, 310).setBody('static')        -- 바닥
let ball = px.Circle(6, '#40c0f0').setXY(240, 40)
ball.setBody('dynamic', {bounce = 0.8, onHit = func(me, other, nx, ny)
    if other.getTag() == 'coin' then other.remove() end
end})
let lift = px.Rect(60, 8, '#50a0ff').setXY(100, 200).setBody('kinematic', {oneWay = true})
lift.setDx(40)                                                      -- 탄 몸을 나르는 발판
```

같은 그룹(또는 씬, 층)에 있는 몸끼리만 부딪히고, 상태 표시를 켜면 몸의 테두리가 보인다.

키: 화살표·WASD(방향), Z·X·C·V(`a`·`b`·`x`·`y`), Enter(`start`), Esc(끝). 게임패드도 된다. **백틱(`)** 은 화면 맨 위에 상태 표시(해상도, 프레임 수, 객체 수, 메모리)를 켜고 끈다(규격 8.1).

예제는 [examples/pixel-ex](examples/pixel-ex/README.md)에 있다. Pixel 플러그인을 설치한 Sofia IDE에서 PNG를 클릭하거나 **Ctrl+Shift+D**로 새 그림을 만든다. [내장 도트 편집기](docs/ide/IDE.md)에서 **Ctrl+S**로 PNG를 저장하고 **Ctrl+E**로 점 그림이나 스프라이트를 `.sf` 모듈로 내보낸다.

프로젝트 폴더를 열고 AI 창에 `/dotmap 물고기를 32x32로 그려줘`를 입력하면 새 도트 탭에서 그리는 과정을 볼 수 있다. 크기를 생략하면 32×32이며 가로와 세로를 각각 1~128점으로 지정할 수 있다. [AI 도트 그리기와 재생 조절](docs/ide/AI-도트-그리기-계획.md)

- 2026-12-01에 모듈 이름이 `px`에서 `pixel`로 바뀌고 팔레트와 화면에 직접 그리는 함수가 없어졌다(규격 11장). 예전 프로그램은 새 규칙으로 고쳐야 돈다.

## 라이선스

[MIT](LICENSE). 함께 든 제3자 파일은 각자의 라이선스를 따른다.

| 파일 | 출처 | 라이선스 |
|---|---|---|
| `dr_mp3.h` | dr_libs (David Reid) | 퍼블릭 도메인 또는 MIT-0 (파일 끝) |
| `stb_truetype.h` | stb (Sean Barrett) | MIT 또는 퍼블릭 도메인 (파일 끝) |
| `px_galmuri.c`, 시험·예제의 `galmuri*.ttf` | [Galmuri](https://github.com/quiple/galmuri) 글꼴 (이민서) | SIL OFL 1.1 (`fonts/Galmuri-OFL.txt`, 각 폴더의 OFL 파일) |
| SDL3, Box2D | 빌드할 때 `build.py`가 공식 릴리스를 받아 SHA-256을 확인함 (저장소에는 없음) | zlib, MIT |
