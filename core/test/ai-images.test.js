'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { AiRunner, AI_IMAGE_LIMITS } = require('../../app/ai.js');

const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const url = 'data:image/png;base64,' + png;

test('AI rejects paths, non-images and excessive attachments before launching a CLI', () => {
  const runner = new AiRunner(() => {});
  for (const images of [[__filename], ['data:image/png;base64,YWJj'], Array(AI_IMAGE_LIMITS.count + 1).fill(url)]) {
    const result = runner.start({ folder: __dirname, claudePath: process.execPath, images, text: 'test' });
    assert.match(result.error, /그림/);
    assert.equal(runner.busy, false);
  }
});

for (const kind of ['codex', 'gemini', 'agy']) {
  test(kind + ': image bytes exist during the turn and are cleaned up after exit', async (t) => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'sofia 사진 '));
    const cli = path.join(folder, kind + '.cjs');
    const report = cli + '.json';
    t.after(() => {
      fs.rmSync(report, { force: true });
      fs.rmSync(cli, { force: true });
      fs.rmdirSync(folder);
    });
    fs.writeFileSync(cli, `
      const fs = require('fs');
      const args = process.argv.slice(2);
      const prompt = args.find(a => a.startsWith('--print=')) || fs.readFileSync(0, 'utf8');
      const files = args.includes('--image') ? args.filter((a, i) => args[i - 1] === '--image')
        : prompt.split('\\n').slice(-2);
      const bytes = files.map(f => fs.readFileSync(f).toString('base64'));
      fs.writeFileSync(__filename + '.json', JSON.stringify({ args, prompt, files, bytes }));
    `);
    const provider = kind === 'agy' ? 'gemini' : kind;
    const end = new Promise((resolve, reject) => {
      const runner = new AiRunner((ev) => {
        if (ev.kind === 'end') {
          resolve(ev);
        }
      });
      const result = runner.start({
        provider, folder, [provider + 'Path']: cli, images: [url, url], text: '두 그림 비교', session: 'test-session',
      });
      if (!result.started) {
        reject(new Error(result.error));
      }
    });
    const event = await end;
    assert.equal(event.code, 0, event.stderr);
    const { args, prompt, files, bytes } = JSON.parse(fs.readFileSync(report, 'utf8'));
    assert.deepEqual(bytes, [png, png]);
    assert.notEqual(files[0], files[1]);
    assert.match(prompt, /두 그림 비교/);
    const dir = path.dirname(files[0]);
    assert.equal(fs.existsSync(dir), false);
    if (kind === 'codex') {
      assert.deepEqual(args.slice(-2), ['test-session', '-']);
    } else {
      const flag = kind === 'agy' ? '--add-dir' : '--include-directories';
      assert.equal(args[args.lastIndexOf(flag) + 1], dir);
    }
  });
}
