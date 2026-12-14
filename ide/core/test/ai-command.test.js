'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { AiRunner } = require('../../app/ai.js');

const cases = {
  codex: [
    { type: 'item.updated', item: { id: 'a', type: 'agent_message', text: 'part' } },
    { type: 'item.completed', item: { id: 'a', type: 'agent_message', text: 'part two' } },
  ],
  agy: [
    { event: 'step_update', step_update: { step_type: 'user_input', text_delta: 'ignored' } },
    { event: 'step_update', step_update: { step_type: 'agent_response', text_delta: 'part' } },
    { event: 'result', result: { status: 'SUCCESS', response: 'part two' } },
  ],
  gemini: [{ type: 'message', role: 'assistant', content: 'part two' }],
  claude: [
    { type: 'stream_event', event: { type: 'message_start', message: { id: 'c1' } } },
    { type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'part' } } },
    { type: 'assistant', message: { id: 'c1', content: [{ type: 'text', text: 'part two' }] } },
    { type: 'result', subtype: 'success', result: 'part two' },
  ],
};

for (const [kind, events] of Object.entries(cases)) {
  test(kind + ': output-only command isolates the prompt, applies fast mode and forwards snapshots', async (t) => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'sofia-command-'));
    const cli = path.join(folder, kind + '.cjs');
    t.after(() => {
      fs.rmSync(cli, { force: true });
      fs.rmdirSync(folder);
    });
    fs.writeFileSync(cli, `
      const args = process.argv.slice(2);
      const prompt = args.find(x => x.startsWith('--print='))?.slice(8) || require('fs').readFileSync(0, 'utf8').trim();
      if (prompt !== 'command data' || args.includes('old-session')) process.exit(2);
      if (${kind === 'agy'} && args[args.indexOf('--model') + 1] !== 'gemini-4-neon-low') process.exit(4);
      if (${kind === 'claude'} && args[args.indexOf('--model') + 1] !== 'sonnet') process.exit(5);
      if (${kind === 'codex'} && !args.includes('model_reasoning_effort=low')) process.exit(6);
      const mustHave = ${JSON.stringify({ codex: 'sandbox_mode=read-only', agy: 'plan', gemini: 'default', claude: '--no-session-persistence' }[kind])};
      if (!args.includes(mustHave)) process.exit(3);
      for (const event of ${JSON.stringify(events)}) console.log(JSON.stringify(event));
    `);
    const provider = kind === 'agy' ? 'gemini' : kind;
    const messages = [];
    const end = await new Promise((resolve, reject) => {
      const runner = new AiRunner(ev => {
        if (ev.kind === 'text' || ev.kind === 'textFull') messages.push(ev);
        if (ev.kind === 'end') resolve(ev);
      });
      const result = runner.start({
        provider, folder, [provider + 'Path']: cli, outputOnly: true,
        fast: true,
        model: kind === 'agy' ? 'gemini-4-neon-high' : kind === 'claude' ? 'opus' : '',
        effort: kind === 'codex' ? 'high' : '',
        text: 'command data', session: 'old-session', allowBash: true,
      });
      if (!result.started) reject(new Error(result.error));
      if (kind === 'codex') assert.equal(result.effort, 'low');
      if (kind === 'claude') assert.equal(result.model, 'sonnet');
      if (kind === 'agy') assert.equal(result.model, 'gemini-4-neon-low');
    });
    assert.equal(end.code, 0, end.stderr);
    assert.deepEqual(messages.map(m => m.text), kind === 'gemini' ? ['part two'] : ['part', 'part two']);
    assert.equal(messages.at(-1).kind, 'textFull');
    assert.equal(messages.at(-1).msgId, messages[0].msgId);
  });
}
