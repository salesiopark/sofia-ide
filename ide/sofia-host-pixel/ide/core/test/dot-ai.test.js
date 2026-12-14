'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Picture } = require('../../app/dot-core.js');
const { request, Drawing, polygon, normalizeColor, pictureText } = require('../../app/dot-ai.js');

function start(w = 8, h = 8, opts = {}) {
  const pic = new Picture(w, h);
  pic.begin();
  return new Drawing(pic, opts);
}

const lines = [
  { seq: 1, op: 'rect', x1: 1, y1: 1, x2: 6, y2: 6, color: '#010203', filled: false },
  { seq: 2, op: 'fill', x: 3, y: 3, color: '#ABCDEF' },
  { seq: 3, op: 'dot', x: 4, y: 4, color: null },
  { seq: 4, op: 'end' },
].map(x => JSON.stringify(x));

test('/dotmap: size, single square px, multi-match, frames, edit mode and bounds', () => {
  for (const size of ['16x32', '16 X 32', '16×32', '16*32']) {
    const r = request('물고기를 ' + size + '로 그려줘');
    assert.deepEqual([r.w, r.h], [16, 32]);
    assert.match(r.prompt, /물고기/);
  }
  assert.equal(request('고양이').w, 32);
  assert.deepEqual([request('2x 속도 아이템 48x24').w, request('2x 속도 아이템 48x24').h], [48, 24]);
  assert.deepEqual([request('물고기 64px').w, request('물고기 64px').h], [64, 64]);
  assert.deepEqual([request('슬라임 16픽셀').w, request('슬라임 16픽셀').h], [16, 16]);
  assert.equal(request('걷는 캐릭터 4프레임 32x32').frames, 4);
  assert.match(request('걷는 캐릭터 4프레임 32x32').prompt, /frame/);
  const editReq = request('edit 눈에 하이라이트 추가', { editPic: new Picture(24, 16) });
  assert.equal(editReq.edit, true);
  assert.deepEqual([editReq.w, editReq.h], [24, 16]);
  assert.match(editReq.prompt, /Edit the existing 24x16/);
  assert.throws(() => request('edit 눈에 하이라이트'));
  assert.throws(() => request('edit ', { editPic: new Picture(16, 16) }));
  for (const desc of ['', '0x2', '1x129', '-3x20', '1.5x32', '0px', '200픽셀']) assert.throws(() => request(desc));
});

test('/dotmap: partial lines, repeated snapshots and full responses yield the same points', () => {
  const live = start();
  const whole = start();
  const text = lines.join('\n');
  for (const ch of text) {
    live.write(ch, false, 'a');
    live.step(1);
  }
  assert.equal(live.pic.get(1, 1), '#010203');
  live.write(text, true, 'a');
  live.write(text, true, 'b');
  for (let i = 1; i <= text.length; i++) live.write(text.slice(0, i), true, 'c');
  whole.write('```jsonl\n' + text + '\n```', true, 'a');
  for (const job of [live, whole]) {
    job.seal();
    while (!job.waiting) job.step(job === live ? 2 : 1000);
    assert.equal(job.count, 20 + 16 + 1);
    assert.equal(job.pic.get(3, 3), '#abcdef');
    assert.equal(job.pic.get(0, 0), null);
    assert.equal(job.pic.get(4, 4), null);
  }
  assert.deepEqual(live.pic.rows(), whole.pic.rows());
});

test('/dotmap: tolerant parser ignores prose, trailing commas, nested chunks, normalizes colors and clips edges', () => {
  assert.equal(normalizeColor('#f80'), '#ff8800');
  assert.equal(normalizeColor('#112233ff'), '#112233');
  assert.equal(normalizeColor('#11223300'), null);
  assert.equal(normalizeColor('transparent'), null);
  assert.equal(normalizeColor('red'), undefined);

  const job = start(8, 8);
  // Prose before/after, trailing commas, 3-digit hex, off-by-one coordinate (x2=8), and split nested object
  const chunk1 = '물고기를 그려드릴게요!\n[\n[1,"stage","윤곽"],\n[2,"rect","#f80",0,0,8,7,0],\n{"op":"dots","seq":3,"color":"#0f0","points":[[2,2],[3,3]';
  const chunk2 = ']},\n[4,"end"]\n]\n완성했습니다!';
  job.write(chunk1, false, 'm0');
  job.write(chunk2, false, 'm0');
  // Reordered object keys in full snapshot must not conflict
  const snap = '[1,"stage","윤곽"]\n[2,"rect","#ff8800",0,0,8,7,0]\n{"seq":3,"op":"dots","points":[[2,2],[3,3]],"color":"#00ff00"}\n[4,"end"]';
  job.write(snap, true, 'm0');
  job.seal();
  job.step(999);
  assert.equal(job.pic.get(0, 0), '#ff8800');
  assert.equal(job.pic.get(7, 7), '#ff8800');
  assert.equal(job.pic.get(4, 4), null); // outline rect (filled=0)
  assert.equal(job.pic.get(2, 2), '#00ff00');
  assert.deepEqual(job.stages, ['윤곽']);

  // Incomplete response without [n,"end"] fails strict seal() but succeeds with allowIncomplete
  const partial = start(8, 8);
  partial.write('[1,"dot","#123456",2,2]', true, 'a');
  assert.throws(() => partial.seal());
  const res = partial.seal({ allowIncomplete: true });
  assert.equal(res.incomplete, true);
  partial.step(10);
  assert.equal(partial.pic.get(2, 2), '#123456');
});

test('/dotmap: polygon, outline aliases, and multi-frame commands', () => {
  const tri = polygon([[1, 1], [6, 1], [3, 6]], true);
  assert.ok(tri.some(([x, y]) => x === 3 && y === 3));

  let frameEvents = 0;
  const job = start(8, 8, { onFrameChange: () => { frameEvents++; } });
  const script = [
    '[1,"stage","프레임1"]',
    '[2,"poly","#ff0000",1,1,6,1,3,6]',
    '[3,"ellipse_outline","#00ff00",0,0,7,7]',
    '[4,"frame","copy"]',
    '[5,"stage","프레임2"]',
    '[6,"dot",null,3,3]',
    '[7,"frame","blank"]',
    '[8,"dot","#0000ff",0,0]',
    '[9,"end"]',
  ].join('\n');
  job.write(script, true, 'm0');
  job.seal();
  while (!job.waiting) job.step(999);
  assert.equal(frameEvents, 2);
  assert.equal(job.pic.count(), 3);
  assert.equal(job.pic.frames[0][3 * 8 + 3], '#ff0000');
  assert.equal(job.pic.frames[1][3 * 8 + 3], null); // erased on copied frame 2
  assert.equal(job.pic.frames[1][2 * 8 + 3], '#ff0000');
  assert.equal(job.pic.frames[1][1 * 8 + 1], '#00ff00'); // ellipse_outline preserved
  assert.equal(job.pic.frames[2][0], '#0000ff');
  assert.equal(job.pic.frames[2][2 * 8 + 3], null); // blank frame 3
  assert.deepEqual(job.stages, ['프레임1', '프레임2']);
});

function play(job, opts) {
  job.seal(opts);
  while (!job.waiting) job.step(999);
  return job;
}

test('/dotmap: a bad instruction is skipped with a warning and the rest is still drawn', () => {
  for (const c of [
    [1, 'dots', '#010203', 1, 2, 3], [1, 'rect', '#ff0000', 0, 0, 9999, 7], [1, 'save', 'file'],
    { seq: 1, op: 'save' }, { seq: 1, op: 'dot', x: 0, y: 1, color: 'red' },
    { seq: 1, op: 'line', x1: 2, y1: 1, x2: 9999, y2: 1, color: '#abcdef' },
    { seq: 1, op: 'poly', points: [[0, 0], [2, 2]], color: '#ffffff' },
  ]) {
    const job = start();
    // in the middle of a stream, not only as a whole answer
    for (const part of [JSON.stringify(c) + '\n[2,"dot","#00ff00",1', ',1]\n[3,"end"]']) {
      job.write(part, false, 'a');
      job.step(999);
    }
    play(job);
    assert.equal(job.skipped, 1, JSON.stringify(c));
    assert.match(job.warnings[0], /1번 명령을 건너뛰었습니다/);
    assert.equal(job.pic.get(1, 1), '#00ff00');
  }
  // halves are rounded rather than refused
  const round = start();
  round.write('[1,"dots",null,0,1,1.5,2]\n[2,"dot","#ff0000",2.4,3.6]\n[3,"end"]', true, 'a');
  play(round);
  assert.equal(round.skipped, 0);
  assert.equal(round.pic.get(2, 4), '#ff0000');
  // a changed command keeps the first one; a missing end is incomplete; nothing drawable fails
  const job = start();
  job.write(lines[0], true, 'a');
  job.write(lines[0].replace('010203', '040506'), true, 'a');
  assert.match(job.warnings.join('\n'), /1번 명령이 다르게 다시 와서/);
  assert.equal(job.commands[0].color, '#010203');
  assert.throws(() => job.seal(), /끝까지 도착하지/);
  assert.equal(job.seal({ allowIncomplete: true }).incomplete, true);
  const none = start();
  none.write('[1,"stage","윤곽"]\n[2,"save","file"]\n[3,"end"]', true, 'a');
  assert.throws(() => none.seal({ allowIncomplete: true }), /올바른 그리기 명령[\s\S]*save/);
  // after the end nothing more is taken
  const ended = start();
  ended.write('[1,"dot","#ff0000",0,0]\n[2,"end"]\n[3,"dot","#00ff00",1,1]', true, 'a');
  play(ended);
  assert.equal(ended.pic.get(1, 1), null);
  assert.match(ended.warnings.join('\n'), /종료 표시 뒤/);
  // only an oversized answer stops the drawing
  assert.throws(() => start().write(' '.repeat(524289), true, 'a'), /너무 깁니다/);
});

test('/dotmap: a cut-off last line is skipped when the answer ends', () => {
  const job = start();
  job.write('[1,"dot","#ff0000",1,1]\n[2,"dots","#ff', false, 'm');
  job.step(999);
  assert.equal(job.seal({ allowIncomplete: true }).incomplete, true);
  assert.match(job.warnings.join('\n'), /2번 명령을 건너뛰었습니다\(끝이 잘린 마지막 줄\)/);
  while (!job.waiting) job.step(999);
  assert.equal(job.pic.get(1, 1), '#ff0000');
});

test('/dotmap: a missing number is skipped, a late one ignored, and a restarted count continues', () => {
  const gap = start();
  gap.write('[1,"dot","#ff0000",0,0]\n[3,"dot","#00ff00",1,0]\n[4,"end"]', true, 'a');
  play(gap);
  assert.equal(gap.pic.get(0, 0), '#ff0000');
  assert.equal(gap.pic.get(1, 0), '#00ff00');
  assert.match(gap.warnings.join('\n'), /2번 명령이 오지 않아/);
  gap.write('[2,"dot","#0000ff",2,0]', true, 'late');
  assert.match(gap.warnings.join('\n'), /2번 명령이 너무 늦게/);
  assert.equal(gap.waiting, true);
  assert.equal(gap.pic.get(2, 0), null);

  const script = [
    '[1,"stage","1프레임"]', '[2,"dot","#ff0000",0,0]', '[3,"frame","copy"]',
    '[1,"stage","2프레임"]', '[2,"dot","#00ff00",1,1]', '[3,"end"]',
  ].join('\n');
  const whole = start();
  whole.write(script, true, 'a');
  whole.write(script, true, 'b');            // the same answer in another message adds nothing
  play(whole);
  assert.equal(whole.commands.length, 6);
  assert.equal(whole.pic.count(), 2);
  assert.equal(whole.pic.frames[1][1 * 8 + 1], '#00ff00');
  assert.deepEqual(whole.stages, ['1프레임', '2프레임']);
  assert.match(whole.warnings.join('\n'), /번호를 처음부터 다시/);
  // the whole answer written twice in one message is a repeat, not a third and fourth frame
  const twice = start();
  twice.write(script + '\n' + script, true, 'a');
  play(twice);
  assert.equal(twice.commands.length, 6);
  assert.equal(twice.pic.count(), 2);
  assert.equal(twice.skipped, 0);
  // a new block may begin like the first one and is still new (the second frame gets its commands)
  const alike = start();
  alike.write([
    '[1,"stage","윤곽"]', '[2,"rect","#000000",1,1,6,6,0]', '[3,"frame","copy"]',
    '[1,"stage","윤곽"]', '[2,"dot","#ff0000",3,3]', '[3,"end"]',
  ].join('\n'), true, 'a');
  play(alike);
  assert.equal(alike.ended, true);
  assert.equal(alike.commands.length, 6);
  assert.equal(alike.pic.frames[0][3 * 8 + 3], null);
  assert.equal(alike.pic.frames[1][3 * 8 + 3], '#ff0000');
  // the same over a blank frame: the outline held as a repeat is drawn again too
  const blank = start();
  blank.write([
    '[1,"stage","윤곽"]', '[2,"rect","#000000",1,1,6,6,0]', '[3,"frame","blank"]',
    '[1,"stage","윤곽"]', '[2,"rect","#000000",1,1,6,6,0]', '[3,"dot","#ff0000",3,3]', '[4,"end"]',
  ].join('\n'), true, 'a');
  play(blank);
  assert.equal(blank.commands.length, 7);
  assert.equal(blank.pic.frames[1][1 * 8 + 1], '#000000');
  assert.equal(blank.pic.frames[1][3 * 8 + 3], '#ff0000');
  // a garbled command that comes right in a later snapshot, before it is played, is drawn
  const fixedLater = start();
  fixedLater.write('[1,"stage","윤곽"]\n[2,"dot","#ff0000",1 1]\n', true, 'a');
  assert.equal(fixedLater.skipped, 1);
  fixedLater.write('[1,"stage","윤곽"]\n[2,"dot","#ff0000",1,1]\n[3,"end"]', true, 'a');
  play(fixedLater);
  assert.equal(fixedLater.skipped, 0);
  assert.equal(fixedLater.pic.get(1, 1), '#ff0000');
  assert.doesNotMatch(fixedLater.warnings.join('\n'), /건너뛰었습니다/);
  const live = start();
  for (const ch of script) {
    live.write(ch, false, 'a');
    live.step(3);
  }
  play(live);
  assert.deepEqual(live.pic.frames, whole.pic.frames);
});

test('/dotmap: several commands in one line or one array spread over lines', () => {
  const one = start();
  one.write('[[1,"dot","#ff0000",0,0],[2,"dot","#00ff00",1,0],[3,"end"]]', true, 'a');
  play(one);
  assert.equal(one.ended, true);
  assert.equal(one.pic.get(1, 0), '#00ff00');
  const spread = start();
  spread.write("[[1,'dot','#ff0000',0,0],\n[2,\"dot\",\"#00ff00\",1,0,],\n[3,\"end\"]]", false, 'a');
  play(spread);
  assert.equal(spread.ended, true);
  assert.equal(spread.skipped, 0);
  assert.equal(spread.pic.get(0, 0), '#ff0000');
  assert.equal(spread.pic.get(1, 0), '#00ff00');
});

test('/dotmap: edit requests carry a text map; the open picture is edited when the words ask for it', () => {
  const pic = new Picture(4, 3);
  pic.begin();
  pic.set(0, 0, '#ff0000');
  pic.set(1, 0, '#ff0000');
  pic.set(3, 2, '#00ff00');
  pic.commit();
  const text = pictureText(pic);
  assert.match(text, /Palette: a=#ff0000 b=#00ff00/);
  assert.match(text, /\n0:aa\.\.\n1:\.\.\.\.\n2:\.\.\.b$/);
  assert.equal(pictureText(pic, 20), '');
  const big = new Picture(64, 64);
  big.begin();
  for (let x = 10; x < 20; x++) big.set(x, 5, '#123456');
  big.commit();
  const runs = pictureText(big);
  assert.match(runs, /run length/);
  assert.match(runs, /\n00:64\.\n/);
  assert.match(runs, /\n05:10\.10a44\.\n/);

  const auto = request('눈을 더 크게 고쳐줘', { editPic: pic });
  assert.equal(auto.edit, true);
  assert.equal(auto.auto, true);
  assert.match(auto.notice, /수정 모드/);
  assert.match(auto.prompt, /Edit the existing 4x3[\s\S]*0:aa\.\./);
  const fresh = request('고양이 그려줘', { editPic: pic });
  assert.equal(fresh.edit, false);
  assert.match(fresh.notice, /새 그림/);
  assert.equal(request('모자 추가 32x32', { editPic: pic }).edit, false);
  assert.equal(request('모자 추가 32x32', { editPic: pic }).notice, '');
  assert.equal(request('new 모자 추가', { editPic: pic }).edit, false);
  assert.equal(request('new 모자 추가', { editPic: pic }).notice, '');
  assert.equal(request('모자 추가').edit, false);
  // the number of commands asked for grows with the canvas and the frames
  assert.match(request('별 16x16').prompt, /only 8-20 short/);
  assert.match(request('성 96x96').prompt, /only 24-64 short/);
  assert.match(request('걷기 32x32 4프레임').prompt, /only 26-66 short[\s\S]*Draw frame 1 completely first/);
  assert.ok(request('별 16x16').expected >= 8);
});

test('/dotmap: a fill leaking into the empty background is skipped for new pictures', () => {
  const script = '[1,"rect","#000000",1,1,6,6,0]\n[2,"dot",null,1,3]\n[3,"fill","#ff0000",3,3]\n[4,"end"]';
  const guarded = start(8, 8, { guardFill: true });
  guarded.write(script, true, 'a');
  play(guarded);
  assert.equal(guarded.pic.get(3, 3), null);
  assert.equal(guarded.pic.get(0, 0), null);
  assert.equal(guarded.skipped, 1);
  assert.match(guarded.warnings.join('\n'), /3번 채우기가 윤곽 틈으로 배경까지/);
  const edit = start(8, 8);
  edit.write(script, true, 'a');
  play(edit);
  assert.equal(edit.pic.get(0, 0), '#ff0000');
  // a closed outline fills; a fill of a still empty canvas is a background on purpose
  const ok = start(8, 8, { guardFill: true });
  ok.write('[1,"fill","#202020",0,0]\n[2,"rect","#000000",1,1,6,6,0]\n[3,"fill","#ff0000",3,3]\n[4,"end"]', true, 'a');
  play(ok);
  assert.equal(ok.skipped, 0);
  assert.equal(ok.pic.get(0, 0), '#202020');
  assert.equal(ok.pic.get(3, 3), '#ff0000');
});

test('/dotmap: estimateRemaining counts the points still to draw', () => {
  const job = start(8, 8);
  job.write('[1,"rect","#000000",0,0,7,7]\n[2,"dots","#ffffff",1,1,2,2]\n[3,"end"]', true, 'a');
  assert.equal(job.estimateRemaining(), 64 + 2);
  job.step(10);
  assert.equal(job.estimateRemaining(), 54 + 2);
  play(job);
  assert.equal(job.estimateRemaining(), 0);
});

test('/dotmap: a drawing over several frames is one undo step (groupSince, undoTo)', () => {
  const pic = new Picture(8, 8);
  pic.begin();
  pic.set(0, 0, '#111111');
  pic.commit();                                // the user's own stroke
  const mark = pic.mark();
  pic.begin();
  const job = new Drawing(pic);
  job.write('[1,"dot","#ff0000",1,1]\n[2,"frame","copy"]\n[3,"dot","#00ff00",2,2]\n[4,"end"]', true, 'a');
  play(job);
  pic.commit();
  assert.equal(pic.groupSince(mark), 3);       // a stroke, the new frame, a stroke
  assert.equal(pic.count(), 2);
  assert.equal(pic.isDirty(), true);
  pic.undo();
  assert.equal(pic.count(), 1);
  assert.equal(pic.get(1, 1), null);
  assert.equal(pic.get(0, 0), '#111111');
  pic.redo();
  assert.equal(pic.count(), 2);
  assert.equal(pic.frames[0][1 * 8 + 1], '#ff0000');
  assert.equal(pic.frames[1][2 * 8 + 2], '#00ff00');
  pic.undo();
  pic.undo();
  assert.equal(pic.get(0, 0), null);
  assert.equal(pic.groupSince(pic.mark()), 0);

  const p2 = new Picture(4, 4);
  const m2 = p2.mark();
  p2.begin();
  p2.set(1, 1, '#ffffff');
  p2.commit();
  p2.addFrame(false);
  assert.equal(p2.undoTo(m2), true);
  assert.equal(p2.count(), 1);
  assert.equal(p2.get(1, 1), null);
});

test('/dotmap: render compact deltas before the newline and preserve stage boundaries on a final snapshot', () => {
  const job = start();
  const first = '[1,"stage","몸통"]\n[2,"ellipse","#ff8020",1,1,6,6]';
  const rest = '\n[3,"stage","눈"]\n[4,"dots","#000000",2,3,3,3]\n[5,"end"]';
  for (const part of [first.slice(0, 20), first.slice(20)]) job.write(part, false, 'm0');
  job.step(999);
  assert.equal(job.pic.get(2, 3), '#ff8020');
  assert.equal(job.stage, '몸통');
  const n = job.count;
  job.write(rest, false, 'm0');
  job.write(first + rest, true, 'm0');
  job.seal();
  job.step(999);
  assert.equal(job.count, n + 2);
  assert.equal(job.pic.get(2, 3), '#000000');
  const one = start();
  one.write(first + rest, true, 'm0');
  one.seal();
  assert.equal(one.step(999, true), true);
  assert.equal(one.count, n);
  assert.equal(one.step(999, true), false);
  assert.deepEqual(one.pic.rows(), job.pic.rows());
});
