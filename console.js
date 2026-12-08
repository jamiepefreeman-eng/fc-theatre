// Theatre Control — sound console control over OSC (UDP)
// Supports Behringer/Midas X32, M32 (port 10023) and X Air XR12/XR16/XR18/MR18 (port 10024).
// No external dependencies.

const dgram = require('dgram');
const os = require('os');

const PORTS = { x32: 10023, xair: 10024 };

// ───────── OSC encode / decode ─────────
function padStr(s) {
  const b = Buffer.from(String(s) + '\0', 'utf8');
  const pad = (4 - (b.length % 4)) % 4;
  return Buffer.concat([b, Buffer.alloc(pad)]);
}

function oscMessage(address, args = []) {
  let types = ',';
  const parts = [];
  for (const a of args) {
    if (typeof a === 'string') {
      types += 's';
      parts.push(padStr(a));
    } else if (typeof a === 'object' && a && a.f != null) {
      types += 'f';
      const b = Buffer.alloc(4);
      b.writeFloatBE(a.f);
      parts.push(b);
    } else {
      types += 'i';
      const b = Buffer.alloc(4);
      b.writeInt32BE(a | 0);
      parts.push(b);
    }
  }
  return Buffer.concat([padStr(address), padStr(types), ...parts]);
}

function readStr(buf, off) {
  let end = off;
  while (end < buf.length && buf[end] !== 0) end++;
  const s = buf.toString('utf8', off, end);
  return [s, off + Math.ceil((end - off + 1) / 4) * 4];
}

function parseOsc(buf) {
  try {
    let [address, off] = readStr(buf, 0);
    if (!address.startsWith('/')) return null;
    if (off >= buf.length) return { address, args: [] };
    let types;
    [types, off] = readStr(buf, off);
    const args = [];
    for (const t of types.slice(1)) {
      if (t === 'i') {
        args.push(buf.readInt32BE(off));
        off += 4;
      } else if (t === 'f') {
        args.push(buf.readFloatBE(off));
        off += 4;
      } else if (t === 's') {
        let s;
        [s, off] = readStr(buf, off);
        args.push(s);
      } else if (t === 'b') {
        const len = buf.readInt32BE(off);
        off += 4 + Math.ceil(len / 4) * 4;
        args.push(null);
      }
    }
    return { address, args, types: types.slice(1) };
  } catch {
    return null;
  }
}

const ch2 = (n) => String(n).padStart(2, '0');

// ───────── Console connection ─────────
class ConsoleLink {
  constructor({ onEvent }) {
    this.onEvent = onEvent || (() => {});
    this.sock = null;
    this.type = 'x32';
    this.ip = '';
    this.port = PORTS.x32;
    this.connected = false;
    this.info = null;
    this.lastReply = 0;
    this.timer = null;
    this.discoverResults = null;
    this.paceBatch = 8;
    this.paceMs = 4;
  }

  _ensureSocket() {
    if (this.sock) return this.sock;
    const s = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    s.on('message', (buf, rinfo) => this._onMessage(buf, rinfo));
    s.on('error', (err) => this.onEvent({ type: 'error', message: err.message }));
    s.bind(0, () => {
      try {
        s.setBroadcast(true);
      } catch {}
    });
    this.sock = s;
    return s;
  }

  _send(address, args, ip = this.ip, port = this.port) {
    if (!ip) return;
    const s = this._ensureSocket();
    const msg = oscMessage(address, args);
    s.send(msg, 0, msg.length, port, ip);
  }

  status() {
    return { board: this.type, ip: this.ip, connected: this.connected, info: this.info };
  }

  connect(type, ip) {
    this.disconnect(true);
    this.type = type === 'xair' ? 'xair' : 'x32';
    this.port = PORTS[this.type];
    this.ip = String(ip || '').trim();
    this.connected = false;
    this.info = null;
    this.lastReply = 0;
    this._ensureSocket();
    const tick = () => {
      // /xremote subscribes to change notifications for ~10s; /xinfo doubles as a heartbeat
      this._send('/xremote');
      this._send('/xinfo');
      const alive = Date.now() - this.lastReply < 7000;
      if (alive !== this.connected) {
        this.connected = alive;
        this.onEvent({ type: 'status', ...this.status() });
      }
    };
    tick();
    this.timer = setInterval(tick, 3000);
    // Quick first check so the UI updates fast
    setTimeout(() => {
      const alive = Date.now() - this.lastReply < 7000;
      if (alive !== this.connected) {
        this.connected = alive;
        this.onEvent({ type: 'status', ...this.status() });
      }
    }, 800);
    return this.status();
  }

  disconnect(silent) {
    clearInterval(this.timer);
    clearTimeout(this._verifyTimer);
    if (this._out) this._out.clear();
    if (this._want) this._want.clear();
    this.timer = null;
    const was = this.connected;
    this.connected = false;
    this.ip = '';
    if (!silent && was) this.onEvent({ type: 'status', ...this.status() });
  }

  // Ask the console for channel names + mute states
  queryChannels(channels) {
    for (const n of channels) {
      this._send(`/ch/${ch2(n)}/config/name`);
      this._send(`/ch/${ch2(n)}/mix/on`);
    }
  }

  // DCA names
  queryDcas(count) {
    for (let n = 1; n <= count; n++) this._send(`/dca/${n}/config/name`);
  }
  setDcaName(n, name) {
    this._send(`/dca/${n}/config/name`, [String(name || '').slice(0, 12)]);
  }

  // ── Main LR parametric EQ (used by the anti-feedback engine) ──
  // X32/M32: /main/st/eq/<band>/…   X Air: /lr/eq/<band>/…   (6 bands on both)
  // Values are sent as 0..1 floats:
  //   frequency: log scale 20 Hz – 20 kHz · gain: linear −15…+15 dB · Q: log scale 10 → 0.3
  _mainEqBase() {
    return this.type === 'xair' ? '/lr/eq' : '/main/st/eq';
  }
  setMainEqBand(band, { f, gain, q, type = 2 }) {
    if (!this.ip || band < 1 || band > 6) return false;
    const base = `${this._mainEqBase()}/${band}`;
    const fN = Math.min(1, Math.max(0, Math.log(f / 20) / Math.log(1000)));
    const gN = Math.min(1, Math.max(0, (gain + 15) / 30));
    const qN = Math.min(1, Math.max(0, Math.log(10 / q) / Math.log(10 / 0.3)));
    this._send(`${this._mainEqBase()}/on`, [1]);
    this._send(`${base}/type`, [type]); // 2 = PEQ
    this._send(`${base}/f`, [{ f: fN }]);
    this._send(`${base}/q`, [{ f: qN }]);
    this._send(`${base}/g`, [{ f: gN }]);
    return this.connected;
  }
  // Flatten a band we used (0 dB) so it no longer affects the sound
  clearMainEqBand(band) {
    if (!this.ip || band < 1 || band > 6) return false;
    this._send(`${this._mainEqBase()}/${band}/g`, [{ f: 0.5 }]);
    return this.connected;
  }

  // states: [{ ch, on: bool, dca?: bitmask|null, fader?: 0..1|null, color?: int|null }]
  // The desk drops UDP messages when it gets a big burst (worse over Wi-Fi), so scene
  // changes go through a paced queue, then get read back and resent until they stick.
  apply(states) {
    if (!this.ip) return false;
    for (const st of states) {
      const c = ch2(st.ch);
      if (st.fader != null) this._queue(`/ch/${c}/mix/fader`, { f: Math.min(1, Math.max(0, st.fader)) });
      // when a mic goes live, put it in its DCAs and light its strip first, then unmute;
      // when it goes off, mute first
      if (st.on === false) this._queue(`/ch/${c}/mix/on`, 0, true);
      if (st.dca != null) this._queue(`/ch/${c}/grp/dca`, st.dca | 0, true);
      if (st.color != null) this._queue(`/ch/${c}/config/color`, st.color | 0, true);
      if (st.on === true) this._queue(`/ch/${c}/mix/on`, 1, true);
    }
    this._verifyRound = 0;
    this._drain();
    return this.connected;
  }

  // Queue one value per address; a newer value for the same address replaces an older one
  _queue(address, value, verify) {
    if (!this._out) this._out = new Map();
    if (!this._want) this._want = new Map();
    this._out.delete(address);
    this._out.set(address, value);
    if (verify) this._want.set(address, value);
    else this._want.delete(address);
  }

  _drain() {
    if (this._draining) return;
    this._draining = true;
    const step = () => {
      if (!this.ip || !this._out || !this._out.size) {
        this._draining = false;
        this._scheduleVerify();
        return;
      }
      // ~8 messages every 4 ms (about 2000 a second) keeps the desk's input buffer happy
      let n = 0;
      for (const [addr, v] of this._out) {
        this._out.delete(addr);
        this._send(addr, [v]);
        if (++n >= this.paceBatch) break;
      }
      setTimeout(step, this.paceMs);
    };
    step();
  }

  // Ask the desk what it actually has; _onMessage resends anything that didn't take
  _scheduleVerify() {
    clearTimeout(this._verifyTimer);
    if (!this._want || !this._want.size) return;
    this._verifyTimer = setTimeout(() => {
      if (!this._want.size) return;
      if (this._verifyRound >= 8) {
        const missed = [...this._want.keys()];
        this._want.clear();
        this.onEvent({ type: 'applyFailed', count: missed.length, addresses: missed });
        return;
      }
      if (this._verifyRound > 0) {
        // anything still unconfirmed after a query round gets sent again
        for (const [addr, v] of this._want) this._out.set(addr, v);
      }
      this._verifyRound++;
      const asks = [...this._want.keys()];
      let i = 0;
      const ask = () => {
        for (let n = 0; n < this.paceBatch && i < asks.length; n++, i++) this._send(asks[i]);
        if (i < asks.length) setTimeout(ask, this.paceMs);
        else setTimeout(() => this._drain(), 250);
      };
      ask();
    }, 150);
  }

  _confirm(address, value) {
    if (!this._want || !this._want.has(address)) return;
    const want = this._want.get(address);
    const w = typeof want === 'object' ? want.f : want;
    if (typeof w === 'number' && Math.abs(Number(value) - w) < 0.002) this._want.delete(address);
    else if (this._out) this._out.set(address, want); // desk has something else: send again
  }

  queryColors(channels) {
    for (const n of channels) this._send(`/ch/${ch2(n)}/config/color`);
  }

  queryFaders(channels) {
    for (const n of channels) this._send(`/ch/${ch2(n)}/mix/fader`);
  }

  // ── Copy a channel strip (for mic swaps): ask the console for each setting on `from`,
  // then send the same values to `to`. Settings the desk doesn't have simply don't reply.
  channelPaths() {
    const p = ['config/name', 'config/color', 'config/icon', 'preamp/hpon', 'preamp/hpf', 'preamp/invert', 'grp/mute', 'mix/fader', 'mix/pan', 'mix/st', 'mix/mono', 'mix/mlevel'];
    for (const k of ['on', 'mode', 'thr', 'range', 'attack', 'hold', 'release', 'keysrc']) p.push(`gate/${k}`);
    for (const k of ['on', 'mode', 'det', 'env', 'thr', 'ratio', 'knee', 'mgain', 'attack', 'hold', 'release', 'pos', 'mix', 'auto']) p.push(`dyn/${k}`);
    p.push('eq/on');
    for (let b = 1; b <= 4; b++) for (const k of ['type', 'f', 'g', 'q']) p.push(`eq/${b}/${k}`);
    const buses = this.type === 'xair' ? 6 : 16; // monitor / aux sends
    for (let b = 1; b <= buses; b++) for (const k of ['on', 'level', 'pan', 'type']) p.push(`mix/${ch2(b)}/${k}`);
    return p;
  }

  copyChannel(from, to, waitMs = 600) {
    return new Promise((resolve) => {
      if (!this.ip) return resolve({ copied: 0 });
      const got = new Map();
      this._capture = { prefix: `/ch/${ch2(from)}/`, got };
      for (const rel of this.channelPaths()) this._send(`/ch/${ch2(from)}/${rel}`);
      setTimeout(() => {
        this._capture = null;
        for (const [rel, m] of got) {
          const args = m.args.map((v, i) => (m.types[i] === 'f' ? { f: v } : v));
          this._send(`/ch/${ch2(to)}/${rel}`, args);
        }
        resolve({ copied: got.size });
      }, waitMs);
    });
  }

  // Broadcast /xinfo on both ports and collect replies for ~1.2 s
  discover() {
    return new Promise((resolve) => {
      this._ensureSocket();
      this.discoverResults = new Map();
      const targets = new Set(['255.255.255.255']);
      for (const list of Object.values(os.networkInterfaces())) {
        for (const a of list || []) {
          if ((a.family === 'IPv4' || a.family === 4) && !a.internal && a.netmask) {
            const ip = a.address.split('.').map(Number);
            const mask = a.netmask.split('.').map(Number);
            targets.add(ip.map((o, i) => (o & mask[i]) | (~mask[i] & 255)).join('.'));
          }
        }
      }
      const send = () => {
        for (const t of targets) {
          for (const [type, port] of Object.entries(PORTS)) {
            try {
              this._send('/xinfo', [], t, port);
            } catch {}
          }
        }
      };
      setTimeout(send, 100);
      setTimeout(send, 500);
      setTimeout(() => {
        const res = [...this.discoverResults.values()];
        this.discoverResults = null;
        resolve(res);
      }, 1400);
    });
  }

  _onMessage(buf, rinfo) {
    const m = parseOsc(buf);
    if (!m) return;
    if (m.address === '/xinfo') {
      const [ip, name, model, version] = m.args;
      const type = rinfo.port === PORTS.xair ? 'xair' : 'x32';
      if (this.discoverResults) {
        this.discoverResults.set(rinfo.address + ':' + rinfo.port, { ip: rinfo.address, type, name, model, version });
      }
      if (rinfo.address === this.ip) {
        this.lastReply = Date.now();
        this.info = { name, model, version };
        if (!this.connected) {
          this.connected = true;
          this.onEvent({ type: 'status', ...this.status() });
        }
      }
      return;
    }
    if (rinfo.address !== this.ip) return;
    this.lastReply = Date.now();
    if (m.args.length) this._confirm(m.address, m.args[0]);
    if (this._capture && m.address.startsWith(this._capture.prefix) && m.args.length) {
      this._capture.got.set(m.address.slice(this._capture.prefix.length), m);
    }
    let r;
    if ((r = m.address.match(/^\/ch\/(\d\d)\/config\/name$/))) {
      this.onEvent({ type: 'name', ch: Number(r[1]), name: m.args[0] || '' });
    } else if ((r = m.address.match(/^\/ch\/(\d\d)\/config\/color$/))) {
      this.onEvent({ type: 'color', ch: Number(r[1]), color: m.args[0] | 0 });
    } else if ((r = m.address.match(/^\/ch\/(\d\d)\/mix\/fader$/))) {
      this.onEvent({ type: 'fader', ch: Number(r[1]), value: m.args[0] });
    } else if ((r = m.address.match(/^\/ch\/(\d\d)\/mix\/on$/))) {
      this.onEvent({ type: 'on', ch: Number(r[1]), on: !!m.args[0] });
    } else if ((r = m.address.match(/^\/dca\/(\d)\/config\/name$/))) {
      this.onEvent({ type: 'dcaName', dca: Number(r[1]), name: m.args[0] || '' });
    } else if ((r = m.address.match(/^\/ch\/(\d\d)\/grp\/dca$/))) {
      this.onEvent({ type: 'dca', ch: Number(r[1]), dca: m.args[0] | 0 });
    }
  }

  close() {
    this.disconnect(true);
    if (this.sock) {
      try {
        this.sock.close();
      } catch {}
      this.sock = null;
    }
  }
}

module.exports = { ConsoleLink, oscMessage, parseOsc, PORTS };
