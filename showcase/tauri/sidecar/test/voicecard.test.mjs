// The voice card (showcase/jarvis/ink.js, for voicematch.mjs), run in a fake page: it opens on screen, its Record,
// Stop and x send their ids back, it stays through Esc's clear, a stale window and new drawings, and it closes when the
// sidecar says so. Regression (0.2.15): the steps were prompts in the speech bubble, which the reply that started
// them replaced, so Record never showed. Run: npm test
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const noop = () => {};
// A stand-in for every canvas and DOM object: any property is a function that returns another stand-in.
const any = new Proxy(function () {}, {
  get: (t, k) => (k === Symbol.toPrimitive ? () => 0 : k === 'then' ? undefined : any),
  apply: () => any, construct: () => any, set: () => true, has: () => false,
});
const context2d = () => new Proxy({ measureText: (s) => ({ width: String(s).length * 7 }) }, {
  get: (t, k) => (k in t ? t[k] : any), set: (t, k, v) => { t[k] = v; return true; }, has: (t, k) => k in t,
});
const element = () => ({ style: {}, width: 1, height: 1, setAttribute: noop, addEventListener: noop, appendChild: noop, getContext: context2d });

let clock = 1000;
const rafs = [], listeners = {}, sent = [], sounds = [];
const Jarvis = { sfx: { play: (n) => sounds.push(n) }, rtlFont: (s, f) => f, safe: {}, origin: { x: 0, y: 0 } };
const ctx = {
  Jarvis, console, Math, JSON, Promise, Set, Map, WeakMap, Array, Object, String, Number, Boolean, RegExp, Date, Symbol, Error, Infinity, NaN, isFinite, parseInt, parseFloat, URL,
  performance: { now: () => clock },
  requestAnimationFrame: (f) => { rafs.push(f); return rafs.length; }, cancelAnimationFrame: noop,
  setTimeout, clearTimeout, setInterval: () => 0, clearInterval: noop,
  matchMedia: () => ({ matches: false, addEventListener: noop }),
  addEventListener: (type, f) => { (listeners[type] ??= []).push(f); }, removeEventListener: noop,
  innerWidth: 1920, innerHeight: 1080, devicePixelRatio: 1,
  Path2D: function Path2D() { return any; },
  navigator: { platform: 'Win32', clipboard: null }, Image: function Image() { return element(); },
  document: { createElement: element, getElementById: () => null, body: element(), addEventListener: noop, fonts: { load: async () => {} }, documentElement: { style: {} }, hidden: false },
};
ctx.window = ctx;
vm.runInNewContext(fs.readFileSync(new URL('../../../jarvis/ink.js', import.meta.url), 'utf8'), ctx);
const ink = Jarvis.ink;
assert.equal(typeof ink?.voiceCard, 'function', 'ink.js has the voice card');
ink.send = (m) => sent.push(m);

// Messages from the sandbox have its own Object prototype: compare copies made here ({ ...m }).
const pump = async (frames = 30) => {
  for (let i = 0; i < frames; i++) {
    clock += 50;
    for (const f of rafs.splice(0)) f(clock);
    await new Promise((r) => setImmediate(r));
  }
};
const rects = () => Jarvis.inkRects();
const centre = (r) => [r[0] + r[2] / 2, r[1] + r[3] / 2];
const click = ([x, y]) => { for (const f of listeners.pointerdown ?? []) f({ clientX: x, clientY: y, stopPropagation: noop, preventDefault: noop }); };
const ask = { head: 'Sample 1 of 10', phrase: 'The quick brown fox jumps over the lazy dog near the river bank.', got: 0, of: 10,
  status: 'Press Record, then read the line out in your normal voice.', buttons: [{ id: 'record', text: 'Record' }, { id: 'stop', text: 'Stop' }] };

// It opens, on screen, with its buttons first among its click areas (then the x, the title bar, the body).
ink.voiceCard(ask);
await pump();
let r = rects();
assert.equal(r.length, 5, 'Record, Stop, the x, the title bar and the card');
const body = r.at(-1);
assert.ok(body[0] >= 0 && body[1] >= 0 && body[0] + body[2] <= 1920 && body[1] + body[3] <= 1080, `on screen: ${body}`);
assert.ok(r[0][2] > 40 && r[0][3] >= 32, 'Record is a real button');
assert.ok(Jarvis.inkHit(...centre(r[0])), 'the overlay takes the click there');

// Record sends its id.
click(centre(r[0]));
assert.deepEqual({ ...sent.at(-1) }, { type: 'voice_card', op: 'record' });

// Esc's clear, another window coming to the front, and a new drawing's clear all leave it up.
ink.clear({ all: true }); ink.stale(); ink.clear({});
await pump();
assert.equal(rects().length, 5, 'still up');
assert.equal(ink.busy, false, 'pinned: Esc can still send Jarvis away while it shows');

// Listening: only Stop, which sends its id; the card repaints while it pulses.
ink.voiceCard({ ...ask, status: 'Listening. Read the line out now.', listening: true, buttons: [{ id: 'stop', text: 'Stop' }] });
await pump(5);
r = rects();
assert.equal(r.length, 4, 'Stop, the x, the title bar and the card');
assert.ok(sounds.includes('listen'), 'a sound as it starts listening');
click(centre(r[0]));
assert.deepEqual({ ...sent.at(-1) }, { type: 'voice_card', op: 'stop' });
assert.ok(rafs.length > 0, 'still animating while it listens');

// The sidecar closes it.
ink.voiceCard({ close: true });
await pump();
assert.equal(rects().length, 0, 'closed');

// Its x: tells the sidecar and goes.
ink.voiceCard(ask);
await pump();
r = rects();
click(centre(r[2]));
assert.deepEqual({ ...sent.at(-1) }, { type: 'voice_card', op: 'close' });
await pump();
assert.equal(rects().length, 0, 'gone after its x');

// A close that arrives while it's still opening wins.
const opening = ink.voiceCard(ask);
ink.voiceCard({ close: true });
await pump();
await opening;
assert.equal(rects().length, 0, 'never opened');

console.log('voice card tests: passed');
process.exit(0);
