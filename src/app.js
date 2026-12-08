// Theatre Control — app logic
// Freeman Creative · 2026
(function () {
  'use strict';

  const { Engine, defaultEq, MIN_DB } = window.FCAudio;
  const fc = window.fc || { isDesktop: false };
  const $ = (id) => document.getElementById(id);
  const engine = new Engine();

  // ───────────────────────── Helpers ─────────────────────────
  const uid = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
  const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const isTyping = (el) => el && (el.tagName === 'TEXTAREA' || (el.tagName === 'INPUT' && !['range', 'checkbox', 'radio', 'button'].includes(el.type)) || el.isContentEditable);

  function fmtTime(t, decimals = 2) {
    if (t == null || !isFinite(t)) return '∞';
    const neg = t < 0;
    t = Math.abs(t);
    const m = Math.floor(t / 60);
    const s = t - m * 60;
    const ss = s.toFixed(decimals).padStart(decimals ? 3 + decimals : 2, '0');
    return (neg ? '-' : '') + `${String(m).padStart(2, '0')}:${ss}`;
  }
  function parseTime(str) {
    str = String(str).trim();
    if (!str) return null;
    const parts = str.split(':').map(Number);
    if (parts.some((n) => isNaN(n))) return null;
    return parts.reduce((acc, n) => acc * 60 + n, 0);
  }
  const fmtDb = (db) => (db <= MIN_DB ? '−∞ dB' : `${db > 0 ? '+' : ''}${Number(db).toFixed(1)} dB`);
  const fmtPan = (p) => (Math.abs(p) < 0.01 ? 'C' : p < 0 ? `L${Math.round(-p * 100)}` : `R${Math.round(p * 100)}`);
  const fmtHz = (f) => (f >= 1000 ? `${(f / 1000).toFixed(f >= 10000 ? 0 : 1)}k` : `${Math.round(f)}`) + 'Hz';
  const logMap = (v, lo, hi) => lo * Math.pow(hi / lo, v);
  const logUnmap = (f, lo, hi) => Math.log(f / lo) / Math.log(hi / lo);
  const baseName = (p) => String(p || '').split(/[\\/]/).pop();
  const stripExt = (n) => n.replace(/\.[^.]+$/, '');
  const prettyTitle = (n) => stripExt(n).replace(/\s*\[[A-Za-z0-9_-]{11}\]$/, '').replace(/_/g, ' ').trim();

  const COLORS = ['', '#e0524a', '#cf8035', '#e5b33c', '#4cc27a', '#5aa2e0', '#a77de0', '#e070b8'];
  const KEY_RESERVED = ['Space', 'Escape', 'KeyP', 'ArrowUp', 'ArrowDown', 'Enter', 'Delete', 'Backspace', 'Tab'];

  function keyLabel(code) {
    if (!code) return '';
    if (code.startsWith('Key')) return code.slice(3);
    if (code.startsWith('Digit')) return code.slice(5);
    if (code.startsWith('Numpad')) return 'Num' + code.slice(6);
    return code;
  }

  let toastTimer;
  function toast(msg, err = false, ms = 3200) {
    const t = $('toast');
    t.textContent = msg;
    t.className = 'toast' + (err ? ' err' : '');
    t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => (t.hidden = true), ms);
  }

  // Logo fallback (uses your PNG if present, otherwise the built-in SVG)
  document.querySelectorAll('img[data-fallback]').forEach((img) => {
    img.addEventListener('error', function onErr() {
      img.removeEventListener('error', onErr);
      img.src = img.dataset.fallback;
    });
    if (img.complete && img.naturalWidth === 0) img.src = img.dataset.fallback;
  });

  if (/Mac/i.test(navigator.platform) && fc.isDesktop) document.body.classList.add('mac');

  // ───────────────────────── Show model ─────────────────────────
  function newShow() {
    return {
      app: 'Theatre Control',
      version: 1,
      name: 'Untitled Show',
      settings: { masterDb: 0, outputDeviceId: '', panicFade: 2, defFadeIn: 0, defFadeOut: 0, autoAdvance: true },
      console: { board: 'x32', ip: '', useDca: false, mics: [], scenes: [], dcas: [] },
      feedback: { sets: {} }, // notch sets rung out per mic scene
      cues: [],
    };
  }

  function newAudioCue(props = {}) {
    return {
      id: uid(),
      type: 'audio',
      number: nextNumber(),
      name: 'New cue',
      notes: '',
      color: '',
      file: null,
      relFile: null,
      fileName: '',
      duration: 0,
      inPoint: 0,
      outPoint: null,
      volume: 0,
      pan: 0,
      fadeIn: S.show.settings.defFadeIn || 0,
      fadeOut: S.show.settings.defFadeOut || 0,
      loop: false,
      eq: defaultEq(),
      preWait: 0,
      follow: 'none',
      hotkey: '',
      retrigger: 'restart',
      ...props,
    };
  }

  function newControlCue(type, target) {
    return {
      id: uid(),
      type, // 'fade' | 'stop'
      number: nextNumber(),
      name: '',
      notes: '',
      color: '',
      target: target ? target.id : '',
      fadeTo: MIN_DB,
      fadeTime: type === 'fade' ? 3 : 0,
      stopAfter: true,
      preWait: 0,
      follow: 'none',
      hotkey: '',
    };
  }

  const S = {
    show: newShow(),
    showPath: null,
    dirty: false,
    selectedId: null,
    standbyId: null,
    missing: new Set(),
    loading: new Set(),
    undo: [],
    lastUndoAt: 0,
    pending: new Set(), // pre-wait / follow timers
    blobs: new Map(), // browser mode: key -> File
    selectedPad: null, // a sound effect pad open in the inspector
    padSelFor: null, // …valid only while the cue selection hasn't changed since
  };
  const P = { pads: [], removed: new Set(), ready: false, cat: '*', q: '' }; // sound effects library

  const cues = () => S.show.cues;
  const cueById = (id) => cues().find((c) => c.id === id);
  const cueIndex = (id) => cues().findIndex((c) => c.id === id);
  const bufKey = (c) => c.file || c._blobKey || c._url || null;

  function nextNumber() {
    let max = 0;
    for (const c of S.show.cues) {
      const n = parseFloat(c.number);
      if (!isNaN(n)) max = Math.max(max, Math.floor(n));
    }
    return String(max + 1);
  }

  // Number for a cue inserted at position idx (e.g. between 2 and 3 → 2.5)
  function numberAt(idx) {
    const prev = parseFloat(cues()[idx - 1]?.number);
    const next = parseFloat(cues()[idx]?.number);
    if (isNaN(next)) return nextNumber();
    const p = isNaN(prev) ? 0 : prev;
    if (Math.floor(p) + 1 < next) return String(Math.floor(p) + 1);
    const mid = (p + next) / 2;
    const n = Math.round(mid * 100) / 100;
    return n > p && n < next ? String(n) : nextNumber();
  }

  function cueLabel(c) {
    if (!c) return '';
    if (c.type === 'audio') return c.name || c.fileName || 'Untitled';
    if (c.type === 'mics') return c.name || `Mics: ${micSceneName(c.micScene) || '(choose a scene)'}`;
    if (c.type === 'spotify') return c.name || spCueLabel(c);
    const t = cueById(c.target);
    const tn = t ? `${t.name} (${t.number})` : '(choose a target)';
    if (c.name) return c.name;
    if (c.type === 'stop') return `Stop: ${tn}`;
    return (c.fadeTo ?? MIN_DB) <= MIN_DB ? `Fade out: ${tn}` : `Fade to ${fmtDb(c.fadeTo)}: ${tn}`;
  }

  function cueLength(c) {
    if (c.type === 'mics') return null;
    if (c.type === 'spotify') return ['fadein', 'fadeout', 'fadeto'].includes(c.spAction) ? c.fadeTime || 0 : null;
    if (c.type !== 'audio') return c.fadeTime || 0;
    const dur = c.duration || 0;
    if (!dur) return null;
    const out = c.outPoint && c.outPoint > c.inPoint ? Math.min(c.outPoint, dur) : dur;
    return Math.max(0, out - (c.inPoint || 0));
  }

  // ───────────────────────── Dirty / undo / autosave ─────────────────────────
  let backupTimer;
  function markDirty() {
    S.dirty = true;
    if (typeof backupRev !== 'undefined') backupRev++;
    $('dirtyDot').hidden = false;
    clearTimeout(backupTimer);
    backupTimer = setTimeout(saveBackup, 600);
  }
  function markClean() {
    S.dirty = false;
    $('dirtyDot').hidden = true;
    saveBackup();
  }
  function serialShow() {
    return JSON.parse(JSON.stringify(S.show, (k, v) => (k.startsWith('_') ? undefined : v)));
  }
  function saveBackup() {
    try {
      localStorage.setItem('fc-theatre-session', JSON.stringify({ path: S.showPath, dirty: S.dirty, show: serialShow(), standby: S.standbyId }));
    } catch {}
  }

  function pushUndo(force) {
    const now = Date.now();
    if (!force && now - S.lastUndoAt < 700) return;
    S.lastUndoAt = now;
    S.undo.push(JSON.stringify(S.show));
    if (S.undo.length > 80) S.undo.shift();
  }
  function undo() {
    const snap = S.undo.pop();
    if (!snap) return toast('Nothing to undo');
    const keys = new Map(cues().map((c) => [c.id, c._blobKey]));
    S.show = JSON.parse(snap);
    cues().forEach((c) => keys.get(c.id) && (c._blobKey = keys.get(c.id)));
    S.lastUndoAt = 0;
    if (!cueById(S.selectedId)) S.selectedId = null;
    if (!cueById(S.standbyId)) S.standbyId = cues()[0]?.id || null;
    cues().forEach((c) => engine.updateCue(c));
    markDirty();
    renderAll();
  }

  // ───────────────────────── Audio loading ─────────────────────────
  async function loadCueAudio(c) {
    if (c.type !== 'audio') return;
    const key = bufKey(c);
    if (!key) return;
    if (engine.getBuffer(key)) {
      const b = engine.getBuffer(key);
      c.duration = b.duration;
      return;
    }
    S.loading.add(c.id);
    renderRow(c);
    try {
      let data;
      if (c._blobKey) {
        data = await S.blobs.get(c._blobKey).arrayBuffer();
      } else if (fc.isDesktop) {
        let p = c.file;
        if (!(await fc.exists(p)) && c.relFile && S.showPath) {
          const alt = await fc.resolveRel(S.showPath, c.relFile);
          if (alt && (await fc.exists(alt))) {
            c.file = p = alt;
          }
        }
        if (!(await fc.exists(p))) throw Object.assign(new Error('missing'), { missing: true });
        const u8 = await fc.readFile(p);
        data = u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength);
      } else {
        throw Object.assign(new Error('missing'), { missing: true });
      }
      const buf = await engine.decode(bufKey(c), data);
      c.duration = buf.duration;
      S.missing.delete(c.id);
    } catch (e) {
      if (e.missing) S.missing.add(c.id);
      else {
        S.missing.add(c.id);
        toast(`Couldn’t read “${c.fileName || c.name}”: ${e.message}`, true, 6000);
      }
    } finally {
      S.loading.delete(c.id);
      renderRow(c);
      if (c.id === S.selectedId) renderInspector();
      updateStandby();
    }
  }

  async function addAudioCues(items, { atEnd = false, select = true } = {}) {
    // items: [{ path?, file?, name? }]
    if (!items.length) return;
    pushUndo(true);
    let idx = atEnd || !S.selectedId ? cues().length : cueIndex(S.selectedId) + 1;
    const created = [];
    for (const it of items) {
      const fileName = it.path ? baseName(it.path) : it.file.name;
      const c = newAudioCue({ name: it.name || prettyTitle(fileName), fileName, file: it.path || null });
      c.number = numberAt(idx);
      if (!it.path && it.file) {
        c._blobKey = 'blob:' + uid();
        S.blobs.set(c._blobKey, it.file);
      }
      cues().splice(idx++, 0, c);
      created.push(c);
    }
    if (!S.standbyId) S.standbyId = created[0].id;
    if (select) S.selectedId = created[created.length - 1].id;
    markDirty();
    renderAll();
    await Promise.all(created.map(loadCueAudio));
    renderAll();
  }

  async function importAudio() {
    if (fc.isDesktop) {
      const paths = await fc.importAudioDialog();
      addAudioCues(paths.map((p) => ({ path: p })));
    } else {
      $('filePicker').click();
    }
  }
  $('filePicker').addEventListener('change', (e) => {
    addAudioCues([...e.target.files].map((f) => ({ file: f })));
    e.target.value = '';
  });

  // ───────────────────────── Playback / cueing ─────────────────────────
  let lastGo = 0;

  function trackTimer(fn, ms) {
    const t = setTimeout(() => {
      S.pending.delete(t);
      fn();
    }, ms);
    S.pending.add(t);
    return t;
  }
  function clearPending() {
    S.pending.forEach(clearTimeout);
    S.pending.clear();
  }

  async function fireCue(c, { preview = false, from = null, chain = true } = {}) {
    if (!c) return;
    await engine.resume();
    const go = () => {
      if (!preview && c.micScene) applyMicScene(c.micScene);
      const inst = doFire(c, { preview, from });
      if (!chain || preview) return;
      const next = cues()[cueIndex(c.id) + 1];
      if (!next) return;
      if (c.follow === 'continue') {
        fireCue(next);
      } else if (c.follow === 'follow') {
        if (c.type === 'audio') {
          if (inst) inst.followNext = next.id;
        } else {
          trackTimer(() => fireCue(next), (c.type === 'mics' ? 0 : c.type === 'spotify' ? cueLength(c) || 0 : c.fadeTime || 0) * 1000);
        }
      }
    };
    if (c.preWait > 0 && !preview) trackTimer(go, c.preWait * 1000);
    else go();
  }

  function doFire(c, { preview, from }) {
    if (c.type === 'audio') {
      const key = bufKey(c);
      if (!key || !engine.getBuffer(key)) {
        toast(S.missing.has(c.id) ? `Cue ${c.number}: audio file is missing` : `Cue ${c.number}: still loading`, true);
        return null;
      }
      const playing = engine.instancesOf(c.id);
      if (playing.length && !preview && from == null) {
        if (c.retrigger === 'toggle') {
          engine.stopCue(c.id, Math.max(0.3, c.fadeOut || 0));
          return null;
        }
        if (c.retrigger !== 'layer') engine.stopCue(c.id, 0.04);
      } else if (playing.length && (preview || from != null)) {
        engine.stopCue(c.id, 0.04);
      }
      return engine.play(c, key, { from, preview });
    }
    if (c.type === 'mics') {
      if (!c.micScene) toast(`Cue ${c.number}: choose a mic scene for it`, true);
      return null;
    }
    if (c.type === 'spotify') {
      runSpotifyCue(c);
      return null;
    }
    const target = cueById(c.target);
    if (!target) {
      toast(`Cue ${c.number} has no target`, true);
      return null;
    }
    if (c.type === 'fade') engine.fadeCue(target.id, c.fadeTo, c.fadeTime || 0, c.stopAfter);
    else if (c.type === 'stop') engine.stopCue(target.id, c.fadeTime || 0);
    return null;
  }

  engine.on('end', (inst, natural) => {
    if (natural && inst.followNext) {
      const next = cueById(inst.followNext);
      if (next) fireCue(next);
    }
  });

  function go(fromRemote = false) {
    if (!fromRemote && document.body.classList.contains('modal-open')) return;
    const now = performance.now();
    if (now - lastGo < 250) return; // double-press protection
    lastGo = now;
    const c = cueById(S.standbyId);
    if (!c) return;
    const b = $('btnGo');
    b.classList.add('flash');
    setTimeout(() => b.classList.remove('flash'), 140);
    fireCue(c);
    if (window.FCFeedback) window.FCFeedback.onGo();
    if (S.show.settings.autoAdvance !== false) {
      // Skip past any cues that will auto-continue/follow from this one
      let i = cueIndex(c.id);
      while (i < cues().length - 1 && cues()[i].follow !== 'none') i++;
      const next = cues()[i + 1];
      S.standbyId = next ? next.id : null;
      if (next) S.selectedId = S.selectedId === c.id ? next.id : S.selectedId;
      renderAll();
      scrollToStandby();
    }
  }

  let lastEsc = 0;
  function fadeAll() {
    const now = performance.now();
    const fading = [...engine.instances.values()].some((i) => i.state === 'stopping');
    clearPending();
    if (fading || now - lastEsc < 600) {
      engine.stopAll(0);
      toast('Stopped');
    } else {
      engine.stopAll(S.show.settings.panicFade ?? 2);
    }
    lastEsc = now;
  }
  function stopAll() {
    clearPending();
    engine.stopAll(0);
  }
  function pauseAll() {
    engine.pauseAll();
  }

  // ───────────────────────── Rendering: cue list ─────────────────────────
  const body = $('cueBody');

  function rowHtml(c) {
    const len = cueLength(c);
    const typeTag = `<span class="type-tag ${c.type}">${c.type.toUpperCase()}</span>`;
    const sub =
      c.type === 'audio'
        ? esc(c.notes || c.fileName || '')
        : esc(c.type === 'fade' ? `to ${fmtDb(c.fadeTo)}${c.stopAfter ? ' · then stop' : ''}` : c.type === 'mics' ? 'mic scene' : c.type === 'spotify' ? c.notes || spCueSub(c) : 'stop');
    const fades = c.type === 'audio' ? `${(c.fadeIn || 0).toFixed(1)} / ${(c.fadeOut || 0).toFixed(1)}${c.loop ? ' ⟲' : ''}${(c.automation || []).length ? ' ∿' : ''}` : '';
    const follow = c.follow === 'continue' ? '<span class="follow-tag" title="Auto-continue">⇉</span>' : c.follow === 'follow' ? '<span class="follow-tag" title="Auto-follow">↧</span>' : '';
    const pw = c.preWait > 0 ? `<span class="dim" title="Pre-wait"> +${c.preWait}s</span>` : '';
    return `
      <td class="c-sb"><span class="sb-arrow">▶</span></td>
      <td class="c-num"><span class="cue-num">${esc(c.number)}</span></td>
      <td class="c-name"><div class="cue-name-cell">
        <span class="cue-color" style="background:${c.color || 'transparent'}"></span>
        <div class="cue-texts"><span class="cue-name">${esc(cueLabel(c))}</span><span class="cue-sub">${sub}</span></div>
      </div><div class="row-progress"></div></td>
      <td class="c-type">${typeTag}</td>
      <td class="c-key">${c.hotkey ? `<span class="key-tag">${esc(keyLabel(c.hotkey))}</span>` : ''}${c.midi ? `<span class="midi-tag" title="MIDI: ${esc(midiLabel(c.midi))}">♪</span>` : ''}${c.micScene && c.type !== 'mics' ? `<span class="mic-tag" title="Mic scene: ${esc(micSceneName(c.micScene))}">🎤</span>` : ''}</td>
      <td class="c-fades"><span class="fades">${fades}</span></td>
      <td class="c-dur"><span class="dur">${len == null ? '—' : fmtTime(len, 1)}</span>${pw}</td>
      <td class="c-follow">${follow}</td>
      <td class="c-act"><button class="row-btn" data-act="play" title="Preview">▶</button><button class="row-btn" data-act="stop" title="Stop">■</button></td>`;
  }

  function rowClass(c) {
    return [
      c.id === S.selectedId && !(S.selectedPad && S.padSelFor === S.selectedId) && 'selected',
      c.id === S.standbyId && 'sb-row',
      S.missing.has(c.id) && 'missing',
      S.loading.has(c.id) && 'loading',
    ]
      .filter(Boolean)
      .join(' ');
  }

  function renderList() {
    body.innerHTML = '';
    for (const c of cues()) {
      const tr = document.createElement('tr');
      tr.dataset.id = c.id;
      tr.className = rowClass(c);
      tr.draggable = !document.body.classList.contains('show-mode');
      tr.innerHTML = rowHtml(c);
      body.appendChild(tr);
    }
    $('emptyState').hidden = cues().length > 0;
  }

  function renderRow(c) {
    const tr = body.querySelector(`tr[data-id="${c.id}"]`);
    if (!tr) return;
    tr.className = rowClass(c);
    tr.innerHTML = rowHtml(c);
  }

  function updateStandby() {
    let c = cueById(S.standbyId);
    if (!c && cues().length && S.standbyId === undefined) c = cues()[0];
    $('standbyNum').textContent = c ? c.number : '—';
    $('standbyName').textContent = c ? cueLabel(c) : cues().length ? 'End of show' : 'No cues yet — import audio to get started';
    const ms = c && c.micScene ? micSceneName(c.micScene) : '';
    $('standbyNotes').innerHTML = c ? esc(c.notes || '') + (ms ? `${c.notes ? ' · ' : ''}<span class="standby-mics">🎤 ${esc(ms)}</span>` : '') : '';
    $('btnGo').disabled = !c;
  }

  function scrollToStandby() {
    const tr = body.querySelector('tr.sb-row');
    if (tr) tr.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }

  function renderAll() {
    renderList();
    updateStandby();
    renderInspector();
    renderActive();
    $('showName').value = S.show.name;
  }

  body.addEventListener('click', (e) => {
    const tr = e.target.closest('tr');
    if (!tr) return;
    const c = cueById(tr.dataset.id);
    const act = e.target.closest('[data-act]')?.dataset.act;
    if (act === 'play') return fireCue(c, { preview: true });
    if (act === 'stop') return engine.stopCue(c.id, 0.05);
    S.selectedPad = null;
    S.selectedId = c.id;
    renderPads();
    if (e.detail === 1) {
      body.querySelectorAll('tr').forEach((r) => (r.className = rowClass(cueById(r.dataset.id))));
      renderInspector();
    }
  });
  body.addEventListener('dblclick', (e) => {
    const tr = e.target.closest('tr');
    if (!tr || e.target.closest('[data-act]')) return;
    S.standbyId = tr.dataset.id;
    renderList();
    updateStandby();
  });

  // Reorder by drag
  let dragId = null;
  body.addEventListener('dragstart', (e) => {
    const tr = e.target.closest('tr');
    if (!tr) return;
    dragId = tr.dataset.id;
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/x-fc-cue', dragId);
  });
  body.addEventListener('dragover', (e) => {
    if (!dragId) return;
    e.preventDefault();
    const tr = e.target.closest('tr');
    body.querySelectorAll('.drag-over-top,.drag-over-bot').forEach((r) => r.classList.remove('drag-over-top', 'drag-over-bot'));
    if (!tr) return;
    const r = tr.getBoundingClientRect();
    tr.classList.add(e.clientY < r.top + r.height / 2 ? 'drag-over-top' : 'drag-over-bot');
  });
  body.addEventListener('drop', (e) => {
    if (!dragId) return;
    e.preventDefault();
    e.stopPropagation();
    const tr = e.target.closest('tr');
    const from = cueIndex(dragId);
    if (tr && from >= 0 && tr.dataset.id !== dragId) {
      pushUndo(true);
      const r = tr.getBoundingClientRect();
      const [c] = cues().splice(from, 1);
      let to = cueIndex(tr.dataset.id);
      if (e.clientY >= r.top + r.height / 2) to++;
      cues().splice(to, 0, c);
      markDirty();
    }
    dragId = null;
    renderList();
  });
  body.addEventListener('dragend', () => {
    dragId = null;
    body.querySelectorAll('.drag-over-top,.drag-over-bot').forEach((r) => r.classList.remove('drag-over-top', 'drag-over-bot'));
  });

  // Drop audio files from Finder/Explorer
  const wrap = $('cuelistWrap');
  let dragDepth = 0;
  const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes('Files');
  window.addEventListener('dragenter', (e) => {
    if (!hasFiles(e)) return;
    dragDepth++;
    wrap.classList.add('dragging');
  });
  window.addEventListener('dragleave', (e) => {
    if (!hasFiles(e)) return;
    if (--dragDepth <= 0) wrap.classList.remove('dragging');
  });
  window.addEventListener('dragover', (e) => {
    if (hasFiles(e)) e.preventDefault();
  });
  window.addEventListener('drop', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    dragDepth = 0;
    wrap.classList.remove('dragging');
    const toPads = !!(e.target.closest && e.target.closest('#sfxPanel'));
    if (!toPads && document.body.classList.contains('show-mode')) return toast('Turn off Show Mode to add cues');
    const files = [...e.dataTransfer.files].filter((f) => /^(audio|video)\//.test(f.type) || /\.(wav|mp3|m4a|aac|aiff?|flac|ogg|opus|webm|mp4)$/i.test(f.name));
    const showFile = [...e.dataTransfer.files].find((f) => /\.fcshow$/i.test(f.name));
    if (showFile && fc.isDesktop) return openShowPath(fc.pathForFile(showFile));
    if (!files.length) return toast('Those aren’t audio files', true);
    if (toPads) {
      if (!fc.isDesktop) return toast('Adding sound effects needs the desktop app', true);
      return addPadFiles(files.map((f) => fc.pathForFile(f)).filter(Boolean));
    }
    addAudioCues(
      files.map((f) => {
        const p = fc.isDesktop ? fc.pathForFile(f) : null;
        return p ? { path: p } : { file: f };
      })
    );
  });

  // ───────────────────────── Active (now playing) panel ─────────────────────────
  function renderActive() {
    const list = $('activeList');
    const insts = [...engine.instances.values()];
    $('activeCount').textContent = insts.length;
    $('btnPause').classList.toggle('active', engine.anyPaused());
    if (!insts.length) {
      list.innerHTML = '<div class="active-empty">Silence.</div>';
      return;
    }
    list.innerHTML = insts
      .map((i) => {
        const c = cueById(i.cueId) || padById(i.cueId) || i.cue;
        return `<div class="act" data-inst="${i.id}" style="--c:${c.color || 'var(--green)'}">
          <div class="act-top">
            <span class="act-num">${esc(c.number)}</span>
            <span class="act-name">${esc(cueLabel(c))}</span>
            <div class="act-btns">
              <button class="row-btn" data-a="pause" title="Pause / resume">${i.state === 'paused' ? '▶' : '❚❚'}</button>
              <button class="row-btn" data-a="fade" title="Fade out">◢</button>
              <button class="row-btn" data-a="stop" title="Stop now">■</button>
            </div>
          </div>
          <div class="act-bar"><div class="act-fill"></div></div>
          <div class="act-times"><span class="act-el">00:00.0</span><span class="act-rem">-00:00.0</span></div>
          <div class="act-vol"><input type="range" min="-60" max="12" step="0.5" value="${c.volume ?? 0}" data-a="vol" /><span>${fmtDb(c.volume ?? 0)}</span></div>
        </div>`;
      })
      .join('');
  }

  $('activeList').addEventListener('click', (e) => {
    const a = e.target.closest('[data-a]')?.dataset.a;
    const card = e.target.closest('.act');
    if (!a || !card) return;
    const inst = engine.instances.get(Number(card.dataset.inst));
    if (!inst) return;
    if (a === 'pause') {
      inst.state === 'paused' ? inst.resume() : inst.pause();
      renderActive();
    } else if (a === 'fade') inst.stop(Math.max(1, inst.cue.fadeOut || 0, S.show.settings.panicFade || 2));
    else if (a === 'stop') inst.stop(0);
  });
  $('activeList').addEventListener('input', (e) => {
    if (e.target.dataset.a !== 'vol') return;
    const card = e.target.closest('.act');
    const inst = engine.instances.get(Number(card.dataset.inst));
    const c = inst && (cueById(inst.cueId) || padById(inst.cueId));
    if (!c) return;
    pushUndo();
    c.volume = Number(e.target.value);
    e.target.nextElementSibling.textContent = fmtDb(c.volume);
    engine.updateCue(c);
    if (c._pad) savePads();
    else markDirty();
    if (c.id === S.selectedId) syncInspectorValues();
  });
  engine.on('change', () => {
    renderActive();
    // refresh play-state in rows
  });

  // ───────────────────────── Inspector ─────────────────────────
  const sel = () => {
    if (S.selectedPad && S.padSelFor === S.selectedId) {
      const p = padById(S.selectedPad);
      if (p) return p;
    }
    return cueById(S.selectedId);
  };

  function setTab(name) {
    document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t.dataset.tab === name));
    document.querySelectorAll('.tab-pane').forEach((p) => p.classList.toggle('active', p.dataset.pane === name));
    if (name === 'eq') drawEq();
  }
  document.querySelectorAll('.tab').forEach((t) => t.addEventListener('click', () => setTab(t.dataset.tab)));

  // Colour swatches
  $('swatches').innerHTML = COLORS.map((c) => `<span class="swatch" data-color="${c}" style="background:${c || 'repeating-linear-gradient(45deg,#333 0 4px,#222 4px 8px)'}"></span>`).join('');
  $('swatches').addEventListener('click', (e) => {
    const s = e.target.closest('.swatch');
    const c = sel();
    if (!s || !c) return;
    pushUndo(true);
    c.color = s.dataset.color;
    edited(c);
    syncInspectorValues();
  });

  function renderInspector() {
    const c = sel();
    $('inspEmpty').hidden = !!c;
    $('inspBody').hidden = !c;
    if (!c) return;
    const isAudio = c.type === 'audio';
    const isPad = !!c._pad;
    $('padBadge').hidden = !isPad;
    $('inPadCat').hidden = !isPad;
    if (isPad) $('inPadCat').value = c.category || '';
    $('inNumber').hidden = isPad;
    $('btnPadToCue').hidden = !isPad;
    $('btnCueToPad').hidden = isPad || !isAudio || !fc.isDesktop;
    document.querySelectorAll('.cue-only').forEach((el) => (el.hidden = isPad));
    $('waveCol').hidden = !isAudio;
    document.querySelector('.insp-grid').classList.toggle('no-wave', !isAudio);
    document.querySelector('.tabs').hidden = !isAudio;
    $('btnReveal').hidden = !isAudio || !fc.isDesktop || isPad;
    $('btnPreview').textContent = isAudio ? '▶ Preview' : '▶ Run';
    if (isAudio) {
      const active = document.querySelector('.tab.active')?.dataset.tab;
      setTab(['level', 'eq', 'trigger'].includes(active) ? active : 'level');
    } else {
      document.querySelectorAll('.tab-pane').forEach((p) => p.classList.toggle('active', p.dataset.pane === 'fade'));
      const isSp = c.type === 'spotify';
      document.querySelectorAll('.fade-only').forEach((el) => (el.hidden = c.type !== 'fade'));
      document.querySelectorAll('.target-row').forEach((el) => (el.hidden = c.type === 'mics' || isSp));
      document.querySelectorAll('.time-row').forEach((el) => (el.hidden = c.type === 'mics' || (isSp && !['fadein', 'fadeout', 'fadeto'].includes(c.spAction))));
      document.querySelectorAll('.sp-only').forEach((el) => (el.hidden = !isSp));
      if (isSp) {
        document.querySelectorAll('.sp-uri-row').forEach((el) => (el.hidden = !['play', 'fadein'].includes(c.spAction) || (spLocal() && !spCaps().playUri)));
        $('btnSpPick').hidden = spLocal() && !spCaps().browse;
        document.querySelectorAll('.sp-vol-row').forEach((el) => (el.hidden = !['play', 'fadein', 'fadeto'].includes(c.spAction)));
      }
      $('inTarget').innerHTML =
        '<option value="">— choose a cue —</option>' +
        cues()
          .filter((x) => x.type === 'audio')
          .map((x) => `<option value="${x.id}">${esc(x.number)} · ${esc(cueLabel(x))}</option>`)
          .join('');
    }
    syncInspectorValues();
    waveDirty = true;
  }

  function syncInspectorValues() {
    const c = sel();
    if (!c) return;
    const setV = (id, v) => {
      const el = $(id);
      if (document.activeElement !== el) el.value = v;
    };
    setV('inNumber', c.number);
    setV('inName', c.type === 'audio' ? c.name : c.name || '');
    $('inName').placeholder = cueLabel(c);
    fillMicSceneSelects(c);
    $('inMidi').value = c.midi ? midiLabel(c.midi) : '';
    $('inMidi2').value = c.midi ? midiLabel(c.midi) : '';
    $('inspColorDot').style.background = c.color || '#444';
    document.querySelectorAll('.swatch').forEach((s) => s.classList.toggle('on', s.dataset.color === (c.color || '')));
    if (c.type === 'audio') {
      setV('inIn', fmtTime(c.inPoint || 0));
      setV('inOut', fmtTime(c.outPoint || c.duration || 0));
      setV('inFadeIn', c.fadeIn || 0);
      setV('inFadeOut', c.fadeOut || 0);
      $('inLoop').checked = !!c.loop;
      setV('inVol', c.volume ?? 0);
      $('inVolVal').textContent = fmtDb(c.volume ?? 0);
      setV('inPan', c.pan ?? 0);
      $('inPanVal').textContent = fmtPan(c.pan ?? 0);
      setV('inNotes', c.notes || '');
      setV('inPreWait', c.preWait || 0);
      $('inFollow').value = c.follow || 'none';
      $('inHotkey').value = keyLabel(c.hotkey);
      $('inRetrig').value = c.retrigger || 'restart';
      syncEq(c);
    } else {
      if (c.type === 'spotify') {
        $('inSpAction').value = c.spAction || 'play';
        setV('inSpUri', c.spUri || '');
        $('inSpUriName').textContent = c.spName ? `♫ ${c.spName}` : c.spUri ? '' : 'Nothing chosen: carries on with whatever Spotify had queued';
        setV('inSpVol', c.spVolume ?? 70);
        $('inSpVolVal').textContent = (c.spVolume ?? 70) + '%';
      }
      $('inTarget').value = c.target || '';
      setV('inFadeTo', c.fadeTo ?? MIN_DB);
      $('inFadeToVal').textContent = fmtDb(c.fadeTo ?? MIN_DB);
      setV('inFadeTime', c.fadeTime || 0);
      $('inStopAfter').checked = !!c.stopAfter;
      setV('inPreWait2', c.preWait || 0);
      $('inFollow2').value = c.follow || 'none';
    }
  }

  // Generic edit commit
  function edited(c, { live = true } = {}) {
    if (c._pad) {
      if (live) engine.updateCue(c);
      padEdited(c);
      waveDirty = true;
      return;
    }
    if (live) engine.updateCue(c);
    markDirty();
    renderRow(c);
    if (c.id === S.standbyId) updateStandby();
    waveDirty = true;
  }

  function bind(id, ev, fn) {
    $(id).addEventListener(ev, (e) => {
      const c = sel();
      if (!c) return;
      pushUndo();
      fn(c, e.target);
      edited(c);
    });
  }

  bind('inNumber', 'input', (c, el) => (c.number = el.value));
  bind('inName', 'input', (c, el) => (c.name = el.value));
  bind('inNotes', 'input', (c, el) => (c.notes = el.value));
  bind('inVol', 'input', (c, el) => {
    c.volume = Number(el.value);
    $('inVolVal').textContent = fmtDb(c.volume);
  });
  bind('inPan', 'input', (c, el) => {
    c.pan = Math.abs(Number(el.value)) < 0.03 ? 0 : Number(el.value);
    $('inPanVal').textContent = fmtPan(c.pan);
  });
  bind('inFadeIn', 'input', (c, el) => (c.fadeIn = Math.max(0, Number(el.value) || 0)));
  bind('inFadeOut', 'input', (c, el) => (c.fadeOut = Math.max(0, Number(el.value) || 0)));
  bind('inLoop', 'change', (c, el) => (c.loop = el.checked));
  bind('inPreWait', 'input', (c, el) => (c.preWait = Math.max(0, Number(el.value) || 0)));
  bind('inFollow', 'change', (c, el) => (c.follow = el.value));
  bind('inRetrig', 'change', (c, el) => (c.retrigger = el.value));
  bind('inTarget', 'change', (c, el) => (c.target = el.value));
  bind('inFadeTo', 'input', (c, el) => {
    c.fadeTo = Number(el.value);
    $('inFadeToVal').textContent = fmtDb(c.fadeTo);
  });
  bind('inFadeTime', 'input', (c, el) => (c.fadeTime = Math.max(0, Number(el.value) || 0)));
  bind('inStopAfter', 'change', (c, el) => (c.stopAfter = el.checked));
  bind('inPreWait2', 'input', (c, el) => (c.preWait = Math.max(0, Number(el.value) || 0)));
  bind('inFollow2', 'change', (c, el) => (c.follow = el.value));

  function commitTime(id, field) {
    $(id).addEventListener('change', (e) => {
      const c = sel();
      if (!c) return;
      const t = parseTime(e.target.value);
      if (t == null) return syncInspectorValues();
      pushUndo(true);
      if (field === 'inPoint') c.inPoint = clamp(t, 0, (c.outPoint || c.duration) - 0.05);
      else c.outPoint = clamp(t, (c.inPoint || 0) + 0.05, c.duration || t);
      edited(c);
      syncInspectorValues();
    });
  }
  commitTime('inIn', 'inPoint');
  commitTime('inOut', 'outPoint');

  $('btnResetTrim').addEventListener('click', () => {
    const c = sel();
    if (!c) return;
    pushUndo(true);
    Object.assign(c, { inPoint: 0, outPoint: null, fadeIn: 0, fadeOut: 0 });
    edited(c);
    syncInspectorValues();
  });

  // Double-click a slider to reset
  const resets = { inVol: 0, inPan: 0, masterVol: 0, inFadeTo: MIN_DB, eqLowG: 0, eqMidG: 0, eqHighG: 0, eqMidQ: 1, eqLowQ: 0.7, eqHighQ: 0.7 };
  Object.entries(resets).forEach(([id, v]) => {
    $(id).addEventListener('dblclick', () => {
      $(id).value = v;
      $(id).dispatchEvent(new Event('input', { bubbles: true }));
    });
  });

  // Hotkey capture
  let listeningKey = false;
  $('inHotkey').addEventListener('click', () => {
    listeningKey = true;
    $('inHotkey').classList.add('listening');
    $('inHotkey').value = 'Press a key…';
  });
  $('inHotkey').addEventListener('blur', () => {
    listeningKey = false;
    $('inHotkey').classList.remove('listening');
    syncInspectorValues();
  });
  $('btnClearKey').addEventListener('click', () => {
    const c = sel();
    if (!c) return;
    pushUndo(true);
    c.hotkey = '';
    edited(c);
    syncInspectorValues();
  });

  $('btnPreview').addEventListener('click', () => fireCue(sel(), { preview: sel()?.type === 'audio' }));
  $('btnStopCue').addEventListener('click', () => {
    const c = sel();
    if (!c) return;
    engine.stopCue(c.type === 'audio' ? c.id : c.target, 0.05);
  });
  $('btnReveal').addEventListener('click', () => sel()?.file && fc.reveal(sel().file));

  // ───────────────────────── EQ ─────────────────────────
  const EQR = {
    hpf: [20, 1000],
    low: [40, 600],
    mid: [150, 8000],
    high: [1500, 16000],
    lpf: [1000, 20000],
  };
  const EQ_PRESETS = {
    phone: { on: true, hpf: { on: true, freq: 400 }, low: { freq: 200, gain: -6 }, mid: { freq: 1500, gain: 6, q: 1.2 }, high: { freq: 3000, gain: -6 }, lpf: { on: true, freq: 3400 } },
    radio: { on: true, hpf: { on: true, freq: 250 }, low: { freq: 150, gain: -3 }, mid: { freq: 1200, gain: 4, q: 0.8 }, high: { freq: 4000, gain: -4 }, lpf: { on: true, freq: 5000 } },
    distant: { on: true, hpf: { on: true, freq: 100 }, low: { freq: 120, gain: -3 }, mid: { freq: 1000, gain: 0, q: 1 }, high: { freq: 4000, gain: -8 }, lpf: { on: true, freq: 2500 } },
    warm: { on: true, hpf: { on: false, freq: 40 }, low: { freq: 150, gain: 3 }, mid: { freq: 1000, gain: 0, q: 1 }, high: { freq: 7000, gain: -2.5 }, lpf: { on: false, freq: 16000 } },
    bright: { on: true, hpf: { on: false, freq: 40 }, low: { freq: 120, gain: -1 }, mid: { freq: 1000, gain: 0, q: 1 }, high: { freq: 6000, gain: 4 }, lpf: { on: false, freq: 16000 } },
    voice: { on: true, hpf: { on: true, freq: 100 }, low: { freq: 200, gain: -3 }, mid: { freq: 3000, gain: 3, q: 1 }, high: { freq: 8000, gain: 1 }, lpf: { on: false, freq: 16000 } },
    rumble: { on: true, hpf: { on: true, freq: 80 }, low: { freq: 120, gain: 0 }, mid: { freq: 1000, gain: 0, q: 1 }, high: { freq: 8000, gain: 0 }, lpf: { on: false, freq: 16000 } },
  };

  function syncEq(c) {
    const e = c.eq || (c.eq = defaultEq());
    for (const band of ['low', 'high']) {
      if (e[band].q == null) e[band].q = 0.7;
      if (!e[band].type) e[band].type = 'shelf';
    }
    $('eqOn').checked = e.on !== false;
    $('inspector').classList.toggle('disabled-eq', e.on === false);
    $('eqHpfOn').checked = e.hpf.on;
    $('eqLpfOn').checked = e.lpf.on;
    const setF = (id, f, [lo, hi]) => {
      $(id).value = logUnmap(f, lo, hi);
      $(id + 'V').textContent = fmtHz(f);
    };
    setF('eqHpfF', e.hpf.freq, EQR.hpf);
    setF('eqLowF', e.low.freq, EQR.low);
    setF('eqMidF', e.mid.freq, EQR.mid);
    setF('eqHighF', e.high.freq, EQR.high);
    setF('eqLpfF', e.lpf.freq, EQR.lpf);
    const setG = (id, g) => {
      $(id).value = g;
      $(id + 'V').textContent = `${g > 0 ? '+' : ''}${g.toFixed(1)} dB`;
    };
    setG('eqLowG', e.low.gain);
    setG('eqMidG', e.mid.gain);
    setG('eqHighG', e.high.gain);
    $('eqMidQ').value = e.mid.q;
    $('eqMidQV').textContent = `Q ${Number(e.mid.q).toFixed(1)}`;
    for (const [band, id] of [
      ['low', 'eqLow'],
      ['high', 'eqHigh'],
    ]) {
      const b = e[band];
      const peq = b.type === 'peq';
      $(id + 'T').textContent = peq ? 'PEQ' : 'SHELF';
      $(id + 'T').classList.toggle('peq', peq);
      $(id + 'Q').value = b.q ?? 0.7;
      $(id + 'QV').textContent = `Q ${Number(b.q ?? 0.7).toFixed(1)}`;
      $(id + 'Q').classList.toggle('q-off', !peq);
      $(id + 'Q').title = peq ? 'Q (width of the band)' : 'Q works in PEQ mode — click SHELF to switch';
    }
    drawEq();
  }

  function eqBind(id, ev, fn) {
    $(id).addEventListener(ev, (evt) => {
      const c = sel();
      if (!c || c.type !== 'audio') return;
      pushUndo();
      if (!c.eq) c.eq = defaultEq();
      fn(c.eq, evt.target);
      // Touching a band turns EQ back on
      if (id !== 'eqOn') c.eq.on = true;
      edited(c);
      syncEq(c);
    });
  }
  eqBind('eqOn', 'change', (e, el) => (e.on = el.checked));
  eqBind('eqHpfOn', 'change', (e, el) => (e.hpf.on = el.checked));
  eqBind('eqLpfOn', 'change', (e, el) => (e.lpf.on = el.checked));
  eqBind('eqHpfF', 'input', (e, el) => {
    e.hpf.freq = logMap(+el.value, ...EQR.hpf);
    e.hpf.on = true;
  });
  eqBind('eqLpfF', 'input', (e, el) => {
    e.lpf.freq = logMap(+el.value, ...EQR.lpf);
    e.lpf.on = true;
  });
  eqBind('eqLowF', 'input', (e, el) => (e.low.freq = logMap(+el.value, ...EQR.low)));
  eqBind('eqMidF', 'input', (e, el) => (e.mid.freq = logMap(+el.value, ...EQR.mid)));
  eqBind('eqHighF', 'input', (e, el) => (e.high.freq = logMap(+el.value, ...EQR.high)));
  eqBind('eqLowG', 'input', (e, el) => (e.low.gain = +el.value));
  eqBind('eqMidG', 'input', (e, el) => (e.mid.gain = +el.value));
  eqBind('eqHighG', 'input', (e, el) => (e.high.gain = +el.value));
  eqBind('eqMidQ', 'input', (e, el) => (e.mid.q = +el.value));
  eqBind('eqLowQ', 'input', (e, el) => (e.low.q = +el.value));
  eqBind('eqHighQ', 'input', (e, el) => (e.high.q = +el.value));
  eqBind('eqLowT', 'click', (e) => (e.low.type = e.low.type === 'peq' ? 'shelf' : 'peq'));
  eqBind('eqHighT', 'click', (e) => (e.high.type = e.high.type === 'peq' ? 'shelf' : 'peq'));

  $('btnEqFlat').addEventListener('click', () => {
    const c = sel();
    if (!c) return;
    pushUndo(true);
    c.eq = defaultEq();
    edited(c);
    syncEq(c);
  });
  $('eqPreset').addEventListener('change', (e) => {
    const c = sel();
    const p = EQ_PRESETS[e.target.value];
    e.target.value = '';
    if (!c || !p) return;
    pushUndo(true);
    c.eq = JSON.parse(JSON.stringify(p));
    edited(c);
    syncEq(c);
  });

  const EQ_FREQS = (() => {
    const n = 256;
    const f = new Float32Array(n);
    for (let i = 0; i < n; i++) f[i] = 20 * Math.pow(1000, i / (n - 1));
    return f;
  })();

  function drawEq() {
    const c = sel();
    const cv = $('eqCurve');
    if (!c || c.type !== 'audio' || !cv.offsetWidth) return;
    const dpr = window.devicePixelRatio || 1;
    const W = (cv.width = cv.offsetWidth * dpr);
    const H = (cv.height = cv.offsetHeight * dpr);
    const g = cv.getContext('2d');
    g.clearRect(0, 0, W, H);
    const yFor = (db) => H / 2 - (db / 24) * (H / 2 - 4 * dpr);
    // grid
    g.strokeStyle = '#222';
    g.lineWidth = 1;
    for (const f of [50, 100, 200, 500, 1000, 2000, 5000, 10000]) {
      const x = (Math.log(f / 20) / Math.log(1000)) * W;
      g.beginPath();
      g.moveTo(x, 0);
      g.lineTo(x, H);
      g.stroke();
    }
    for (const db of [-12, 0, 12]) {
      g.strokeStyle = db === 0 ? '#333' : '#1f1f1f';
      g.beginPath();
      g.moveTo(0, yFor(db));
      g.lineTo(W, yFor(db));
      g.stroke();
    }
    g.fillStyle = '#555';
    g.font = `${9 * dpr}px ui-monospace, monospace`;
    [
      [100, '100'],
      [1000, '1k'],
      [10000, '10k'],
    ].forEach(([f, l]) => g.fillText(l, (Math.log(f / 20) / Math.log(1000)) * W + 3 * dpr, H - 3 * dpr));
    const mag = engine.eqResponse(c.eq, EQ_FREQS);
    const on = c.eq?.on !== false;
    g.beginPath();
    for (let i = 0; i < mag.length; i++) {
      const x = (i / (mag.length - 1)) * W;
      const db = clamp(20 * Math.log10(Math.max(mag[i], 1e-5)), -24, 24);
      i ? g.lineTo(x, yFor(db)) : g.moveTo(x, yFor(db));
    }
    g.strokeStyle = on ? '#cf8035' : '#666';
    g.lineWidth = 2 * dpr;
    g.stroke();
    g.lineTo(W, yFor(0));
    g.lineTo(0, yFor(0));
    g.closePath();
    g.fillStyle = on ? 'rgba(207,128,53,.12)' : 'rgba(120,120,120,.08)';
    g.fill();

    // Draggable band points
    const pts = eqPoints(c.eq, W, H, dpr);
    for (const p of pts) {
      const active = eqDrag?.band === p.band || eqHover === p.band;
      g.beginPath();
      g.arc(p.x, p.y, (active ? 8 : 6.5) * dpr, 0, Math.PI * 2);
      g.fillStyle = p.enabled && on ? p.color : '#121212';
      g.fill();
      g.lineWidth = 2 * dpr;
      g.strokeStyle = p.enabled && on ? '#fff' : p.color;
      g.stroke();
      g.fillStyle = p.enabled && on ? '#121212' : p.color;
      g.font = `bold ${8 * dpr}px -apple-system, sans-serif`;
      g.textAlign = 'center';
      g.textBaseline = 'middle';
      g.fillText(p.short, p.x, p.y + 0.5 * dpr);
    }
    // Readout for the point being dragged or hovered
    const focus = pts.find((p) => p.band === (eqDrag?.band || eqHover));
    if (focus) {
      const b = c.eq[focus.band];
      const parts = [fmtHz(b.freq)];
      if (focus.hasGain) parts.push(`${b.gain > 0 ? '+' : ''}${Number(b.gain).toFixed(1)} dB`);
      if (focus.hasQ) parts.push(`Q ${Number(b.q ?? 0.7).toFixed(1)}`);
      const txt = `${focus.name}  ${parts.join('  ')}`;
      g.font = `${10 * dpr}px ui-monospace, monospace`;
      g.textAlign = 'left';
      g.textBaseline = 'top';
      const tw = g.measureText(txt).width + 10 * dpr;
      const tx = clamp(focus.x - tw / 2, 2 * dpr, W - tw - 2 * dpr);
      const ty = focus.y < H / 2 ? focus.y + 12 * dpr : focus.y - 26 * dpr;
      g.fillStyle = 'rgba(20,20,20,.92)';
      g.fillRect(tx, ty, tw, 16 * dpr);
      g.fillStyle = '#f1f1f1';
      g.fillText(txt, tx + 5 * dpr, ty + 3 * dpr);
    }
    g.textAlign = 'left';
    g.textBaseline = 'alphabetic';
  }

  // ───── Drag-on-graph EQ ─────
  const EQ_BANDS = [
    { band: 'hpf', name: 'Low cut', short: 'LC', color: '#5aa2e0' },
    { band: 'low', name: 'Low', short: 'L', color: '#4cc27a' },
    { band: 'mid', name: 'Mid', short: 'M', color: '#e5b33c' },
    { band: 'high', name: 'High', short: 'H', color: '#e070b8' },
    { band: 'lpf', name: 'High cut', short: 'HC', color: '#a77de0' },
  ];
  let eqDrag = null;
  let eqHover = null;
  const eqX = (f, W) => (Math.log(f / 20) / Math.log(1000)) * W;
  const eqF = (x, W) => 20 * Math.pow(1000, clamp(x / W, 0, 1));
  const eqY = (db, H, dpr) => H / 2 - (db / 24) * (H / 2 - 4 * dpr);
  const eqDb = (y, H, dpr) => ((H / 2 - y) / (H / 2 - 4 * dpr)) * 24;

  function eqPoints(eq, W, H, dpr) {
    return EQ_BANDS.map((d) => {
      const b = eq[d.band];
      const isCut = d.band === 'hpf' || d.band === 'lpf';
      return {
        ...d,
        x: eqX(b.freq, W),
        y: isCut ? eqY(0, H, dpr) : eqY(b.gain, H, dpr),
        enabled: isCut ? !!b.on : true,
        hasGain: !isCut,
        hasQ: d.band === 'mid' || ((d.band === 'low' || d.band === 'high') && b.type === 'peq'),
      };
    });
  }

  function eqHit(e) {
    const c = sel();
    const cv = $('eqCurve');
    if (!c || c.type !== 'audio') return null;
    const dpr = window.devicePixelRatio || 1;
    const r = cv.getBoundingClientRect();
    const px = (e.clientX - r.left) * dpr,
      py = (e.clientY - r.top) * dpr;
    let best = null,
      bd = 14 * dpr;
    for (const p of eqPoints(c.eq, cv.width, cv.height, dpr)) {
      const d = Math.hypot(p.x - px, p.y - py);
      if (d < bd) {
        bd = d;
        best = p;
      }
    }
    return best;
  }

  const eqCv = $('eqCurve');
  eqCv.addEventListener('pointerdown', (e) => {
    if (document.body.classList.contains('show-mode')) return;
    const p = eqHit(e);
    if (!p) return;
    e.preventDefault();
    eqCv.setPointerCapture(e.pointerId);
    pushUndo(true);
    eqDrag = { band: p.band };
    eqCv.style.cursor = 'grabbing';
  });
  eqCv.addEventListener('pointermove', (e) => {
    const c = sel();
    if (!c) return;
    if (!eqDrag) {
      const p = eqHit(e);
      const h = p ? p.band : null;
      eqCv.style.cursor = p ? 'grab' : 'default';
      if (h !== eqHover) {
        eqHover = h;
        drawEq();
      }
      return;
    }
    const dpr = window.devicePixelRatio || 1;
    const r = eqCv.getBoundingClientRect();
    const px = (e.clientX - r.left) * dpr,
      py = (e.clientY - r.top) * dpr;
    const b = c.eq[eqDrag.band];
    const [lo, hi] = EQR[eqDrag.band];
    b.freq = clamp(eqF(px, eqCv.width), lo, hi);
    if (eqDrag.band === 'hpf' || eqDrag.band === 'lpf') b.on = true;
    else b.gain = Math.round(clamp(eqDb(py, eqCv.height, dpr), -18, 18) * 2) / 2;
    c.eq.on = true;
    edited(c);
    syncEq(c);
  });
  const endEqDrag = () => {
    if (!eqDrag) return;
    eqDrag = null;
    eqCv.style.cursor = 'grab';
    drawEq();
  };
  eqCv.addEventListener('pointerup', endEqDrag);
  eqCv.addEventListener('pointercancel', endEqDrag);
  eqCv.addEventListener('pointerleave', () => {
    if (!eqDrag && eqHover) {
      eqHover = null;
      drawEq();
    }
  });
  // Scroll over a point to change its Q (bandwidth)
  eqCv.addEventListener(
    'wheel',
    (e) => {
      const c = sel();
      const p = eqHit(e);
      if (!c || !p) return;
      e.preventDefault();
      const b = c.eq[p.band];
      if (!p.hasQ) {
        if (p.band === 'low' || p.band === 'high') toast('Switch this band to PEQ to change its Q');
        return;
      }
      pushUndo();
      const q = (b.q ?? 0.7) * Math.pow(1.1, e.deltaY < 0 ? 1 : -1);
      b.q = Math.round(clamp(q, 0.3, 8) * 10) / 10;
      c.eq.on = true;
      edited(c);
      syncEq(c);
    },
    { passive: false }
  );
  // Double-click a point: reset its gain (or turn a cut filter on/off)
  eqCv.addEventListener('dblclick', (e) => {
    const c = sel();
    const p = eqHit(e);
    if (!c || !p) return;
    pushUndo(true);
    const b = c.eq[p.band];
    if (p.band === 'hpf' || p.band === 'lpf') b.on = !b.on;
    else b.gain = 0;
    edited(c);
    syncEq(c);
  });

  // ───────────────────────── Waveform editor ─────────────────────────
  const wave = $('wave');
  let waveDirty = true;
  let waveBase = null; // offscreen canvas
  let waveBaseKey = '';
  let waveDrag = null;

  function waveGeom() {
    const c = sel();
    const dpr = window.devicePixelRatio || 1;
    const W = wave.offsetWidth * dpr;
    const H = wave.offsetHeight * dpr;
    const dur = c?.duration || 0;
    return { c, dpr, W, H, dur, x: (t) => (dur ? (t / dur) * W : 0), t: (x) => (dur ? clamp((x / W) * dur, 0, dur) : 0) };
  }

  function drawWave() {
    const { c, dpr, W, H, dur, x } = waveGeom();
    if (!c || c.type !== 'audio' || !W || !H) return;
    if (wave.width !== W || wave.height !== H) {
      wave.width = W;
      wave.height = H;
    }
    const g = wave.getContext('2d');
    g.clearRect(0, 0, W, H);
    const buf = engine.getBuffer(bufKey(c));
    if (!buf) {
      g.fillStyle = '#666';
      g.font = `${12 * dpr}px -apple-system, sans-serif`;
      g.fillText(S.missing.has(c.id) ? 'Audio file missing — click File… or re-import' : 'Loading audio…', 14 * dpr, H / 2);
      return;
    }
    // Base waveform cached per buffer + size
    const key = `${bufKey(c)}|${W}|${H}`;
    if (waveBaseKey !== key) {
      waveBase = document.createElement('canvas');
      waveBase.width = W;
      waveBase.height = H;
      const bg = waveBase.getContext('2d');
      const p = engine.getPeaks(buf);
      const mid = H / 2;
      bg.fillStyle = '#7a7a7a';
      for (let px = 0; px < W; px++) {
        const b0 = Math.floor((px / W) * p.n);
        const b1 = Math.max(b0 + 1, Math.floor(((px + 1) / W) * p.n));
        let lo = 1,
          hi = -1;
        for (let b = b0; b < b1 && b < p.n; b++) {
          if (p.min[b] < lo) lo = p.min[b];
          if (p.max[b] > hi) hi = p.max[b];
        }
        if (hi < lo) continue;
        const y0 = mid - hi * (mid - 4 * dpr);
        const y1 = mid - lo * (mid - 4 * dpr);
        bg.fillRect(px, y0, 1, Math.max(1, y1 - y0));
      }
      waveBaseKey = key;
    }
    g.drawImage(waveBase, 0, 0);

    const inP = c.inPoint || 0;
    const outP = c.outPoint && c.outPoint > inP ? Math.min(c.outPoint, dur) : dur;
    const xi = x(inP),
      xo = x(outP);

    // Tint the active region
    g.globalCompositeOperation = 'source-atop';
    g.fillStyle = c.color || '#cf8035';
    g.globalAlpha = 0.75;
    g.fillRect(xi, 0, xo - xi, H);
    g.globalAlpha = 1;
    g.globalCompositeOperation = 'source-over';
    // Dim outside
    g.fillStyle = 'rgba(0,0,0,.55)';
    g.fillRect(0, 0, xi, H);
    g.fillRect(xo, 0, W - xo, H);

    // Fade envelopes
    const fi = Math.min(c.fadeIn || 0, outP - inP);
    const fo = Math.min(c.fadeOut || 0, outP - inP);
    const top = 14 * dpr;
    g.strokeStyle = '#fff';
    g.lineWidth = 1.5 * dpr;
    g.beginPath();
    g.moveTo(xi, H);
    if (fi > 0) {
      for (let k = 0; k <= 20; k++) {
        const tt = k / 20;
        g.lineTo(xi + (x(inP + fi) - xi) * tt, H - (H - top) * Math.sin((tt * Math.PI) / 2));
      }
    } else g.lineTo(xi, top);
    g.lineTo(x(outP - fo), top);
    if (fo > 0) {
      for (let k = 0; k <= 20; k++) {
        const tt = k / 20;
        g.lineTo(x(outP - fo) + (xo - x(outP - fo)) * tt, top + (H - top) * (1 - Math.cos((tt * Math.PI) / 2)));
      }
    } else g.lineTo(xo, H);
    g.stroke();

    // Fade handles
    const handle = (hx, col) => {
      g.fillStyle = col;
      g.fillRect(hx - 5 * dpr, top - 5 * dpr, 10 * dpr, 10 * dpr);
    };
    handle(x(inP + fi), '#fff');
    handle(x(outP - fo), '#fff');

    // In/Out markers
    const marker = (mx, col, label, alignRight) => {
      g.fillStyle = col;
      g.fillRect(mx - 1 * dpr, 0, 2 * dpr, H);
      g.beginPath();
      const by = H;
      if (alignRight) {
        g.moveTo(mx, by);
        g.lineTo(mx - 12 * dpr, by);
        g.lineTo(mx, by - 12 * dpr);
      } else {
        g.moveTo(mx, by);
        g.lineTo(mx + 12 * dpr, by);
        g.lineTo(mx, by - 12 * dpr);
      }
      g.fill();
      g.font = `bold ${9 * dpr}px -apple-system, sans-serif`;
      g.fillText(label, alignRight ? mx - 26 * dpr : mx + 5 * dpr, 10 * dpr);
    };
    marker(xi, '#4cc27a', 'IN', false);
    marker(xo, '#e0524a', 'OUT', true);

    // Volume automation line
    const pts = autoPts(c);
    if (pts.length || autoMode) {
      const yOf = (db) => autoY(db, H, dpr);
      g.save();
      if (!autoMode) g.globalAlpha = 0.75;
      // guide lines at 0 dB and -20 dB while editing
      if (autoMode) {
        g.setLineDash([4 * dpr, 4 * dpr]);
        g.strokeStyle = 'rgba(255,255,255,.18)';
        g.lineWidth = 1;
        [0, -20].forEach((db) => {
          g.beginPath();
          g.moveTo(0, yOf(db));
          g.lineTo(W, yOf(db));
          g.stroke();
        });
        g.setLineDash([]);
        g.fillStyle = 'rgba(255,255,255,.35)';
        g.font = `${9 * dpr}px ui-monospace, monospace`;
        g.fillText('0 dB', 4 * dpr, yOf(0) - 3 * dpr);
        g.fillText('-20', 4 * dpr, yOf(-20) - 3 * dpr);
      }
      g.strokeStyle = '#e5b33c';
      g.lineWidth = 2 * dpr;
      g.beginPath();
      if (!pts.length) {
        g.moveTo(0, yOf(0));
        g.lineTo(W, yOf(0));
      } else {
        g.moveTo(0, yOf(pts[0].db));
        // sample the line so the dB-straight segments draw accurately
        for (let px = 0; px <= W; px += 3 * dpr) g.lineTo(px, yOf(window.FCAudio.autoDbAt(pts, (px / W) * dur)));
      }
      g.stroke();
      pts.forEach((p, i) => {
        const active = autoDrag === i || autoHover === i;
        g.beginPath();
        g.arc(x(p.t), yOf(p.db), (active ? 6 : 4.5) * dpr, 0, Math.PI * 2);
        g.fillStyle = active ? '#fff' : '#e5b33c';
        g.fill();
        g.strokeStyle = '#121212';
        g.lineWidth = 1.5 * dpr;
        g.stroke();
      });
      const fi2 = autoDrag ?? autoHover;
      if (fi2 != null && pts[fi2]) {
        const p = pts[fi2];
        const txt = `${fmtTime(p.t)}  ${p.db <= MIN_DB ? '−∞' : (p.db > 0 ? '+' : '') + p.db.toFixed(1)} dB`;
        g.font = `${10 * dpr}px ui-monospace, monospace`;
        const tw = g.measureText(txt).width + 10 * dpr;
        const tx = clamp(x(p.t) - tw / 2, 2 * dpr, W - tw - 2 * dpr);
        const ty = yOf(p.db) > 40 * dpr ? yOf(p.db) - 26 * dpr : yOf(p.db) + 12 * dpr;
        g.fillStyle = 'rgba(20,20,20,.92)';
        g.fillRect(tx, ty, tw, 16 * dpr);
        g.fillStyle = '#f1f1f1';
        g.fillText(txt, tx + 5 * dpr, ty + 12 * dpr);
      }
      g.restore();
    }

    // Playheads
    for (const inst of engine.instancesOf(c.id)) {
      const px = x(inst.position());
      g.fillStyle = inst.state === 'paused' ? '#e5b33c' : '#ffffff';
      g.fillRect(px - 1 * dpr, 0, 2 * dpr, H);
    }
  }

  // ───── Volume automation editing ─────
  let autoMode = false;
  let autoDrag = null;
  let autoHover = null;
  const AUTO_TOP = 6,
    AUTO_BOTTOM = -40;
  const autoPts = (c) => (c && c.automation ? c.automation : []);
  function autoY(db, H, dpr) {
    const pad = 8 * dpr;
    const d = db <= MIN_DB ? AUTO_BOTTOM - 4 : db;
    const f = clamp((AUTO_TOP - d) / (AUTO_TOP - (AUTO_BOTTOM - 4)), 0, 1);
    return pad + f * (H - 2 * pad);
  }
  function autoDb(y, H, dpr) {
    const pad = 8 * dpr;
    const f = clamp((y - pad) / (H - 2 * pad), 0, 1);
    const db = AUTO_TOP - f * (AUTO_TOP - (AUTO_BOTTOM - 4));
    return db < AUTO_BOTTOM ? MIN_DB : Math.round(db * 2) / 2;
  }
  function autoHit(ex, ey) {
    const { c, dpr, H, x } = waveGeom();
    const r = wave.getBoundingClientRect();
    const px = (ex - r.left) * dpr,
      py = (ey - r.top) * dpr;
    let best = null,
      bd = 10 * dpr;
    autoPts(c).forEach((p, i) => {
      const d = Math.hypot(x(p.t) - px, autoY(p.db, H, dpr) - py);
      if (d < bd) {
        bd = d;
        best = i;
      }
    });
    return best;
  }
  function sortAuto(c, keepIndex) {
    const keep = c.automation[keepIndex];
    c.automation.sort((a, b) => a.t - b.t);
    return c.automation.indexOf(keep);
  }
  function setAutoMode(on) {
    autoMode = on;
    $('btnAutoMode').classList.toggle('active-mode', on);
    $('waveWrap').classList.toggle('auto-mode', on);
    autoHover = null;
    waveDirty = true;
  }
  $('btnAutoMode').addEventListener('click', () => setAutoMode(!autoMode));
  $('btnAutoClear').addEventListener('click', () => {
    const c = sel();
    if (!c || !autoPts(c).length) return;
    pushUndo(true);
    c.automation = [];
    edited(c);
  });

  function waveHit(ex, ey) {
    const { c, dpr, dur, x } = waveGeom();
    if (!c || !dur) return null;
    const r = wave.getBoundingClientRect();
    const px = (ex - r.left) * dpr;
    const py = (ey - r.top) * dpr;
    const inP = c.inPoint || 0;
    const outP = c.outPoint && c.outPoint > inP ? Math.min(c.outPoint, dur) : dur;
    const near = (hx) => Math.abs(px - hx) < 8 * dpr;
    if (py < 28 * dpr) {
      if (near(x(inP + Math.min(c.fadeIn || 0, outP - inP)))) return 'fadeIn';
      if (near(x(outP - Math.min(c.fadeOut || 0, outP - inP)))) return 'fadeOut';
    }
    if (near(x(inP))) return 'in';
    if (near(x(outP))) return 'out';
    return null;
  }

  wave.addEventListener('mousemove', (e) => {
    if (waveDrag || autoDrag != null) return;
    if (autoMode) {
      const h = autoHit(e.clientX, e.clientY);
      wave.style.cursor = h != null ? 'grab' : 'copy';
      if (h !== autoHover) {
        autoHover = h;
        waveDirty = true;
      }
      return;
    }
    const h = waveHit(e.clientX, e.clientY);
    wave.style.cursor = h ? 'ew-resize' : 'crosshair';
  });
  wave.addEventListener('mouseleave', () => {
    if (autoHover != null) {
      autoHover = null;
      waveDirty = true;
    }
  });
  wave.addEventListener('contextmenu', (e) => {
    if (!autoMode) return;
    e.preventDefault();
    const c = sel();
    const i = autoHit(e.clientX, e.clientY);
    if (c && i != null) {
      pushUndo(true);
      c.automation.splice(i, 1);
      autoHover = null;
      edited(c);
    }
  });
  wave.addEventListener('mousedown', (e) => {
    if (document.body.classList.contains('show-mode')) return;
    if (autoMode) {
      if (e.button !== 0) return;
      const c = sel();
      const { dpr, H, t, dur } = waveGeom();
      if (!c || !dur) return;
      e.preventDefault();
      pushUndo(true);
      let i = autoHit(e.clientX, e.clientY);
      if (e.altKey && i != null) {
        c.automation.splice(i, 1);
        edited(c);
        return;
      }
      if (i == null) {
        const r = wave.getBoundingClientRect();
        if (!c.automation) c.automation = [];
        const tm = Math.round(t((e.clientX - r.left) * dpr) * 100) / 100;
        const pts = autoPts(c);
        // A new point lands on the current line (so adding it doesn't change the sound) unless there is no line yet
        const db = pts.length ? Math.round(window.FCAudio.autoDbAt(pts, tm) * 2) / 2 : autoDb((e.clientY - r.top) * dpr, H, dpr);
        c.automation.push({ t: tm, db });
        i = sortAuto(c, c.automation.length - 1);
        edited(c);
      }
      autoDrag = i;
      wave.style.cursor = 'grabbing';
      return;
    }
    const h = waveHit(e.clientX, e.clientY);
    if (!h) return;
    pushUndo(true);
    waveDrag = h;
    e.preventDefault();
  });
  window.addEventListener('mousemove', (e) => {
    if (autoDrag != null) {
      const c = sel();
      const { dpr, H, t } = waveGeom();
      if (!c || !c.automation[autoDrag]) return;
      const r = wave.getBoundingClientRect();
      const p = c.automation[autoDrag];
      p.t = Math.round(t((e.clientX - r.left) * dpr) * 100) / 100;
      p.db = autoDb((e.clientY - r.top) * dpr, H, dpr);
      autoDrag = sortAuto(c, autoDrag);
      edited(c);
      return;
    }
    if (!waveDrag) return;
    const { c, dpr, dur, t } = waveGeom();
    if (!c) return;
    const r = wave.getBoundingClientRect();
    const tm = t((e.clientX - r.left) * dpr);
    const inP = c.inPoint || 0;
    const outP = c.outPoint && c.outPoint > inP ? Math.min(c.outPoint, dur) : dur;
    if (waveDrag === 'in') c.inPoint = clamp(tm, 0, outP - 0.05);
    else if (waveDrag === 'out') c.outPoint = clamp(tm, inP + 0.05, dur);
    else if (waveDrag === 'fadeIn') c.fadeIn = Math.round(clamp(tm - inP, 0, outP - inP - (c.fadeOut || 0)) * 10) / 10;
    else if (waveDrag === 'fadeOut') c.fadeOut = Math.round(clamp(outP - tm, 0, outP - inP - (c.fadeIn || 0)) * 10) / 10;
    edited(c);
    syncInspectorValues();
  });
  window.addEventListener('mouseup', () => {
    waveDrag = null;
    if (autoDrag != null) {
      autoDrag = null;
      waveDirty = true;
      wave.style.cursor = autoMode ? 'grab' : 'crosshair';
    }
  });
  wave.addEventListener('dblclick', (e) => {
    const { c, dpr, t } = waveGeom();
    if (!c) return;
    if (autoMode) {
      // double-click a point to remove it
      const i = autoHit(e.clientX, e.clientY);
      if (i != null) {
        pushUndo(true);
        c.automation.splice(i, 1);
        autoHover = null;
        edited(c);
      }
      return;
    }
    const r = wave.getBoundingClientRect();
    fireCue(c, { preview: true, from: t((e.clientX - r.left) * dpr) });
  });

  // ───────────────────────── Cue commands ─────────────────────────
  function addControlCue(type) {
    const target = sel();
    if (!target || target.type !== 'audio') {
      toast(`Select the audio cue you want to ${type} first`);
      return;
    }
    pushUndo(true);
    const c = newControlCue(type, target);
    // Place after the currently selected cue
    const at = cueIndex(target.id) + 1;
    c.number = numberAt(at);
    cues().splice(at, 0, c);
    S.selectedId = c.id;
    markDirty();
    renderAll();
  }

  function addMicCue() {
    pushUndo(true);
    const c = newControlCue('mics', null);
    c.micScene = S.show.console.scenes[0]?.id || '';
    const at = S.selectedId ? cueIndex(S.selectedId) + 1 : cues().length;
    c.number = numberAt(at);
    cues().splice(at, 0, c);
    S.selectedId = c.id;
    if (!S.standbyId) S.standbyId = c.id;
    markDirty();
    renderAll();
    if (!S.show.console.scenes.length) toast('Set up mic scenes in Console first');
  }

  function duplicate() {
    const c = sel();
    if (!c) return;
    if (c._pad) return duplicatePad(c);
    pushUndo(true);
    const copy = JSON.parse(JSON.stringify(c));
    copy.id = uid();
    copy.hotkey = '';
    copy.midi = '';
    copy._blobKey = c._blobKey;
    const at = cueIndex(c.id) + 1;
    copy.number = numberAt(at);
    cues().splice(at, 0, copy);
    S.selectedId = copy.id;
    markDirty();
    renderAll();
  }

  function del() {
    const c = sel();
    if (!c) return;
    if (c._pad) return removePad(c);
    pushUndo(true);
    engine.stopCue(c.id, 0.05);
    const i = cueIndex(c.id);
    cues().splice(i, 1);
    const neighbour = cues()[i] || cues()[i - 1];
    if (S.standbyId === c.id) S.standbyId = neighbour?.id || null;
    S.selectedId = neighbour?.id || null;
    markDirty();
    renderAll();
  }

  function renumber() {
    if (!cues().length) return;
    pushUndo(true);
    cues().forEach((c, i) => (c.number = String(i + 1)));
    markDirty();
    renderAll();
  }

  function moveStandby(dir) {
    if (!cues().length) return;
    let i = cueIndex(S.standbyId);
    if (i < 0) i = dir > 0 ? -1 : cues().length;
    i = clamp(i + dir, 0, cues().length - 1);
    S.standbyId = cues()[i].id;
    S.selectedId = S.standbyId;
    renderList();
    updateStandby();
    renderInspector();
    scrollToStandby();
  }

  // ───────────────────────── Show files ─────────────────────────
  function loadShowData(data, path, { dirty = false, standby = null } = {}) {
    if (!data || !Array.isArray(data.cues)) throw new Error('Not an Theatre Control show file');
    stopAll();
    const def = newShow();
    S.show = { ...def, ...data, settings: { ...def.settings, ...(data.settings || {}) }, console: { ...def.console, ...(data.console || {}) }, feedback: { sets: {}, ...(data.feedback || {}) } };
    S.show.cues.forEach((c) => {
      if (c.type === 'audio' && !c.eq) c.eq = defaultEq();
    });
    S.showPath = path || null;
    S.undo = [];
    S.missing.clear();
    S.standbyId = standby && cueById(standby) ? standby : cues()[0]?.id || null;
    S.selectedId = S.standbyId;
    applySettings();
    dirty ? markDirty() : markClean();
    renderAll();
    cues().forEach(loadCueAudio);
    if (typeof consoleAutoConnect === 'function') consoleAutoConnect();
  }

  async function openShow() {
    if (!fc.isDesktop) return toast('Opening shows needs the desktop app');
    if (S.dirty && !confirm('You have unsaved changes. Open another show anyway?')) return;
    try {
      const r = await fc.openShow();
      if (r) loadShowData(r.data, r.path);
    } catch (e) {
      toast('Couldn’t open show: ' + e.message, true, 6000);
    }
  }
  async function openShowPath(p) {
    if (!p) return;
    if (S.dirty && !confirm('You have unsaved changes. Open another show anyway?')) return;
    try {
      const r = await fc.openShowPath(p);
      loadShowData(r.data, r.path);
    } catch (e) {
      toast('Couldn’t open show: ' + e.message, true, 6000);
    }
  }

  async function saveShow(saveAs = false) {
    if (!fc.isDesktop) {
      const blob = new Blob([JSON.stringify(serialShow(), null, 2)], { type: 'application/json' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `${S.show.name || 'show'}.fcshow`;
      a.click();
      markClean();
      return true;
    }
    try {
      const p = await fc.saveShow({ path: S.showPath, data: serialShow(), saveAs });
      if (!p) return false;
      S.showPath = p;
      markClean();
      toast('Saved');
      return true;
    } catch (e) {
      toast('Save failed: ' + e.message, true, 6000);
      return false;
    }
  }

  // ───── Collect show into one folder ─────
  async function collectShow() {
    if (!fc.isDesktop) return toast('Collect needs the desktop app');
    if (!S.showPath) {
      toast('First choose where to save the show — the Audio folder goes next to it');
      if (!(await saveShow(true))) return;
    }
    const files = cues()
      .filter((c) => c.type === 'audio' && c.file)
      .map((c) => ({ id: c.id, file: c.file }));
    if (!files.length) return toast('No audio files to collect');
    toast(`Collecting ${files.length} file${files.length === 1 ? '' : 's'}…`);
    let r;
    try {
      r = await fc.collectShow(S.showPath, files);
    } catch (e) {
      return toast('Collect failed: ' + e.message, true, 6000);
    }
    pushUndo(true);
    for (const c of cues()) {
      const np = r.map[c.id];
      if (!np || np === c.file) continue;
      const buf = engine.getBuffer(c.file);
      if (buf) engine.buffers.set(np, buf); // keep the loaded audio, under its new path
      c.file = np;
      c.fileName = np.split(/[\\/]/).pop();
    }
    await saveShow(false);
    renderAll();
    const mb = (r.bytes / 1048576).toFixed(1);
    toast(
      `Collected into the Audio folder: ${r.copied} file${r.copied === 1 ? '' : 's'} copied (${mb} MB)${r.missing.length ? ` · ${r.missing.length} missing: ${r.missing.slice(0, 3).join(', ')}` : ''}`,
      !!r.missing.length,
      7000
    );
  }

  // ───── Automatic backups ─────
  let backupRev = 0,
    backedUpRev = 0;
  async function backupNow() {
    if (!fc.isDesktop || !fc.backupShow || !cues().length || backupRev === backedUpRev) return;
    const rev = backupRev;
    try {
      await fc.backupShow({ path: S.showPath, data: serialShow() });
      backedUpRev = rev;
    } catch (e) {
      console.warn('backup failed', e);
    }
  }
  setInterval(backupNow, 3 * 60 * 1000);

  function newShowCmd() {
    if (S.dirty && !confirm('You have unsaved changes. Start a new show anyway?')) return;
    loadShowData(newShow(), null);
  }

  $('showName').addEventListener('input', (e) => {
    S.show.name = e.target.value;
    markDirty();
  });

  // ───────────────────────── Settings ─────────────────────────
  function applySettings() {
    const s = S.show.settings;
    $('masterVol').value = s.masterDb;
    $('masterVal').textContent = fmtDb(s.masterDb);
    engine.setMasterDb(s.masterDb);
    if (s.outputDeviceId) engine.setOutputDevice(s.outputDeviceId);
  }

  $('masterVol').addEventListener('input', (e) => {
    S.show.settings.masterDb = Number(e.target.value);
    $('masterVal').textContent = fmtDb(S.show.settings.masterDb);
    engine.setMasterDb(S.show.settings.masterDb);
    markDirty();
  });

  async function listOutputs() {
    const selEl = $('outDevice');
    let devices = [];
    try {
      devices = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'audiooutput');
    } catch {}
    const supported = typeof engine.ctx.setSinkId === 'function';
    selEl.innerHTML =
      '<option value="">System default</option>' +
      devices
        .filter((d) => d.deviceId && d.deviceId !== 'default')
        .map((d, i) => `<option value="${esc(d.deviceId)}">${esc(d.label || `Output ${i + 1}`)}</option>`)
        .join('');
    selEl.value = S.show.settings.outputDeviceId || '';
    selEl.disabled = !supported;
  }
  $('outDevice').addEventListener('change', async (e) => {
    const ok = await engine.setOutputDevice(e.target.value);
    if (ok) {
      S.show.settings.outputDeviceId = e.target.value;
      markDirty();
      toast('Audio output changed');
    } else toast('Couldn’t switch to that output', true);
  });

  function openModal(id) {
    $(id).hidden = false;
    document.body.classList.add('modal-open');
  }
  function closeModals() {
    document.querySelectorAll('.modal').forEach((m) => (m.hidden = true));
    document.body.classList.remove('modal-open');
  }
  document.querySelectorAll('.modal').forEach((m) => {
    m.addEventListener('mousedown', (e) => {
      if (e.target === m) closeModals();
    });
    m.querySelectorAll('[data-close]').forEach((b) => b.addEventListener('click', closeModals));
  });

  $('btnSettings').addEventListener('click', async () => {
    const s = S.show.settings;
    $('panicFade').value = s.panicFade;
    $('defFadeIn').value = s.defFadeIn;
    $('defFadeOut').value = s.defFadeOut;
    $('autoAdvance').checked = s.autoAdvance !== false;
    fillClockSettings();
    await listOutputs();
    openModal('settingsModal');
  });
  const setNum = (id, key) =>
    $(id).addEventListener('input', (e) => {
      S.show.settings[key] = Math.max(0, Number(e.target.value) || 0);
      markDirty();
    });
  setNum('panicFade', 'panicFade');
  setNum('defFadeIn', 'defFadeIn');
  setNum('defFadeOut', 'defFadeOut');
  $('autoAdvance').addEventListener('change', (e) => {
    S.show.settings.autoAdvance = e.target.checked;
    markDirty();
  });

  // ───────────────────────── YouTube ─────────────────────────
  const YT_RE = /https?:\/\/(?:www\.|m\.|music\.)?(?:youtube\.com\/(?:watch\?[^\s]*v=|shorts\/|live\/|embed\/)|youtu\.be\/)[A-Za-z0-9_-]{11}[^\s]*/gi;
  const extractYt = (text) => [...new Set(String(text || '').match(YT_RE) || [])];

  function openYt(prefill = '') {
    if (document.body.classList.contains('show-mode')) return toast('Turn off Show Mode to add cues');
    $('ytUrls').value = prefill;
    openModal('ytModal');
    setTimeout(() => $('ytUrls').focus(), 30);
  }

  $('btnYtGo').addEventListener('click', () => {
    const urls = extractYt($('ytUrls').value);
    if (!urls.length) return toast('Paste a YouTube link first', true);
    closeModals();
    urls.forEach(startDownload);
  });
  $('btnYtFolder').addEventListener('click', () => fc.isDesktop && fc.ytOpenFolder());
  $('btnYtUpdate').addEventListener('click', async () => {
    if (!fc.isDesktop) return toast('Needs the desktop app');
    $('ytVersion').textContent = 'Updating…';
    try {
      const v = await fc.ytUpdate();
      $('ytVersion').textContent = `Up to date (${v})`;
    } catch (e) {
      $('ytVersion').textContent = 'Update failed: ' + e.message;
    }
  });

  const downloads = new Map();
  function renderDownloads() {
    const list = $('dlList');
    if (!downloads.size) {
      list.innerHTML = '<div class="active-empty small">Paste a YouTube link to import it.</div>';
      return;
    }
    list.innerHTML = [...downloads.values()]
      .reverse()
      .map(
        (d) => `<div class="dl ${d.state}" data-dl="${d.id}">
          <div class="dl-top"><span class="dl-name">${esc(d.title || d.url)}</span>
          ${d.state === 'run' ? '<button class="row-btn" data-dla="cancel" title="Cancel">✕</button>' : '<button class="row-btn" data-dla="clear" title="Clear">✕</button>'}</div>
          <div class="dl-bar"><div class="dl-fill" style="width:${d.percent || 0}%"></div></div>
          <div class="dl-status">${esc(d.status || '')}</div></div>`
      )
      .join('');
  }
  $('dlList').addEventListener('click', (e) => {
    const a = e.target.closest('[data-dla]')?.dataset.dla;
    const id = e.target.closest('.dl')?.dataset.dl;
    if (!a || !id) return;
    if (a === 'cancel') fc.ytCancel(id);
    else {
      downloads.delete(id);
      renderDownloads();
    }
  });

  async function startDownload(url) {
    if (!fc.isDesktop) return toast('YouTube import needs the Theatre Control desktop app', true);
    const id = uid();
    downloads.set(id, { id, url, state: 'run', percent: 0, status: 'Queued…' });
    renderDownloads();
    try {
      const r = await fc.ytDownload(id, url);
      const d = downloads.get(id);
      if (d) Object.assign(d, { state: 'done', percent: 100, status: 'Added to cue list' });
      renderDownloads();
      await addAudioCues([{ path: r.filePath, name: r.title }], { atEnd: true });
      toast(`Imported “${r.title}”`);
      setTimeout(() => {
        if (downloads.get(id)?.state === 'done') {
          downloads.delete(id);
          renderDownloads();
        }
      }, 8000);
    } catch (e) {
      const d = downloads.get(id);
      const msg = String(e.message || e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
      if (d) Object.assign(d, { state: 'err', status: msg });
      renderDownloads();
    }
  }
  if (fc.isDesktop) {
    fc.on('yt:progress', (p) => {
      const d = downloads.get(p.id);
      if (!d) return;
      if (p.title) d.title = p.title;
      if (p.status) d.status = p.status;
      if (p.percent != null) {
        d.percent = p.percent;
        if (!p.status) d.status = `${p.percent.toFixed(0)}%`;
      }
      const el = document.querySelector(`.dl[data-dl="${p.id}"]`);
      if (el) {
        el.querySelector('.dl-fill').style.width = `${d.percent || 0}%`;
        el.querySelector('.dl-status').textContent = d.status || '';
        el.querySelector('.dl-name').textContent = d.title || d.url;
      } else renderDownloads();
    });
  }

  // Paste a YouTube link anywhere → import
  document.addEventListener('paste', (e) => {
    if (isTyping(document.activeElement)) return;
    const text = e.clipboardData?.getData('text') || '';
    const urls = extractYt(text);
    if (urls.length) {
      e.preventDefault();
      if (document.body.classList.contains('show-mode')) return toast('Turn off Show Mode to add cues');
      urls.forEach(startDownload);
      toast(`Downloading ${urls.length} YouTube link${urls.length > 1 ? 's' : ''}…`);
    }
  });

  // ───────────────────────── Buttons ─────────────────────────
  $('btnGo').addEventListener('click', () => go());
  $('btnPause').addEventListener('click', pauseAll);
  $('btnFadeAll').addEventListener('click', fadeAll);
  $('btnStopAll').addEventListener('click', stopAll);
  $('btnAddAudio').addEventListener('click', importAudio);
  $('btnAddYT').addEventListener('click', () => openYt());
  $('btnAddFade').addEventListener('click', () => addControlCue('fade'));
  $('btnAddStop').addEventListener('click', () => addControlCue('stop'));
  $('btnAddMics').addEventListener('click', addMicCue);
  $('btnDup').addEventListener('click', duplicate);
  $('btnDel').addEventListener('click', del);
  $('btnRenumber').addEventListener('click', renumber);
  $('btnUndo').addEventListener('click', undo);
  $('btnNew').addEventListener('click', newShowCmd);
  $('btnCollect').addEventListener('click', () => {
    closeModals();
    collectShow();
  });
  $('btnBackups').addEventListener('click', () => fc.isDesktop && fc.openBackups(S.showPath));
  $('btnOpen').addEventListener('click', openShow);
  $('btnSave').addEventListener('click', () => saveShow(false));
  $('showMode').addEventListener('change', (e) => {
    document.body.classList.toggle('show-mode', e.target.checked);
    renderList();
    toast(e.target.checked ? 'Show Mode on — editing locked' : 'Show Mode off');
  });
  // Buttons shouldn't keep focus (so Space always means GO)
  document.addEventListener('mouseup', (e) => {
    const b = e.target.closest('button');
    if (b) setTimeout(() => b.blur(), 0);
  });

  if (fc.isDesktop) {
    fc.on('menu:new', newShowCmd);
    fc.on('menu:open', openShow);
    fc.on('menu:save', () => saveShow(false));
    fc.on('menu:saveas', () => saveShow(true));
    fc.on('menu:import', importAudio);
    fc.on('menu:youtube', () => openYt());
    fc.on('menu:collect', () => collectShow());
    fc.on('menu:backups', () => fc.openBackups(S.showPath));
    fc.on('show:open-path', openShowPath);
    fc.on('app:request-close', async () => {
      if (S.dirty) {
        if (confirm(`Save changes to “${S.show.name}” before closing?`)) {
          if (!(await saveShow(false))) return fc.cancelClose && fc.cancelClose();
        } else if (!confirm('Close without saving? Your changes will be lost.')) return fc.cancelClose && fc.cancelClose();
      }
      // stop sound and close the sound effects window before going
      try {
        engine.stopAll(0);
      } catch {}
      try {
        if (P.win && !P.win.closed) P.win.close();
      } catch {}
      fc.confirmClose();
    });
    fc.info().then((i) => {
      $('appVersion').textContent = 'v' + i.version;
      $('brandVer').textContent = 'v' + i.version;
      document.title = `Theatre Control ${i.version}`;
    });
  }

  // ───────────────────────── Keyboard ─────────────────────────
  document.addEventListener(
    'keydown',
    (e) => {
      const mod = e.metaKey || e.ctrlKey;

      // Hotkey capture mode
      if (listeningKey) {
        e.preventDefault();
        const c = sel();
        if (e.code === 'Escape') {
          $('inHotkey').blur();
          return;
        }
        if (KEY_RESERVED.includes(e.code) || mod) {
          toast(`${keyLabel(e.code)} is reserved — pick another key`, true);
          return;
        }
        const clash = [...cues(), ...P.pads].find((x) => x.hotkey === e.code && x.id !== c.id);
        if (clash) toast(`Moved ${keyLabel(e.code)} from ${clash._pad ? '“' + clash.name + '”' : 'cue ' + clash.number}`);
        pushUndo(true);
        if (clash) clash.hotkey = '';
        c.hotkey = e.code;
        edited(c);
        if (clash) clash._pad ? padEdited(clash) : renderRow(clash);
        $('inHotkey').blur();
        return;
      }

      if (e.code === 'Escape') {
        if (document.body.classList.contains('modal-open')) {
          closeModals();
          return;
        }
        e.preventDefault();
        if (document.activeElement && document.activeElement !== document.body) document.activeElement.blur();
        if (e.shiftKey) stopAll();
        else fadeAll();
        return;
      }
      if (document.body.classList.contains('modal-open')) return;

      if (mod) {
        const k = e.key.toLowerCase();
        if (k === 's') {
          e.preventDefault();
          saveShow(e.shiftKey);
        } else if (k === 'o') {
          e.preventDefault();
          openShow();
        } else if (k === 'n') {
          e.preventDefault();
          newShowCmd();
        } else if (k === 'i' && !fc.isDesktop) {
          e.preventDefault();
          importAudio();
        } else if (k === 'z' && !isTyping(document.activeElement)) {
          e.preventDefault();
          undo();
        } else if (k === 'd' && !isTyping(document.activeElement)) {
          e.preventDefault();
          duplicate();
        }
        return;
      }

      if (isTyping(document.activeElement) || document.activeElement?.tagName === 'SELECT') return;

      switch (e.code) {
        case 'Space':
          e.preventDefault();
          if (!e.repeat) go();
          return;
        case 'KeyP':
          e.preventDefault();
          pauseAll();
          return;
        case 'ArrowDown':
          e.preventDefault();
          moveStandby(1);
          return;
        case 'ArrowUp':
          e.preventDefault();
          moveStandby(-1);
          return;
        case 'Enter':
          e.preventDefault();
          if (sel()) fireCue(sel(), { preview: sel().type === 'audio' });
          return;
        case 'Delete':
        case 'Backspace':
          if (document.body.classList.contains('show-mode')) return;
          e.preventDefault();
          del();
          return;
      }
      if (e.repeat) return;
      const hk = cues().find((c) => c.hotkey && c.hotkey === e.code);
      if (hk) {
        e.preventDefault();
        fireCue(hk);
        return;
      }
      const hp = P.pads.find((p) => p.hotkey && p.hotkey === e.code);
      if (hp) {
        e.preventDefault();
        firePad(hp);
      }
    },
    true
  );


  // ───────────────────────── Remote control ─────────────────────────
  const R = {
    cfg: (() => {
      try {
        return { enabled: false, pin: '', port: 8615, ...JSON.parse(localStorage.getItem('fc-remote') || '{}') };
      } catch {
        return { enabled: false, pin: '', port: 8615 };
      }
    })(),
    info: null,
    cuesSig: '',
    lastPush: 0,
    pick: 0,
  };
  const saveRemoteCfg = () => localStorage.setItem('fc-remote', JSON.stringify(R.cfg));

  function remoteUrl() {
    if (!R.info || !R.info.running) return '';
    const urls = [...R.info.urls, ...(R.info.bonjour ? [R.info.bonjour] : [])];
    const base = urls[R.pick] || urls[0] || '';
    return base;
  }

  function renderRemote() {
    const on = !!(R.info && R.info.running);
    $('btnRemote').classList.toggle('on', on);
    $('remoteOn').checked = on;
    $('remoteBody').hidden = !on;
    if (!on) {
      $('remoteClients').textContent = '';
      return;
    }
    const urls = [...R.info.urls, ...(R.info.bonjour ? [R.info.bonjour] : [])];
    if (!urls.length) {
      $('remoteUrl').textContent = 'Not connected to a network';
      $('qrBox').innerHTML = '';
      return;
    }
    if (R.pick >= urls.length) R.pick = 0;
    const base = urls[R.pick];
    $('remoteUrl').textContent = base.replace(/^http:\/\//, '');
    const pick = $('remoteUrlPick');
    pick.hidden = urls.length < 2;
    pick.innerHTML = urls.map((u, i) => `<option value="${i}">${esc(u.replace(/^http:\/\//, ''))}${i === 0 ? ' (recommended)' : ''}</option>`).join('');
    pick.value = String(R.pick);
    const qrUrl = R.cfg.pin ? `${base}/?pin=${encodeURIComponent(R.cfg.pin)}` : base;
    try {
      $('qrBox').innerHTML = window.FCQR.toSvg(qrUrl, { margin: 2 });
    } catch {
      $('qrBox').innerHTML = '';
    }
    if (document.activeElement !== $('remotePin')) $('remotePin').value = R.cfg.pin || '';
    const n = R.info.clients || 0;
    $('remoteClients').textContent = n ? `${n} device${n > 1 ? 's' : ''} connected` : 'No devices connected yet';
  }

  async function remoteStart() {
    if (!fc.isDesktop) return toast('Remote control needs the desktop app');
    try {
      R.info = await fc.remoteStart(R.cfg.port, R.cfg.pin);
      R.cfg.enabled = true;
      R.cuesSig = '';
      saveRemoteCfg();
      pushRemote(true);
    } catch (e) {
      toast('Couldn’t start remote: ' + e.message, true, 6000);
    }
    renderRemote();
  }
  async function remoteStop() {
    if (!fc.isDesktop) return;
    R.info = await fc.remoteStop();
    R.cfg.enabled = false;
    saveRemoteCfg();
    renderRemote();
  }

  function remoteSnapshot(includeCues) {
    const sb = cueById(S.standbyId);
    const snap = {
      show: S.show.name,
      version: $('appVersion').textContent.replace(/^v/, ''),
      standby: sb ? { id: sb.id, number: sb.number, label: cueLabel(sb), notes: sb.notes || '' } : null,
      paused: engine.anyPaused(),
      masterDb: S.show.settings.masterDb,
      fb: window.FCFeedback ? window.FCFeedback.remoteState() : null,
      spotify: typeof SP !== 'undefined' && spOn() ? { playing: !!(SP.state && SP.state.is_playing), title: SP.state?.item?.name || '', artist: (SP.state?.item?.artists || []).map((a) => a.name).join(', ') } : null,
      active: [...engine.instances.values()].map((i) => {
        const c = cueById(i.cueId) || padById(i.cueId) || i.cue;
        const len = i.length;
        const el = i.cue.loop ? i.elapsed() % len : i.elapsed();
        return { id: i.id, cueId: i.cueId, number: c.number, label: cueLabel(c), color: c.color || '', state: i.state, loop: !!i.cue.loop, elapsed: el, length: len, remaining: i.cue.loop ? null : i.remaining() };
      }),
    };
    if (includeCues) {
      snap.cues = cues().map((c) => ({ id: c.id, number: c.number, label: cueLabel(c), type: c.type, color: c.color || '', len: cueLength(c), hotkey: keyLabel(c.hotkey) }));
      snap.pads = P.pads.map((p) => ({ id: p.id, name: p.name, category: p.category, color: padColor(p), loop: !!p.loop }));
    }
    return snap;
  }

  function pushRemote(force) {
    if (!R.info || !R.info.running) return;
    const now = performance.now();
    if (!force && now - R.lastPush < 200) return;
    R.lastPush = now;
    const sig = cues().map((c) => `${c.id}|${c.number}|${cueLabel(c)}|${c.color}|${cueLength(c)}|${c.hotkey}`).join('\n') + P.pads.map((p) => `${p.id}|${p.name}|${p.category}|${padColor(p)}`).join('\n');
    const withCues = force || sig !== R.cuesSig;
    R.cuesSig = sig;
    fc.remoteState(remoteSnapshot(withCues));
  }

  function remoteCommand(cmd) {
    const inst = cmd.inst != null ? engine.instances.get(Number(cmd.inst)) : null;
    switch (cmd.cmd) {
      case 'go':
        go(true);
        break;
      case 'pause':
        pauseAll();
        break;
      case 'fadeAll':
        fadeAll();
        break;
      case 'stopAll':
        stopAll();
        break;
      case 'fire': {
        const c = cueById(cmd.id);
        if (c) fireCue(c);
        break;
      }
      case 'spotify': {
        const ok = ['play', 'pause', 'next', 'previous', 'fadeOut', 'fadeIn'];
        if (ok.includes(cmd.op)) spCall({ action: cmd.op, sec: cmd.op.startsWith('fade') ? 5 : undefined }, { quiet: true }).then(() => setTimeout(spPoll, 400));
        break;
      }
      case 'firePad': {
        const p = padById(cmd.id);
        if (p) firePad(p); // a looping pad toggles off on the second press
        break;
      }
      case 'stopCue':
        if (inst) inst.stop(0);
        else if (cmd.id) engine.stopCue(cmd.id, 0.05);
        break;
      case 'fadeCue':
        if (inst) inst.stop(Math.max(1, inst.cue.fadeOut || 0, S.show.settings.panicFade || 2));
        break;
      case 'pauseInst':
        if (inst) inst.state === 'paused' ? inst.resume() : inst.pause();
        renderActive();
        break;
      case 'standby':
        if (cueById(cmd.id)) {
          S.standbyId = cmd.id;
          renderList();
          updateStandby();
          scrollToStandby();
        }
        break;
      case 'next':
        moveStandby(1);
        break;
      case 'prev':
        moveStandby(-1);
        break;
      case 'micsHome':
        applyMicScene('home');
        break;
      case 'fbApply':
        if (window.FCFeedback) window.FCFeedback.applySuggestion();
        break;
      case 'fbFreeze':
        if (window.FCFeedback) window.FCFeedback.toggleFreeze();
        break;
      case 'master': {
        const v = clamp(Number(cmd.value) || 0, -60, 6);
        S.show.settings.masterDb = v;
        $('masterVol').value = v;
        $('masterVal').textContent = fmtDb(v);
        engine.setMasterDb(v);
        markDirty();
        break;
      }
    }
    pushRemote(true);
  }

  $('btnRemote').addEventListener('click', async () => {
    if (fc.isDesktop) R.info = await fc.remoteInfo();
    renderRemote();
    openModal('remoteModal');
  });
  $('remoteOn').addEventListener('change', (e) => (e.target.checked ? remoteStart() : remoteStop()));
  $('remoteUrlPick').addEventListener('change', (e) => {
    R.pick = Number(e.target.value);
    renderRemote();
  });
  async function setRemotePin(pin) {
    R.cfg.pin = pin;
    saveRemoteCfg();
    if (fc.isDesktop && R.info && R.info.running) R.info = await fc.remoteSetPin(pin);
    renderRemote();
  }
  $('remotePin').addEventListener('change', (e) => setRemotePin(e.target.value.replace(/\D/g, '').slice(0, 8)));
  $('btnPinRandom').addEventListener('click', () => setRemotePin(String(Math.floor(1000 + Math.random() * 9000))));
  $('btnPinClear').addEventListener('click', () => setRemotePin(''));

  if (fc.isDesktop) {
    fc.on('remote:cmd', remoteCommand);
    if (R.cfg.enabled) remoteStart();
    // Timer rather than animation frame, so the remote stays live when the window is minimised
    setInterval(() => pushRemote(false), 250);
    // Keep the connected-device count fresh while the window is open
    setInterval(async () => {
      if (!$('remoteModal').hidden && R.info && R.info.running) {
        R.info = await fc.remoteInfo();
        renderRemote();
      }
    }, 2000);
  }




  // ───────────────────────── Clock settings (saved on this computer) ─────────────────────────
  const CLK = (() => {
    try {
      return { tz: '', h12: false, secs: true, ...JSON.parse(localStorage.getItem('fc-clock') || '{}') };
    } catch {
      return { tz: '', h12: false, secs: true };
    }
  })();
  let clockFmt = null;
  let osOffsetMin = null; // from the operating system, refreshed regularly
  const fixedOffset = (tz) => {
    const m = /^UTC([+-])(\d{1,2})(?::(\d\d))?$/.exec(tz || '');
    return m ? (m[1] === '-' ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3] || 0)) : null;
  };
  // Offset to apply by hand (format the shifted time as UTC), or null to let the named zone do it
  function manualOffset() {
    if (!CLK.tz) return osOffsetMin;
    return fixedOffset(CLK.tz);
  }
  function makeClockFmt() {
    const opts = { hour: '2-digit', minute: '2-digit', hour12: !!CLK.h12 };
    if (CLK.secs) opts.second = '2-digit';
    if (manualOffset() != null) opts.timeZone = 'UTC';
    else if (CLK.tz) opts.timeZone = CLK.tz;
    try {
      clockFmt = new Intl.DateTimeFormat(CLK.h12 ? 'en-US' : 'en-GB', opts);
    } catch {
      CLK.tz = '';
      delete opts.timeZone;
      clockFmt = new Intl.DateTimeFormat(CLK.h12 ? 'en-US' : 'en-GB', opts);
    }
  }
  function clockText(d) {
    if (!clockFmt) makeClockFmt();
    const off = manualOffset();
    return clockFmt.format(off != null ? new Date(d.getTime() + off * 60000) : d);
  }
  const fmtOffset = (min) => `UTC${min < 0 ? '−' : '+'}${Math.floor(Math.abs(min) / 60)}${Math.abs(min) % 60 ? ':' + String(Math.abs(min) % 60).padStart(2, '0') : ''}`;
  async function refreshOsOffset() {
    if (!fc.isDesktop || !fc.osUtcOffset) return;
    try {
      const v = await fc.osUtcOffset();
      if (v != null && v !== osOffsetMin) {
        osOffsetMin = v;
        makeClockFmt();
        const first = $('clockTz').options[0];
        if (first) first.text = `Computer’s clock (${fmtOffset(v)}) — recommended`;
      }
    } catch {}
  }
  refreshOsOffset();
  setInterval(refreshOsOffset, 5 * 60 * 1000);
  const systemTz = () => Intl.DateTimeFormat().resolvedOptions().timeZone || 'Unknown';

  function fillClockSettings() {
    const sel = $('clockTz');
    if (!sel.options.length) {
      let zones = [];
      try {
        zones = Intl.supportedValuesOf('timeZone');
      } catch {
        zones = ['America/Winnipeg', 'America/Regina', 'America/Toronto', 'America/Edmonton', 'America/Vancouver', 'America/Halifax', 'America/St_Johns', 'America/Chicago', 'America/New_York', 'America/Denver', 'America/Los_Angeles', 'Europe/London', 'UTC'];
      }
      const now = new Date();
      const label = (z) => {
        try {
          const off = new Intl.DateTimeFormat('en-US', { timeZone: z, timeZoneName: 'shortOffset' }).formatToParts(now).find((p) => p.type === 'timeZoneName')?.value || '';
          return `${z.replace(/_/g, ' ')}  (${off})`;
        } catch {
          return z;
        }
      };
      const fixed = [];
      for (let h = -12; h <= 14; h++) fixed.push(`UTC${h < 0 ? '-' : '+'}${Math.abs(h)}`);
      fixed.push('UTC+5:30', 'UTC-3:30', 'UTC+9:30');
      const first = osOffsetMin != null ? `Computer’s clock (${fmtOffset(osOffsetMin)}) — recommended` : `Computer’s time zone — ${esc(systemTz())}`;
      sel.innerHTML =
        `<option value="">${first}</option>` +
        `<optgroup label="Fixed offset">${fixed.map((z) => `<option value="${z}">${z.replace('-', '−')}</option>`).join('')}</optgroup>` +
        `<optgroup label="Time zone by name">${zones.map((z) => `<option value="${esc(z)}">${esc(label(z))}</option>`).join('')}</optgroup>`;
    }
    sel.value = CLK.tz || '';
    $('clock12').checked = !!CLK.h12;
    $('clockSecs').checked = !!CLK.secs;
    $('clockPreview').textContent = clockText(new Date());
  }
  function saveClock() {
    localStorage.setItem('fc-clock', JSON.stringify(CLK));
    makeClockFmt();
    $('clockPreview').textContent = clockText(new Date());
    $('clock').textContent = clockText(new Date());
  }
  $('clockTz').addEventListener('change', (e) => {
    CLK.tz = e.target.value;
    saveClock();
  });
  $('clock12').addEventListener('change', (e) => {
    CLK.h12 = e.target.checked;
    saveClock();
  });
  $('clockSecs').addEventListener('change', (e) => {
    CLK.secs = e.target.checked;
    saveClock();
  });

  // ───────────────────────── Sound console & mic scenes ─────────────────────────
  const D = { status: { connected: false }, live: {}, current: null, found: [] };
  // Scenes reference mics by an id (the actor), not the channel number, so a mic swap carries every scene with it.
  function con() {
    const c = S.show.console;
    if (c && !c.v2) {
      for (const m of c.mics || []) if (!m.id) m.id = 'm' + m.ch + '-' + uid();
      for (const sc of c.scenes || []) {
        const on = {};
        for (const [k, v] of Object.entries(sc.on || {})) {
          const m = c.mics.find((x) => String(x.ch) === String(k));
          if (m) on[m.id] = v;
        }
        sc.on = on;
        sc.levels = sc.levels || {};
      }
      c.v2 = true;
    }
    // Home: every mic visible; muted except the ones you choose (host, announcements, between acts)
    if (c && !c.home) c.home = { id: 'home', name: 'Home', on: {}, levels: {} };
    return c;
  }
  const getScene = (id) => (id === 'home' ? con().home : con().scenes.find((x) => x.id === id));

  // One rule for DCAs: muted mics leave every DCA; unmuted mics join their group(s) (or the scene's override)
  // plus the LIVE MICS DCA, so spilling that DCA shows exactly who is on.
  function dcaFor(m, on, v) {
    const c = con();
    const live = c.liveDca ? 1 << (c.liveDca - 1) : 0;
    if (!c.useDca && !live) return null;
    if (!on) return 0;
    const groups = c.useDca ? (v > 0 ? 1 << (v - 1) : m.dca || 0) : 0;
    return (groups & ~live) | live;
  }
  // Scribble strips: live mics keep their colour, muted mics go blank. Home shows every mic.
  const origColor = (m) => (m.color != null && m.color !== 0 ? m.color : 7);
  function colorFor(m, on, showAll) {
    if (!con().darkStrips) return null;
    return on || showAll ? origColor(m) : 0;
  }
  const micById = (id) => con().mics.find((m) => m.id === id);
  const micByCh = (ch) => con().mics.find((m) => m.ch === ch);
  // X32 / X Air fader law: dB ↔ 0..1
  function dbToFader(d) {
    if (d == null) return null;
    if (d <= -90) return 0;
    if (d < -60) return (d + 90) / 480;
    if (d < -30) return (d + 70) / 160;
    if (d < -10) return (d + 50) / 80;
    return Math.min(1, (d + 30) / 40);
  }
  function faderToDb(f) {
    if (f <= 0) return -90;
    if (f >= 0.5) return f * 40 - 30;
    if (f >= 0.25) return f * 80 - 50;
    if (f >= 0.0625) return f * 160 - 70;
    return f * 480 - 90;
  }
  const fmtLvl = (d) => (d <= -90 ? '−∞' : (d > 0 ? '+' : '') + (Math.round(d * 2) / 2).toFixed(1));
  const micSceneName = (id) => (id === 'home' ? 'Home' : con().scenes.find((x) => x.id === id)?.name || '');
  const micName = (m) => m.name || `Ch ${m.ch}`;

  function parseChannels(str, max = 32) {
    const out = new Set();
    for (const part of String(str).split(/[,\s]+/)) {
      const r = part.match(/^(\d+)(?:-(\d+))?$/);
      if (!r) continue;
      const a = Number(r[1]),
        b = Number(r[2] || r[1]);
      for (let i = Math.min(a, b); i <= Math.max(a, b); i++) if (i >= 1 && i <= max) out.add(i);
    }
    return [...out];
  }
  const maxCh = () => (con().board === 'xair' ? 16 : 32);
  const dcaCount = () => (con().board === 'xair' ? 4 : 8);
  function dcaList() {
    const c = con();
    if (!c.dcas) c.dcas = [];
    for (let n = 1; n <= dcaCount(); n++) if (!c.dcas.find((d) => d.n === n)) c.dcas.push({ n, name: '' });
    c.dcas.sort((a, b) => a.n - b.n);
    return c.dcas.filter((d) => d.n <= dcaCount());
  }
  const dcaLabel = (n) => dcaList().find((d) => d.n === n)?.name || `DCA ${n}`;
  const maskNames = (mask) =>
    dcaList()
      .filter((d) => mask & (1 << (d.n - 1)))
      .map((d) => dcaLabel(d.n))
      .join(', ');

  function micStates(scene) {
    const c = con();
    return c.mics.map((m) => {
      const v = scene ? scene.on[m.id] : undefined;
      const on = v != null;
      const dca = dcaFor(m, on, v);
      // a level stored for this mic in this scene sets its fader (only when it's on)
      const lv = scene && on && scene.levels ? scene.levels[m.id] : undefined;
      const color = colorFor(m, on, scene && scene.id === 'home');
      return { ch: m.ch, on, dca, fader: lv != null ? dbToFader(lv) : null, color };
    });
  }

  async function sendMicStates(states, label) {
    if (!fc.isDesktop) return;
    if (!states.length) return;
    const ok = await fc.consoleApply(states);
    states.forEach((st) => (D.live[st.ch] = st.on));
    renderMicsPanel();
    if (!ok) toast(`Console not connected — “${label}” wasn’t sent`, true, 4000);
  }

  function applyMicScene(id) {
    const scene = getScene(id);
    if (!scene) return;
    D.current = id;
    sendMicStates(micStates(scene), scene.name);
    if (window.FCFeedback) window.FCFeedback.onScene(id);
  }

  function fillMicSceneSelects(c) {
    const opts =
      `<option value="">${c.type === 'mics' ? '— choose a scene —' : 'No change'}</option><option value="home">🏠 Home</option>` +
      con()
        .scenes.map((x) => `<option value="${x.id}">${esc(x.name)}</option>`)
        .join('');
    ['inMicScene', 'inMicScene2'].forEach((id) => {
      const el = $(id);
      el.innerHTML = opts;
      el.value = c.micScene || '';
    });
  }
  ['inMicScene', 'inMicScene2'].forEach((id) =>
    $(id).addEventListener('change', (e) => {
      const c = sel();
      if (!c) return;
      pushUndo(true);
      c.micScene = e.target.value;
      edited(c, { live: false });
      updateStandby();
    })
  );

  function renderMicsPanel() {
    const c = con();
    $('micsPanel').hidden = !c.mics.length;
    $('micSceneName').textContent = D.current ? micSceneName(D.current) : '—';
    $('micChips').innerHTML = c.mics
      .map((m) => {
        const badge = c.useDca && m.dca ? `<span class="dca-badge">${dcaList().filter((d) => m.dca & (1 << (d.n - 1))).map((d) => d.n).join('+')}</span>` : '';
        const sw = m.homeCh ? `<span class="swap-badge" title="Swapped from channel ${m.homeCh}">⇄</span>` : '';
        return `<span class="mic-chip ${D.live[m.ch] ? 'on' : ''}" data-ch="${m.ch}" title="Click to turn ${esc(micName(m))} ${D.live[m.ch] ? 'off' : 'on'}${m.dca && c.useDca ? ' · DCA: ' + esc(maskNames(m.dca)) : ''}${m.homeCh ? ` · swapped from ch ${m.homeCh}` : ''}"><span class="n">${m.ch}</span>${esc(micName(m))}${badge}${sw}</span>`;
      })
      .join('');
    const btn = $('btnConsole');
    btn.classList.toggle('on', !!D.status.connected);
    btn.classList.toggle('warn', !D.status.connected && !!c.ip);
    btn.title = D.status.connected ? `Console connected: ${D.status.info?.model || ''} ${D.status.info?.name || ''} (${D.status.ip})` : c.ip ? `Console not responding at ${c.ip}` : 'Sound console and mic scenes';
  }
  $('micChips').addEventListener('click', (e) => {
    const chip = e.target.closest('.mic-chip');
    if (!chip) return;
    const ch = Number(chip.dataset.ch);
    D.current = null;
    const m = con().mics.find((x) => x.ch === ch);
    const on = !D.live[ch];
    sendMicStates([{ ch, on, dca: m ? dcaFor(m, on, 0) : null, color: m ? colorFor(m, on, false) : null }], `Ch ${ch}`);
  });
  $('btnMicsAllOff').addEventListener('click', () => applyMicScene('home'));

  function renderConsoleModal() {
    const c = con();
    $('conBoard').value = c.board;
    if (document.activeElement !== $('conIp')) $('conIp').value = c.ip || '';
    $('conUseDca').checked = !!c.useDca;
    $('conShowLevels').checked = !!c.showLevels;
    $('conDarkStrips').checked = !!c.darkStrips;
    $('conLiveDca').innerHTML = '<option value="0">Off</option>' + Array.from({ length: dcaCount() }, (_, i) => `<option value="${i + 1}">DCA ${i + 1}</option>`).join('');
    $('conLiveDca').value = String(c.liveDca || 0);
    const st = $('conStatus');
    if (D.status.connected) {
      st.textContent = `● Connected — ${[D.status.info?.model, D.status.info?.name].filter(Boolean).join(' · ')}`;
      st.className = 'con-status ok';
      $('btnConConnect').textContent = 'Disconnect';
      $('btnConConnect').classList.remove('primary');
    } else {
      st.textContent = D.status.ip ? `Looking for the console at ${D.status.ip}…` : 'Not connected';
      st.className = 'con-status' + (D.status.ip ? ' bad' : '');
      $('btnConConnect').textContent = D.status.ip ? 'Disconnect' : 'Connect';
      $('btnConConnect').classList.toggle('primary', !D.status.ip);
    }
    renderMicSetup();
    $('conFound').innerHTML = D.found
      .map((f, i) => `<button class="btn ghost" data-found="${i}">${esc(f.model || '')} “${esc(f.name || '')}” · ${esc(f.ip)}</button>`)
      .join('');
    renderSceneGrid();
  }

  function renderMicSetup() {
    const c = con();
    const dcas = dcaList();
    $('dcaSetup').hidden = !c.useDca;
    $('dcaNames').innerHTML = dcas
      .map((d) => d.n === c.liveDca ? `<label class="dca-name live-dca" title="Reserved: Theatre Control keeps every unmuted mic on this DCA"><b>DCA ${d.n}</b><input value="LIVE MICS" disabled /></label>` : `<label class="dca-name"><b>DCA ${d.n}</b><input data-dca-name="${d.n}" value="${esc(d.name || '')}" placeholder="e.g. ${['Leads', 'Supporting', 'Ensemble', 'Kids', 'Choir', 'Narrator', 'Band', 'FX'][d.n - 1] || ''}" maxlength="12" /></label>`)
      .join('');
    $('dcaSetup').hidden = !c.useDca && !c.liveDca;
    if (!c.mics.length) {
      $('micSetup').innerHTML = '';
      return;
    }
    const used = new Set(c.mics.map((m) => m.ch));
    const groupDcas = dcas.filter((d) => d.n !== c.liveDca);
    const head = `<tr><th class="l">CH</th><th class="l">MIC / CHARACTER</th><th class="l" title="Move this actor to another channel (spare pack). Scenes follow; the channel strip is copied.">SWAP TO</th>${c.useDca ? groupDcas.map((d) => `<th class="dca-col" title="DCA ${d.n}">${esc(dcaLabel(d.n))}</th>`).join('') : ''}<th></th></tr>`;
    const swapSel = (m) =>
      `<select class="swap-sel" data-swap="${m.id}"><option value="">—</option>${m.homeCh ? `<option value="${m.homeCh}">↩ back to ${m.homeCh}</option>` : ''}${Array.from({ length: maxCh() }, (_, i) => i + 1)
        .filter((n) => !used.has(n) && n !== m.homeCh)
        .map((n) => `<option value="${n}">ch ${n}</option>`)
        .join('')}</select>${m.homeCh ? `<span class="swap-note">⇄ from ${m.homeCh}</span>` : ''}`;
    const rows = c.mics
      .map(
        (m) => `<tr><td class="ch">${m.ch}</td><td class="nm"><input data-setup-name="${m.ch}" value="${esc(m.name || '')}" placeholder="Ch ${m.ch}" /></td><td class="sw">${swapSel(m)}</td>${
          c.useDca ? groupDcas.map((d) => `<td><input type="checkbox" data-mic-dca="${m.ch}:${d.n}" ${m.dca & (1 << (d.n - 1)) ? 'checked' : ''} /></td>`).join('') : ''
        }<td><button class="x" data-mic-del="${m.ch}" title="Remove this mic">✕</button></td></tr>`
      )
      .join('');
    $('micSetup').innerHTML = `<table class="mic-setup"><thead>${head}</thead><tbody>${rows}</tbody></table>`;
  }

  $('dcaNames').addEventListener('change', (e) => {
    const n = Number(e.target.dataset.dcaName);
    if (!n) return;
    pushUndo(true);
    dcaList().find((d) => d.n === n).name = e.target.value.trim();
    markDirty();
    renderMicSetup();
    renderSceneGrid();
    renderMicsPanel();
  });
  $('micSetup').addEventListener('change', (e) => {
    const t = e.target;
    const c = con();
    if (t.dataset.micDca) {
      const [ch, n] = t.dataset.micDca.split(':').map(Number);
      const m = c.mics.find((x) => x.ch === ch);
      pushUndo(true);
      const bit = 1 << (n - 1);
      m.dca = t.checked ? (m.dca || 0) | bit : (m.dca || 0) & ~bit;
      markDirty();
      renderMicsPanel();
      renderSceneGrid();
      // If this mic is live right now, move it to its new groups straight away
      if (D.live[ch] && c.useDca && D.status.connected) fc.consoleApply([{ ch, on: true, dca: dcaFor(m, true, 0) }]);
    } else if (t.dataset.setupName) {
      pushUndo(true);
      c.mics.find((x) => x.ch === Number(t.dataset.setupName)).name = t.value;
      conChanged();
      renderSceneGrid();
    }
  });
  $('micSetup').addEventListener('change', (e) => {
    const sw = e.target.dataset.swap;
    if (sw && e.target.value) swapMic(sw, Number(e.target.value));
  });
  $('conLiveDca').addEventListener('change', async (e) => {
    const c = con();
    pushUndo(true);
    c.liveDca = Number(e.target.value) || 0;
    if (c.liveDca) {
      const d = dcaList().find((x) => x.n === c.liveDca);
      if (d) d.name = 'LIVE MICS';
      if (D.status.connected) await fc.consoleSetDcaName(c.liveDca, 'LIVE MICS');
      // nobody should be on it by accident: take every mic off the old group meaning of this DCA
      c.mics.forEach((m) => (m.dca = (m.dca || 0) & ~(1 << (c.liveDca - 1))));
    }
    markDirty();
    renderMicSetup();
    renderSceneGrid();
    reapplyMics();
  });
  $('conDarkStrips').addEventListener('change', async (e) => {
    const c = con();
    pushUndo(true);
    if (e.target.checked && D.status.connected) {
      // learn each mic's real colour first, so it can be restored
      fc.consoleQueryColors(c.mics.map((m) => m.ch));
      await new Promise((r) => setTimeout(r, 500));
    }
    c.darkStrips = e.target.checked;
    markDirty();
    if (!c.darkStrips && D.status.connected) fc.consoleApply(c.mics.map((m) => ({ ch: m.ch, color: origColor(m) })));
    else reapplyMics();
  });
  // Re-send the current scene (or just DCAs/colours from the live state) after a setting changes
  function reapplyMics() {
    if (!D.status.connected) return;
    if (D.current) return applyMicScene(D.current);
    const c = con();
    fc.consoleApply(c.mics.map((m) => ({ ch: m.ch, on: !!D.live[m.ch], dca: dcaFor(m, !!D.live[m.ch], 0), color: colorFor(m, !!D.live[m.ch], false) })));
  }
  $('conShowLevels').addEventListener('change', (e) => {
    con().showLevels = e.target.checked;
    markDirty();
    renderSceneGrid();
  });
  $('micSetup').addEventListener('click', (e) => {
    const del = e.target.closest('[data-mic-del]');
    if (!del) return;
    const ch = Number(del.dataset.micDel);
    if (!confirm(`Stop controlling channel ${ch}? It will be removed from every scene.`)) return;
    pushUndo(true);
    const gone = micByCh(ch);
    con().mics = con().mics.filter((m) => m.ch !== ch);
    con().scenes.forEach((sc) => {
      delete sc.on[gone?.id];
      if (sc.levels) delete sc.levels[gone?.id];
    });
    conChanged();
    renderConsoleModal();
  });
  $('btnDcaPull').addEventListener('click', () => {
    if (!D.status.connected) return toast('Connect to the console first', true);
    D.pullDcas = true;
    fc.consoleQueryDcas(dcaCount());
    setTimeout(() => (D.pullDcas = false), 2000);
  });
  $('btnDcaPush').addEventListener('click', async () => {
    if (!D.status.connected) return toast('Connect to the console first', true);
    for (const d of dcaList()) if (d.name) await fc.consoleSetDcaName(d.n, d.name);
    toast('DCA names sent to the console');
  });

  // ───── Mic swaps: move an actor to another channel mid-show ─────
  async function swapMic(micId, newCh) {
    const c = con();
    const m = micById(micId);
    if (!m || !newCh || newCh === m.ch) return;
    if (c.mics.some((x) => x.ch === newCh)) return toast(`Channel ${newCh} is already in use`, true);
    const oldCh = m.ch;
    const back = m.homeCh && newCh === m.homeCh;
    if (D.status.connected && !confirm(`Move ${micName(m)} from channel ${oldCh} to channel ${newCh}?\n\nTheir name, EQ, low cut, gate, compressor, fader and monitor sends are copied to channel ${newCh}, every scene follows, and channel ${oldCh} is muted.`)) return renderMicSetup();
    pushUndo(true);
    const wasOn = !!D.live[oldCh];
    let copied = 0;
    if (D.status.connected) copied = (await fc.consoleCopyChannel(oldCh, newCh)).copied || 0;
    m.homeCh = back ? undefined : m.homeCh || oldCh;
    if (back) delete m.homeCh;
    m.ch = newCh;
    // old channel: off and out of every DCA; new channel: as the actor was
    const states = [
      { ch: oldCh, on: false, dca: dcaFor(m, false, 0), color: c.darkStrips ? 0 : null },
      { ch: newCh, on: wasOn, dca: dcaFor(m, wasOn, 0), color: colorFor(m, wasOn, D.current === 'home') },
    ];
    await sendMicStates(states, 'Mic swap');
    markDirty();
    renderMicSetup();
    renderSceneGrid();
    renderMicsPanel();
    toast(`${micName(m)} moved to channel ${newCh}${D.status.connected ? ` — ${copied} channel settings copied` : ' (console not connected — only the show was updated)'}`, !D.status.connected, 6000);
  }

  // ───── Capture levels: store the console's current faders in a scene ─────
  function captureLevels(sceneId) {
    const c = con();
    const sc = getScene(sceneId);
    if (!sc) return;
    if (!D.status.connected) return toast('Connect to the console first', true);
    const mics = c.mics.filter((m) => sc.on[m.id] != null);
    if (!mics.length) return toast('Turn some mics on in this scene first', true);
    pushUndo(true);
    D.capture = { sceneId, got: 0 };
    fc.consoleQueryFaders(mics.map((m) => m.ch));
    setTimeout(() => {
      const n = D.capture ? D.capture.got : 0;
      D.capture = null;
      c.showLevels = true;
      markDirty();
      renderSceneGrid();
      toast(n ? `Captured ${n} fader level${n === 1 ? '' : 's'} into “${sc.name}”` : 'The console didn’t answer — try again', !n);
    }, 700);
  }

  function renderSceneGrid() {
    const c = con();
    const wrap = $('sceneGridWrap');
    if (!c.mics.length) {
      wrap.innerHTML = '<div class="scene-empty">Add your actor mic channels above (for example <b>1-12</b>), then add scenes.</div>';
      return;
    }
    const dcaMax = dcaCount();
    const head = `<tr><th class="sc-name-h">SCENE</th>${c.mics
      .map(
        (m) => `<th class="mic-h" title="Channel ${m.ch}"><span class="mic-ch">${m.ch}</span><input data-mic-name="${m.ch}" value="${esc(m.name || '')}" placeholder="Ch ${m.ch}" /><button class="mic-x" data-mic-del="${m.ch}" title="Remove this mic">✕</button></th>`
      )
      .join('')}</tr>`;
    const rows = [c.home, ...c.scenes]
      .map((sc, idx) => {
        const i = idx - 1;
        const isHome = sc.id === 'home';
        const cells = c.mics
          .map((m) => {
            const v = sc.on[m.id];
            const on = v != null;
            const selHtml =
              on && c.useDca
                ? `<select data-dca="${sc.id}:${m.id}" title="DCA in this scene. Auto = the mic's own group (${esc(maskNames(m.dca || 0) || 'none')})"><option value="0">Auto</option>${Array.from({ length: dcaMax }, (_, k) => `<option value="${k + 1}" ${v === k + 1 ? 'selected' : ''}>${k + 1}</option>`).join('')}</select>`
                : '';
            const lv = sc.levels ? sc.levels[m.id] : undefined;
            const lvlHtml = on && c.showLevels ? `<input class="lvl-in" data-lvl="${sc.id}:${m.id}" value="${lv != null ? fmtLvl(lv) : ''}" placeholder="—" title="Fader level (dB) for this mic in this scene. Blank = leave the fader alone." />` : '';
            return `<td class="cell ${on ? 'on' : ''} ${selHtml || lvlHtml ? 'has-sel' : ''}" data-cell="${sc.id}:${m.id}">${selHtml}${lvlHtml}</td>`;
          })
          .join('');
        if (isHome)
          return `<tr class="home-row"><td class="sc-name ${D.current === 'home' ? 'current' : ''}">
          <button class="row-btn" data-sc-fire="home" title="Home: every mic visible, all muted except the ones ticked here">▶</button>
          <input value="🏠 Home" disabled title="Tick the mics that should stay on in Home (host, announcements, between acts)" />
          <button class="row-btn" data-sc-cap="home" title="Capture levels for Home's mics">⤓</button></td>${cells}</tr>`;
        return `<tr><td class="sc-name ${D.current === sc.id ? 'current' : ''}">
          <button class="row-btn" data-sc-fire="${sc.id}" title="Send this scene to the console now">▶</button>
          <input data-sc-name="${sc.id}" value="${esc(sc.name)}" />
          <button class="row-btn" data-sc-cap="${sc.id}" title="Capture levels: store the console's current fader levels for this scene's mics">⤓</button>
          <button class="row-btn" data-sc-up="${i}" title="Move up">↑</button>
          <button class="row-btn" data-sc-dup="${sc.id}" title="Duplicate">⧉</button>
          <button class="row-btn" data-sc-del="${sc.id}" title="Delete scene">✕</button></td>${cells}</tr>`;
      })
      .join('');
    wrap.innerHTML = `<table class="scene-grid"><thead>${head}</thead><tbody>${rows || ''}</tbody></table>${c.scenes.length ? '' : '<div class="scene-empty">No scenes yet — click <b>＋ Scene</b>. The Home row above is always there.</div>'}`;
  }

  function conChanged() {
    markDirty();
    renderMicsPanel();
    const c = sel();
    if (c) fillMicSceneSelects(c);
    renderList();
    updateStandby();
  }

  $('btnConsole').addEventListener('click', async () => {
    if (fc.isDesktop) D.status = await fc.consoleStatus();
    renderConsoleModal();
    openModal('consoleModal');
  });
  $('conBoard').addEventListener('change', (e) => {
    con().board = e.target.value;
    conChanged();
    renderConsoleModal();
  });
  $('conIp').addEventListener('change', (e) => {
    con().ip = e.target.value.trim();
    markDirty();
  });
  $('conUseDca').addEventListener('change', (e) => {
    con().useDca = e.target.checked;
    conChanged();
    renderMicSetup();
    renderSceneGrid();
    if (e.target.checked) {
      toast('Auto-assign DCAs is on: name your DCAs, then tick each mic’s group');
      if (D.status.connected && !dcaList().some((d) => d.name)) {
        D.pullDcas = true;
        fc.consoleQueryDcas(dcaCount());
        setTimeout(() => (D.pullDcas = false), 2000);
      }
    }
  });

  async function consoleConnect() {
    if (!fc.isDesktop) return toast('Console control needs the desktop app');
    const ip = $('conIp').value.trim();
    if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) return toast('Type the console’s IP address (or click Find)', true);
    con().ip = ip;
    markDirty();
    D.status = await fc.consoleConnect(con().board, ip);
    renderConsoleModal();
    renderMicsPanel();
  }
  $('btnConConnect').addEventListener('click', async () => {
    if (D.status.ip) {
      D.status = await fc.consoleDisconnect();
      renderConsoleModal();
      renderMicsPanel();
    } else consoleConnect();
  });
  $('btnConFind').addEventListener('click', async () => {
    if (!fc.isDesktop) return toast('Console control needs the desktop app');
    $('btnConFind').textContent = 'Searching…';
    D.found = await fc.consoleDiscover();
    $('btnConFind').textContent = 'Find';
    if (!D.found.length) toast('No consoles found. Check the console is on the same network, or type its IP address.', true, 5000);
    renderConsoleModal();
  });
  $('conFound').addEventListener('click', (e) => {
    const f = D.found[Number(e.target.closest('[data-found]')?.dataset.found)];
    if (!f) return;
    con().board = f.type;
    $('conIp').value = f.ip;
    consoleConnect();
  });
  $('btnConAddCh').addEventListener('click', () => {
    const chs = parseChannels($('conAddCh').value, maxCh());
    if (!chs.length) return toast(`Type channel numbers, e.g. 1-12 (1–${maxCh()})`, true);
    pushUndo(true);
    const have = new Set(con().mics.map((m) => m.ch));
    chs.forEach((ch) => !have.has(ch) && con().mics.push({ id: 'm' + ch + '-' + uid(), ch, name: '' }));
    con().mics.sort((a, b) => a.ch - b.ch);
    $('conAddCh').value = '';
    conChanged();
    renderMicSetup();
    renderSceneGrid();
    if (D.status.connected) fc.consoleQuery(chs);
  });
  $('btnConNames').addEventListener('click', () => {
    if (!D.status.connected) return toast('Connect to the console first', true);
    if (!con().mics.length) return toast('Add your mic channels first', true);
    D.pullNames = true;
    fc.consoleQuery(con().mics.map((m) => m.ch));
    setTimeout(() => (D.pullNames = false), 2000);
  });
  $('btnConAddScene').addEventListener('click', () => {
    pushUndo(true);
    const n = con().scenes.length + 1;
    con().scenes.push({ id: uid(), name: `Scene ${n}`, on: {}, levels: {} });
    conChanged();
    renderSceneGrid();
    const inputs = $('sceneGridWrap').querySelectorAll('[data-sc-name]');
    inputs[inputs.length - 1]?.select();
  });

  const gw = $('sceneGridWrap');
  gw.addEventListener('click', (e) => {
    const t = e.target;
    if (t.closest('select') || t.closest('input')) return;
    const cell = t.closest('[data-cell]');
    const d = (k) => t.closest(`[data-${k}]`)?.dataset;
    const c = con();
    if (cell) {
      const [id, micId] = cell.dataset.cell.split(':');
      const sc = getScene(id);
      pushUndo(true);
      if (sc.on[micId] != null) delete sc.on[micId];
      else sc.on[micId] = 0;
      markDirty();
      renderSceneGrid();
      if (D.current === id) applyMicScene(id);
      return;
    }
    if (d('sc-fire')) return applyMicScene(d('sc-fire').scFire), renderSceneGrid();
    if (d('sc-cap')) return captureLevels(d('sc-cap').scCap);
    if (d('sc-del')) {
      const id = d('sc-del').scDel;
      const used = cues().filter((x) => x.micScene === id).length;
      if (!confirm(`Delete “${micSceneName(id)}”?${used ? ` ${used} cue(s) use it and will stop changing mics.` : ''}`)) return;
      pushUndo(true);
      c.scenes = c.scenes.filter((x) => x.id !== id);
      cues().forEach((x) => x.micScene === id && (x.micScene = ''));
      if (D.current === id) D.current = null;
      conChanged();
      renderSceneGrid();
      return;
    }
    if (d('sc-dup')) {
      const src = c.scenes.find((x) => x.id === d('sc-dup').scDup);
      pushUndo(true);
      c.scenes.splice(c.scenes.indexOf(src) + 1, 0, { id: uid(), name: src.name + ' copy', on: { ...src.on }, levels: { ...(src.levels || {}) } });
      conChanged();
      renderSceneGrid();
      return;
    }
    if (d('sc-up')) {
      const i = Number(d('sc-up').scUp);
      if (i < 1) return;
      pushUndo(true);
      [c.scenes[i - 1], c.scenes[i]] = [c.scenes[i], c.scenes[i - 1]];
      conChanged();
      renderSceneGrid();
      return;
    }
    if (d('mic-del')) {
      const ch = Number(d('mic-del').micDel);
      if (!confirm(`Stop controlling channel ${ch}? It will be removed from every scene.`)) return;
      pushUndo(true);
      const gone = micByCh(ch);
      c.mics = c.mics.filter((m) => m.ch !== ch);
      c.scenes.forEach((sc) => {
        delete sc.on[gone?.id];
        if (sc.levels) delete sc.levels[gone?.id];
      });
      conChanged();
      renderSceneGrid();
    }
  });
  gw.addEventListener('change', (e) => {
    const t = e.target;
    const c = con();
    if (t.dataset.lvl) {
      const [id, micId] = t.dataset.lvl.split(':');
      const sc = getScene(id);
      sc.levels = sc.levels || {};
      pushUndo(true);
      const raw = t.value.trim().replace('−', '-');
      if (raw === '') delete sc.levels[micId];
      else if (/^-?inf|∞/i.test(raw)) sc.levels[micId] = -90;
      else if (!isNaN(parseFloat(raw))) sc.levels[micId] = clamp(parseFloat(raw), -90, 10);
      markDirty();
      t.value = sc.levels[micId] != null ? fmtLvl(sc.levels[micId]) : '';
      if (D.current === id) applyMicScene(id);
      return;
    }
    if (t.dataset.dca) {
      const [id, micId] = t.dataset.dca.split(':');
      pushUndo(true);
      getScene(id).on[micId] = Number(t.value);
      markDirty();
      if (D.current === id) applyMicScene(id);
    } else if (t.dataset.scName) {
      pushUndo(true);
      c.scenes.find((x) => x.id === t.dataset.scName).name = t.value;
      conChanged();
    } else if (t.dataset.micName) {
      pushUndo(true);
      c.mics.find((m) => m.ch === Number(t.dataset.micName)).name = t.value;
      conChanged();
      renderMicSetup();
    }
  });

  if (fc.isDesktop) {
    fc.on('console:event', (ev) => {
      if (ev.type === 'status') {
        const wasConnected = D.status.connected;
        D.status = ev;
        if (ev.connected && !wasConnected && con().mics.length) {
          fc.consoleQuery(con().mics.map((m) => m.ch));
          const unknown = con().mics.filter((m) => m.color == null).map((m) => m.ch);
          if (unknown.length) fc.consoleQueryColors(unknown);
        }
        renderMicsPanel();
        if (!$('consoleModal').hidden) renderConsoleModal();
        if (wasConnected && !ev.connected) toast('Lost connection to the sound console', true, 5000);
      } else if (ev.type === 'on') {
        if (D.live[ev.ch] !== ev.on) {
          D.live[ev.ch] = ev.on;
          renderMicsPanel();
        }
      } else if (ev.type === 'color') {
        const m = micByCh(ev.ch);
        // remember the real colour; ignore the blank we set ourselves on muted mics
        if (m && ev.color !== 0 && m.color !== ev.color) {
          m.color = ev.color;
          markDirty();
        }
      } else if (ev.type === 'fader') {
        if (D.capture) {
          const sc = getScene(D.capture.sceneId);
          const m = micByCh(ev.ch);
          if (sc && m && sc.on[m.id] != null) {
            sc.levels = sc.levels || {};
            sc.levels[m.id] = Math.round(faderToDb(ev.value) * 2) / 2;
            D.capture.got++;
          }
        }
      } else if (ev.type === 'applyFailed') {
        toast(`The desk didn’t confirm ${ev.count} mic change${ev.count === 1 ? '' : 's'} — check the network, then fire the scene again`, true, 6000);
      } else if (ev.type === 'dcaName') {
        const d = dcaList().find((x) => x.n === ev.dca);
        if (d && ev.name && (D.pullDcas || !d.name) && d.name !== ev.name) {
          d.name = ev.name;
          markDirty();
          if (!$('consoleModal').hidden) {
            renderMicSetup();
            renderSceneGrid();
          }
        }
      } else if (ev.type === 'name') {
        const m = con().mics.find((x) => x.ch === ev.ch);
        if (m && ev.name && (D.pullNames || !m.name) && m.name !== ev.name) {
          m.name = ev.name;
          markDirty();
          renderMicsPanel();
          if (!$('consoleModal').hidden) {
            renderMicSetup();
            renderSceneGrid();
          }
        }
      }
    });
  }

  renderMicsPanel();

  // Reconnect to the show's console when a show loads
  function consoleAutoConnect() {
    D.live = {};
    D.current = null;
    renderMicsPanel();
    if (fc.isDesktop && con().ip) fc.consoleConnect(con().board, con().ip).then((st) => ((D.status = st), renderMicsPanel()));
  }

  // ───────────────────────── MIDI control ─────────────────────────
  const MIDI_ACTIONS = [
    ['go', 'GO'],
    ['pause', 'Pause / resume all'],
    ['fadeAll', 'Fade all'],
    ['stopAll', 'Stop all'],
    ['next', 'Standby: next cue'],
    ['prev', 'Standby: previous cue'],
    ['preview', 'Preview selected cue'],
    ['master', 'Master volume (fader / knob)'],
    ['micsHome', 'Mics: Home'],
    ['fbApply', 'Feedback: notch the warning'],
    ['fbFreeze', 'Feedback: freeze / unfreeze'],
  ];
  const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
  const M = {
    access: null,
    cfg: (() => {
      try {
        return { enabled: true, disabled: {}, map: {}, ...JSON.parse(localStorage.getItem('fc-midi') || '{}') };
      } catch {
        return { enabled: true, disabled: {}, map: {} };
      }
    })(),
    learn: null, // { kind: 'action', id } | { kind: 'cue', cueId }
    cc: {},
    status: 'off',
  };
  const saveMidiCfg = () => localStorage.setItem('fc-midi', JSON.stringify(M.cfg));

  function parseMidi(d) {
    if (!d || d.length < 2) return null;
    const type = d[0] & 0xf0;
    const ch = (d[0] & 0x0f) + 1;
    if (type === 0x90 && d[2] > 0) return { key: `note:${ch}:${d[1]}`, press: true, value: d[2] };
    if (type === 0x80 || (type === 0x90 && d[2] === 0)) return { key: `note:${ch}:${d[1]}`, press: false, value: 0 };
    if (type === 0xb0) return { key: `cc:${ch}:${d[1]}`, cc: true, value: d[2] };
    if (type === 0xc0) return { key: `pc:${ch}:${d[1]}`, press: true, value: 127 };
    return null;
  }
  function midiLabel(key) {
    if (!key) return '';
    const [t, ch, n] = key.split(':');
    const num = Number(n);
    if (t === 'note') return `Note ${NOTE_NAMES[num % 12]}${Math.floor(num / 12) - 1} (${num}) · ch ${ch}`;
    if (t === 'cc') return `CC ${num} · ch ${ch}`;
    if (t === 'pc') return `Program ${num + 1} · ch ${ch}`;
    return key;
  }

  let midiHitTimer;
  function midiFlash(text) {
    $('btnMidi').classList.add('hit');
    clearTimeout(midiHitTimer);
    midiHitTimer = setTimeout(() => $('btnMidi').classList.remove('hit'), 120);
    const last = $('midiLast');
    last.textContent = text;
    last.classList.add('flash');
    setTimeout(() => last.classList.remove('flash'), 200);
  }

  function runMidiAction(id) {
    switch (id) {
      case 'go':
        return go(true);
      case 'pause':
        return pauseAll();
      case 'fadeAll':
        return fadeAll();
      case 'stopAll':
        return stopAll();
      case 'next':
        return moveStandby(1);
      case 'prev':
        return moveStandby(-1);
      case 'preview':
        return sel() && fireCue(sel(), { preview: sel().type === 'audio' });
      case 'micsHome':
        return applyMicScene('home');
      case 'fbApply':
        return window.FCFeedback && window.FCFeedback.applySuggestion();
      case 'fbFreeze':
        return window.FCFeedback && window.FCFeedback.toggleFreeze();
    }
  }

  function midiIn(data, deviceName = '') {
    const m = parseMidi(data);
    if (!m) return;
    midiFlash(`${midiLabel(m.key)}${m.cc ? ' = ' + m.value : m.press ? '' : ' (off)'}${deviceName ? ' — ' + deviceName : ''}`);
    if (!M.cfg.enabled) return;

    // Learn mode: take the first press (or any CC movement)
    if (M.learn && (m.press || m.cc)) {
      const L = M.learn;
      if (L.kind === 'action') {
        if (L.id === 'master' && !m.cc) return toast('Master volume needs a fader or knob (CC). Move one on your controller.', true);
        // One control does one thing: remove it from other actions
        for (const k of Object.keys(M.cfg.map)) if (M.cfg.map[k] === m.key) delete M.cfg.map[k];
        M.cfg.map[L.id] = m.key;
        saveMidiCfg();
        toast(`${MIDI_ACTIONS.find((a) => a[0] === L.id)[1]} → ${midiLabel(m.key)}`);
      } else {
        const c = cueById(L.cueId) || padById(L.cueId);
        if (c) {
          pushUndo(true);
          const clash = [...cues(), ...P.pads].find((x) => x.midi === m.key && x.id !== c.id);
          if (clash) {
            clash.midi = '';
            clash._pad ? padEdited(clash) : renderRow(clash);
            toast(`Moved ${midiLabel(m.key)} from ${clash._pad ? '“' + clash.name + '”' : 'cue ' + clash.number}`);
          } else toast(`${c._pad ? '“' + c.name + '”' : 'Cue ' + c.number} → ${midiLabel(m.key)}`);
          c.midi = m.key;
          edited(c, { live: false });
          syncInspectorValues();
        }
      }
      M.learn = null;
      renderMidi();
      document.querySelectorAll('.learning').forEach((el) => el.classList.remove('learning'));
      if (m.cc) M.cc[m.key] = m.value;
      return;
    }

    // Master volume fader
    if (m.cc && M.cfg.map.master === m.key) {
      const v = m.value === 0 ? -60 : Math.round((-60 + (m.value / 127) * 66) * 2) / 2;
      S.show.settings.masterDb = v;
      $('masterVol').value = v;
      $('masterVal').textContent = fmtDb(v);
      engine.setMasterDb(v);
      markDirty();
      M.cc[m.key] = m.value;
      return;
    }

    // Buttons: note-on, program change, or CC crossing upward through 64
    let pressed = !!m.press;
    if (m.cc) {
      const prev = M.cc[m.key] ?? 0;
      pressed = m.value >= 64 && prev < 64;
      M.cc[m.key] = m.value;
    }
    if (!pressed) return;
    const action = Object.keys(M.cfg.map).find((k) => k !== 'master' && M.cfg.map[k] === m.key);
    if (action) runMidiAction(action);
    for (const c of cues()) if (c.midi && c.midi === m.key) fireCue(c);
    for (const p of P.pads) if (p.midi && p.midi === m.key) firePad(p);
  }

  function bindMidiInputs() {
    if (!M.access) return;
    for (const input of M.access.inputs.values()) {
      input.onmidimessage = M.cfg.disabled[input.name] ? null : (e) => midiIn(e.data, input.name);
    }
  }

  async function initMidi() {
    if (!navigator.requestMIDIAccess) {
      M.status = 'unsupported';
      renderMidi();
      return;
    }
    try {
      M.access = await navigator.requestMIDIAccess({ sysex: false });
      M.status = 'ok';
      M.access.onstatechange = () => {
        bindMidiInputs();
        renderMidi();
      };
      bindMidiInputs();
    } catch (e) {
      M.status = 'denied';
    }
    renderMidi();
  }

  function renderMidi() {
    const inputs = M.access ? [...M.access.inputs.values()] : [];
    const active = inputs.filter((i) => !M.cfg.disabled[i.name] && i.state !== 'disconnected');
    $('btnMidi').classList.toggle('on', M.cfg.enabled && active.length > 0);
    $('btnMidi').title = M.cfg.enabled ? (active.length ? `MIDI: ${active.map((i) => i.name).join(', ')}` : 'MIDI: no controller connected') : 'MIDI is off';
    $('midiOn').checked = !!M.cfg.enabled;
    $('midiDevs').innerHTML =
      M.status === 'unsupported'
        ? '<div class="dim">MIDI isn’t available here.</div>'
        : M.status === 'denied'
          ? '<div class="dim">MIDI access was blocked.</div>'
          : inputs.length
            ? inputs
                .map(
                  (i) => `<label class="midi-dev chk"><input type="checkbox" data-dev="${esc(i.name)}" ${M.cfg.disabled[i.name] ? '' : 'checked'} /> ${esc(i.name)}
                   <span class="dim">${esc(i.manufacturer || '')} ${i.state === 'disconnected' ? '· unplugged' : ''}</span></label>`
                )
                .join('')
            : '<div class="dim">No MIDI controllers found. Plug one in — it appears here automatically.</div>';
    $('midiMap').innerHTML = MIDI_ACTIONS.map(([id, name]) => {
      const key = M.cfg.map[id];
      const learning = M.learn && M.learn.kind === 'action' && M.learn.id === id;
      return `<span class="act-name">${esc(name)}</span>
        <span class="assign ${key ? '' : 'none'} ${learning ? 'learning' : ''}">${learning ? 'Press a control…' : key ? esc(midiLabel(key)) : 'Not set'}</span>
        <button class="btn ghost small" data-map-learn="${id}">${learning ? 'Cancel' : 'Learn'}</button>
        <button class="btn ghost small" data-map-clear="${id}" ${key ? '' : 'disabled'}>Clear</button>`;
    }).join('');
  }

  $('btnMidi').addEventListener('click', () => {
    renderMidi();
    openModal('midiModal');
  });
  $('midiOn').addEventListener('change', (e) => {
    M.cfg.enabled = e.target.checked;
    saveMidiCfg();
    renderMidi();
  });
  $('midiDevs').addEventListener('change', (e) => {
    const n = e.target.dataset.dev;
    if (n == null) return;
    if (e.target.checked) delete M.cfg.disabled[n];
    else M.cfg.disabled[n] = true;
    saveMidiCfg();
    bindMidiInputs();
    renderMidi();
  });
  $('midiMap').addEventListener('click', (e) => {
    const learn = e.target.closest('[data-map-learn]')?.dataset.mapLearn;
    const clear = e.target.closest('[data-map-clear]')?.dataset.mapClear;
    if (learn) {
      M.learn = M.learn && M.learn.id === learn ? null : { kind: 'action', id: learn };
      if (M.learn && !M.cfg.enabled) {
        M.cfg.enabled = true;
        saveMidiCfg();
      }
    }
    if (clear) {
      delete M.cfg.map[clear];
      saveMidiCfg();
    }
    renderMidi();
  });
  document.querySelectorAll('[data-midi-learn]').forEach((b) =>
    b.addEventListener('click', () => {
      const c = sel();
      if (!c) return;
      const field = b.parentElement.querySelector('.midi-in');
      if (M.learn && M.learn.kind === 'cue') {
        M.learn = null;
        field.classList.remove('learning');
        syncInspectorValues();
        return;
      }
      if (M.status !== 'ok') return toast('No MIDI available — plug in a controller first', true);
      M.learn = { kind: 'cue', cueId: c.id };
      field.classList.add('learning');
      field.value = 'Press a pad or button…';
    })
  );
  document.querySelectorAll('[data-midi-clear]').forEach((b) =>
    b.addEventListener('click', () => {
      const c = sel();
      if (!c) return;
      pushUndo(true);
      c.midi = '';
      edited(c, { live: false });
      syncInspectorValues();
    })
  );
  initMidi();

  // ───────────────────────── Spotify remote ─────────────────────────
  // Controls the Spotify app (Spotify Connect) through the main process. The music never
  // passes through Theatre Control's engine — these are remote-control commands only.
  const SP = { status: null, state: null, playlists: null, tab: 'playlists', results: [], pickFor: null, polling: null, lastErr: '', busy: false, devices: [] };
  const spOn = () => fc.isDesktop && SP.status && (SP.status.mode === 'local' || SP.status.connected);
  const spLocal = () => SP.status && SP.status.mode === 'local';
  const spCaps = () => (SP.status && SP.status.caps) || { playUri: true, browse: true, devices: true, art: true };
  const fmtMs = (ms) => {
    const s = Math.max(0, Math.round((ms || 0) / 1000));
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  };
  const SP_ACTIONS = { play: 'Play', fadein: 'Fade in', fadeout: 'Fade out', fadeto: 'Fade to', pause: 'Pause', resume: 'Resume', next: 'Next song' };

  async function spCall(a, { quiet = false } = {}) {
    if (!fc.isDesktop) return { error: 'Spotify control needs the desktop app' };
    if (!spOn()) {
      if (!quiet) toast('Connect Spotify first (top bar › Spotify)', true);
      return { error: 'not connected' };
    }
    const r = await fc.spotify(a);
    if (r && r.error && !quiet) {
      spMsg(r.error);
      toast(`Spotify: ${r.error}`, true, 5000);
    } else if (!quiet) spMsg(r && r.note ? r.note : '');
    return r || {};
  }
  function spMsg(t) {
    SP.lastErr = t || '';
    const el = $('spMsg');
    el.hidden = !t;
    el.textContent = t || '';
  }

  async function spRefreshStatus() {
    if (!fc.isDesktop) return;
    SP.status = await fc.spotifyStatus();
    renderSpStatus();
  }
  function renderSpStatus() {
    const st = SP.status || {};
    const local = st.mode === 'local';
    const caps = spCaps();
    $('spotifyDot').className = 'rdot' + (local || st.connected ? (SP.state && SP.state.is_playing ? ' on' : ' idle') : '');
    $('spModes').hidden = !st.localAvailable;
    document.querySelectorAll('[data-spmode]').forEach((b) => b.classList.toggle('on', b.dataset.spmode === (local ? 'local' : 'web')));
    $('spSetup').hidden = local || !!st.connected;
    $('spMain').hidden = !local && !st.connected;
    $('spUser').textContent = local ? `Direct control · ${caps.name || 'this computer'}` : st.connected && st.user ? `Signed in as ${st.user.name}${st.user.product && st.user.product !== 'premium' ? ' (not Premium!)' : ''}` : '';
    $('spLibHead').hidden = !caps.browse;
    $('spList').hidden = !caps.browse;
    $('spRowsHint').hidden = !caps.browse;
    $('spLinkBox').hidden = caps.browse;
    $('spLinkRow').hidden = !caps.playUri;
    $('spLocalNote').innerHTML = caps.playUri
      ? 'Paste a song, album or playlist link to play it. For your playlists and search inside Theatre Control, switch to <b>Spotify account</b> above.'
      : 'On Windows, Theatre Control controls whatever Spotify has loaded: <b>start your playlist in Spotify</b>, then play, pause, skip and fade from here or from cues. To choose what plays from Theatre Control, switch to <b>Spotify account</b> above.';
    $('spDevice').hidden = !caps.devices;
    $('spDevRefresh').hidden = !caps.devices;
    document.querySelectorAll('.sp-web-only').forEach((el) => (el.hidden = local));
    if (document.activeElement !== $('spClientId')) $('spClientId').value = st.clientId || '';
  }

  async function spPoll() {
    if (!spOn()) return;
    const s = await fc.spotify({ action: 'state' });
    SP.state = s && !s.error && s.item !== undefined ? s : s && !s.error && s.device ? s : null;
    SP.stateAt = performance.now();
    renderSpState();
    renderSpStatus();
    pushRemote?.();
  }
  function spSchedule() {
    clearTimeout(SP.polling);
    if (!spOn()) return;
    const open = !$('spModal').hidden;
    SP.polling = setTimeout(async () => {
      await spPoll().catch(() => {});
      spSchedule();
    }, open ? 2500 : 10000);
  }

  function renderSpState() {
    const s = SP.state;
    const item = s && s.item;
    $('spTitle').textContent = item ? item.name : s && s.device ? 'Nothing playing' : 'Spotify isn’t playing on any device';
    $('spArtist').textContent = item ? (item.artists || []).map((a) => a.name).join(', ') || item.show?.name || '' : '';
    const img = item && (item.album?.images || item.images || []);
    const src = img && img.length ? (img[1] || img[0]).url : '';
    $('spArt').style.backgroundImage = src ? `url("${src}")` : '';
    $('spPlay').textContent = s && s.is_playing ? '❚❚' : '▶';
    $('spShuffle').classList.toggle('on', !!(s && s.shuffle_state));
    $('spRepeat').classList.toggle('on', !!(s && s.repeat_state && s.repeat_state !== 'off'));
    $('spRepeat').textContent = s && s.repeat_state === 'track' ? '↻1' : '↻';
    const vol = s && s.device ? s.device.volume_percent : null;
    if (vol != null && !SP.dragVol) {
      $('spVol').value = vol;
      $('spVolVal').textContent = vol + '%';
    }
    $('spVol').disabled = !(s && s.device && s.device.supports_volume !== false);
    renderSpProgress();
    // devices dropdown keeps the active one visible
    if (s && s.device && !SP.devices.some((d) => d.id === s.device.id)) SP.devices.unshift(s.device);
    renderSpDevices(s && s.device ? s.device.id : SP.status?.deviceId);
  }
  function renderSpProgress() {
    const s = SP.state;
    const dur = s?.item?.duration_ms || 0;
    let pos = s?.progress_ms || 0;
    if (s && s.is_playing && SP.stateAt) pos += performance.now() - SP.stateAt;
    pos = Math.min(pos, dur);
    $('spPos').textContent = fmtMs(pos);
    $('spDur').textContent = fmtMs(dur);
    $('spFill').style.width = dur ? (pos / dur) * 100 + '%' : '0';
  }
  function renderSpDevices(activeId) {
    const sel = $('spDevice');
    if (!SP.devices.length) {
      sel.innerHTML = '<option value="">No Spotify found — open Spotify</option>';
      return;
    }
    sel.innerHTML = SP.devices.map((d) => `<option value="${esc(d.id)}">${d.type === 'Computer' ? '💻' : d.type === 'Smartphone' ? '📱' : '🔊'} ${esc(d.name)}${d.is_active ? ' (active)' : ''}</option>`).join('');
    if (activeId) sel.value = activeId;
  }
  async function spLoadDevices() {
    const r = await spCall({ action: 'devices' }, { quiet: true });
    SP.devices = (r && r.devices) || [];
    renderSpDevices(SP.state?.device?.id || SP.status?.deviceId);
  }

  function spRowHtml(it) {
    return `<div class="sp-row" data-uri="${esc(it.uri)}" data-name="${esc(it.name)}">
      <div class="sp-thumb" style="${it.image ? `background-image:url('${esc(it.image)}')` : ''}"></div>
      <div class="sp-row-txt"><b>${esc(it.name)}</b><span class="dim">${esc([it.kind, it.owner, it.count != null ? it.count + ' songs' : ''].filter(Boolean).join(' · '))}</span></div>
      ${
        SP.pickFor
          ? '<button class="btn primary small" data-sp="use">Use in cue</button>'
          : '<button class="btn icon small" data-sp="play" title="Play now">▶</button><button class="btn icon small" data-sp="fadein" title="Fade in">◣</button><button class="btn ghost small" data-sp="cue" title="Add a cue that plays this">＋ Cue</button>'
      }
    </div>`;
  }
  function renderSpList() {
    const list = SP.tab === 'search' ? SP.results : SP.playlists;
    $('spList').innerHTML =
      list == null
        ? '<div class="active-empty small">Loading…</div>'
        : list.length
          ? list.map(spRowHtml).join('')
          : `<div class="active-empty small">${SP.tab === 'search' ? (($('spSearch').value || '').trim() ? 'Nothing found.' : 'Type to search Spotify.') : 'No playlists in your library.'}</div>`;
  }
  async function spLoadPlaylists(force) {
    if (SP.playlists && !force) return renderSpList();
    SP.playlists = null;
    renderSpList();
    const r = await spCall({ action: 'playlists' }, { quiet: true });
    SP.playlists = (r && r.items) || [];
    if (r && r.error) spMsg(r.error);
    renderSpList();
  }

  async function openSpotify({ pickFor = null } = {}) {
    if (!fc.isDesktop) return toast('Spotify control needs the desktop app', true);
    SP.pickFor = pickFor;
    $('spPickHint').hidden = !pickFor;
    if (pickFor) $('spPickCue').textContent = pickFor.number;
    openModal('spModal');
    await spRefreshStatus();
    if (spOn()) {
      spPoll();
      if (spCaps().devices) spLoadDevices();
      if (spCaps().browse) spLoadPlaylists();
      else if (pickFor) setTimeout(() => $('spLink').focus(), 50);
    }
    spSchedule();
  }
  $('btnSpotify').addEventListener('click', () => openSpotify());

  // ── setup ──
  document.querySelectorAll('[data-ext]').forEach((a) =>
    a.addEventListener('click', (e) => {
      e.preventDefault();
      window.open(a.dataset.ext);
    })
  );
  document.querySelectorAll('.sp-copy').forEach((c) =>
    c.addEventListener('click', () => {
      navigator.clipboard?.writeText(c.textContent).then(() => toast('Copied'));
    })
  );
  $('spConnect').addEventListener('click', async () => {
    const id = $('spClientId').value.trim();
    if (!/^[0-9a-f]{32}$/i.test(id)) {
      $('spSetupMsg').textContent = 'That doesn’t look like a Client ID — it’s 32 letters and numbers, from your Spotify app’s Settings page.';
      return;
    }
    await fc.spotifySetClient(id);
    $('spSetupMsg').textContent = 'Your browser has opened — log in to Spotify and click Agree, then come back here…';
    $('spConnect').disabled = true;
    const st = await fc.spotifyConnect();
    $('spConnect').disabled = false;
    if (st.error) {
      $('spSetupMsg').textContent = st.error;
      return;
    }
    $('spSetupMsg').textContent = '';
    SP.status = st;
    toast(`Spotify connected${st.user ? ` — ${st.user.name}` : ''}`);
    if (st.user && st.user.product && st.user.product !== 'premium') toast('This Spotify account isn’t Premium — Spotify only allows playback control with Premium', true, 7000);
    openSpotify({ pickFor: SP.pickFor });
  });
  $('spDisconnect').addEventListener('click', async () => {
    SP.status = await fc.spotifyDisconnect();
    SP.state = null;
    SP.playlists = null;
    renderSpStatus();
    pushRemote?.();
  });
  document.querySelectorAll('[data-spmode]').forEach((b) =>
    b.addEventListener('click', async () => {
      SP.status = await fc.spotifySetMode(b.dataset.spmode);
      SP.state = null;
      SP.playlists = null;
      renderSpStatus();
      renderSpState();
      if (spOn()) openSpotify({ pickFor: SP.pickFor });
    })
  );
  async function spLinkUri() {
    const raw = $('spLink').value.trim();
    if (!raw) {
      toast('Paste a Spotify link first', true);
      return null;
    }
    const r = await fc.spotify({ action: 'resolve', uri: raw });
    if (r.error) {
      toast(r.error, true);
      return null;
    }
    return r;
  }
  $('spLinkPlay').addEventListener('click', async () => {
    const r = await spLinkUri();
    if (!r) return;
    await spCall({ action: 'play', uri: r.uri });
    afterCmd();
  });
  $('spLinkFade').addEventListener('click', async () => {
    const r = await spLinkUri();
    if (!r) return;
    spMsg(`Fading in${r.name ? ` “${r.name}”` : ''}…`);
    await spCall({ action: 'fadeIn', uri: r.uri, sec: fadeSec() });
    afterCmd();
  });
  $('spLinkCue').addEventListener('click', async () => {
    const r = await spLinkUri();
    if (!r) return;
    if (SP.pickFor && cueById(SP.pickFor.id)) {
      const c = cueById(SP.pickFor.id);
      pushUndo(true);
      c.spUri = r.uri;
      c.spName = r.name || '';
      if (!['play', 'fadein'].includes(c.spAction)) c.spAction = 'play';
      markDirty();
      renderRow(c);
      if (sel() === c) renderInspector();
      SP.pickFor = null;
      closeModals();
      return;
    }
    addSpotifyCue({ spUri: r.uri, spName: r.name || '', spAction: 'fadein' });
    toast(`Added a cue that fades in${r.name ? ` “${r.name}”` : ' that link'}`);
  });
  $('spChangeId').addEventListener('click', () => {
    $('spSetup').hidden = false;
    $('spMain').hidden = true;
  });
  fc.isDesktop && fc.on && fc.on('spotify:event', (ev) => ev.type === 'status' && ((SP.status = ev.status), renderSpStatus()));

  // ── transport ──
  const afterCmd = () => setTimeout(spPoll, 350);
  $('spPlay').addEventListener('click', async () => {
    await spCall({ action: SP.state && SP.state.is_playing ? 'pause' : 'play' });
    afterCmd();
  });
  $('spNext').addEventListener('click', async () => (await spCall({ action: 'next' }), afterCmd()));
  $('spPrev').addEventListener('click', async () => (await spCall({ action: 'previous' }), afterCmd()));
  $('spShuffle').addEventListener('click', async () => (await spCall({ action: 'shuffle', on: !(SP.state && SP.state.shuffle_state) }), afterCmd()));
  $('spRepeat').addEventListener('click', async () => {
    const order = ['off', 'context', 'track'];
    const cur = (SP.state && SP.state.repeat_state) || 'off';
    await spCall({ action: 'repeat', mode: order[(order.indexOf(cur) + 1) % 3] });
    afterCmd();
  });
  let volTimer = null;
  $('spVol').addEventListener('input', (e) => {
    SP.dragVol = true;
    $('spVolVal').textContent = e.target.value + '%';
    clearTimeout(volTimer);
    // Spotify takes a few volume changes a second at most
    volTimer = setTimeout(async () => {
      await spCall({ action: 'volume', pct: Number(e.target.value) });
      SP.dragVol = false;
    }, 180);
  });
  $('spBar').addEventListener('click', async (e) => {
    const dur = SP.state?.item?.duration_ms;
    if (!dur) return;
    const r = e.currentTarget.getBoundingClientRect();
    await spCall({ action: 'seek', ms: ((e.clientX - r.left) / r.width) * dur });
    afterCmd();
  });
  const fadeSec = () => Math.max(0, Number($('spFadeSec').value) || 0);
  $('spFadeOut').addEventListener('click', async () => {
    spMsg(`Fading out over ${fadeSec()} s…`);
    await spCall({ action: 'fadeOut', sec: fadeSec() });
    afterCmd();
  });
  $('spFadeIn').addEventListener('click', async () => {
    spMsg(`Fading in over ${fadeSec()} s…`);
    await spCall({ action: 'fadeIn', sec: fadeSec(), pct: SP.lastUpVol });
    afterCmd();
  });
  $('spDevice').addEventListener('change', async (e) => {
    if (!e.target.value) return;
    await spCall({ action: 'transfer', deviceId: e.target.value, play: !!(SP.state && SP.state.is_playing) });
    afterCmd();
  });
  $('spDevRefresh').addEventListener('click', spLoadDevices);
  $('spOpenApp').addEventListener('click', async () => {
    await fc.spotify({ action: 'openApp' });
    setTimeout(spLoadDevices, 4000);
  });

  // ── library ──
  document.querySelectorAll('[data-sptab]').forEach((b) =>
    b.addEventListener('click', () => {
      SP.tab = b.dataset.sptab;
      document.querySelectorAll('[data-sptab]').forEach((x) => x.classList.toggle('on', x === b));
      $('spSearch').hidden = SP.tab !== 'search';
      if (SP.tab === 'search') $('spSearch').focus();
      else spLoadPlaylists();
      renderSpList();
    })
  );
  let searchTimer = null;
  $('spSearch').addEventListener('input', (e) => {
    clearTimeout(searchTimer);
    const q = e.target.value.trim();
    searchTimer = setTimeout(async () => {
      if (!q) {
        SP.results = [];
        return renderSpList();
      }
      const r = await spCall({ action: 'search', q }, { quiet: true });
      SP.results = (r && r.items) || [];
      if (r && r.error) spMsg(r.error);
      renderSpList();
    }, 350);
  });
  $('spList').addEventListener('click', async (e) => {
    const b = e.target.closest('[data-sp]');
    const row = e.target.closest('.sp-row');
    if (!b || !row) return;
    const uri = row.dataset.uri;
    const name = row.dataset.name;
    if (b.dataset.sp === 'play') {
      await spCall({ action: 'play', uri });
      afterCmd();
    } else if (b.dataset.sp === 'fadein') {
      spMsg(`Fading in “${name}”…`);
      await spCall({ action: 'fadeIn', uri, sec: fadeSec() });
      afterCmd();
    } else if (b.dataset.sp === 'cue') {
      addSpotifyCue({ spUri: uri, spName: name, spAction: 'fadein' });
      toast(`Added a cue that fades in “${name}”`);
    } else if (b.dataset.sp === 'use') {
      const c = cueById(SP.pickFor?.id);
      if (c) {
        pushUndo(true);
        c.spUri = uri;
        c.spName = name;
        if (!['play', 'fadein'].includes(c.spAction)) c.spAction = 'play';
        markDirty();
        renderRow(c);
        if (sel() === c) renderInspector();
      }
      SP.pickFor = null;
      closeModals();
    }
  });

  // ── Spotify cues ──
  function addSpotifyCue(props = {}) {
    pushUndo(true);
    const c = newControlCue('spotify', null);
    Object.assign(c, { spAction: 'fadein', spUri: '', spName: '', spVolume: 70, fadeTime: 5, ...props });
    const at = S.selectedId && cueIndex(S.selectedId) >= 0 ? cueIndex(S.selectedId) + 1 : cues().length;
    c.number = numberAt(at);
    cues().splice(at, 0, c);
    S.selectedPad = null;
    S.selectedId = c.id;
    if (!S.standbyId) S.standbyId = c.id;
    markDirty();
    renderAll();
    if (!spOn()) toast('Connect Spotify (top bar › Spotify) so this cue can run');
    return c;
  }
  // the toolbar button offers the common Spotify cues directly
  $('btnAddSpotify').addEventListener('click', (e) => {
    const r = e.currentTarget.getBoundingClientRect();
    openMenu(r.left, r.bottom + 4, [
      { label: '◣ Fade in Spotify (choose a playlist or carry on)', run: () => addSpotifyCue({ spAction: 'fadein', fadeTime: 5 }) },
      { label: '◢ Fade out Spotify, then pause', run: () => addSpotifyCue({ spAction: 'fadeout', fadeTime: 5 }) },
      '-',
      { label: '▶ Play Spotify', run: () => addSpotifyCue({ spAction: 'play' }) },
      { label: '❚❚ Pause Spotify', run: () => addSpotifyCue({ spAction: 'pause' }) },
      { label: '⏭ Next song', run: () => addSpotifyCue({ spAction: 'next' }) },
    ]);
  });
  $('spFadeOutCue').addEventListener('click', () => {
    addSpotifyCue({ spAction: 'fadeout', fadeTime: fadeSec() || 5 });
    toast(`Added a cue that fades Spotify out over ${fadeSec() || 5} s, then pauses`);
  });

  function runSpotifyCue(c) {
    const sec = c.fadeTime || 0;
    const uri = c.spUri || undefined;
    const map = {
      play: { action: 'play', uri, volume: c.spVolume },
      fadein: { action: 'fadeIn', uri, sec, pct: c.spVolume },
      fadeout: { action: 'fadeOut', sec },
      fadeto: { action: 'fadeTo', pct: c.spVolume, sec },
      pause: { action: 'pause' },
      resume: { action: 'play' },
      next: { action: 'next' },
    };
    const a = map[c.spAction] || map.play;
    spCall(a, { quiet: true }).then((r) => {
      if (r && r.error && r.error !== 'not connected') toast(`Cue ${c.number} (Spotify): ${r.error}`, true, 5000);
      else if (r && r.error) toast(`Cue ${c.number}: connect Spotify first (top bar › Spotify)`, true);
      setTimeout(spPoll, 400);
    });
  }
  function spCueLabel(c) {
    const what = c.spName ? ` “${c.spName}”` : '';
    switch (c.spAction) {
      case 'play':
        return `Spotify: play${what}`;
      case 'fadein':
        return `Spotify: fade in${what}`;
      case 'fadeout':
        return 'Spotify: fade out';
      case 'fadeto':
        return `Spotify: fade to ${c.spVolume ?? 70}%`;
      default:
        return `Spotify: ${(SP_ACTIONS[c.spAction] || 'play').toLowerCase()}`;
    }
  }
  function spCueSub(c) {
    const t = ['fadein', 'fadeout', 'fadeto'].includes(c.spAction) ? ` over ${c.fadeTime || 0}s` : '';
    const v = ['play', 'fadein', 'fadeto'].includes(c.spAction) ? ` · ${c.spVolume ?? 70}%` : '';
    return `${SP_ACTIONS[c.spAction] || 'Play'}${t}${v}`;
  }

  // inspector bindings for Spotify cues
  bind('inSpAction', 'change', (c, el) => {
    c.spAction = el.value;
    renderInspector();
  });
  bind('inSpVol', 'input', (c, el) => {
    c.spVolume = Number(el.value);
    $('inSpVolVal').textContent = c.spVolume + '%';
  });
  $('inSpUri').addEventListener('change', async (e) => {
    const c = sel();
    if (!c || c.type !== 'spotify') return;
    const raw = e.target.value.trim();
    pushUndo(true);
    if (!raw) {
      c.spUri = '';
      c.spName = '';
    } else {
      const r = spOn() ? await fc.spotify({ action: 'resolve', uri: raw }) : null;
      if (r && !r.error) {
        c.spUri = r.uri;
        c.spName = r.name;
      } else if (/spotify[:.]/.test(raw)) {
        c.spUri = raw;
        c.spName = '';
        if (r && r.error) toast(r.error, true);
      } else {
        toast('Paste a Spotify link (Share › Copy link) or use Choose…', true);
        e.target.value = c.spUri || '';
        return;
      }
    }
    markDirty();
    renderRow(c);
    syncInspectorValues();
  });
  $('btnSpPick').addEventListener('click', () => {
    const c = sel();
    if (c && c.type === 'spotify') openSpotify({ pickFor: c });
  });

  // keep the progress bar moving between polls
  setInterval(() => !$('spModal').hidden && SP.state && SP.state.is_playing && renderSpProgress(), 500);
  spRefreshStatus().then(() => {
    if (spOn()) spPoll().then(spSchedule);
  });
  // polling speeds up while the Spotify window is open
  new MutationObserver(spSchedule).observe($('spModal'), { attributes: true, attributeFilter: ['hidden'] });

  // ───────────────────────── Sound effects pads ─────────────────────────
  // A library of pads that lives on this computer (not in the show): built-in effects plus
  // your own. Each pad is shaped like an audio cue, so the inspector edits its EQ, trims,
  // fades, volume line, hotkey and MIDI exactly like a cue. Dragging one onto the cue list
  // (or "Add to cue list") copies the pad and its settings into the show as a normal cue.
  const PAD_CAT_COLORS = {
    'Doors & House': '#b0784a',
    'Phones & Alarms': '#d0a23a',
    'Weather & Nature': '#4f9d69',
    Bells: '#c9b458',
    Transport: '#5a8fc7',
    Impacts: '#c8553d',
    Comedy: '#b36bc4',
    'Magic & Mood': '#7a6fd6',
    'My Sounds': '#CF8035',
  };
  const SX = {};
  ['sfxPanel', 'sfxGrid', 'sfxCat', 'sfxChips', 'sfxSearch', 'sfxAdd', 'sfxStop', 'sfxMenuBtn', 'sfxPageBtn', 'sfxPopBtn', 'sfxDockBtn'].forEach((id) => (SX[id] = $(id)));
  const padById = (id) => P.pads.find((p) => p.id === id);
  const padColor = (p) => p.color || PAD_CAT_COLORS[p.category] || '#888';
  const PAD_KEEP = ['id', 'builtin', 'builtinFile', 'name', 'category', 'file', 'fileName', 'color', 'notes', 'inPoint', 'outPoint', 'volume', 'pan', 'fadeIn', 'fadeOut', 'loop', 'eq', 'automation', 'retrigger', 'hotkey', 'midi', 'duration'];

  function newPad(props = {}) {
    return {
      id: 'fx-' + uid(),
      _pad: true,
      type: 'audio',
      number: 'FX',
      builtin: null,
      name: 'Sound effect',
      category: 'My Sounds',
      notes: '',
      color: '',
      file: null,
      fileName: '',
      duration: 0,
      inPoint: 0,
      outPoint: null,
      volume: 0,
      pan: 0,
      fadeIn: 0,
      fadeOut: 0,
      loop: false,
      eq: defaultEq(),
      automation: [],
      preWait: 0,
      follow: 'none',
      hotkey: '',
      midi: '',
      retrigger: 'restart',
      ...props,
    };
  }

  function savePads() {
    try {
      const pads = P.pads.map((p) => {
        const o = {};
        for (const k of PAD_KEEP) if (p[k] !== undefined) o[k] = p[k];
        if (p.builtin || p.builtinFile) delete o.file; // the app's own path is filled in at start-up
        return o;
      });
      localStorage.setItem('fc-sfx', JSON.stringify({ v: 1, pads, removed: [...P.removed] }));
    } catch {}
  }

  async function initPads() {
    let saved = { pads: [], removed: [] };
    try {
      saved = { ...saved, ...JSON.parse(localStorage.getItem('fc-sfx') || '{}') };
    } catch {}
    let lib = { sounds: [] };
    try {
      if (fc.isDesktop) lib = await fc.sfxBuiltins();
      else {
        const j = await (await fetch('../assets/sfx/index.json')).json();
        lib = { sounds: j.sounds.map((s) => ({ ...s, path: null, url: '../assets/sfx/' + s.file })) };
      }
    } catch {}
    P.removed = new Set(saved.removed || []);
    const shipped = new Map(lib.sounds.map((s) => [s.id, s]));
    const pads = (saved.pads || []).filter((p) => !(p.builtin || p.builtinFile) || shipped.has(p.builtin || p.builtinFile)).map((p) => newPad({ ...p, eq: p.eq || defaultEq() }));
    const have = new Set(pads.filter((p) => p.builtin).map((p) => p.builtin));
    for (const s of lib.sounds) {
      if (have.has(s.id) || P.removed.has(s.id)) continue;
      pads.push(newPad({ id: 'fx-' + s.id, builtin: s.id, name: s.name, category: s.category, loop: s.loop, retrigger: s.loop ? 'toggle' : 'restart' }));
    }
    for (const p of pads) {
      if (!p.builtin && !p.builtinFile) continue;
      const s = shipped.get(p.builtin || p.builtinFile);
      p.file = s.path || null;
      p._url = s.url || null;
      p.fileName = s.file;
      p.duration = s.duration;
    }
    P.pads = pads;
    P.ready = true;
    renderPadCats();
    renderPads();
    preloadPads();
  }

  // Decode pads in the background so the first press is instant
  const padLoads = new Map();
  function loadPad(p) {
    const key = bufKey(p);
    if (!key) return Promise.resolve(null);
    const have = engine.getBuffer(key);
    if (have) return Promise.resolve(have);
    if (padLoads.has(key)) return padLoads.get(key);
    const pr = (async () => {
      let data;
      if (p._url) data = await (await fetch(p._url)).arrayBuffer();
      else {
        if (!(await fc.exists(p.file))) throw new Error('missing');
        const u8 = await fc.readFile(p.file);
        data = u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength);
      }
      const b = await engine.decode(key, data);
      p.duration = b.duration;
      p._missing = false;
      return b;
    })()
      .catch(() => {
        p._missing = true;
        renderPad(p);
        return null;
      })
      .finally(() => padLoads.delete(key));
    padLoads.set(key, pr);
    return pr;
  }
  async function preloadPads() {
    for (const p of P.pads) {
      await loadPad(p);
      await new Promise((r) => setTimeout(r, 15));
    }
  }

  async function firePad(p) {
    if (!p) return;
    await engine.resume();
    if (!engine.getBuffer(bufKey(p))) await loadPad(p);
    if (!engine.getBuffer(bufKey(p))) return toast(`“${p.name}” — the audio file is missing`, true);
    doFire(p, {});
    renderPadStates();
  }

  function padMatches(p) {
    if (P.cat && P.cat !== '*' && p.category !== P.cat) return false;
    if (!P.q) return true;
    const q = P.q.toLowerCase();
    return p.name.toLowerCase().includes(q) || (p.category || '').toLowerCase().includes(q);
  }
  function padCats() {
    const cats = [...new Set(P.pads.map((p) => p.category || 'My Sounds'))];
    const order = Object.keys(PAD_CAT_COLORS);
    return cats.sort((a, b) => (order.indexOf(a) + 1 || 99) - (order.indexOf(b) + 1 || 99) || a.localeCompare(b));
  }
  function renderPadCats() {
    const cats = padCats();
    if (P.cat && P.cat !== '*' && !cats.includes(P.cat)) P.cat = '*';
    SX.sfxCat.innerHTML = `<option value="*">All (${P.pads.length})</option>` + cats.map((c) => `<option value="${esc(c)}">${esc(c)} (${P.pads.filter((p) => p.category === c).length})</option>`).join('');
    SX.sfxCat.value = P.cat || '*';
    SX.sfxChips.innerHTML = [['*', 'All'], ...cats.map((c) => [c, c])].map(([v, l]) => `<button class="chip${(P.cat || '*') === v ? ' on' : ''}" data-cat="${esc(v)}" style="--pc:${v === '*' ? 'var(--orange)' : PAD_CAT_COLORS[v] || '#888'}">${esc(l)}</button>`).join('');
    $('padCats').innerHTML = cats.map((c) => `<option value="${esc(c)}"></option>`).join('');
  }
  function padHtml(p) {
    const tags = `${p.loop ? '<span title="Loops — press again to stop">⟲</span>' : ''}${p.hotkey ? `<span class="key-tag">${esc(keyLabel(p.hotkey))}</span>` : ''}${p.midi ? `<span class="midi-tag" title="MIDI: ${esc(midiLabel(p.midi))}">♪</span>` : ''}`;
    return `<button class="pad${p._missing ? ' missing' : ''}${isPadSelected(p) ? ' selected' : ''}" data-pad="${p.id}" draggable="true" style="--pc:${padColor(p)}" title="${esc(p.name)}${p._missing ? ' — file missing' : ''}">
      <span class="pad-name">${esc(p.name)}</span><span class="pad-tags">${tags}</span><span class="pad-prog"></span></button>`;
  }
  function renderPads() {
    if (!P.ready) return;
    const list = P.pads.filter(padMatches);
    SX.sfxGrid.innerHTML = list.length
      ? list.map(padHtml).join('')
      : `<div class="active-empty small">${P.pads.length ? 'No sound effects match.' : 'No sound effects yet — click ＋ Add.'}</div>`;
    renderPadStates();
  }
  function renderPad(p) {
    const el = SX.sfxGrid.querySelector(`[data-pad="${p.id}"]`);
    if (!el) return;
    el.outerHTML = padHtml(p);
    renderPadStates();
  }
  function renderPadStates() {
    SX.sfxGrid
      .querySelectorAll('.pad')
      .forEach((el) => el.classList.toggle('playing', engine.instancesOf(el.dataset.pad).length > 0));
  }
  function isPadSelected(p) {
    return S.selectedPad === p.id && S.padSelFor === S.selectedId;
  }
  function selectPad(p) {
    S.selectedPad = p.id;
    S.padSelFor = S.selectedId;
    body.querySelectorAll('tr').forEach((r) => (r.className = rowClass(cueById(r.dataset.id))));
    SX.sfxGrid
      .querySelectorAll('.pad')
      .forEach((el) => el.classList.toggle('selected', el.dataset.pad === p.id));
    if (!engine.getBuffer(bufKey(p))) loadPad(p).then(() => sel() === p && renderInspector());
    renderInspector();
  }
  function padEdited(p) {
    savePads();
    renderPad(p);
  }

  async function addPadFiles(paths) {
    if (!paths.length) return;
    const res = await fc.sfxImport(paths);
    const cat = P.cat && P.cat !== '*' ? P.cat : 'My Sounds';
    const added = [];
    for (const r of res) {
      if (r.error) {
        toast(`Couldn’t add “${baseName(r.src)}”: ${r.error}`, true, 5000);
        continue;
      }
      const p = newPad({ name: prettyTitle(baseName(r.path)), category: cat, file: r.path, fileName: baseName(r.path) });
      P.pads.push(p);
      added.push(p);
      loadPad(p);
    }
    if (!added.length) return;
    savePads();
    renderPadCats();
    renderPads();
    toast(`Added ${added.length} sound effect${added.length === 1 ? '' : 's'} to “${cat}”`);
  }

  // Put a pad into the show as an ordinary audio cue (with the pad's settings)
  async function padToCue(p, idx) {
    if (document.body.classList.contains('show-mode')) return toast('Turn off Show Mode to add cues');
    let file = p.file;
    let blobKey = null;
    if ((p.builtin || p.builtinFile) && fc.isDesktop) {
      const r = await fc.sfxMaterialize(p.fileName, p.name);
      if (!r || r.error) return toast(`Couldn’t copy “${p.name}”: ${(r && r.error) || 'unknown error'}`, true, 5000);
      file = r;
    } else if (p._url) {
      blobKey = 'blob:' + uid();
      S.blobs.set(blobKey, await (await fetch(p._url)).blob());
      file = null;
    }
    if (idx == null) idx = S.selectedId && !sel()?._pad ? cueIndex(S.selectedId) + 1 : cueIndex(S.selectedId) >= 0 ? cueIndex(S.selectedId) + 1 : cues().length;
    pushUndo(true);
    const copy = JSON.parse(JSON.stringify({ inPoint: p.inPoint, outPoint: p.outPoint, volume: p.volume, pan: p.pan, fadeIn: p.fadeIn, fadeOut: p.fadeOut, loop: p.loop, eq: p.eq, automation: p.automation || [], color: p.color || padColor(p) }));
    const c = newAudioCue({ ...copy, name: p.name, file, fileName: file ? baseName(file) : p.fileName, retrigger: p.loop ? 'toggle' : 'restart' });
    if (blobKey) c._blobKey = blobKey;
    c.number = numberAt(idx);
    cues().splice(idx, 0, c);
    if (!S.standbyId) S.standbyId = c.id;
    S.selectedPad = null;
    S.selectedId = c.id;
    markDirty();
    renderAll();
    await loadCueAudio(c);
    renderAll();
    toast(`Added “${p.name}” as cue ${c.number}`);
  }

  // Save an audio cue (and its settings) as a new pad
  async function cueToPad(c) {
    if (!c || c.type !== 'audio') return;
    let file = c.file;
    if (fc.isDesktop && file) {
      const [r] = await fc.sfxImport([file]);
      if (!r || r.error) return toast(`Couldn’t copy the file: ${(r && r.error) || 'unknown error'}`, true, 5000);
      file = r.path;
    } else if (!file) return toast('Only cues with a file on this computer can be saved as sound effects', true);
    const copy = JSON.parse(JSON.stringify({ inPoint: c.inPoint, outPoint: c.outPoint, volume: c.volume, pan: c.pan, fadeIn: c.fadeIn, fadeOut: c.fadeOut, loop: c.loop, eq: c.eq, automation: c.automation || [], color: c.color || '' }));
    const p = newPad({ ...copy, name: cueLabel(c), category: 'My Sounds', file, fileName: baseName(file), retrigger: c.loop ? 'toggle' : 'restart' });
    P.pads.push(p);
    loadPad(p);
    savePads();
    renderPadCats();
    renderPads();
    toast(`Saved “${p.name}” to your sound effects (My Sounds)`);
  }

  function removePad(p) {
    if (!p) return;
    if (!p.builtin && !confirm(`Remove “${p.name}” from your sound effects?\n\nThe audio file stays in Music › Theatre Control › Sound Effects.`)) return;
    engine.stopCue(p.id, 0.05);
    P.pads = P.pads.filter((x) => x !== p);
    if (p.builtin) P.removed.add(p.builtin);
    if (S.selectedPad === p.id) S.selectedPad = null;
    savePads();
    renderPadCats();
    renderPads();
    renderInspector();
    if (p.builtin) toast(`Removed “${p.name}” — ⋯ › Restore built-in sounds brings it back`);
  }
  function duplicatePad(p) {
    const copy = newPad({ ...JSON.parse(JSON.stringify(p)), id: undefined, builtin: null, hotkey: '', midi: '', name: p.name + ' (copy)' });
    copy.id = 'fx-' + uid();
    copy._url = p._url;
    // a copy of a built-in plays the app's own file until it's added to a show
    if (p.builtin) copy.builtinFile = p.builtin;
    P.pads.splice(P.pads.indexOf(p) + 1, 0, copy);
    savePads();
    renderPadCats();
    renderPads();
    selectPad(copy);
  }
  function resetPad(p) {
    pushUndo(true);
    Object.assign(p, { inPoint: 0, outPoint: null, volume: 0, pan: 0, fadeIn: 0, fadeOut: 0, eq: defaultEq(), automation: [] });
    engine.updateCue(p);
    padEdited(p);
    if (sel() === p) renderInspector();
  }

  // ── context menu ──
  let padMenu = null;
  function closePadMenu() {
    if (padMenu) padMenu.remove();
    padMenu = null;
  }
  function openMenu(x, y, items, view = window) {
    closePadMenu();
    const doc = view.document;
    padMenu = doc.createElement('div');
    padMenu.className = 'ctx-menu';
    padMenu.innerHTML = items.map((it, i) => (it === '-' ? '<hr>' : `<button data-i="${i}"${it.danger ? ' class="danger"' : ''}>${esc(it.label)}</button>`)).join('');
    doc.body.appendChild(padMenu);
    const r = padMenu.getBoundingClientRect();
    padMenu.style.left = Math.max(4, Math.min(x, view.innerWidth - r.width - 6)) + 'px';
    padMenu.style.top = Math.max(4, Math.min(y, view.innerHeight - r.height - 6)) + 'px';
    padMenu.addEventListener('click', (e) => {
      const b = e.target.closest('button');
      if (!b) return;
      const it = items[Number(b.dataset.i)];
      closePadMenu();
      it.run();
    });
  }
  document.addEventListener('mousedown', (e) => {
    if (padMenu && !padMenu.contains(e.target)) closePadMenu();
  });
  window.addEventListener('blur', closePadMenu);

  function padMenuFor(p, x, y, view) {
    openMenu(x, y, [
      { label: engine.instancesOf(p.id).length ? '■ Stop' : '▶ Play', run: () => (engine.instancesOf(p.id).length ? engine.stopCue(p.id, 0.05) : firePad(p)) },
      { label: '✎ Edit (EQ, trim, fades, volume)', run: () => selectPad(p) },
      { label: '＋ Add to cue list', run: () => padToCue(p) },
      '-',
      { label: '⧉ Duplicate', run: () => duplicatePad(p) },
      { label: '↺ Reset EQ, trim and levels', run: () => resetPad(p) },
      { label: p.builtin ? '🗑 Remove (can be restored)' : '🗑 Remove', danger: true, run: () => removePad(p) },
    ], view);
  }

  // ── grid events ──
  const grid = SX.sfxGrid;
  grid.addEventListener('click', (e) => {
    const el = e.target.closest('.pad');
    if (!el) return;
    const p = padById(el.dataset.pad);
    if (e.altKey || e.metaKey || e.ctrlKey) return selectPad(p);
    firePad(p);
  });
  grid.addEventListener('contextmenu', (e) => {
    const el = e.target.closest('.pad');
    if (!el) return;
    e.preventDefault();
    padMenuFor(padById(el.dataset.pad), e.clientX, e.clientY, e.view);
  });
  grid.addEventListener('dragstart', (e) => {
    const el = e.target.closest('.pad');
    if (!el) return;
    e.dataTransfer.effectAllowed = 'copy';
    e.dataTransfer.setData('text/x-fc-pad', el.dataset.pad);
    document.body.classList.add('pad-dragging');
  });
  grid.addEventListener('dragend', () => {
    document.body.classList.remove('pad-dragging');
    body.querySelectorAll('.drag-over-top,.drag-over-bot').forEach((r) => r.classList.remove('drag-over-top', 'drag-over-bot'));
    $('cuelistWrap').classList.remove('pad-drop');
  });
  // drop a pad onto the cue list
  const isPadDrag = (e) => [...(e.dataTransfer?.types || [])].includes('text/x-fc-pad');
  $('cuelistWrap').addEventListener('dragover', (e) => {
    if (!isPadDrag(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    $('cuelistWrap').classList.add('pad-drop');
    body.querySelectorAll('.drag-over-top,.drag-over-bot').forEach((r) => r.classList.remove('drag-over-top', 'drag-over-bot'));
    const tr = e.target.closest('tr[data-id]');
    if (tr) {
      const r = tr.getBoundingClientRect();
      tr.classList.add(e.clientY < r.top + r.height / 2 ? 'drag-over-top' : 'drag-over-bot');
    }
  });
  $('cuelistWrap').addEventListener('dragleave', (e) => {
    if (!isPadDrag(e) || $('cuelistWrap').contains(e.relatedTarget)) return;
    $('cuelistWrap').classList.remove('pad-drop');
    body.querySelectorAll('.drag-over-top,.drag-over-bot').forEach((r) => r.classList.remove('drag-over-top', 'drag-over-bot'));
  });
  $('cuelistWrap').addEventListener('drop', (e) => {
    if (!isPadDrag(e)) return;
    e.preventDefault();
    e.stopPropagation();
    const p = padById(e.dataTransfer.getData('text/x-fc-pad'));
    const tr = e.target.closest('tr[data-id]');
    let idx = cues().length;
    if (tr) {
      const r = tr.getBoundingClientRect();
      idx = cueIndex(tr.dataset.id) + (e.clientY >= r.top + r.height / 2 ? 1 : 0);
    }
    $('cuelistWrap').classList.remove('pad-drop');
    body.querySelectorAll('.drag-over-top,.drag-over-bot').forEach((r) => r.classList.remove('drag-over-top', 'drag-over-bot'));
    if (p) padToCue(p, idx);
  });

  SX.sfxSearch.addEventListener('input', (e) => {
    P.q = e.target.value.trim();
    renderPads();
  });
  SX.sfxCat.addEventListener('change', (e) => {
    P.cat = e.target.value;
    renderPadCats();
    renderPads();
  });
  SX.sfxAdd.addEventListener('click', async () => {
    if (!fc.isDesktop) return toast('Adding sound effects needs the desktop app', true);
    addPadFiles(await fc.importAudioDialog());
  });
  SX.sfxStop.addEventListener('click', () => P.pads.forEach((p) => engine.instancesOf(p.id).length && engine.stopCue(p.id, 0.3)));
  SX.sfxMenuBtn.addEventListener('click', (e) => {
    const r = e.target.getBoundingClientRect();
    openMenu(r.left - 150, r.bottom + 4, [
      { label: '＋ Add sound effects…', run: () => SX.sfxAdd.click() },
      { label: '📁 Open sound effects folder', run: () => fc.isDesktop && fc.sfxOpenFolder() },
      {
        label: '↺ Restore built-in sounds',
        run: () => {
          const n = P.removed.size;
          P.removed.clear();
          savePads();
          initPads().then(() => toast(n ? `Restored ${n} built-in sound${n === 1 ? '' : 's'}` : 'All built-in sounds are already there'));
        },
      },
    ], e.view);
  });

  // inspector head buttons
  $('btnPadToCue').addEventListener('click', () => {
    const p = sel();
    if (p && p._pad) padToCue(p);
  });
  $('btnCueToPad').addEventListener('click', () => {
    const c = sel();
    if (c && !c._pad) cueToPad(c);
  });
  $('inPadCat').addEventListener('change', (e) => {
    const p = sel();
    if (!p || !p._pad) return;
    p.category = e.target.value.trim() || 'My Sounds';
    padEdited(p);
    renderPadCats();
    renderPads();
  });

  // progress bars on playing pads
  function tickPads() {
    if (!P.ready) return;
    const els = grid.querySelectorAll('.pad.playing');
    els.forEach((el) => {
      const inst = engine.instancesOf(el.dataset.pad)[0];
      const bar = el.querySelector('.pad-prog');
      if (!inst || !bar) return;
      const len = inst.length || 1;
      const t = inst.elapsed();
      bar.style.width = (inst.cue.loop ? (t % len) / len : clamp(t / len, 0, 1)) * 100 + '%';
    });
  }
  engine.on('change', renderPadStates);


  // ── where the panel lives: the sidebar, a full page in place of the cue list, or its own window ──
  // One panel element is moved between the three, so everything keeps working wherever it is.
  const sfxHome = SX.sfxPanel.parentNode;
  const sfxHomeNext = SX.sfxPanel.nextSibling;
  const sfxSplit = document.querySelector('[data-split="sfx"]');
  const loadWinBox = () => {
    try {
      return JSON.parse(localStorage.getItem('fc-sfx-win') || 'null');
    } catch {
      return null;
    }
  };
  function saveWinBox() {
    const w = P.win;
    if (!w || w.closed) return;
    try {
      localStorage.setItem('fc-sfx-win', JSON.stringify({ x: w.screenX, y: w.screenY, w: w.outerWidth, h: w.outerHeight }));
    } catch {}
  }

  function setSfxMode(mode, { quiet = false } = {}) {
    if (mode === 'window' && !openSfxWindow()) {
      toast('Couldn’t open a separate window — showing sound effects as a page instead', true);
      mode = 'page';
    }
    if (mode !== 'window' && P.win && !P.win.closed) {
      const w = P.win;
      P.win = null;
      saveWinBox();
      sfxHome.insertBefore(SX.sfxPanel, sfxHomeNext); // bring the panel back before closing
      w.close();
    }
    P.mode = mode;
    try {
      localStorage.setItem('fc-sfx-mode', mode);
    } catch {}
    closePadMenu();
    const left = document.querySelector('.left');
    if (mode === 'page') $('sfxPageSlot').appendChild(SX.sfxPanel);
    else if (mode === 'dock') sfxHome.insertBefore(SX.sfxPanel, sfxHomeNext);
    sfxSplit.hidden = mode !== 'dock';
    $('viewTabs').hidden = mode !== 'page';
    SX.sfxPanel.classList.toggle('big', mode !== 'dock');
    SX.sfxDockBtn.hidden = mode === 'dock';
    SX.sfxPageBtn.hidden = mode === 'page';
    SX.sfxPopBtn.hidden = mode === 'window';
    setView(mode === 'page' && !quiet ? 'sfx' : 'cues');
    left.classList.toggle('sfx-page-mode', mode === 'page');
    applyLayout();
  }
  // Page mode: tabs above the cue list switch between Cues and Sound effects
  function setView(v) {
    const pageMode = P.mode === 'page';
    const showSfx = pageMode && v === 'sfx';
    $('cuelistWrap').hidden = showSfx;
    $('sfxPageSlot').hidden = !showSfx;
    document.querySelectorAll('#viewTabs [data-view]').forEach((b) => b.classList.toggle('on', b.dataset.view === (showSfx ? 'sfx' : 'cues')));
    if (showSfx) SX.sfxSearch.focus({ preventScroll: true });
  }
  document.querySelectorAll('#viewTabs [data-view]').forEach((b) => {
    b.addEventListener('click', () => setView(b.dataset.view));
    // dragging a pad over the "Cue list" tab flips to the cue list so it can be dropped there
    b.addEventListener('dragenter', (e) => {
      if (isPadDrag(e) && b.dataset.view === 'cues') setView('cues');
    });
  });

  function openSfxWindow() {
    if (P.win && !P.win.closed) {
      P.win.focus();
      return true;
    }
    const box = loadWinBox() || { w: 980, h: 640, x: window.screenX + 80, y: window.screenY + 80 };
    let w;
    try {
      w = window.open('', 'fc-sfx', `popup=yes,width=${box.w},height=${box.h},left=${box.x},top=${box.y}`);
      if (!w || !w.document) return false;
    } catch {
      return false;
    }
    const d = w.document;
    d.open();
    d.write(`<!DOCTYPE html><html><head><meta charset="utf-8"><title>Sound Effects — Theatre Control</title>
      <link rel="stylesheet" href="${new URL('styles.css', location.href).href}"></head>
      <body class="sfx-window${document.body.classList.contains('mac') ? ' mac' : ''}"></body></html>`);
    d.close();
    d.body.appendChild(SX.sfxPanel);
    P.win = w;
    // keys pressed in the pad window work like they do in the main window (GO, hotkeys, Esc…)
    d.addEventListener(
      'keydown',
      (e) => {
        if (isTyping(e.target)) return;
        const ev = new KeyboardEvent('keydown', { key: e.key, code: e.code, ctrlKey: e.ctrlKey, metaKey: e.metaKey, shiftKey: e.shiftKey, altKey: e.altKey, repeat: e.repeat, bubbles: true, cancelable: true });
        document.dispatchEvent(ev);
        if (ev.defaultPrevented) e.preventDefault();
      },
      true
    );
    d.addEventListener('mousedown', (e) => {
      if (padMenu && !padMenu.contains(e.target)) closePadMenu();
    });
    w.addEventListener('blur', closePadMenu);
    w.addEventListener('resize', saveWinBox);
    // closing the window puts the pads back in the sidebar
    w.addEventListener('pagehide', () => {
      if (P.win !== w) return;
      saveWinBox();
      P.win = null;
      sfxHome.insertBefore(SX.sfxPanel, sfxHomeNext);
      setTimeout(() => setSfxMode('dock'), 0);
    });
    return true;
  }
  // belt and braces: if the window vanished without telling us, dock the pads again
  setInterval(() => {
    if (P.mode !== 'window') return;
    if (!P.win || P.win.closed) {
      P.win = null;
      setSfxMode('dock');
    } else saveWinBox();
  }, 700);
  window.addEventListener('beforeunload', () => P.win && !P.win.closed && P.win.close());

  SX.sfxPageBtn.addEventListener('click', () => setSfxMode('page'));
  SX.sfxPopBtn.addEventListener('click', () => setSfxMode('window'));
  SX.sfxDockBtn.addEventListener('click', () => setSfxMode('dock'));
  SX.sfxChips.addEventListener('click', (e) => {
    const b = e.target.closest('[data-cat]');
    if (!b) return;
    P.cat = b.dataset.cat;
    SX.sfxCat.value = P.cat;
    renderPadCats();
    renderPads();
  });

  // ───────────────────────── Resizable layout ─────────────────────────
  const LAYOUT_DEFAULTS = { right: 330, insp: 330, ctl: 500, dl: 170, sfx: 300, cols: {} };
  const L = (() => {
    try {
      return { ...LAYOUT_DEFAULTS, ...JSON.parse(localStorage.getItem('fc-layout') || '{}') };
    } catch {
      return { ...LAYOUT_DEFAULTS };
    }
  })();
  L.cols = L.cols || {};
  const appEl = $('app');

  function layoutLimits() {
    const W = window.innerWidth,
      H = window.innerHeight;
    return {
      right: [220, Math.max(240, W - 480)],
      insp: [150, Math.max(170, H - 330)],
      ctl: [330, Math.max(340, W - 360)],
      dl: [60, Math.max(70, $('app').querySelector('.right').offsetHeight - 160)],
      sfx: [110, Math.max(120, $('app').querySelector('.right').offsetHeight - 260)],
    };
  }
  function applyLayout() {
    const lim = layoutLimits();
    for (const k of ['right', 'insp', 'ctl', 'dl', 'sfx']) {
      const v = clamp(L[k] ?? LAYOUT_DEFAULTS[k], lim[k][0], lim[k][1]);
      appEl.style.setProperty(`--${k === 'right' ? 'right-w' : k === 'insp' ? 'insp-h' : k === 'ctl' ? 'ctl-w' : k === 'sfx' ? 'sfx-h' : 'dl-h'}`, v + 'px');
    }
    document.querySelectorAll('.cuelist thead th').forEach((th) => {
      const k = th.className;
      if (L.cols[k]) th.style.width = L.cols[k] + 'px';
      else th.style.width = '';
    });
    waveDirty = true;
    waveBaseKey = '';
  }
  const saveLayout = () => localStorage.setItem('fc-layout', JSON.stringify(L));

  document.querySelectorAll('.split').forEach((bar) => {
    const k = bar.dataset.split;
    const vertical = bar.classList.contains('split-v');
    bar.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      bar.setPointerCapture(e.pointerId);
      const start = vertical ? e.clientX : e.clientY;
      const startVal = clamp(L[k] ?? LAYOUT_DEFAULTS[k], ...layoutLimits()[k]);
      bar.classList.add('dragging');
      document.body.classList.add('resizing', vertical ? 'col' : 'row');
      const move = (ev) => {
        const d = (vertical ? ev.clientX : ev.clientY) - start;
        // Every panel here grows away from the bar's left/top side
        L[k] = clamp(startVal - d, ...layoutLimits()[k]);
        applyLayout();
      };
      const up = () => {
        bar.classList.remove('dragging');
        document.body.classList.remove('resizing', 'col', 'row');
        bar.removeEventListener('pointermove', move);
        bar.removeEventListener('pointerup', up);
        bar.removeEventListener('pointercancel', up);
        saveLayout();
        drawEq();
      };
      bar.addEventListener('pointermove', move);
      bar.addEventListener('pointerup', up);
      bar.addEventListener('pointercancel', up);
    });
    bar.addEventListener('dblclick', () => {
      L[k] = LAYOUT_DEFAULTS[k];
      applyLayout();
      saveLayout();
    });
  });

  // Column widths in the cue list
  const COL_MIN = { 'c-num': 40, 'c-type': 50, 'c-key': 36, 'c-fades': 60, 'c-dur': 60, 'c-follow': 40, 'c-act': 60 };
  document.querySelectorAll('.cuelist thead th').forEach((th) => {
    const k = th.className;
    if (!COL_MIN[k]) return; // the Cue name column stretches to fill
    const grip = document.createElement('span');
    grip.className = 'col-grip';
    grip.title = 'Drag to resize column · double-click to reset';
    th.appendChild(grip);
    grip.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      e.stopPropagation();
      grip.setPointerCapture(e.pointerId);
      const startX = e.clientX;
      const startW = th.offsetWidth;
      grip.classList.add('dragging');
      document.body.classList.add('resizing', 'col');
      const move = (ev) => {
        L.cols[k] = clamp(startW + (ev.clientX - startX), COL_MIN[k], 400);
        th.style.width = L.cols[k] + 'px';
      };
      const up = () => {
        grip.classList.remove('dragging');
        document.body.classList.remove('resizing', 'col');
        grip.removeEventListener('pointermove', move);
        grip.removeEventListener('pointerup', up);
        saveLayout();
      };
      grip.addEventListener('pointermove', move);
      grip.addEventListener('pointerup', up);
    });
    grip.addEventListener('dblclick', (e) => {
      e.stopPropagation();
      delete L.cols[k];
      th.style.width = '';
      saveLayout();
    });
  });

  function resetLayout() {
    Object.assign(L, JSON.parse(JSON.stringify(LAYOUT_DEFAULTS)));
    saveLayout();
    applyLayout();
    drawEq();
    toast('Panel sizes reset');
  }
  $('btnResetLayout').addEventListener('click', resetLayout);
  if (fc.isDesktop) fc.on('menu:reset-layout', resetLayout);
  window.addEventListener('resize', applyLayout);
  applyLayout();

  // ───────────────────────── Animation loop ─────────────────────────
  function tick() {
    tickPads();
    // Meters
    const m = engine.readMeters();
    const pct = (v) => clamp(((20 * Math.log10(Math.max(v, 1e-6)) + 60) / 60) * 100, 0, 100);
    $('meterL').style.width = pct(m[0].level) + '%';
    $('meterR').style.width = pct(m[1].level) + '%';
    $('holdL').style.left = pct(m[0].hold) + '%';
    $('holdR').style.left = pct(m[1].hold) + '%';
    $('meter').classList.toggle('clip', m[0].clip || m[1].clip);

    // Clock
    const d = new Date();
    $('clock').textContent = clockText(d);

    // Active cards
    const playingCues = new Map();
    for (const inst of engine.instances.values()) {
      const card = document.querySelector(`.act[data-inst="${inst.id}"]`);
      const len = inst.length;
      const el = inst.elapsed();
      const frac = inst.cue.loop ? (el % len) / len : clamp(el / len, 0, 1);
      playingCues.set(inst.cueId, Math.max(playingCues.get(inst.cueId) || 0, frac));
      if (!card) continue;
      card.className = `act ${inst.state}${inst.remaining() < 10 ? ' ending' : ''}`;
      card.querySelector('.act-fill').style.width = frac * 100 + '%';
      card.querySelector('.act-el').textContent = fmtTime(inst.cue.loop ? el % len : el, 1);
      card.querySelector('.act-rem').textContent = inst.cue.loop ? '⟲ loop' : '-' + fmtTime(inst.remaining(), 1);
    }
    // Row progress
    body.querySelectorAll('tr').forEach((tr) => {
      const f = playingCues.get(tr.dataset.id);
      tr.classList.toggle('playing-row', f != null);
      const bar = tr.querySelector('.row-progress');
      if (bar) bar.style.width = f != null ? f * 100 + '%' : '0';
      const pb = tr.querySelector('[data-act="play"]');
      if (pb) pb.classList.toggle('playing', f != null);
    });

    // Waveform
    const c = sel();
    if (c && c.type === 'audio' && (waveDirty || engine.instancesOf(c.id).length || waveDrag || autoDrag != null)) {
      drawWave();
      waveDirty = engine.instancesOf(c.id).length > 0;
      if (document.querySelector('.tab.active')?.dataset.tab === 'eq' && waveDirty === false) drawEq();
    }
    requestAnimationFrame(tick);
  }

  new ResizeObserver(() => {
    waveDirty = true;
    waveBaseKey = '';
    drawEq();
  }).observe($('inspector'));
  new ResizeObserver(() => {
    waveDirty = true;
    waveBaseKey = '';
  }).observe($('waveWrap'));

  // Browsers need a click before audio can start
  const unlock = () => engine.resume();
  document.addEventListener('mousedown', unlock, { once: true });
  document.addEventListener('keydown', unlock, { once: true });

  // ───────────────────────── Start-up ─────────────────────────
  (function restore() {
    try {
      const saved = JSON.parse(localStorage.getItem('fc-theatre-session') || 'null');
      if (saved && saved.show && saved.show.cues && saved.show.cues.length && fc.isDesktop) {
        loadShowData(saved.show, saved.path, { dirty: saved.dirty, standby: saved.standby });
        return;
      }
    } catch {}
    applySettings();
    renderAll();
  })();

  requestAnimationFrame(tick);

  initPads();
  {
    const m = localStorage.getItem('fc-sfx-mode');
    setSfxMode(['page', 'window'].includes(m) ? m : 'dock', { quiet: true });
  }

  // Exposed for testing / debugging
  window.FCT = { S, P, SP, openSpotify, addSpotifyCue, runSpotifyCue, setSfxMode, setView, padById, firePad, padToCue, cueToPad, selectPad, addPadFiles, removePad, engine, D, dcaList, applyMicScene, getScene, swapMic, captureLevels, con, dbToFader, faderToDb, toast, markDirty, openModal, closeModals, micSceneName, esc, fmtHz, fc, applyMicScene, midiIn, M, L, applyLayout, addAudioCues, fireCue, go, fadeAll, stopAll, pauseAll, loadShowData, saveShow, undo, startDownload };
})();
