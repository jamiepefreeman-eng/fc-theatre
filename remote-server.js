// Theatre Control — remote control web server (no external dependencies)
// Phones/tablets on the same network open http://<this computer>:<port>
// and get a live remote. State streams via Server-Sent Events; commands come in via POST.

const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');

const DEFAULT_PORT = 8615;

function lanAddresses() {
  const out = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    for (const a of list || []) {
      if (a.family !== 'IPv4' && a.family !== 4) continue;
      if (a.internal) continue;
      if (a.address.startsWith('169.254.')) continue; // self-assigned, no network
      out.push({ name, address: a.address });
    }
  }
  // Prefer typical home/office ranges first, Wi-Fi/Ethernet before VPNs
  const score = (x) =>
    (/^192\.168\./.test(x.address) ? 0 : /^10\./.test(x.address) ? 1 : /^172\.(1[6-9]|2\d|3[01])\./.test(x.address) ? 2 : 3) +
    (/^(en|eth|wlan|wi-?fi|ethernet)/i.test(x.name) ? 0 : 0.5);
  return out.sort((a, b) => score(a) - score(b));
}

class RemoteServer {
  /**
   * @param {object} o
   * @param {string} o.root      folder containing remote.html
   * @param {string} o.logoPath  PNG served at /logo.png
   * @param {(cmd:object)=>void} o.onCommand
   */
  constructor({ root, logoPath, onCommand }) {
    this.root = root;
    this.logoPath = logoPath;
    this.onCommand = onCommand;
    this.clients = new Set();
    this.state = null;
    this.cues = null;
    this.pin = '';
    this.server = null;
    this.port = null;
  }

  get running() {
    return !!this.server;
  }

  info() {
    const addrs = lanAddresses();
    const host = os.hostname().replace(/\.local$/i, '');
    return {
      running: this.running,
      port: this.port,
      pin: this.pin,
      clients: this.clients.size,
      urls: this.running ? addrs.map((a) => `http://${a.address}:${this.port}`) : [],
      bonjour: this.running && process.platform === 'darwin' ? `http://${host}.local:${this.port}` : null,
    };
  }

  start(port = DEFAULT_PORT, pin = '') {
    this.pin = String(pin || '');
    if (this.server) return Promise.resolve(this.info());
    return new Promise((resolve, reject) => {
      const tryPort = (p, attemptsLeft) => {
        const srv = http.createServer((req, res) => this._handle(req, res));
        srv.once('error', (err) => {
          if (err.code === 'EADDRINUSE' && attemptsLeft > 0) tryPort(p + 1, attemptsLeft - 1);
          else reject(err);
        });
        srv.listen(p, '0.0.0.0', () => {
          this.server = srv;
          this.port = p;
          this._ping = setInterval(() => this._broadcastRaw(': ping\n\n'), 15000);
          resolve(this.info());
        });
      };
      tryPort(port, 10);
    });
  }

  stop() {
    clearInterval(this._ping);
    for (const c of this.clients) {
      try {
        c.end();
      } catch {}
    }
    this.clients.clear();
    const s = this.server;
    this.server = null;
    this.port = null;
    return new Promise((r) => (s ? s.close(() => r()) : r()));
  }

  setPin(pin) {
    this.pin = String(pin || '');
    // Kick existing clients so they re-authenticate
    for (const c of this.clients) {
      try {
        c.end();
      } catch {}
    }
    this.clients.clear();
  }

  // Called by the app with the current live state (small, frequent)
  pushState(state) {
    this.state = state;
    if (state && state.cues) {
      this.cues = state.cues;
    }
    if (this.clients.size) this._broadcastRaw(`event: state\ndata: ${JSON.stringify(state)}\n\n`);
  }

  _broadcastRaw(chunk) {
    for (const c of this.clients) {
      try {
        c.write(chunk);
      } catch {}
    }
  }

  _authed(url) {
    if (!this.pin) return true;
    return url.searchParams.get('pin') === this.pin;
  }

  _handle(req, res) {
    const url = new URL(req.url, 'http://localhost');
    const send = (code, type, body, extra = {}) => {
      res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store', ...extra });
      res.end(body);
    };

    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      fs.readFile(path.join(this.root, 'remote.html'), (err, buf) => (err ? send(500, 'text/plain', 'Remote page missing') : send(200, 'text/html; charset=utf-8', buf)));
      return;
    }
    if (req.method === 'GET' && (url.pathname === '/logo.png' || url.pathname === '/apple-touch-icon.png' || url.pathname === '/favicon.ico')) {
      fs.readFile(this.logoPath, (err, buf) => (err ? send(404, 'text/plain', '') : send(200, 'image/png', buf, { 'Cache-Control': 'max-age=3600' })));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/auth') {
      return send(this._authed(url) ? 200 : 401, 'application/json', JSON.stringify({ ok: this._authed(url), pinRequired: !!this.pin }));
    }
    if (req.method === 'GET' && url.pathname === '/events') {
      if (!this._authed(url)) return send(401, 'text/plain', 'PIN required');
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-store',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      res.write('retry: 1500\n\n');
      if (this.state) res.write(`event: state\ndata: ${JSON.stringify({ ...this.state, cues: this.cues })}\n\n`);
      this.clients.add(res);
      req.on('close', () => this.clients.delete(res));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/cmd') {
      if (!this._authed(url)) return send(401, 'application/json', '{"ok":false,"error":"PIN required"}');
      let body = '';
      req.on('data', (d) => {
        body += d;
        if (body.length > 10000) req.destroy();
      });
      req.on('end', () => {
        let cmd;
        try {
          cmd = JSON.parse(body || '{}');
        } catch {
          return send(400, 'application/json', '{"ok":false}');
        }
        const allowed = ['go', 'pause', 'fadeAll', 'stopAll', 'fire', 'stopCue', 'fadeCue', 'pauseInst', 'standby', 'next', 'prev', 'master', 'fbApply', 'fbFreeze', 'micsHome', 'firePad', 'spotify'];
        if (!allowed.includes(cmd.cmd)) return send(400, 'application/json', '{"ok":false}');
        try {
          this.onCommand(cmd);
        } catch {}
        send(200, 'application/json', '{"ok":true}');
      });
      return;
    }
    send(404, 'text/plain', 'Not found');
  }
}

module.exports = { RemoteServer, lanAddresses, DEFAULT_PORT };
