// Voice match: who is talking. A CAM++ speaker-embedding model (3D-Speaker, trained on VoxCeleb, Apache-2.0; the ONNX
// export from sherpa-onnx, downloaded by the app) turns a stretch of speech into a voiceprint: 512 numbers that point
// the same way for the same person (cosine about 0.8 to 0.9 over a second or more) and not for others (about 0.1 to
// 0.35). The app keeps the owner's samples (voicematch.mjs) and sends their average back; in a Live call the helper
// scores the mic's last second against it now and then (voice_me lines), so only the owner cuts Jarvis off. With the
// wake word locked to him, "Hey Jarvis" and what follows it are checked the same way before it wakes (main.rs, Check).
// Its own thread, like the speech engine: the hotkey loop never waits on it.

use crate::{log, Ev, RATE};
use parakeet_rs::ort;
use std::f64::consts::PI;
use std::path::{Path, PathBuf};
use std::sync::mpsc::{self, Sender};
use std::sync::OnceLock;
use std::thread;
use std::time::Instant;

/// The shortest stretch worth reading: less says too little about a voice.
pub const MIN_AUDIO: usize = RATE as usize * 3 / 4;
// Kaldi-style filterbank, as the model was trained on: 80 mel bins, 25 ms frames every 10 ms.
const BINS: usize = 80;
const FRAME: usize = 400;
const SHIFT: usize = 160;
const NFFT: usize = 512;

pub enum Job {
    /// Load the model (a path already loaded is just confirmed).
    Load(PathBuf),
    /// The owner's voiceprint to score against; None turns scoring off.
    Print(Option<Vec<f32>>),
    /// One enrolment sample: its voiceprint goes back to the app.
    Sample(Vec<f32>),
    /// The call's last moments: how much they sound like the owner.
    Score(Vec<f32>),
    /// The wake phrase (and what came after it) for one take: is it the owner? Always answered, never skipped.
    Check(u64, Vec<f32>),
}

pub enum Out {
    Loaded(Result<(), String>),
    Sample(Result<Vec<f32>, String>),
    Score(f32),
    /// The wake phrase's score for its take, or why there isn't one (no model, no voiceprint, a failed read).
    Check(u64, Result<f32, String>),
}

pub fn spawn(tx: Sender<Ev>) -> (Sender<Job>, thread::JoinHandle<()>) {
    let (jtx, jrx) = mpsc::channel::<Job>();
    let handle = thread::spawn(move || {
        let mut model: Option<(PathBuf, Model)> = None;
        let mut print: Option<Vec<f32>> = None;
        while let Ok(first) = jrx.recv() {
            let mut jobs = vec![first];
            jobs.extend(jrx.try_iter());
            // Only the newest score matters; everything else runs in order.
            let newest = jobs.iter().rposition(|j| matches!(j, Job::Score(_)));
            for (i, job) in jobs.into_iter().enumerate() {
                let out = match job {
                    Job::Load(path) => {
                        if model.as_ref().is_some_and(|(p, _)| *p == path) {
                            Some(Out::Loaded(Ok(())))
                        } else {
                            match Model::load(&path) {
                                Ok(m) => {
                                    model = Some((path, m));
                                    Some(Out::Loaded(Ok(())))
                                }
                                Err(e) => {
                                    log(&format!("voice match: the model failed to load: {e}"));
                                    Some(Out::Loaded(Err(e)))
                                }
                            }
                        }
                    }
                    Job::Print(p) => {
                        print = p.map(|mut v| {
                            normalize(&mut v);
                            v
                        });
                        None
                    }
                    Job::Sample(audio) => Some(Out::Sample(match model.as_mut() {
                        Some((_, m)) => m.embed(&audio),
                        None => Err("the voice match model isn't loaded".into()),
                    })),
                    Job::Score(audio) if Some(i) == newest => match (model.as_mut(), print.as_ref()) {
                        (Some((_, m)), Some(p)) => m.embed(&audio).ok().filter(|e| e.len() == p.len()).map(|e| Out::Score(cosine(&e, p))),
                        _ => None,
                    },
                    Job::Score(_) => None,
                    Job::Check(take, audio) => Some(Out::Check(take, match (model.as_mut(), print.as_ref()) {
                        (Some((_, m)), Some(p)) => m.embed(&audio).and_then(|e| if e.len() == p.len() { Ok(cosine(&e, p)) } else { Err("the voiceprint is from another model".into()) }),
                        (None, _) => Err("the voice match model isn't loaded".into()),
                        (_, None) => Err("no voiceprint".into()),
                    })),
                };
                if let Some(out) = out {
                    if tx.send(Ev::Voiceprint(out)).is_err() {
                        return;
                    }
                }
            }
        }
    });
    (jtx, handle)
}

struct Model {
    session: ort::session::Session,
}

impl Model {
    fn load(path: &Path) -> Result<Model, String> {
        let t0 = Instant::now();
        // The speech engine's environment: a second one in the same process fails to build.
        let env = crate::ort_env()?;
        // Two threads: a second of speech reads in a few tens of milliseconds without crowding the speech engine.
        let config = parakeet_rs::ExecutionConfig::new().with_environment(env).with_intra_threads(2);
        let session = config.build_session(path).map_err(|e| e.to_string())?;
        log(&format!("voice match: model ready in {:.1}s", t0.elapsed().as_secs_f64()));
        Ok(Model { session })
    }

    fn embed(&mut self, audio: &[f32]) -> Result<Vec<f32>, String> {
        if audio.len() < MIN_AUDIO {
            return Err("too short".into());
        }
        let (feats, frames) = fbank(audio);
        let value = ort::value::Value::from_array(([1usize, frames, BINS], feats)).map_err(|e| e.to_string())?;
        let outputs = self.session.run(ort::inputs!("x" => value)).map_err(|e| e.to_string())?;
        let (_, data) = outputs["embedding"].try_extract_tensor::<f32>().map_err(|e| e.to_string())?;
        let mut e = data.to_vec();
        normalize(&mut e);
        Ok(e)
    }
}

pub fn normalize(v: &mut [f32]) {
    let n = v.iter().map(|x| x * x).sum::<f32>().sqrt();
    if n > 0.0 {
        v.iter_mut().for_each(|x| *x /= n);
    }
}

/// Of two unit vectors: 1 is the same direction.
pub fn cosine(a: &[f32], b: &[f32]) -> f32 {
    a.iter().zip(b).map(|(x, y)| x * y).sum()
}

pub fn rms(x: &[f32]) -> f32 {
    if x.is_empty() {
        return 0.0;
    }
    (x.iter().map(|s| s * s).sum::<f32>() / x.len() as f32).sqrt()
}

/// The part of a stretch with a voice in it: the quiet before and after is cut (a tenth of a second is kept each side),
/// but never to less than MIN_AUDIO when there's that much. All of it when nothing in it reaches `loud`.
pub fn voiced(x: &[f32], loud: f32) -> &[f32] {
    const STEP: usize = RATE as usize / 50;
    const PAD: usize = RATE as usize / 10;
    let frames = x.len() / STEP;
    let is_loud = |f: usize| rms(&x[f * STEP..(f + 1) * STEP]) >= loud;
    let (Some(first), Some(last)) = ((0..frames).find(|&f| is_loud(f)), (0..frames).rev().find(|&f| is_loud(f))) else {
        return x;
    };
    let mut start = (first * STEP).saturating_sub(PAD);
    let mut end = ((last + 1) * STEP + PAD).min(x.len());
    if end - start < MIN_AUDIO {
        end = (start + MIN_AUDIO).min(x.len());
        start = end.saturating_sub(MIN_AUDIO);
    }
    &x[start..end]
}

fn mel(f: f64) -> f64 {
    1127.0 * (1.0 + f / 700.0).ln()
}

/// Kaldi's fbank (no dither, snip edges, Povey window, 0.97 pre-emphasis, 20 Hz to Nyquist), then each bin's mean
/// over the stretch taken off. Returns frames x 80 values, row by row, and the frame count.
pub fn fbank(x: &[f32]) -> (Vec<f32>, usize) {
    static TABLES: OnceLock<(Vec<f64>, Vec<Vec<f64>>)> = OnceLock::new();
    let (window, banks) = TABLES.get_or_init(|| {
        let window = (0..FRAME).map(|i| (0.5 - 0.5 * (2.0 * PI * i as f64 / (FRAME - 1) as f64).cos()).powf(0.85)).collect();
        let (lo, hi) = (mel(20.0), mel(RATE as f64 / 2.0));
        let d = (hi - lo) / (BINS + 1) as f64;
        let banks = (0..BINS)
            .map(|b| {
                let (l, c, r) = (lo + b as f64 * d, lo + (b + 1) as f64 * d, lo + (b + 2) as f64 * d);
                (0..=NFFT / 2)
                    .map(|i| {
                        if i == NFFT / 2 {
                            return 0.0;
                        }
                        let m = mel(i as f64 * RATE as f64 / NFFT as f64);
                        if m <= l || m >= r {
                            0.0
                        } else if m <= c {
                            (m - l) / (c - l)
                        } else {
                            (r - m) / (r - c)
                        }
                    })
                    .collect()
            })
            .collect();
        (window, banks)
    });
    let frames = if x.len() < FRAME { 0 } else { 1 + (x.len() - FRAME) / SHIFT };
    let mut out = vec![0f32; frames * BINS];
    let (mut re, mut im, mut power) = (vec![0f64; NFFT], vec![0f64; NFFT], vec![0f64; NFFT / 2 + 1]);
    for f in 0..frames {
        let frame = &x[f * SHIFT..f * SHIFT + FRAME];
        let mean = frame.iter().map(|&s| s as f64 * 32768.0).sum::<f64>() / FRAME as f64;
        re.iter_mut().for_each(|v| *v = 0.0);
        im.iter_mut().for_each(|v| *v = 0.0);
        for (r, &s) in re.iter_mut().zip(frame) {
            *r = s as f64 * 32768.0 - mean;
        }
        for i in (1..FRAME).rev() {
            re[i] -= 0.97 * re[i - 1];
        }
        re[0] -= 0.97 * re[0];
        for (r, w) in re.iter_mut().zip(window) {
            *r *= w;
        }
        fft(&mut re, &mut im);
        for (p, (r, i)) in power.iter_mut().zip(re.iter().zip(&im)) {
            *p = r * r + i * i;
        }
        for (b, bank) in banks.iter().enumerate() {
            let e: f64 = bank.iter().zip(&power).map(|(w, p)| w * p).sum();
            out[f * BINS + b] = e.max(f32::EPSILON as f64).ln() as f32;
        }
    }
    if frames > 0 {
        for b in 0..BINS {
            let m = (0..frames).map(|f| out[f * BINS + b]).sum::<f32>() / frames as f32;
            for f in 0..frames {
                out[f * BINS + b] -= m;
            }
        }
    }
    (out, frames)
}

/// In-place radix-2 FFT (the length is a power of two).
fn fft(re: &mut [f64], im: &mut [f64]) {
    let n = re.len();
    let mut j = 0;
    for i in 1..n {
        let mut bit = n >> 1;
        while j & bit != 0 {
            j ^= bit;
            bit >>= 1;
        }
        j ^= bit;
        if i < j {
            re.swap(i, j);
            im.swap(i, j);
        }
    }
    let mut len = 2;
    while len <= n {
        let ang = -2.0 * PI / len as f64;
        let (wr, wi) = (ang.cos(), ang.sin());
        for start in (0..n).step_by(len) {
            let (mut cr, mut ci) = (1.0f64, 0.0f64);
            for k in 0..len / 2 {
                let (a, b) = (start + k, start + k + len / 2);
                let tr = re[b] * cr - im[b] * ci;
                let ti = re[b] * ci + im[b] * cr;
                re[b] = re[a] - tr;
                im[b] = im[a] - ti;
                re[a] += tr;
                im[a] += ti;
                let nr = cr * wr - ci * wi;
                ci = cr * wi + ci * wr;
                cr = nr;
            }
        }
        len <<= 1;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fft_of_an_impulse_is_flat_and_of_a_tone_is_one_bin() {
        let (mut re, mut im) = (vec![0.0; 8], vec![0.0; 8]);
        re[0] = 1.0;
        fft(&mut re, &mut im);
        assert!(re.iter().all(|v| (v - 1.0).abs() < 1e-12) && im.iter().all(|v| v.abs() < 1e-12));
        let mut re: Vec<f64> = (0..16).map(|i| (2.0 * PI * 3.0 * i as f64 / 16.0).cos()).collect();
        let mut im = vec![0.0; 16];
        fft(&mut re, &mut im);
        let mags: Vec<f64> = re.iter().zip(&im).map(|(r, i)| (r * r + i * i).sqrt()).collect();
        assert!((mags[3] - 8.0).abs() < 1e-9 && (mags[13] - 8.0).abs() < 1e-9);
        assert!(mags.iter().enumerate().all(|(k, m)| k == 3 || k == 13 || *m < 1e-9));
    }

    // The same numbers as the JavaScript prototype the model was checked with (tools/ortjs/parity.mjs).
    #[test]
    fn fbank_matches_the_checked_prototype() {
        let x: Vec<f32> = (0..4000).map(|i| (0.3 * (i as f64 * 0.05).sin() + 0.1 * (i as f64 * 0.31).sin() + 0.02 * (i as f64 * 1.7).sin()) as f32).collect();
        let (feats, frames) = fbank(&x);
        assert_eq!(frames, 23);
        for (f, b, want) in [(0, 0, -0.36204), (0, 40, 0.16234), (10, 79, 0.06348), (22, 20, 0.01254), (5, 5, -0.00048)] {
            let got = feats[f * BINS + b];
            assert!((got - want).abs() < 2e-3, "({f}, {b}): {got} vs {want}");
        }
        for b in 0..BINS {
            let m: f32 = (0..frames).map(|f| feats[f * BINS + b]).sum::<f32>() / frames as f32;
            assert!(m.abs() < 1e-4, "bin {b} keeps a mean of {m}");
        }
    }

    #[test]
    fn too_little_audio_makes_no_frames() {
        assert_eq!(fbank(&[0.1; 399]).1, 0);
        assert_eq!(fbank(&[0.1; 400]).1, 1);
    }

    #[test]
    fn cosine_of_unit_vectors() {
        let mut a = vec![3.0, 4.0];
        normalize(&mut a);
        assert!((cosine(&a, &a) - 1.0).abs() < 1e-6);
        let mut b = vec![-4.0, 3.0];
        normalize(&mut b);
        assert!(cosine(&a, &b).abs() < 1e-6);
        assert_eq!(rms(&[]), 0.0);
        assert!((rms(&[0.5, -0.5]) - 0.5).abs() < 1e-6);
    }

    #[test]
    fn voiced_cuts_the_quiet_around_a_voice() {
        let quiet = vec![0.0f32; RATE as usize];
        let x: Vec<f32> = [quiet.clone(), vec![0.1; RATE as usize], quiet.clone()].concat();
        assert_eq!(voiced(&x, 0.01).len(), RATE as usize + 2 * (RATE as usize / 10));
        let short: Vec<f32> = [quiet.clone(), vec![0.1; RATE as usize / 5], quiet.clone()].concat();
        assert_eq!(voiced(&short, 0.01).len(), MIN_AUDIO, "a short word keeps enough around it to be read");
        assert_eq!(voiced(&quiet, 0.01).len(), quiet.len(), "nothing loud: all of it");
        assert!(voiced(&[], 0.01).is_empty());
    }

    #[test]
    fn a_sample_with_no_model_says_so() {
        let (tx, rx) = mpsc::channel();
        let (jobs, _thread) = spawn(tx);
        jobs.send(Job::Sample(vec![0.1; MIN_AUDIO])).unwrap();
        match rx.recv_timeout(std::time::Duration::from_secs(5)).expect("an answer") {
            Ev::Voiceprint(Out::Sample(Err(e))) => assert!(e.contains("isn't loaded")),
            _ => panic!("expected a failed sample"),
        }
        jobs.send(Job::Score(vec![0.1; MIN_AUDIO])).unwrap();
        assert!(rx.recv_timeout(std::time::Duration::from_millis(300)).is_err(), "no score without a model and a print");
        // The wake phrase's check always answers, so the wake word can fall back to waking as before.
        jobs.send(Job::Check(7, vec![0.1; MIN_AUDIO])).unwrap();
        match rx.recv_timeout(std::time::Duration::from_secs(5)).expect("an answer") {
            Ev::Voiceprint(Out::Check(7, Err(e))) => assert!(e.contains("isn't loaded")),
            _ => panic!("expected a failed check"),
        }
    }
}
