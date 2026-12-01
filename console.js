// FC Theatre — sound console control over OSC (UDP)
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
    return { address, args };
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

  // states: [{ ch, on: bool, dca?: bitmask|null }]
  apply(states) {
    if (!this.ip) return false;
    for (const st of states) {
      this._send(`/ch/${ch2(st.ch)}/mix/on`, [st.on ? 1 : 0]);
      if (st.dca != null) this._send(`/ch/${ch2(st.ch)}/grp/dca`, [st.dca]);
    }
    return this.connected;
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
    let r;
    if ((r = m.address.match(/^\/ch\/(\d\d)\/config\/name$/))) {
      this.onEvent({ type: 'name', ch: Number(r[1]), name: m.args[0] || '' });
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
