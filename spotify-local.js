// Direct control of the Spotify desktop app on this computer — no Spotify developer app,
// no sign-in, no user limits.
//   Mac:     AppleScript (Spotify's own scripting dictionary): play/pause/skip, play a
//            given song or playlist link, shuffle, repeat, seek, Spotify's volume, now playing.
//   Windows: Windows' system media controls for play/pause/skip/shuffle/repeat/seek and
//            now playing, plus Spotify's slider in the Windows volume mixer for volume and
//            fades. Windows can't tell Spotify *what* to play — it carries on with what's loaded.
'use strict';
const { spawn, execFile } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const URI_RE = /^spotify:(track|album|playlist|artist|episode|show):[A-Za-z0-9]+$/;
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

// volume steps for a fade, on an equal-power-ish curve so it sounds even
function fadeSteps(from, to, sec, perSec) {
  const n = Math.max(1, Math.min(400, Math.round(sec * perSec)));
  const out = [];
  for (let k = 1; k <= n; k++) {
    const t = k / n;
    const v = to < from ? from * Math.cos((t * Math.PI) / 2) + to * Math.sin((t * Math.PI) / 2) : from + (to - from) * Math.sin((t * Math.PI) / 2);
    out.push(Math.round(v));
  }
  return { steps: out, stepMs: (sec * 1000) / n };
}

// ───────────────────────── Mac ─────────────────────────
class LocalMac {
  constructor({ osascript = process.env.FC_OSASCRIPT || 'osascript', openApp } = {}) {
    this.bin = osascript;
    this.openApp = openApp || (() => execFile('open', ['-g', '-a', 'Spotify']));
    this.fadeProc = null;
    this.fadeId = 0;
    this.caps = { playUri: true, browse: false, devices: false, art: true, name: 'Spotify on this Mac' };
  }
  run(script, { track = false } = {}) {
    return new Promise((resolve) => {
      const p = spawn(this.bin, ['-e', script]);
      let out = '';
      let err = '';
      p.stdout.on('data', (d) => (out += d));
      p.stderr.on('data', (d) => (err += d));
      p.on('error', (e) => resolve({ error: e.message }));
      p.on('close', (code, sig) => {
        if (track && this.fadeProc === p) this.fadeProc = null;
        if (sig) return resolve({ cancelled: true });
        if (code !== 0) return resolve({ error: this._explain(err) });
        resolve({ out: out.replace(/\n$/, '') });
      });
      if (track) this.fadeProc = p;
    });
  }
  _explain(err) {
    if (/-1743|not allowed|Not authori[sz]ed/i.test(err)) return 'macOS blocked Theatre Control from controlling Spotify — allow it in System Settings › Privacy & Security › Automation › Theatre Control › Spotify';
    if (/-600|isn.t running/i.test(err)) return 'NOT_RUNNING';
    if (/-1728|Can.t get/i.test(err)) return 'Spotify didn’t understand that — is it signed in?';
    return (err || 'AppleScript error').trim().split('\n').pop();
  }
  cancelFade() {
    this.fadeId++;
    if (this.fadeProc) {
      try {
        this.fadeProc.kill();
      } catch {}
      this.fadeProc = null;
    }
  }
  stop() {
    this.cancelFade();
  }
  async running() {
    const r = await this.run('return application "Spotify" is running');
    return r.out === 'true';
  }
  async ensure() {
    if (await this.running()) return true;
    this.openApp();
    for (let i = 0; i < 15; i++) {
      await sleep(800);
      if (await this.running()) {
        await sleep(1200); // give it a moment to finish starting
        return true;
      }
    }
    return false;
  }
  tell(lines, opts) {
    return this.run(`tell application "Spotify"\n${[].concat(lines).join('\n')}\nend tell`, opts);
  }
  async state() {
    const r = await this.run(`if application "Spotify" is running then
  tell application "Spotify"
    set sep to "\u001f"
    set ps to player state as string
    set vol to sound volume
    set sh to shuffling
    set rp to repeating
    set pos to player position
    try
      set t to current track
      return ps & sep & vol & sep & sh & sep & rp & sep & pos & sep & (name of t) & sep & (artist of t) & sep & (album of t) & sep & (duration of t) & sep & (artwork url of t) & sep & (spotify url of t)
    on error
      return ps & sep & vol & sep & sh & sep & rp & sep & pos
    end try
  end tell
else
  return "notrunning"
end if`);
    if (r.error) return { error: r.error === 'NOT_RUNNING' ? 'Spotify isn’t open' : r.error };
    if (r.out === 'notrunning') return { notRunning: true };
    const [ps, vol, sh, rp, pos, name, artist, album, dur, art, uri] = r.out.split('\u001f');
    const num = (s) => Number(String(s || '').replace(',', '.')) || 0;
    return {
      device: { id: 'local', name: this.caps.name, type: 'Computer', is_active: true, volume_percent: Math.round(num(vol)), supports_volume: true },
      is_playing: ps === 'playing',
      progress_ms: Math.round(num(pos) * 1000),
      shuffle_state: sh === 'true',
      repeat_state: rp === 'true' ? 'context' : 'off',
      item: name ? { name, uri, duration_ms: num(dur), artists: artist ? [{ name: artist }] : [], album: { name: album, images: art ? [{ url: art }] : [] } } : null,
    };
  }
  async fade(to, sec, { pauseAfter = false, playUri = null, startPlay = false, fromZero = false } = {}) {
    this.cancelFade();
    const id = this.fadeId;
    const st = await this.state();
    if (st.error) return st;
    if (st.notRunning && !(await this.ensure())) return { error: 'Couldn’t open Spotify on this Mac' };
    // volume to return to: the level before an earlier fade-out, if that one is still pending
    const cur = this.pendingRestore != null ? this.pendingRestore : st.device ? st.device.volume_percent : 70;
    const live = st.device ? st.device.volume_percent : cur;
    const target = to == null ? cur : to;
    const from = fromZero ? 0 : live;
    const { steps, stepMs } = fadeSteps(from, target, sec, 20);
    if (id !== this.fadeId) return { cancelled: true };
    const lines = [];
    if (fromZero) lines.push('set sound volume to 0');
    if (playUri) lines.push(`play track "${playUri}"`);
    else if (startPlay) lines.push('play');
    if (fromZero || startPlay || playUri) lines.push('delay 0.3');
    lines.push(`repeat with v in {${steps.join(',')}}`, '  set sound volume to v', `  delay ${(stepMs / 1000).toFixed(3)}`, 'end repeat');
    if (pauseAfter) {
      // pause, wait until Spotify has really stopped, then give it a moment more before
      // putting the volume back — otherwise the tail end plays at full volume (a blip)
      lines.push('pause', 'repeat 40 times', '  if player state is not playing then exit repeat', '  delay 0.05', 'end repeat', 'delay 1.5', `set sound volume to ${cur}`);
      this.pendingRestore = cur;
    } else this.pendingRestore = null;
    const r = await this.tell(lines, { track: true });
    if (!r.cancelled) this.pendingRestore = null;
    return r.cancelled ? { cancelled: true } : r.error ? { error: r.error } : {};
  }
  async cmd(a) {
    switch (a.action) {
      case 'state':
        return this.state();
      case 'devices':
        return { devices: [{ id: 'local', name: this.caps.name, type: 'Computer', is_active: true }] };
      case 'openApp':
        this.openApp();
        return {};
    }
    // everything else needs Spotify open
    if (!['pause'].includes(a.action) && !(await this.ensure())) return { error: 'Couldn’t open Spotify on this Mac' };
    const uri = a.uri && URI_RE.test(a.uri) ? a.uri : null;
    let r;
    switch (a.action) {
      case 'play': {
        this.cancelFade();
        const vol = a.volume != null ? a.volume : this.pendingRestore;
        this.pendingRestore = null;
        r = await this.tell([...(vol != null ? [`set sound volume to ${clamp(Math.round(vol), 0, 100)}`] : []), uri ? `play track "${uri}"` : 'play']);
        break;
      }
      case 'pause':
        this.cancelFade();
        r = await this.tell('pause');
        break;
      case 'next':
        r = await this.tell('next track');
        break;
      case 'previous':
        r = await this.tell('previous track');
        break;
      case 'shuffle':
        r = await this.tell(`set shuffling to ${a.on ? 'true' : 'false'}`);
        break;
      case 'repeat':
        r = await this.tell(`set repeating to ${a.mode && a.mode !== 'off' ? 'true' : 'false'}`);
        break;
      case 'seek':
        r = await this.tell(`set player position to ${Math.max(0, (a.ms || 0) / 1000).toFixed(2)}`);
        break;
      case 'volume':
        this.cancelFade();
        this.pendingRestore = null;
        r = await this.tell(`set sound volume to ${clamp(Math.round(a.pct), 0, 100)}`);
        break;
      case 'fadeTo':
        return this.fade(clamp(a.pct ?? 70, 0, 100), a.sec || 0);
      case 'fadeOut':
        return this.fade(0, a.sec ?? 5, { pauseAfter: true });
      case 'fadeIn':
        return this.fade(a.pct != null ? clamp(a.pct, 0, 100) : null, a.sec ?? 5, { fromZero: true, playUri: uri, startPlay: !uri });
      default:
        return { error: 'Not available when controlling Spotify directly' };
    }
    return r.error ? { error: r.error === 'NOT_RUNNING' ? 'Spotify isn’t open' : r.error } : {};
  }
}

// ───────────────────────── Windows ─────────────────────────
const WIN_HOST = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
function Send-Line($o) { [Console]::Out.WriteLine(($o | ConvertTo-Json -Compress -Depth 4)); [Console]::Out.Flush() }
try {
  Add-Type -AssemblyName System.Runtime.WindowsRuntime
  $script:asTask = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation` + '`' + String.raw`1' })[0]
  $null = [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager, Windows.Media.Control, ContentType = WindowsRuntime]
  $null = [Windows.Media.MediaPlaybackAutoRepeatMode, Windows.Media, ContentType = WindowsRuntime]
  Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
namespace FCT {
  [ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")] class MMDeviceEnumeratorCo {}
  [ComImport, Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IMMDeviceEnumerator {
    [PreserveSig] int EnumAudioEndpoints(int dataFlow, int stateMask, out IMMDeviceCollection devices);
  }
  [ComImport, Guid("0BD7A1BE-7A1A-44DB-8397-CC5392387B5E"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IMMDeviceCollection {
    [PreserveSig] int GetCount(out int count);
    [PreserveSig] int Item(int index, out IMMDevice device);
  }
  [ComImport, Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IMMDevice {
    [PreserveSig] int Activate(ref Guid iid, int clsCtx, IntPtr activationParams, [MarshalAs(UnmanagedType.IUnknown)] out object iface);
  }
  [ComImport, Guid("77AA99A0-1BD6-484F-8BC7-2C654C9A9B6F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IAudioSessionManager2 {
    [PreserveSig] int GetAudioSessionControl(IntPtr guid, int flags, out IntPtr ctl);
    [PreserveSig] int GetSimpleAudioVolume(IntPtr guid, int flags, out IntPtr vol);
    [PreserveSig] int GetSessionEnumerator(out IAudioSessionEnumerator e);
  }
  [ComImport, Guid("E2F5BB11-0570-40CA-ACDD-3AA01277DEE8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IAudioSessionEnumerator {
    [PreserveSig] int GetCount(out int count);
    [PreserveSig] int GetSession(int idx, out IAudioSessionControl2 s);
  }
  [ComImport, Guid("bfb7ff88-7239-4fc9-8fa2-07c950be9c6d"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IAudioSessionControl2 {
    [PreserveSig] int GetState(out int s);
    [PreserveSig] int GetDisplayName(out IntPtr n);
    [PreserveSig] int SetDisplayName(IntPtr n, IntPtr g);
    [PreserveSig] int GetIconPath(out IntPtr p);
    [PreserveSig] int SetIconPath(IntPtr p, IntPtr g);
    [PreserveSig] int GetGroupingParam(out Guid g);
    [PreserveSig] int SetGroupingParam(IntPtr g, IntPtr c);
    [PreserveSig] int RegisterAudioSessionNotification(IntPtr n);
    [PreserveSig] int UnregisterAudioSessionNotification(IntPtr n);
    [PreserveSig] int GetSessionIdentifier(out IntPtr id);
    [PreserveSig] int GetSessionInstanceIdentifier(out IntPtr id);
    [PreserveSig] int GetProcessId(out uint pid);
  }
  [ComImport, Guid("87CE5498-68D6-44E5-9215-6DA47EF883D8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface ISimpleAudioVolume {
    [PreserveSig] int SetMasterVolume(float level, ref Guid ctx);
    [PreserveSig] int GetMasterVolume(out float level);
  }
  public static class SpotifyVol {
    static List<ISimpleAudioVolume> cache = new List<ISimpleAudioVolume>();
    static DateTime cachedAt = DateTime.MinValue;
    static List<ISimpleAudioVolume> Find() {
      var list = new List<ISimpleAudioVolume>();
      var pids = new HashSet<uint>();
      foreach (var p in Process.GetProcessesByName("Spotify")) pids.Add((uint)p.Id);
      if (pids.Count == 0) return list;
      var en = (IMMDeviceEnumerator)new MMDeviceEnumeratorCo();
      IMMDeviceCollection col;
      if (en.EnumAudioEndpoints(0, 1, out col) != 0) return list;
      int n; col.GetCount(out n);
      Guid iid = typeof(IAudioSessionManager2).GUID;
      for (int i = 0; i < n; i++) {
        IMMDevice d; if (col.Item(i, out d) != 0) continue;
        object o; if (d.Activate(ref iid, 23, IntPtr.Zero, out o) != 0) continue;
        var mgr = (IAudioSessionManager2)o;
        IAudioSessionEnumerator se; if (mgr.GetSessionEnumerator(out se) != 0) continue;
        int c; se.GetCount(out c);
        for (int k = 0; k < c; k++) {
          IAudioSessionControl2 s; if (se.GetSession(k, out s) != 0) continue;
          uint pid; s.GetProcessId(out pid);
          if (pids.Contains(pid)) list.Add((ISimpleAudioVolume)s);
        }
      }
      return list;
    }
    static List<ISimpleAudioVolume> Get() {
      if (cache.Count == 0 || (DateTime.Now - cachedAt).TotalSeconds > 5) { cache = Find(); cachedAt = DateTime.Now; }
      return cache;
    }
    public static int Set(float v) {
      var g = Guid.Empty; int ok = 0;
      foreach (var s in Get()) { if (s.SetMasterVolume(Math.Max(0f, Math.Min(1f, v)), ref g) == 0) ok++; else cachedAt = DateTime.MinValue; }
      return ok;
    }
    public static float Read() {
      foreach (var s in Get()) { float v; if (s.GetMasterVolume(out v) == 0) return v; cachedAt = DateTime.MinValue; }
      return -1f;
    }
  }
}
'@
} catch { Send-Line @{ fatal = $_.Exception.Message }; exit 1 }
function Await($op, [Type]$t) { $task = $script:asTask.MakeGenericMethod($t).Invoke($null, @($op)); [void]$task.Wait(5000); $task.Result }
$script:mgr = $null
function Session {
  if (-not $script:mgr) { $script:mgr = Await ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager]::RequestAsync()) ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager]) }
  foreach ($s in $script:mgr.GetSessions()) { if ($s.SourceAppUserModelId -match 'spotify') { return $s } }
  return $null
}
function Invoke-Media($op) { $s = Session; if (-not $s) { throw 'nosession' }; return [bool](Await ($op.InvokeReturnAsIs($s)) ([bool])) }
Send-Line @{ ready = $true }
while ($true) {
  $line = [Console]::In.ReadLine()
  if ($line -eq $null) { break }
  $r = $null
  try {
    $r = $line | ConvertFrom-Json
    $res = @{ id = $r.id; ok = $true }
    switch ($r.op) {
      'state' {
        $res.running = (@(Get-Process -Name Spotify -ErrorAction SilentlyContinue).Count -gt 0)
        $s = Session
        $res.session = [bool]$s
        if ($s) {
          $p = Await ($s.TryGetMediaPropertiesAsync()) ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionMediaProperties])
          $i = $s.GetPlaybackInfo(); $t = $s.GetTimelineProperties()
          $res.title = $p.Title; $res.artist = $p.Artist; $res.album = $p.AlbumTitle
          $res.status = [int]$i.PlaybackStatus; $res.shuffle = [bool]$i.IsShuffleActive; $res.repeat = [int]$i.AutoRepeatMode
          $res.pos = [double]$t.Position.TotalMilliseconds; $res.dur = [double]$t.EndTime.TotalMilliseconds
          $res.age = [double]([DateTimeOffset]::Now - $t.LastUpdatedTime).TotalMilliseconds
        }
        $res.vol = [double][FCT.SpotifyVol]::Read()
      }
      'play' { $res.done = Invoke-Media { param($s) $s.TryPlayAsync() } }
      'pause' { $res.done = Invoke-Media { param($s) $s.TryPauseAsync() } }
      'next' { $res.done = Invoke-Media { param($s) $s.TrySkipNextAsync() } }
      'previous' { $res.done = Invoke-Media { param($s) $s.TrySkipPreviousAsync() } }
      'shuffle' { $on = [bool]$r.on; $res.done = Invoke-Media { param($s) $s.TryChangeShuffleActiveAsync($on) } }
      'repeat' { $m = [Windows.Media.MediaPlaybackAutoRepeatMode][int]$r.mode; $res.done = Invoke-Media { param($s) $s.TryChangeAutoRepeatModeAsync($m) } }
      'seek' { $ticks = [long]([double]$r.ms * 10000); $res.done = Invoke-Media { param($s) $s.TryChangePlaybackPositionAsync($ticks) } }
      'setvol' { $res.n = [FCT.SpotifyVol]::Set([float]$r.v) }
      'getvol' { $res.vol = [double][FCT.SpotifyVol]::Read() }
      default { throw ('unknown op ' + $r.op) }
    }
  } catch {
    $id = $null; if ($r) { $id = $r.id }
    $res = @{ id = $id; ok = $false; error = $_.Exception.Message }
  }
  Send-Line $res
}
`;

class LocalWin {
  constructor({ dir = os.tmpdir(), openApp, host = process.env.FC_WINHOST } = {}) {
    this.dir = dir;
    this.openApp = openApp;
    this.hostCmd = host; // for tests: a command that behaves like the PowerShell host
    this.proc = null;
    this.pending = new Map();
    this.seq = 0;
    this.fadeId = 0;
    this.caps = { playUri: false, browse: false, devices: false, art: false, name: 'Spotify on this PC' };
  }
  _start() {
    if (this.proc) return this.ready;
    let file;
    let cmd;
    let args;
    if (this.hostCmd) {
      [cmd, ...args] = this.hostCmd.split(' ');
    } else {
      file = path.join(this.dir, 'fc-theatre-spotify-host.ps1');
      fs.writeFileSync(file, '﻿' + WIN_HOST, 'utf8');
      cmd = 'powershell.exe';
      args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-STA', '-File', file];
    }
    const p = spawn(cmd, args, { windowsHide: true });
    this.proc = p;
    let buf = '';
    this.ready = new Promise((resolve) => {
      this._readyResolve = resolve;
    });
    p.stdout.setEncoding('utf8');
    p.stdout.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (!line) continue;
        let m;
        try {
          m = JSON.parse(line.replace(/^﻿/, ''));
        } catch {
          continue;
        }
        if (m.ready) this._readyResolve(true);
        else if (m.fatal) {
          this.fatal = m.fatal;
          this._readyResolve(false);
        } else if (m.id != null && this.pending.has(m.id)) {
          const { resolve, timer } = this.pending.get(m.id);
          clearTimeout(timer);
          this.pending.delete(m.id);
          resolve(m);
        }
      }
    });
    p.on('error', (e) => {
      this.fatal = e.message;
      this._readyResolve(false);
    });
    p.on('exit', () => {
      this.proc = null;
      for (const { resolve, timer } of this.pending.values()) {
        clearTimeout(timer);
        resolve({ ok: false, error: 'host stopped' });
      }
      this.pending.clear();
      this._readyResolve(false);
    });
    setTimeout(() => this._readyResolve(false), 20000);
    return this.ready;
  }
  async call(op, extra = {}) {
    const ok = await this._start();
    if (!ok || !this.proc) return { ok: false, error: this.fatal ? `Windows media controls aren’t available: ${this.fatal}` : 'Couldn’t start the Windows media helper' };
    const id = ++this.seq;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        resolve({ ok: false, error: 'Windows didn’t answer in time' });
      }, 8000);
      this.pending.set(id, { resolve, timer });
      this.proc.stdin.write(JSON.stringify({ id, op, ...extra }) + '\n');
    });
  }
  stop() {
    if (this.proc) this.proc.kill();
  }
  _err(r) {
    if (r.ok) return null;
    if (/nosession/.test(r.error || '')) return 'NO_SESSION';
    return r.error || 'Windows media control failed';
  }
  async state() {
    const r = await this.call('state');
    if (!r.ok) return { error: this._err(r) };
    if (!r.running) return { notRunning: true };
    const vol = r.vol >= 0 ? Math.round(r.vol * 100) : null;
    const playing = r.status === 4;
    const base = { device: { id: 'local', name: this.caps.name, type: 'Computer', is_active: true, volume_percent: vol, supports_volume: vol != null }, is_playing: playing, shuffle_state: !!r.shuffle, repeat_state: r.repeat === 1 ? 'track' : r.repeat === 2 ? 'context' : 'off' };
    if (!r.session) return { ...base, is_playing: false, item: null, progress_ms: 0 };
    // Windows' timeline is only refreshed on changes: move it on by how long ago that was
    const pos = (r.pos || 0) + (playing ? Math.max(0, r.age || 0) : 0);
    return { ...base, progress_ms: Math.min(pos, r.dur || pos), item: r.title ? { name: r.title, duration_ms: r.dur || 0, artists: r.artist ? [{ name: r.artist }] : [], album: { name: r.album || '', images: [] } } : null };
  }
  async ensureSession() {
    let st = await this.call('state');
    if (st.ok && st.session) return true;
    if (!st.ok) return false;
    if (!st.running && this.openApp) this.openApp();
    for (let i = 0; i < 16; i++) {
      await sleep(800);
      st = await this.call('state');
      if (st.ok && st.session) return true;
    }
    return false;
  }
  async setVol(pct) {
    const r = await this.call('setvol', { v: clamp(pct, 0, 100) / 100 });
    if (!r.ok) return { error: this._err(r) };
    return { n: r.n || 0 };
  }
  async media(op, extra) {
    if (!(await this.ensureSession())) return { error: 'Spotify isn’t open (or Windows hasn’t seen it play yet) — open Spotify and play something once' };
    const r = await this.call(op, extra);
    return r.ok ? {} : { error: this._err(r) };
  }
  async fade(to, sec, { pauseAfter = false, startPlay = false, fromZero = false } = {}) {
    const id = ++this.fadeId;
    const g = await this.call('getvol');
    if (!g.ok) return { error: this._err(g) };
    let live = g.vol >= 0 ? Math.round(g.vol * 100) : null;
    // the level before an earlier fade-out, if that one is still waiting to put it back
    let cur = this.pendingRestore != null ? this.pendingRestore : live;
    this.pendingRestore = null;
    if (startPlay) {
      if (fromZero && cur != null) await this.setVol(0);
      const r = await this.media('play');
      if (r.error) {
        if (fromZero && cur != null) await this.setVol(cur);
        return r;
      }
      if (cur == null) {
        // Spotify's mixer slider only exists once it has made a sound
        await sleep(150);
        const g2 = await this.call('getvol');
        cur = g2.ok && g2.vol >= 0 ? Math.round(g2.vol * 100) : null;
        if (fromZero && cur != null) await this.setVol(0);
      }
    }
    if (cur == null) {
      if (pauseAfter) await this.media('pause');
      return { error: 'Spotify’s volume isn’t in the Windows mixer yet — play something in Spotify once' };
    }
    const target = to == null ? cur : to;
    const { steps, stepMs } = fadeSteps(fromZero ? 0 : live == null ? cur : live, target, sec, 20);
    for (const v of steps) {
      if (id !== this.fadeId) return { cancelled: true };
      const t0 = Date.now();
      await this.setVol(v);
      await sleep(Math.max(0, stepMs - (Date.now() - t0)));
    }
    if (pauseAfter && id === this.fadeId) {
      await this.media('pause');
      // wait until Spotify has really stopped, then a moment more, before restoring the
      // volume — otherwise the tail end plays at full volume (a blip)
      this.pendingRestore = cur;
      for (let i = 0; i < 40; i++) {
        const st = await this.call('state');
        if (!st.ok || st.status !== 4) break;
        await sleep(50);
      }
      await sleep(1500);
      if (id === this.fadeId && this.pendingRestore === cur) {
        await this.setVol(cur);
        this.pendingRestore = null;
      }
    }
    return {};
  }
  async cmd(a) {
    switch (a.action) {
      case 'state':
        return this.state();
      case 'devices':
        return { devices: [{ id: 'local', name: this.caps.name, type: 'Computer', is_active: true }] };
      case 'openApp':
        this.openApp && this.openApp();
        return {};
      case 'play': {
        this.fadeId++;
        const vol = a.volume != null ? a.volume : this.pendingRestore;
        this.pendingRestore = null;
        if (vol != null) await this.setVol(vol);
        const r = await this.media('play');
        return a.uri && !r.error ? { ...r, note: 'On Windows, Spotify plays whatever it has loaded — the link was ignored' } : r;
      }
      case 'pause':
        this.fadeId++;
        return this.media('pause');
      case 'next':
        return this.media('next');
      case 'previous':
        return this.media('previous');
      case 'shuffle':
        return this.media('shuffle', { on: !!a.on });
      case 'repeat':
        return this.media('repeat', { mode: a.mode === 'track' ? 1 : a.mode === 'context' ? 2 : 0 });
      case 'seek':
        return this.media('seek', { ms: a.ms || 0 });
      case 'volume': {
        this.fadeId++;
        this.pendingRestore = null;
        const r = await this.setVol(a.pct);
        return r.error ? r : r.n ? {} : { error: 'Spotify’s volume isn’t in the Windows mixer yet — play something in Spotify once' };
      }
      case 'fadeTo':
        return this.fade(clamp(a.pct ?? 70, 0, 100), a.sec || 0);
      case 'fadeOut':
        return this.fade(0, a.sec ?? 5, { pauseAfter: true });
      case 'fadeIn':
        return this.fade(a.pct != null ? clamp(a.pct, 0, 100) : null, a.sec ?? 5, { fromZero: true, startPlay: true });
      default:
        return { error: 'Not available when controlling Spotify directly' };
    }
  }
}

function makeLocal(opts) {
  if (process.env.FC_LOCAL_PLATFORM === 'darwin' || (!process.env.FC_LOCAL_PLATFORM && process.platform === 'darwin')) return new LocalMac(opts);
  if (process.env.FC_LOCAL_PLATFORM === 'win32' || (!process.env.FC_LOCAL_PLATFORM && process.platform === 'win32')) return new LocalWin(opts);
  return null;
}

module.exports = { LocalMac, LocalWin, makeLocal, fadeSteps, WIN_HOST };
