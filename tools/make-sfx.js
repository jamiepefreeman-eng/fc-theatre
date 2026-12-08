#!/usr/bin/env node
// Builds Theatre Control's built-in sound effects library.
// Every sound is synthesized here from scratch (no recordings, no licences to worry about),
// written as 44.1 kHz mono WAV files into assets/sfx/, with assets/sfx/index.json listing them.
// Runs automatically before `npm start` and in the installer build. Deterministic: same output every run.
'use strict';
const fs = require('fs');
const path = require('path');

const VERSION = 5; // bump to force a rebuild when sounds change
const OUT = path.join(__dirname, '..', 'assets', 'sfx');
const SR = 44100;
const TAU = Math.PI * 2;

// ───────────────────────── building blocks ─────────────────────────
let seed = 1;
const rnd = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296);
const rr = (a, b) => a + (b - a) * rnd();
const N = (sec) => Math.max(1, Math.round(sec * SR));
const buf = (sec) => new Float32Array(N(sec));

function white(sec) {
  const x = buf(sec);
  for (let i = 0; i < x.length; i++) x[i] = rnd() * 2 - 1;
  return x;
}
function pink(sec) {
  const x = buf(sec);
  let b0 = 0, b1 = 0, b2 = 0, b3 = 0, b4 = 0, b5 = 0, b6 = 0;
  for (let i = 0; i < x.length; i++) {
    const w = rnd() * 2 - 1;
    b0 = 0.99886 * b0 + w * 0.0555179;
    b1 = 0.99332 * b1 + w * 0.0750759;
    b2 = 0.969 * b2 + w * 0.153852;
    b3 = 0.8665 * b3 + w * 0.3104856;
    b4 = 0.55 * b4 + w * 0.5329522;
    b5 = -0.7616 * b5 - w * 0.016898;
    x[i] = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + w * 0.5362) * 0.11;
    b6 = w * 0.115926;
  }
  return x;
}
function brown(sec) {
  const x = buf(sec);
  let v = 0;
  for (let i = 0; i < x.length; i++) {
    v = (v + 0.02 * (rnd() * 2 - 1)) * 0.998;
    x[i] = v * 3.5;
  }
  return x;
}

// RBJ biquad (fixed)
function biquad(x, type, f, q = 0.707, db = 0) {
  const w = (TAU * Math.min(f, SR * 0.45)) / SR, cw = Math.cos(w), sw = Math.sin(w), a = sw / (2 * q);
  const A = Math.pow(10, db / 40);
  let b0, b1, b2, a0, a1, a2;
  if (type === 'lp') [b0, b1, b2, a0, a1, a2] = [(1 - cw) / 2, 1 - cw, (1 - cw) / 2, 1 + a, -2 * cw, 1 - a];
  else if (type === 'hp') [b0, b1, b2, a0, a1, a2] = [(1 + cw) / 2, -(1 + cw), (1 + cw) / 2, 1 + a, -2 * cw, 1 - a];
  else if (type === 'bp') [b0, b1, b2, a0, a1, a2] = [a, 0, -a, 1 + a, -2 * cw, 1 - a];
  else if (type === 'peak') [b0, b1, b2, a0, a1, a2] = [1 + a * A, -2 * cw, 1 - a * A, 1 + a / A, -2 * cw, 1 - a / A];
  const y = new Float32Array(x.length);
  let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
  for (let i = 0; i < x.length; i++) {
    const v = (b0 * x[i] + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2) / a0;
    x2 = x1; x1 = x[i]; y2 = y1; y1 = v; y[i] = v;
  }
  return y;
}
const lp = (x, f, q) => biquad(x, 'lp', f, q);
const hp = (x, f, q) => biquad(x, 'hp', f, q);
const bp = (x, f, q) => biquad(x, 'bp', f, q);

// State-variable filter with a cutoff that changes over time: fFn(t) → Hz
function svf(x, fFn, q = 1, mode = 'bp') {
  const y = new Float32Array(x.length);
  let low = 0, band = 0;
  const damp = 1 / q;
  for (let i = 0; i < x.length; i++) {
    const f = 2 * Math.sin((Math.PI * Math.min(fFn(i / SR), SR / 6)) / SR);
    const high = x[i] - low - damp * band;
    band += f * high;
    low += f * band;
    y[i] = mode === 'lp' ? low : mode === 'hp' ? high : band;
  }
  return y;
}

// multiply by an envelope function of time (seconds)
function shape(x, fn) {
  for (let i = 0; i < x.length; i++) x[i] *= fn(i / SR);
  return x;
}
const expDecay = (tau) => (t) => Math.exp(-t / tau);
const attDec = (att, tau) => (t) => (t < att ? t / att : Math.exp(-(t - att) / tau));
// piecewise-linear envelope [[t, v], …]
const pts = (p) => (t) => {
  if (t <= p[0][0]) return p[0][1];
  for (let i = 1; i < p.length; i++) if (t <= p[i][0]) return p[i - 1][1] + ((p[i][1] - p[i - 1][1]) * (t - p[i - 1][0])) / (p[i][0] - p[i - 1][0]);
  return p[p.length - 1][1];
};

// sum of decaying sine partials: [[ratio, amp, decaySec], …]
function partials(f0, list, sec, { att = 0.001, detune = 0 } = {}) {
  const x = buf(sec);
  for (const [r, a, tau] of list) {
    const f = f0 * r * (1 + detune * rr(-1, 1));
    const ph = rnd() * TAU;
    for (let i = 0; i < x.length; i++) {
      const t = i / SR;
      x[i] += a * Math.sin(TAU * f * t + ph) * Math.exp(-t / tau) * (t < att ? t / att : 1);
    }
  }
  return fadeEnds(x, 0, 0.04);
}
// oscillator with frequency function; type sine|saw|square|tri
function osc(sec, fFn, type = 'sine') {
  const x = buf(sec);
  let ph = 0;
  for (let i = 0; i < x.length; i++) {
    const f = fFn(i / SR);
    ph += f / SR;
    ph -= Math.floor(ph);
    if (type === 'sine') x[i] = Math.sin(TAU * ph);
    else if (type === 'saw') {
      // band-limited-ish: soften with a few harmonics
      let s = 0;
      const nh = Math.max(1, Math.min(30, Math.floor(SR / 2.5 / Math.max(f, 1))));
      for (let k = 1; k <= nh; k++) s += Math.sin(TAU * ph * k) / k;
      x[i] = s * 0.6;
    } else if (type === 'square') {
      let s = 0;
      const nh = Math.max(1, Math.min(30, Math.floor(SR / 2.5 / Math.max(f, 1))));
      for (let k = 1; k <= nh; k += 2) s += Math.sin(TAU * ph * k) / k;
      x[i] = s * 0.9;
    } else x[i] = 1 - 4 * Math.abs(ph - 0.5);
  }
  return x;
}

function mixInto(dst, src, at = 0, g = 1) {
  const o = Math.round(at * SR);
  for (let i = 0; i < src.length && o + i < dst.length; i++) if (o + i >= 0) dst[o + i] += src[i] * g;
  return dst;
}
const scale = (x, g) => (x.forEach((v, i) => (x[i] = v * g)), x);
const add = (...xs) => {
  const L = Math.max(...xs.map((x) => x.length));
  const y = new Float32Array(L);
  for (const x of xs) mixInto(y, x);
  return y;
};
const pad = (x, sec) => {
  const y = buf(x.length / SR + sec);
  y.set(x);
  return y;
};

// Schroeder-style reverb. size 0..1, decay in seconds (RT60-ish), wet 0..1
function reverb(x, { decay = 1.2, wet = 0.25, damp = 5000, pre = 0.01, tail = true } = {}) {
  const extra = tail ? decay * 1.1 : 0;
  const L = x.length + N(extra);
  const dry = new Float32Array(L);
  dry.set(x);
  const combs = [1557, 1617, 1491, 1422, 1277, 1356].map((d) => Math.round(d * 1.15));
  const wetBuf = new Float32Array(L);
  const preN = N(pre);
  for (const d of combs) {
    const g = Math.pow(10, (-3 * d) / SR / decay);
    const line = new Float32Array(d);
    let p = 0, lpState = 0;
    const dc = Math.exp((-TAU * damp) / SR);
    for (let i = 0; i < L; i++) {
      const inp = i - preN >= 0 ? dry[i - preN] : 0;
      const out = line[p];
      lpState = out * (1 - dc) + lpState * dc;
      line[p] = inp + lpState * g;
      p = (p + 1) % d;
      wetBuf[i] += out / combs.length;
    }
  }
  let y = wetBuf;
  for (const d of [225, 556, 441]) {
    const line = new Float32Array(d);
    let p = 0;
    const z = new Float32Array(L);
    for (let i = 0; i < L; i++) {
      const b = line[p];
      const v = y[i] + b * 0.5;
      line[p] = v;
      z[i] = b - v * 0.5;
      p = (p + 1) % d;
    }
    y = z;
  }
  const outB = new Float32Array(L);
  for (let i = 0; i < L; i++) outB[i] = dry[i] * (1 - wet * 0.5) + y[i] * wet * 3;
  return outB;
}

function normalize(x, peakDb = -1) {
  let m = 0;
  for (const v of x) m = Math.max(m, Math.abs(v));
  if (m > 0) scale(x, Math.pow(10, peakDb / 20) / m);
  return x;
}
// RMS-ish loudness normalize for steady beds (loops), then cap the peak
function loudness(x, rmsDb = -20, peakDb = -1) {
  let s = 0;
  for (const v of x) s += v * v;
  const rms = Math.sqrt(s / x.length) || 1e-9;
  scale(x, Math.pow(10, rmsDb / 20) / rms);
  let m = 0;
  for (const v of x) m = Math.max(m, Math.abs(v));
  if (m > Math.pow(10, peakDb / 20)) {
    // soft limit the peaks rather than turning the whole thing down
    const k = Math.pow(10, peakDb / 20);
    for (let i = 0; i < x.length; i++) x[i] = k * Math.tanh(x[i] / k);
  }
  return x;
}
function fadeEnds(x, inS = 0.002, outS = 0.02) {
  const a = N(inS), b = N(outS);
  for (let i = 0; i < a && i < x.length; i++) x[i] *= i / a;
  for (let i = 0; i < b && i < x.length; i++) x[x.length - 1 - i] *= i / b;
  return x;
}
function trimTail(x, thrDb = -70) {
  const thr = Math.pow(10, thrDb / 20);
  let end = x.length;
  while (end > 1 && Math.abs(x[end - 1]) < thr) end--;
  return x.subarray(0, Math.min(x.length, end + N(0.05)));
}
// Seamless loop for repeating events (tolls, rings): whatever rings past the loop
// length is wrapped around onto the start, as if the previous pass were still decaying
function wrapLoop(x, sec) {
  const L = N(sec);
  const y = new Float32Array(L);
  for (let i = 0; i < x.length; i++) y[i % L] += x[i];
  return y;
}
// Make a seamless loop: the last `xf` seconds are crossfaded (equal power) into the start
function makeLoop(x, xf = 1) {
  const n = N(xf);
  const L = x.length - n;
  const y = new Float32Array(L);
  y.set(x.subarray(0, L));
  for (let i = 0; i < n; i++) {
    const t = i / n;
    y[i] = x[i] * Math.sin((t * Math.PI) / 2) + x[L + i] * Math.cos((t * Math.PI) / 2);
  }
  return y;
}

// ───────────────────────── sound recipes ─────────────────────────
// short knock / thud on wood
function knock(dur = 0.25, body = 1) {
  const exc = shape(white(0.012), expDecay(0.002));
  let x = pad(exc, dur);
  x = add(
    scale(bp(x, 170 * body, 6), 3),
    scale(bp(x, 410 * body, 8), 2),
    scale(bp(x, 950 * body, 6), 0.8),
    scale(lp(x, 2500), 0.3)
  );
  return shape(x, expDecay(0.05));
}
function clickAt(freq = 3000, q = 4, tau = 0.004) {
  return shape(bp(pad(shape(white(0.004), expDecay(0.0008)), 0.05), freq, q), expDecay(tau));
}
// struck bar / tube bell
const chime = (f, sec, tau = 0.9) => partials(f, [[1, 1, tau], [2.756, 0.45, tau * 0.45], [5.404, 0.25, tau * 0.25], [8.933, 0.1, tau * 0.12]], Math.max(sec || 0, tau * 6), { att: 0.002 });
// church-type bell (hum, prime, tierce, quint, nominal…)
const bigBell = (f, sec, tau = 3) =>
  partials(f, [[0.5, 0.5, tau * 1.6], [1, 0.8, tau], [1.19, 0.5, tau * 0.7], [1.5, 0.35, tau * 0.6], [2, 0.6, tau * 0.5], [2.52, 0.25, tau * 0.35], [2.66, 0.2, tau * 0.3], [3.01, 0.15, tau * 0.25], [4.1, 0.08, tau * 0.18]], Math.max(sec || 0, tau * 9), { att: 0.003 });
// small bright bell
const smallBell = (f, sec, tau = 0.6) => partials(f, [[1, 1, tau], [2.32, 0.5, tau * 0.6], [4.25, 0.3, tau * 0.35], [6.63, 0.15, tau * 0.2]], Math.max(sec || 0, tau * 6), { att: 0.001 });
// hammer-driven bell (alarm clock, phone, school bell): bell partials re-struck at rate Hz
function ringer(sec, rate, f, list, decay = 0.08) {
  const x = buf(sec);
  const hits = Math.floor(sec * rate);
  for (let h = 0; h < hits; h++) {
    const t0 = h / rate + rr(-0.002, 0.002);
    const g = 0.75 + 0.25 * rnd();
    mixInto(x, partials(f, list.map(([r, a]) => [r, a, decay]), 0.4, { att: 0.0005 }), t0, g);
  }
  return x;
}
function brass(sec, fFn, bright = 1800) {
  let x = add(osc(sec, fFn, 'saw'), scale(osc(sec, (t) => fFn(t) * 1.003, 'saw'), 0.7));
  return svf(x, () => bright, 1.2, 'lp');
}
function noiseBurst(sec, tau, f1, f2) {
  let x = shape(white(sec), expDecay(tau));
  if (f2) x = hp(lp(x, f2), f1);
  return x;
}
function boom(sec = 3, f0 = 60, tau = 0.8) {
  const tone = shape(osc(sec, (t) => f0 * (1 + 1.5 * Math.exp(-t / 0.05))), expDecay(tau * 0.6));
  const rumble = shape(lp(brown(sec), 180), attDec(0.01, tau));
  return add(scale(tone, 0.7), scale(rumble, 1.2));
}
function crackles(sec, perSec, amp = 1, f = 3000) {
  const x = buf(sec);
  const n = Math.floor(sec * perSec);
  for (let k = 0; k < n; k++) {
    const t = rnd() * sec;
    const g = amp * Math.pow(rnd(), 2.5);
    mixInto(x, bp(pad(shape(white(0.003), expDecay(0.0006)), 0.02), f * rr(0.5, 2), 1.5), t, g);
  }
  return x;
}

const SOUNDS = [];
const def = (id, name, category, opts, fn) => SOUNDS.push({ id, name, category, ...opts, fn });

// ── Doors & household ──
def('doorbell', 'Doorbell (ding-dong)', 'Doors & House', {}, () => {
  const x = buf(8.5);
  mixInto(x, chime(659.3, 0, 1.1), 0);
  mixInto(x, chime(523.3, 0, 1.3), 0.55);
  return normalize(trimTail(reverb(x, { decay: 0.6, wet: 0.15 }), -60));
});
def('knock-door', 'Knock on door (3)', 'Doors & House', {}, () => {
  const x = buf(1.2);
  [0, 0.21, 0.43].forEach((t, i) => mixInto(x, knock(0.3), t, i === 2 ? 1 : 0.85));
  return normalize(reverb(x, { decay: 0.5, wet: 0.12 }));
});
def('knock-urgent', 'Urgent pounding on door', 'Doors & House', {}, () => {
  const x = buf(2.2);
  for (let i = 0; i < 6; i++) mixInto(x, knock(0.35, 0.8), i * 0.26 + rr(-0.01, 0.01), 0.8 + 0.2 * rnd());
  return normalize(reverb(x, { decay: 0.6, wet: 0.14 }));
});
def('door-slam', 'Door slam', 'Doors & House', {}, () => {
  let x = add(scale(knock(0.6, 0.45), 1.2), scale(boom(1.2, 70, 0.18), 0.9));
  const rattle = shape(bp(white(0.4), 2200, 3), (t) => Math.exp(-t / 0.08) * (0.6 + 0.4 * Math.sin(TAU * 38 * t)));
  mixInto(x, rattle, 0.01, 0.25);
  return normalize(trimTail(reverb(x, { decay: 0.9, wet: 0.25 })));
});
def('door-creak', 'Door creak', 'Doors & House', {}, () => {
  const sec = 2.4;
  const x = buf(sec);
  // stick-slip: a train of tiny impulses whose rate wanders
  let t = 0.05;
  while (t < sec - 0.2) {
    const p = t / sec;
    const rate = 35 + 90 * Math.sin(Math.PI * p) + 30 * Math.sin(TAU * 1.7 * t) + rr(-8, 8);
    const g = Math.sin(Math.PI * p) * (0.6 + 0.4 * rnd());
    const i = Math.round(t * SR);
    if (i < x.length) x[i] += g;
    t += 1 / Math.max(15, rate);
  }
  let y = add(scale(bp(x, 620, 12), 1), scale(bp(x, 1310, 14), 0.8), scale(bp(x, 2480, 10), 0.5), scale(bp(x, 3900, 8), 0.2));
  return normalize(reverb(y, { decay: 0.5, wet: 0.1 }));
});
def('footsteps', 'Footsteps on wood', 'Doors & House', { loop: true }, () => {
  const step = 0.56;
  const x = buf(step * 8 + 1);
  for (let k = 0; k < 9; k++) {
    const t0 = k * step + rr(-0.015, 0.015);
    const g = 0.75 + 0.25 * rnd();
    mixInto(x, knock(0.25, 0.55), t0, g);
    mixInto(x, scale(knock(0.2, 0.9), 0.4), t0 + 0.07 + rr(0, 0.02), g);
  }
  return loudness(makeLoop(reverb(x, { decay: 0.5, wet: 0.12, tail: false }), 0.5), -22);
});
def('light-switch', 'Light switch', 'Doors & House', {}, () => normalize(add(clickAt(3500, 3, 0.006), mixInto(buf(0.1), clickAt(1800, 3, 0.01), 0.012, 0.6))));
def('glass-clink', 'Glasses clink (toast)', 'Doors & House', {}, () => {
  const g = (f) => partials(f, [[1, 1, 0.5], [2.71, 0.5, 0.3], [5.12, 0.3, 0.15], [8.3, 0.15, 0.08]], 1.6);
  const x = add(g(1830), scale(g(1912), 0.8));
  mixInto(x, scale(clickAt(6000, 2, 0.003), 0.5), 0);
  return normalize(reverb(x, { decay: 0.6, wet: 0.12 }));
});
def('glass-break', 'Glass smash', 'Doors & House', {}, () => {
  const sec = 2.2;
  const x = buf(sec);
  mixInto(x, scale(noiseBurst(0.3, 0.04, 800, 12000), 1.2), 0);
  mixInto(x, scale(knock(0.2, 1.4), 0.5), 0);
  for (let k = 0; k < 160; k++) {
    const t = 0.01 + Math.pow(rnd(), 1.8) * 1.6;
    const f = rr(2500, 9000);
    mixInto(x, partials(f, [[1, 1, rr(0.02, 0.12)], [1.73, 0.5, 0.04]], 0.3), t, 0.25 * Math.pow(rnd(), 1.5) * (1 - t / 2));
  }
  mixInto(x, shape(hp(white(1.2), 4000), (t) => 0.15 * Math.exp(-t / 0.35)), 0.02);
  return normalize(reverb(x, { decay: 0.7, wet: 0.15 }));
});
def('camera-shutter', 'Camera shutter', 'Doors & House', {}, () => {
  const x = buf(0.5);
  mixInto(x, clickAt(2500, 2, 0.01), 0);
  mixInto(x, shape(bp(white(0.12), 3200, 2), pts([[0, 0], [0.01, 0.4], [0.12, 0]])), 0.02);
  mixInto(x, clickAt(1900, 2, 0.012), 0.13, 0.9);
  return normalize(x);
});
def('typewriter', 'Typewriter + bell', 'Doors & House', {}, () => {
  const x = buf(6);
  let t = 0.05;
  while (t < 3.2) {
    mixInto(x, add(clickAt(2200, 3, 0.012), scale(knock(0.12, 1.8), 0.5)), t, 0.7 + 0.3 * rnd());
    t += rnd() < 0.12 ? rr(0.25, 0.4) : rr(0.08, 0.16);
  }
  mixInto(x, smallBell(2637, 1, 0.4), 3.3, 0.6);
  return normalize(reverb(x, { decay: 0.4, wet: 0.08 }));
});
def('kettle', 'Kettle whistle', 'Doors & House', {}, () => {
  const sec = 5;
  const f = (t) => 1900 + 250 * Math.min(1, t / 2) + 25 * Math.sin(TAU * 5 * t);
  const tone = shape(osc(sec, f), pts([[0, 0], [1.5, 0.25], [3, 1], [4.6, 1], [5, 0]]));
  const breath = shape(svf(white(sec), f, 8), pts([[0, 0.3], [2, 0.6], [4.6, 0.6], [5, 0]]));
  return normalize(add(scale(tone, 0.6), scale(breath, 0.7)));
});
def('cork-pop', 'Cork pop', 'Doors & House', {}, () => {
  const x = shape(osc(0.25, (t) => 900 * Math.exp(-t / 0.04) + 300), expDecay(0.03));
  mixInto(x, noiseBurst(0.05, 0.006, 500, 6000), 0, 0.6);
  return normalize(reverb(x, { decay: 0.4, wet: 0.1 }));
});
def('water-drip', 'Water drip (cave)', 'Doors & House', { loop: true }, () => {
  const x = buf(6);
  [0.3, 1.5, 2.4, 3.9, 5.0].forEach((t, i) => {
    const f0 = [900, 1100, 820, 1000, 950][i];
    mixInto(x, shape(osc(0.12, (u) => f0 * (1 + 1.2 * Math.min(1, u / 0.02))), expDecay(0.025)), t, 0.7);
  });
  return loudness(makeLoop(reverb(pad(x, 0), { decay: 1.8, wet: 0.45, tail: false }), 0.3), -26);
});

// ── Phones & alarms ──
const phoneBell = [[1, 1], [1.27, 0.8], [2.61, 0.3], [3.9, 0.15]];
def('phone-old', 'Old phone ringing', 'Phones & Alarms', { loop: true }, () => {
  return normalize(wrapLoop(reverb(ringer(2, 20, 1150, phoneBell, 0.06), { decay: 0.5, wet: 0.12 }), 6));
});
def('phone-modern', 'Mobile phone ringing', 'Phones & Alarms', { loop: true }, () => {
  // an original marimba-style riff
  const notes = [76, 79, 83, 79, 81, 76, 72, 74];
  const x = buf(4);
  notes.forEach((n, i) => {
    const f = 440 * Math.pow(2, (n - 69) / 12);
    mixInto(x, partials(f, [[1, 1, 0.25], [4, 0.25, 0.05], [10, 0.05, 0.02]], 0.5), i * 0.15);
    mixInto(x, partials(f, [[1, 1, 0.25], [4, 0.25, 0.05]], 0.5), 1.6 + i * 0.15);
  });
  return normalize(x);
});
def('phone-vibrate', 'Phone vibrating', 'Phones & Alarms', { loop: true }, () => {
  const x = buf(2.6);
  for (const [a, b] of [[0, 0.45], [0.75, 1.2]]) {
    const z = shape(add(osc(b - a, () => 165, 'square'), scale(bp(white(b - a), 2500, 2), 0.3)), pts([[0, 0], [0.02, 1], [b - a - 0.02, 1], [b - a, 0]]));
    mixInto(x, lp(z, 3000), a);
  }
  return normalize(x);
});
def('alarm-bell', 'Alarm clock bell', 'Phones & Alarms', { loop: true }, () => normalize(fadeEnds(ringer(4, 26, 2600, [[1, 1], [1.41, 0.7], [2.3, 0.3]], 0.05), 0.003, 0.003)));
def('alarm-digital', 'Digital alarm beeps', 'Phones & Alarms', { loop: true }, () => {
  const x = buf(2);
  for (let k = 0; k < 4; k++) mixInto(x, shape(lp(osc(0.08, () => 4000, 'square'), 7000), pts([[0, 0], [0.003, 1], [0.077, 1], [0.08, 0]])), k * 0.16, 0.6);
  return normalize(x);
});
def('kitchen-timer', 'Kitchen timer ding', 'Phones & Alarms', {}, () => normalize(smallBell(2093, 2.2, 0.8)));
def('desk-bell', 'Service desk bell', 'Phones & Alarms', {}, () => normalize(reverb(smallBell(2349, 2.5, 1.0), { decay: 0.5, wet: 0.12 })));
def('heart-monitor', 'Heart monitor beep', 'Phones & Alarms', { loop: true }, () => {
  const x = buf(0.9);
  mixInto(x, shape(osc(0.12, () => 1000), pts([[0, 0], [0.005, 1], [0.11, 1], [0.12, 0]])), 0, 0.6);
  return normalize(x, -4);
});
def('flatline', 'Heart monitor flatline', 'Phones & Alarms', {}, () => normalize(shape(osc(6, () => 1000), pts([[0, 0], [0.01, 1], [5.9, 1], [6, 0]])), -4));
def('countdown', 'Countdown beeps', 'Phones & Alarms', {}, () => {
  const x = buf(6);
  for (let k = 0; k < 5; k++) mixInto(x, shape(osc(0.12, () => 880), pts([[0, 0], [0.005, 1], [0.11, 1], [0.12, 0]])), k, 0.6);
  mixInto(x, shape(osc(0.8, () => 1760), pts([[0, 0], [0.005, 1], [0.78, 1], [0.8, 0]])), 5, 0.6);
  return normalize(x);
});
def('morse-sos', 'Morse code (SOS)', 'Phones & Alarms', {}, () => {
  const u = 0.08;
  const seq = '... --- ...';
  const x = buf(3);
  let t = 0.05;
  for (const ch of seq) {
    if (ch === ' ') { t += u * 3; continue; }
    const len = ch === '.' ? u : u * 3;
    mixInto(x, shape(osc(len, () => 650), pts([[0, 0], [0.004, 1], [len - 0.004, 1], [len, 0]])), t, 0.6);
    t += len + u;
  }
  return normalize(x);
});

// ── Weather & nature ──
def('thunder-clap', 'Thunder clap', 'Weather & Nature', {}, () => {
  const sec = 8;
  const crack = scale(noiseBurst(0.6, 0.08, 300, 9000), 0.9);
  const rum = shape(lp(brown(sec), 220), (t) => (t < 0.05 ? t / 0.05 : Math.exp(-(t - 0.05) / 2.2)) * (0.6 + 0.4 * Math.sin(TAU * 0.9 * t + 1) * Math.sin(TAU * 0.37 * t)));
  const x = add(crack, scale(rum, 1.6), scale(crackles(1.5, 120, 0.5, 2000), 0.6));
  return normalize(reverb(x, { decay: 2.5, wet: 0.3, tail: false }));
});
def('thunder-distant', 'Distant thunder rumble', 'Weather & Nature', {}, () => {
  const sec = 8;
  const x = shape(lp(brown(sec), 140), (t) => pts([[0, 0], [1.2, 0.8], [2, 1], [3, 0.7], [4, 0.9], [8, 0]])(t) * (0.7 + 0.3 * Math.sin(TAU * 1.3 * t)));
  return normalize(reverb(x, { decay: 2, wet: 0.25, tail: false }), -3);
});
def('rain', 'Rain', 'Weather & Nature', { loop: true }, () => {
  const sec = 13;
  let bed = hp(lp(pink(sec), 7000), 350);
  const drops = buf(sec);
  for (let k = 0; k < sec * 220; k++) mixInto(drops, bp(pad(shape(white(0.003), expDecay(0.0008)), 0.02), rr(1500, 7000), 2), rnd() * sec, Math.pow(rnd(), 3));
  return loudness(makeLoop(add(bed, scale(drops, 0.35)), 1.5), -21);
});
def('rain-heavy', 'Heavy rain storm', 'Weather & Nature', { loop: true }, () => {
  const sec = 13;
  let bed = add(lp(pink(sec), 5000), scale(lp(brown(sec), 300), 0.6));
  const drops = buf(sec);
  for (let k = 0; k < sec * 500; k++) mixInto(drops, bp(pad(shape(white(0.003), expDecay(0.001)), 0.02), rr(800, 5000), 2), rnd() * sec, Math.pow(rnd(), 2.5));
  return loudness(makeLoop(add(bed, scale(drops, 0.4)), 1.5), -18);
});
def('wind', 'Wind', 'Weather & Nature', { loop: true }, () => {
  const sec = 14;
  const gust = (t) => 0.55 + 0.25 * Math.sin(TAU * 0.11 * t) + 0.2 * Math.sin(TAU * 0.29 * t + 1.3);
  let x = svf(white(sec), (t) => 380 + 520 * gust(t) * gust(t), 3, 'bp');
  x = shape(x, (t) => gust(t) * gust(t));
  const low = shape(lp(brown(sec), 120), gust);
  return loudness(makeLoop(add(x, scale(low, 0.5)), 2), -22);
});
def('waves', 'Ocean waves', 'Weather & Nature', { loop: true }, () => {
  const sec = 18;
  const wave = (t) => {
    const p = (t % 6) / 6;
    return p < 0.35 ? Math.pow(p / 0.35, 2) : Math.exp(-(p - 0.35) * 5);
  };
  let x = svf(pink(sec), (t) => 300 + 2800 * wave(t), 0.8, 'lp');
  x = shape(x, (t) => 0.15 + 0.85 * wave(t));
  return loudness(makeLoop(add(x, scale(lp(brown(sec), 150), 0.3)), 2), -21);
});
def('crickets', 'Crickets (night)', 'Weather & Nature', { loop: true }, () => {
  const sec = 9;
  const x = buf(sec + 1);
  for (const [f, rate, chirpEvery, g] of [[4300, 32, 0.42, 1], [4750, 28, 0.55, 0.6], [3900, 35, 0.37, 0.4]]) {
    let t = rnd() * 0.3;
    while (t < sec) {
      for (let p = 0; p < 3; p++) mixInto(x, shape(osc(0.012, () => f), (u) => Math.sin((Math.PI * u) / 0.012)), t + p / rate, g * 0.5);
      t += chirpEvery + rr(-0.02, 0.02);
    }
  }
  const bed = scale(hp(pink(sec + 1), 2000), 0.03);
  return loudness(makeLoop(reverb(add(x, bed), { decay: 0.8, wet: 0.2, tail: false }), 1), -26);
});
def('birds', 'Birdsong (morning)', 'Weather & Nature', { loop: true }, () => {
  const sec = 13;
  const x = buf(sec + 1);
  let t = 0.2;
  while (t < sec) {
    const base = rr(2400, 4500);
    const notes = 2 + Math.floor(rnd() * 5);
    const kind = rnd();
    for (let k = 0; k < notes; k++) {
      const d = rr(0.05, 0.14);
      const f0 = base * rr(0.85, 1.2), f1 = f0 * (kind < 0.5 ? rr(1.2, 1.6) : rr(0.6, 0.85));
      mixInto(x, shape(osc(d, (u) => f0 + (f1 - f0) * (u / d) + 120 * Math.sin(TAU * 60 * u)), (u) => Math.sin((Math.PI * u) / d)), t, rr(0.2, 0.6));
      t += d + rr(0.02, 0.08);
    }
    t += rr(0.4, 1.4);
  }
  const bed = scale(lp(pink(sec + 1), 800), 0.04);
  return loudness(makeLoop(reverb(add(x, bed), { decay: 1, wet: 0.25, tail: false }), 1), -24);
});
def('owl', 'Owl hooting', 'Weather & Nature', {}, () => {
  const x = buf(3.5);
  const hoo = (d, f) => add(shape(osc(d, (u) => f * (1 + 0.04 * Math.sin((Math.PI * u) / d))), (u) => Math.pow(Math.sin((Math.PI * u) / d), 1.5)), scale(shape(bp(white(d), f, 4), (u) => Math.sin((Math.PI * u) / d)), 0.3));
  mixInto(x, hoo(0.45, 370), 0.1);
  mixInto(x, hoo(0.22, 390), 0.85);
  mixInto(x, hoo(0.6, 360), 1.15);
  return normalize(reverb(x, { decay: 1.8, wet: 0.35 }));
});
def('fire', 'Crackling fire', 'Weather & Nature', { loop: true }, () => {
  const sec = 11;
  const roar = shape(lp(brown(sec), 300), (t) => 0.7 + 0.3 * Math.sin(TAU * 0.4 * t) * Math.sin(TAU * 0.13 * t));
  return loudness(makeLoop(add(scale(roar, 0.6), crackles(sec, 45, 1.2, 2500), scale(crackles(sec, 200, 0.3, 5000), 0.5)), 1), -22);
});
def('stream', 'Babbling brook', 'Weather & Nature', { loop: true }, () => {
  const sec = 12;
  const x = buf(sec);
  for (let k = 0; k < sec * 60; k++) {
    const d = rr(0.02, 0.06), f0 = rr(500, 1800);
    mixInto(x, shape(osc(d, (u) => f0 * (1 + 0.8 * (u / d))), (u) => Math.sin((Math.PI * u) / d)), rnd() * sec, rr(0.05, 0.25));
  }
  return loudness(makeLoop(add(x, scale(hp(lp(pink(sec), 3000), 300), 0.25)), 1), -23);
});

// ── Bells ──
def('church-bell', 'Church bell tolling', 'Bells', { loop: true }, () => {
  return normalize(wrapLoop(reverb(bigBell(262, 0, 2.2), { decay: 2.2, wet: 0.3 }), 5));
});
def('clock-strike', 'Clock strikes three', 'Bells', {}, () => {
  const x = buf(22);
  for (let k = 0; k < 3; k++) mixInto(x, bigBell(196, 0, 1.8), k * 2.2);
  return normalize(trimTail(reverb(x, { decay: 1.6, wet: 0.25 }), -60));
});
def('school-bell', 'School bell', 'Bells', { loop: true }, () => normalize(fadeEnds(ringer(3, 30, 820, [[1, 1], [2.1, 0.6], [3.4, 0.3], [5.2, 0.15]], 0.07), 0.002, 0.004)));
def('bicycle-bell', 'Bicycle bell', 'Bells', {}, () => {
  const x = buf(1.6);
  for (const t0 of [0, 0.45]) mixInto(x, ringer(0.22, 28, 3100, [[1, 1], [1.5, 0.6], [2.7, 0.3]], 0.12), t0);
  return normalize(reverb(x, { decay: 0.4, wet: 0.1 }));
});
def('sleigh-bells', 'Sleigh bells', 'Bells', { loop: true }, () => {
  const sec = 4;
  const x = buf(sec + 0.6);
  for (let beat = 0; beat < sec * 4; beat++) {
    for (let k = 0; k < 14; k++) mixInto(x, partials(rr(4500, 8500), [[1, 1, 0.08], [1.6, 0.4, 0.05]], 0.25), beat / 4 + rr(0, 0.05), rr(0.05, 0.2));
  }
  return loudness(makeLoop(x, 0.6), -22);
});
def('wind-chimes', 'Wind chimes', 'Bells', { loop: true }, () => {
  const sec = 12;
  const x = buf(sec + 10);
  const scaleN = [72, 74, 77, 79, 81, 84, 86];
  for (let k = 0; k < 26; k++) mixInto(x, chime(440 * Math.pow(2, (scaleN[Math.floor(rnd() * scaleN.length)] - 69) / 12), 0, 1.4), rnd() * sec, rr(0.15, 0.45));
  return loudness(wrapLoop(reverb(x, { decay: 1.2, wet: 0.2 }), sec), -24);
});
def('cuckoo', 'Cuckoo clock', 'Bells', {}, () => {
  const x = buf(3.2);
  const pipe = (f, d) => add(shape(osc(d, () => f), (u) => Math.sin((Math.PI * u) / d)), scale(shape(bp(white(d), f, 6), (u) => Math.sin((Math.PI * u) / d)), 0.25));
  for (let k = 0; k < 3; k++) {
    mixInto(x, pipe(740, 0.22), k * 0.95);
    mixInto(x, pipe(587, 0.32), k * 0.95 + 0.26);
  }
  return normalize(reverb(x, { decay: 0.5, wet: 0.15 }));
});
def('clock-tick', 'Clock ticking', 'Bells', { loop: true }, () => {
  const x = buf(2);
  mixInto(x, add(clickAt(3200, 6, 0.008), scale(knock(0.1, 2), 0.3)), 0);
  mixInto(x, add(clickAt(2500, 6, 0.008), scale(knock(0.1, 1.7), 0.3)), 1);
  return normalize(x, -3);
});
def('cash-register', 'Cash register', 'Bells', {}, () => {
  const x = buf(4.6);
  mixInto(x, add(clickAt(1500, 2, 0.02), knock(0.2, 1.2)), 0);
  mixInto(x, smallBell(2093, 1.8, 0.7), 0.12);
  mixInto(x, shape(bp(white(0.35), 1200, 1.5), pts([[0, 0], [0.05, 0.5], [0.3, 0.3], [0.35, 0]])), 0.15);
  mixInto(x, knock(0.3, 0.6), 0.5);
  return normalize(reverb(x, { decay: 0.4, wet: 0.1 }));
});

// ── Transport ──
def('car-horn', 'Car horn (beep beep)', 'Transport', {}, () => {
  const x = buf(1.3);
  const beep = (d) => shape(add(brass(d, () => 415, 2500), brass(d, () => 520, 2500)), pts([[0, 0], [0.01, 1], [d - 0.02, 1], [d, 0]]));
  mixInto(x, beep(0.25), 0);
  mixInto(x, beep(0.55), 0.38);
  return normalize(reverb(x, { decay: 0.6, wet: 0.12 }));
});
def('siren', 'Police siren', 'Transport', { loop: true }, () => {
  const sec = 8;
  const f = (t) => 750 + 550 * (0.5 - 0.5 * Math.cos((TAU * t) / 4));
  const x = svf(add(osc(sec, f, 'square'), scale(osc(sec, (t) => f(t) * 2, 'sine'), 0.3)), () => 3000, 0.8, 'lp');
  return normalize(reverb(x, { decay: 1, wet: 0.2, tail: false }), -2);
});
def('ship-horn', 'Ship horn', 'Transport', {}, () => {
  const x = shape(add(brass(4, () => 98, 700), scale(brass(4, () => 147, 700), 0.6)), pts([[0, 0], [0.25, 1], [3.4, 1], [4, 0]]));
  return normalize(reverb(x, { decay: 3, wet: 0.35 }));
});
def('train-whistle', 'Steam train whistle', 'Transport', {}, () => {
  const sec = 2.6;
  const e = pts([[0, 0], [0.15, 1], [2.2, 1], [2.6, 0]]);
  const vib = (t) => 1 + 0.006 * Math.sin(TAU * 5.5 * t);
  let x = add(...[523, 659, 784].map((f) => osc(sec, (t) => f * vib(t))));
  x = add(scale(x, 0.4), scale(add(...[523, 659, 784].map((f) => bp(white(sec), f, 20))), 1.5));
  return normalize(reverb(shape(x, e), { decay: 1.6, wet: 0.3 }));
});

// ── Impacts ──
def('gunshot', 'Gunshot (stage)', 'Impacts', {}, () => {
  const x = add(scale(noiseBurst(0.4, 0.025, 200, 12000), 1.4), scale(boom(1.5, 55, 0.25), 0.8));
  return normalize(trimTail(reverb(x, { decay: 2.4, wet: 0.3 })));
});
def('explosion', 'Explosion', 'Impacts', {}, () => {
  const sec = 6;
  const blast = add(scale(noiseBurst(1.5, 0.3, 40, 3000), 1), scale(boom(sec, 40, 1.6), 1.4));
  mixInto(blast, crackles(3, 60, 0.6, 1500), 0.2);
  return normalize(trimTail(reverb(blast, { decay: 2.5, wet: 0.25 })));
});
def('punch', 'Punch', 'Impacts', {}, () => normalize(add(scale(boom(0.4, 90, 0.06), 1), scale(noiseBurst(0.08, 0.01, 400, 5000), 0.7))));
def('body-fall', 'Body fall (thud)', 'Impacts', {}, () => {
  const x = buf(1.2);
  mixInto(x, scale(boom(0.8, 65, 0.12), 1.1), 0);
  mixInto(x, scale(knock(0.3, 0.5), 0.6), 0);
  mixInto(x, scale(knock(0.3, 0.6), 0.3), 0.18);
  return normalize(reverb(x, { decay: 0.5, wet: 0.12 }));
});
def('whoosh', 'Whoosh', 'Impacts', {}, () => {
  const sec = 1;
  const p = (t) => Math.sin((Math.PI * t) / sec);
  const x = shape(svf(white(sec), (t) => 300 + 2500 * Math.pow(p(t), 2), 2, 'bp'), (t) => Math.pow(p(t), 2.5));
  return normalize(x);
});
def('swoosh-up', 'Swoosh up', 'Impacts', {}, () => {
  const sec = 1.4;
  const x = shape(svf(white(sec), (t) => 200 * Math.pow(20, t / sec), 3, 'bp'), (t) => Math.pow(t / sec, 2) * (t > sec - 0.05 ? (sec - t) / 0.05 : 1));
  return normalize(x);
});
def('rimshot', 'Rimshot (ba-dum-tss)', 'Impacts', {}, () => {
  const x = buf(2.2);
  const tom = (f) => add(shape(osc(0.5, (t) => f * (1 + 0.3 * Math.exp(-t / 0.02))), expDecay(0.12)), scale(noiseBurst(0.05, 0.008, 300, 4000), 0.4));
  mixInto(x, tom(180), 0);
  mixInto(x, tom(120), 0.18);
  const cym = shape(add(hp(white(1.8), 5000), scale(partials(400, [[3.1, 0.2, 0.6], [4.7, 0.2, 0.5], [6.3, 0.15, 0.5], [8.9, 0.1, 0.4]], 1.8), 1)), expDecay(0.5));
  mixInto(x, cym, 0.36, 0.6);
  mixInto(x, scale(knock(0.2, 1.5), 0.6), 0.36);
  return normalize(reverb(x, { decay: 0.5, wet: 0.1 }));
});

// ── Comedy ──
def('sad-trombone', 'Sad trombone', 'Comedy', {}, () => {
  const notes = [[0, 0.45, 311], [0.5, 0.45, 293], [1.0, 0.45, 277], [1.5, 1.4, 262]];
  const x = buf(3.2);
  for (const [t0, d, f] of notes) {
    const last = d > 1;
    const fFn = (t) => f * (1 + (last ? 0.012 * Math.sin(TAU * 6 * t) * Math.min(1, t / 0.3) : 0));
    const wah = (t) => 500 + 1300 * Math.sin(Math.PI * Math.min(1, t / Math.min(d, 0.45)));
    mixInto(x, shape(svf(osc(d, fFn, 'saw'), wah, 2, 'lp'), pts([[0, 0], [0.04, 1], [d - 0.08, 0.9], [d, 0]])), t0);
  }
  return normalize(reverb(x, { decay: 0.6, wet: 0.12 }));
});
def('buzzer-wrong', 'Wrong answer buzzer', 'Comedy', {}, () => normalize(shape(lp(add(osc(1, () => 98, 'saw'), osc(1, () => 104, 'saw')), 2500), pts([[0, 0], [0.01, 1], [0.95, 1], [1, 0]])), -2));
def('ding-correct', 'Correct answer ding', 'Comedy', {}, () => {
  const x = buf(4);
  mixInto(x, chime(1047, 1.2, 0.6), 0);
  mixInto(x, chime(1319, 1.4, 0.7), 0.13);
  return normalize(x);
});
def('boing', 'Boing (spring)', 'Comedy', {}, () => normalize(shape(osc(1.2, (t) => 180 + 120 * Math.exp(-t / 0.4) * Math.sin(TAU * 14 * t)), expDecay(0.35))));
def('slide-up', 'Slide whistle up', 'Comedy', {}, () => normalize(shape(osc(0.9, (t) => 500 * Math.pow(4, t / 0.9) * (1 + 0.01 * Math.sin(TAU * 7 * t))), pts([[0, 0], [0.05, 1], [0.85, 1], [0.9, 0]]))));
def('slide-down', 'Slide whistle down', 'Comedy', {}, () => normalize(shape(osc(0.9, (t) => 2000 * Math.pow(0.25, t / 0.9) * (1 + 0.01 * Math.sin(TAU * 7 * t))), pts([[0, 0], [0.05, 1], [0.85, 1], [0.9, 0]]))));
// A crowd of individual clappers. Each person keeps their own steady tempo (3–6 claps a
// second, drifting slightly) and has their own hand sound (cupped = low and hollow, flat =
// bright and sharp); people nearby are louder and brighter, people far away duller.
function clapCrowd(sec, people, { hall = 1.4, wet = 0.3, near = 1 } = {}) {
  const L = sec + 0.6;
  const closeBus = buf(L);
  const farBus = buf(L);
  for (let c = 0; c < people; c++) {
    const dist = Math.pow(rnd(), 0.7 / near); // 0 = right beside you
    const rate = rr(3.2, 5.8);
    const cupped = rnd();
    const f1 = 500 + 1600 * (1 - cupped) + rr(-150, 150);
    const q1 = 1.2 + 2.5 * cupped;
    const variants = [0, 1, 2, 3].map(() => {
      const d = rr(0.004, 0.011) * (1 + cupped * 0.6);
      const exc = shape(white(0.07), (t) => (t < 0.0006 ? t / 0.0006 : Math.exp(-(t - 0.0006) / d)));
      return add(scale(bp(exc, f1 * rr(0.92, 1.08), q1), 1.6), scale(bp(exc, f1 * rr(2, 2.8), 1.5), 0.55 * (1 - cupped)), scale(hp(exc, 2500), 0.35 * (1 - cupped)));
    });
    const g = 0.12 + 1.3 * Math.pow(1 - dist, 3);
    let t = rr(0, 0.4);
    let period = 1 / rate;
    while (t < L) {
      mixInto(dist < 0.35 ? closeBus : farBus, variants[Math.floor(rnd() * 4)], t, g * rr(0.65, 1));
      period = Math.min(1 / 2.8, Math.max(1 / 6.5, period * rr(0.97, 1.03)));
      t += period * rr(0.9, 1.1);
    }
  }
  const far = lp(farBus, 3500);
  return reverb(add(closeBus, scale(far, 1.1)), { decay: hall, wet, damp: 4500, pre: 0.02, tail: false });
}
def('applause', 'Applause', 'Comedy', { loop: true }, () => loudness(makeLoop(clapCrowd(10, 45, { hall: 1.3, wet: 0.32 }), 1), -20));
def('applause-big', 'Applause (big audience)', 'Comedy', { loop: true }, () => loudness(makeLoop(clapCrowd(10, 160, { hall: 2, wet: 0.4, near: 0.6 }), 1), -19));
def('applause-small', 'Polite applause (short)', 'Comedy', {}, () => {
  const x = clapCrowd(4.5, 25, { hall: 1.1, wet: 0.3 });
  return normalize(shape(x, pts([[0, 0], [0.25, 1], [2.6, 0.9], [4.3, 0], [5.1, 0]])));
});
def('cheer', 'Crowd cheer and applause', 'Comedy', {}, () => {
  const sec = 6;
  const x = clapCrowd(sec, 90, { hall: 1.6, wet: 0.35 });
  // voices: many "hey!/woo!" shouts as short formant-filtered bursts at different pitches
  const v = buf(sec + 0.6);
  for (let k = 0; k < 140; k++) {
    const t0 = rr(0, sec - 0.8);
    const d = rr(0.25, 0.7);
    const f0 = rr(160, 420);
    const vowel = [[700, 1200], [400, 2000], [300, 900]][Math.floor(rnd() * 3)];
    const src = add(osc(d, (t) => f0 * (1 + 0.15 * Math.sin((Math.PI * t) / d))), scale(white(d), 0.25));
    const y = add(scale(bp(src, vowel[0], 5), 1), scale(bp(src, vowel[1], 7), 0.6));
    mixInto(v, shape(y, (t) => Math.sin((Math.PI * t) / d)), t0, rr(0.1, 0.4) * (rnd() < 0.15 ? 2 : 1));
  }
  // a couple of whistles
  for (const t0 of [0.6, 2.3]) mixInto(v, shape(osc(0.7, (t) => 2300 + 700 * Math.sin(Math.min(1, t / 0.25) * Math.PI)), (t) => Math.sin((Math.PI * t) / 0.7)), t0, 0.12);
  const vv = reverb(lp(v, 4000), { decay: 1.6, wet: 0.45, tail: false });
  return normalize(shape(add(x, scale(vv, 0.8)), pts([[0, 0], [0.4, 1], [4.2, 0.95], [6.3, 0], [7, 0]])));
});

// ── Magic & mood ──
def('magic-sparkle', 'Magic sparkle', 'Magic & Mood', {}, () => {
  const x = buf(3);
  for (let k = 0; k < 40; k++) {
    const t = (k / 40) * 1.4;
    mixInto(x, smallBell(2000 + 4000 * (k / 40) + rr(-300, 300), 0.6, 0.15), t + rr(0, 0.03), rr(0.2, 0.5));
  }
  return normalize(reverb(x, { decay: 1.6, wet: 0.35 }));
});
def('fairy-chime', 'Fairy chime', 'Magic & Mood', {}, () => {
  const x = buf(6);
  [72, 76, 79, 83, 84, 88, 91, 96].forEach((n, i) => mixInto(x, chime(440 * Math.pow(2, (n - 69) / 12), 2, 0.8), i * 0.07, 0.5));
  return normalize(reverb(x, { decay: 1.8, wet: 0.35 }));
});
def('dramatic-sting', 'Dramatic sting', 'Magic & Mood', {}, () => {
  const x = buf(4.2);
  const hit = (root, d) => {
    const y = add(...[0, 3, 7, 12].map((s) => brass(d, () => root * Math.pow(2, s / 12), 1500)), scale(brass(d, () => root / 2, 900), 0.8));
    mixInto(y, scale(boom(d, root / 2, 0.3), 1.5), 0);
    return shape(y, pts([[0, 0], [0.01, 1], [d * 0.6, 0.8], [d, 0]]));
  };
  mixInto(x, hit(131, 0.28), 0);
  mixInto(x, hit(123.5, 0.28), 0.4);
  mixInto(x, hit(110, 1.8), 0.8);
  return normalize(trimTail(reverb(x, { decay: 1.6, wet: 0.25 })));
});
def('suspense-riser', 'Suspense riser', 'Magic & Mood', {}, () => {
  const sec = 6;
  const e = (t) => Math.pow(t / sec, 2) * (t > sec - 0.03 ? (sec - t) / 0.03 : 1);
  const tones = add(...[110, 116.5, 164.8].map((f) => osc(sec, (t) => f * Math.pow(2, (t / sec) * 1.2), 'saw')));
  const noise = svf(white(sec), (t) => 300 * Math.pow(15, t / sec), 2, 'bp');
  return normalize(shape(add(svf(tones, (t) => 400 + 3000 * (t / sec), 1, 'lp'), scale(noise, 1.4)), e));
});
def('ghost-drone', 'Ghostly drone', 'Magic & Mood', { loop: true }, () => {
  const sec = 14;
  const lfo = (t, r, ph = 0) => 0.5 + 0.5 * Math.sin(TAU * r * t + ph);
  const pad1 = add(...[110, 110.7, 164.8, 165.9, 220.4].map((f, i) => scale(osc(sec, (t) => f * (1 + 0.003 * Math.sin(TAU * 0.2 * t + i))), 0.5 + 0.5 * lfo(0, 0, i))));
  const wind = svf(white(sec), (t) => 500 + 600 * lfo(t, 1 / 7), 6, 'bp');
  const x = add(shape(pad1, (t) => 0.5 + 0.5 * lfo(t, 1 / 7, 1)), scale(wind, 0.8));
  return loudness(makeLoop(reverb(x, { decay: 2.5, wet: 0.4, tail: false }), 3), -22);
});
def('heartbeat', 'Heartbeat', 'Magic & Mood', { loop: true }, () => {
  const beat = 60 / 72;
  const x = buf(beat * 4 + 0.6);
  const thump = (f, g) => scale(shape(osc(0.25, (t) => f * (1 + 0.6 * Math.exp(-t / 0.02))), attDec(0.004, 0.05)), g);
  for (let k = 0; k < 5; k++) {
    mixInto(x, thump(55, 1), k * beat);
    mixInto(x, thump(48, 0.7), k * beat + 0.28);
  }
  return normalize(makeLoop(lp(x, 400), 0.01));
});
def('radio-static', 'Radio static', 'Magic & Mood', { loop: true }, () => {
  const sec = 6;
  const x = add(scale(bp(white(sec + 0.5), 2000, 0.5), 0.6), crackles(sec + 0.5, 30, 1, 2500), scale(shape(osc(sec + 0.5, (t) => 700 + 200 * Math.sin(TAU * 0.3 * t)), () => 0.08), 1));
  return loudness(makeLoop(x, 0.5), -22);
});
def('tv-static', 'TV static', 'Magic & Mood', { loop: true }, () => loudness(makeLoop(hp(white(4.5), 400), 0.5), -24));

// ───────────────────────── write ─────────────────────────
function wav(x) {
  const n = x.length;
  const b = Buffer.alloc(44 + n * 2);
  b.write('RIFF', 0); b.writeUInt32LE(36 + n * 2, 4); b.write('WAVE', 8);
  b.write('fmt ', 12); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22);
  b.writeUInt32LE(SR, 24); b.writeUInt32LE(SR * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34);
  b.write('data', 36); b.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) b.writeInt16LE(Math.round(Math.max(-1, Math.min(1, x[i])) * 32767), 44 + i * 2);
  return b;
}

function main() {
  const indexPath = path.join(OUT, 'index.json');
  const force = process.argv.includes('--force');
  if (!force && fs.existsSync(indexPath)) {
    try {
      const idx = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
      if (idx.version === VERSION && idx.sounds.every((s) => fs.existsSync(path.join(OUT, s.file)))) return; // up to date
    } catch {}
  }
  fs.mkdirSync(OUT, { recursive: true });
  for (const f of fs.readdirSync(OUT)) if (/\.wav$/i.test(f)) fs.unlinkSync(path.join(OUT, f));
  const list = [];
  const t0 = Date.now();
  SOUNDS.forEach((s, i) => {
    seed = 1000 + i * 7919; // each sound gets its own repeatable randomness
    let x = s.fn();
    for (let k = 0; k < x.length; k++) if (!Number.isFinite(x[k])) x[k] = 0;
    if (!s.loop) x = fadeEnds(trimTail(x, -66), 0.0005, 0.03);
    const file = s.id + '.wav';
    fs.writeFileSync(path.join(OUT, file), wav(x));
    list.push({ id: s.id, name: s.name, category: s.category, file, loop: !!s.loop, duration: +(x.length / SR).toFixed(3) });
  });
  fs.writeFileSync(indexPath, JSON.stringify({ version: VERSION, sounds: list }, null, 1));
  console.log(`Made ${list.length} sound effects in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
}
main();
