// Theatre Control — anti-feedback engine: input, modes, desk control, practice room and screens.
// The detection itself lives in fb-core.js (pure DSP, shared design with Production Suite).
(function () {
  'use strict';
  const T = window.FCT;
  const { S, engine, toast, markDirty, openModal, esc, fmtHz, fc } = T;
  const D = T.D;
  const { Detector, NotchPlanner } = window.FBCore;
  const $ = (id) => document.getElementById(id);
  const ctx = engine.ctx;
  const SIM = '__sim__';

  // ───────── Settings (this computer) ─────────
  const CFG = (() => {
    const def = { mode: 'off', deviceId: '', channel: 'sum', sens: 0.5, bands: [4, 5, 6] };
    try {
      return { ...def, ...JSON.parse(localStorage.getItem('fc-feedback') || '{}') };
    } catch {
      return def;
    }
  })();
  const saveCfg = () => localStorage.setItem('fc-feedback', JSON.stringify(CFG));
  const MODE_LABEL = { off: 'Off', suggest: 'Suggest', live: 'Live', ringout: 'Ring-out' };

  const st = {
    det: null,
    planner: new NotchPlanner({ bands: CFG.bands }),
    stream: null,
    nodes: [],
    an: null,
    refAn: null,
    frame: null,
    ref: null,
    timer: null,
    frozen: false,
    last: null,
    alert: null, // { f, score, seenAt }
    ignored: [], // [{ f, until }]
    lastHit: new Map(), // track id -> ms
    log: [],
    sim: null,
    level: 0,
    disp: null, // smoothed spectrum for display
    lastWarnToast: 0,
    drawTick: 0,
  };

  const now = () => performance.now();
  const octDist = (a, b) => Math.abs(Math.log2(a / b));

  function log(msg, cls = '') {
    const t = new Date();
    st.log.unshift({ t: t.toTimeString().slice(0, 8), msg, cls });
    if (st.log.length > 80) st.log.pop();
    renderLog();
  }

  // ───────── Practice room: a simulated room with a real feedback loop ─────────
  function buildSim() {
    const sum = ctx.createGain();
    // quiet room tone
    const len = ctx.sampleRate * 2;
    const nb = ctx.createBuffer(1, len, ctx.sampleRate);
    const d = nb.getChannelData(0);
    let b0 = 0,
      b1 = 0;
    for (let i = 0; i < len; i++) {
      const w = Math.random() * 2 - 1;
      b0 = 0.99 * b0 + w * 0.05;
      b1 = 0.5 * b1 + w * 0.15;
      d[i] = (b0 + b1) * 0.02;
    }
    const noise = ctx.createBufferSource();
    noise.buffer = nb;
    noise.loop = true;
    noise.connect(sum);
    noise.start();
    // our cues play into the room, as they would through the PA
    const prog = ctx.createGain();
    prog.gain.value = 0.35;
    engine.master.connect(prog);
    prog.connect(sum);
    // the loop: speakers → room → mics → desk → speakers
    const delay = ctx.createDelay(0.2);
    delay.delayTime.value = 0.011;
    const hp = ctx.createBiquadFilter();
    hp.type = 'highpass';
    hp.frequency.value = 150;
    const lp = ctx.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.value = 8000;
    const rooms = [
      [630, 8, 9],
      [1840, 10, 12],
      [2512, 11, 14],
      [3980, 7, 10],
    ].map(([f, g, q]) => {
      const b = ctx.createBiquadFilter();
      b.type = 'peaking';
      b.frequency.value = f;
      b.gain.value = g;
      b.Q.value = q;
      return b;
    });
    const loop = ctx.createGain();
    const bands = Array.from({ length: 6 }, () => {
      const b = ctx.createBiquadFilter();
      b.type = 'peaking';
      b.frequency.value = 1000;
      b.gain.value = 0;
      b.Q.value = 9;
      return b;
    });
    const clip = ctx.createWaveShaper();
    const curve = new Float32Array(1024);
    for (let i = 0; i < 1024; i++) curve[i] = 0.5 * Math.tanh(((i / 1023) * 2 - 1) * 2);
    clip.curve = curve;
    const chain = [sum, delay, hp, ...rooms, lp, loop, ...bands, clip];
    for (let i = 0; i < chain.length - 1; i++) chain[i].connect(chain[i + 1]);
    clip.connect(sum);
    const listen = ctx.createGain();
    listen.gain.value = 0;
    sum.connect(listen);
    listen.connect(ctx.destination);
    const sim = {
      out: sum,
      setGain(pct) {
        loop.gain.setTargetAtTime(0.05 + (pct / 100) * 0.45, ctx.currentTime, 0.05);
      },
      setBand(band, f, gain, q) {
        const b = bands[band - 1];
        if (!b) return;
        b.frequency.setValueAtTime(f, ctx.currentTime);
        b.Q.setValueAtTime(q, ctx.currentTime);
        b.gain.setTargetAtTime(gain, ctx.currentTime, 0.01);
      },
      clearBand(band) {
        const b = bands[band - 1];
        if (b) b.gain.setTargetAtTime(0, ctx.currentTime, 0.01);
      },
      listen(on) {
        listen.gain.setTargetAtTime(on ? 0.08 : 0, ctx.currentTime, 0.05);
      },
      stop() {
        try {
          noise.stop();
        } catch {}
        try {
          engine.master.disconnect(prog);
        } catch {}
        [...chain, listen, prog].forEach((n) => {
          try {
            n.disconnect();
          } catch {}
        });
      },
    };
    sim.setGain(Number($('fbSimGain').value));
    sim.listen($('fbSimListen').checked);
    return sim;
  }

  // ───────── Input ─────────
  function stopInput() {
    clearInterval(st.timer);
    st.timer = null;
    st.nodes.forEach((n) => {
      try {
        n.disconnect();
      } catch {}
    });
    st.nodes = [];
    if (st.stream) st.stream.getTracks().forEach((t) => t.stop());
    st.stream = null;
    if (st.sim) st.sim.stop();
    st.sim = null;
    st.det = null;
    st.last = null;
    st.alert = null;
    renderStatus();
  }

  async function startInput() {
    stopInput();
    if (CFG.mode === 'off') return;
    await engine.resume().catch(() => {});
    let src;
    try {
      if (CFG.deviceId === SIM) {
        st.sim = buildSim();
        src = st.sim.out;
      } else {
        st.stream = await navigator.mediaDevices.getUserMedia({
          audio: {
            deviceId: CFG.deviceId ? { exact: CFG.deviceId } : undefined,
            echoCancellation: false,
            noiseSuppression: false,
            autoGainControl: false,
            channelCount: { ideal: 2 },
          },
        });
        src = ctx.createMediaStreamSource(st.stream);
        st.nodes.push(src);
        listDevices(); // labels become available once permission is given
      }
    } catch (e) {
      log(`Can’t open the audio input: ${e.message}`, 'bad');
      toast('Feedback: can’t open that audio input — check the device and microphone permission', true, 6000);
      return;
    }
    // Pick the channel(s): L+R mixed down, or one side
    const pick = ctx.createGain();
    pick.channelCount = 1;
    pick.channelCountMode = 'explicit';
    pick.channelInterpretation = 'speakers';
    if (CFG.channel === 'sum') src.connect(pick);
    else {
      const sp = ctx.createChannelSplitter(2);
      src.connect(sp);
      sp.connect(pick, Number(CFG.channel));
      st.nodes.push(sp);
    }
    const an = ctx.createAnalyser();
    an.fftSize = 8192;
    an.smoothingTimeConstant = 0;
    pick.connect(an);
    const sink = ctx.createGain();
    sink.gain.value = 0;
    an.connect(sink);
    sink.connect(ctx.destination); // keeps the graph pulling audio
    st.nodes.push(pick, an, sink);
    st.an = an;
    if (!st.refAn) {
      st.refAn = ctx.createAnalyser();
      st.refAn.fftSize = 8192;
      st.refAn.smoothingTimeConstant = 0;
      engine.master.connect(st.refAn);
    }
    st.frame = new Float32Array(8192);
    st.ref = new Float32Array(8192);
    st.det = new Detector(ctx.sampleRate);
    applySens();
    st.timer = setInterval(tick, 21);
    log(`Listening to ${CFG.deviceId === SIM ? 'the practice room' : $('fbDevice').selectedOptions[0]?.text || 'the default input'} · ${MODE_LABEL[CFG.mode]} mode`, 'info');
    renderStatus();
  }

  function applySens() {
    if (st.det) st.det.setThreshold(85 - CFG.sens * 30); // calm 85 … keen 55
  }

  // ───────── Analysis loop ─────────
  function tick() {
    if (!st.an || !st.det) return;
    st.an.getFloatTimeDomainData(st.frame);
    let pk = 0;
    for (let i = st.frame.length - 1024; i < st.frame.length; i++) pk = Math.max(pk, Math.abs(st.frame[i]));
    st.level = pk > st.level ? pk : st.level * 0.9;
    const playing = engine.instances.size > 0;
    if (playing) st.refAn.getFloatTimeDomainData(st.ref);
    const t = now();
    st.det.setNotched(st.planner.notches.map((n) => n.f));
    const r = st.det.process(st.frame, t, playing ? st.ref : undefined);
    st.last = r;
    handle(r, t);
    if (++st.drawTick % 2 === 0) draw();
  }

  function isIgnored(f, t) {
    st.ignored = st.ignored.filter((x) => x.until > t);
    return st.ignored.some((x) => octDist(x.f, f) < 1 / 6);
  }

  function handle(r, t) {
    for (const fb of r.feedback) {
      if (isIgnored(fb.f, t)) continue;
      if (CFG.mode === 'suggest' || st.frozen) {
        const fresh = !st.alert || octDist(st.alert.f, fb.f) > 1 / 6;
        if (fresh) {
          if (!st.alert || fb.score >= st.alert.score - 5) {
            st.alert = { f: fb.f, score: fb.score, seenAt: t };
            log(`Ring at ${fmtHz(fb.f)} (score ${fb.score})${st.frozen ? ' — frozen, not cutting' : ''}`, 'bad');
          }
        } else {
          st.alert.seenAt = t;
          st.alert.score = Math.max(st.alert.score, fb.score);
        }
        continue;
      }
      // Live / Ring-out: act, at most every 300 ms per ring
      const lh = st.lastHit.get(fb.id) || 0;
      if (t - lh < 300) continue;
      st.lastHit.set(fb.id, t);
      apply(st.planner.hit(fb.f, t, { fixed: CFG.mode === 'ringout' }), fb);
    }
    // A loud steady pure peak we never saw building: ask the operator (never cut automatically)
    const sus = r.tracks.find((x) => x.suspect && !isIgnored(x.f, t));
    if (sus) {
      if (!st.alert) {
        st.alert = { f: sus.f, score: sus.score, seenAt: t, suspect: true };
        log(`Possible ring at ${fmtHz(sus.f)} — loud and steady, but not seen building. Notch it if it’s feedback.`, 'bad');
      } else if (octDist(st.alert.f, sus.f) < 1 / 6) st.alert.seenAt = t;
    }
    if (st.alert && t - st.alert.seenAt > 8000) st.alert = null; // it stopped on its own
    renderAlert();
    renderStatus();
  }

  // ───────── Acting on the desk ─────────
  const onDesk = () => fc.isDesktop && D.status && D.status.connected && CFG.deviceId !== SIM;

  function sendSet(a) {
    if (st.sim) st.sim.setBand(a.band, a.f, a.gain, a.q);
    else if (onDesk()) fc.consoleMainEq(a.band, { f: a.f, gain: a.gain, q: a.q });
    else {
      const t = now();
      if (t - st.lastWarnToast > 10000) {
        toast('Feedback: console not connected — the notch was not sent', true, 5000);
        st.lastWarnToast = t;
      }
      log('Console not connected — notch not sent to the desk', 'bad');
    }
  }
  function sendClear(band) {
    if (st.sim) st.sim.clearBand(band);
    else if (onDesk()) fc.consoleMainEqClear(band);
  }

  function apply(acts, why) {
    let changed = false;
    for (const a of acts) {
      if (a.kind === 'set') {
        sendSet(a);
        changed = true;
        log(`${a.isNew ? 'Notch' : 'Deeper'} ${fmtHz(a.f)} ${a.gain} dB, Q ${a.q} · band ${a.band}${a.fixed ? ' (rung out)' : ''}`, 'lg-act');
      } else if (a.kind === 'clear') {
        sendClear(a.band);
        changed = true;
        log(`Band ${a.band} flattened`, 'info');
      } else if (a.kind === 'max') {
        log(`${fmtHz(a.f)} is already cut −12 dB and still ringing — turn that mic or the system down`, 'bad');
        const t = now();
        if (t - st.lastWarnToast > 8000) {
          toast(`Feedback at ${fmtHz(a.f)} is beyond what a notch can fix — turn down`, true, 6000);
          st.lastWarnToast = t;
        }
      } else if (a.kind === 'full') {
        log(`No free band for ${fmtHz(a.f)} — give it more Main LR bands or clear live notches`, 'bad');
        toast('Feedback: no free EQ band for a new notch', true, 5000);
      }
    }
    if (changed && CFG.mode === 'ringout') saveSceneSet();
    if (changed) renderNotches();
    return changed;
  }

  function sceneKey() {
    return (D && D.current) || 'global';
  }
  function saveSceneSet() {
    if (!S.show.feedback) S.show.feedback = { sets: {} };
    S.show.feedback.sets[sceneKey()] = st.planner.fixedSet();
    markDirty();
  }

  // ───────── Public hooks (called from the app) ─────────
  const api = {
    onScene(id) {
      if (st.det) st.det.sceneChanged(now());
      if (CFG.mode === 'off') return;
      const sets = (S.show.feedback && S.show.feedback.sets) || {};
      const set = CFG.mode === 'ringout' ? sets[id] || [] : sets[id] || sets.global;
      if (!set && CFG.mode !== 'ringout') return;
      const acts = st.planner.loadFixed(set || [], now());
      if (acts.length) {
        apply(acts);
        log(`Scene “${T.micSceneName(id) || id}”: ${set ? set.length : 0} rung-out notch${set && set.length === 1 ? '' : 'es'} loaded`, 'info');
      }
    },
    onGo() {
      if (st.det) st.det.sceneChanged(now());
    },
    applySuggestion() {
      if (!st.alert) return toast('No feedback warning right now');
      const f = st.alert.f;
      st.alert = null;
      apply(st.planner.hit(f, now(), { fixed: false, force: true }));
      renderAlert();
    },
    toggleFreeze() {
      st.frozen = !st.frozen;
      $('fbFreeze').checked = st.frozen;
      log(st.frozen ? 'Frozen — no automatic changes' : 'Unfrozen', 'info');
      toast(st.frozen ? 'Feedback engine frozen' : 'Feedback engine running');
      renderStatus();
    },
    remoteState() {
      return {
        on: CFG.mode !== 'off',
        mode: MODE_LABEL[CFG.mode],
        frozen: st.frozen,
        alert: st.alert ? fmtHz(st.alert.f) : null,
        notches: st.planner.notches.length,
      };
    },
    _st: st,
    _cfg: CFG,
    _setMode: (m) => setMode(m),
  };
  window.FCFeedback = api;

  // Live notches lift after 10 quiet minutes
  setInterval(() => {
    if (CFG.mode === 'live' && !st.frozen) apply(st.planner.release(now()));
  }, 30000);

  // ───────── Screens ─────────
  function setMode(m) {
    const was = CFG.mode;
    CFG.mode = m;
    saveCfg();
    document.querySelectorAll('#fbModeSeg button').forEach((b) => b.classList.toggle('on', b.dataset.mode === m));
    if (m === 'off') stopInput();
    else if (was === 'off' || !st.timer) startInput();
    else log(`${MODE_LABEL[m]} mode`, 'info');
    if (m === 'ringout') toast('Ring-out: raise the mics slowly. Notches are kept and saved with the current mic scene.', false, 6000);
    renderStatus();
  }

  async function listDevices() {
    const sel = $('fbDevice');
    let devs = [];
    try {
      devs = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'audioinput');
    } catch {}
    sel.innerHTML =
      `<option value="">Default input</option><option value="${SIM}">Practice room (simulated feedback)</option>` +
      devs
        .filter((d) => d.deviceId && d.deviceId !== 'default')
        .map((d, i) => `<option value="${esc(d.deviceId)}">${esc(d.label || `Input ${i + 1}`)}</option>`)
        .join('');
    sel.value = CFG.deviceId || '';
    if (sel.value !== (CFG.deviceId || '')) sel.value = '';
  }

  function renderBands() {
    $('fbBands').innerHTML = [1, 2, 3, 4, 5, 6].map((b) => `<label><input type="checkbox" data-band="${b}" ${CFG.bands.includes(b) ? 'checked' : ''} />${b}</label>`).join('');
  }

  function renderStatus() {
    const btn = $('btnFeedback');
    const on = CFG.mode !== 'off' && !!st.timer;
    const r = st.last;
    const bad = on && ((st.alert && !st.alert.suspect) || (r && r.feedback.length));
    const warn = on && !bad && ((r && r.warnings.length) || st.alert);
    btn.classList.toggle('on', on && !bad && !warn);
    btn.classList.toggle('warn', !!warn);
    btn.classList.toggle('bad', !!bad);
    $('fbStrip').hidden = CFG.mode === 'off';
    const tag = $('fbStripMode');
    tag.textContent = st.frozen ? `${MODE_LABEL[CFG.mode].toUpperCase()} · FROZEN` : MODE_LABEL[CFG.mode].toUpperCase();
    tag.classList.toggle('frozen', st.frozen);
    $('fbStripFreeze').textContent = st.frozen ? 'Unfreeze' : 'Freeze';
    const n = st.planner.notches.length;
    $('fbStripInfo').textContent = on ? `${n ? `${n} notch${n === 1 ? '' : 'es'}: ${st.planner.notches.map((x) => fmtHz(x.f)).join(', ')}` : 'No notches'} · ${CFG.deviceId === SIM ? 'practice room' : onDesk() ? 'desk connected' : 'desk not connected'}` : 'Not listening — check the input';
    const desk = $('fbDesk');
    if (CFG.deviceId === SIM) {
      desk.className = 'fb-desk ok';
      desk.textContent = 'Practice room: notches go to the simulated room only, never to your desk.';
    } else if (onDesk()) {
      desk.className = 'fb-desk ok';
      desk.textContent = `Connected to ${D.status.info?.model || 'the console'} — notches go to Main LR EQ bands ${CFG.bands.join(', ')}.`;
    } else {
      desk.className = 'fb-desk bad';
      desk.textContent = 'Console not connected — connect it in Console so notches can reach the desk.';
    }
    $('fbStatusLine').textContent = on ? `threshold ${st.det ? st.det.o.threshold : '—'} · ${r ? r.tracks.length : 0} peaks tracked` : '';
    $('fbSim').hidden = CFG.deviceId !== SIM;
  }

  function renderAlert() {
    const a = st.alert;
    $('fbAlert').hidden = !a;
    if (a) $('fbAlertText').textContent = a.suspect ? `Possible ring ${fmtHz(a.f)}` : `Ringing at ${fmtHz(a.f)}`;
  }

  function renderNotches() {
    const ns = st.planner.notches.slice().sort((a, b) => a.band - b.band);
    $('fbNotches').innerHTML = ns.length
      ? `<table><thead><tr><th>BAND</th><th>FREQ</th><th>CUT</th><th>Q</th><th>KIND</th><th></th></tr></thead><tbody>${ns
          .map(
            (n) =>
              `<tr><td>${n.band}</td><td>${fmtHz(n.f)}</td><td>${n.gain} dB</td><td>${n.q}</td><td class="${n.fixed ? 'fixed' : 'live'}">${n.fixed ? 'Rung out' : 'Live'}</td><td><button class="row-btn" data-fb-remove="${n.band}" title="Remove this notch">✕</button></td></tr>`
          )
          .join('')}</tbody></table>`
      : '<div class="fb-empty">No notches yet.</div>';
    renderStatus();
  }

  function renderLog() {
    if ($('fbModal').hidden) return;
    $('fbLog').innerHTML = st.log.map((l) => `<div class="${l.cls}">${l.t}  ${esc(l.msg)}</div>`).join('') || '<div class="info">Nothing yet.</div>';
  }

  // ───────── Spectrum drawing ─────────
  const xOf = (f, W) => (Math.log(f / 20) / Math.log(1000)) * W;
  const yOf = (db, H, top = 0) => top + ((0 - db) / 100) * (H - top);
  let probe = null;
  function notchCurve(freqs) {
    if (!probe) probe = ctx.createBiquadFilter();
    probe.type = 'peaking';
    const mag = new Float32Array(freqs.length).fill(1),
      tmp = new Float32Array(freqs.length),
      ph = new Float32Array(freqs.length);
    for (const n of st.planner.notches) {
      probe.frequency.value = n.f;
      probe.gain.value = n.gain;
      probe.Q.value = n.q;
      probe.getFrequencyResponse(freqs, tmp, ph);
      for (let i = 0; i < mag.length; i++) mag[i] *= tmp[i];
    }
    return mag;
  }

  function drawSpectrum(cv, mini) {
    if (!cv.offsetWidth) return;
    const dpr = window.devicePixelRatio || 1;
    const W = (cv.width = cv.offsetWidth * dpr),
      H = (cv.height = cv.offsetHeight * dpr);
    const g = cv.getContext('2d');
    g.clearRect(0, 0, W, H);
    const top = mini ? 0 : 18 * dpr;
    if (!mini) {
      g.strokeStyle = '#1d1d1d';
      g.lineWidth = 1;
      g.fillStyle = '#555';
      g.font = `${10 * dpr}px ui-monospace, monospace`;
      for (const f of [50, 100, 200, 500, 1000, 2000, 5000, 10000]) {
        const x = xOf(f, W);
        g.beginPath();
        g.moveTo(x, top);
        g.lineTo(x, H);
        g.stroke();
        g.fillText(f >= 1000 ? `${f / 1000}k` : String(f), x + 3 * dpr, H - 4 * dpr);
      }
      for (const db of [-20, -40, -60, -80]) {
        const y = yOf(db, H, top);
        g.beginPath();
        g.moveTo(0, y);
        g.lineTo(W, y);
        g.stroke();
        g.fillText(`${db}`, 4 * dpr, y - 3 * dpr);
      }
    }
    const det = st.det;
    if (!det) {
      g.fillStyle = '#666';
      g.font = `${12 * dpr}px -apple-system, sans-serif`;
      g.fillText(CFG.mode === 'off' ? 'Off — choose Suggest, Live or Ring-out to start listening' : 'Waiting for audio…', 14 * dpr, H / 2);
      return;
    }
    const bins = det.db.length,
      binHz = det.binHz;
    // smoothed display copy
    if (!st.disp || st.disp.length !== bins) st.disp = new Float32Array(bins).fill(-140);
    for (let k = 0; k < bins; k++) st.disp[k] = det.db[k] > st.disp[k] ? det.db[k] : st.disp[k] - 1.5;
    const line = (arr, color, width, alpha) => {
      g.beginPath();
      let started = false;
      const step = Math.max(1, Math.floor(dpr));
      for (let px = 0; px < W; px += step) {
        const f0 = 20 * Math.pow(1000, px / W),
          f1 = 20 * Math.pow(1000, (px + step) / W);
        let k0 = Math.floor(f0 / binHz),
          k1 = Math.max(k0 + 1, Math.ceil(f1 / binHz));
        let m = -140;
        for (let k = k0; k < k1 && k < bins; k++) if (arr[k] > m) m = arr[k];
        const y = yOf(Math.max(m, -100), H, top);
        started ? g.lineTo(px, y) : g.moveTo(px, y);
        started = true;
      }
      g.globalAlpha = alpha;
      g.strokeStyle = color;
      g.lineWidth = width;
      g.stroke();
      g.globalAlpha = 1;
    };
    if (det.hasRef && !mini) line(det.refDb, '#777', 1 * dpr, 0.5);
    line(st.disp, '#cf8035', (mini ? 1.2 : 1.5) * dpr, 1);
    // notch curve along the top
    if (st.planner.notches.length) {
      const n = Math.floor(W / (2 * dpr));
      const freqs = new Float32Array(n);
      for (let i = 0; i < n; i++) freqs[i] = 20 * Math.pow(1000, i / (n - 1));
      const mag = notchCurve(freqs);
      g.beginPath();
      for (let i = 0; i < n; i++) {
        const x = (i / (n - 1)) * W;
        const dbv = 20 * Math.log10(Math.max(mag[i], 1e-4));
        const y = (mini ? 2 * dpr : top) + (-dbv / 12) * (mini ? 12 : 40) * dpr;
        i ? g.lineTo(x, y) : g.moveTo(x, y);
      }
      g.strokeStyle = '#5aa2e0';
      g.lineWidth = 1.5 * dpr;
      g.stroke();
      if (!mini) {
        g.fillStyle = '#5aa2e0';
        g.font = `${10 * dpr}px ui-monospace, monospace`;
        g.textAlign = 'center';
        for (const nt of st.planner.notches) g.fillText(`${nt.gain}`, xOf(nt.f, W), top + (-nt.gain / 12) * 40 * dpr + 12 * dpr);
        g.textAlign = 'left';
      }
    }
    // rings
    const r = st.last;
    if (r) {
      for (const tr of r.tracks) {
        if (tr.state === 'ok') continue;
        const x = xOf(tr.f, W),
          y = yOf(Math.max(tr.level, -100), H, top);
        g.beginPath();
        g.arc(x, y, (tr.state === 'feedback' ? 7 : 5) * dpr, 0, Math.PI * 2);
        g.strokeStyle = tr.state === 'feedback' ? '#e0524a' : '#e5b33c';
        g.lineWidth = 2 * dpr;
        g.stroke();
        if (!mini) {
          g.fillStyle = tr.state === 'feedback' ? '#ff8a80' : '#e5b33c';
          g.font = `bold ${10 * dpr}px ui-monospace, monospace`;
          g.textAlign = 'center';
          g.fillText(fmtHz(tr.f), x, y - 11 * dpr);
          g.textAlign = 'left';
        }
      }
    }
  }

  function draw() {
    if (!$('fbStrip').hidden) drawSpectrum($('fbMini'), true);
    if (!$('fbModal').hidden) {
      drawSpectrum($('fbSpectrum'), false);
      $('fbInMeter').style.width = Math.max(0, Math.min(100, ((20 * Math.log10(st.level + 1e-6) + 60) / 60) * 100)) + '%';
    }
  }

  // ───────── Wiring ─────────
  $('btnFeedback').addEventListener('click', async () => {
    await listDevices();
    renderBands();
    $('fbSens').value = CFG.sens;
    $('fbChannel').value = CFG.channel;
    $('fbFreeze').checked = st.frozen;
    document.querySelectorAll('#fbModeSeg button').forEach((b) => b.classList.toggle('on', b.dataset.mode === CFG.mode));
    $('fbSimGainV').textContent = $('fbSimGain').value + '%';
    openModal('fbModal');
    renderNotches();
    renderLog();
    draw();
  });
  $('fbStripOpen').addEventListener('click', () => $('btnFeedback').click());
  $('fbModeSeg').addEventListener('click', (e) => {
    const m = e.target.closest('[data-mode]')?.dataset.mode;
    if (m && m !== CFG.mode) setMode(m);
  });
  $('fbFreeze').addEventListener('change', () => api.toggleFreeze());
  $('fbStripFreeze').addEventListener('click', () => api.toggleFreeze());
  $('fbAlertApply').addEventListener('click', () => api.applySuggestion());
  $('fbAlertIgnore').addEventListener('click', () => {
    if (st.alert) {
      st.ignored.push({ f: st.alert.f, until: now() + 60000 });
      log(`Ignoring ${fmtHz(st.alert.f)} for a minute`, 'info');
    }
    st.alert = null;
    renderAlert();
  });
  $('fbDevice').addEventListener('change', (e) => {
    CFG.deviceId = e.target.value;
    saveCfg();
    if (CFG.mode !== 'off') startInput();
    renderStatus();
  });
  $('fbChannel').addEventListener('change', (e) => {
    CFG.channel = e.target.value;
    saveCfg();
    if (CFG.mode !== 'off') startInput();
  });
  $('fbSens').addEventListener('input', (e) => {
    CFG.sens = Number(e.target.value);
    saveCfg();
    applySens();
    renderStatus();
  });
  $('fbBands').addEventListener('change', (e) => {
    const b = Number(e.target.dataset.band);
    if (!b) return;
    const set = new Set(CFG.bands);
    e.target.checked ? set.add(b) : set.delete(b);
    if (!set.size) {
      e.target.checked = true;
      return toast('Leave at least one band for the engine', true);
    }
    CFG.bands = [...set].sort();
    saveCfg();
    apply(st.planner.setBands(CFG.bands));
    renderNotches();
  });
  $('fbNotches').addEventListener('click', (e) => {
    const b = Number(e.target.closest('[data-fb-remove]')?.dataset.fbRemove);
    if (!b) return;
    apply(st.planner.remove(b));
    if (CFG.mode === 'ringout') saveSceneSet();
  });
  $('fbClearLive').addEventListener('click', () => apply(st.planner.clear('live')));
  $('fbClearAll').addEventListener('click', () => {
    if (!confirm('Remove every notch, including the ones rung out for this scene?')) return;
    apply(st.planner.clear('all'));
    if (CFG.mode === 'ringout') saveSceneSet();
  });
  $('fbSimGain').addEventListener('input', (e) => {
    $('fbSimGainV').textContent = e.target.value + '%';
    if (st.sim) st.sim.setGain(Number(e.target.value));
  });
  $('fbSimListen').addEventListener('change', (e) => st.sim && st.sim.listen(e.target.checked));

  // Keep the strip's mini spectrum alive even when the window is closed
  renderStatus();
  if (CFG.mode !== 'off') {
    // browsers need a click before audio input starts; the desktop app doesn't
    const go = () => startInput();
    if (fc.isDesktop) go();
    else document.addEventListener('mousedown', go, { once: true });
  }
})();
