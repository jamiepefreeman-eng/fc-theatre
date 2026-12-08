// Theatre Control — Electron main process
// Freeman Creative · 2026

const { app, BrowserWindow, ipcMain, dialog, shell, net, Menu, safeStorage } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { spawn } = require('child_process');
const { RemoteServer } = require('./remote-server');
const { ConsoleLink } = require('./console');
const { Spotify } = require('./spotify');

// The app used to be called "FC Theatre". Keep using its settings folder (sound effects
// library, layout, Spotify setup, recent shows…) so nothing is lost after the rename.
try {
  const oldData = path.join(app.getPath('appData'), 'FC Theatre');
  if (!fs.existsSync(app.getPath('userData')) && fs.existsSync(oldData)) app.setPath('userData', oldData);
} catch {}
// Music/<app>/…: an existing "FC Theatre" folder keeps being used; new installs get "Theatre Control"
function musicRoot() {
  const old = path.join(app.getPath('music'), 'FC Theatre');
  return fs.existsSync(old) ? old : path.join(app.getPath('music'), 'Theatre Control');
}

const isMac = process.platform === 'darwin';
const isWin = process.platform === 'win32';

let win = null;
let pendingOpenFile = null;

// ───────────────────────── Window ─────────────────────────
function createWindow() {
  win = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1100,
    minHeight: 700,
    backgroundColor: '#121212',
    title: 'Theatre Control',
    icon: path.join(__dirname, 'assets', 'icon.png'),
    titleBarStyle: isMac ? 'hiddenInset' : 'default',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      backgroundThrottling: false, // keep audio timing tight when window is in background
    },
  });

  win.loadFile(path.join(__dirname, 'src', 'index.html'));

  // Warn before closing with unsaved changes. Holding the close also cancels a Quit, so
  // the renderer's answer (app:confirm-close) finishes the job and quits the app.
  win.on('close', (e) => {
    if (win.__forceClose || win.webContents.isCrashed()) return;
    e.preventDefault();
    win.webContents.send('app:request-close');
    // if the window can't answer (hung or crashed page), don't trap the user
    clearTimeout(win.__closeTimer);
    win.__closeTimer = setTimeout(() => {
      if (win && !win.isDestroyed() && !win.__answered && win.webContents.isCrashed()) forceQuit();
    }, 4000);
  });
  win.webContents.on('render-process-gone', () => {
    if (quitting) forceQuit();
  });

  win.webContents.on('did-finish-load', () => {
    if (pendingOpenFile) {
      win.webContents.send('show:open-path', pendingOpenFile);
      pendingOpenFile = null;
    }
  });

  // Open external links in the browser, never inside the app
  win.webContents.setWindowOpenHandler(({ url, frameName }) => {
    // the app's own sound effects window: a blank page the main window fills in
    if (frameName === 'fc-sfx' && (url === '' || url === 'about:blank')) {
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          title: 'Sound Effects — Theatre Control',
          backgroundColor: '#171717',
          minWidth: 420,
          minHeight: 300,
          autoHideMenuBar: true,
          icon: path.join(__dirname, 'assets', 'icon.png'),
          // same settings as the main window, so it stays in the same process and the
          // main window can move the pads panel into it directly
        },
      };
    }
    shell.openExternal(url);
    return { action: 'deny' };
  });
  // the pads window goes when the main window does
  win.on('closed', () => BrowserWindow.getAllWindows().forEach((w) => w !== win && !w.isDestroyed() && w.close()));
}

function buildMenu() {
  const send = (ch) => () => win && win.webContents.send(ch);
  const template = [
    ...(isMac ? [{ role: 'appMenu' }] : []),
    {
      label: 'File',
      submenu: [
        { label: 'New Show', accelerator: 'CmdOrCtrl+N', click: send('menu:new') },
        { label: 'Open Show…', accelerator: 'CmdOrCtrl+O', click: send('menu:open') },
        { label: 'Save Show', accelerator: 'CmdOrCtrl+S', click: send('menu:save') },
        { label: 'Save Show As…', accelerator: 'CmdOrCtrl+Shift+S', click: send('menu:saveas') },
        { type: 'separator' },
        { label: 'Collect Show Into One Folder…', click: send('menu:collect') },
        { label: 'Open Backups Folder', click: send('menu:backups') },
        { type: 'separator' },
        { label: 'Import Audio…', accelerator: 'CmdOrCtrl+I', click: send('menu:import') },
        { label: 'Import from YouTube…', accelerator: 'CmdOrCtrl+Y', click: send('menu:youtube') },
        { type: 'separator' },
        isMac ? { role: 'close' } : { role: 'quit' },
      ],
    },
    { role: 'editMenu' },
    {
      label: 'View',
      submenu: [
        { role: 'reload' },
        { role: 'toggleDevTools' },
        { type: 'separator' },
        { label: 'Reset Layout', click: send('menu:reset-layout') },
        { type: 'separator' },
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' },
      ],
    },
    { role: 'windowMenu' },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// macOS: double-clicking a .fcshow file
app.on('open-file', (e, filePath) => {
  e.preventDefault();
  if (win && win.webContents && !win.webContents.isLoading()) {
    win.webContents.send('show:open-path', filePath);
  } else {
    pendingOpenFile = filePath;
  }
});

// Windows: .fcshow passed on the command line
const argFile = process.argv.find((a) => a.toLowerCase().endsWith('.fcshow'));
if (argFile) pendingOpenFile = argFile;

app.whenReady().then(() => {
  // Allow Web MIDI (USB MIDI controllers) and audio output selection in the app window
  const { session } = require('electron');
  const allowed = new Set(['midi', 'midiSysex', 'speaker-selection', 'media']);
  session.defaultSession.setPermissionRequestHandler(async (_wc, perm, cb) => {
    if (!allowed.has(perm)) return cb(false);
    // macOS also asks the person once for audio input (used by the anti-feedback engine)
    if (perm === 'media' && isMac) {
      const { systemPreferences } = require('electron');
      try {
        if (systemPreferences.getMediaAccessStatus('microphone') !== 'granted') {
          return cb(await systemPreferences.askForMediaAccess('microphone'));
        }
      } catch {}
    }
    cb(true);
  });
  session.defaultSession.setPermissionCheckHandler((_wc, perm) => allowed.has(perm));
  buildMenu();
  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

// Theatre Control is a one-window app: closing its window quits it, on Mac too
// (otherwise it lingers in the Dock with no window and looks stuck)
app.on('window-all-closed', () => app.quit());

let quitting = false;
app.on('before-quit', () => {
  quitting = true;
});
function forceQuit() {
  quitting = true;
  for (const w of BrowserWindow.getAllWindows()) {
    w.__forceClose = true;
    if (!w.isDestroyed()) w.destroy();
  }
  app.quit();
}

// ───────────────────────── Files & shows ─────────────────────────
const AUDIO_EXT = ['wav', 'mp3', 'm4a', 'aac', 'aif', 'aiff', 'flac', 'ogg', 'opus', 'webm', 'mp4'];

ipcMain.handle('dialog:import-audio', async () => {
  const r = await dialog.showOpenDialog(win, {
    title: 'Import audio',
    properties: ['openFile', 'multiSelections'],
    filters: [{ name: 'Audio', extensions: AUDIO_EXT }],
  });
  return r.canceled ? [] : r.filePaths;
});

ipcMain.handle('file:read', async (_e, filePath) => {
  const buf = await fs.promises.readFile(filePath);
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
});

ipcMain.handle('file:exists', async (_e, filePath) => {
  try {
    await fs.promises.access(filePath, fs.constants.R_OK);
    return true;
  } catch {
    return false;
  }
});

// ───────────────────────── Sound effects library ─────────────────────────
// Built-in effects ship inside the app (assets/sfx). Sounds you add are copied into
// Music/Theatre Control/Sound Effects so the library keeps working if the originals move.
// A built-in effect placed in a show is copied there too, so the show never points inside the app.
const SFX_BUILTIN = path.join(__dirname, 'assets', 'sfx');
function sfxDir(sub) {
  const d = path.join(musicRoot(), 'Sound Effects', ...(sub ? [sub] : []));
  fs.mkdirSync(d, { recursive: true });
  return d;
}
function uniquePath(dir, name) {
  const ext = path.extname(name);
  const stem = path.basename(name, ext);
  let p = path.join(dir, name);
  for (let k = 2; fs.existsSync(p); k++) p = path.join(dir, `${stem} ${k}${ext}`);
  return p;
}
const safeName = (s) => String(s).replace(/[\\/:*?"<>|]+/g, '-').trim() || 'Sound';

ipcMain.handle('sfx:builtins', async () => {
  try {
    const idx = JSON.parse(await fs.promises.readFile(path.join(SFX_BUILTIN, 'index.json'), 'utf8'));
    return { dir: SFX_BUILTIN, sounds: idx.sounds.map((s) => ({ ...s, path: path.join(SFX_BUILTIN, s.file) })) };
  } catch {
    return { dir: SFX_BUILTIN, sounds: [] };
  }
});

ipcMain.handle('sfx:import', async (_e, paths) => {
  const out = [];
  const dir = sfxDir();
  for (const src of paths || []) {
    try {
      // already in the library folder? use it where it is
      if (path.dirname(path.resolve(src)).startsWith(path.resolve(path.join(musicRoot(), 'Sound Effects')))) {
        out.push({ src, path: src });
        continue;
      }
      const dst = uniquePath(dir, path.basename(src));
      await fs.promises.copyFile(src, dst);
      out.push({ src, path: dst });
    } catch (err) {
      out.push({ src, error: err.message });
    }
  }
  return out;
});

ipcMain.handle('sfx:materialize', async (_e, { file, name }) => {
  const src = path.join(SFX_BUILTIN, path.basename(file));
  const dst = path.join(sfxDir('Built-in'), safeName(name) + path.extname(file));
  try {
    const [a, b] = await Promise.all([fs.promises.stat(src), fs.promises.stat(dst).catch(() => null)]);
    // read + write rather than copyFile: the source sits inside the app's archive
    if (!b || b.size !== a.size) await fs.promises.writeFile(dst, await fs.promises.readFile(src));
    return dst;
  } catch (err) {
    return { error: err.message };
  }
});

ipcMain.handle('sfx:open-folder', () => shell.openPath(sfxDir()));

ipcMain.handle('dialog:locate-file', async (_e, name) => {
  const r = await dialog.showOpenDialog(win, {
    title: `Locate missing file: ${name}`,
    properties: ['openFile'],
    filters: [{ name: 'Audio', extensions: AUDIO_EXT }],
  });
  return r.canceled ? null : r.filePaths[0];
});

ipcMain.handle('show:open', async () => {
  const r = await dialog.showOpenDialog(win, {
    title: 'Open show',
    properties: ['openFile'],
    filters: [{ name: 'Theatre Control Show', extensions: ['fcshow', 'json'] }],
  });
  if (r.canceled) return null;
  return readShow(r.filePaths[0]);
});

ipcMain.handle('show:open-path', async (_e, p) => readShow(p));

async function readShow(p) {
  const text = await fs.promises.readFile(p, 'utf8');
  return { path: p, data: JSON.parse(text) };
}

ipcMain.handle('show:save', async (_e, { path: p, data, saveAs }) => {
  let target = p;
  if (!target || saveAs) {
    const r = await dialog.showSaveDialog(win, {
      title: 'Save show',
      defaultPath: target || path.join(app.getPath('documents'), `${data.name || 'Untitled Show'}.fcshow`),
      filters: [{ name: 'Theatre Control Show', extensions: ['fcshow'] }],
    });
    if (r.canceled) return null;
    target = r.filePath;
  }
  await writeShow(target, data);
  return target;
});

// Write a show safely: to a temporary file first, then swap it in, so a crash mid-save never leaves a broken show
async function writeShow(target, data) {
  // Store media paths relative to the show file too, so a show folder can be moved between computers
  const dir = path.dirname(target);
  for (const c of data.cues || []) {
    if (c.file) c.relFile = path.relative(dir, c.file);
  }
  const tmp = target + '.saving';
  await fs.promises.writeFile(tmp, JSON.stringify(data, null, 2), 'utf8');
  await fs.promises.rename(tmp, target);
}

// ───────── Collect show: copy every audio file into <show folder>/Audio ─────────
ipcMain.handle('show:collect', async (_e, { showPath, files }) => {
  const dir = path.join(path.dirname(showPath), 'Audio');
  await fs.promises.mkdir(dir, { recursive: true });
  const map = {};
  const missing = [];
  let copied = 0,
    bytes = 0;
  for (const { id, file } of files) {
    if (!file) continue;
    try {
      await fs.promises.access(file, fs.constants.R_OK);
    } catch {
      missing.push(path.basename(file));
      continue;
    }
    if (path.resolve(path.dirname(file)) === path.resolve(dir)) {
      map[id] = file; // already collected
      continue;
    }
    const st = await fs.promises.stat(file);
    const ext = path.extname(file);
    const base = path.basename(file, ext);
    let dest = path.join(dir, base + ext);
    for (let n = 2; ; n++) {
      try {
        const ds = await fs.promises.stat(dest);
        if (ds.size === st.size) break; // same file already copied (e.g. two cues share it)
        dest = path.join(dir, `${base} (${n})${ext}`);
      } catch {
        await fs.promises.copyFile(file, dest);
        copied++;
        bytes += st.size;
        break;
      }
    }
    map[id] = dest;
  }
  return { map, copied, bytes, missing, dir };
});

// ───────── Automatic backups ─────────
function backupDir(showPath) {
  return showPath ? path.join(path.dirname(showPath), 'Backups') : path.join(app.getPath('userData'), 'Backups');
}
ipcMain.handle('show:backup', async (_e, { path: showPath, data }) => {
  const dir = backupDir(showPath);
  await fs.promises.mkdir(dir, { recursive: true });
  const base = (showPath ? path.basename(showPath, '.fcshow') : data.name || 'Untitled Show').replace(/[\\/:*?"<>|]/g, '-');
  const d = new Date();
  const stamp = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}${String(d.getMinutes()).padStart(2, '0')}${String(d.getSeconds()).padStart(2, '0')}`;
  const target = path.join(dir, `${base} — backup ${stamp}.fcshow`);
  // Backups keep the same relative paths as the show, so they open from the Backups folder too
  const copy = JSON.parse(JSON.stringify(data));
  for (const c of copy.cues || []) if (c.file) c.relFile = path.relative(dir, c.file);
  await fs.promises.writeFile(target, JSON.stringify(copy, null, 2), 'utf8');
  // keep the newest 20 for this show
  const mine = (await fs.promises.readdir(dir)).filter((f) => f.startsWith(`${base} — backup `) && f.endsWith('.fcshow')).sort();
  for (const old of mine.slice(0, Math.max(0, mine.length - 20))) {
    try {
      await fs.promises.unlink(path.join(dir, old));
    } catch {}
  }
  return target;
});
ipcMain.handle('show:open-backups', async (_e, showPath) => {
  const dir = backupDir(showPath);
  await fs.promises.mkdir(dir, { recursive: true });
  return shell.openPath(dir);
});

ipcMain.handle('path:resolve-rel', async (_e, showPath, rel) => {
  if (!showPath || !rel) return null;
  return path.resolve(path.dirname(showPath), rel);
});

ipcMain.handle('shell:reveal', async (_e, p) => shell.showItemInFolder(p));
ipcMain.handle('shell:open-external', async (_e, url) => {
  if (/^https?:\/\//i.test(url)) shell.openExternal(url);
});

ipcMain.handle('app:confirm-close', () => {
  if (win) {
    win.__answered = true;
    win.__forceClose = true;
    win.close();
  }
  // closing the main window always ends the app (also completes a Quit that the
  // unsaved-changes check had to hold up)
  setTimeout(() => app.quit(), 0);
});
// the person chose to keep the window open: a Quit in progress is cancelled
ipcMain.handle('app:cancel-close', () => {
  quitting = false;
});

// The operating system's current UTC offset in minutes (east positive).
// Asked from the OS itself because the app's built-in time-zone rules can be older
// than recent changes (e.g. Manitoba's permanent UTC−5 from Nov 2026).
ipcMain.handle('clock:os-offset', () =>
  new Promise((resolve) => {
    const done = (v) => resolve(Number.isFinite(v) ? v : null);
    try {
      if (isWin) {
        const p = spawn('powershell.exe', ['-NoProfile', '-Command', '[int][System.TimeZoneInfo]::Local.GetUtcOffset([DateTime]::UtcNow).TotalMinutes'], { windowsHide: true });
        let out = '';
        p.stdout.on('data', (d) => (out += d));
        p.on('close', () => done(parseInt(out.trim(), 10)));
        p.on('error', () => done(null));
      } else {
        const p = spawn('date', ['+%z']);
        let out = '';
        p.stdout.on('data', (d) => (out += d));
        p.on('close', () => {
          const m = out.trim().match(/^([+-])(\d\d)(\d\d)$/);
          done(m ? (m[1] === '-' ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3])) : null);
        });
        p.on('error', () => done(null));
      }
    } catch {
      done(null);
    }
  })
);

ipcMain.handle('app:info', () => ({
  platform: process.platform,
  version: app.getVersion(),
  downloadsDir: ytDownloadDir(),
}));

// ───────────────────────── YouTube import (yt-dlp) ─────────────────────────
function binDir() {
  const d = path.join(app.getPath('userData'), 'bin');
  fs.mkdirSync(d, { recursive: true });
  return d;
}

function ytDownloadDir() {
  const d = path.join(musicRoot(), 'YouTube');
  fs.mkdirSync(d, { recursive: true });
  return d;
}

// Apps launched from Finder don't get the shell PATH, so look in the usual places.
function extraPathDirs() {
  const home = os.homedir();
  return isWin
    ? [path.join(home, 'AppData', 'Local', 'Microsoft', 'WinGet', 'Links'), path.join(home, '.deno', 'bin'), 'C:\\Program Files\\nodejs']
    : ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', path.join(home, '.deno', 'bin'), path.join(home, '.local', 'bin')];
}

function findOnPath(names) {
  const dirs = [...(process.env.PATH || '').split(path.delimiter), ...extraPathDirs()];
  for (const d of dirs) {
    for (const n of names) {
      const p = path.join(d, n);
      try {
        if (fs.statSync(p).isFile()) return p;
      } catch {}
    }
  }
  return null;
}

function localYtDlpPath() {
  return path.join(binDir(), isWin ? 'yt-dlp.exe' : 'yt-dlp');
}

async function downloadYtDlp(onStatus) {
  const asset = isWin ? 'yt-dlp.exe' : isMac ? 'yt-dlp_macos' : 'yt-dlp';
  const url = `https://github.com/yt-dlp/yt-dlp/releases/latest/download/${asset}`;
  onStatus && onStatus('Downloading the YouTube downloader (one-time setup)…');
  const res = await net.fetch(url);
  if (!res.ok) throw new Error(`Could not download yt-dlp (HTTP ${res.status})`);
  const buf = Buffer.from(await res.arrayBuffer());
  const dest = localYtDlpPath();
  await fs.promises.writeFile(dest, buf);
  if (!isWin) await fs.promises.chmod(dest, 0o755);
  return dest;
}

async function ensureYtDlp(onStatus) {
  const local = localYtDlpPath();
  if (fs.existsSync(local)) return local;
  const system = findOnPath(isWin ? ['yt-dlp.exe'] : ['yt-dlp']);
  if (system) return system;
  return downloadYtDlp(onStatus);
}

// yt-dlp now needs a JavaScript runtime for YouTube. Prefer Deno/Node if installed,
// otherwise run Theatre Control's own built-in Node (Electron in node mode).
function jsRuntimeArgs() {
  const deno = findOnPath(isWin ? ['deno.exe'] : ['deno']);
  if (deno) return { args: ['--js-runtimes', `deno:${deno}`], env: {} };
  const node = findOnPath(isWin ? ['node.exe'] : ['node']);
  if (node) return { args: ['--js-runtimes', `node:${node}`], env: {} };
  return { args: ['--js-runtimes', `node:${process.execPath}`], env: { ELECTRON_RUN_AS_NODE: '1' } };
}

const activeDownloads = new Map();

ipcMain.handle('yt:download', async (e, { id, url }) => {
  const send = (payload) => {
    if (!e.sender.isDestroyed()) e.sender.send('yt:progress', { id, ...payload });
  };

  if (!/^https?:\/\/([a-z0-9-]+\.)*(youtube\.com|youtu\.be|youtube-nocookie\.com)\//i.test(url)) {
    throw new Error('That doesn’t look like a YouTube link.');
  }

  const ytdlp = await ensureYtDlp((msg) => send({ status: msg, percent: 0 }));
  const outDir = ytDownloadDir();
  const js = jsRuntimeArgs();

  const args = [
    ...js.args,
    '--no-playlist',
    '--no-mtime',
    '--restrict-filenames',
    '-f', 'bestaudio[ext=m4a]/bestaudio[acodec^=mp4a]/bestaudio[ext=webm]/bestaudio/best',
    '-o', path.join(outDir, '%(title).80s [%(id)s].%(ext)s'),
    '--print', 'after_move:FCFILE:%(filepath)s',
    '--print', 'before_dl:FCTITLE:%(title)s',
    '--progress',
    '--newline',
    url,
  ];

  return new Promise((resolve, reject) => {
    send({ status: 'Starting…', percent: 0 });
    const child = spawn(ytdlp, args, { env: { ...process.env, ...js.env }, windowsHide: true });
    activeDownloads.set(id, child);
    let filePath = null;
    let title = null;
    let errText = '';

    const handleLine = (line) => {
      line = line.trim();
      if (!line) return;
      if (line.startsWith('FCFILE:')) {
        filePath = line.slice(7);
        return;
      }
      if (line.startsWith('FCTITLE:')) {
        title = line.slice(8);
        send({ status: `Downloading “${title}”`, title });
        return;
      }
      const m = line.match(/\[download\]\s+([\d.]+)%/);
      if (m) {
        send({ percent: parseFloat(m[1]) });
        return;
      }
      if (/^ERROR/i.test(line)) errText += line + '\n';
    };

    let outBuf = '';
    child.stdout.on('data', (d) => {
      outBuf += d.toString();
      const lines = outBuf.split(/\r?\n|\r/);
      outBuf = lines.pop();
      lines.forEach(handleLine);
    });
    let errBuf = '';
    child.stderr.on('data', (d) => {
      errBuf += d.toString();
      const lines = errBuf.split(/\r?\n|\r/);
      errBuf = lines.pop();
      lines.forEach(handleLine);
    });
    child.on('error', (err) => {
      activeDownloads.delete(id);
      reject(err);
    });
    child.on('close', (code) => {
      activeDownloads.delete(id);
      if (outBuf) handleLine(outBuf);
      if (errBuf) handleLine(errBuf);
      if (code === 0 && filePath && fs.existsSync(filePath)) {
        send({ status: 'Done', percent: 100 });
        resolve({ filePath, title: title || path.basename(filePath) });
      } else if (code === null) {
        reject(new Error('Download cancelled'));
      } else {
        reject(new Error(errText.trim() || `Download failed (code ${code}). Try “Update downloader” in Settings.`));
      }
    });
  });
});

ipcMain.handle('yt:cancel', (_e, id) => {
  const c = activeDownloads.get(id);
  if (c) c.kill();
});

ipcMain.handle('yt:update', async () => {
  // Re-download the latest yt-dlp — YouTube changes often, so this fixes most failures.
  try {
    fs.rmSync(localYtDlpPath(), { force: true });
  } catch {}
  const p = await downloadYtDlp();
  return new Promise((resolve) => {
    const c = spawn(p, ['--version'], { windowsHide: true });
    let v = '';
    c.stdout.on('data', (d) => (v += d));
    c.on('close', () => resolve(v.trim()));
    c.on('error', () => resolve('installed'));
  });
});

ipcMain.handle('yt:open-folder', () => shell.openPath(ytDownloadDir()));

// ───────────────────────── Remote control (phone / tablet) ─────────────────────────
const remote = new RemoteServer({
  root: path.join(__dirname, 'src'),
  logoPath: path.join(__dirname, 'assets', 'logo-256.png'),
  onCommand: (cmd) => {
    if (win && !win.isDestroyed()) win.webContents.send('remote:cmd', cmd);
  },
});

ipcMain.handle('remote:start', async (_e, { port, pin }) => remote.start(port, pin));
ipcMain.handle('remote:stop', async () => {
  await remote.stop();
  return remote.info();
});
ipcMain.handle('remote:info', () => remote.info());
ipcMain.handle('remote:set-pin', (_e, pin) => {
  remote.setPin(pin);
  return remote.info();
});
ipcMain.on('remote:state', (_e, state) => remote.pushState(state));

// ───────────────────────── Sound console (X32 / M32 / X Air) ─────────────────────────
const desk = new ConsoleLink({
  onEvent: (ev) => {
    if (win && !win.isDestroyed()) win.webContents.send('console:event', ev);
  },
});
// ───────────────────────── Spotify remote ─────────────────────────
let spotify = null;
const sp = () =>
  spotify ||
  (spotify = new Spotify({
    file: path.join(app.getPath('userData'), 'spotify.json'),
    safeStorage,
    tmpDir: app.getPath('userData'),
    openExternal: (u) => shell.openExternal(u),
    onEvent: (ev) => win && !win.isDestroyed() && win.webContents.send('spotify:event', ev),
  }));
ipcMain.handle('spotify:status', () => sp().status());
ipcMain.handle('spotify:set-client', (_e, id) => sp().setClientId(id));
ipcMain.handle('spotify:connect', async () => {
  try {
    return await sp().connect();
  } catch (e) {
    return { ...sp().status(), error: e.message };
  }
});
ipcMain.handle('spotify:disconnect', () => sp().disconnect());
ipcMain.handle('spotify:set-mode', (_e, m) => sp().setMode(m));
app.on('will-quit', () => spotify && spotify.stop());
ipcMain.handle('spotify:cmd', (_e, a) => sp().cmd(a || {}));

ipcMain.handle('console:connect', (_e, { board, ip }) => desk.connect(board, ip));
ipcMain.handle('console:disconnect', () => {
  desk.disconnect();
  return desk.status();
});
ipcMain.handle('console:status', () => desk.status());
ipcMain.handle('console:discover', () => desk.discover());
ipcMain.handle('console:query', (_e, channels) => desk.queryChannels(channels || []));
ipcMain.handle('console:apply', (_e, states) => desk.apply(states || []));
ipcMain.handle('console:query-colors', (_e, chs) => desk.queryColors(chs || []));
ipcMain.handle('console:query-faders', (_e, chs) => desk.queryFaders(chs || []));
ipcMain.handle('console:copy-channel', (_e, from, to) => desk.copyChannel(from, to));
ipcMain.handle('console:main-eq', (_e, band, p) => desk.setMainEqBand(band, p));
ipcMain.handle('console:main-eq-clear', (_e, band) => desk.clearMainEqBand(band));
ipcMain.handle('console:query-dcas', (_e, count) => desk.queryDcas(count || 8));
ipcMain.handle('console:set-dca-name', (_e, n, name) => desk.setDcaName(n, name));

app.on('will-quit', () => {
  try {
    remote.stop();
  } catch {}
  try {
    desk.close();
  } catch {}
  // a background helper must never keep the app alive
  setTimeout(() => process.exit(0), 3000).unref();
});
