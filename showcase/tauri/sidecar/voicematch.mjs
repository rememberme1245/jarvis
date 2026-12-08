// Voice match: Jarvis learns its owner's voice from spoken samples (as Siri's and Bixby's voice setup do), so in a
// Live call on speakers only he can cut her off: not her own voice coming back through the mic, and not someone else
// in the room. The model (CAM++ from 3D-Speaker, trained on VoxCeleb, Apache-2.0; the ONNX export from sherpa-onnx,
// about 30 MB) runs in the Windows voice helper (voice-win/src/voiceprint.rs). This side downloads it, runs the guided
// recording on a card of its own (ink.js, the voice card: the line to read, Record and Stop, ten times), keeps the
// samples (voiceprint.json in the data folder, on this PC only), and sends the helper their average, which it scores
// the call's mic against (livecall.mjs, ECHO.meMin).
//
// Regression (0.2.15): the steps were yes/no prompts in the speech bubble, and the reply that started the recording
// streamed into that same bubble and replaced the prompt, so Record never showed and no sample was ever recorded. The
// card is its own pinned mark: replies, new drawings, other windows, Esc and Clear all leave it up; only its own
// buttons (or its x) answer it.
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
// The wake word, locked to his voice (the Listening page's "Only my voice wakes Jarvis"): the score "Hey Jarvis" and
// what follows it need against his voiceprint, the same bar as a Live call's cut-in (livecall.mjs, ECHO.me.min). The
// settings file's wakeVoiceMin overrides it; the voice helper logs each score (wake_voice) to tune it by.
export const WAKE_MIN = 0.4;
// No click on the card for this long ends the run and closes it, so a card nobody is looking at can't hold the run
// (and the mic's turn) forever. The last card (the result) goes by itself sooner.
export const IDLE_MS = 15 * 60_000;
export const RESULT_MS = 2 * 60_000;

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

// The card's buttons: ink.js sends back the id of the one clicked ('close' for the card's x).
export const BUTTONS = { record: { id: 'record', text: 'Record' }, stop: { id: 'stop', text: 'Stop' }, ok: { id: 'ok', text: 'OK' } };
const { record: RECORD, stop: STOP, ok: OK } = BUTTONS;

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
 * send: a message to the shell (it goes on to the voice helper). show: the overlay's voice card, drawn or updated with
 * { head, phrase, got, of, good, note, status, listening, buttons }, or { close: true }; a click on it comes back
 * through onCard(id). quiet(): Jarvis isn't saying anything (a sample must never record her voice). busyWith(): why a
 * recording can't start now (a Live call has the mic), or null. wakeLock(): { on, min } for the wake word: on lets
 * only his voice wake Jarvis while voice match is on; min is the score it needs (WAKE_MIN when unset).
 */
export function createVoiceMatch({ send, show, file, log = () => {}, download = downloadModel, ready = isReady, dir = () => modelDir(SPEAKER_MODEL),
  quiet = () => true, busyWith = () => null, wait = (ms) => new Promise((r) => setTimeout(r, ms)), now = () => new Date().toISOString(),
  idleMs = IDLE_MS, resultMs = RESULT_MS, wakeLock = () => ({ on: true }) }) {
  let data = load(), learning = false, finished = Promise.resolve();
  let shown = null, clicked = null; // the card as last drawn; who waits for its next click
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

  // The card: draws (or updates) it and resolves with the id of the button clicked ('close' for its x), 'idle' after
  // ms with no click (0: no limit), or null once a newer card has replaced this one.
  function card(state, ms = idleMs) {
    shown = state;
    show(state);
    return new Promise((resolve) => {
      const before = clicked;
      let timer = null;
      const done = (op) => { clearTimeout(timer); if (clicked === done) clicked = null; resolve(op); };
      clicked = done;
      before?.(null);
      if (ms > 0) timer = setTimeout(() => done('idle'), ms);
    });
  }
  function closeCard() {
    const c = clicked;
    shown = null; clicked = null;
    c?.(null);
    show({ close: true });
  }
  /** A click on the voice card (ink.js): the button's id, or 'close' for the card's x. */
  function onCard(op) {
    const id = String(op || 'close');
    log('card', id);
    const c = clicked;
    clicked = null;
    c?.(id);
  }

  /** A started (or restarted) helper gets the model and the voiceprint, or is told voice match is off. */
  function sync() {
    if (isOn() && ready(dir(), SPEAKER_MODEL)) {
      send({ type: 'voice_match', op: 'model', path: modelFile() });
      send({ type: 'voice_match', op: 'print', print: average(prints()) });
    } else send({ type: 'voice_match', op: 'print', print: null });
    wake();
  }

  /** Tells the helper whether only his voice wakes Jarvis: needs voice match on (and the helper his voiceprint). */
  function wake() {
    const w = wakeLock() ?? {};
    const min = Number(w.min);
    send({ type: 'voice_match', op: 'wake', on: isOn() && w.on !== false, min: w.min != null && w.min !== '' && Number.isFinite(min) && min > -1 && min < 1 ? min : WAKE_MIN });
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
    if (learning) {
      if (shown) show(shown); // closed or lost meanwhile: it comes back as it was
      return 'Already recording voice samples: the voice card is on screen.';
    }
    const why = busyWith();
    if (why) return why;
    const n = Math.max(1, Math.min(SAMPLES.most, Math.round(Number(count) || SAMPLES.first)));
    const had = data.samples.length;
    learning = true;
    finished = run(n).catch((e) => { log('failed', e?.message); closeCard(); }).finally(() => { learning = false; });
    return `Started ${n} voice samples${had ? `, on top of the ${had} already kept` : ''}${ready(dir(), SPEAKER_MODEL) ? '' : ' (first the 30 MB voice match model downloads)'}. `
      + 'A voice card is pinned on screen with the line to read and a Record button; your replies never cover it. '
      + 'They press Record on the card and read the line out, once per sample. The card says when it is done.';
  }

  async function run(n) {
    log('run', n);
    // Getting ready: its x (or Stop) ends the run once the model is in.
    let quit = false;
    const prep = (status) => card({ head: 'Getting ready', status, got: 0, of: n, buttons: [STOP] }, 0)
      .then((op) => { if (op === 'stop' || op === 'close') quit = true; });
    if (!ready(dir(), SPEAKER_MODEL)) {
      prep('Downloading the voice match model (about 30 MB).');
      try { await download(dir(), { model: SPEAKER_MODEL }); } catch (e) {
        log('download failed', e?.code ?? e?.message);
        await card({ head: "Couldn't get ready", note: `I couldn't download the voice match model (${e?.code ?? 'network'}).`, status: 'Ask me again in a bit.', buttons: [OK] }, resultMs);
        closeCard();
        return;
      }
    }
    prep('Loading the voice match model.');
    const loaded = await helper('model', { path: modelFile() }, 'voice_match', 60_000);
    if (!loaded?.ready) {
      log('model failed', loaded?.error ?? 'no answer');
      await card({ head: "Couldn't get ready", note: `The voice match model didn't load${loaded?.error ? ` (${String(loaded.error).slice(0, 120)})` : ''}.`, buttons: [OK] }, resultMs);
      closeCard();
      return;
    }
    if (quit) { closeCard(); return; }

    let got = 0, tries = 0, note = '', good = '', closed = false;
    while (got < n && tries < n + 6) {
      const phrase = PHRASES[(data.samples.length + tries) % PHRASES.length];
      tries++;
      const base = { head: `Sample ${got + 1} of ${n}`, phrase, got, of: n };
      const go = await card({ ...base, good, note, status: 'Press Record, then read the line out in your normal voice.', buttons: [RECORD, STOP] });
      note = ''; good = '';
      if (go !== 'record') { closed = go === 'close' || go === 'idle'; break; }
      // Stop (or the x) while it waits or listens: the recording is cancelled and the run ends.
      let stop = null;
      const watch = (p) => p.then((op) => { if (op === 'stop' || op === 'close') { stop = op; send({ type: 'voice_match', op: 'cancel' }); } });
      if (!quiet()) {
        watch(card({ ...base, status: "Waiting for me to finish talking, then I'll listen.", buttons: [STOP] }, 0));
        for (let i = 0; i < 100 && !quiet() && !stop; i++) await wait(200); // never record her own voice
      }
      if (stop) { closed = stop === 'close'; break; }
      watch(card({ ...base, status: 'Listening. Read the line out now.', listening: true, buttons: [STOP] }, 0));
      const s = await helper('sample', {}, 'voice_sample', 25_000, (m) => !!(m.print || m.error));
      if (stop || s?.error === 'cancelled') { closed = stop === 'close'; break; }
      if (!s) { send({ type: 'voice_match', op: 'cancel' }); note = problemText('timeout'); log('sample', 'timeout'); continue; }
      if (s.error) { note = problemText(s.error); log('sample', s.error); if (s.error === 'permission') break; continue; }
      if (data.samples.length >= SAMPLES.needed && cosine(unit(s.print), average(prints())) < ODD_ONE) { note = problemText('odd'); log('sample', 'odd'); continue; }
      data.samples.push({ at: now(), secs: s.secs ?? null, print: s.print });
      data.samples = data.samples.slice(-SAMPLES.keep);
      save();
      got++;
      good = 'Got that one.';
      log('sample', 'kept', data.samples.length);
    }
    sync();
    const total = data.samples.length;
    log('end', got, total);
    // Closed with its x (or left alone): no result card, they've moved on. Jarvis can still tell them (status).
    if (closed) { closeCard(); return; }
    const done = got ? `Got ${got} new sample${got === 1 ? '' : 's'}, ${total} in all.` : 'No new samples.';
    const after = isOn() ? 'Voice match is on: in Live calls, only your voice cuts me off. Ask me to learn your voice again any time to make it surer.'
      : `Voice match needs ${SAMPLES.needed} samples to switch on.`;
    await card({ head: isOn() ? 'Voice match is on' : 'Voice samples', got: Math.min(got, n), of: n, note, status: `${done} ${after}`, buttons: [OK] }, resultMs);
    closeCard();
  }

  return { learn, status, forget, sync, wake, onHelper, onCard, get learning() { return learning; }, get on() { return isOn(); }, get finished() { return finished; }, get count() { return data.samples.length; } };
}
