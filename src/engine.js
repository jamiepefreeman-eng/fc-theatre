// Theatre Control — audio engine (Web Audio)
// Signal chain per playing cue:
// source → HPF → low shelf → mid peak → high shelf → LPF → env (fade in/out) → level (fade cues) → volume → pan → master

(function () {
  const MIN_DB = -60;

  const dbToGain = (db) => (db <= MIN_DB ? 0 : Math.pow(10, db / 20));
  const gainToDb = (g) => (g <= 0.001 ? -Infinity : 20 * Math.log10(g));

  function makeCurve(from, to, n = 128) {
    const c = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const t = i / (n - 1);
      // Equal-power style: rises fast / falls slow so fades sound smooth
      const shape = to >= from ? Math.sin((t * Math.PI) / 2) : 1 - Math.cos((t * Math.PI) / 2);
      c[i] = from + (to - from) * shape;
    }
    c[n - 1] = to;
    return c;
  }

  // Ramp an AudioParam from its current value to `to` over `dur` seconds, starting now.
  function rampNow(ctx, param, to, dur) {
    const now = ctx.currentTime;
    if (param.cancelAndHoldAtTime) param.cancelAndHoldAtTime(now);
    else param.cancelScheduledValues(now);
    const from = param.value;
    const t0 = now + 0.002;
    if (!dur || dur < 0.01 || Math.abs(from - to) < 1e-5) {
      param.setValueAtTime(to, t0);
    } else {
      param.setValueCurveAtTime(makeCurve(from, to), t0, dur);
    }
  }

  function rampAt(param, from, to, start, dur) {
    if (dur < 0.01) {
      param.setValueAtTime(to, start);
    } else {
      param.setValueCurveAtTime(makeCurve(from, to), start, dur);
    }
  }

  function defaultEq() {
    return {
      on: true,
      hpf: { on: false, freq: 80 },
      low: { freq: 120, gain: 0, q: 0.7, type: 'shelf' },
      mid: { freq: 1000, gain: 0, q: 1 },
      high: { freq: 8000, gain: 0, q: 0.7, type: 'shelf' },
      lpf: { on: false, freq: 16000 },
    };
  }

  function applyEq(nodes, eq, ctx, smooth = 0.02) {
    const e = eq || defaultEq();
    const on = e.on !== false;
    const t = ctx.currentTime;
    const set = (p, v) => p.setTargetAtTime(v, t, smooth);
    set(nodes.hpf.frequency, on && e.hpf.on ? e.hpf.freq : 10);
    setBandType(nodes, e);
    set(nodes.low.Q, e.low.q ?? 0.7);
    set(nodes.high.Q, e.high.q ?? 0.7);
    set(nodes.low.frequency, e.low.freq);
    set(nodes.low.gain, on ? e.low.gain : 0);
    set(nodes.mid.frequency, e.mid.freq);
    set(nodes.mid.gain, on ? e.mid.gain : 0);
    set(nodes.mid.Q, e.mid.q);
    set(nodes.high.frequency, e.high.freq);
    set(nodes.high.gain, on ? e.high.gain : 0);
    set(nodes.lpf.frequency, on && e.lpf.on ? e.lpf.freq : 22000);
  }

  // Low/high bands can be a shelf or a fully parametric (peaking) band
  function setBandType(nodes, e) {
    const lt = e.low.type === 'peq' ? 'peaking' : 'lowshelf';
    const ht = e.high.type === 'peq' ? 'peaking' : 'highshelf';
    if (nodes.low.type !== lt) nodes.low.type = lt;
    if (nodes.high.type !== ht) nodes.high.type = ht;
  }

  // dB level of an automation line at file time t (straight lines in dB between points)
  function autoDbAt(pts, t) {
    if (!pts.length) return 0;
    if (t <= pts[0].t) return pts[0].db;
    for (let i = 1; i < pts.length; i++) {
      if (t <= pts[i].t) {
        const a = pts[i - 1],
          b = pts[i];
        const f = b.t > a.t ? (t - a.t) / (b.t - a.t) : 1;
        const da = Math.max(a.db, MIN_DB),
          db = Math.max(b.db, MIN_DB);
        return da + (db - da) * f;
      }
    }
    return pts[pts.length - 1].db;
  }

  function makeEqNodes(ctx) {
    const hpf = ctx.createBiquadFilter();
    hpf.type = 'highpass';
    hpf.Q.value = 0.707;
    const low = ctx.createBiquadFilter();
    low.type = 'lowshelf';
    const mid = ctx.createBiquadFilter();
    mid.type = 'peaking';
    const high = ctx.createBiquadFilter();
    high.type = 'highshelf';
    const lpf = ctx.createBiquadFilter();
    lpf.type = 'lowpass';
    lpf.Q.value = 0.707;
    hpf.connect(low);
    low.connect(mid);
    mid.connect(high);
    high.connect(lpf);
    return { hpf, low, mid, high, lpf, input: hpf, output: lpf };
  }

  let instCounter = 0;

  class Instance {
    constructor(engine, cue, buffer, opts = {}) {
      this.engine = engine;
      this.ctx = engine.ctx;
      this.id = ++instCounter;
      this.cueId = cue.id;
      this.cue = cue;
      this.buffer = buffer;
      this.state = 'idle'; // playing | paused | stopping | ended
      this.preview = !!opts.preview;

      const ctx = this.ctx;
      this.eq = makeEqNodes(ctx);
      this.env = ctx.createGain();
      this.level = ctx.createGain();
      this.auto = ctx.createGain(); // volume automation line
      this.vol = ctx.createGain();
      this.pan = ctx.createStereoPanner();
      this.eq.output.connect(this.env);
      this.env.connect(this.level);
      this.level.connect(this.auto);
      this.auto.connect(this.vol);
      this.vol.connect(this.pan);
      this.pan.connect(engine.master);

      this.updateParams(true);
    }

    get inPoint() {
      return Math.max(0, Math.min(this.cue.inPoint || 0, this.buffer.duration - 0.01));
    }
    get outPoint() {
      const o = this.cue.outPoint;
      return o && o > this.inPoint ? Math.min(o, this.buffer.duration) : this.buffer.duration;
    }
    get length() {
      return this.outPoint - this.inPoint;
    }

    // Volume automation: follow the cue's line of points from file-time `offset`,
    // starting at context time `when`. Ramps are split into small steps so the
    // level changes evenly in dB (how ears hear it), not in raw gain.
    _scheduleAuto(offset, when, cancelFrom) {
      const p = this.auto.gain;
      p.cancelScheduledValues(cancelFrom);
      const pts = (this.cue.automation || []).slice().sort((a, b) => a.t - b.t);
      if (!pts.length) {
        p.setValueAtTime(1, Math.max(cancelFrom, this.ctx.currentTime));
        return;
      }
      const end = this.outPoint;
      const times = [offset, ...pts.map((q) => q.t).filter((t) => t > offset && t < end), end];
      const g = (t) => dbToGain(autoDbAt(pts, t));
      p.setValueAtTime(g(offset), when);
      for (let i = 1; i < times.length; i++) {
        const a = times[i - 1],
          b = times[i];
        const steps = Math.max(1, Math.min(24, Math.ceil((b - a) / 0.08)));
        for (let k = 1; k <= steps; k++) {
          const t = a + ((b - a) * k) / steps;
          p.linearRampToValueAtTime(g(t), when + (t - offset));
        }
      }
    }

    // For looping cues: re-arm the automation just before each loop restarts
    _autoLoopTick() {
      if (!this.cue.loop || this.state !== 'playing' || !(this.cue.automation || []).length) return;
      const len = this.length;
      const now = this.ctx.currentTime;
      const firstWrap = this.startCtx + (this.outPoint - this.startOffset);
      const next = now < firstWrap ? firstWrap : firstWrap + Math.ceil((now - firstWrap) / len) * len;
      if (this._autoArmed === next || next - now > 0.3) return;
      this._scheduleAuto(this.inPoint, next + 0.0005, next + 0.0005);
      this._autoArmed = next;
    }

    updateParams(immediate) {
      const c = this.cue;
      if (!immediate && this.state === 'playing' && this.src) {
        const now = this.ctx.currentTime + 0.02;
        const pos = this.position() + 0.02;
        if (pos < this.outPoint) this._scheduleAuto(pos, now, this.ctx.currentTime);
        this._autoArmed = null;
      }
      const t = this.ctx.currentTime;
      if (immediate) {
        this.vol.gain.value = dbToGain(c.volume ?? 0);
        this.pan.pan.value = c.pan ?? 0;
      } else {
        this.vol.gain.setTargetAtTime(dbToGain(c.volume ?? 0), t, 0.03);
        this.pan.pan.setTargetAtTime(c.pan ?? 0, t, 0.03);
      }
      applyEq(this.eq, c.eq, this.ctx, immediate ? 0.001 : 0.02);
      if (this.src && c.loop) {
        this.src.loopStart = this.inPoint;
        this.src.loopEnd = this.outPoint;
      }
    }

    position() {
      if (this.state === 'paused' || this.state === 'idle') return this.pausedAt ?? this.inPoint;
      let p = this.startOffset + (this.ctx.currentTime - this.startCtx);
      if (this.cue.loop) {
        const len = this.length;
        if (p > this.outPoint) p = this.inPoint + ((p - this.inPoint) % len);
      }
      return Math.min(p, this.outPoint);
    }

    elapsed() {
      return Math.max(0, this.position() - this.inPoint);
    }
    remaining() {
      return this.cue.loop ? Infinity : Math.max(0, this.outPoint - this.position());
    }

    _startSource(offset, firstStart) {
      const ctx = this.ctx;
      const src = ctx.createBufferSource();
      src.buffer = this.buffer;
      src.connect(this.eq.input);
      const when = ctx.currentTime + 0.005;
      const c = this.cue;
      const fadeIn = Math.min(c.fadeIn || 0, this.length);
      const fadeOut = Math.min(c.fadeOut || 0, this.length);

      // Envelope
      const env = this.env.gain;
      env.cancelScheduledValues(0);
      const into = offset - this.inPoint; // seconds already played
      let envNow = 1;
      if (fadeIn > 0 && into < fadeIn) {
        envNow = firstStart ? 0 : Math.sin(((into / fadeIn) * Math.PI) / 2);
      }
      env.setValueAtTime(envNow, ctx.currentTime);
      let tCursor = when;
      if (fadeIn > 0 && into < fadeIn) {
        const d = fadeIn - into;
        rampAt(env, envNow, 1, when, d);
        tCursor = when + d;
      }

      if (c.loop) {
        src.loop = true;
        src.loopStart = this.inPoint;
        src.loopEnd = this.outPoint;
        src.start(when, offset);
      } else {
        const dur = this.outPoint - offset;
        src.start(when, offset, dur);
        if (fadeOut > 0) {
          const foStart = Math.max(tCursor + 0.003, when + dur - fadeOut);
          const foDur = when + dur - foStart;
          if (foDur > 0.01) {
            rampAt(env, 1, 0, foStart, foDur);
          }
        }
      }

      src.onended = () => {
        if (this.src !== src) return; // replaced by pause/resume
        if (this.state === 'playing' || this.state === 'stopping') this._finish();
      };
      this.src = src;
      this.startCtx = when;
      this.startOffset = offset;
      this._autoArmed = null;
      this._scheduleAuto(offset, when, ctx.currentTime);
    }

    play(fromPosition) {
      const offset = fromPosition != null ? Math.max(this.inPoint, Math.min(fromPosition, this.outPoint - 0.01)) : this.inPoint;
      this.state = 'playing';
      this._startSource(offset, fromPosition == null || offset === this.inPoint);
    }

    pause() {
      if (this.state !== 'playing') return;
      this.pausedAt = this.position();
      this.state = 'paused';
      const s = this.src;
      this.src = null;
      try {
        s.stop();
      } catch {}
    }

    resume() {
      if (this.state !== 'paused') return;
      this.state = 'playing';
      this._startSource(this.pausedAt, false);
    }

    stop(fadeTime = 0) {
      if (this.state === 'ended') return;
      this.manualStop = true;
      if (this.state === 'paused' || !fadeTime) {
        this._kill();
        return;
      }
      this.state = 'stopping';
      rampNow(this.ctx, this.env.gain, 0, fadeTime);
      clearTimeout(this._stopTimer);
      this._stopTimer = setTimeout(() => this._kill(), fadeTime * 1000 + 60);
    }

    fadeLevel(db, time, stopAfter) {
      rampNow(this.ctx, this.level.gain, dbToGain(db), time);
      if (stopAfter) {
        this.manualStop = true;
        this.state = this.state === 'playing' ? 'stopping' : this.state;
        clearTimeout(this._stopTimer);
        this._stopTimer = setTimeout(() => this._kill(), time * 1000 + 60);
      }
    }

    _kill() {
      const s = this.src;
      this.src = null;
      try {
        s && s.stop();
      } catch {}
      this._finish();
    }

    _finish() {
      if (this.state === 'ended') return;
      const wasStopped = !!this.manualStop;
      this.state = 'ended';
      clearTimeout(this._stopTimer);
      setTimeout(() => {
        try {
          this.pan.disconnect();
        } catch {}
      }, 100);
      this.engine._onInstanceEnd(this, !wasStopped);
    }
  }

  class Engine {
    constructor() {
      this.ctx = new (window.AudioContext || window.webkitAudioContext)({ latencyHint: 'interactive' });
      this.master = this.ctx.createGain();
      this.masterOut = this.ctx.createGain();
      this.master.connect(this.masterOut);
      this.masterOut.connect(this.ctx.destination);

      // Stereo meter
      this.splitter = this.ctx.createChannelSplitter(2);
      this.masterOut.connect(this.splitter);
      this.meters = [0, 1].map((i) => {
        const a = this.ctx.createAnalyser();
        a.fftSize = 1024;
        this.splitter.connect(a, i);
        return { a, data: new Float32Array(a.fftSize), peak: 0, hold: 0, holdT: 0 };
      });

      setInterval(() => this.instances.forEach((i) => i._autoLoopTick()), 50);
      this.buffers = new Map(); // key -> AudioBuffer
      this.peaks = new WeakMap(); // AudioBuffer -> peaks
      this.instances = new Map(); // id -> Instance
      this.listeners = {};
    }

    on(ev, fn) {
      (this.listeners[ev] = this.listeners[ev] || []).push(fn);
    }
    emit(ev, ...a) {
      (this.listeners[ev] || []).forEach((f) => f(...a));
    }

    async resume() {
      if (this.ctx.state !== 'running') await this.ctx.resume();
    }

    setMasterDb(db) {
      this.master.gain.setTargetAtTime(dbToGain(db), this.ctx.currentTime, 0.03);
    }

    async setOutputDevice(deviceId) {
      if (typeof this.ctx.setSinkId !== 'function') return false;
      try {
        await this.ctx.setSinkId(deviceId || '');
        return true;
      } catch (e) {
        console.warn('setSinkId failed', e);
        return false;
      }
    }

    async decode(key, arrayBuffer) {
      if (this.buffers.has(key)) return this.buffers.get(key);
      const buf = await this.ctx.decodeAudioData(arrayBuffer);
      this.buffers.set(key, buf);
      return buf;
    }

    getBuffer(key) {
      return this.buffers.get(key);
    }

    getPeaks(buffer, buckets = 3000) {
      let p = this.peaks.get(buffer);
      if (p) return p;
      const chs = [];
      for (let c = 0; c < Math.min(buffer.numberOfChannels, 2); c++) chs.push(buffer.getChannelData(c));
      const len = buffer.length;
      const step = Math.max(1, Math.floor(len / buckets));
      const n = Math.ceil(len / step);
      const min = new Float32Array(n);
      const max = new Float32Array(n);
      for (let b = 0; b < n; b++) {
        let lo = 1,
          hi = -1;
        const s0 = b * step,
          s1 = Math.min(len, s0 + step);
        const stride = Math.max(1, Math.floor((s1 - s0) / 200));
        for (const ch of chs) {
          for (let s = s0; s < s1; s += stride) {
            const v = ch[s];
            if (v < lo) lo = v;
            if (v > hi) hi = v;
          }
        }
        min[b] = lo;
        max[b] = hi;
      }
      p = { min, max, n };
      this.peaks.set(buffer, p);
      return p;
    }

    play(cue, bufferKey, opts = {}) {
      const buf = this.buffers.get(bufferKey);
      if (!buf) throw new Error('Audio not loaded');
      const inst = new Instance(this, cue, buf, opts);
      this.instances.set(inst.id, inst);
      inst.play(opts.from);
      this.emit('change');
      return inst;
    }

    instancesOf(cueId) {
      return [...this.instances.values()].filter((i) => i.cueId === cueId && i.state !== 'ended');
    }

    updateCue(cue) {
      for (const i of this.instancesOf(cue.id)) {
        i.cue = cue;
        i.updateParams(false);
      }
    }

    stopCue(cueId, fade = 0) {
      this.instancesOf(cueId).forEach((i) => i.stop(fade));
    }

    fadeCue(cueId, db, time, stopAfter) {
      this.instancesOf(cueId).forEach((i) => i.fadeLevel(db, time, stopAfter));
    }

    stopAll(fade = 0) {
      [...this.instances.values()].forEach((i) => i.stop(fade));
    }

    pauseAll() {
      const playing = [...this.instances.values()].filter((i) => i.state === 'playing');
      if (playing.length) {
        playing.forEach((i) => i.pause());
      } else {
        [...this.instances.values()].filter((i) => i.state === 'paused').forEach((i) => i.resume());
      }
      this.emit('change');
    }

    anyPaused() {
      return [...this.instances.values()].some((i) => i.state === 'paused');
    }

    _onInstanceEnd(inst, natural) {
      this.instances.delete(inst.id);
      this.emit('end', inst, natural);
      this.emit('change');
    }

    readMeters() {
      const now = performance.now();
      return this.meters.map((m) => {
        m.a.getFloatTimeDomainData(m.data);
        let pk = 0;
        for (let i = 0; i < m.data.length; i++) {
          const v = Math.abs(m.data[i]);
          if (v > pk) pk = v;
        }
        // Ballistics: instant attack, smooth release
        m.peak = pk > m.peak ? pk : m.peak * 0.88;
        if (pk >= m.hold || now - m.holdT > 1200) {
          m.hold = pk;
          m.holdT = now;
        }
        return { level: m.peak, hold: m.hold, clip: pk >= 0.999 };
      });
    }

    // Frequency response of an EQ setting, for drawing the curve
    eqResponse(eq, freqs) {
      if (!this._eqProbe) this._eqProbe = makeEqNodes(this.ctx);
      const nodes = this._eqProbe;
      const e = eq || defaultEq();
      const on = e.on !== false;
      nodes.hpf.frequency.value = on && e.hpf.on ? e.hpf.freq : 10;
      setBandType(nodes, e);
      nodes.low.Q.value = e.low.q ?? 0.7;
      nodes.high.Q.value = e.high.q ?? 0.7;
      nodes.low.frequency.value = e.low.freq;
      nodes.low.gain.value = on ? e.low.gain : 0;
      nodes.mid.frequency.value = e.mid.freq;
      nodes.mid.gain.value = on ? e.mid.gain : 0;
      nodes.mid.Q.value = e.mid.q;
      nodes.high.frequency.value = e.high.freq;
      nodes.high.gain.value = on ? e.high.gain : 0;
      nodes.lpf.frequency.value = on && e.lpf.on ? e.lpf.freq : 22000;
      const mag = new Float32Array(freqs.length).fill(1);
      const tmp = new Float32Array(freqs.length);
      const ph = new Float32Array(freqs.length);
      for (const k of ['hpf', 'low', 'mid', 'high', 'lpf']) {
        nodes[k].getFrequencyResponse(freqs, tmp, ph);
        for (let i = 0; i < mag.length; i++) mag[i] *= tmp[i];
      }
      return mag;
    }
  }

  window.FCAudio = { Engine, dbToGain, gainToDb, defaultEq, MIN_DB, autoDbAt };
})();
