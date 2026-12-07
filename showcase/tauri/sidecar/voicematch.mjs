// Voice match: Jarvis learns its owner's voice from spoken samples (as Siri's and Bixby's voice setup do), so in a
// Live call on speakers only he can cut her off: not her own voice coming back through the mic, and not someone else
// in the room. The model (CAM++ from 3D-Speaker, trained on VoxCeleb, Apache-2.0; the ONNX export from sherpa-onnx,
// about 30 MB) runs in the Windows voice helper (voice-win/src/voiceprint.rs). This side downloads it, runs the guided
// recording (press Record, read a line out, ten times), keeps the samples (voiceprint.json in the data folder, on this
// PC only), and sends the helper their average, which it scores the call's mic against (livecall.mjs, ECHO.meMin).
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { downloadModel, isReady, modelDir } from './voicemodel.mjs';

export const SPEAKER_MODEL = {
  id: 'campplus-en-voxceleb',
  base: 'https://github.com/k2-fsa/sherpa-onnx/releases/download/speaker-recongition-models/',
  files: [{ name: '3dspeaker_speech_campplus_sv_en_voxceleb_16k.onnx', size: 29596979, sha256: '98daf9bcf1c8abf3db374fec4c27a5eda7c58705bb3f180d057b085a72a88bb5' }],
};

// first: samples in a run unless he asks for a number; keep: the newest kept; needed: how many before it switches on.
export const SAMPLES = { first: 10, most: 20, keep: 60, needed: 3 };
// A sample unlike the others (someone else, the TV, a cough) is left out. Checked on this model: the same voice scores
// about 0.8 to 0.9 against its own samples, other voices under 0.35.
export const ODD_ONE = 0.45;

// Lines to read out: varied sounds, a few seconds each, said in his normal voice.
export const PHRASES = [
  'The quick brown fox jumps over the lazy dog near the river bank.',
  'Remind me to check my messages after lunch tomorrow.',
  "I'd like a large pizza with mushrooms, peppers and extra cheese.",
  'Open my browser and find the weather for this weekend.',
  'Seven bright yellow birds sat quietly on the garden fence.',
  'Could you play some music while I finish this project?',
  'My favourite games have huge worlds full of hidden secrets.',
  'Turn the lights down a little and start a focus timer.',
  'She sells sea shells by the sea shore every summer.',
  "Jarvis, what's on my list for today?",
  'The old castle stood on a hill above the misty valley.',
  'Please save this file to my desktop before you close it.',
  'Thunder rolled across the sky as the heavy rain began.',
  'How long would it take to drive from here to the airport?',
  "I usually build my models late at night when it's quiet.",
  'Every morning I make a cup of coffee and check the news.',
  'Can you explain how a car engine actually works?',
  'The red team captured the flag just before the timer ran out.',
  "Send a quick message to say I'll be ten minutes late.",
  'Numbers like forty two, nineteen and three hundred are easy to say.',
];

export const unit = (v) => { const n = Math.hypot(...v) || 1; return v.map((x) => x / n); };
export const cosine = (a, b) => a.reduce((s, x, i) => s + x * (b[i] ?? 0), 0);
/** The voiceprint: the average direction of the samples (each made unit length first). */
export function average(prints) {
  if (!prints.length) return null;
  const sum = new Array(prints[0].length).fill(0);
  for (const p of prints) unit(p).forEach((x, i) => { sum[i] += x; });
  return unit(sum);
}

const PROBLEMS = {
  nothing_heard: "I didn't hear anything that time.",
  busy: "The mic was busy, so that one didn't record.",
  permission: "Windows isn't letting me use the microphone.",
  failed: 'The microphone stopped.',
  unreadable: 'That one was too short to read.',
  odd: "That one didn't sound like your other samples (another voice or some noise?), so I left it out.",
  timeout: "That recording didn't come back.",
};
export const problemText = (code) => PROBLEMS[code] ?? "That one didn't record.";

/**
 * send: a message to the shell (it goes on to the voice helper); ask: the overlay's question bubble (choices: the first
 * one answers 'yes', the others null). quiet(): Jarvis isn't saying anything (a sample must never record her voice).
 * busyWith(): why a recording can't start now (a Live call has the mic), or null.
 */
export function createVoiceMatch({ send, ask, file, log = () => {}, download = downloadModel, ready = isReady, dir = () => modelDir(SPEAKER_MODEL),
  quiet = () => true, busyWith = () => null, wait = (ms) => new Promise((r) => setTimeout(r, ms)), now = () => new Date().toISOString() }) {
  let data = load(), learning = false, finished = Promise.resolve();
  const waiters = new Set();

  function load() {
    try {
      const d = JSON.parse(readFileSync(file, 'utf8'));
      if (d?.model === SPEAKER_MODEL.id && Array.isArray(d.samples)) return d;
    } catch { /* none yet */ }
    return { model: SPEAKER_MODEL.id, samples: [] };
  }
  const save = () => { try { writeFileSync(file, JSON.stringify(data)); } catch (e) { log('save failed', e?.message); } };
  const prints = () => data.samples.map((s) => s.print);
  const modelFile = () => path.join(dir(), SPEAKER_MODEL.files[0].name);
  const isOn = () => data.samples.length >= SAMPLES.needed;

  // Sends op to the helper and waits for its answer of that type (accept picks which), or null after ms.
  function helper(op, extra, type, ms, accept = () => true) {
    return new Promise((resolve) => {
      const w = { type, accept, resolve: (m) => { clearTimeout(timer); resolve(m); } };
      const timer = setTimeout(() => { if (waiters.delete(w)) resolve(null); }, ms);
      waiters.add(w);
      send({ type: 'voice_match', op, ...extra });
    });
  }
  function onHelper(m) {
    for (const w of [...waiters]) if (w.type === m.type && w.accept(m)) { waiters.delete(w); w.resolve(m); }
  }

  /** A started (or restarted) helper gets the model and the voiceprint, or is told voice match is off. */
  function sync() {
    if (isOn() && ready(dir(), SPEAKER_MODEL)) {
      send({ type: 'voice_match', op: 'model', path: modelFile() });
      send({ type: 'voice_match', op: 'print', print: average(prints()) });
    } else send({ type: 'voice_match', op: 'print', print: null });
  }

  function status() {
    const n = data.samples.length;
    if (!n) return 'No voice samples yet, so voice match is off. learn records them.';
    const s = `${n} voice sample${n === 1 ? '' : 's'} kept`;
    return isOn() ? `${s}. Voice match is on: in Live calls only their voice cuts you off.` : `${s}. Voice match turns on at ${SAMPLES.needed}.`;
  }

  function forget() {
    if (learning) return 'Voice samples are being recorded right now: try again once that is finished.';
    data = { model: SPEAKER_MODEL.id, samples: [] };
    save();
    sync();
    return 'Deleted every voice sample: voice match is off.';
  }

  function learn(count) {
    if (learning) return 'Already recording voice samples: the steps are on screen.';
    const why = busyWith();
    if (why) return why;
    const n = Math.max(1, Math.min(SAMPLES.most, Math.round(Number(count) || SAMPLES.first)));
    const had = data.samples.length;
    learning = true;
    finished = run(n).catch((e) => log('failed', e?.message)).finally(() => { learning = false; });
    return `Started ${n} voice samples${had ? `, on top of the ${had} already kept` : ''}${ready(dir(), SPEAKER_MODEL) ? '' : ' (first the 30 MB voice match model downloads)'}. `
      + 'Each one shows on screen: they press Record, then read the line out. It says on screen when it is done.';
  }

  async function run(n) {
    if (!ready(dir(), SPEAKER_MODEL)) {
      try { await download(dir(), { model: SPEAKER_MODEL }); } catch (e) {
        await ask({ placeholder: `I couldn't download the voice match model (${e?.code ?? 'network'}). Ask me again in a bit.`, choices: ['OK'] });
        return;
      }
    }
    const loaded = await helper('model', { path: modelFile() }, 'voice_match', 60_000);
    if (!loaded?.ready) {
      await ask({ placeholder: `The voice match model didn't load${loaded?.error ? ` (${String(loaded.error).slice(0, 120)})` : ''}.`, choices: ['OK'] });
      return;
    }
    let got = 0, tries = 0, note = '';
    while (got < n && tries < n + 6) {
      const phrase = PHRASES[(data.samples.length + tries) % PHRASES.length];
      tries++;
      const go = await ask({ placeholder: `${note ? `${note} ` : ''}Voice sample ${got + 1} of ${n}: press Record, then read this out in your normal voice. "${phrase}"`, choices: ['Record', 'Stop'] });
      note = '';
      if (go !== 'yes') break;
      for (let i = 0; i < 100 && !quiet(); i++) await wait(200); // never record her own voice
      const listening = new AbortController();
      ask({ placeholder: `Listening. Read it out now: "${phrase}"`, choices: ['Stop'] }, listening.signal)
        .then((v) => { if (v === 'yes') send({ type: 'voice_match', op: 'cancel' }); });
      const s = await helper('sample', {}, 'voice_sample', 25_000, (m) => !!(m.print || m.error));
      listening.abort();
      if (!s) { send({ type: 'voice_match', op: 'cancel' }); note = problemText('timeout'); continue; }
      if (s.error === 'cancelled') break;
      if (s.error) { note = problemText(s.error); if (s.error === 'permission') break; continue; }
      if (data.samples.length >= SAMPLES.needed && cosine(unit(s.print), average(prints())) < ODD_ONE) { note = problemText('odd'); continue; }
      data.samples.push({ at: now(), secs: s.secs ?? null, print: s.print });
      data.samples = data.samples.slice(-SAMPLES.keep);
      save();
      got++;
    }
    sync();
    const total = data.samples.length;
    const done = got ? `Got ${got} new sample${got === 1 ? '' : 's'}, ${total} in all.` : 'No new samples.';
    const after = isOn() ? 'Voice match is on: in Live calls, only your voice cuts me off. Ask me to learn your voice again any time to make it surer.'
      : `Voice match needs ${SAMPLES.needed} samples to switch on.`;
    await ask({ placeholder: `${note ? `${note} ` : ''}${done} ${after}`, choices: ['OK'] });
  }

  return { learn, status, forget, sync, onHelper, get learning() { return learning; }, get on() { return isOn(); }, get finished() { return finished; }, get count() { return data.samples.length; } };
}
