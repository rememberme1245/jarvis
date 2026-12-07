// Voice match (voicematch.mjs): the guided recording keeps his samples, leaves out one that sounds like someone else,
// stops when asked, remembers them, and hands the voice helper the model and his voiceprint.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { average, cosine, createVoiceMatch, ODD_ONE, PHRASES, SAMPLES, unit } from '../voicematch.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-voicematch-'));
const file = path.join(dir, 'voiceprint.json');

assert.ok(Math.abs(cosine(unit([3, 4]), unit([6, 8])) - 1) < 1e-9, 'unit length, same direction');
assert.ok(Math.abs(cosine(average([[2, 0], [0, 5]]), unit([1, 1])) - 1) < 1e-9, 'each sample counts the same');
assert.equal(average([]), null);
assert.ok(PHRASES.length >= SAMPLES.most && new Set(PHRASES).size === PHRASES.length, 'a different line for every sample');

// Voiceprints: his point mostly along 0, someone else's along 4.
const print = (axis, k) => { const v = new Array(8).fill(0); v[axis] = 1; v[(axis + 1 + k) % 8] = 0.2; return v; };
assert.ok(cosine(unit(print(4, 0)), average([0, 1, 2].map((k) => print(0, k)))) < ODD_ONE);

function rig({ prints = [], answers = [], busy = null } = {}) {
  const sent = [], asked = [];
  let vm = null;
  const reply = (m) => queueMicrotask(() => vm.onHelper(m));
  const send = (m) => {
    sent.push(m);
    if (m.op === 'model') reply({ type: 'voice_match', ready: true });
    if (m.op === 'sample') { const p = prints.shift(); reply(p ? { type: 'voice_sample', print: p } : { type: 'voice_sample', error: 'nothing_heard' }); }
  };
  const ask = async (o, signal) => {
    asked.push(o.placeholder);
    if (o.placeholder.startsWith('Listening')) return new Promise((r) => signal?.addEventListener('abort', () => r(null)));
    return answers.length ? answers.shift() : 'yes';
  };
  vm = createVoiceMatch({ send, ask, file, dir: () => dir, ready: () => true, download: async () => assert.fail('no download'), wait: async () => {}, busyWith: () => busy });
  return { vm, sent, asked };
}

// Off at first: the helper is told so.
{
  const { vm, sent } = rig();
  assert.equal(vm.on, false);
  assert.match(vm.status(), /No voice samples/);
  vm.sync();
  assert.deepEqual(sent, [{ type: 'voice_match', op: 'print', print: null }]);
}

// Four good samples: kept, saved, and the helper gets the model and their average.
{
  const { vm, sent, asked } = rig({ prints: [0, 1, 2, 3].map((k) => print(0, k)) });
  assert.match(vm.learn(4), /Started 4 voice samples/);
  assert.match(vm.learn(4), /Already recording/);
  await vm.finished;
  assert.equal(vm.count, 4);
  assert.equal(vm.on, true);
  assert.equal(asked.filter((a) => a.startsWith('Voice sample')).length, 4);
  assert.match(asked.at(-1), /Got 4 new samples, 4 in all\. Voice match is on/);
  const last = sent.filter((m) => m.op === 'print').at(-1);
  assert.ok(cosine(last.print, average([0, 1, 2, 3].map((k) => print(0, k)))) > 0.999);
  assert.ok(sent.some((m) => m.op === 'model' && m.path.endsWith('.onnx')));
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).samples.length, 4, 'saved');
}

// More later: one that sounds like someone else is left out, a good one is kept, and nothing heard is retried.
{
  const { vm, asked } = rig({ prints: [print(4, 0), print(0, 4)] });
  assert.equal(vm.count, 4, 'the saved samples are read back');
  assert.match(vm.learn(2), /on top of the 4 already kept/);
  await vm.finished;
  assert.equal(vm.count, 5);
  assert.ok(asked.some((a) => a.includes("didn't sound like your other samples")));
  assert.ok(asked.some((a) => a.includes("I didn't hear anything")));
  assert.match(asked.at(-1), /Got 1 new sample, 5 in all/);
}

// Stop on the first one: nothing changes.
{
  const { vm, sent } = rig({ answers: [null] });
  vm.learn();
  await vm.finished;
  assert.equal(vm.count, 5);
  assert.ok(!sent.some((m) => m.op === 'sample'));
}

// Busy (a call has the mic): it says so and doesn't start.
{
  const { vm } = rig({ busy: 'A Live call has the mic right now.' });
  assert.equal(vm.learn(), 'A Live call has the mic right now.');
  assert.equal(vm.learning, false);
}

// Forget: every sample gone, and the helper stops matching.
{
  const { vm, sent } = rig();
  assert.match(vm.status(), /5 voice samples kept\. Voice match is on/);
  assert.match(vm.forget(), /Deleted every voice sample/);
  assert.equal(vm.count, 0);
  assert.deepEqual(sent.at(-1), { type: 'voice_match', op: 'print', print: null });
  assert.equal(rig().vm.count, 0, 'forgotten for good');
}

fs.rmSync(dir, { recursive: true, force: true });
console.log('voicematch ok');
