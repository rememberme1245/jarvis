// The echo gate in a Live call (livecall.mjs, ECHO): with no echo cancellation (Windows), her voice from the speakers
// reaches the mic. While she plays, Gemini gets silence in place of the mic; her echo, even a loud one, doesn't stop
// her; him clearly talking over her does, and what he said just before goes in after all. Once she's done, the mic goes
// through as it is. Synthetic 16 kHz PCM frames, the real Live brain, a fake Live transport. Run: npm test
import assert from 'node:assert/strict';
import { createLiveBrain } from '../livebrain.mjs';
import { createLiveCall, ECHO } from '../livecall.mjs';

const fakeTransport = () => {
  const calls = [];
  const connect = async (params) => {
    const s = {
      sent: [], closed: false,
      sendRealtimeInput: (m) => s.sent.push({ realtime: m }),
      sendClientContent: (m) => s.sent.push({ content: m }),
      sendToolResponse: (m) => s.sent.push({ tool: m }),
      close() { s.closed = true; },
      server: (msg) => params.callbacks.onmessage(msg),
    };
    calls.push(s);
    return s;
  };
  return { connect, calls };
};
const until = async (fn, ms = 2000) => {
  const t0 = Date.now();
  while (!fn()) { if (Date.now() - t0 > ms) throw new Error('timed out'); await new Promise((r) => setTimeout(r, 5)); }
};

// One helper mic frame: 21 ms of 16 kHz s16le mono, a sine at `level` of full scale, as base64.
const frame = (level, ms = 21) => {
  const n = Math.round(16 * ms), b = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i++) b.writeInt16LE(Math.round(Math.sin(i / 3) * level * 32767), i * 2);
  return b.toString('base64');
};
const frames = (level, count) => Array.from({ length: count }, () => frame(level));
const silent = (data) => Buffer.from(data, 'base64').every((x) => x === 0);
// Two seconds of her voice (24 kHz s16le), so it is still playing while the frames go in.
const her = (fill = 1) => ({ serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: Buffer.alloc(96000, fill).toString('base64') } }] } } });

const setup = async () => {
  const t = fakeTransport();
  const uis = [];
  let clock = 1000;
  const call = createLiveCall({
    makeBrain: async (emit) => createLiveBrain({ emit, connect: t.connect, key: 'k', tools: [], system: () => 'You are Jarvis.' }),
    ui: (m) => uis.push(m), send: () => {}, ask: async () => null, toClassic: () => {},
    echoGate: true, cutIn: ECHO.cutIn, now: () => clock,
  });
  await call.toggle();
  await until(() => t.calls.length === 1);
  const s = t.calls[0];
  const mic = () => s.sent.filter((x) => x.realtime?.audio).map((x) => x.realtime.audio.data);
  const speech = () => uis.filter((m) => m.kind === 'speech');
  const tick = (ms) => { clock += ms; };
  return { s, call, mic, speech, tick };
};

{ // Before she says anything, the mic goes through as it is.
  const { call, mic } = await setup();
  const f = frame(0.2);
  call.pcm(f);
  assert.deepEqual(mic(), [f]);
  call.hangUp();
}

{ // While she plays, her echo goes to Gemini as silence and never stops her, even a loud echo.
  const { s, call, mic, speech } = await setup();
  s.server(her());
  for (const f of frames(0.08, 70)) call.pcm(f); // ~1.5 s of loud echo (rms ~0.057, over cutIn.rms)
  assert.ok(mic().length === 70 && mic().every(silent), 'Gemini hears silence, not her echo');
  assert.ok(!speech().some((m) => m.stop), 'her own echo does not cut her off');
  call.hangUp();
}

{ // Him clearly talking over her stops her, and what he said just before goes in as it is.
  const { s, call, mic, speech } = await setup();
  s.server(her());
  for (const f of frames(0.02, 60)) call.pcm(f); // learns a quiet echo
  const before = mic().length;
  const loud = frames(0.4, 12); // 252 ms of him, well over the echo
  for (const f of loud) call.pcm(f);
  assert.deepEqual(speech().at(-1), { kind: 'speech', stop: true }, 'she stops before Gemini says interrupted');
  const after = mic().slice(before);
  assert.ok(after.some((d) => !silent(d)), 'his words reach Gemini');
  assert.ok(after.filter((d) => !silent(d)).length >= 10, 'from just before the cut-in too');
  const n = speech().length;
  s.server(her(2)); // the rest of the reply he cut: dropped
  assert.equal(speech().length, n);
  const f = frame(0.01);
  call.pcm(f); // and the mic goes through again
  assert.equal(mic().at(-1), f);
  call.hangUp();
}

{ // Once her voice has played out (plus the tail), the mic goes through as it is again.
  const { s, call, mic, tick } = await setup();
  s.server(her());
  s.server({ serverContent: { turnComplete: true } });
  for (const f of frames(0.02, 5)) call.pcm(f);
  assert.ok(mic().every(silent), 'still playing: silence');
  tick(2000 + ECHO.tailMs + 50);
  const f = frame(0.02);
  call.pcm(f);
  assert.equal(mic().at(-1), f);
  call.hangUp();
}

console.log('live echo gate tests passed');
