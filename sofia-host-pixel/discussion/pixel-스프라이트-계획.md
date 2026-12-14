# pixel에 ImageRegion, ImageSheet, Sprite를 더하는 계획 (안, 2판)

2026-12-03. 사용자 요청: "luasopia의 ImageRegion과 Sprite 클래스를 pixel모듈에 추가할 계획". **같은 날 구현했다**(13장). 규칙의 기준은 이제 [규격.md](../규격.md) 6.8~6.10이다. 1판을 Codex(effort high)와 agy가 검토했고, 그 결과를 반영한 것이 이 2판이다(검토 요약은 12장). 사용자가 정할 것은 11장에 모았다.

## 1. luasopia에 있는 것

luasopia(`luasopia_2023/luasp/core/c04_image_region.lua`, `c04_image_sheet.lua`, `c05_sprite.lua`, 문서 `api/core/06_image.md`, `07_sprite.md`):

- `ImageRegion(url, {x =, y =, width =, height =})`: 그림 파일의 한 부분만 보이는 표시 객체(아틀라스에서 하나만 쓸 때). `Display`의 직접 자식이고 `Image`의 메서드를 빌려 쓴다.
- `ImageSheet(url, frameWidth, frameHeight [, numFrames])`: 같은 크기 프레임이 격자로 놓인 그림. 왼쪽 위부터 오른쪽으로, 줄이 끝나면 다음 줄로 1, 2, 3 …. 화면에 보이지 않고 `Sprite`나 `Image(sheet, n)`에 넘긴다. 여러 스프라이트가 함께 쓴다.
- `Sprite(sheet, seq)`: 시트로 애니메이션을 보이는 표시 객체.
  - `seq = {time = ms(필수), frames = {…}(기본: 시트의 모든 프레임), loops = n(기본: 끝없이)}`. 여럿 두려면 `{{…}, slow = {…}, jump = {…}}`처럼 번호와 이름을 섞은 표.
  - `play([id])`(처음 프레임부터), `pause()`, `resume()`, `stop()`, `setFrame(n)`(재생을 멈추고 n번), `setAnchor`. 모두 객체를 돌려준다.
  - `play()` 전에는 1번 프레임. `loops`만큼 돌면 마지막 프레임에 멈춘다. 끝난 뒤 지우기는 `removeAfter(time × loops)`.
  - 프레임 간격 `time / 프레임 수`의 타이머(`addTimer`)로 넘긴다.

pixel에는 지금 `px.Image(path)`(PNG 한 장 전체)만 있다(규격.md 6.1). 사용자가 쓴 pixel모듈-명세.md 7장과 규격.md 9장에는 "스프라이트 시트와 애니메이션(예: `px.Image('hero.png', 16, 16)`과 `setFrame(n)`)"이 나중 할 일로 적혀 있다. 이번 요청은 luasopia의 클래스를 따르는 것이므로 `Image(path, w, h)` 대신 `ImageSheet`와 `Sprite`로 한다.

## 2. luasopia에서 바꾸는 것

| luasopia | pixel | 까닭 |
|---|---|---|
| 시간은 ms | **초** | 타이머·`shift`·`wave`가 모두 초다 |
| 프레임 번호 1부터 | **0부터** | Sofia의 리스트, `getChild(k)`가 0부터다 |
| `Sprite(sheet, seq)`, 번호와 이름을 섞은 시퀀스 표, `play(id)` | `Sprite(sheet)`, `play(seq [, loops])`에 dict를 바로 넘긴다. 이름은 프로그램 변수(`let RUN = {…}`) | Sofia의 리스트와 딕셔너리는 다른 값이라 섞을 수 없다. `shift`·`wave`와 같은 꼴 |
| `loops`는 seq의 키, 기본 끝없이 | `play`의 둘째 인자, **생략하면 1**, `math.HUGE`면 끝없이 | `Timer`·`shift`·`wave`·`flash`·`blink`와 같다. 기본이 끝없음이면 `onEnd`가 영영 불리지 않는 함정 |
| `ImageRegion(url, {x, y, width, height})` | `ImageRegion(path, x, y, w, h)` | 다른 생성자(`Rect(w, h)`)처럼 위치 인자 |
| `ImageRegion`은 `Display`의 자식 | `Image`의 자식 | `isObj(o, px.Image)`가 참이 되게(pixel의 확장) |
| 타이머가 프레임을 넘김 | 프레임 시계로 센다(4장) | 60과 30FPS에서 같은 시각에 같은 그림 |
| `Image(sheet, n)` | 이번에는 없다: `Sprite(sheet).setFrame(n)` | 나중에 넣어도 기존 코드와 부딪히지 않는다(11장) |
| `setAnchor`, `tint` | 없다 | pixel에 기준점이 아직 없고(규격 9장), 색은 `flash` |

옮겨 올 때의 대응: `Sprite(sheet, {time = 800, loops = 1}):play()` → `px.Sprite(sheet).play({time = 0.8})`, `Sprite(sheet, seqs):play('jump')` → `hero.play(JUMP)`, `Image(sheet, n)` → `px.Sprite(sheet).setFrame(n - 1)`.

## 3. API

```lua
let icon  = px.ImageRegion('items.png', 32, 0, 16, 16)            -- 그림의 (32, 0)부터 16×16
let sheet = px.ImageSheet('hero.png', 16, 24)                      -- 16×24 프레임들 (보이지 않음)
let RUN  = {time = 0.6, frames = {0, 1, 2, 3}}
let JUMP = {time = 0.3, frames = {4, 5}}
let hero = px.Sprite(sheet).setXY(80, 100)                         -- 프레임 0이 보인다
hero.play(RUN, math.HUGE)                                          -- 끝없이
hero.play(JUMP)                                                    -- 바꿔 낀다. 한 바퀴 뒤 마지막 프레임에 머문다
let boom = px.ImageSheet('boom.png', 32, 32)
px.Sprite(boom).setXY(x, y).setScale(2).play({time = 0.5, onEnd = func(o) o.remove() end})
```

### 3.1 `px.ImageRegion(path, x, y, w, h)` — 그림의 한 부분

- `px.Image`의 자식 클래스(`Display → Image → ImageRegion`). `isObj(o, px.Image)`도 참. 상속할 수 있다.
- 그림의 왼쪽 위 `(x, y)`부터 `w × h` 점만 보인다. `x`, `y`는 0 이상, `w`, `h`는 1 이상의 정수이고, 부분이 그림 안에 다 들어가야 한다(`w ≤ W − x`, `h ≤ H − y`, 넓은 정수로 비교). 그림은 `px.Image`와 같은 PNG, 1024×1024점까지(시트와 아틀라스도).
- `getWidth()`, `getHeight()`는 `w`, `h`. 기준점은 부분의 가운데. 그리기·투명도·효과·회전·뒤집기는 `Image`와 같고, 부분 밖의 점은 어떤 변환에서도 보이지 않는다.
- 오류 메시지는 `ImageRegion.…`으로 나온다(`Image.…`이 아니라).

### 3.2 `px.ImageSheet(path, fw, fh [, count])` — 프레임 시트

- 디스플레이 객체가 아니다(화면에 없고 `remove`·`setX` 등이 없다. 객체 수에 들지 않는다). `Timer`, `Sound`처럼 값으로 들고 다닌다. 상속할 수 있다.
- 그림을 `fw × fh` 칸으로 나눈다(`fw`, `fh`는 1 이상, 그림보다 크지 않게). 프레임 번호는 왼쪽 위가 0, 오른쪽으로, 줄이 끝나면 다음 줄. 오른쪽·아래 끝에 남는 조각은 쓰지 않는다. `count`를 주면 그 수까지만(1 이상, 칸 수 이하. 마지막 줄 가운데서 끝나도 줄의 칸 수는 그대로). 생략하면 칸 수 전부.
- `getNumFrames()`, `getFrameWidth()`, `getFrameHeight()`.
- **한 번 만든 시트는 바뀌지 않는다**: `init`을 다시 부르면(하위 클래스에서 `super.init` 두 번) 오류이고 시트는 그대로다.
- 시트 변수가 없어져도 그 시트로 만든 스프라이트는 그대로 그린다(스프라이트가 그림을 직접 쥔다, 5장).

### 3.3 `px.Sprite(sheet)` — 애니메이션

- `Display`의 자식 클래스. 상속할 수 있다(`class Hero(px.Sprite)` … `super.init(sheet)`). `sheet`는 `px.ImageSheet`(또는 그 하위 클래스로 `super.init`까지 마친 것).
- 처음에는 프레임 0이 보이고 멈춰 있다.

| 메서드 | 뜻 |
|---|---|
| `play(seq [, loops])` | 시퀀스를 처음 프레임부터 돌린다. `loops`: 1 이상의 정수(생략하거나 `nil`이면 1), `math.HUGE`면 끝없이. 돌던 것을 바꿔 낀다 |
| `pause()`, `resume()` | 멈춤, 이어서. 프레임 안에서 지난 시간도 기억한다. `resume`은 다음 프레임부터 센다. 돌지 않을 때는 아무 일도 없다 |
| `stop()` | 끝낸다. 지금 프레임에 그대로 있다(`onEnd`는 부르지 않는다) |
| `setFrame(n)` | 돌던 것을 끝내고 시트의 프레임 `n`을 보인다(`onEnd`는 부르지 않는다) |
| `getFrame()` | 지금 보이는 시트의 프레임 번호 |
| `isPlaying()` | 돌고 있으면 `true`(멈춘 동안도 `true`, 끝났거나 `stop` 뒤는 `false`) |
| `getWidth()`, `getHeight()` | 프레임의 크기 |

setter와 `play`·`pause`·`resume`·`stop`·`setFrame`은 모두 객체를 돌려준다.

시퀀스 `seq`는 dict다(`shift`의 걸음과 같은 식). **`play`를 부를 때 검사하고 복사한다**: 그 뒤에 dict나 `frames` 리스트를 고쳐도 도는 것은 그대로다.

| 키 | 뜻 |
|---|---|
| `time` | 한 바퀴의 시간(초). 0보다 크고 `math.HUGE`보다 작은 수. **필수** |
| `frames` | 돌릴 시트 프레임 번호의 리스트(1개 이상, 각각 0 이상 `count` 미만의 정수, 같은 번호를 다시 써도 되고 순서도 자유). 생략하면 0, 1, …, `count − 1` |
| `onEnd` | `onEnd(o)`: 마지막 바퀴가 끝난 프레임에 부른다 |

모르는 키는 오류다(`shift`와 같다). 오류인 `play`나 `setFrame`은 돌던 것을 그대로 둔다. `remove()`한 스프라이트의 `play`는 인자만 검사하고 시작하지 않는다(`shift`와 같다).

주의(문서와 예제에 적는다): `update`에서 키가 눌린 동안 프레임마다 `hero.play(RUN, math.HUGE)`를 부르면 프레임마다 처음으로 돌아간다. 바뀔 때만 부른다.

## 4. 시간 규칙

`shift`·`wave`·타이머와 같은 모델이다.

- **시작**: 프레임 중(`update`, `onEnd`, 타이머)에 부른 `play`는 그 프레임에 `frames[0]`을 보이고, 다음 프레임의 움직임 단계부터 센다. 맨 위 코드(프레임 0)에서 부른 것은 프레임 1의 움직임 단계부터 센다. 그래서 `time = 0.5`인 한 바퀴는 같은 때 만든 `Timer(0.5)`, `shift({time = 0.5})`, `removeAfter(0.5)`와 같은 프레임에 끝난다.
- **어느 프레임이 보이나**: 센 프레임 수 `t`(멈춘 프레임, 숨은 씬의 프레임은 빼고)에서 `p = floor(t × n / (time × FPS) + 1e-9)`(`n`은 `frames`의 길이; 허용 오차는 절대값이라 오래 돌아도 밀리지 않는다), 보이는 것은 `frames[p mod n]`. 프레임 간격이 1/FPS보다 짧으면 사이의 프레임을 건너뛴다(맨 위 코드에서 시작한 아주 빠른 시퀀스는 `frames[0]`이 한 번도 안 보일 수 있다). 60과 30FPS에서 같은 시각에 같은 프레임이다. 예: `time = 0.1`, `frames = {4, 1, 7, 2}`, 한 바퀴 — 0초에 4, 1/30초(60FPS 2프레임, 30FPS 1프레임)에 1, 2/30초에 7, 0.1초에 2를 보이고 끝난다.
- **끝**: `t / (time × FPS) + 1e-9 ≥ loops`이면(`loops × n`을 곱하지 않아 큰 `loops`에서도 정확) 끝난다: `frames[n − 1]`에 머물고 `isPlaying()`은 `false`, 그 프레임의 타이머 단계에서 `onEnd(o)`를 부른다. 계산은 `double`로, 값이 유한하지 않거나 아주 크면 정수로 바꾸기 전에 막는다(아주 작은 `time`과 `math.HUGE` 바퀴).
- **보장하는 것**: 끝난 프레임의 `update`가 마지막 프레임과 `isPlaying() == false`를 본다. 그 프레임에 마지막 프레임이 그려진다는 것은 보장하지 않는다(`onEnd`에서 `remove()`하거나 새 `play`를 하면 그것이 그려진다).
- **넘기는 때**: 프레임 처음의 움직임 단계(초당 변화량, `shift`, `wave`와 같은 곳, 그리는 순서로 객체를 돈다). `onEnd`는 타이머 단계에서, 객체들 사이에서는 그리는 순서로, 한 객체 안에서는 `shift` → `wave` → `Sprite` 순서로, 타이머 앞에 부른다. `onEnd` 안에서 만든 객체는 그 스프라이트의 씬·층에 들어간다(`shift`와 같다).
- **취소**: 끝난 프레임에서 `onEnd`보다 먼저(`update`나 앞선 `onEnd`에서) `stop`, `setFrame`, 새 `play`, 그 스프라이트나 그 그룹의 `remove()`가 있으면 그 `onEnd`는 부르지 않는다. 자기 `onEnd` 안에서 새 `play`를 해도 새 것은 끊기지 않는다(`shift`의 세대 번호 방식).
- **숨은 씬**의 스프라이트는 멈춘다(움직임 단계가 숨은 씬을 돌지 않는다). 객체의 `hide()`는 멈추지 않는다. 전환 중 보이는 두 씬과 `bg`·`ui` 층의 것은 돈다.
- **프레임이 바뀌는가**(`px_has_updates`, 끝나는 프레임 판단): 보이는 씬과 층에서 돌고 있고 멈추지 않은 스프라이트가 있으면 바뀐다. 멈춘 것만 있으면 아니다.

## 5. 그림의 소유

- **`Pic`**: 푼 그림 하나(너비, 높이, 점, 참조 수, 경로의 복사본). 지금은 `px.Image`가 객체마다 파일을 읽어 푸는데, 같은 경로는 한 번만 풀어 `Image`, `ImageRegion`, `ImageSheet`, `Sprite`가 함께 쓴다.
- **표**: 살아 있는 `Pic`들의 이중 연결 리스트(`Pic` 안에 앞뒤 고리, 따로 배열이 없다). 키는 경로 검사를 마친 문자열의 복사본(`sf_path`는 인자 문자열을 그대로 가리키므로 복사한다). 표 자신은 참조로 세지 않는다: 마지막으로 쓰던 것이 없어지면 그 `Pic`은 표에서 빠지고 풀린다. 그래서 같은 경로를 다시 열 때 살아 있는 것이 있으면 그것을 쓰고, 다 없어진 뒤면 파일을 다시 읽는다(6.1에 이 변화를 적는다).
- **누가 쥐나**: `Image`·`ImageRegion`·`ImageSheet`·`Sprite`가 각각 `Pic`의 참조를 하나씩 쥔다. **`Sprite`는 시트 객체를 `sf_ref`로 잡지 않는다**: 만들 때 시트의 `Pic` 참조를 하나 올리고 격자 정보(`fw`, `fh`, `count`, 열 수)를 복사한다. 그래서 시트와 스프라이트 사이의 순환 참조가 없고, 시트가 GC되어도 스프라이트는 그린다. `onEnd`만 `sf_ref`로 쥐고, 끝·`stop`·`setFrame`·바꿔 끼우기·`remove()`에서 놓는다.
- **`remove()`**: 재생 등록과 예약된 `onEnd`를 끊고 `onEnd` 참조와 **`Pic` 참조를 바로 놓는다**. 뺀 객체는 다시 보일 수 없으므로(규격 5장의 `remove()`: 그룹에 다시 넣을 수도 없다) 그림이 필요 없고, `getFrame()`, `getWidth()` 같은 조회는 객체에 둔 값(`w`, `h`, 지금 프레임 번호)으로 `remove()` 뒤에도 된다. 그래서 총알·폭발을 많이 만들고 지워도 그림이 GC를 기다리지 않고 풀리고, `memory points`가 정해진 값이 된다. 객체가 풀릴 때(`datafree`)는 아직 쥔 참조만 놓는다.
- **실패 경로**: 검사와 임시 배열(`sf_buffer`)을 먼저 끝내고, 얻은 `Pic` 참조는 다음에 실패할 수 있는 호출 전에 객체에 맡긴다(객체가 풀릴 때 `datafree`가 놓는다). `init`을 다시 부른 `Image`·`ImageRegion`은 새 `Pic`을 얻은 뒤 옛 것을 놓는다. `super.init`을 부르지 않은 하위 클래스의 메서드는 깨지지 않고 오류를 낸다.
- **끝낼 때**: `px_free(S)` 다음에 `sf_close(S)`가 남은 객체들의 `datafree`를 부른다. 표는 `Pic`들 자신이 고리로 이루므로 `px_free`가 따로 풀 것이 없고, 늦게 불린 `datafree`가 마지막 참조를 놓을 때 그 `Pic`이 풀린다(두 번 풀리지 않는다).
- **상태 표시 `memory points`**: 살아 있는 `Pic`의 점 바이트를 한 번씩 더한다(객체를 돌며 더하지 않는다). DotMap·Text·도형은 지금처럼.

## 6. 구현 (px_dobj.c)

- `Dobj`: `Pic *pic`, 부분 `rx, ry`(`w`, `h`는 보이는 크기). `K_IMAGE`의 `sample`은 먼저 `0 ≤ i < w`, `0 ≤ j < h`를 보고 `pic->pix[(ry + j) × pic->w + rx + i]`. 전체 `Image`는 `rx = ry = 0`이라 지금과 같은 계산이므로 기존 CRC가 그대로다. DotMap과 Text는 자기 점을 그대로 쥔다(`sample`의 같은 분기를 나눠 쓰는 것을 깨지 않게).
- `ImageRegion`: `K_IMAGE`에 `sub`(또는 같은 뜻의 표시)를 두어 `name_of`가 `"ImageRegion"`을 돌려주고, 메서드 표에 `COMMON`과 `getWidth`·`getHeight`를 다시 등록한다(도형의 방식).
- `Sprite`: **`K_SPRITE`를 따로 둔다**(상태 표시, `isPlaying`, 끝 처리, 오류 이름). 그리기는 `K_IMAGE`와 같은 부분 읽기(지금 프레임의 `rx, ry`). 재생 상태: 프레임 리스트 복사(생략이면 배열 없이 0..count−1), `loops`, 센 프레임 수, 멈춤, `onEnd` 참조, 세대 번호.
- **목록을 따로 두지 않는다**: 움직임 단계의 `move_list()`(보이는 씬·층·그룹을 그리는 순서로 돈다)에서 `anim_step(d)`를 부른다. 끝난 것은 `endings`에 넣는다: `Ending`의 `wave` 표시를 종류(`shift`, `wave`, `sprite`)로 넓히고, 미리 잡는 자리(`end_room`)를 `shift + wave + sprite` 수로.
- `ImageSheet`: `sf_moduleclass`의 C 데이터 클래스. 구조체 첫 필드는 고유 `magic`(`Group.add`가 모든 호스트 객체의 첫 4바이트를 `Dobj`의 `magic`으로 읽으므로, 그리고 `Sprite.init`이 `super.init`을 마친 시트인지 보려고).
- 종류 수: `px_dobj_stats`가 `NKINDS`개를 쓰는데 `px_core.c`의 `counts[7]`은 고정 크기다. 종류 수를 헤더로 함께 쓰게 고친다(지금 `K_SPRITE`를 더하면 배열 밖을 쓴다). 상태 표시 첫 줄은 `Image n  Sprite n  DotMap n`(160점 화면에 들어간다). `pixel.Display`의 오류 문구에 `Sprite`를 넣는다(시험 2개의 기대 문구가 바뀐다).
- `flash`·`wave`·`blink`·`getGlobalXY`·회전·뒤집기·그룹은 그리는 경로가 같아 그대로 된다.

## 7. 오류 (메시지 안, `shift`·`wave`의 꼴에 맞춤)

| 잘못 | 메시지 |
|---|---|
| 부분이 그림 밖 | `the region 32, 0, 16, 16 of 'items.png' goes outside the picture (40 x 16 points)` |
| 부분의 수 | `argument 2 of ImageRegion.init must be 0 or more (got -1)`, `argument 4 of ImageRegion.init must be 1 or more (got 0)` (파일을 열기 전에) |
| 프레임 크기 | `argument 2 of ImageSheet.init must be 1 or more (got 0)`, `a frame of 64 x 64 points does not fit in 'hero.png' (48 x 24 points)` |
| `count` | `argument 4 of ImageSheet.init must be from 1 to 6 (got 8)` (6 = 칸 수) |
| 시트를 다시 만듦 | `ImageSheet.init: this sheet is made already; make a new px.ImageSheet` |
| 시트가 아님 | `argument 1 of Sprite.init must be a pixel.ImageSheet (got 'hero.png')` |
| seq가 dict가 아님 | `argument 1 of Sprite.play must be a dict (got 5)` (`{}`는 빈 리스트라 여기에 걸린다: `{=}`가 빈 dict) |
| `time` | `argument 1 of Sprite.play needs time (seconds)`, `argument 1 of Sprite.play: time must be a num (got '1')`, `argument 1 of Sprite.play: time must be more than 0 and less than math.HUGE (got 0)` |
| `frames` | `argument 1 of Sprite.play: frames must be a list of frame numbers (got 3)`, `… frames must not be empty`, `… frame 2 of frames must be an integer (got 1.5)`, `… frame 2 of frames is not in the sheet (0 to 7, got 9)` |
| `onEnd` | `argument 1 of Sprite.play: onEnd must be a func (got 'f')` |
| 모르는 키 | `argument 1 of Sprite.play has an unknown key 'loop' (the keys are time, frames, onEnd)` |
| `loops` | `argument 2 of Sprite.play must be an integer 1 or more, or math.HUGE (got 0)` |
| `setFrame` | `argument 1 of Sprite.setFrame must be from 0 to 7 (got 9)` |
| `super.init`을 안 부른 객체 | `Sprite.play: this Sprite is not made yet (call super.init(sheet) in init)` |

## 8. 시험과 예제

- 시험이 직접 만드는 PNG(칸마다 번호 무늬가 다른 격자)로:
  - `ImageRegion`: 화면이 같은 부분만 잘라 만든 PNG를 띄운 화면과 점마다 같은지(회전·배율·뒤집기·반투명·`flash`·그룹 안에서도, 이웃 칸이 비치지 않는지).
  - 시트: 번호 순서, `count`(마지막 줄 가운데서 끝남), 끝에 남는 조각, 같은 경로의 `Image`·`ImageRegion`·격자가 다른 시트 둘.
  - 재생: 4장의 수치 예(60과 30FPS에서 같은 프레임 번호와 그림), 맨 위 코드와 `update`에서 부른 `play`, 바퀴와 끝에서 머묾, `onEnd`(안에서 `isPlaying()`이 `false`, 안에서 이어 `play`, 안에서 만든 객체의 씬), 같은 프레임에 `shift`·`wave`·`Sprite`가 함께 끝날 때의 순서, 끝난 프레임 `update`의 `stop`·`setFrame`·`play`·`remove`가 `onEnd`를 취소, `pause`/`resume`(칸 안의 시간), 같은 번호 반복·한 프레임 시퀀스·간격이 1/FPS보다 짧은 것, `play` 뒤 seq를 고쳐도 그대로, 숨은 씬에서 멈춤과 `hide()`에서는 안 멈춤, 멈춘 스프라이트만 있으면 프레임이 안 바뀜, `--frames` 없이 한 바퀴 스프라이트만 있는 프로그램이 끝나는 프레임, 시트 변수를 버린 뒤에도 그리기, 그룹째 `remove()`, `remove()` 뒤의 조회, 아주 작은 `time`·`math.HUGE` 바퀴에서 멈추지 않음.
  - 메모리: 큰 시트 하나에 스프라이트를 여럿 붙여도 `memory points`가 한 벌인지(상태 표시를 켠 화면의 CRC로).
  - 상속: `isObj`, `super.init`을 안 부르거나 두 번 부른 하위 클래스, `Group.add(sheet)` 거부.
  - 오류 메시지 전부(7장). 기존 시험은 그대로 통과(`04-image` 포함). 상태 표시와 `Display` 문구의 기대값이 바뀌는 것은 따로 확인한다.
- 예제 `sofia-host/hosts/pixel/examples/pixel-ex/24-sprites`(23은 이미 다른 예제가 쓴다): 시트 PNG는 예제 폴더의 `make_sheet.py`로 만든다(이 예제를 위해 그린 새 그림: 걷는 작은 생물, 도는 동전, 폭발). 아틀라스에서 `ImageRegion`으로 아이템 아이콘, 키로 걷기·멈추기·뛰기 바꾸기, 누르면 폭발이 한 번 돌고 `onEnd`로 사라지기.

## 9. 문서

- 규격.md: 6.1 다음에 `ImageRegion`, `ImageSheet`, `Sprite`의 절(6.8~6.10), 6.1에 그림을 경로마다 한 번 푸는 것, 7장의 프레임 차례(움직임 단계와 `onEnd`), 8.1 상태 표시, 9장에서 스프라이트 시트 항목 빼기, 10장.
- pixel모듈-명세.md 10장(10.7, 10.12, 10.13; 0~9장은 사용자의 설계라 그대로), pixel README(luasopia에서 옮길 때의 대응표), 예제 README.

## 10. 하지 않는 것 (이번에)

기준점(`setAnchor`), 부딪힘 영역, `tint`, `Image(sheet, n)`, 시트의 여백·간격(`margin`, `spacing`), 프레임마다 다른 시간, 거꾸로·왕복 재생, `ImageRegion`의 부분을 나중에 바꾸기, 파일을 다시 읽는 함수.

## 11. 정할 것

1판의 A~G는 두 검토가 모두 계획의 안을 권했다. 사용자가 다르게 정하지 않으면 이대로 한다:

- A. `loops` 기본 1(끝없이는 `math.HUGE`). B. `play(seq [, loops])`에 dict를 바로, 이름은 프로그램 변수. C. `ImageRegion(path, x, y, w, h)`. D. 프레임 번호 0부터. E. `ImageSheet`를 따로 둔다. F. 상태 표시에 `Sprite`를 따로 센다(`ImageRegion`은 `Image`에). G. 그림은 경로마다 한 번, 다시 읽는 함수는 두지 않는다.

새로 정할 것:

- H. **PNG 크기 한도 1024×1024를 시트에도 그대로 둘까.** 가로로 긴 시트(64×64 20칸 = 1280×64)는 넘는다. (1) 그대로 두고 여러 줄로 놓으라고 적는다. (2) 2048이나 4096으로 높인다(그림 하나가 최대 16MB·64MB).
- I. **`px.Image(sheet, n)`** (정지 그림을 `Image`로): 이번에 넣을까, 나중으로 둘까. 계획은 나중(`Sprite(sheet).setFrame(n)`이 같은 일을 한다).

## 12. 1판 검토에서 바뀐 것 (Codex, agy, 2026-12-03)

- 둘 다: `Sprite`가 시트를 `sf_ref`로 잡으면 순환 참조와 수명 문제 → `Pic` 참조와 격자 복사(5장). `remove()` 때 끊을 것(Codex: 재생 등록·`onEnd`, agy: `Pic`까지) → 뺀 객체는 다시 보일 수 없어 `Pic`까지 바로 놓고 조회는 객체의 값으로(5장). `px_free` 다음 `sf_close`의 순서에서 표를 두 번 풀 위험 → 고리로 된 표(5장). `counts[7]` 고정 배열이 `K_SPRITE`에서 넘침(6장). `memory points`가 공유 그림을 여러 번 세거나 못 셈(5장). 맨 위 코드의 `play`와 시작 프레임, 허용 오차의 방향, 큰 수의 정밀도·UB(4장). `onEnd` 순서에 `wave`가 빠짐, 별도 목록 대신 `move_list`와 `endings`(4·6장). `pause`·`stop`·`setFrame`도 객체를 돌려줌, seq를 부를 때 복사.
- Codex: 시트를 다시 `init`하면 쓰던 스프라이트가 깨짐 → 시트는 바뀌지 않게(3.2). 마지막 프레임이 그려진다는 보장은 `onEnd`의 `remove`와 맞지 않음 → `update`가 본다는 것만 보장(4장). `sf_path`는 인자 문자열을 가리킴 → 키를 복사(5장). 예제 번호 23은 이미 있음 → 24.
- agy: `ImageRegion`의 오류가 `Image.…`으로 나옴 → `name_of`(6장). `ImageSheet` 첫 필드의 `magic`(6장). `super.init`을 안 부르거나 두 번 부른 하위 클래스. `time < math.HUGE`. 오류 문구를 `argument 1 of Sprite.play …` 꼴로, 빠진 경우 더함(7장). 프레임마다 `play`를 부르는 함정을 문서에. PNG 한도와 `Image(sheet, n)`은 11장 H·I로.
- 확인: `px_core.c`의 `int counts[7]`, `sf_path`가 `s->data`를 돌려주는 것(`sf_api.c`), 예제 폴더 `23-shape-storm`이 있는 것은 직접 보았다.

## 13. 구현 (2026-12-03)

사용자가 11장을 정했다: "크기는 2048로, `px.Image(sheet, n)`도 이번에 구현해주고, 그리고 추가로 `pixel.INF = math.HUGE`로 내부에 상수로 정의했으면 좋겠어." A~G는 계획대로.

- H: PNG 한도 2048×2048(`px_png.h`의 `PX_PNG_MAX`). DotMap과 도형의 격자는 1024 그대로.
- I: `px.Image(sheet, n)`을 넣었다(시트의 프레임 `n`을 정지 그림으로, 종류는 `Image`). 2장 표의 "이번에는 없다"와 10장의 `Image(sheet, n)`은 이것으로 바뀌었다.
- `px.INF`: 모듈 상수(`SF_NUM("INF", HUGE_VAL)`). `px.INF == math.HUGE`.
- 3.1의 "1024×1024점까지"는 2048이다. 나머지는 2판대로: 경로마다 한 번 읽는 `Pic`(고리로 된 표, 참조 수), `remove()` 때 그림을 놓기, `K_SPRITE`와 `move_list`의 `anim_step`, `Ending`의 종류(shift·wave·sprite)와 세대 번호, 종류 수를 헤더로(`PX_NKINDS`), 상태 표시 `Image n  Sprite n  DotMap n`.
- 오류 문구는 7장대로이고 `px.Image`의 인자 오류 셋을 더했다(규격 6.1). `super.init`을 안 부른 `Sprite`의 `setFrame`도 `play`와 같은 오류다.
- 시험 175 → 226개(그리기 +10, 오류 +33, 같은 그림 8개라는 새 무리: 부분만 잘라 만든 PNG와 화면 CRC가 같은지). 예제 `24-sprites`(`make_sheet.py`로 그린 새 그림).

### 13.1 구현 검토 (Codex, agy, 2026-12-03)

고친 것(모두 재현하거나 코드로 확인한 뒤):

- Codex·agy: `count`가 틀려 실패한 `ImageSheet.init`이 그림을 쥔 채 남아(오류 객체가 GC될 때까지) 같은 경로를 다시 읽지 않았다 → `count`를 그림을 얻기 전에 정수로 읽고, 범위가 틀리면 그림을 놓고 오류(`sh_init`). 시험: 실패한 시트 뒤에 바꾼 파일이 다시 읽힌다.
- Codex: 아주 작은 `time`(1FPS에서 `3 / 2^55`초)이나 아주 큰 `t`에서 `t × n / due`가 자릿수를 잃어 프레임과 끝이 틀렸다(전 시험의 기대 값 `0`도 틀렸던 것. 분수로 다시 계산해 확인) → 바퀴 수와 나머지(`fmod`는 정확, 몫은 `fma`로 맞는 정수를 고름)로 계산(`rounds_of`, `anim_step`).
- Codex: `onEnd`가 그 스프라이트를 `remove()`하면 풀린 `Anim`을 세대보다 먼저 비교했다(값만 비교라 실제 해는 없었지만 UB) → 세대를 먼저(`shift_endings`의 세 갈래 모두).
- Codex·agy: `play`가 `onEnd`의 참조를 얻기 전에 돌던 재생을 버려, 참조를 못 얻으면 재생이 없어지고 반쯤 만든 것이 남았다 → 참조까지 모두 얻은 뒤 바꾼다(`sp_play`).
- agy: `frames`의 `math.HUGE`가 "정수가 아님" 대신 "시트에 없음"으로 나왔다 → `isfinite`. 정수 인자를 `n`으로 받아 1.5에 호스트 API의 내부 문구가 나왔다 → 서명을 `i`로(`ImageSheet.init` `sii|i`, `ImageRegion.init` `siiii`, `Image.init` `a|i`, `setFrame` `i`). 문서: 명세 10.5의 "여섯 종류", 10.1 표에 빠진 도형 계열, 규격 5.3·7.3의 목록에 `Sprite`.
- Codex(고려): PNG를 읽다 IDAT 뒤의 청크가 깨졌으면 모은 IDAT를 놓지 않았다(전부터 있던 것) → 놓는다(`px_png.c`).

그대로 둔 것: 끝난 것들의 목록(`endings`)을 훑는 비용(한 프레임에 끝난 것만 담기므로 작다), `Sprite`·`Image`에 `Timer`·`Rect`를 넘긴 경우(이미 `pixel.ImageSheet`가 아니라는 오류. 시험을 더했다).

시험 226 → 239개(그리기 +4: 1FPS의 정확한 프레임과 끝, 다시 읽는 그림, 2048점 PNG, `onEnd`가 만든 객체의 층과 뺀 스프라이트·`isObj`; 오류 +9: 정수가 아닌 인자, `math.HUGE` 프레임, 다른 호스트 객체, `super.init` 없는 `setFrame`, `ImageRegion.setAlpha`의 이름). 바뀐 기대 값은 아주 작은 `time` 시험 한 줄(위의 정확한 값으로).
