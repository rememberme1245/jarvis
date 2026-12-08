// Voice match (voicematch.mjs): the guided recording runs on its own card (Record, Stop, the line to read), keeps his
// samples, leaves out one that sounds like someone else, stops when asked, remembers them, and hands the voice helper
// the model and his voiceprint.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { average, cosine, createVoiceMatch, ODD_ONE, PHRASES, SAMPLES, unit, WAKE_MIN } from '../voicematch.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-voicematch-'));
const file = path.join(dir, 'voiceprint.json');

assert.ok(Math.abs(cosine(unit([3, 4]), unit([6, 8])) - 1) < 1e-9, 'unit length, same direction');
assert.ok(Math.abs(cosine(average([[2, 0], [0, 5]]), unit([1, 1])) - 1) < 1e-9, 'each sample counts the same');
assert.equal(average([]), null);
assert.ok(PHRASES.length >= SAMPLES.most && new Set(PHRASES).size === PHRASES.length, 'a different line for every sample');

// Voiceprints: his point mostly along 0, someone else's along 4.
const print = (axis, k) => { const v = new Array(8).fill(0); v[axis] = 1; v[(axis + 1 + k) % 8] = 0.2; return v; };
assert.ok(cosine(unit(print(4, 0)), average([0, 1, 2].map((k) => print(0, k)))) < ODD_ONE);

// The card is the overlay's: clicks are the answers, in order ('record' on each Record card unless told otherwise),
// and the result card's OK. clicks: false leaves every card unanswered; hold: the helper never finishes a sample.
function rig({ prints = [], answers = [], busy = null, clicks = true, idleMs, quiet, hold = false } = {}) {
  const sent = [], cards = [];
  let vm = null;
  const reply = (m) => queueMicrotask(() => vm.onHelper(m));
  const send = (m) => {
    sent.push(m);
    if (m.op === 'model') reply({ type: 'voice_match', ready: true });
    if (m.op === 'sample' && !hold) { const p = prints.shift(); reply(p ? { type: 'voice_sample', print: p } : { type: 'voice_sample', error: 'nothing_heard' }); }
    if (m.op === 'cancel') reply({ type: 'voice_sample', error: 'cancelled' });
  };
  const show = (m) => {
    cards.push(m);
    if (!clicks || m.close || m.listening || !m.buttons?.length) return;
    const ids = m.buttons.map((b) => b.id);
    if (ids.includes('record')) { const op = answers.length ? answers.shift() : 'record'; queueMicrotask(() => vm.onCard(op)); }
    else if (ids.includes('ok')) queueMicrotask(() => vm.onCard('ok'));
  };
  vm = createVoiceMatch({ send, show, file, dir: () => dir, ready: () => true, download: async () => assert.fail('no download'), wait: async () => {}, busyWith: () => busy, idleMs, quiet });
  const result = () => cards.filter((c) => !c.close).at(-1);
  return { vm, sent, cards, result };
}

// Off at first: the helper is told so.
{
  const { vm, sent } = rig();
  assert.equal(vm.on, false);
  assert.match(vm.status(), /No voice samples/);
  vm.sync();
  assert.deepEqual(sent, [{ type: 'voice_match', op: 'print', print: null }, { type: 'voice_match', op: 'wake', on: false, min: WAKE_MIN }]);
}

// Four good samples: each one is a card with the line to read and Record, then a listening card; they're kept,
// saved, and the helper gets the model and their average. The card closes after the result's OK.
{
  const { vm, sent, cards, result } = rig({ prints: [0, 1, 2, 3].map((k) => print(0, k)) });
  assert.match(vm.learn(4), /Started 4 voice samples.*card/);
  assert.match(vm.learn(4), /Already recording/);
  await vm.finished;
  assert.equal(vm.count, 4);
  assert.equal(vm.on, true);
  const asks = cards.filter((c) => c.buttons?.some((b) => b.id === 'record'));
  assert.equal(asks.length, 4, 'one Record card per sample');
  assert.equal(asks[0].head, 'Sample 1 of 4');
  assert.ok(PHRASES.includes(asks[0].phrase), 'the line to read is on the card');
  assert.deepEqual(asks.map((c) => c.got), [0, 1, 2, 3], 'progress counts up');
  assert.equal(asks[1].good, 'Got that one.');
  assert.ok(cards.some((c) => c.listening && c.buttons.some((b) => b.id === 'stop')), 'listening shows with a Stop button');
  assert.match(result().status, /Got 4 new samples, 4 in all\. Voice match is on/);
  assert.deepEqual(cards.at(-1), { close: true }, 'the card closes at the end');
  const last = sent.filter((m) => m.op === 'print').at(-1);
  assert.ok(cosine(last.print, average([0, 1, 2, 3].map((k) => print(0, k)))) > 0.999);
  assert.ok(sent.some((m) => m.op === 'model' && m.path.endsWith('.onnx')));
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).samples.length, 4, 'saved');
}

// More later: one that sounds like someone else is left out, a good one is kept, and nothing heard is retried.
{
  const { vm, cards, result } = rig({ prints: [print(4, 0), print(0, 4)] });
  assert.equal(vm.count, 4, 'the saved samples are read back');
  assert.match(vm.learn(2), /on top of the 4 already kept/);
  await vm.finished;
  assert.equal(vm.count, 5);
  assert.ok(cards.some((c) => c.note?.includes("didn't sound like your other samples")));
  assert.ok(cards.some((c) => c.note?.includes("I didn't hear anything")));
  assert.match(result().status, /Got 1 new sample, 5 in all/);
}

// Stop on the first one: nothing is recorded, and the result says so.
{
  const { vm, sent, result } = rig({ answers: ['stop'] });
  vm.learn();
  await vm.finished;
  assert.equal(vm.count, 5);
  assert.ok(!sent.some((m) => m.op === 'sample'));
  assert.match(result().status, /No new samples/);
}

// Closed with its x: no result card, it just goes.
{
  const { vm, cards } = rig({ answers: ['close'] });
  vm.learn();
  await vm.finished;
  assert.equal(vm.count, 5);
  assert.ok(!cards.some((c) => /No new samples/.test(c.status ?? '')));
  assert.deepEqual(cards.at(-1), { close: true });
}

// Stop while it listens: the helper is told to cancel, and the run ends.
{
  let vm;
  const { vm: v, sent, cards } = rig({ clicks: false, hold: true }); // still listening when Stop is clicked
  vm = v;
  vm.learn(3);
  const until = async (f) => { for (let i = 0; i < 200 && !f(); i++) await new Promise((r) => setTimeout(r, 1)); assert.ok(f()); };
  await until(() => cards.some((c) => c.buttons?.some((b) => b.id === 'record')));
  vm.onCard('record');
  await until(() => cards.some((c) => c.listening));
  vm.onCard('stop');
  await until(() => cards.some((c) => c.buttons?.some((b) => b.id === 'ok')));
  vm.onCard('ok');
  await vm.finished;
  assert.ok(sent.some((m) => m.op === 'cancel'), 'the recording is cancelled');
  assert.equal(vm.count, 5);
}

// It waits for her to finish talking before it listens, and says so on the card.
{
  let talking = 3;
  const { vm, cards } = rig({ prints: [print(0, 5)], quiet: () => talking-- <= 0 });
  vm.learn(1);
  await vm.finished;
  assert.ok(cards.some((c) => /Waiting for me to finish talking/.test(c.status ?? '')));
  assert.equal(vm.count, 6);
}

// Nobody clicks: after a while the run ends by itself and the card goes, so it can be started again.
{
  const { vm, cards } = rig({ clicks: false, idleMs: 5 });
  vm.learn();
  await vm.finished;
  assert.equal(vm.learning, false);
  assert.deepEqual(cards.at(-1), { close: true });
  assert.ok(!cards.some((c) => /No new samples/.test(c.status ?? '')));
}

// Asked again while it runs: the card comes back as it was.
{
  const { vm, cards } = rig({ clicks: false });
  vm.learn(2);
  for (let i = 0; i < 50 && !cards.some((c) => c.buttons?.some((b) => b.id === 'record')); i++) await new Promise((r) => setTimeout(r, 1));
  const before = cards.length;
  assert.match(vm.learn(2), /Already recording/);
  assert.equal(cards.length, before + 1);
  assert.deepEqual(cards.at(-1), cards.at(-2), 'shown again, unchanged');
  vm.onCard('close');
  await vm.finished;
}

// Busy (a call has the mic): it says so and doesn't start.
{
  const { vm } = rig({ busy: 'A Live call has the mic right now.' });
  assert.equal(vm.learn(), 'A Live call has the mic right now.');
  assert.equal(vm.learning, false);
}

// The wake word: once voice match is on, only his voice wakes Jarvis unless the setting is off; wakeVoiceMin tunes it.
{
  const wakeOf = (lock) => {
    const sent = [];
    const vm = createVoiceMatch({ send: (m) => sent.push(m), show: () => {}, file, dir: () => dir, ready: () => true, wakeLock: lock });
    vm.sync();
    return sent.filter((m) => m.op === 'wake').at(-1);
  };
  assert.deepEqual(wakeOf(undefined), { type: 'voice_match', op: 'wake', on: true, min: WAKE_MIN }, 'on by default once samples exist');
  assert.deepEqual(wakeOf(() => ({ on: false })), { type: 'voice_match', op: 'wake', on: false, min: WAKE_MIN }, 'switched off');
  assert.equal(wakeOf(() => ({ on: true, min: 0.55 })).min, 0.55, 'a tuned bar');
  assert.equal(wakeOf(() => ({ on: true, min: 'loud' })).min, WAKE_MIN, 'a bar that is not a score is ignored');
  assert.equal(wakeOf(() => ({ on: true, min: 3 })).min, WAKE_MIN);
}

// Forget: every sample gone, and the helper stops matching.
{
  const { vm, sent } = rig();
  assert.match(vm.status(), /6 voice samples kept\. Voice match is on/);
  assert.match(vm.forget(), /Deleted every voice sample/);
  assert.equal(vm.count, 0);
  assert.deepEqual(sent.slice(-2), [{ type: 'voice_match', op: 'print', print: null }, { type: 'voice_match', op: 'wake', on: false, min: WAKE_MIN }], 'and anyone can wake Jarvis again');
  assert.equal(rig().vm.count, 0, 'forgotten for good');
}

fs.rmSync(dir, { recursive: true, force: true });
console.log('voicematch ok');
