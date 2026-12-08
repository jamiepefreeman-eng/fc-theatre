// Spotify remote for Theatre Control (main process).
// Controls the Spotify app on this computer (or any Spotify Connect device) through the
// Spotify Web API. Audio stays in Spotify — Theatre Control only sends play / pause / volume.
// Sign-in uses Authorization Code + PKCE with a loopback redirect, so no client secret is
// ever stored: the user pastes the Client ID of their own Spotify developer app.
'use strict';
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');

const SCOPES = ['user-read-playback-state', 'user-modify-playback-state', 'user-read-currently-playing', 'playlist-read-private', 'playlist-read-collaborative'];
const API = process.env.FC_SPOTIFY_API || 'https://api.spotify.com/v1';
const ACCOUNTS = process.env.FC_SPOTIFY_ACCOUNTS || 'https://accounts.spotify.com';
const b64url = (buf) => buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Accepts spotify:playlist:ID, https://open.spotify.com/playlist/ID?si=…, open.spotify.com/intl-xx/track/ID
function toUri(s) {
  s = String(s || '').trim();
  if (!s) return '';
  if (/^spotify:(track|album|playlist|artist|episode|show):[A-Za-z0-9]+$/.test(s)) return s;
  const m = s.match(/open\.spotify\.com\/(?:intl-[a-z-]+\/)?(track|album|playlist|artist|episode|show)\/([A-Za-z0-9]+)/);
  return m ? `spotify:${m[1]}:${m[2]}` : '';
}

class SpotifyWeb {
  constructor({ file, safeStorage, openExternal, onEvent }) {
    this.file = file;
    this.safe = safeStorage;
    this.openExternal = openExternal;
    this.onEvent = onEvent || (() => {});
    this.cfg = { clientId: '', refresh: '', deviceId: '', user: null, mode: '' };
    this.access = null; // { token, exp }
    this.fadeId = 0;
    this.lastVolume = null;
    this.pendingAuth = null;
    this.load();
  }

  // ── settings on disk (refresh token encrypted where the OS allows it) ──
  load() {
    try {
      const j = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      let refresh = '';
      if (j.refreshEnc && this.safe?.isEncryptionAvailable()) refresh = this.safe.decryptString(Buffer.from(j.refreshEnc, 'base64'));
      else if (j.refresh) refresh = j.refresh;
      this.cfg = { clientId: j.clientId || '', refresh, deviceId: j.deviceId || '', user: j.user || null, mode: j.mode || '' };
    } catch {}
  }
  save() {
    const out = { clientId: this.cfg.clientId, deviceId: this.cfg.deviceId, user: this.cfg.user, mode: this.cfg.mode };
    if (this.cfg.refresh) {
      if (this.safe?.isEncryptionAvailable()) out.refreshEnc = this.safe.encryptString(this.cfg.refresh).toString('base64');
      else out.refresh = this.cfg.refresh;
    }
    try {
      fs.writeFileSync(this.file, JSON.stringify(out, null, 1));
    } catch {}
  }
  status() {
    return { clientId: this.cfg.clientId, connected: !!this.cfg.refresh, user: this.cfg.user, deviceId: this.cfg.deviceId, hostname: os.hostname() };
  }
  setClientId(id) {
    id = String(id || '').trim();
    if (id !== this.cfg.clientId) {
      this.cfg.clientId = id;
      this.cfg.refresh = '';
      this.cfg.user = null;
      this.access = null;
    }
    this.save();
    return this.status();
  }
  setDevice(id) {
    this.cfg.deviceId = id || '';
    this.save();
    return this.status();
  }
  disconnect() {
    this.cfg.refresh = '';
    this.cfg.user = null;
    this.access = null;
    this.save();
    this.onEvent({ type: 'status', status: this.status() });
    return this.status();
  }

  // ── sign-in: open the browser, catch the redirect on 127.0.0.1 ──
  async connect() {
    if (!/^[0-9a-f]{32}$/i.test(this.cfg.clientId)) throw new Error('Paste your Spotify Client ID first (32 letters and numbers)');
    if (this.pendingAuth) this.pendingAuth.cancel();
    const verifier = b64url(crypto.randomBytes(64));
    const challenge = b64url(crypto.createHash('sha256').update(verifier).digest());
    const state = b64url(crypto.randomBytes(16));
    const result = await new Promise((resolve, reject) => {
      let done = false;
      const finish = (err, v) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        setTimeout(() => server.close(), 500);
        this.pendingAuth = null;
        err ? reject(err) : resolve(v);
      };
      const page = (title, msg) =>
        `<!doctype html><meta charset="utf-8"><title>${title}</title><body style="font:16px system-ui;background:#121212;color:#eee;display:grid;place-items:center;height:100vh;margin:0"><div style="text-align:center"><h2 style="color:#CF8035">${title}</h2><p>${msg}</p></div>`;
      const server = http.createServer((req, res) => {
        const u = new URL(req.url, 'http://127.0.0.1');
        if (u.pathname !== '/callback') {
          res.writeHead(404).end();
          return;
        }
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        if (u.searchParams.get('state') !== state) {
          res.end(page('Something went wrong', 'Please try connecting again from Theatre Control.'));
          return finish(new Error('Sign-in was interrupted — please try again'));
        }
        if (u.searchParams.get('error')) {
          res.end(page('Not connected', 'Spotify access was not allowed. You can close this tab.'));
          return finish(new Error(u.searchParams.get('error') === 'access_denied' ? 'Spotify access was not allowed' : u.searchParams.get('error')));
        }
        res.end(page('Connected to Theatre Control', 'You can close this tab and go back to Theatre Control.'));
        finish(null, { code: u.searchParams.get('code'), redirect: `http://127.0.0.1:${server.address().port}/callback` });
      });
      const timer = setTimeout(() => finish(new Error('Sign-in timed out — please try again')), 5 * 60 * 1000);
      this.pendingAuth = { cancel: () => finish(new Error('cancelled')) };
      server.on('error', (e) => finish(e));
      server.listen(0, '127.0.0.1', () => {
        const redirect = `http://127.0.0.1:${server.address().port}/callback`;
        const q = new URLSearchParams({
          client_id: this.cfg.clientId,
          response_type: 'code',
          redirect_uri: redirect,
          code_challenge_method: 'S256',
          code_challenge: challenge,
          scope: SCOPES.join(' '),
          state,
        });
        this.openExternal(`${ACCOUNTS}/authorize?${q}`);
      });
    });
    const tok = await this._tokenRequest({ grant_type: 'authorization_code', code: result.code, redirect_uri: result.redirect, client_id: this.cfg.clientId, code_verifier: verifier });
    this._takeToken(tok);
    const me = await this.api('GET', '/me');
    this.cfg.user = me && !me.error ? { name: me.display_name || me.id, product: me.product || '' } : null;
    this.save();
    this.onEvent({ type: 'status', status: this.status() });
    return this.status();
  }

  async _tokenRequest(params) {
    const r = await fetch(`${ACCOUNTS}/api/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(params),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) {
      const msg = j.error_description || j.error || `HTTP ${r.status}`;
      throw new Error(/invalid_client/i.test(j.error || '') ? 'Spotify didn’t recognise that Client ID' : /redirect/i.test(msg) ? 'Spotify rejected the redirect address — add http://127.0.0.1/callback to your Spotify app' : msg);
    }
    return j;
  }
  _takeToken(t) {
    this.access = { token: t.access_token, exp: Date.now() + (t.expires_in - 60) * 1000 };
    if (t.refresh_token) this.cfg.refresh = t.refresh_token;
    this.save();
  }
  async _token() {
    if (this.access && Date.now() < this.access.exp) return this.access.token;
    if (!this.cfg.refresh) throw new Error('Not connected to Spotify');
    try {
      this._takeToken(await this._tokenRequest({ grant_type: 'refresh_token', refresh_token: this.cfg.refresh, client_id: this.cfg.clientId }));
    } catch (e) {
      if (/invalid_grant|revoked/i.test(e.message)) this.disconnect();
      throw e;
    }
    return this.access.token;
  }

  // ── Web API ──
  async api(method, path, body, retry = true) {
    const token = await this._token();
    const r = await fetch(API + path, {
      method,
      headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (r.status === 401 && retry) {
      this.access = null;
      return this.api(method, path, body, false);
    }
    if (r.status === 204 || r.status === 202) return {};
    const text = await r.text();
    let j = {};
    try {
      j = text ? JSON.parse(text) : {};
    } catch {}
    if (!r.ok) {
      const reason = j.error?.reason || '';
      let msg = j.error?.message || `Spotify error ${r.status}`;
      if (r.status === 429) msg = 'Spotify says slow down — try again in a moment';
      else if (reason === 'PREMIUM_REQUIRED' || /premium/i.test(msg)) msg = 'Spotify Premium is needed to control playback';
      else if (reason === 'NO_ACTIVE_DEVICE' || /no active device/i.test(msg)) msg = 'NO_DEVICE';
      else if (r.status === 403) msg = `Spotify refused: ${msg}`;
      return { error: msg, status: r.status };
    }
    return j;
  }

  // Pick the device to control: chosen one, else the active one, else this computer's Spotify app
  async device({ wake = true } = {}) {
    let list = (await this.api('GET', '/me/player/devices')).devices || [];
    if (!list.length && wake) {
      // Spotify isn't open (or isn't signed in) on any device: try opening the app here
      this.openExternal('spotify:');
      for (let i = 0; i < 10 && !list.length; i++) {
        await sleep(1200);
        list = (await this.api('GET', '/me/player/devices')).devices || [];
      }
    }
    if (!list.length) return null;
    const host = os.hostname().toLowerCase().replace(/\.local$/, '');
    return (
      list.find((d) => d.id === this.cfg.deviceId) ||
      list.find((d) => d.is_active) ||
      list.find((d) => d.type === 'Computer' && d.name.toLowerCase().includes(host)) ||
      list.find((d) => d.type === 'Computer') ||
      list[0]
    );
  }

  async _withDevice(fn) {
    const d = await this.device();
    if (!d) return { error: 'Open Spotify on this computer (and sign in) — Theatre Control couldn’t find it' };
    const r = await fn(d);
    if (r && r.error === 'NO_DEVICE') {
      // device asleep: wake it with a transfer, then try once more
      await this.api('PUT', '/me/player', { device_ids: [d.id], play: false });
      await sleep(600);
      const r2 = await fn(d);
      if (r2 && r2.error === 'NO_DEVICE') return { error: 'Spotify isn’t responding — click play once in the Spotify app, then try again' };
      return r2;
    }
    return r;
  }

  _playBody(uri) {
    uri = toUri(uri);
    if (!uri) return undefined;
    return /^spotify:(track|episode):/.test(uri) ? { uris: [uri] } : { context_uri: uri };
  }

  async setVolume(pct, deviceId) {
    pct = Math.max(0, Math.min(100, Math.round(pct)));
    return this.api('PUT', `/me/player/volume?volume_percent=${pct}${deviceId ? `&device_id=${deviceId}` : ''}`);
  }

  // Smooth-ish fades: Spotify only takes whole-percent volume, a few times a second
  async fade(to, sec, { pauseAfter = false, restoreTo = null, deviceId } = {}) {
    const id = ++this.fadeId;
    const st = await this.api('GET', '/me/player');
    const live = st?.device?.volume_percent ?? this.lastVolume ?? 70;
    // the level before an earlier fade-out, if that one is still waiting to put it back
    const from = live;
    const restoreLevel = this.pendingRestore ?? live;
    this.pendingRestore = null;
    if (st?.device?.supports_volume === false) {
      if (pauseAfter) await this.api('PUT', '/me/player/pause');
      return { error: 'This Spotify device doesn’t allow volume control' };
    }
    const steps = Math.max(1, Math.min(40, Math.round(sec * 5)));
    for (let k = 1; k <= steps; k++) {
      if (id !== this.fadeId) return { cancelled: true };
      const t = k / steps;
      // equal-power-ish curve so it sounds even rather than dropping off at the end
      const v = to < from ? from * Math.cos((t * Math.PI) / 2) + to * Math.sin((t * Math.PI) / 2) : from + (to - from) * Math.sin((t * Math.PI) / 2);
      const r = await this.setVolume(v, deviceId || st?.device?.id);
      if (r.error) return r;
      if (k < steps) await sleep((sec * 1000) / steps);
    }
    if (pauseAfter && id === this.fadeId) {
      await this.api('PUT', '/me/player/pause');
      // put the volume back so the next Play isn't silent — but only once Spotify has really
      // stopped, plus a moment, or the tail end plays at full volume (a blip)
      const back = restoreTo ?? restoreLevel;
      this.pendingRestore = back;
      for (let i = 0; i < 8; i++) {
        await sleep(250);
        const s2 = await this.api('GET', '/me/player');
        if (!s2 || s2.error || !s2.is_playing) break;
      }
      await sleep(1500);
      if (id === this.fadeId && this.pendingRestore === back) {
        await this.setVolume(back, deviceId || st?.device?.id);
        this.pendingRestore = null;
      }
    }
    return {};
  }

  // ── one entry point for the renderer ──
  async cmd(a) {
    try {
      switch (a.action) {
        case 'state': {
          const s = await this.api('GET', '/me/player?additional_types=episode');
          if (s.device?.volume_percent != null) this.lastVolume = s.device.volume_percent;
          return s;
        }
        case 'devices':
          return await this.api('GET', '/me/player/devices');
        case 'transfer':
          this.setDevice(a.deviceId);
          return await this.api('PUT', '/me/player', { device_ids: [a.deviceId], play: !!a.play });
        case 'openApp':
          this.openExternal('spotify:');
          return {};
        case 'play': // uri optional: no uri = resume
          this.fadeId++;
          return await this._withDevice(async (d) => {
            const vol = a.volume != null ? a.volume : this.pendingRestore;
            this.pendingRestore = null;
            if (vol != null) await this.setVolume(vol, d.id);
            return this.api('PUT', `/me/player/play?device_id=${d.id}`, this._playBody(a.uri));
          });
        case 'pause':
          this.fadeId++;
          return await this.api('PUT', '/me/player/pause');
        case 'next':
          return await this.api('POST', '/me/player/next');
        case 'previous':
          return await this.api('POST', '/me/player/previous');
        case 'shuffle':
          return await this.api('PUT', `/me/player/shuffle?state=${a.on ? 'true' : 'false'}`);
        case 'repeat':
          return await this.api('PUT', `/me/player/repeat?state=${a.mode || 'off'}`);
        case 'seek':
          return await this.api('PUT', `/me/player/seek?position_ms=${Math.max(0, Math.round(a.ms || 0))}`);
        case 'volume':
          this.fadeId++;
          this.pendingRestore = null;
          return await this.setVolume(a.pct);
        case 'fadeTo':
          return await this.fade(a.pct, a.sec || 0);
        case 'fadeOut':
          return await this.fade(0, a.sec ?? 5, { pauseAfter: true });
        case 'fadeIn':
          // start silent, then bring it up
          return await this._withDevice(async (d) => {
            this.fadeId++;
            const st = await this.api('GET', '/me/player');
            const target = a.pct ?? this.pendingRestore ?? st?.device?.volume_percent ?? this.lastVolume ?? 70;
            this.pendingRestore = null;
            await this.setVolume(0, d.id);
            const r = await this.api('PUT', `/me/player/play?device_id=${d.id}`, this._playBody(a.uri));
            if (r.error) {
              await this.setVolume(target, d.id);
              return r;
            }
            await sleep(400);
            return this.fade(target, a.sec ?? 5, { deviceId: d.id });
          });
        case 'playlists': {
          const out = [];
          let url = '/me/playlists?limit=50';
          for (let i = 0; i < 6 && url; i++) {
            const j = await this.api('GET', url);
            if (j.error) return j;
            for (const p of j.items || []) if (p) out.push({ uri: p.uri, name: p.name, owner: p.owner?.display_name || '', image: p.images?.[p.images.length - 1]?.url || p.images?.[0]?.url || '', count: p.items?.total ?? p.tracks?.total ?? null });
            url = j.next ? j.next.replace(API, '') : null;
          }
          return { items: out };
        }
        case 'search': {
          const q = encodeURIComponent(String(a.q || '').slice(0, 100));
          const j = await this.api('GET', `/search?q=${q}&type=track,playlist,album&limit=10`);
          if (j.error) return j;
          const img = (x) => x?.images?.[x.images.length - 1]?.url || x?.images?.[0]?.url || '';
          return {
            items: [
              ...(j.tracks?.items || []).filter(Boolean).map((t) => ({ uri: t.uri, kind: 'Song', name: t.name, owner: (t.artists || []).map((x) => x.name).join(', '), image: img(t.album) })),
              ...(j.playlists?.items || []).filter(Boolean).map((p) => ({ uri: p.uri, kind: 'Playlist', name: p.name, owner: p.owner?.display_name || '', image: img(p) })),
              ...(j.albums?.items || []).filter(Boolean).map((p) => ({ uri: p.uri, kind: 'Album', name: p.name, owner: (p.artists || []).map((x) => x.name).join(', '), image: img(p) })),
            ],
          };
        }
        case 'resolve': {
          // name for a pasted link
          const uri = toUri(a.uri);
          if (!uri) return { error: 'That isn’t a Spotify link' };
          const [, kind, id] = uri.split(':');
          const j = await this.api('GET', `/${kind}s/${id}`);
          if (j.error) return j;
          return { uri, kind, name: j.name, owner: j.owner?.display_name || (j.artists || []).map((x) => x.name).join(', ') };
        }
        default:
          return { error: 'Unknown Spotify command' };
      }
    } catch (e) {
      return { error: e.message || String(e) };
    }
  }
}

// Name of a song / playlist from its link, without any sign-in (Spotify's public oEmbed)
async function oembedName(uri) {
  const [, kind, id] = uri.split(':');
  try {
    const r = await fetch(`https://open.spotify.com/oembed?url=${encodeURIComponent(`https://open.spotify.com/${kind}/${id}`)}`);
    if (!r.ok) return null;
    const j = await r.json();
    return j.title || null;
  } catch {
    return null;
  }
}

// Picks between controlling the Spotify app directly ('local', no setup) and the
// Web API with the user's own developer app ('web', adds playlists, search, devices).
class Spotify {
  constructor(opts) {
    this.web = new SpotifyWeb(opts);
    const { makeLocal } = require('./spotify-local');
    this.local = makeLocal({ dir: opts.tmpDir, openApp: () => opts.openExternal('spotify:') });
    const m = this.web.cfg.mode;
    this.mode = m === 'web' || m === 'local' ? m : this.web.cfg.refresh ? 'web' : 'local';
    if (!this.local) this.mode = 'web';
    this.onEvent = opts.onEvent || (() => {});
  }
  status() {
    const caps = this.mode === 'local' && this.local ? this.local.caps : { playUri: true, browse: true, devices: true, art: true, name: '' };
    return { ...this.web.status(), mode: this.mode, platform: process.platform, localAvailable: !!this.local, caps };
  }
  setMode(m) {
    if (m === 'local' && !this.local) m = 'web';
    this.mode = m === 'local' ? 'local' : 'web';
    this.web.cfg.mode = this.mode;
    this.web.save();
    this.onEvent({ type: 'status', status: this.status() });
    return this.status();
  }
  setClientId(id) {
    this.web.setClientId(id);
    return this.status();
  }
  setDevice(id) {
    this.web.setDevice(id);
    return this.status();
  }
  async connect() {
    await this.web.connect();
    this.mode = 'web';
    this.web.cfg.mode = 'web';
    this.web.save();
    return this.status();
  }
  disconnect() {
    this.web.disconnect();
    if (this.local) this.mode = 'local';
    this.web.cfg.mode = this.mode;
    this.web.save();
    return this.status();
  }
  async cmd(a) {
    try {
      if (a.action === 'resolve') {
        const uri = toUri(a.uri);
        if (!uri) return { error: 'That isn’t a Spotify link' };
        if (this.mode === 'web' && this.web.cfg.refresh) return this.web.cmd(a);
        const name = await oembedName(uri);
        return { uri, kind: uri.split(':')[1], name: name || '' };
      }
      if (this.mode === 'local' && this.local) {
        if (a.uri) a = { ...a, uri: toUri(a.uri) };
        return await this.local.cmd(a);
      }
      return await this.web.cmd(a);
    } catch (e) {
      return { error: e.message || String(e) };
    }
  }
  stop() {
    if (this.local && this.local.stop) this.local.stop();
  }
}

module.exports = { Spotify, SpotifyWeb, toUri };
