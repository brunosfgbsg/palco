'use strict';

/* =====================================================================
   Palco — pads de áudio organizados em setlists (web app / PWA)
   - Cada setlist mostra os seus pads em grelha. Só toca um pad de cada vez.
   - Áudio: Web Audio API. Cada pad toca num <audio>
     (AudioWorklet) → GainNode (fades) → volume geral.
   - Dados: IndexedDB (músicas + definições). Funciona offline.
   ===================================================================== */

// ---------- Constantes ----------

const APP_VERSION = 90;        // n.º interno: aumentar junto com CACHE em sw.js a cada versão publicada
const APP_LABEL = '1.3.3';      // versão visível: cada número vai de 0 a 9 (1.0.9 → 1.1.0 … 1.9.9 → 2.0.0)

const COLORS = {
  red: '#e5484d', orange: '#f76b15', yellow: '#d39b0b', green: '#30a46c', teal: '#12a594',
  blue: '#0090ff', indigo: '#3e63dd', purple: '#8e4ec6', pink: '#d6409f', gray: '#6f6e77',
};
const COLOR_KEYS = Object.keys(COLORS);
const POOL_SIZE = 3;          // saídas de som: a que toca, a que sai num cross-fade e uma de reserva
const BUFFER_CACHE_MAX = 3;   // músicas descodificadas em memória (a que toca + as 2 seguintes)
const DEFAULT_COLOR = 'blue'; // cor de todos os pads novos
const DEFAULT_FADE = 5;       // fade-out padrão (segundos)
const DEFAULT_GAP = 1;        // intervalo padrão do auto-play (segundos)
const LONG_PRESS_MS = 500;
const AUTHOR = 'Bruno S. Gonçalves';
const DOUBLE_TAP_MS = 700;    // 2.º toque no mesmo pad (ou no ◣/◣◢) dentro deste tempo é ignorado
const CROWD_DEFAULT = 0.25;   // modo Público: médios a 25% (≈ −12 dB); barra "Público" do editor
const CROWD_RAMP = 0.5;       // transição normal ↔ Público, em segundos
const DEFAULT_XFADE = 4;      // cross-fade: duração por omissão (s)

// ---------- Idioma (Português / English) ----------
// A escolha fica guardada no aparelho (localStorage 'palco-lang'); por omissão, português.
// Cada texto visível está escrito nas duas línguas no próprio sítio: T('texto PT', 'text EN').
const LANGS = ['pt', 'en'];
let LANG = (() => { try { const l = localStorage.getItem('palco-lang'); return LANGS.includes(l) ? l : 'pt'; } catch { return 'pt'; } })();
const T = (pt, en) => (LANG === 'en' ? en : pt);

// ---------- Estado ----------

const state = { version: 4, pads: [], setlists: [], masterVolume: 1, padSizeIdx: 3, played: [], pulseLight: false, importConfirm: true, boostDb: 0 };

// Ganho extra à saída (⋯ → Definições), em dB. 0 = desligado: o som sai sem passar pelo limitador.
const BOOST_MAX = 6;
const PAD_GAIN_MAX = 6; // ganho máximo de cada pad (dB); soma-se ao ganho extra geral
// Tamanho dos pads: 7 níveis — 3 abaixo e 3 acima do padrão. Cada passo é sempre a mesma proporção
// (±26%, ou seja, 2^(1/3)): três passos para baixo dão metade, três para cima dão o dobro.
const PAD_SIZES = [-3, -2, -1, 0, 1, 2, 3].map((n) => 2 ** (n / 3));
const PAD_SIZE_NORMAL = 3;

const ui = {
  view: null,              // id da setlist aberta
  cursors: {},             // setlistId -> índice do próximo item
  current: null,           // { setlistId, itemId, padId } — item da setlist a tocar
  countdownEnd: null,      // performance.now() em que o auto-play arranca
  countdownItemId: null,   // item que vai arrancar sozinho
  autoTimer: null,
  editingPadId: null,
  editorCtx: null,         // { sid, itemId } do pad aberto no editor
  reorder: false,          // modo Editar
  dragging: false,         // a arrastar neste momento
  scrubbing: false,        // a mexer na timeline
  replaceTarget: null,
};

// ---------- Utilitários ----------

const $ = (sel, root = document) => root.querySelector(sel);
const uid = () => (crypto.randomUUID ? crypto.randomUUID()
  : Date.now().toString(36) + Math.random().toString(36).slice(2));
const clamp = (v, a, b) => Math.min(Math.max(v, a), b);
const padById = (id) => state.pads.find((p) => p.id === id);
const setlistById = (id) => state.setlists.find((s) => s.id === id);
const currentSetlist = () => setlistById(ui.view) || state.setlists[0];
const mb = (bytes) => (bytes / 1048576).toFixed(1) + ' MB';

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function fmt(sec) {
  if (!isFinite(sec) || sec < 0) sec = 0;
  const t = Math.floor(sec);
  const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), s = t % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
           : `${m}:${String(s).padStart(2, '0')}`;
}

let toastTimer = null;
function toast(msg, ms = 2600) {
  const t = $('#toast');
  t.textContent = msg;
  // sempre acima da barra de baixo (que no iPhone na vertical ocupa duas linhas)
  const bar = document.querySelector('.transport');
  if (bar) t.style.bottom = (bar.getBoundingClientRect().height + 12) + 'px';
  // Por cima de tudo, também das janelas abertas (Definições, editor…): camada superior do browser
  if (t.showPopover) { try { if (t.matches(':popover-open')) t.hidePopover(); t.showPopover(); } catch {} }
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), ms);
}

function hideToast() {
  clearTimeout(toastTimer);
  $('#toast').classList.remove('show');
}

// =====================================================================
// IndexedDB
// =====================================================================

let db = null;

function openDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open('palco', 1);
    req.onupgradeneeded = () => {
      const d = req.result;
      d.createObjectStore('blobs');   // fileId -> { type, data: ArrayBuffer, name }
      d.createObjectStore('kv');      // 'library' -> { pads, setlists, masterVolume }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function tx(store, mode, fn) {
  return new Promise((resolve, reject) => {
    const t = db.transaction(store, mode);
    const req = fn(t.objectStore(store));
    t.oncomplete = () => resolve(req ? req.result : undefined);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  });
}
const dbGet = (store, key) => tx(store, 'readonly', (s) => s.get(key));
const dbPut = (store, key, val) => tx(store, 'readwrite', (s) => s.put(val, key));
const dbDel = (store, key) => tx(store, 'readwrite', (s) => s.delete(key));
const dbClear = (store) => tx(store, 'readwrite', (s) => s.clear());

async function loadLibrary() {
  const data = await dbGet('kv', 'library');
  if (data) {
    state.pads = data.pads || [];
    state.setlists = data.setlists || [];
    state.masterVolume = data.masterVolume ?? 1;
    state.pulseLight = !!data.pulseLight;
    state.importConfirm = data.importConfirm ?? true;
    state.boostDb = clamp(Math.round(Number(data.boostDb) || 0), 0, BOOST_MAX);
    // versões anteriores guardavam "padSize" (0 = normal … 4 = dobro)
    state.padSizeIdx = data.padSizeIdx != null ? Number(data.padSizeIdx)
      : PAD_SIZE_NORMAL + (Number(data.padSize) || 0);
    // Até à versão 3 havia 8 tamanhos (…, 125%, 150%, 175%, 200%): passa para o mais próximo dos 7.
    if (!(data.version >= 4)) state.padSizeIdx = [0, 1, 2, 3, 4, 5, 5, 6][clamp(state.padSizeIdx, 0, 7)] ?? PAD_SIZE_NORMAL;
    state.padSizeIdx = clamp(state.padSizeIdx, 0, PAD_SIZES.length - 1);
    // Versão 1 usava 2 s de fade-out por omissão; passa para 5 s.
    if (!data.version || data.version < 2) {
      for (const p of state.pads) if (p.fadeOut === 2) p.fadeOut = DEFAULT_FADE;
    }
  }
  // As marcas "Played" valem só enquanto a app está aberta (sessionStorage).
  try { state.played = JSON.parse(sessionStorage.getItem('palco-played') || '[]'); } catch { state.played = []; }
  try { ui.view = localStorage.getItem('palco-view'); } catch {}
  normalize();
}

/**
 * Garante a estrutura: existe sempre pelo menos uma setlist ("Setlist 1"),
 * todos os pads estão em alguma setlist, e não há itens órfãos.
 */
function normalize() {
  for (const p of state.pads) {
    if (p.speed == null) p.speed = 1;
    if (p.pitch == null) p.pitch = 0;
    if (p.gainDb == null) p.gainDb = 0;
    if (p.autoPlay == null) p.autoPlay = false;
    if (p.autoGap == null) p.autoGap = DEFAULT_GAP; // intervalo padrão do auto-play
    if (p.xfadeTime == null) p.xfadeTime = DEFAULT_XFADE;
  }
  if (!state.setlists.length) state.setlists.push(makeSetlist('Setlist 1'));
  const padIds = new Set(state.pads.map((p) => p.id));
  for (const s of state.setlists) s.items = s.items.filter((i) => padIds.has(i.padId));
  const used = new Set(state.setlists.flatMap((s) => s.items.map((i) => i.padId)));
  for (const p of state.pads) {
    if (!used.has(p.id)) state.setlists[0].items.push({ id: uid(), padId: p.id });
  }
  if (!setlistById(ui.view)) ui.view = state.setlists[0].id;
  state.version = 4;
}

let saveTimer = null;
function save() {
  clearTimeout(saveTimer);
  try { sessionStorage.setItem('palco-played', JSON.stringify(state.played)); } catch {}
  saveTimer = setTimeout(() => {
    const data = JSON.parse(JSON.stringify(state));
    delete data.played; // não fica guardado em disco
    dbPut('kv', 'library', data).catch((e) => toast(T('Erro ao guardar: ', 'Could not save: ') + e.message));
  }, 250);
}

// =====================================================================
// Pads e músicas
// =====================================================================

const AUDIO_EXT = /\.(mp3|m4a|m4b|aac|wav|wave|aif|aiff|aifc|caf|flac|ogg|oga|opus|mp4)$/i;
const isAudioFile = (f) => (f.type && f.type.startsWith('audio/')) || AUDIO_EXT.test(f.name);

function guessType(name) {
  const ext = (name.split('.').pop() || '').toLowerCase();
  return ({
    mp3: 'audio/mpeg', m4a: 'audio/mp4', mp4: 'audio/mp4', aac: 'audio/aac', wav: 'audio/wav',
    wave: 'audio/wav', aif: 'audio/aiff', aiff: 'audio/aiff', caf: 'audio/x-caf',
    flac: 'audio/flac', ogg: 'audio/ogg', oga: 'audio/ogg', opus: 'audio/ogg',
  })[ext] || 'audio/mpeg';
}

function makePad(name, fileId, duration, sourceName = '', fileSize = 0) {
  return {
    id: uid(), name, fileId, duration, sourceName, fileSize,
    color: DEFAULT_COLOR,
    volume: 1, gainDb: 0, startTime: 0, loop: false, fadeIn: 0, fadeOut: DEFAULT_FADE,
    speed: 1, pitch: 0, autoPlay: false, autoGap: DEFAULT_GAP, crowdVolume: CROWD_DEFAULT, crossfade: false, xfadeTime: DEFAULT_XFADE,
  };
}

function makeSetlist(name) {
  return { id: uid(), name, items: [] };
}

/** Duração via metadados; se falhar, descodifica o ficheiro. */
function probeDuration(blob, arrayBuffer) {
  return new Promise((resolve) => {
    const el = new Audio();
    const url = URL.createObjectURL(blob);
    let done = false;
    const finish = async (d) => {
      if (done) return;
      done = true;
      URL.revokeObjectURL(url);
      if (isFinite(d) && d > 0) return resolve(d);
      try {
        const ctx = new OfflineAudioContext(1, 1, 44100);
        const buf = await ctx.decodeAudioData(arrayBuffer.slice(0));
        resolve(buf.duration);
      } catch { resolve(-1); } // não foi possível ler como áudio
    };
    el.preload = 'metadata';
    el.onloadedmetadata = () => finish(el.duration);
    el.onerror = () => finish(0);
    setTimeout(() => finish(0), 6000);
    el.src = url;
    el.load();
  });
}

// ---------- Painel de confirmação da importação (opção no ⋯) ----------

/** Ficheiros escolhidos (janela do iPad ou arrastados no Mac): com a opção ligada, confirmar primeiro. */
function startImport(files) {
  if (!files.length) return;
  if (state.importConfirm) openImportPanel(files);
  else importAudioFiles(files);
}

/** Duração pelos metadados do ficheiro (rápido; sem ler a música toda). null se não der. */
function quickDuration(file) {
  return new Promise((resolve) => {
    const el = new Audio();
    const url = URL.createObjectURL(file);
    let done = false;
    const finish = (d) => {
      if (done) return;
      done = true;
      el.removeAttribute('src');
      URL.revokeObjectURL(url);
      resolve(isFinite(d) && d > 0 ? d : null);
    };
    el.preload = 'metadata';
    el.onloadedmetadata = () => finish(el.duration);
    el.onerror = () => finish(null);
    setTimeout(() => finish(null), 5000);
    el.src = url;
  });
}

/**
 * Lista das músicas escolhidas, com o nome completo, antes de criar os pads. Todas vêm
 * selecionadas; tira-se a marca das que não se quer. "Importar" fica desativado sem nenhuma.
 * Avisa de casos especiais: já está nesta setlist (não entra outra vez), repetida na
 * seleção, ou não parece ser áudio. (Se já existir noutra setlist, usa o mesmo pad, sem aviso.)
 */
function openImportPanel(files) {
  const d = $('#import');
  const target = currentSetlist();
  if (!target) { importAudioFiles(files); return; }
  const seen = new Set();
  const rows = files.map((f, i) => {
    const key = `${f.name}|${f.size}`;
    const dup = seen.has(key);
    seen.add(key);
    const same = state.pads.find((p) => p.sourceName === f.name && p.fileSize === f.size);
    const inHere = !!(same && target.items.some((it) => it.padId === same.id));
    let note = '', disabled = false, checked = true;
    if (dup) { note = T('Repetida nesta seleção', 'Repeated in this selection'); disabled = true; checked = false; }
    else if (inHere) { note = T('Já está nesta setlist', 'Already in this setlist'); disabled = true; checked = false; }
    else if (!isAudioFile(f) && !(f.type || '').startsWith('audio/')) { note = T('Pode não ser um ficheiro de áudio', 'May not be an audio file'); checked = false; }
    return { f, i, note, disabled, checked, dur: null };
  });

  const fmtSize = (n) => (n >= 1048576 ? (n / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(n / 1024)) + ' KB');
  const summary = () => {
    const sel = rows.filter((r) => r.checked && !r.disabled);
    const secs = sel.reduce((s, r) => s + (r.dur || 0), 0);
    const pending = sel.some((r) => r.dur == null && !r.durFailed);
    const btn = d.querySelector('[data-imp="go"]');
    btn.disabled = sel.length === 0;
    btn.textContent = sel.length ? T(`Importar ${sel.length}`, `Import ${sel.length}`) : T('Importar', 'Import');
    const avail = rows.filter((r) => !r.disabled).length;
    d.querySelector('[data-imp-sum]').textContent =
      T(`${sel.length} de ${avail} selecionada${avail === 1 ? '' : 's'}`, `${sel.length} of ${avail} selected`) + (sel.length ? ` · ${fmtTotal(secs)}${pending ? '…' : ''}` : '');
    const all = d.querySelector('[data-imp="all"]');
    all.textContent = sel.length === avail && avail ? T('Nenhuma', 'None') : T('Todas', 'All');
    all.disabled = avail === 0;
  };

  d.innerHTML = `
    <form method="dialog">
      <div class="dlg-head">
        <div class="imp-title"><strong>${T('Importar músicas', 'Import songs')}</strong><small>${T('para', 'to')} “${esc(target.name)}”</small></div>
      </div>
      <div class="imp-bar">
        <span data-imp-sum></span>
        <button type="button" class="btn small" data-imp="all">${T('Nenhuma', 'None')}</button>
      </div>
      <div class="dlg-body imp-list">
        ${rows.map((r) => `
          <label class="imp-row ${r.disabled ? 'off' : ''}">
            <input type="checkbox" data-row="${r.i}" ${r.checked ? 'checked' : ''} ${r.disabled ? 'disabled' : ''}>
            <span class="imp-text">
              <span class="imp-name">${esc(r.f.name.replace(/\.[^.]+$/, '') || r.f.name)}</span>
              <span class="imp-meta"><span data-dur="${r.i}">…</span> · ${fmtSize(r.f.size)} · ${esc((r.f.name.match(/\.([^.]+)$/) || ['', '?'])[1].toUpperCase())}${r.note ? ` · <em>${esc(r.note)}</em>` : ''}</span>
            </span>
          </label>`).join('')}
      </div>
      <div class="imp-foot">
        <button type="button" class="btn" data-imp="cancel">${T('Cancelar', 'Cancel')}</button>
        <button type="button" class="btn primary-green" data-imp="go">${T('Importar', 'Import')}</button>
      </div>
    </form>`;

  let closed = false;
  const close = () => { closed = true; d.close(); };
  d.onchange = (e) => {
    const cb = e.target.closest('[data-row]');
    if (!cb) return;
    rows[Number(cb.dataset.row)].checked = cb.checked;
    summary();
  };
  d.onclick = (e) => {
    const b = e.target.closest('[data-imp]');
    if (!b) return;
    if (b.dataset.imp === 'cancel') { close(); return; }
    if (b.dataset.imp === 'all') {
      const sel = rows.filter((r) => r.checked && !r.disabled).length;
      const avail = rows.filter((r) => !r.disabled).length;
      const on = sel !== avail;
      rows.forEach((r) => { if (!r.disabled) r.checked = on; });
      d.querySelectorAll('[data-row]').forEach((cb) => { if (!cb.disabled) cb.checked = on; });
      summary();
      return;
    }
    if (b.dataset.imp === 'go') {
      const chosen = rows.filter((r) => r.checked && !r.disabled).map((r) => r.f);
      if (!chosen.length) return;
      close();
      importAudioFiles(chosen);
    }
  };
  d.oncancel = () => { closed = true; }; // Esc / gesto do sistema = cancelar
  summary();
  d.showModal();
  if (document.activeElement && document.activeElement.blur) document.activeElement.blur(); // sem botão "em foco" à partida

  // Durações (uma de cada vez, em segundo plano), para ajudar a distinguir versões parecidas
  (async () => {
    for (const r of rows) {
      if (closed) return;
      const dur = await quickDuration(r.f);
      r.dur = dur;
      if (dur == null) r.durFailed = true;
      const el = d.querySelector(`[data-dur="${r.i}"]`);
      if (el) el.textContent = dur != null ? fmt(dur) : T('duração ?', 'duration ?');
      if (!closed) summary();
    }
  })();
}

/** Cada música importada passa a ser um pad e entra na setlist aberta. */
async function importAudioFiles(fileList) {
  // Não filtrar à partida: no iPad alguns ficheiros chegam sem tipo. Tenta-se ler cada um como áudio.
  const files = [...fileList];
  if (!files.length) { toast(T('Nenhum ficheiro selecionado.', 'No file selected.')); return; }
  const target = currentSetlist();
  navigator.storage?.persist?.().catch(() => {});
  toast(T(`A importar ${files.length} ficheiro(s)…`, `Importing ${files.length} file(s)…`), 60000);
  let ok = 0, reused = 0, already = 0;
  const failed = [];
  for (const f of files) {
    // Música já importada (mesmo nome e tamanho)? Usa o pad que já existe.
    const same = state.pads.find((p) => p.sourceName === f.name && p.fileSize === f.size);
    if (same) {
      if (target.items.some((i) => i.padId === same.id)) { already++; continue; }
      target.items.push({ id: uid(), padId: same.id });
      reused++;
      continue;
    }
    try {
      const data = await f.arrayBuffer();
      if (!data.byteLength) throw new Error(T('ficheiro vazio', 'empty file'));
      const type = (f.type && f.type.startsWith('audio/')) ? f.type : guessType(f.name);
      const duration = await probeDuration(new Blob([data], { type }), data);
      if (duration < 0 && !isAudioFile(f)) throw new Error(T('não é áudio', 'not audio'));
      const fileId = uid();
      await dbPut('blobs', fileId, { type, data, name: f.name });
      const pad = makePad(f.name.replace(/\.[^.]+$/, '') || T('Música', 'Song'), fileId, Math.max(0, duration), f.name, f.size);
      state.pads.push(pad);
      target.items.push({ id: uid(), padId: pad.id });
      ok++;
    } catch (e) {
      failed.push(`${f.name || T('(sem nome)', '(no name)')} [${f.type || T('sem tipo', 'no type')}, ${(f.size / 1048576).toFixed(1)} MB: ${e.message || e.name}]`);
    }
  }
  save();
  render();
  const parts = [];
  if (ok) parts.push(T(`${ok} música(s) importada(s) para “${target.name}”.`, `${ok} song(s) imported to “${target.name}”.`));
  if (reused) parts.push(T(`${reused} já existia(m) noutra setlist: foi usado o mesmo pad.`, `${reused} already existed in another setlist: the same pad was used.`));
  if (already) parts.push(T(`${already} já estava(m) nesta setlist.`, `${already} already in this setlist.`));
  if (failed.length) parts.push(T('Falharam: ', 'Failed: ') + failed.join(', '));
  toast(parts.join(' ') || T('Nada importado.', 'Nothing imported.'), failed.length ? 12000 : 5000);
}

// ---------- Músicas em memória ----------
//
// Antes de tocar, cada música é descodificada inteira para a memória e toca a partir daí,
// dentro do motor de som — sem leituras do ficheiro a meio (que no iPad faziam o som engasgar).
// Ficam em memória só a que está a tocar e as 2 seguintes da setlist (~10 MB por minuto).
// Com velocidade diferente de 100%, a versão em memória já vem com a velocidade aplicada
// (calculada antes, com qualidade, em stretch-worker.js) — por isso a velocidade de um pad
// só se pode mudar com esse pad parado.

const bufCache = new Map();  // chave (ficheiro|velocidade) -> { p: Promise, buf: AudioBuffer|null }
const bufFailed = new Map(); // chave -> nº de falhas (não insistir em ficheiros que não descodificam)
let decodeChain = Promise.resolve();

const speedOf = (pad) => clamp(Math.round((Number(pad.speed) || 1) * 100) / 100, 0.5, 2);
const semisOf = (pad) => clamp(Math.round(Number(pad.pitch) || 0), -12, 12);
const bufKey = (fileId, speed, semis = 0) => `${fileId}|${speed.toFixed(2)}|${semis}`;
const needsFx = (speed, semis) => Math.abs(speed - 1) > 0.001 || semis !== 0;

function decodeData(ctx, data) {
  return new Promise((res, rej) => {
    try {
      const p = ctx.decodeAudioData(data, res, rej);
      if (p && typeof p.then === 'function') p.then(res, rej);
    } catch (e) { rej(e); }
  });
}

// Worker que muda a velocidade sem mudar o tom (criado só quando é preciso).
let stretchWorker = null, stretchSeq = 0;
const stretchJobs = new Map();
function stretchBuffer(ctx, buf, speed, semis, onProgress) {
  if (!stretchWorker) {
    stretchWorker = new Worker('stretch-worker.js');
    stretchWorker.onmessage = (e) => {
      const job = stretchJobs.get(e.data.id);
      if (!job) return;
      if (e.data.progress != null) { if (job.onProgress) job.onProgress(e.data.progress); return; }
      stretchJobs.delete(e.data.id);
      if (e.data.error) job.rej(new Error(e.data.error));
      else { audio.stretchEngine = e.data.engine; job.res(e.data.chans); }
    };
    stretchWorker.onerror = (e) => {
      for (const job of stretchJobs.values()) job.rej(new Error(T('falha a calcular velocidade/tom', 'speed/pitch processing failed')));
      stretchJobs.clear();
      stretchWorker = null;
      e.preventDefault?.();
    };
  }
  const chans = [];
  for (let c = 0; c < buf.numberOfChannels; c++) chans.push(buf.getChannelData(c).slice());
  const id = ++stretchSeq;
  return new Promise((res, rej) => {
    stretchJobs.set(id, { res, rej, onProgress });
    stretchWorker.postMessage({ id, chans, speed, semitones: semis, sampleRate: buf.sampleRate }, chans.map((c) => c.buffer));
  }).then((out) => {
    const nb = ctx.createBuffer(out.length, out[0].length, buf.sampleRate);
    out.forEach((c, i) => nb.copyToChannel(c, i));
    return nb;
  });
}

/** Música pronta em memória (ou null). Marca-a como usada recentemente. */
function readyBuffer(key) {
  const e = bufCache.get(key);
  if (!e || !e.buf) return null;
  bufCache.delete(key);
  bufCache.set(key, e);
  return e.buf;
}

/**
 * Prepara uma música em memória. Em segundo plano, uma de cada vez; com `urgent`
 * (vai tocar já) começa logo, sem esperar pelas outras.
 */
function prepareBuffer(fileId, speed, semis = 0, urgent = false, onProgress = null) {
  const key = bufKey(fileId, speed, semis);
  if (!audio.ctx || !fileId) return Promise.reject(new Error(T('motor de som desligado', 'audio engine off')));
  const have = bufCache.get(key);
  if (have) { if (onProgress) have.onProgress = onProgress; return have.p; }
  if (!urgent && (bufFailed.get(key) || 0) >= 2) return Promise.reject(new Error(T('não foi possível ler o áudio', 'could not read the audio')));
  const entry = { p: null, buf: null, onProgress };
  const job = async () => {
    if (bufCache.get(key) !== entry) throw new Error('cancelado');   // já não é preciso
    const ctx = audio.ctx;
    if (!ctx) throw new Error(T('motor de som desligado', 'audio engine off'));
    const rec = await dbGet('blobs', fileId);
    if (!rec) throw new Error(T('ficheiro de áudio em falta', 'audio file missing'));
    let buf = await decodeData(ctx, rec.data);
    if (needsFx(speed, semis)) {
      buf = await stretchBuffer(ctx, buf, speed, semis, (p) => { if (entry.onProgress) entry.onProgress(p); });
    }
    if (bufCache.get(key) === entry) {
      entry.buf = buf;
      bufFailed.delete(key);
    }
    return buf;
  };
  bufCache.set(key, entry); // antes de começar: o trabalho confirma que ainda é preciso
  if (urgent) entry.p = job();
  else entry.p = decodeChain = decodeChain.catch(() => {}).then(job);
  entry.p.then(() => pruneBufCache(upcomingKeys()), (err) => {
    if (bufCache.get(key) === entry) {
      bufCache.delete(key);
      if (audio.ctx && err.message !== 'cancelado') bufFailed.set(key, (bufFailed.get(key) || 0) + 1);
    }
  });
  return entry.p;
}

/** O próximo da setlist e o seguinte: { key, fileId, speed }. */
function upcoming() {
  const list = [];
  const sid = (ui.current && ui.current.setlistId) || ui.view;
  const s = setlistById(sid);
  if (!s) return list;
  for (let k = nextIndex(sid); k < s.items.length && list.length < 2; k++) {
    const p = padById(s.items[k].padId);
    if (!p) continue;
    const speed = speedOf(p), semis = semisOf(p), key = bufKey(p.fileId, speed, semis);
    if (!list.some((x) => x.key === key)) list.push({ key, fileId: p.fileId, speed, semis });
  }
  return list;
}
const upcomingKeys = () => new Set(upcoming().map((x) => x.key));

/** Liberta as músicas que já não são precisas (nunca a que está a tocar). */
function pruneBufCache(protect) {
  for (const v of audio.voices.values()) protect.add(v.key);
  for (const key of [...bufCache.keys()]) {
    if (bufCache.size <= BUFFER_CACHE_MAX) break;
    if (!protect.has(key)) bufCache.delete(key);
  }
}

function preloadUpcoming() {
  if (!audio.ctx) return;
  const list = upcoming();
  pruneBufCache(new Set(list.map((x) => x.key)));
  for (const x of list) prepareBuffer(x.fileId, x.speed, x.semis).catch(() => {});
}

let preloadTimer = 0;
function schedulePreload() {
  clearTimeout(preloadTimer);
  preloadTimer = setTimeout(preloadUpcoming, 400);
}
/** Apaga a cópia guardada se nenhum pad a usa e nada a está a tocar. */
function releaseFile(fileId) {
  if (state.pads.some((p) => p.fileId === fileId)) return false;
  if ([...audio.voices.values()].some((v) => v.fileId === fileId)) return false;
  for (const key of [...bufCache.keys()]) if (key.startsWith(fileId + '|')) bufCache.delete(key);
  dbDel('blobs', fileId).catch(() => {});
  return true;
}

const setlistsUsing = (padId) => state.setlists.filter((s) => s.items.some((i) => i.padId === padId));
const padsSharing = (pad) => state.pads.filter((p) => p.id !== pad.id && p.fileId === pad.fileId);

/** Apaga o pad de todo o lado (sem perguntar). Devolve true se a música também foi apagada. */
function deletePadNow(padId) {
  const pad = padById(padId);
  if (!pad) return false;
  const v = audio.voices.get(padId);
  if (v) hardStop(v);
  state.pads = state.pads.filter((p) => p.id !== padId);
  state.played = state.played.filter((id) => id !== padId);
  for (const s of state.setlists) {
    const before = s.items.findIndex((i) => i.padId === padId);
    s.items = s.items.filter((i) => i.padId !== padId);
    if (before >= 0 && ui.cursors[s.id] > before) ui.cursors[s.id]--;
  }
  if (ui.current?.padId === padId) ui.current = null;
  return releaseFile(pad.fileId);
}

/**
 * Remover um pad de uma setlist. Se não estiver em mais nenhuma setlist,
 * o pad é apagado (e a música, se nenhum outro pad a usar).
 */
async function removeItem(sid, itemId) {
  const s = setlistById(sid);
  const index = s ? s.items.findIndex((i) => i.id === itemId) : -1;
  if (index < 0) return false;
  const item = s.items[index];
  const pad = padById(item.padId);
  const elsewhere = state.setlists.some((x) => x.items.some((i) => i.padId === item.padId && i.id !== itemId));

  if (elsewhere || !pad) {
    s.items.splice(index, 1);
    if (ui.cursors[sid] > index) ui.cursors[sid]--;
    toast(T('Removido desta setlist (continua nas outras).', 'Removed from this setlist (still in the others).'));
  } else {
    const keepsMusic = padsSharing(pad).length > 0;
    const msg = T(`Remover “${pad.name}”?\n\nNão está em mais nenhuma setlist, por isso o pad é apagado`
      + (keepsMusic ? ' (a música continua guardada: é usada por outro pad).' : ' e a cópia da música também.'),
      `Remove “${pad.name}”?\n\nIt is not in any other setlist, so the pad will be deleted`
      + (keepsMusic ? ' (the song stays saved: another pad uses it).' : ', along with its copy of the song.'));
    if (!(await askConfirm(msg, T('Apagar', 'Delete'), true))) return false;
    const freed = deletePadNow(pad.id);
    toast(freed && pad.fileSize ? T(`Pad e música apagados (${mb(pad.fileSize)} libertados).`, `Pad and song deleted (${mb(pad.fileSize)} freed).`) : T('Pad apagado.', 'Pad deleted.'));
  }
  save();
  render();
  return true;
}

/** Apagar o pad de todas as setlists. */
async function deletePadEverywhere(padId) {
  const pad = padById(padId);
  if (!pad) return false;
  const used = setlistsUsing(padId);
  const keepsMusic = padsSharing(pad).length > 0;
  const msg = T(`Apagar “${pad.name}” de todas as setlists?\n\nEstá em: ${used.map((s) => s.name).join(', ')}.`
    + (keepsMusic ? '\nA música continua guardada (é usada por outro pad).' : '\nA cópia da música também será apagada.'),
    `Delete “${pad.name}” from all setlists?\n\nIt is in: ${used.map((s) => s.name).join(', ')}.`
    + (keepsMusic ? '\nThe song stays saved (another pad uses it).' : '\nIts copy of the song will also be deleted.'));
  if (!(await askConfirm(msg, T('Apagar', 'Delete'), true))) return false;
  const freed = deletePadNow(padId);
  toast(freed && pad.fileSize ? T(`Pad e música apagados (${mb(pad.fileSize)} libertados).`, `Pad and song deleted (${mb(pad.fileSize)} freed).`) : T('Pad apagado.', 'Pad deleted.'));
  save();
  render();
  return true;
}

/** Novo pad com as mesmas definições e a mesma música (sem cópia nova). */
function clonePad(padId) {
  const pad = padById(padId);
  if (!pad) return null;
  const copy = { ...pad, id: uid() };
  state.pads.push(copy);
  return copy;
}

/** Duplicar dentro da mesma setlist (logo a seguir ao original). */
function duplicateInSetlist(sid, itemId) {
  const s = setlistById(sid);
  const i = s ? s.items.findIndex((x) => x.id === itemId) : -1;
  if (i < 0) return null;
  const copy = clonePad(s.items[i].padId);
  const item = { id: uid(), padId: copy.id };
  s.items.splice(i + 1, 0, item);
  if (ui.cursors[sid] > i) ui.cursors[sid]++;
  save();
  render();
  return { pad: copy, item };
}

/** Duplicar para outra setlist: pad novo (definições independentes), mesma música. */
function duplicateToSetlist(padId, toSid) {
  const to = setlistById(toSid);
  const copy = clonePad(padId);
  if (!to || !copy) return;
  to.items.push({ id: uid(), padId: copy.id });
  save();
  render();
  toast(T(`Duplicado para “${to.name}” como “${copy.name}”.`, `Duplicated to “${to.name}” as “${copy.name}”.`));
}

/** Adicionar o mesmo pad a outra setlist (as alterações valem em todas). */
function addToSetlist(toSid, padId) {
  const to = setlistById(toSid);
  if (!to) return;
  if (to.items.some((i) => i.padId === padId)) { toast(T(`Já está em “${to.name}”.`, `Already in “${to.name}”.`)); return; }
  to.items.push({ id: uid(), padId });
  save();
  render();
  toast(T(`Adicionado a “${to.name}”.`, `Added to “${to.name}”.`));
}

/** Mover um item de uma setlist para outra. */
function moveItem(fromSid, itemId, toSid) {
  const from = setlistById(fromSid), to = setlistById(toSid);
  if (!from || !to) return;
  const i = from.items.findIndex((x) => x.id === itemId);
  if (i < 0) return;
  const [item] = from.items.splice(i, 1);
  to.items.push(item);
  if (ui.cursors[fromSid] > i) ui.cursors[fromSid]--;
  // Se o pad movido está a tocar, a música "passa" para a setlist de destino:
  // a animação do separador acompanha-a e o ▶ / auto-play continuam a partir dali.
  // Só quando o pad movido é o que está a tocar, a setlist de destino passa a ser a ativa.
  const v = currentVoice();
  const movedPlaying = v && v.padId === item.padId && (!ui.current || ui.current.itemId === item.id);
  if (movedPlaying) {
    v.sid = toSid;
    ui.current = { setlistId: toSid, itemId: item.id, padId: item.padId };
    ui.cursors[toSid] = to.items.length; // próximo = depois do pad movido (que ficou no fim)
    ui.view = toSid;
  }
  save();
  render();
  if (movedPlaying) $('#main').scrollTop = $('#main').scrollHeight;
  toast(T(`Movido para “${to.name}”.`, `Moved to “${to.name}”.`));
}

/** Mover um item uma posição para trás/frente dentro da setlist. */
function moveItemBy(sid, itemId, offset) {
  const s = setlistById(sid);
  const i = s ? s.items.findIndex((x) => x.id === itemId) : -1;
  const j = i + offset;
  if (i < 0 || j < 0 || j >= s.items.length) return;
  const nextId = s.items[nextIndex(sid)]?.id;
  [s.items[i], s.items[j]] = [s.items[j], s.items[i]];
  if (nextId) ui.cursors[sid] = s.items.findIndex((x) => x.id === nextId);
  save();
  render();
}

/**
 * Substituir a música de um pad, mantendo definições e setlists.
 * Se o pad estiver a tocar, continua com a música antiga até parar.
 */
async function replacePadAudio(padId, file) {
  const pad = padById(padId);
  if (!pad) return;
  if (audio.voices.has(padId)) { toast(T('Para substituir a música, primeiro pára este pad.', 'To replace the song, stop this pad first.')); return; }

  const oldFileId = pad.fileId;
  const oldBase = (pad.sourceName || '').replace(/\.[^.]+$/, '');
  try {
    const same = state.pads.find((p) => p.sourceName === file.name && p.fileSize === file.size);
    if (same && same.fileId === oldFileId) { toast(T('Esta já é a música do pad.', 'This is already the pad’s song.')); return; }
    if (same) {
      pad.fileId = same.fileId;
      pad.duration = same.duration;
    } else {
      toast(T('A importar…', 'Importing…'), 60000);
      const data = await file.arrayBuffer();
      const type = (file.type && file.type.startsWith('audio/')) ? file.type : guessType(file.name);
      const duration = await probeDuration(new Blob([data], { type }), data);
      if (duration < 0 && !isAudioFile(file)) { toast(T('O ficheiro escolhido não é de áudio.', 'The chosen file is not audio.')); return; }
      const fileId = uid();
      await dbPut('blobs', fileId, { type, data, name: file.name });
      pad.fileId = fileId;
      pad.duration = Math.max(0, duration);
    }
    if (!pad.name || pad.name === oldBase) pad.name = file.name.replace(/\.[^.]+$/, '');
    pad.sourceName = file.name;
    pad.fileSize = file.size;
    if (pad.startTime > Math.max(0, pad.duration - 0.5)) pad.startTime = 0;
    save();
    releaseFile(oldFileId);
    const playing = audio.voices.has(pad.id);
    toast(playing ? T('Música substituída. A que está a tocar continua; a nova entra no próximo arranque.', 'Song replaced. The one playing continues; the new one is used next time it starts.')
                  : T('Música substituída.', 'Song replaced.'), 4500);
    render();
    if (ui.editingPadId === pad.id) openEditor(pad.id, ui.editorCtx);
  } catch (e) {
    toast(T('Não foi possível substituir: ', 'Could not replace: ') + e.message, 4000);
  }
}

/** Apaga cópias de áudio que já nenhum pad usa (limpeza ao arrancar). */
async function cleanupOrphans() {
  const keys = await tx('blobs', 'readonly', (s) => s.getAllKeys());
  const used = new Set(state.pads.map((p) => p.fileId));
  for (const k of keys || []) if (!used.has(k)) await dbDel('blobs', k);
}

// =====================================================================
// Motor de áudio (tudo em memória)
// =====================================================================

const audio = {
  ctx: null,
  master: null,
  pool: [],               // saídas: { input, source, pitch, routedPitch, gain, voice }
  voices: new Map(),      // padId -> voice (no máximo uma)
  unlocked: false,
  pitchStatus: 'por iniciar', // 'ativo' | 'indisponível: …'
  diag: { interrupted: 0, plays: 0, waited: 0 }, // contagem (ver ⋯)
};

/**
 * Tem de correr dentro de um gesto do utilizador (toque, clique, tecla):
 * o iPad só deixa o motor de som arrancar depois disso.
 */
function unlockAudio(e) {
  if (e && e.type === 'keydown' && e.key === 'Escape') return; // Esc não conta como gesto
  if (navigator.userActivation && !navigator.userActivation.isActive) return;
  // Depois de a app ter ido para segundo plano (ou se o motor de som não está a correr),
  // reconstrói-se o motor no primeiro toque em que nada está a tocar — no iPad, o motor
  // antigo pode ficar "mudo" (o tempo avança mas não sai som).
  if (audio.unlocked && !currentVoice() &&
      (audio.needsRebuild || (audio.ctx && audio.ctx.state !== 'running'))) {
    teardownAudio();
  }
  if (audio.unlocked) {
    if (audio.ctx && audio.ctx.state !== 'running') audio.ctx.resume().catch(() => {});
    return;
  }
  audio.unlocked = true;
  // 'playback': o som sai mesmo com o iPad/iPhone em modo silencioso
  try { if (navigator.audioSession) navigator.audioSession.type = 'playback'; } catch {}

  const Ctx = window.AudioContext || window.webkitAudioContext;
  // 'playback': buffers maiores — mais resistente a falhas do que o modo interativo (por omissão).
  try { audio.ctx = new Ctx({ latencyHint: 'playback' }); } catch { audio.ctx = new Ctx(); }
  audio.master = audio.ctx.createGain();
  audio.master.gain.value = state.masterVolume;
  // Medidor do som que sai (para a luz ao ritmo da música): não altera o som.
  audio.analyser = audio.ctx.createAnalyser();
  audio.analyser.fftSize = 1024;
  audio.master.connect(audio.analyser);
  buildBoost(audio.analyser);
  audio.ctx.onstatechange = () => {
    if (!audio.ctx) return;
    if (audio.ctx.state !== 'running') audio.diag.interrupted++;
    const v = currentVoice();
    if (audio.ctx.state !== 'running' && v && !v.paused) {
      toast(T('O áudio foi interrompido pelo sistema. Toca em ▶ para continuar.', 'Audio was interrupted by the system. Tap ▶ to continue.'), 6000);
    }
  };
  // Desbloqueio no iOS: um instante de silêncio tocado dentro do gesto.
  try {
    const b = audio.ctx.createBuffer(1, 1, audio.ctx.sampleRate);
    const s = audio.ctx.createBufferSource();
    s.buffer = b;
    s.connect(audio.ctx.destination);
    s.start(0);
  } catch {}

  for (let i = 0; i < POOL_SIZE; i++) {
    // fonte (nova a cada arranque) → entrada → equalizador do modo Público → volume do pad → geral.
    // O equalizador são 2 filtros nativos do iPad (leves e estáveis); fora do modo Público estão
    // a 0 dB, ou seja, não mexem no som.
    const input = audio.ctx.createGain();
    const shelfMid = audio.ctx.createBiquadFilter();   // tudo acima de ~250 Hz (médios e agudos)
    shelfMid.type = 'highshelf'; shelfMid.frequency.value = 250; shelfMid.gain.value = 0;
    const shelfHi = audio.ctx.createBiquadFilter();    // um pouco mais nos agudos (pratos, brilho)
    shelfHi.type = 'highshelf'; shelfHi.frequency.value = 6000; shelfHi.gain.value = 0;
    const gain = audio.ctx.createGain();
    gain.gain.value = 0;
    input.connect(shelfMid);
    shelfMid.connect(shelfHi);
    shelfHi.connect(gain);
    gain.connect(audio.master);
    audio.pool.push({ input, shelfMid, shelfHi, source: shelfHi, pitch: null, routedPitch: false, gain, voice: null });
  }
  audio.ctx.resume().catch(() => {});
  requestWakeLock();
  schedulePreload();
}

/**
 * Ganho extra: dois caminhos entre o volume geral e a saída.
 *  - direto (ganho extra desligado): o som sai exatamente como antes;
 *  - com ganho: ganho → limitador → proteção final. O limitador segura os picos perto do máximo
 *    e a proteção arredonda o que lhe escapar (ataques muito rápidos), para nunca cortar a direito.
 */
function buildBoost(from) {
  const ctx = audio.ctx;
  const dry = ctx.createGain();
  const wet = ctx.createGain();
  const pre = ctx.createGain();
  const lim = ctx.createDynamicsCompressor();
  const LIMIT = -1, RATIO = 20;
  lim.threshold.value = LIMIT; lim.knee.value = 0; lim.ratio.value = RATIO;
  lim.attack.value = 0.002; lim.release.value = 0.15;
  // O compressor do browser soma sozinho um ganho de compensação (norma Web Audio: 60% da redução
  // a 0 dB); desconta-se aqui, para +N dB serem mesmo N dB. O /2 é a escala da curva abaixo.
  const makeupDb = -0.6 * LIMIT * (1 - 1 / RATIO);
  const post = ctx.createGain();
  post.gain.value = 10 ** (-makeupDb / 20) / 2;
  const clip = ctx.createWaveShaper();
  const N = 4097, K = 0.9, curve = new Float32Array(N); // igual até 0,9; daí para cima arredonda até 1
  for (let i = 0; i < N; i++) {
    const x = (i / (N - 1) * 2 - 1) * 2, a = Math.abs(x);
    curve[i] = a <= K ? x : Math.sign(x) * (K + (1 - K) * Math.tanh((a - K) / (1 - K)));
  }
  clip.curve = curve;
  from.connect(dry); dry.connect(ctx.destination);
  from.connect(pre); pre.connect(lim); lim.connect(post); post.connect(clip); clip.connect(wet); wet.connect(ctx.destination);
  const on = state.boostDb > 0;
  dry.gain.value = on ? 0 : 1;
  wet.gain.value = on ? 1 : 0;
  pre.gain.value = 10 ** (state.boostDb / 20);
  audio.boost = { dry, wet, pre, on };
}

/**
 * Escolhe o caminho da saída: pelo limitador se houver ganho geral ou se algum pad ativo tiver
 * ganho próprio; senão, direto. Num arranque sem outra música a tocar a troca é imediata (secs = 0).
 */
function routeBoost(secs) {
  const b = audio.boost;
  if (!b || !audio.ctx) return;
  const on = state.boostDb > 0 || [...audio.voices.keys()].some((id) => padGainDb(padById(id)) > 0);
  if (on === b.on) return;
  b.on = on;
  rampBoost(b.dry.gain, on ? 0 : 1, secs);
  rampBoost(b.wet.gain, on ? 1 : 0, secs);
}

function rampBoost(p, value, secs) {
  const t = audio.ctx.currentTime;
  try {
    p.cancelScheduledValues(0);
    p.setValueAtTime(secs > 0 ? p.value : value, t);
    if (secs > 0) p.linearRampToValueAtTime(value, t + secs);
  } catch { p.value = value; }
}

/** Muda o ganho extra (também com música a tocar: transição curta, sem estalos). */
function setBoost(db) {
  db = clamp(Math.round(Number(db) || 0), 0, BOOST_MAX);
  state.boostDb = db;
  save();
  const b = audio.boost;
  if (!b || !audio.ctx) return;
  rampBoost(b.pre.gain, 10 ** (db / 20), 0.1);
  routeBoost(0.1);
}

function acquireSlot(avoid = null) {
  let slot = audio.pool.find((s) => !s.voice && s !== avoid) || audio.pool.find((s) => !s.voice);
  if (!slot) {
    slot = audio.pool.reduce((a, b) => (a.voice.startedAt <= b.voice.startedAt ? a : b));
    hardStop(slot.voice);
  }
  return slot;
}

/**
 * Volume imediato, à prova de erros. No Safari (iPad/Mac), mudar o volume enquanto
 * ainda existe uma curva de fade agendada dá erro ("overlaps") — por isso apagam-se
 * TODAS as automações (cancelScheduledValues(0)) e qualquer erro é absorvido.
 */
function setGain(param, value) {
  try {
    param.cancelScheduledValues(0);
    param.setValueAtTime(value, audio.ctx.currentTime);
  } catch {
    try { param.value = value; } catch { /* ignorar */ }
  }
}

/** Rampa de volume com curva quadrática (soa mais natural do que linear). */
function ramp(param, target, duration) {
  const now = audio.ctx.currentTime;
  const from = param.value;
  if (duration <= 0.01) { setGain(param, target); return; }
  const n = 64;
  const curve = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const t = i / (n - 1);
    const s = target > from ? t * t : 1 - (1 - t) * (1 - t);
    curve[i] = from + (target - from) * s;
  }
  try {
    param.cancelScheduledValues(0);
    param.setValueCurveAtTime(curve, now, duration);
  } catch {
    try {
      param.cancelScheduledValues(0);
      param.setValueAtTime(from, now);
      param.linearRampToValueAtTime(target, now + duration);
    } catch {
      setGain(param, target);
    }
  }
}

/** Rampa linear curta (entradas/saídas rápidas, sem estalidos). */
function quickRamp(param, target, secs) {
  try {
    const t = audio.ctx.currentTime;
    param.cancelScheduledValues(0);
    param.setValueAtTime(param.value, t);
    param.linearRampToValueAtTime(target, t + secs);
  } catch { setGain(param, target); }
}

/**
 * Desliga por completo o motor de som para ser criado de novo no próximo gesto.
 * As músicas preparadas em memória mantêm-se.
 */
function teardownAudio() {
  for (const slot of audio.pool) {
    if (slot.voice) stopSource(slot.voice);
    try { slot.input.disconnect(); slot.gain.disconnect(); } catch {}
    try { slot.pitch && slot.pitch.disconnect(); } catch {}
  }
  try { audio.ctx && audio.ctx.close(); } catch {}
  audio.ctx = null;
  audio.master = null;
  audio.boost = null;
  audio.pool = [];
  audio.unlocked = false;
  audio.needsRebuild = false;
  audio.pitchStatus = 'por iniciar';
  audio.diag.rebuilds = (audio.diag.rebuilds || 0) + 1;
}

/**
 * Tom: carrega o pitch shifter (pitch-worklet.js; se falhar, a mesma lógica via blob).
 * Só entra no caminho do som quando o tom do pad é diferente de 0 (ver routeSlot).
 */
async function setupPitch() {
  try {
    const ctx = audio.ctx;
    if (!ctx.audioWorklet) throw new Error('AudioWorklet não suportado');
    try {
      await audio.ctx.audioWorklet.addModule('pitch-worklet.js');
    } catch {
      const code = await (await fetch('pitch-worklet.js')).text();
      await audio.ctx.audioWorklet.addModule(URL.createObjectURL(new Blob([code], { type: 'application/javascript' })));
    }
    if (audio.ctx !== ctx) return; // o motor foi reconstruído entretanto
    for (const slot of audio.pool) {
      slot.pitch = new AudioWorkletNode(audio.ctx, 'pitch-shifter',
        { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [2] });
      slot.routedPitch = false;
    }
    audio.pitchStatus = 'ativo';
    for (const v of audio.voices.values()) applyPitch(v, padById(v.padId));
  } catch (err) {
    audio.pitchStatus = 'indisponível: ' + (err && err.message ? err.message : err);
    console.warn('Tom indisponível:', err);
  }
}

/**
 * Caminho do som: direto (música → volume) ou pelo processador de tom.
 * Com o tom a 0 o som vai direto — o processador nem corre, o que poupa o iPad.
 */
function routeSlot(slot, usePitch) {
  usePitch = !!(usePitch && slot.pitch);
  if (slot.routedPitch === usePitch) return;
  try {
    slot.source.disconnect();
    if (slot.pitch) slot.pitch.disconnect();
    if (usePitch) {
      slot.source.connect(slot.pitch);
      slot.pitch.connect(slot.gain);
    } else {
      slot.source.connect(slot.gain);
    }
    slot.routedPitch = usePitch;
  } catch (e) {
    console.warn('routeSlot', e);
  }
}

/** Tom: vem já aplicado na versão em memória (calculada antes de tocar) — aqui só se garante o caminho direto. */
function applyPitch(v) {
  if (v && v.slot) routeSlot(v.slot, false);
}

/**
 * Tocar um pad. opts.from = posição de arranque (retomar depois de pausa);
 * opts.quickIn = entrada suave curta; opts.avoidSlot = usar outra saída.
 * Se a música ainda não estiver em memória, é preparada primeiro (o pad mostra
 * "A preparar…") e arranca assim que estiver pronta.
 */
async function playPad(pad, sid = null, opts = {}) {
  unlockAudio();
  // Só um pad de cada vez: o que estiver a tocar (ou em fade) termina já — exceto num
  // cross-fade, em que a música atual continua até a nova estar pronta e depois sai suavemente.
  const xf = opts.crossfade > 0 ? opts.crossfade : 0;
  const outgoing = [];
  for (const v of [...audio.voices.values()]) {
    if (xf && v.padId !== pad.id && v.src && !v.paused && !v.preparing && !v.xfadeOut) outgoing.push(v);
    else hardStop(v);
  }
  if (!audio.ctx) { toast(T('Toca outra vez para ativar o som.', 'Tap again to turn on sound.')); return; }

  const speed = speedOf(pad);
  const semis = semisOf(pad);
  const key = bufKey(pad.fileId, speed, semis);
  const slot = acquireSlot(opts.avoidSlot || null);
  const voice = {
    padId: pad.id, fileId: pad.fileId, key, slot,
    buffer: null, rate: speed, src: null, t0: 0, off0: 0,
    loop: pad.loop,
    startTime: Math.max(0, pad.startTime || 0),   // ponto de início / de repetição (tempo da música)
    seekTo: opts.from != null ? Math.max(0, opts.from) : Math.max(0, pad.startTime || 0),
    preparing: true,
    stopping: false,
    paused: false,
    started: false,
    stopTimer: null,
    fadeUntil: 0,
    startedAt: performance.now(),
    sid,                       // setlist de onde foi tocado (destaque no separador)
    crowd: !!opts.crowd,       // modo Público (mantém-se ao retomar depois de uma pausa)
  };
  slot.voice = voice;
  audio.voices.set(pad.id, voice);
  const stillCurrent = () => audio.voices.get(pad.id) === voice;

  let buf = readyBuffer(key);
  if (!buf) {
    audio.diag.waited++;
    render();
    const fx = [speed !== 1 ? `${Math.round(speed * 100)}%` : '', semis ? `${T('tom', 'pitch')} ${semis > 0 ? '+' : ''}${semis}` : ''].filter(Boolean).join(', ');
    const msg = (fx ? T(`A preparar “${pad.name}” (${fx})…`, `Preparing “${pad.name}” (${fx})…`) : T(`A preparar “${pad.name}”…`, `Preparing “${pad.name}”…`));
    const tm = setTimeout(() => { if (stillCurrent()) toast(msg, 60000); }, 250);
    // Percentagem no próprio pad enquanto a velocidade/tom são calculados
    const onProgress = (p) => {
      if (!stillCurrent()) return;
      voice.prepPct = Math.round(p * 100);
      const tag = document.querySelector(`#main .pad[data-pad="${pad.id}"] [data-prep]`);
      if (tag) tag.textContent = T(`A preparar ${voice.prepPct}%`, `Preparing ${voice.prepPct}%`);
    };
    try {
      buf = await prepareBuffer(pad.fileId, speed, semis, true, onProgress);
    } catch (e) {
      clearTimeout(tm);
      if (stillCurrent()) {
        hardStop(voice);
        toast(T(`Não foi possível tocar “${pad.name}”: ${e.message}`, `Could not play “${pad.name}”: ${e.message}`), 4000);
      }
      return; // num cross-fade, a música que estava a tocar continua
    }
    clearTimeout(tm);
    if (!stillCurrent()) return;
    hideToast();
  }

  voice.buffer = buf;
  voice.preparing = false;
  startPulse();
  audio.diag.plays++;
  const origDur = buf.duration * speed;
  if (speed === 1 && Math.abs((pad.duration || 0) - origDur) > 0.02) { pad.duration = origDur; save(); }
  voice.startTime = Math.min(voice.startTime, Math.max(0, origDur - 0.1));
  // Cross-fade: salta o silêncio do início da música nova
  if (xf && opts.from == null) voice.seekTo = Math.max(voice.seekTo, audibleBounds(buf).start * speed - 0.05);
  if (voice.seekTo >= origDur - 0.05) voice.seekTo = voice.loop ? voice.startTime : Math.max(0, origDur - 0.05);
  const xfLive = xf ? outgoing.filter((o) => audio.voices.get(o.padId) === o && o.src && !o.paused) : [];
  try {
    if (audio.ctx.state !== 'running') audio.ctx.resume().catch(() => {});
    applyPitch(voice, pad);
    applyCrowdEq(voice, pad, 0);       // saída reutilizada: equalizador normal (ou Público, ao retomar)
    const g = slot.gain.gain;
    setGain(g, 0);
    routeBoost(xfLive.length ? 0.1 : 0);
    startSource(voice, voice.seekTo);
    voice.started = true;
    if (xfLive.length) {
      // Cross-fade de potência constante: a nova entra com seno, a anterior sai com cosseno
      equalPower(g, 0, targetVolume(voice, pad), xf, 'in');
      voice.fadeUntil = audio.ctx.currentTime + xf;
      for (const o of xfLive) xfadeOut(o, xf);
    } else if (opts.quickIn) {
      quickRamp(g, targetVolume(voice, pad), 0.08);
    } else if (pad.fadeIn > 0) {
      ramp(g, targetVolume(voice, pad), pad.fadeIn);
      voice.fadeUntil = audio.ctx.currentTime + pad.fadeIn;
    } else {
      setGain(g, targetVolume(voice, pad));
    }
  } catch (e) {
    if (stillCurrent()) hardStop(voice);
    toast(T(`Não foi possível tocar “${pad.name}”: ${e.message}`, `Could not play “${pad.name}”: ${e.message}`), 4000);
  }
  render();
}

/**
 * Curva de potência constante: entrada = sen(t·π/2), saída = cos(t·π/2). A meio do
 * cross-fade cada música está a ~71% — a soma das duas mantém a mesma energia (sem "buraco").
 */
function equalPower(param, from, to, secs, dir) {
  const n = 128;
  const curve = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const t = i / (n - 1);
    const k = dir === 'in' ? Math.sin(t * Math.PI / 2) : Math.cos(t * Math.PI / 2);
    curve[i] = dir === 'in' ? from + (to - from) * k : to + (from - to) * k;
  }
  try {
    param.cancelScheduledValues(0);
    param.setValueCurveAtTime(curve, audio.ctx.currentTime, Math.max(0.05, secs));
  } catch { ramp(param, to, secs); }
}

/** A música que sai num cross-fade: desce em potência constante e termina no fim. */
function xfadeOut(v, secs) {
  clearTimeout(v.stopTimer);
  v.stopping = true;
  v.xfadeOut = true;
  const g = v.slot.gain.gain;
  equalPower(g, g.value, 0, secs, 'out');
  v.stopTimer = setTimeout(() => { hardStop(v); }, secs * 1000 + 120);
}

/**
 * Onde a música "soa" de facto (sem o silêncio do início e do fim), em segundos da versão
 * em memória. Calculado uma vez por música (~-50 dB de limiar).
 */
const boundsCache = new WeakMap();
function audibleBounds(buf) {
  let b = boundsCache.get(buf);
  if (b) return b;
  const TH = 0.003, step = 16, n = buf.length;
  const chs = [];
  for (let c = 0; c < buf.numberOfChannels; c++) chs.push(buf.getChannelData(c));
  const loud = (i) => chs.some((ch) => Math.abs(ch[i]) > TH);
  let s = 0, e = n - 1;
  while (s < n && !loud(s)) s += step;
  while (e > s && !loud(e)) e -= step;
  b = { start: Math.min(s, n) / buf.sampleRate, end: Math.max(e, 0) / buf.sampleRate };
  if (b.end <= b.start) b = { start: 0, end: buf.duration };
  boundsCache.set(buf, b);
  return b;
}

/** Cross-fade a usar quando um pad entra: o dele, se tiver a opção ligada; senão o padrão. */
const xfadeSecsOf = (pad) => clamp(Number(pad && pad.xfadeTime) || DEFAULT_XFADE, 0.5, 20);

/**
 * Botão ⤨ da barra de baixo: cross-fade já para o próximo da setlist.
 */
function crossfadeNow() {
  const v = currentVoice();
  if (!v || v.preparing || v.xfadeOut) { go(ui.view); return; }
  const sid = (ui.current && ui.current.setlistId) || v.sid || ui.view;
  const s = setlistById(sid);
  const idx = nextIndex(sid);
  const item = s && s.items[idx];
  const pad = item && padById(item.padId);
  if (!pad) { toast(T('Não há próxima música nesta setlist.', 'There is no next song in this setlist.')); return; }
  if (v.paused) { playItem(sid, idx); return; }
  playItem(sid, idx, { crossfade: xfadeSecsOf(pad) });
}

/**
 * Auto-play com cross-fade: o pad seguinte entra antes do fim da música atual (o fim real,
 * sem o silêncio final), com a duração de cross-fade dele. Verificado 4×/s.
 */
function checkAutoXfade() {
  const v = currentVoice();
  if (!v || v.paused || v.stopping || v.preparing || v.loop || v.autoXf || !v.buffer || !audio.ctx) return;
  const cur = ui.current;
  if (!cur || cur.padId !== v.padId) return;
  const s = setlistById(cur.setlistId);
  const idx = nextIndex(cur.setlistId);
  const item = s && s.items[idx];
  const next = item && padById(item.padId);
  if (!next || !next.autoPlay || !next.crossfade) return;
  const xf = xfadeSecsOf(next);
  const end = audibleBounds(v.buffer).end * v.rate;
  const remaining = (end - voicePos(v)) / voiceRate(v);
  if (remaining <= xf + 0.05) {
    v.autoXf = true;
    playItem(cur.setlistId, idx, { crossfade: clamp(remaining, 0.3, xf) });
  }
}

/** Arranca a música em memória na posição `from` (em segundos da música original). */
function startSource(v, from) {
  stopSource(v);
  const ctx = audio.ctx;
  const dur = v.buffer.duration;
  const src = ctx.createBufferSource();
  src.buffer = v.buffer;
  if (v.loop) {
    src.loop = true;
    src.loopStart = v.startTime / v.rate;
    src.loopEnd = dur;
  }
  src.connect(v.slot.input);
  src.onended = () => {
    if (v.src !== src) return;
    v.off0 = dur;
    concertTick(v);
    v.src = null;
    onEnded(v);
  };
  const at = clamp(from / v.rate, 0, Math.max(0, dur - 0.01));
  src.start(0, at);
  v.src = src;
  v.t0 = ctx.currentTime;
  v.off0 = at;
  concertTick();
}

function stopSource(v) {
  const src = v.src;
  if (!src) return;
  v.off0 = bufPos(v);
  concertTick(v);          // soma o que tocou até aqui
  v.src = null;
  concertTick();
  src.onended = null;
  try { src.stop(); } catch {}
  try { src.disconnect(); } catch {}
}

/** Posição na versão em memória (com loop, dá a volta ao ponto de início). */
function bufPos(v) {
  if (!v.buffer) return (v.seekTo || 0) / v.rate;
  const dur = v.buffer.duration;
  if (!v.src || !audio.ctx) return Math.min(v.off0 || 0, dur);
  let p = v.off0 + Math.max(0, audio.ctx.currentTime - v.t0);
  const ls = v.startTime / v.rate;
  if (v.loop && p >= dur) p = ls + ((p - ls) % Math.max(0.05, dur - ls));
  return Math.min(p, dur);
}

/** Mudar a posição (barra de tempo), em segundos da música original. */
function seekVoice(v, target) {
  if (v.paused || v.preparing) { v.pausedAt = target; v.seekTo = target; return; }
  const pad = padById(v.padId);
  const g = v.slot.gain.gain;
  if (v.stopping || audio.ctx.currentTime < v.fadeUntil) { startSource(v, target); return; }
  // Baixa o volume 25 ms, salta, e volta a subir em 60 ms (sem estalido).
  quickRamp(g, 0, 0.025);
  stopSource(v);
  v.off0 = target / v.rate; // a posição mostrada salta já
  setTimeout(() => {
    if (audio.voices.get(v.padId) !== v || v.paused) return;
    startSource(v, target);
    if (!v.stopping) quickRamp(g, targetVolume(v, pad), 0.06);
  }, 30);
}

/** Sem som a sair? (a preparar, em pausa ou já no fim) */
const engineIdle = (v) => !v.src;

/** Velocidade a que o pad está a tocar. */
const voiceRate = (v) => (v && v.rate) || 1;

function onEnded(voice) {
  if (audio.voices.get(voice.padId) !== voice || voice.stopping) return;
  if (voice.loop) { startSource(voice, voice.startTime); return; }
  hardStop(voice, { drain: true }); // deixar sair o fim da música antes de cortar o volume
  padFinished(voice.padId);
}

/**
 * Fade-out. Se já estiver em fade e `escalate`, corta de imediato.
 * Terminar uma música com fade-out conta como "a música acabou": se o pad
 * seguinte da setlist tiver auto-play, arranca a seguir.
 */
function stopPad(padId, fade, escalate = true) {
  const v = audio.voices.get(padId);
  if (!v) return;
  if (v.stopping) { if (escalate) endByFade(v); return; }
  if (v.paused && fade > 0.01) {
    // Em pausa: retoma no ponto onde parou e faz o fade-out a partir daí.
    resumeVoice(v).then(() => sleepMs(100)).then(() => {
      const nv = audio.voices.get(padId);
      if (nv && !nv.paused && !nv.stopping) stopPad(padId, fade, false);
    });
    return;
  }
  if (!audio.ctx || fade <= 0.01 || engineIdle(v)) { endByFade(v); return; }
  v.stopping = true;
  const g = v.slot.gain.gain;
  v.fadeFrom = g.value;                    // volume antes do fade (para poder reverter)
  v.fadeStart = audio.ctx.currentTime;
  v.fadeDur = fade;
  ramp(g, 0, fade);
  v.stopTimer = setTimeout(() => endByFade(v), fade * 1000 + 150);
  render();
}

/**
 * Reverter um fade-out em curso (toque sem querer no pad): o volume volta a subir,
 * suavemente, até ao que estava antes do fade, e a música continua.
 */
function revertFade(v) {
  if (!v || v.xfadeOut || !v.stopping || !audio.ctx || audio.voices.get(v.padId) !== v) return;
  clearTimeout(v.stopTimer);
  v.stopTimer = null;
  v.stopping = false;
  const pad = padById(v.padId);
  const target = v.fadeFrom != null ? v.fadeFrom : targetVolume(v, pad);
  // Volume neste instante, calculado pela mesma curva do fade (não depende do browser).
  const t = clamp((audio.ctx.currentTime - v.fadeStart) / (v.fadeDur || 1), 0, 1);
  const now = target * (1 - t) * (1 - t);
  // Sobe ao mesmo ritmo a que desceu (entre 0,3 s e 2 s).
  const back = clamp(audio.ctx.currentTime - v.fadeStart, 0.3, 2);
  const g = v.slot.gain.gain;
  setGain(g, now);
  ramp(g, target, back);
  v.fadeUntil = audio.ctx.currentTime + back;
  render();
}

function endByFade(v) {
  const wasCurrent = audio.voices.get(v.padId) === v;
  try { hardStop(v); } catch (e) { console.warn(e); }
  if (wasCurrent) padFinished(v.padId);
}

/**
 * Tempo que o som ainda demora a sair depois de entregue (a "fila" do motor de som).
 * No fim natural de uma música, só se corta o volume depois disto.
 */
function drainMs() {
  const c = audio.ctx;
  const lat = c ? (c.outputLatency || 0) + (c.baseLatency || 0) : 0;
  return Math.min(1500, Math.round(lat * 1000) + 600);
}

function hardStop(v, opts = {}) {
  clearTimeout(v.stopTimer);
  clearTimeout(v.pauseTimer);
  if (audio.voices.get(v.padId) === v) audio.voices.delete(v.padId);
  const { gain } = v.slot;
  stopSource(v);
  const release = () => {
    // Se a saída já foi entregue a outra música entretanto, não se lhe toca.
    if ((v.slot.voice === v || !v.slot.voice) && audio.ctx) setGain(gain.gain, 0);
    if (v.slot.voice === v) v.slot.voice = null;
  };
  if (opts.drain && audio.ctx) setTimeout(release, drainMs()); // o fim da música sai inteiro
  else release();
  if (v.started && !state.played.includes(v.padId)) { state.played.push(v.padId); save(); }
  if (v.fileId) releaseFile(v.fileId); // música substituída enquanto tocava? apaga-a agora
  render();
}

/** A música "atual": a mais recente que não está a sair num cross-fade. */
const currentVoice = () => {
  const vs = [...audio.voices.values()];
  return vs.filter((v) => !v.xfadeOut).sort((x, y) => y.startedAt - x.startedAt)[0] || vs[0] || null;
};

/** Volume do modo Público deste pad (fração do volume normal). */
const crowdLevel = (pad) => clamp(pad && pad.crowdVolume != null ? Number(pad.crowdVolume) : CROWD_DEFAULT, 0, 1);

/**
 * Modo Público "abrir espaço": em vez de baixar tudo por igual, os graves (bombo, baixo)
 * ficam quase intactos — o ritmo e a energia continuam — e os médios e agudos (coros,
 * guitarras, teclados, pratos) descem, deixando espaço para as vozes do público.
 * A barra "Público" do editor diz quanto descem os médios (25% ≈ −12 dB).
 */
function crowdEq(pad) {
  const c = Math.max(0.03, crowdLevel(pad));
  const mid = 20 * Math.log10(c);            // dB acima de ~250 Hz
  return { mid, hi: mid * 0.25, level: 1 - (1 - c) * 0.3 }; // agudos ainda um pouco mais; graves ~−2 dB
}

/** Volume que o pad deve ter agora (normal, ou com o modo Público). */
const dbText = (db) => (db > 0 ? '+' : '') + db + ' dB';
const padGainDb = (pad) => clamp(Number(pad && pad.gainDb) || 0, 0, PAD_GAIN_MAX);
const targetVolume = (v, pad) => (pad ? pad.volume * 10 ** (padGainDb(pad) / 20) : 1) * (v && v.crowd ? crowdEq(pad).level : 1);

/** Põe o equalizador da saída no modo Público (ou normal), com transição de `secs`. */
function applyCrowdEq(v, pad, secs) {
  const s = v && v.slot;
  if (!s || !s.shelfMid || !audio.ctx) return;
  const eq = v.crowd ? crowdEq(pad) : { mid: 0, hi: 0 };
  const t = audio.ctx.currentTime;
  for (const [node, db] of [[s.shelfMid, eq.mid], [s.shelfHi, eq.hi]]) {
    const p = node.gain;
    try {
      p.cancelScheduledValues(0);
      p.setValueAtTime(p.value, t);
      if (secs > 0) p.linearRampToValueAtTime(db, t + secs); else p.setValueAtTime(db, t);
    } catch { p.value = db; }
  }
}

/**
 * Modo Público: um toque no pad a tocar "abre espaço" para o público cantar; outro toque
 * volta ao som normal. Transição de meio segundo nos dois sentidos.
 */
function toggleCrowd(v) {
  if (!v || v.stopping || v.preparing || !audio.ctx || audio.voices.get(v.padId) !== v) return;
  const pad = padById(v.padId);
  v.crowd = !v.crowd;
  const g = v.slot.gain.gain;
  if (!v.paused) {
    setGain(g, g.value);                // parte do volume deste instante (mesmo a meio de um fade-in)
    ramp(g, targetVolume(v, pad), CROWD_RAMP);
    applyCrowdEq(v, pad, CROWD_RAMP);
    v.fadeUntil = audio.ctx.currentTime + CROWD_RAMP;
  } else {
    applyCrowdEq(v, pad, 0);
  }
  render();
}

/** Duração do fade-out do pad (5 s por omissão se estiver a 0). */
const fadeTimeOf = (pad) => (pad && pad.fadeOut > 0 ? pad.fadeOut : DEFAULT_FADE);

/**
 * Tecla de atalho de um pad: se está em pausa retoma; se está a tocar faz
 * fade-out; senão começa já (e o anterior pára de imediato).
 */
function togglePad(pad, immediate = false) {
  const v = audio.voices.get(pad.id);
  if (v && v.paused) resumeVoice(v);
  else if (v) stopPad(pad.id, immediate ? 0 : fadeTimeOf(pad));
  else { cancelAuto(); ui.current = null; playPad(pad); }
}

/** Duração da música (tempo da música original). */
function realDuration(v, pad) {
  if (v && v.buffer) return v.buffer.duration * v.rate;
  return (pad && pad.duration) || 0;
}

/** Posição atual do pad, em segundos da música original (em pausa: onde parou). */
const voicePos = (v) => (v.paused && v.pausedAt != null ? v.pausedAt : bufPos(v) * v.rate);

/**
 * Pausa: baixa o volume em 40 ms (sem estalido), pára e guarda a posição exata.
 * Só pausa — se já está em pausa, em fade-out ou a preparar, não faz nada.
 */
function pauseVoice(v) {
  // Pausa a meio de um cross-fade: a música que estava a sair termina já
  for (const o of [...audio.voices.values()]) if (o.xfadeOut && o !== v) hardStop(o);
  if (!v || v.paused || v.stopping || v.resuming || v.preparing) return;
  v.paused = true;
  v.pausedAt = voicePos(v);
  quickRamp(v.slot.gain.gain, 0, 0.04);
  clearTimeout(v.pauseTimer);
  v.pauseTimer = setTimeout(() => {
    if (!v.paused || audio.voices.get(v.padId) !== v) return;
    v.pausedAt = bufPos(v) * v.rate; // posição exata onde o som parou
    stopSource(v);
  }, 50);
  render();
}

/** Retomar depois de uma pausa: arranca de novo na posição exata, com entrada suave de 80 ms. */
async function resumeVoice(v) {
  if (!v || !v.paused || v.resuming) return;
  v.resuming = true;
  clearTimeout(v.pauseTimer);
  const pad = padById(v.padId);
  if (!pad) { hardStop(v); return; }
  const from = v.pausedAt != null ? v.pausedAt : voicePos(v);
  await playPad(pad, v.sid, { from, quickIn: true, avoidSlot: v.slot, crowd: v.crowd });
}

const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * ▶: retoma a pausa; se algo "devia" estar a tocar mas não está (o iPad suspendeu
 * o áudio), relança-o; se nada está a tocar, toca o próximo da setlist.
 */
function transportPlay() {
  const v = currentVoice();
  if (v && v.paused) { resumeVoice(v); return; }
  if (v) { kickVoice(v); return; }
  go(ui.view);
}

/** Garante que o motor de som está a correr. */
function kickVoice() {
  unlockAudio();
  if (audio.ctx && audio.ctx.state !== 'running') audio.ctx.resume().catch(() => {});
}

/** ⏸: só pausa. Se já está em pausa, não faz nada (para retomar: ▶ ou tocar no pad). */
function transportPause() {
  const v = currentVoice();
  if (!v || v.paused) return;
  pauseVoice(v);
}

/** ◣: fade-out do que está a tocar. Repetir = corte imediato. */
function fadeOutCurrent() {
  cancelAuto();
  for (const v of [...audio.voices.values()]) stopPad(v.padId, fadeTimeOf(padById(v.padId)));
  render();
}

/** ■: corte imediato. */
function stopAllNow() {
  cancelAuto();
  rememberNext();
  ui.current = null;
  for (const v of [...audio.voices.values()]) hardStop(v);
  render();
}

/** Volume ao vivo (a partir do editor). */
function updateLiveVolume(pad) {
  const v = audio.voices.get(pad.id);
  if (!v || v.stopping || !audio.ctx) return;
  routeBoost(0.1);
  if (audio.ctx.currentTime < v.fadeUntil) return;
  const g = v.slot.gain.gain;
  setGain(g, targetVolume(v, pad));
  if (v.crowd) applyCrowdEq(v, pad, 0.1);
}

function setMasterVolume(value) {
  state.masterVolume = value;
  if (audio.master) audio.master.gain.setTargetAtTime(value, audio.ctx.currentTime, 0.02);
  save();
}

// Manter o ecrã ligado (o som pára se o iPad bloquear).
async function requestWakeLock() {
  try {
    if ('wakeLock' in navigator && document.visibilityState === 'visible') {
      await navigator.wakeLock.request('screen');
    }
  } catch { /* não suportado ou recusado */ }
}

// =====================================================================
// Setlists: GO e auto-play
// =====================================================================

/**
 * Índice do "próximo" numa setlist. Se está a tocar um pad desta setlist, o próximo é
 * SEMPRE o que vem logo a seguir a ele na ordem atual — mesmo depois de reordenar ou de
 * mover o pad. Sem nada a tocar, usa o cursor guardado.
 */
function nextIndex(sid) {
  const c = ui.current;
  if (c && c.setlistId === sid) {
    const s = setlistById(sid);
    const i = s ? s.items.findIndex((x) => x.id === c.itemId) : -1;
    if (i >= 0) return i + 1;
  }
  return ui.cursors[sid] || 0;
}

/** Guarda o "próximo" atual no cursor antes de esquecer o pad que estava a tocar. */
function rememberNext() {
  if (ui.current) ui.cursors[ui.current.setlistId] = nextIndex(ui.current.setlistId);
}

function cancelAuto() {
  clearTimeout(ui.autoTimer);
  ui.autoTimer = null;
  ui.countdownEnd = null;
  ui.countdownItemId = null;
}

function go(sid) {
  const s = setlistById(sid);
  if (!s) return;
  const i = nextIndex(sid);
  if (i >= s.items.length) { toast(T('Fim da setlist. Usa ⏮ para voltar ao início.', 'End of the setlist. Use ⏮ to go back to the start.')); return; }
  playItem(sid, i);
}

function playItem(sid, index, opts = {}) {
  const s = setlistById(sid);
  if (!s || index < 0 || index >= s.items.length) return;
  unlockAudio();
  cancelAuto();
  const item = s.items[index];
  ui.cursors[sid] = index + 1;
  const pad = padById(item.padId);
  if (!pad) { render(); return; }
  ui.current = { setlistId: sid, itemId: item.id, padId: pad.id };
  playPad(pad, sid, opts);
  render();
}

function padFinished(padId) {
  if (!ui.current || ui.current.padId !== padId) return;
  const sid = ui.current.setlistId;
  rememberNext();
  ui.current = null;
  const s = setlistById(sid);
  const nextItem = s && s.items[nextIndex(sid)];
  const nextPad = nextItem && padById(nextItem.padId);
  // Auto-play é uma opção do pad seguinte: arranca sozinho quando o anterior termina.
  if (nextPad && nextPad.autoPlay) {
    const gap = clamp(Number(nextPad.autoGap) || 0, 0, 60);
    ui.countdownEnd = performance.now() + gap * 1000;
    ui.countdownItemId = nextItem.id;
    ui.autoTimer = setTimeout(() => {
      ui.countdownEnd = null;
      ui.countdownItemId = null;
      go(sid);
    }, gap * 1000);
    startTicker();
  }
  render();
}

function nextSetlistName() {
  let n = state.setlists.length + 1;
  while (state.setlists.some((s) => s.name === `Setlist ${n}`)) n++;
  return `Setlist ${n}`;
}

function newSetlist() {
  const s = makeSetlist(nextSetlistName());
  state.setlists.push(s);
  ui.view = s.id;
  save();
  render();
}

async function deleteSetlist(sid) {
  const s = setlistById(sid);
  if (!s) return;
  if (state.setlists.length === 1) { toast(T('Tem de existir pelo menos uma setlist.', 'There must be at least one setlist.')); return; }
  const onlyHere = [...new Set(s.items.map((i) => i.padId))]
    .filter((pid) => !state.setlists.some((x) => x.id !== sid && x.items.some((i) => i.padId === pid)));
  let msg = T(`Apagar a setlist “${s.name}”?`, `Delete the setlist “${s.name}”?`);
  if (onlyHere.length) {
    msg += T(`\n\n${onlyHere.length} pad(s) só existem nesta setlist e também serão apagados`
      + ' (com as músicas, se nenhum outro pad as usar).',
      `\n\n${onlyHere.length} pad(s) exist only in this setlist and will also be deleted`
      + ' (with their songs, if no other pad uses them).');
  }
  if (!(await askConfirm(msg, T('Apagar setlist', 'Delete setlist'), true))) return;
  state.setlists = state.setlists.filter((x) => x.id !== sid);
  for (const pid of onlyHere) deletePadNow(pid);
  if (ui.current?.setlistId === sid) { cancelAuto(); ui.current = null; }
  ui.view = state.setlists[0].id;
  save();
  render();
}

/**
 * Limpar a setlist: remove todos os pads dela. Os pads que só existiam
 * aqui são apagados (e as músicas, se nenhum outro pad as usar).
 */
async function clearSetlist(sid) {
  const s = setlistById(sid);
  if (!s || !s.items.length) return;
  const onlyHere = [...new Set(s.items.map((i) => i.padId))]
    .filter((pid) => !state.setlists.some((x) => x.id !== sid && x.items.some((i) => i.padId === pid)));
  const inOthers = new Set(s.items.map((i) => i.padId)).size - onlyHere.length;
  let msg = T(`Limpar a setlist “${s.name}”? Vai ficar vazia.`, `Clear the setlist “${s.name}”? It will be empty.`);
  if (onlyHere.length) msg += T(`\n\n${onlyHere.length} pad(s) só existem aqui e serão apagados (com as músicas, se nenhum outro pad as usar).`, `\n\n${onlyHere.length} pad(s) exist only here and will be deleted (with their songs, if no other pad uses them).`);
  if (inOthers) msg += T(`\n${inOthers} pad(s) continuam nas outras setlists.`, `\n${inOthers} pad(s) stay in the other setlists.`);
  if (!(await askConfirm(msg, T('Limpar', 'Clear'), true))) return;
  const playing = currentVoice();
  if (playing && playing.sid === sid) stopAllNow();
  s.items = [];
  ui.cursors[sid] = 0;
  if (ui.current?.setlistId === sid) { cancelAuto(); ui.current = null; }
  let freed = 0;
  for (const pid of onlyHere) if (deletePadNow(pid)) freed++;
  save();
  render();
  toast(T(`Setlist limpa.${freed ? ` ${freed} música(s) apagada(s) da app.` : ''}`, `Setlist cleared.${freed ? ` ${freed} song(s) deleted from the app.` : ''}`));
}

// =====================================================================
// Interface
// =====================================================================

function applyPadSize() {
  const i = clamp(Number(state.padSizeIdx ?? PAD_SIZE_NORMAL), 0, PAD_SIZES.length - 1);
  document.documentElement.style.setProperty('--ps', PAD_SIZES[i]);
  document.body.classList.toggle('pads-xs', i <= 2); // pads abaixo do padrão: arrumação compacta
  fitNames();
  $('#size-minus').disabled = i === 0;
  $('#size-plus').disabled = i === PAD_SIZES.length - 1;
}

function changePadSize(delta) {
  state.padSizeIdx = clamp(Number(state.padSizeIdx ?? PAD_SIZE_NORMAL) + delta, 0, PAD_SIZES.length - 1);
  applyPadSize();
  save();
  const n = state.padSizeIdx - PAD_SIZE_NORMAL;
  toast(T('Tamanho dos pads: ', 'Pad size: ') + (n === 0 ? T('padrão', 'default') : (n > 0 ? '+' : '−') + Math.abs(n)), 1200);
}

/**
 * Nomes dos pads: mostrar o nome completo. A letra começa no tamanho normal e encolhe
 * o necessário para o nome caber no pad, até um mínimo legível (65% do normal, nunca
 * abaixo de 12 px). Só se nem assim couber é que o fim leva "…".
 * O resultado fica em memória (nome + espaço disponível), para não medir sempre.
 */
const fitCache = new Map();
function fitNames(root = document.querySelector('#main')) {
  const names = root ? root.querySelectorAll('.pad .pad-name') : [];
  if (!names.length) return;
  for (const el of names) { el.style.fontSize = ''; el.classList.remove('clamped'); el.style.webkitLineClamp = ''; }
  for (const el of names) {
    const box = el.parentElement; // .pad-top: o espaço que sobra no pad para o nome
    const avail = box.clientHeight;
    const base = parseFloat(getComputedStyle(el).fontSize) || 16;
    const key = `${el.textContent}|${el.clientWidth}|${avail}|${base}`;
    let res = fitCache.get(key);
    if (!res) {
      const min = Math.max(12, Math.round(base * 0.65 * 2) / 2);
      const fits = () => el.scrollHeight <= avail + 1;
      let size = base;
      if (!fits()) {
        let lo = min, hi = base;                // procura binária, ao meio píxel
        el.style.fontSize = lo + 'px';
        if (fits()) {
          while (hi - lo > 0.5) {
            const mid = Math.round(((lo + hi) / 2) * 2) / 2;
            el.style.fontSize = mid + 'px';
            if (fits()) lo = mid; else hi = mid;
          }
          size = lo;
        } else {
          size = min;
        }
      }
      el.style.fontSize = size + 'px';
      let lines = 0;
      if (!fits()) lines = Math.max(1, Math.floor(avail / (size * 1.2)));
      res = { size, lines };
      if (fitCache.size > 2000) fitCache.clear();
      fitCache.set(key, res);
    }
    el.style.fontSize = res.size + 'px';
    if (res.lines) { el.classList.add('clamped'); el.style.webkitLineClamp = res.lines; }
  }
}
let fitTimer = 0;
window.addEventListener('resize', () => { clearTimeout(fitTimer); fitTimer = setTimeout(fitNames, 150); });

function render() {
  schedulePreload();
  // Seleção (modo Editar) pertence à setlist aberta: muda de setlist → limpa
  if (!ui.selected) ui.selected = new Set();
  if (ui.selView !== ui.view) { ui.selected = new Set(); ui.selView = ui.view; }
  if (ui.selected.size) {
    const ids = new Set((currentSetlist()?.items || []).map((i) => i.id));
    for (const id of [...ui.selected]) if (!ids.has(id)) ui.selected.delete(id);
  }
  const ed = $('#editor');
  if (ed && ed.open && ed._syncLock) ed._syncLock();
  if (ui.dragging) return; // não reconstruir a página a meio de um arrasto
  if (!setlistById(ui.view)) ui.view = state.setlists[0]?.id;
  try { localStorage.setItem('palco-view', ui.view); } catch {}
  document.body.classList.toggle('reordering', ui.reorder);
  const rb = $('#btn-reorder');
  if (rb) rb.textContent = ui.reorder ? T('✓ Concluir', '✓ Done') : T('✎ Editar', '✎ Edit');
  const cv = currentVoice();
  $('#t-play').classList.toggle('on', !!cv && !cv.paused && !cv.stopping);
  $('#t-pause').classList.toggle('on', !!cv && !!cv.paused);
  $('#t-fade').classList.toggle('on', !!cv && !!cv.stopping);
  $('#t-xfade').classList.toggle('on', [...audio.voices.values()].some((x) => x.xfadeOut));
  renderTabs();
  renderSetlist(currentSetlist());
  fitNames();
  updateArmed();
  // Botões que não podem ser usados no pad que está a tocar
  const busy = audio.voices.has(ui.editingPadId);
  document.querySelectorAll('#editor [data-ed="replace"], #editor [data-ed="remove"], #editor [data-ed="deleteall"]')
    .forEach((b) => { b.disabled = busy; });
  $('#btn-update').classList.toggle('blocked', !!cv);
  updateTimeline();
  startTicker();
}

function renderTabs() {
  // A luz fica sempre numa setlist que contém mesmo o pad que está a tocar.
  const cv = currentVoice();
  let liveSid = null;
  if (cv) {
    const has = (s) => s && s.items.some((i) => i.padId === cv.padId);
    // Só passa para outra setlist se essa tiver o mesmo pad; senão fica onde estava.
    liveSid = has(setlistById(cv.sid)) ? cv.sid : (state.setlists.find(has)?.id || cv.sid);
    cv.sid = liveSid;
  }
  // atraso negativo: a animação continua no mesmo ponto quando o separador é redesenhado
  const phase = `--d:-${((performance.now() % 1800) / 1000).toFixed(2)}s`;
  $('#tabs').innerHTML = [
    ...state.setlists.map((s) => {
      const live = s.id === liveSid;
      return `<button class="tab sl ${ui.view === s.id ? 'active' : ''} ${live ? 'live' : ''}" data-view="${s.id}"
        ${live ? `style="${phase}" title="${T('Está a tocar um pad desta setlist', 'A pad from this setlist is playing')}"` : ''}><span class="tab-name">♫ ${esc(s.name)}</span><span class="tab-count">${s.items.length} ${s.items.length === 1 ? T('música', 'song') : T('músicas', 'songs')}${s.items.length ? ' · ' + fmtTotal(setlistSeconds(s)) : ''}</span></button>`;
    }),
    `<button class="tab add" data-view="new">＋ Setlist</button>`,
  ].join('');
}

/**
 * Item que está mesmo a tocar: o da setlist com a luz no separador (o que foi tocado,
 * ou a primeira vez que o pad aparece nessa setlist).
 */
/** Leva o utilizador à setlist onde está o pad a tocar e mostra-o (destaque breve). */
/**
 * Mostrar outra setlist com uma transição de página: a atual sai para um lado e a nova
 * entra pelo outro (0,3 s). dir = +1 seguinte (entra pela direita), −1 anterior.
 */
function showSetlist(sid, dir) {
  const main = $('#main');
  if (!sid || sid === ui.view) return;
  const reduce = window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches;
  let ghost = null;
  if (!reduce && main.animate) {
    // "Fotografia" da setlist atual, por cima da zona dos pads, para a fazer sair
    const r = main.getBoundingClientRect();
    ghost = document.createElement('div');
    ghost.className = 'swipe-ghost';
    Object.assign(ghost.style, { left: r.left + 'px', top: r.top + 'px', width: r.width + 'px', height: r.height + 'px' });
    const inner = document.createElement('div');
    inner.style.transform = `translateY(${-main.scrollTop}px)`;
    for (const c of main.children) inner.appendChild(c.cloneNode(true));
    ghost.appendChild(inner);
    document.body.appendChild(ghost);
  }
  ui.view = sid;
  render();
  main.scrollTop = 0;
  const tab = document.querySelector('#tabs .tab.active');
  if (tab) tab.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  if (!ghost) return;
  const opts = { duration: 300, easing: 'cubic-bezier(.2,.7,.2,1)' };
  const out = ghost.animate([{ transform: 'none', opacity: 1 },
    { transform: `translateX(${dir > 0 ? -45 : 45}%)`, opacity: 0 }], opts);
  for (const c of main.children) {
    c.animate([{ transform: `translateX(${dir > 0 ? 60 : -60}%)`, opacity: 0 },
      { transform: 'none', opacity: 1 }], opts);
  }
  const done = () => ghost.remove();
  out.onfinish = done;
  setTimeout(done, 600);
}

/**
 * Mudar de setlist com um deslize horizontal na zona dos pads (dir = +1 seguinte, −1 anterior).
 * Nas pontas não dá a volta: a grelha só "bate" ligeiramente.
 */
function switchSetlist(dir) {
  const main = $('#main');
  const i = state.setlists.findIndex((x) => x.id === ui.view);
  const j = i + dir;
  if (i < 0 || j < 0 || j >= state.setlists.length) {
    main.classList.remove('swipe-edge-next', 'swipe-edge-prev');
    void main.offsetWidth; // reiniciar a animação
    const cls = dir > 0 ? 'swipe-edge-next' : 'swipe-edge-prev';
    main.classList.add(cls);
    clearTimeout(main._swipeT);
    main._swipeT = setTimeout(() => main.classList.remove(cls), 300);
    return;
  }
  showSetlist(state.setlists[j].id, dir);
}

/**
 * Deslize horizontal na zona dos pads, como as páginas do ecrã principal do iPad:
 * a setlist segue o dedo e a vizinha aparece colada ao lado. Ao largar, se passou de
 * 1/3 do ecrã (ou foi um gesto rápido) completa a mudança, ao ritmo do dedo; senão volta.
 * Nas pontas (primeira/última setlist) estica um pouco e volta, como o "elástico" do iOS.
 * Só começa quando o movimento é claramente horizontal — o scroll vertical e os toques
 * nos pads não são afetados. Desligado no modo Editar.
 */
function setupSwipe(main) {
  let g = null; // gesto em curso

  const build = () => {
    const r = main.getBoundingClientRect();
    const W = r.width;
    const i = state.setlists.findIndex((x) => x.id === ui.view);
    const prev = state.setlists[i - 1] || null, next = state.setlists[i + 1] || null;
    const deck = document.createElement('div');
    deck.className = 'swipe-deck';
    Object.assign(deck.style, { left: r.left + 'px', top: r.top + 'px', width: W + 'px', height: r.height + 'px' });
    const track = document.createElement('div');
    track.className = 'swipe-track';
    const panel = (x, html, nodes, scroll) => {
      const p = document.createElement('div');
      p.className = 'swipe-panel';
      p.style.left = x + 'px';
      p.style.width = W + 'px';
      const inner = document.createElement('div');
      inner.style.transform = `translateY(${-scroll}px)`;
      if (nodes) for (const c of nodes) inner.appendChild(c.cloneNode(true));
      else inner.innerHTML = html;
      p.appendChild(inner);
      track.appendChild(p);
      return p;
    };
    panel(0, null, main.children, main.scrollTop);
    const pPrev = prev ? panel(-W, setlistHTML(prev), null, 0) : null;
    const pNext = next ? panel(W, setlistHTML(next), null, 0) : null;
    deck.appendChild(track);
    document.body.appendChild(deck);
    if (pPrev) fitNames(pPrev);
    if (pNext) fitNames(pNext);
    main.classList.add('swiping'); // a grelha real fica escondida por baixo
    return { deck, track, W, prev, next };
  };

  const setX = (x) => { g.x = x; g.view.track.style.transform = `translate3d(${x}px,0,0)`; };

  const finish = (commit, dir) => {
    const { view } = g;
    const target = commit ? -dir * view.W : 0;
    const dist = Math.abs(target - g.x);
    // duração pela velocidade do dedo (mín. 0,18 s, máx. 0,42 s)
    const speed = Math.max(Math.abs(g.vx), 0.9); // px/ms
    const ms = commit ? clamp(dist / speed, 180, 420) : clamp(dist * 1.2, 160, 320);
    const from = g.x;
    g = null;
    const anim = view.track.animate(
      [{ transform: `translate3d(${from}px,0,0)` }, { transform: `translate3d(${target}px,0,0)` }],
      { duration: ms, easing: 'cubic-bezier(.22,.8,.3,1)', fill: 'forwards' });
    let done = false;
    const end = () => {
      if (done) return;
      done = true;
      if (commit) {
        ui.view = (dir > 0 ? view.next : view.prev).id;
        render();
        main.scrollTop = 0;
        const tab = document.querySelector('#tabs .tab.active');
        if (tab) tab.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      }
      main.classList.remove('swiping');
      view.deck.remove();
    };
    anim.onfinish = end;
    setTimeout(end, ms + 250);
  };

  main.addEventListener('touchstart', (e) => {
    if (g && g.view) return;
    if (e.touches.length !== 1 || ui.reorder || ui.dragging || document.querySelector('.swipe-deck')) { g = null; return; }
    const t = e.touches[0];
    g = { sx: t.clientX, sy: t.clientY, x: 0, vx: 0, lt: performance.now(), lx: t.clientX, mode: 'wait', view: null };
  }, { passive: true });

  main.addEventListener('touchmove', (e) => {
    if (!g) return;
    if (e.touches.length !== 1) { if (g.view) finish(false, 0); g = null; return; }
    const t = e.touches[0];
    const dx = t.clientX - g.sx, dy = t.clientY - g.sy;
    if (g.mode === 'wait') {
      if (Math.abs(dx) < 10 && Math.abs(dy) < 10) return;
      if (Math.abs(dx) > Math.abs(dy) * 1.5) { g.mode = 'drag'; g.view = build(); }
      else { g = null; return; } // é scroll vertical
    }
    // velocidade (média curta, px/ms)
    const now = performance.now();
    const dt = now - g.lt;
    if (dt > 0) g.vx = g.vx * 0.6 + ((t.clientX - g.lx) / dt) * 0.4;
    g.lt = now; g.lx = t.clientX;
    // sem vizinha desse lado: "elástico" (resiste cada vez mais)
    const edge = (dx > 0 && !g.view.prev) || (dx < 0 && !g.view.next);
    setX(edge ? Math.sign(dx) * g.view.W * 0.18 * (1 - Math.exp(-Math.abs(dx) / (g.view.W * 0.4))) : dx);
  }, { passive: true });

  const up = () => {
    if (!g) return;
    if (!g.view) { g = null; return; }
    const dir = g.x < 0 ? 1 : -1; // dedo para a esquerda = seguinte
    const has = dir > 0 ? g.view.next : g.view.prev;
    const far = Math.abs(g.x) > g.view.W / 3;
    const flick = Math.abs(g.vx) > 0.6 && Math.sign(-g.vx) === dir && Math.abs(g.x) > 40;
    finish(!!has && (far || flick), dir);
  };
  main.addEventListener('touchend', up, { passive: true });
  main.addEventListener('touchcancel', () => { if (g && g.view) finish(false, 0); g = null; }, { passive: true });
}

/**
 * Duração total de uma setlist, em segundos: cada música do ponto de início ao fim,
 * à velocidade do pad (as que estão em loop contam uma vez).
 */
function setlistSeconds(s) {
  let t = 0;
  for (const it of s.items) {
    const p = padById(it.padId);
    if (!p || !p.duration) continue;
    t += Math.max(0, p.duration - (p.startTime || 0)) / speedOf(p);
  }
  return t;
}

/** "47 min" ou, a partir de 1 hora, "1 h 05 min". */
function fmtTotal(sec) {
  const m = sec > 0 ? Math.max(1, Math.round(sec / 60)) : 0;
  if (m < 60) return `${m} min`;
  return `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')} min`;
}

// ---------- Luz ao ritmo da música (opção no ⋯) ----------
//
// Mede a intensidade do som que está a sair (60×/s) e passa-a ao pad que está a tocar
// como --pulse (0…1): a luz que roda e o halo ficam mais fortes nos momentos intensos
// e mais suaves nas partes calmas. A medida adapta-se a cada música (músicas mais baixas
// também pulsam). Só corre com a opção ligada e uma música a tocar.

const pulse = { raf: 0, fast: 0, slow: 0, peak: 0.05, shown: -1, el: null, buf: null };

function applyPulseSetting() {
  document.body.classList.toggle('pulse-on', !!state.pulseLight);
  if (state.pulseLight) startPulse();
}

function startPulse() {
  if (pulse.raf || !state.pulseLight) return;
  const frame = () => {
    pulse.raf = 0;
    const v = currentVoice();
    if (!state.pulseLight || !v || !audio.analyser) {
      if (pulse.el) pulse.el.style.removeProperty('--pulse');
      pulse.el = null; pulse.shown = -1;
      return; // pára; volta a arrancar quando outra música tocar
    }
    let level = 0;
    if (!v.paused && !v.preparing) {
      const an = audio.analyser;
      if (!pulse.buf || pulse.buf.length !== an.fftSize) pulse.buf = new Float32Array(an.fftSize);
      an.getFloatTimeDomainData(pulse.buf);
      let sum = 0;
      for (let i = 0; i < pulse.buf.length; i++) sum += pulse.buf[i] * pulse.buf[i];
      const rms = Math.sqrt(sum / pulse.buf.length);
      // envolventes: rápida (sobe logo, desce depressa) e lenta (média da música)
      pulse.fast = rms > pulse.fast ? pulse.fast + (rms - pulse.fast) * 0.6 : pulse.fast * 0.86;
      pulse.slow += (rms - pulse.slow) * 0.02;
      pulse.peak = Math.max(pulse.fast, pulse.peak * 0.9985, 0.02);
      const loud = pulse.fast / pulse.peak;                                   // forte/fraco na música
      const hit = clamp((pulse.fast / (pulse.slow + 1e-4) - 1) * 1.5, 0, 1);  // "batidas"
      level = clamp(loud * 0.65 + hit * 0.35, 0, 1);
    }
    let el = pulse.el;
    if (!el || !el.isConnected) { el = pulse.el = document.querySelector('#main .pad.playing'); pulse.shown = -1; }
    if (el && Math.abs(level - pulse.shown) > 0.015) {
      el.style.setProperty('--pulse', level.toFixed(3));
      pulse.shown = level;
    }
    pulse.raf = requestAnimationFrame(frame);
  };
  pulse.raf = requestAnimationFrame(frame);
}

// ---------- Duração do concerto ----------
//
// O concerto começa ao fim de 8 min de música tocada, somando todas as músicas, tenham ou não
// chegado ao fim. Pausas e silêncios não somam; num cross-fade o tempo conta uma só vez.
// A duração conta desde a hora em que começou a primeira música dessa soma.
// Ao fim de 1 h sem música, o concerto termina e a soma volta a zero (tal como em
// ⋯ → Definições → "Recomeçar contagem").
// Vale só enquanto a app está aberta (sessionStorage, como as marcas Played): resiste a recarregar
// e a atualizar, mas fechar a app recomeça tudo. O browser não diz QUEM fechou a app: se for o
// iPad a fechá-la em segundo plano, também recomeça.

const CONCERT_MIN_MS = 8 * 60 * 1000;
const CONCERT_IDLE_MS = 60 * 60 * 1000;
const concert = (() => {
  try {
    let saved = sessionStorage.getItem('palco-concert');
    // Até à v1.3.1 ficava no localStorage: só se aproveita ao atualizar com a app aberta (já há Played na sessão)
    if (!saved && sessionStorage.getItem('palco-played')) saved = localStorage.getItem('palco-concert');
    localStorage.removeItem('palco-concert');
    if (saved) sessionStorage.setItem('palco-concert', saved);
    return JSON.parse(saved) || {};
  } catch { return {}; }
})(); // { start, last, first, played }: início, última música, início da soma (horas em ms) e música somada (ms)
let concertMark = null;   // { ctx, t }: até onde a música a tocar já foi somada (relógio do motor de som)
let concertSaved = 0;
function saveConcert() {
  concertSaved = Date.now();
  try { sessionStorage.setItem('palco-concert', JSON.stringify(concert)); } catch {}
}
function clearConcert() {
  concert.start = concert.last = concert.first = null;
  concert.played = 0;
  concertMark = null;
  saveConcert();
}

const anyPlaying = () => [...audio.voices.values()].some((v) => v.started && !v.preparing && !v.paused);

/**
 * Atualiza a soma e o estado do concerto. Chamado a cada segundo pelo relógio e sempre que
 * uma música começa ou pára. Usa o relógio do motor de som, que só anda quando há som:
 * se o iPad suspender a app, esse tempo não é somado.
 * `ending`: música que vai parar agora (pode já ter saído de audio.voices).
 */
function concertTick(ending) {
  const now = Date.now();
  const last = concert.last || concert.start;
  if (!concertMark && last && now - last > CONCERT_IDLE_MS) clearConcert();
  const ctx = audio.ctx;
  const sounding = (ending && ending.src) || [...audio.voices.values()].some((v) => v.src);
  if (!ctx || !sounding) {
    if (concertMark) { concertMark = null; saveConcert(); } // a música parou: guarda a soma exata
    return;
  }
  const t = ctx.currentTime;
  if (!concert.start) {
    if (!concert.first) { concert.first = now; concert.played = 0; }
    if (concertMark && concertMark.ctx === ctx) concert.played += Math.max(0, t - concertMark.t) * 1000;
    if (concert.played >= CONCERT_MIN_MS) { concert.start = concert.first; saveConcert(); }
  }
  concertMark = { ctx, t };
  concert.last = now;
  if (now - concertSaved > 5000) saveConcert();
}

function resetConcert() {
  clearConcert();
  toast(T('A contagem do concerto recomeça ao fim de 8 min de música tocada.', 'The concert timer restarts after 8 min of music played.'));
}

/**
 * Relógio da barra de baixo: hora atual ou duração do concerto (um toque alterna).
 * Os dois no mesmo formato HH:MM:SS; uma etiqueta pequena por cima diz qual é.
 */
function setupClock() {
  const el = $('#clock');
  if (!el) return;
  let view = (() => { try { return localStorage.getItem('palco-clock') || 'time'; } catch { return 'time'; } })();
  el.innerHTML = '<span class="clock-label"></span><span class="hm"></span><span class="ss"></span>';
  const lab = el.querySelector('.clock-label'), hmEl = el.querySelector('.hm'), ssEl = el.querySelector('.ss');
  const p2 = (n) => String(n).padStart(2, '0');
  const upd = () => {
    clearTimeout(el._t);
    concertTick();
    let hm, ss;
    if (view === 'concert') {
      if (concert.start) {
        const t = Math.max(0, Math.floor((Date.now() - concert.start) / 1000));
        hm = `${p2(Math.floor(t / 3600))}:${p2(Math.floor(t / 60) % 60)}`; ss = ':' + p2(t % 60);
        lab.textContent = T('Duração concerto', 'Concert duration');
      } else {
        hm = anyPlaying() ? T('a calcular', 'calculating') : '--:--'; ss = anyPlaying() ? '' : ':--';
        lab.textContent = T('Duração concerto', 'Concert duration');
      }
    } else {
      const d = new Date();
      hm = `${p2(d.getHours())}:${p2(d.getMinutes())}`; ss = ':' + p2(d.getSeconds());
      lab.textContent = T('Hora atual', 'Current time');
    }
    el.classList.toggle('concert', view === 'concert');
    el.classList.toggle('calc', hm === T('a calcular', 'calculating'));
    if (hmEl.textContent !== hm) hmEl.textContent = hm;
    if (ssEl.textContent !== ss) ssEl.textContent = ss;
    // Largura fixa (a maior já vista): "a calcular" ou "--:--" não fazem a barra de tempo mexer
    const w = el.getBoundingClientRect().width;
    if (w > (el._minW || 0)) { el._minW = Math.ceil(w); el.style.minWidth = el._minW + 'px'; }
    el._t = setTimeout(upd, 1000 - (Date.now() % 1000) + 20);
  };
  window.addEventListener('resize', () => { el._minW = 0; el.style.minWidth = ''; upd(); });
  el.addEventListener('click', () => {
    view = view === 'concert' ? 'time' : 'concert';
    try { localStorage.setItem('palco-clock', view); } catch {}
    upd();
  });
  upd();
}

function goToPlaying() {
  const v = currentVoice();
  if (!v) return;
  let wait = 0;
  if (v.sid && v.sid !== ui.view && setlistById(v.sid)) {
    // Mesma transição de página que ao mudar de setlist à mão
    const from = state.setlists.findIndex((x) => x.id === ui.view);
    const to = state.setlists.findIndex((x) => x.id === v.sid);
    showSetlist(v.sid, to > from ? 1 : -1);
    wait = 300;
  }
  const tile = document.querySelector('.grid .pad.playing');
  if (!tile) return;
  tile.scrollIntoView({ block: 'center', behavior: 'smooth' });
  setTimeout(() => {
    tile.classList.add('flash');      // o destaque vem depois de a página entrar
    setTimeout(() => tile.classList.remove('flash'), 900);
  }, wait);
}

function playingItemId(v) {
  const s = setlistById(v.sid);
  if (!s) return null;
  if (ui.current && ui.current.padId === v.padId && s.items.some((i) => i.id === ui.current.itemId)) {
    return ui.current.itemId;
  }
  return s.items.find((i) => i.padId === v.padId)?.id || null;
}

function tileHTML(item, index, s) {
  const p = padById(item.padId);
  if (!p) return '';
  const voice = audio.voices.get(p.id);
  // O pad que está a tocar fica verde; as outras cópias da mesma música (noutra setlist
  // ou repetidas) mantêm a cor e têm só a luz a rodar, em amarelo torrado ("eco").
  const isPrimary = !!voice && s.id === voice.sid && item.id === playingItemId(voice);
  const v = isPrimary ? voice : null;
  const echo = !!voice && !isPrimary;
  const played = !voice && state.played.includes(p.id);
  const isNext = index === nextIndex(s.id);
  // "Armado": é o próximo, tem auto-play e vai mesmo arrancar sozinho (a música desta
  // setlist está a tocar, ou já está a contar o intervalo).
  const cur = currentVoice();
  const armed = isNext && p.autoPlay && !voice && (
    (ui.countdownEnd && ui.countdownItemId === item.id) ||
    (cur && !cur.preparing && cur.sid === s.id));
  const sel = ui.reorder && ui.selected && ui.selected.has(item.id);
  const cls = ['pad', sel ? 'selected' : '', armed ? 'armed' : '', v ? 'playing' : '', v?.stopping ? 'fading' : '', v?.paused ? 'paused' : '', v?.preparing ? 'preparing' : '', v?.crowd ? 'crowd' : '',
    echo ? 'echo' : '', played ? 'played' : '', isNext ? 'next' : ''].join(' ');
  const speed = Number(p.speed) || 1, pitch = Number(p.pitch) || 0;
  const rate = speed;
  return `
    <button class="${cls}" data-item="${item.id}" data-pad="${p.id}" data-index="${index}"
            style="--c:${COLORS[p.color] || COLORS.blue}${voice ? `;--d:-${((performance.now() % 1800) / 1000).toFixed(2)}s` : ''}"
            ${echo ? `title="${T('Esta música está a tocar noutro sítio — toca para ir até ela', 'This song is playing somewhere else — tap to go to it')}"` : ''}>
      ${ui.reorder ? `<span class="sel-box${sel ? ' on' : ''}" aria-label="${T('Selecionar', 'Select')}"><svg viewBox="0 0 24 24"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg></span>` : ''}
      <div class="pad-top">
        <span class="pad-num">${index + 1}</span>
        <span class="pad-name">${esc(p.name)}</span>
      </div>
      <div>
        <div class="pad-meta">
          ${p.loop ? '<span title="Loop">⟲</span>' : ''}
          ${p.startTime > 0 ? `<span title="${T('Ponto de início', 'Start point')}">⇥</span>` : ''}
          ${speed !== 1 ? `<span class="fx-tag" title="${T('Velocidade', 'Speed')}">${Math.round(speed * 100)}%</span>` : ''}
          ${pitch !== 0 ? `<span class="fx-tag" title="${T('Tom', 'Pitch')}">${pitch > 0 ? '♯+' + pitch : '♭' + pitch}</span>` : ''}
          ${p.autoPlay && !armed ? `<span class="auto-tag" title="${T('Arranca sozinho quando o anterior termina', 'Starts by itself when the previous one ends')}">AUTO${p.crossfade ? '' : (p.autoGap ? ' ' + p.autoGap + 's' : '')}</span>` : ''}
          ${p.crossfade && !armed ? `<span class="auto-tag xf-tag" title="${T('Entra com cross-fade de', 'Enters with a cross-fade of')} ${xfadeSecsOf(p)} s">⤨ ${xfadeSecsOf(p)}s</span>` : ''}
          ${armed ? `<span class="arm-tag" data-armtag>${T('a seguir', 'up next')}</span>` : ''}
          <span class="fade-tag">fade…</span>
          ${v?.paused ? `<span class="pause-tag">${T('Pausa', 'Paused')}</span>` : ''}
          ${v?.preparing ? `<span class="pause-tag" data-prep>${T('A preparar', 'Preparing')}${v.prepPct != null ? ' ' + v.prepPct + '%' : '…'}</span>` : ''}
          ${v?.crowd && !v.paused ? `<span class="pause-tag">${T('Público', 'Crowd')}</span>` : ''}
          ${played ? '<span class="played-tag">Played</span>' : ''}
          <span class="time" ${v ? `data-time="${p.id}"` : ''}>${fmt((p.duration - (p.startTime || 0)) / rate)}</span>
        </div>
        <div class="bar"><div class="fill" ${v ? `data-fill="${p.id}"` : ''}></div></div>
        ${armed ? '<svg class="arm-ring" aria-hidden="true"><rect pathLength="100" data-armring></rect></svg>' : ''}
      </div>
    </button>`;
}

/** A setlist tem a música que está a tocar? (então não se renomeia, limpa nem apaga) */
const setlistBusy = (sid) => !!currentVoice() && currentVoice().sid === sid;

function renderSetlist(s) {
  if (!s) return;
  $('#main').innerHTML = setlistHTML(s);
}

/** O conteúdo da zona dos pads para uma setlist (também usado para a vizinha ao deslizar). */
function setlistHTML(s) {
  const dis = setlistBusy(s.id) ? `disabled title="${T('Não disponível enquanto está a tocar uma música desta setlist', 'Not available while a song from this setlist is playing')}"` : '';
  const nSel = ui.reorder && ui.selected ? ui.selected.size : 0;
  const selBar = ui.reorder && s.items.length ? `
    <div class="sel-bar ${nSel ? 'has' : ''}">
      ${nSel
        ? `<span><strong>${nSel}</strong> ${nSel === 1 ? T('pad selecionado', 'pad selected') : T('pads selecionados', 'pads selected')}</span>
           <button class="btn small sel-opts" data-act="sel-opts">${T('Opções…', 'Options…')}</button>
           <button class="btn small" data-act="sel-all">${T('Todos', 'All')}</button>
           <button class="btn small" data-act="sel-clear">${T('Limpar seleção', 'Clear selection')}</button>`
        : `<span>${T('Toca no círculo de cada pad para selecionar vários e copiar, mover, mudar a cor ou retirar todos de uma vez.', 'Tap the circle on each pad to select several and copy, move, recolour or remove them all at once.')}</span>
           <button class="btn small" data-act="sel-all">${T('Selecionar todos', 'Select all')}</button>`}
    </div>` : '';
  return `${selBar}
    <div class="grid">
      ${s.items.map((item, i) => tileHTML(item, i, s)).join('')}
      <label class="pad-add" for="file-input" role="button" title="${T('Importar música(s) para esta setlist', 'Import song(s) into this setlist')}" aria-label="${T('Importar música', 'Import song')}">
        <svg viewBox="0 0 24 24"><path d="M10.5 3h3v7.5H21v3h-7.5V21h-3v-7.5H3v-3h7.5z"/></svg>
      </label>
    </div>
    ${s.items.length ? '' : `<p class="empty-hint">${T('Setlist vazia. Toca no <strong>+</strong> para escolher músicas da app Ficheiros — cada música passa a ser um pad. No Mac também podes arrastar ficheiros de áudio para aqui.', 'Empty setlist. Tap <strong>+</strong> to pick songs from the Files app — each song becomes a pad. On a Mac you can also drag audio files here.')}</p>`}
    <div class="sl-foot">
      <span class="spacer"></span>
      <button class="btn" data-act="rename-setlist" ${dis}>${T('Renomear setlist', 'Rename setlist')}</button>
      ${s.items.length ? `<button class="btn danger" data-act="clear-setlist" ${dis}>${T('Limpar pads da setlist', 'Clear setlist pads')}</button>` : ''}
      <button class="btn danger" data-act="delete-setlist" ${dis}>${T('Apagar setlist', 'Delete setlist')}</button>
    </div>`;
}

// ---------- Timeline (barra inferior) ----------

function placeElapsed(fraction) {
  const label = $('#tl-elapsed');
  label.style.left = `calc(${fraction} * (100% - 24px) + 12px)`;
  $('#tl').style.setProperty('--p', (fraction * 100).toFixed(2) + '%');
}

function updateTimeline() {
  const tl = $('#tl');
  const v = currentVoice();
  const pad = v && padById(v.padId);
  if (!v || !pad) {
    tl.disabled = true;
    tl.value = 0;
    $('#tl-elapsed').textContent = '0:00';
    $('#tl-remaining').textContent = '';
    placeElapsed(0);
    return;
  }
  tl.disabled = false;
  if (ui.scrubbing) return;
  const dur = realDuration(v, pad);
  const pos = voicePos(v);
  const frac = dur ? clamp(pos / dur, 0, 1) : 0;
  tl.value = Math.round(frac * 1000);
  $('#tl-elapsed').textContent = fmt(pos);
  $('#tl-remaining').textContent = '-' + fmt((dur - pos) / voiceRate(v));
  placeElapsed(frac);
}

function scrubPreview() {
  const v = currentVoice();
  const pad = v && padById(v.padId);
  if (!pad) return;
  ui.scrubbing = true;
  const tl = $('#tl');
  const dur = realDuration(v, pad);
  const frac = Number(tl.value) / 1000;
  $('#tl-elapsed').textContent = fmt(frac * dur);
  $('#tl-remaining').textContent = '-' + fmt((dur - frac * dur) / voiceRate(v));
  placeElapsed(frac);
}

function scrubCommit() {
  const v = currentVoice();
  const pad = v && padById(v.padId);
  ui.scrubbing = false;
  if (!pad) return;
  const dur = realDuration(v, pad);
  const target = clamp((Number($('#tl').value) / 1000) * dur, 0, Math.max(0, dur - 0.05));
  seekVoice(v, target); // em pausa: retoma a partir daqui
  updateTimeline();
}

// ---------- Atualização contínua (barras e tempos) ----------

// Atualiza tempos e barras ~4 vezes por segundo (antes: em cada imagem do ecrã, ~60×/s).
// Menos trabalho no iPad enquanto a música toca.
let tickTimer = 0;
function startTicker() {
  if (!tickTimer) tickTimer = setTimeout(tick, 250);
}
function tick() {
  tickTimer = 0;
  for (const [padId, v] of audio.voices) {
    const pad = padById(padId);
    if (!pad) continue;
    const pos = voicePos(v);
    const dur = realDuration(v, pad);
    const timeText = '-' + fmt(Math.max(0, dur - pos) / voiceRate(v));
    const width = (dur ? clamp(pos / dur, 0, 1) * 100 : 0) + '%';
    document.querySelectorAll(`[data-time="${padId}"]`).forEach((e) => { e.textContent = timeText; });
    document.querySelectorAll(`[data-fill="${padId}"]`).forEach((e) => { e.style.width = width; });
  }
  checkAutoXfade();
  updateTimeline();
  updateArmed();
  if (audio.voices.size || ui.countdownEnd) startTicker();
}

/**
 * Pad seguinte com auto-play: quanto falta para arrancar sozinho (s), ou null se não
 * se sabe (música em loop ou em pausa).
 */
function secsToAutoStart(tile) {
  if (ui.countdownEnd) return Math.max(0, (ui.countdownEnd - performance.now()) / 1000);
  const v = currentVoice();
  const pad = v && padById(v.padId);
  const nextPad = padById(tile.dataset.pad);
  if (!v || !pad || !nextPad || v.paused || v.preparing || !audio.ctx) return null;
  const gap = clamp(Number(nextPad.autoGap) || 0, 0, 60);
  if (v.stopping) return Math.max(0, v.fadeStart + v.fadeDur - audio.ctx.currentTime) + gap;
  if (v.loop) return null;
  if (nextPad.crossfade && v.buffer) {   // entra antes do fim (cross-fade)
    const end = audibleBounds(v.buffer).end * v.rate;
    return Math.max(0, (end - voicePos(v)) / voiceRate(v) - xfadeSecsOf(nextPad));
  }
  return Math.max(0, realDuration(v, pad) - voicePos(v)) / voiceRate(v) + gap;
}

const ARM_WINDOW = 15; // últimos segundos antes de arrancar: contagem e barra a encher

/** Animação "vai arrancar a seguir" no pad com auto-play (atualiza com os tempos). */
function updateArmed() {
  const tile = document.querySelector('#main .pad.armed');
  if (!tile) return;
  const secs = secsToAutoStart(tile);
  const soon = secs != null && secs <= ARM_WINDOW;
  tile.classList.toggle('imminent', soon);
  const tag = tile.querySelector('[data-armtag]');
  const ring = tile.querySelector('[data-armring]');
  if (tag) tag.textContent = soon ? (secs < 0.5 ? T('a arrancar', 'starting') : T(`arranca em ${Math.ceil(secs)} s`, `starts in ${Math.ceil(secs)} s`)) : T('a seguir', 'up next');
  if (ring) {
    // Contorno do pad a encher: começa no canto superior esquerdo e anda no sentido dos
    // ponteiros do relógio; fecha a volta no instante do arranque.
    const svg = ring.ownerSVGElement;
    const w = tile.clientWidth, h = tile.clientHeight;
    if (svg._w !== w || svg._h !== h) {
      const rad = parseFloat(getComputedStyle(tile).borderTopLeftRadius) || 12;
      const sw = 4, inset = sw / 2;
      svg.setAttribute('viewBox', `0 0 ${w} ${h}`);
      ring.setAttribute('x', inset); ring.setAttribute('y', inset);
      ring.setAttribute('width', Math.max(0, w - sw)); ring.setAttribute('height', Math.max(0, h - sw));
      ring.setAttribute('rx', Math.max(0, rad - inset)); ring.setAttribute('ry', Math.max(0, rad - inset));
      svg._w = w; svg._h = h;
    }
    const frac = soon ? clamp(1 - secs / ARM_WINDOW, 0, 1) : 0;
    // Pad acabado de desenhar (o ecrã é redesenhado, p. ex. quando a música anterior acaba):
    // pôr o contorno logo na posição certa, sem animação — senão parecia recomeçar do zero.
    const fresh = !ring._shown;
    if (fresh) ring.style.transition = 'none';
    ring.style.strokeDasharray = `${(frac * 100).toFixed(2)} 100`;
    ring.style.opacity = frac > 0.002 ? 1 : 0;
    if (fresh) { void ring.getBoundingClientRect(); ring.style.transition = ''; ring._shown = true; }
  }
}

// ---------- Toque / toque longo ----------

function setupPress(root, selector, onTap, onLong) {
  let timer = null, target = null, sx = 0, sy = 0, longFired = false;
  const cancel = () => { clearTimeout(timer); timer = null; target = null; };

  root.addEventListener('pointerdown', (e) => {
    if (ui.reorder) return;
    const el = e.target.closest(selector);
    if (!el || (e.pointerType === 'mouse' && e.button !== 0)) return;
    target = el; sx = e.clientX; sy = e.clientY; longFired = false;
    timer = setTimeout(() => {
      timer = null;
      longFired = true;
      const t = target;
      target = null;
      if (navigator.vibrate) navigator.vibrate(10);
      onLong(t, e);
    }, LONG_PRESS_MS);
  });
  root.addEventListener('pointermove', (e) => {
    if (timer && Math.hypot(e.clientX - sx, e.clientY - sy) > 10) cancel();
  });
  root.addEventListener('pointerup', (e) => {
    if (!timer) return;
    const el = target;
    cancel();
    if (!longFired && el) onTap(el, e);
  });
  root.addEventListener('pointercancel', cancel);
  root.addEventListener('contextmenu', (e) => {
    const el = e.target.closest(selector);
    if (!el) return;
    e.preventDefault();
    if (ui.reorder) return;
    if (longFired) return;
    cancel();
    longFired = true;
    onLong(el, e);
  });
}

// ---------- Modo Editar: toque edita, manter e arrastar reordena ----------

function setupReorder(root, selector, idKey, onDone, onTap, opts = {}) {
  let drag = null;
  const scroller = opts.scroller || $('#main');
  const axisX = opts.axis === 'x';   // separadores: só na horizontal
  const HOLD_MS = 250;   // toque: manter ~¼ s antes de arrastar (deslizar logo = scroll)

  const lift = () => {
    drag.lifted = true;
    ui.dragging = true;
    drag.el.classList.add('lifted');
    try { drag.el.setPointerCapture(drag.pointerId); } catch {}
    if (navigator.vibrate) navigator.vibrate(10);
  };

  const finish = () => {
    if (!drag) return;
    const { el, lifted } = drag;
    clearTimeout(drag.holdTimer);
    drag = null;
    if (!lifted) return;
    el.style.transform = '';
    el.classList.remove('lifted');
    ui.dragging = false;
    ui.justDragged = performance.now();
    onDone([...root.querySelectorAll(selector)].map((x) => x.dataset[idKey]));
  };

  root.addEventListener('pointerdown', (e) => {
    if (!ui.reorder || drag) return;
    const el = e.target.closest(selector);
    if (!el || (e.pointerType === 'mouse' && e.button !== 0)) return;
    const r = el.getBoundingClientRect();
    drag = {
      el, pointerId: e.pointerId, sx: e.clientX, sy: e.clientY,
      offX: e.clientX - r.left, offY: e.clientY - r.top,
      mouse: e.pointerType === 'mouse', lifted: false, moved: false, holdTimer: null,
    };
    if (!drag.mouse) drag.holdTimer = setTimeout(() => { if (drag && !drag.moved) lift(); }, HOLD_MS);
  });

  root.addEventListener('pointermove', (e) => {
    if (!drag || e.pointerId !== drag.pointerId) return;
    const dist = Math.hypot(e.clientX - drag.sx, e.clientY - drag.sy);
    if (!drag.lifted) {
      if (dist < 6) return;
      drag.moved = true;
      if (drag.mouse) lift();
      else { clearTimeout(drag.holdTimer); drag = null; return; } // deslizou: é scroll
    }
    e.preventDefault();
    const { el } = drag;

    const over = document.elementsFromPoint(e.clientX, e.clientY)
      .map((x) => x.closest && x.closest(selector))
      .find((x) => x && x !== el && root.contains(x));
    if (over) {
      const items = [...root.querySelectorAll(selector)];
      if (items.indexOf(el) < items.indexOf(over)) over.after(el); else over.before(el);
    }

    el.style.transform = 'none';
    const r = el.getBoundingClientRect();
    const dy = axisX ? 0 : e.clientY - drag.offY - r.top;
    el.style.transform = `translate(${e.clientX - drag.offX - r.left}px, ${dy}px) scale(1.04)`;

    const m = scroller.getBoundingClientRect();
    if (axisX) {
      if (e.clientX < m.left + 40) scroller.scrollLeft -= 12;
      else if (e.clientX > m.right - 40) scroller.scrollLeft += 12;
    } else if (e.clientY < m.top + 50) scroller.scrollTop -= 14;
    else if (e.clientY > m.bottom - 50) scroller.scrollTop += 14;
  });

  root.addEventListener('pointerup', (e) => {
    if (!drag || e.pointerId !== drag.pointerId) return;
    if (!drag.lifted && !drag.moved) {
      const el = drag.el;
      clearTimeout(drag.holdTimer);
      drag = null;
      onTap(el, e);
      return;
    }
    finish();
  });
  root.addEventListener('pointercancel', (e) => { if (drag && e.pointerId === drag.pointerId) finish(); });
}

// Durante um arrasto por toque, impedir o scroll da página.
document.addEventListener('touchmove', (e) => { if (ui.dragging) e.preventDefault(); }, { passive: false });

/*
 * v1.3.1 — Sem zoom e sem scroll onde não faz sentido.
 * - Pinça (iPad/iPhone e trackpad do Mac no Safari), Ctrl+roda (Chrome) e
 *   Cmd/Ctrl + / − / 0 não ampliam a app.
 * - Um deslize só faz scroll se começar numa zona que tem mesmo conteúdo a mais nessa direção
 *   (grelha de pads, separadores, conteúdo de uma janela). Em tudo o resto (barras, fundo,
 *   grelha que já cabe no ecrã) o ecrã não se mexe nem faz o "elástico" do iOS.
 *   O deslize lateral para mudar de setlist continua a funcionar (é feito pela própria app).
 */
(function lockZoomAndScroll() {
  const stop = (e) => { if (e.cancelable) e.preventDefault(); };
  for (const ev of ['gesturestart', 'gesturechange', 'gestureend']) document.addEventListener(ev, stop, { passive: false });
  document.addEventListener('wheel', (e) => { if (e.ctrlKey || e.metaKey) stop(e); }, { passive: false });
  document.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && ['+', '=', '-', '_', '0'].includes(e.key)) stop(e);
  });
  // (o duplo toque não amplia graças ao touch-action em styles.css; não se bloqueiam toques aqui
  //  para nunca perder um segundo toque rápido, p. ex. ◣ repetido = corte imediato)

  // Pode este elemento (ou um antepassado) fazer scroll nesta direção?
  const scrollable = (el, axis, delta) => {
    for (; el && el !== document.body && el !== document.documentElement; el = el.parentElement) {
      if (el.matches('input[type=range]')) return true; // os cursores tratam do próprio deslize
      const cs = getComputedStyle(el);
      const ov = axis === 'y' ? cs.overflowY : cs.overflowX;
      if (ov !== 'auto' && ov !== 'scroll') continue;
      if (axis === 'y') {
        if (el.scrollHeight <= el.clientHeight + 1) continue;
        if (delta > 0 && el.scrollTop <= 0) return false;                                       // já no topo
        if (delta < 0 && el.scrollTop + el.clientHeight >= el.scrollHeight - 1) return false;  // já no fim
        return true;
      }
      if (el.scrollWidth <= el.clientWidth + 1) continue;
      if (delta > 0 && el.scrollLeft <= 0) return false;
      if (delta < 0 && el.scrollLeft + el.clientWidth >= el.scrollWidth - 1) return false;
      return true;
    }
    return false;
  };

  let t0 = null; // { x, y, target, ok }
  document.addEventListener('touchstart', (e) => {
    t0 = e.touches.length === 1 ? { x: e.touches[0].clientX, y: e.touches[0].clientY, target: e.target, ok: null } : null;
  }, { passive: true });
  document.addEventListener('touchmove', (e) => {
    if (e.touches.length > 1) { stop(e); return; }                // dois dedos: nunca ampliar
    if (!t0) return;
    const t = e.touches[0];
    const dx = t.clientX - t0.x, dy = t.clientY - t0.y;
    if (t0.ok === null) {
      if (Math.abs(dx) < 3 && Math.abs(dy) < 3) return;
      const axis = Math.abs(dy) >= Math.abs(dx) ? 'y' : 'x';
      // deslize lateral na grelha de pads = mudar de setlist (a app trata; o browser não mexe)
      t0.ok = scrollable(t0.target, axis, axis === 'y' ? dy : dx);
    }
    if (!t0.ok) stop(e);
  }, { passive: false });
})();

function toggleReorder() {
  ui.reorder = !ui.reorder;
  ui.selected = new Set();
  if (ui.reorder) {
    toast(T('Modo Editar: toque = editar o pad · círculo = selecionar vários · manter e arrastar = mudar de lugar. A reprodução não é afetada.', 'Edit mode: tap = edit the pad · circle = select several · hold and drag = move. Playback is not affected.'), 6000);
  }
  render();
}

// ---------- Diálogos próprios (em vez de confirm/prompt do browser) ----------
// No iPad, os pop-ups do sistema (confirm/prompt) interrompem o áudio. Estes não.

/** Pergunta sim/não. Resolve true se o utilizador confirmar. */
function askConfirm(message, okLabel = 'OK', danger = false) {
  return new Promise((resolve) => {
    const d = $('#ask');
    d.innerHTML = `
      <form method="dialog" class="ask">
        <div class="ask-msg">${esc(message)}</div>
        <div class="ask-btns">
          <button type="button" class="btn" data-no>${T('Cancelar', 'Cancel')}</button>
          <button class="btn ${danger ? 'danger-solid' : 'primary'}" value="ok">${esc(okLabel)}</button>
        </div>
      </form>`;
    d.querySelector('[data-no]').onclick = () => d.close('no');
    d.onclick = (e) => { if (e.target === d) d.close('no'); };
    d.onclose = () => resolve(d.returnValue === 'ok');
    d.returnValue = '';
    d.showModal();
  });
}

/** Pede um texto. Resolve com o texto ou null se cancelar. */
function askText(title, value = '') {
  return new Promise((resolve) => {
    const d = $('#ask');
    d.innerHTML = `
      <form method="dialog" class="ask">
        <div class="ask-msg">${esc(title)}</div>
        <input class="ask-input" name="t" value="${esc(value)}" autocomplete="off">
        <div class="ask-btns">
          <button type="button" class="btn" data-no>${T('Cancelar', 'Cancel')}</button>
          <button class="btn primary" value="ok">OK</button>
        </div>
      </form>`;
    const input = d.querySelector('input');
    d.querySelector('form').addEventListener('submit', (e) => { e.preventDefault(); d.close('ok'); });
    d.querySelector('[data-no]').onclick = () => d.close('no');
    d.onclick = (e) => { if (e.target === d) d.close('no'); };
    d.onclose = () => resolve(d.returnValue === 'ok' ? input.value.trim() : null);
    d.returnValue = '';
    d.showModal();
    input.select();
  });
}

// ---------- Folha de opções ----------

function showSheet(title, actions, footer = '') {
  const d = $('#sheet');
  d.innerHTML = `
    <div class="sheet">
      ${title ? `<div class="sheet-title">${esc(title)}</div>` : ''}
      ${actions.map((a, i) => `<button class="btn ${a.danger ? 'danger' : ''} ${a.primary ? 'primary-green' : ''}" data-i="${i}">${esc(a.label)}</button>`).join('')}
      <button class="btn" data-i="-1">${T('Cancelar', 'Cancel')}</button>
      ${footer ? `<div class="sheet-footer">${esc(footer)}</div>` : ''}
    </div>`;
  d.onclick = (e) => {
    if (e.target === d) { d.close(); return; }
    const b = e.target.closest('[data-i]');
    if (!b) return;
    d.close();
    const a = actions[Number(b.dataset.i)];
    if (a) a.fn();
  };
  if (!d.open) d.showModal();
}

/** Escolher a setlist de destino (excluindo `excludeId`). */
/**
 * Escolher a setlist de destino (excluindo `excludeId`).
 * Inclui sempre "＋ Nova setlist…": cria-a (sem sair da setlist atual) e usa-a como destino.
 */
function pickSetlist(title, excludeId, onPick) {
  const options = state.setlists.filter((s) => s.id !== excludeId);
  showSheet(title, [
    ...options.map((s) => ({ label: s.name, fn: () => onPick(s) })),
    { label: currentVoice() ? T(`＋ Nova setlist (“${nextSetlistName()}”)`, `＋ New setlist (“${nextSetlistName()}”)`) : T('＋ Nova setlist…', '＋ New setlist…'), fn: async () => {
      // A tocar: nome automático, sem perguntar nada (não distrai nem interrompe).
      // Sem música: pergunta o nome (janela da própria app).
      let name = nextSetlistName();
      if (!currentVoice()) {
        const typed = await askText(T('Nome da nova setlist:', 'Name of the new setlist:'), name);
        if (typed === null) return;
        name = typed || name;
      }
      const s = makeSetlist(name);
      state.setlists.push(s);
      save();
      onPick(s);
      render();
    } },
  ]);
}

// ---------- Editor de pad ----------

/**
 * Editor de pad. Com `group` (vários pads selecionados no modo Editar), é o MESMO editor:
 * cada definição que mudares é aplicada a todos; o que difere entre eles aparece como
 * "vários" até lhe tocares. Nome, substituir música e "usar posição atual" não se aplicam
 * a vários e não aparecem.
 */
function openEditor(padId, ctx, group = null) {
  const pads = group ? group.map((g) => padById(g.padId)).filter(Boolean) : [padById(padId)].filter(Boolean);
  if (!pads.length) return;
  const G = pads.length > 1 || !!group;
  const first = pads[0];
  // Pad "virtual": lê do primeiro, escreve em todos
  const pad = G ? new Proxy(first, {
    set(_, k, v) { for (const p of pads) p[k] = v; return true; },
  }) : first;
  const touched = new Set();
  const norm = (k, p) => {
    switch (k) {
      case 'speed': return speedOf(p);
      case 'pitch': return semisOf(p);
      case 'crowdVolume': return crowdLevel(p);
      case 'xfadeTime': return xfadeSecsOf(p);
      case 'autoPlay': case 'crossfade': case 'loop': return !!p[k];
      case 'color': return p.color || DEFAULT_COLOR;
      default: return Number(p[k]) || 0;
    }
  };
  const mixed = (k) => G && !touched.has(k) && pads.some((p) => norm(k, p) !== norm(k, first));
  ctx = ctx || { sid: ui.view, itemId: currentSetlist().items.find((i) => i.padId === first.id)?.id };
  ui.editingPadId = first.id;
  ui.editorCtx = ctx;
  const d = $('#editor');
  const maxStart = Math.max(0.1, Math.min(...pads.map((p) => p.duration || 0)) - 0.5).toFixed(1);
  const range = (name, min, max, step, value) =>
    `<input type="range" name="${name}" min="${min}" max="${max}" step="${step}" value="${value}"><output data-out="${name}"></output>`;
  const used = setlistsUsing(first.id);
  const sharing = padsSharing(first).length;
  const inSeveral = used.length > 1;
  const anyLive = () => pads.some((p) => audio.voices.has(p.id));

  d.innerHTML = `
    <form method="dialog">
      <div class="dlg-head">
        <strong>${G ? T(`Editar ${pads.length} pads`, `Edit ${pads.length} pads`) : T('Editar pad', 'Edit pad')}</strong>
        <button class="btn" value="close">${T('Fechar', 'Close')}</button>
      </div>
      <div class="dlg-body compact">
        ${G ? `<div class="group-note">${T(`As alterações aplicam-se aos ${pads.length} pads:`, `Changes apply to all ${pads.length} pads:`)} ${pads.map((p) => esc(p.name)).join(' · ')}</div>`
          : `<label class="field"><span>${T('Nome', 'Name')}</span><input name="name" value="${esc(pad.name)}" autocomplete="off"></label>`}
        <div class="field"><span>${T('Cor', 'Colour')}</span><div class="swatches">
          ${COLOR_KEYS.map((k) => `<button type="button" class="swatch ${!mixed('color') && pad.color === k ? 'sel' : ''}" data-color="${k}" style="--c:${COLORS[k]}" aria-label="${k}"></button>`).join('')}
        </div></div>
        <label class="field"><span>Volume</span>${range('volume', 0, 100, 1, Math.round(pad.volume * 100))}</label>
        <label class="field" title="${T('Põe esta música mais forte do que o volume a 100%. Soma-se ao Ganho extra das Definições.', 'Makes this song louder than the volume at 100%. Adds to the Extra gain in Settings.')}"><span>${T('Ganho', 'Gain')}</span>${range('gainDb', 0, PAD_GAIN_MAX, 1, padGainDb(pad))}</label>
        <label class="field" title="${T('Modo Público (toque no pad a tocar): os graves mantêm-se e os médios e agudos descem, para abrir espaço às vozes do público. Mais à esquerda = desce mais.', 'Crowd mode (tap the playing pad): the bass stays and the mids and highs drop, to make room for the audience singing. Further left = drops more.')}"><span>${T('Público', 'Crowd')}</span>${range('crowdVolume', 3, 100, 1, Math.round(crowdLevel(pad) * 100))}</label>
        <div class="field fx-row">
          <span class="inline grow spd-group"><span class="lbl">${T('Velocidade', 'Speed')}</span>
            <button type="button" class="step" data-ed="spd-" title="−2%">−</button>${range('speed', 50, 150, 1, Math.round((pad.speed || 1) * 100))}<button type="button" class="step" data-ed="spd+" title="+2%">+</button></span>
          <span class="inline grow pit-group"><span class="lbl">${T('Tom', 'Pitch')}</span>
            <button type="button" class="step" data-ed="pit-" title="${T('−½ tom', '−1 semitone')}">−</button>${range('pitch', -12, 12, 1, pad.pitch || 0)}<button type="button" class="step" data-ed="pit+" title="${T('+½ tom', '+1 semitone')}">+</button></span>
          <button type="button" class="mini" data-ed="resetfx" title="${T('Repor velocidade 100% e tom 0', 'Reset speed to 100% and pitch to 0')}">↺</button>
        </div>
        <div class="field auto-row">
          <label class="inline" title="${T('Este pad começa sozinho quando a música anterior da setlist termina (ou faz fade-out)', 'This pad starts by itself when the previous song in the setlist ends (or fades out)')}">
            <input type="checkbox" name="autoPlay" ${pad.autoPlay && !mixed('autoPlay') ? 'checked' : ''}> ${T('Arrancar sozinho', 'Auto-start')}</label>
          <span class="inline grow"><span class="lbl">${T('Intervalo', 'Gap')}</span>${range('autoGap', 0, 30, 1, pad.autoGap || 0)}</span>
        </div>
        <div class="field auto-row">
          <label class="inline" title="${T('Este pad entra por cima da música que está a tocar, com cross-fade (potência constante). Com “Arrancar sozinho”, entra antes do fim da anterior.', 'This pad comes in over the song that is playing, with a cross-fade (constant power). With “Auto-start”, it comes in before the previous one ends.')}">
            <input type="checkbox" name="crossfade" ${pad.crossfade && !mixed('crossfade') ? 'checked' : ''}> Cross-fade</label>
          <span class="inline grow"><span class="lbl">${T('Duração', 'Length')}</span>${range('xfadeTime', 1, 12, 0.5, xfadeSecsOf(pad))}</span>
        </div>
        <label class="field"><span>${T('Início', 'Start')}</span>${range('startTime', 0, maxStart, 0.1, pad.startTime)}</label>
        <div class="field"><span></span><div class="inline">
          ${G ? '' : `<button type="button" class="btn sm" data-ed="usepos">${T('Usar posição atual', 'Use current position')}</button>`}
          <button type="button" class="btn sm" data-ed="zero">0:00</button>
          <label class="inline loop-lbl"><input type="checkbox" name="loop" ${pad.loop && !mixed('loop') ? 'checked' : ''}> ${T('Repetir (loop)', 'Repeat (loop)')}</label>
        </div></div>
        <label class="field"><span>Fade-in</span>${range('fadeIn', 0, 10, 0.5, pad.fadeIn)}</label>
        <label class="field"><span>Fade-out</span>${range('fadeOut', 0, 10, 0.5, pad.fadeOut)}</label>
        ${G ? `<div class="info-line">${pads.length} pads · ${fmtTotal(pads.reduce((s, p) => s + (p.duration || 0), 0))} ${T('de música', 'of music')}</div>`
          : `<div class="info-line">${fmt(pad.duration)}${pad.fileSize ? ` · ${mb(pad.fileSize)}` : ''} · Setlists: ${used.map((s) => esc(s.name)).join(', ')}${sharing ? T(` · música partilhada com ${sharing} pad(s)`, ` · song shared with ${sharing} pad(s)`) : ''}</div>`}
        <div class="row-btns">
          ${G ? '' : `<button type="button" class="btn" data-ed="replace" ${audio.voices.has(pad.id) ? 'disabled' : ''}
            title="${T('Não disponível enquanto este pad está a tocar', 'Not available while this pad is playing')}">${T('Substituir música…', 'Replace song…')}</button>`}
          <button type="button" class="btn" data-ed="moveto">${T('Mover para setlist…', 'Move to setlist…')}</button>
          <button type="button" class="btn" data-ed="addto">${T('Copiar para setlist…', 'Copy to setlist…')}</button>
        </div>
        ${G ? `<div class="row-btns">
          <button type="button" class="btn danger" data-ed="gremove">${T('Retirar desta setlist', 'Remove from this setlist')}</button>
        </div>` : `<div class="row-btns">
          <button type="button" class="btn danger" data-ed="remove" ${audio.voices.has(pad.id) ? 'disabled' : ''}
            title="${T('Não disponível enquanto este pad está a tocar', 'Not available while this pad is playing')}">${inSeveral ? T('Remover desta setlist', 'Remove from this setlist') : T('Apagar pad', 'Delete pad')}</button>
          ${inSeveral ? `<button type="button" class="btn danger" data-ed="deleteall" ${audio.voices.has(pad.id) ? 'disabled' : ''}
            title="${T('Não disponível enquanto este pad está a tocar', 'Not available while this pad is playing')}">${T('Apagar de todas', 'Delete from all')}</button>` : ''}
        </div>`}
      </div>
    </form>`;

  const form = d.querySelector('form');
  const outputs = () => {
    const out = (k, txt) => { d.querySelector(`[data-out="${k}"]`).textContent = mixed(k) ? T('vários', 'mixed') : txt; };
    out('volume', Math.round(pad.volume * 100) + '%');
    out('gainDb', dbText(padGainDb(pad)));
    out('crowdVolume', `${T('médios', 'mids')} ${Math.round(crowdEq(pad).mid)} dB`);
    out('speed', Math.round((pad.speed || 1) * 100) + '%');
    const pt = Number(pad.pitch) || 0;
    out('pitch', pt > 0 ? '+' + pt : String(pt));
    out('startTime', fmt(pad.startTime));
    out('fadeIn', Number(pad.fadeIn).toFixed(1) + ' s');
    out('fadeOut', Number(pad.fadeOut).toFixed(1) + ' s');
    out('autoGap', (pad.autoGap || 0) + ' s');
    out('xfadeTime', xfadeSecsOf(pad) + ' s');
    // Caixas com valores diferentes entre os pads: estado "misto" (traço) até lhes tocares
    for (const k of ['autoPlay', 'crossfade', 'loop']) {
      const cb = d.querySelector(`[name="${k}"]`);
      if (cb) cb.indeterminate = mixed(k);
    }
    const ap = mixed('autoPlay') ? pads.some((p) => p.autoPlay) : pad.autoPlay;
    const xf = mixed('crossfade') ? pads.some((p) => p.crossfade) : pad.crossfade;
    d.querySelector('[name="autoGap"]').disabled = !ap || (!!xf && !mixed('crossfade')); // com cross-fade não há intervalo
    d.querySelector('[name="xfadeTime"]').disabled = !xf;
    syncLock();
  };
  const live = () => (G ? anyLive() : audio.voices.get(pad.id));
  // Velocidade e tom só mudam com este pad parado (a versão em memória é calculada antes de tocar).
  const syncLock = () => {
    const locked = !!live();
    for (const sel of ['.spd-group', '.pit-group']) {
      const grp = d.querySelector(sel);
      if (!grp) continue;
      grp.classList.toggle('locked', locked);
      grp.title = locked ? (G ? T('Um dos pads está a tocar: pára-o para mudar velocidade e tom', 'One of the pads is playing: stop it to change speed and pitch') : T('Para mudar a velocidade e o tom, pára primeiro este pad', 'To change speed and pitch, stop this pad first')) : '';
      grp.querySelectorAll('input, button').forEach((x) => { x.disabled = locked; });
    }
    const rb = d.querySelector('[data-ed="resetfx"]');
    if (rb) { rb.disabled = locked; rb.title = locked ? T('Pára o pad para repor velocidade e tom', 'Stop the pad to reset speed and pitch') : T('Repor velocidade 100% e tom 0', 'Reset speed to 100% and pitch to 0'); }
  };
  // Depois de mudar velocidade/tom, prepara já a nova versão em segundo plano
  let prepT = 0;
  const prepSoon = () => {
    clearTimeout(prepT);
    prepT = setTimeout(() => {
      if (live()) return;
      for (const p of pads) if (needsFx(speedOf(p), semisOf(p))) prepareBuffer(p.fileId, speedOf(p), semisOf(p)).catch(() => {});
    }, 900);
  };
  d._syncLock = syncLock;
  outputs();
  const onField = (e) => {
    const t = e.target;
    if (!t.name) return;
    touched.add(t.name);
    if (t.name === 'speed' || t.name === 'pitch') touched.add(t.name);
    switch (t.name) {
      case 'name': pad.name = t.value; break;
      case 'volume': pad.volume = Number(t.value) / 100; pads.forEach(updateLiveVolume); break;
      case 'gainDb': pad.gainDb = Number(t.value); pads.forEach(updateLiveVolume); break;
      case 'speed':
        if (live()) { t.value = Math.round((pad.speed || 1) * 100); return; }
        pad.speed = Number(t.value) / 100;
        prepSoon();
        break;
      case 'pitch':
        if (live()) { t.value = semisOf(pad); return; }
        pad.pitch = Number(t.value);
        prepSoon();
        break;
      case 'startTime': pad.startTime = Number(t.value); break;
      case 'loop': pad.loop = t.checked; break;
      case 'fadeIn': pad.fadeIn = Number(t.value); break;
      case 'autoPlay': pad.autoPlay = t.checked; break;
      case 'autoGap': pad.autoGap = Number(t.value); break;
      case 'crossfade': pad.crossfade = t.checked; break;
      case 'xfadeTime': pad.xfadeTime = Number(t.value); break;
      case 'crowdVolume': pad.crowdVolume = Number(t.value) / 100; pads.forEach(updateLiveVolume); break;
      case 'fadeOut': pad.fadeOut = Number(t.value); break;
      default: return;
    }
    outputs();
    save();
    // Enquanto se arrasta uma barra, não redesenhar a grelha (evita trabalho a meio do áudio);
    // a grelha atualiza quando se larga a barra.
    if (e.type === 'input' && t.type === 'range') return;
    render();
  };
  form.addEventListener('input', onField);
  form.addEventListener('change', onField);

  form.addEventListener('click', (e) => {
    const sw = e.target.closest('[data-color]');
    if (sw) {
      pad.color = sw.dataset.color;
      touched.add('color');
      d.querySelectorAll('.swatch').forEach((x) => x.classList.toggle('sel', x === sw));
      save(); render();
      return;
    }
    const b = e.target.closest('button[data-ed]');
    if (!b) return;
    const s = setlistById(ctx.sid);
    const idx = s ? s.items.findIndex((i) => i.id === ctx.itemId) : -1;
    const stepFx = (kind, delta) => {
      if (live()) { toast(T('Para mudar a velocidade e o tom, pára primeiro este pad.', 'To change speed and pitch, stop this pad first.')); return; }
      touched.add(kind === 'speed' ? 'speed' : 'pitch');
      if (kind === 'speed') {
        pad.speed = clamp(Math.round((pad.speed || 1) * 100) + delta, 50, 150) / 100;
        form.elements.speed.value = Math.round(pad.speed * 100);
      } else {
        pad.pitch = clamp((Number(pad.pitch) || 0) + delta, -12, 12);
        form.elements.pitch.value = pad.pitch;
      }
      prepSoon();
      outputs(); save(); render();
    };
    switch (b.dataset.ed) {
      case 'spd-': stepFx('speed', -2); break;
      case 'spd+': stepFx('speed', 2); break;
      case 'pit-': stepFx('pitch', -1); break;
      case 'pit+': stepFx('pitch', 1); break;
      case 'resetfx':
        if (live()) return;
        pad.speed = 1; form.elements.speed.value = 100;
        pad.pitch = 0; form.elements.pitch.value = 0;
        touched.add('speed'); touched.add('pitch');
        outputs(); save(); render();
        break;
      case 'usepos': {
        const v = live();
        if (!v) { toast(T('Toca o pad primeiro.', 'Play the pad first.')); return; }
        pad.startTime = Math.round(voicePos(v) * 10) / 10;
        form.elements.startTime.value = pad.startTime;
        outputs(); save(); render();
        break;
      }
      case 'zero':
        touched.add('startTime');
        pad.startTime = 0;
        form.elements.startTime.value = 0;
        outputs(); save(); render();
        break;
      case 'replace':
        if (audio.voices.has(pad.id)) { toast(T('Para substituir a música, primeiro pára este pad.', 'To replace the song, stop this pad first.')); break; }
        ui.replaceTarget = pad.id;
        $('#replace-input').click();
        break;
      case 'moveto':
        if (G) { pickSetlist(T(`Mover ${pads.length} pads para:`, `Move ${pads.length} pads to:`), ctx.sid, (t) => { bulkMove(selectedItems(), setlistById(ctx.sid), t); d.close(); }); break; }
        pickSetlist(T('Mover para a setlist:', 'Move to setlist:'), ctx.sid, (t) => { moveItem(ctx.sid, ctx.itemId, t.id); d.close(); });
        break;
      case 'addto':
        if (G) { pickSetlist(T(`Copiar ${pads.length} pads para (os mesmos pads — alterações valem em todas):`, `Copy ${pads.length} pads to (the same pads — changes apply everywhere):`), ctx.sid, (t) => { bulkCopy(selectedItems(), t); d.close(); }); break; }
        pickSetlist(T('Copiar para setlist (o mesmo pad — alterações valem em todas):', 'Copy to setlist (the same pad — changes apply everywhere):'), ctx.sid, (t) => { addToSetlist(t.id, pad.id); openEditor(pad.id, ctx); });
        break;
      case 'gremove':
        d.close();
        bulkRemove(selectedItems(), setlistById(ctx.sid));
        break;
      case 'remove':
        if (audio.voices.has(pad.id)) { toast(T('Para apagar este pad, primeiro pára a música.', 'To delete this pad, stop the song first.')); break; }
        removeItem(ctx.sid, ctx.itemId).then((ok) => { if (ok) d.close(); });
        break;
      case 'deleteall':
        if (audio.voices.has(pad.id)) { toast(T('Para apagar este pad, primeiro pára a música.', 'To delete this pad, stop the song first.')); break; }
        deletePadEverywhere(pad.id).then((ok) => { if (ok) d.close(); });
        break;
    }
  });

  d.onclick = (e) => { if (e.target === d) d.close(); };
  d.onclose = () => { if (d.open) return; ui.editingPadId = null; ui.editorCtx = null; render(); };
  if (!d.open) d.showModal();
}

// ---------- Seleção múltipla (modo Editar) ----------

const COLOR_NAMES = { red: 'Vermelho', orange: 'Laranja', yellow: 'Amarelo', green: 'Verde', teal: 'Verde-azulado',
  blue: 'Azul', indigo: 'Índigo', purple: 'Roxo', pink: 'Rosa', gray: 'Cinzento' };

function toggleSelected(itemId) {
  if (!ui.selected) ui.selected = new Set();
  if (ui.selected.has(itemId)) ui.selected.delete(itemId); else ui.selected.add(itemId);
  render();
}

/** Itens selecionados, pela ordem em que estão na setlist. */
function selectedItems() {
  const s = currentSetlist();
  return s ? s.items.filter((i) => ui.selected && ui.selected.has(i.id)) : [];
}

/** Pads selecionados: abre o mesmo editor de um pad, aplicado a todos. */
function openBulkMenu() {
  const items = selectedItems();
  if (!items.length) return;
  openEditor(items[0].padId, { sid: ui.view, itemId: items[0].id }, items);
}

function bulkCopy(items, to) {
  let added = 0, already = 0;
  for (const it of items) {
    if (to.items.some((i) => i.padId === it.padId)) { already++; continue; }
    to.items.push({ id: uid(), padId: it.padId });
    added++;
  }
  ui.selected = new Set();
  save(); render();
  toast(T(`${added} pad(s) copiado(s) para “${to.name}”.` + (already ? ` ${already} já lá estava(m).` : ''), `${added} pad(s) copied to “${to.name}”.` + (already ? ` ${already} already there.` : '')));
}

function bulkMove(items, from, to) {
  const v = currentVoice();
  let movedPlaying = null, already = 0;
  for (const it of items) {
    const i = from.items.findIndex((x) => x.id === it.id);
    if (i < 0) continue;
    from.items.splice(i, 1);
    if (ui.cursors[from.id] > i) ui.cursors[from.id]--;
    const there = to.items.find((x) => x.padId === it.padId);
    if (there) { already++; if (v && v.padId === it.padId) movedPlaying = there; continue; } // já lá estava: não duplica
    to.items.push(it);
    if (v && v.padId === it.padId && (!ui.current || ui.current.itemId === it.id)) movedPlaying = it;
  }
  // Pad a tocar entre os movidos: a música "passa" para a setlist de destino (como ao mover um só)
  if (movedPlaying) {
    v.sid = to.id;
    ui.current = { setlistId: to.id, itemId: movedPlaying.id, padId: movedPlaying.padId };
    ui.cursors[to.id] = to.items.findIndex((x) => x.id === movedPlaying.id) + 1;
  }
  ui.selected = new Set();
  save(); render();
  toast(T(`${items.length} pad(s) movido(s) para “${to.name}”.` + (already ? ` ${already} já lá estava(m) (não ficou repetido).` : ''), `${items.length} pad(s) moved to “${to.name}”.` + (already ? ` ${already} already there (not duplicated).` : '')));
}

/** Retirar da setlist: os que só estão aqui são apagados (com a música, se nada mais a usar). O que toca fica. */
async function bulkRemove(items, s) {
  const playing = items.filter((it) => audio.voices.has(it.padId));
  const todo = items.filter((it) => !audio.voices.has(it.padId));
  if (!todo.length) { toast(T('O pad selecionado está a tocar: para o retirar, pára primeiro a música.', 'The selected pad is playing: to remove it, stop the song first.')); return; }
  const lonely = todo.filter((it) => !state.setlists.some((x) => x.items.some((i) => i.padId === it.padId && i.id !== it.id)));
  let msg = T(`Retirar ${todo.length} pad(s) de “${s.name}”?`, `Remove ${todo.length} pad(s) from “${s.name}”?`);
  if (lonely.length) msg += T(`\n\n${lonely.length} não está(ão) em mais nenhuma setlist e será(ão) apagado(s), com a música se nenhum outro pad a usar.`, `\n\n${lonely.length} not in any other setlist and will be deleted, with the song if no other pad uses it.`);
  if (playing.length) msg += T(`\n\nO pad que está a tocar fica (pára-o primeiro para o retirar).`, `\n\nThe playing pad stays (stop it first to remove it).`);
  if (!(await askConfirm(msg, T('Retirar', 'Remove'), true))) return;
  let freedBytes = 0;
  for (const it of todo) {
    const i = s.items.findIndex((x) => x.id === it.id);
    if (i < 0) continue;
    const isLonely = lonely.includes(it);
    if (isLonely) {
      const pad = padById(it.padId);
      if (deletePadNow(it.padId) && pad) freedBytes += pad.fileSize || 0;
    } else {
      s.items.splice(i, 1);
      if (ui.cursors[s.id] > i) ui.cursors[s.id]--;
    }
  }
  ui.selected = new Set();
  save(); render();
  toast(T(`${todo.length} pad(s) retirado(s).` + (freedBytes ? ` ${mb(freedBytes)} libertados.` : ''), `${todo.length} pad(s) removed.` + (freedBytes ? ` ${mb(freedBytes)} freed.` : '')));
}

/** Separador "Instruções" do ⋯: toques, controlos e gestos. */
function helpHTML() {
  const sec = (title, rows) => `<div class="set-section">${title}</div>
    <div class="help-list">${rows.map(([k, v]) => `<div class="help-row"><span class="help-k">${k}</span><span class="help-v">${v}</span></div>`).join('')}</div>`;
  if (LANG === 'en') return [
    sec('Pads', [
      ['Tap', 'Plays the song. The one that was playing stops at once.'],
      ['Tap the playing pad', '<b>Crowd mode</b>: the bass (kick, bass guitar) stays and the mids and highs drop, making room for the audience singing. Tap again to go back to normal.'],
      ['Tap a paused pad', 'Resumes where it stopped.'],
      ['Tap during a fade-out', 'Reverts the fade: the volume goes back to where it was and the song carries on.'],
      ['Tap an amber pad', 'The same song is playing in another setlist: takes you there.'],
      ['Long press', 'Opens the pad editor (name, colour, volume, gain, Crowd, speed, pitch, auto-play, start, fades…).'],
      ['Pad with cross-fade', 'Option in the editor (with length). If you play it while another song is playing, it comes in over it with a cross-fade instead of cutting it. With “Auto-start”, it comes in before the previous one ends (ignoring the silence at the end).'],
      ['Speed and pitch', 'Changed in the editor with the pad stopped; the new version is calculated before playing, in high quality.'],
      ['Accidental double tap', 'Two taps less than 0.7 s apart count as one.'],
      ['Pad +', 'Imports songs from the Files app (you can pick several). With “Confirm before importing” (⋯ → Settings), a list shows each song’s full name, all ticked: untick the ones you don’t want and tap Import. On a Mac you can also drag files onto the pad area.'],
    ]),
    sec('Pad colours and signs', [
      ['Green', 'Playing (the light runs around it).'],
      ['Faded green', 'Playing in Crowd mode.'],
      ['Orange', 'Fading out.'],
      ['Red', 'Preparing the song: a moment; with speed or pitch changed, a few seconds (shows the %).'],
      ['Amber (light only)', 'Copy of the song that is playing somewhere else.'],
      ['Breathing white', '<b>Up next</b>: will start by itself (auto-play).'],
      ['Orange + countdown', 'Starts in N s; the pad outline fills (clockwise) until it starts.'],
      ['▶ on the number', 'It is the next one in the setlist.'],
      ['PLAYED', 'Already played in this session.'],
      ['⤨ 4s', 'The pad comes in with a cross-fade (4 s).'],
    ]),
    sec('Bottom bar', [
      ['▶', 'Resumes from pause; if nothing is playing, plays the next one in the setlist.'],
      ['⏸', 'Pause. Resume at the same point with ▶ or by tapping the pad.'],
      ['■', 'Stops at once. Does not trigger auto-play.'],
      ['◣', 'Fade-out. Again during the fade: cuts at once.'],
      ['◣◢ (orange/green)', 'Cross-fade now to the next song in the setlist (constant power): the current one goes down while the next one comes up. Length: the next pad’s, if it has cross-fade, otherwise 4 s.'],
      ['Time bar', 'Drag to change the position in the song.'],
      ['Clock', 'Tap: switches between the current time and the concert duration. The concert starts after 8 min of music played, adding up all songs, finished or not (pauses don’t count). The duration counts from the start of the first of those songs. It ends by itself after 1 h without music, and starts over if you close the app. Restart: ⋯ → Settings.'],
    ]),
    sec('Top bar', [
      ['Tabs', 'Setlists, with number of songs and duration. The green light on a tab shows where something is playing.'],
      [`<span class="help-sz">${$('#size-minus').innerHTML}${$('#size-plus').innerHTML}</span>`, 'Pad size, smaller or bigger: 3 steps below the default and 3 above.'],
      ['🔊', 'Master volume. If 100% is not enough, ⋯ → Settings → Extra gain adds up to 6 dB to every song. For a single song, use Gain in the pad editor (up to 6 dB); the two add up.'],
      ['✎ Edit', 'Edit mode: tap opens the editor; hold and drag reorders pads and tabs. The circle in the corner of each pad selects several: with pads selected, tapping one of them (or “Options…”) opens the same pad editor, applied to all (what differs shows as “mixed”), with move, copy and remove.'],
      ['⟳ Update', 'Appears when there is a new version (only updates with nothing playing).'],
    ]),
    sec('Gestures', [
      ['Swipe sideways', 'On the pad area: next setlist (finger to the left) or previous (to the right).'],
      ['Swipe up/down', 'Scrolls through the setlist’s pads (only when they don’t all fit on the screen).'],
      ['Zoom', 'Turned off: pinching or double-tapping doesn’t zoom the app. The top and bottom bars don’t move.'],
      ['Hold and drag', 'In Edit mode: moves pads and tabs.'],
    ]),
  ].join('');
  return [
    sec('Pads', [
      ['Toque', 'Toca a música. A que estava a tocar pára de imediato.'],
      ['Toque no pad a tocar', '<b>Modo Público</b>: os graves (bombo, baixo) mantêm-se e os médios e agudos descem, abrindo espaço às vozes do público. Outro toque volta ao normal.'],
      ['Toque no pad em pausa', 'Retoma no ponto onde parou.'],
      ['Toque durante o fade-out', 'Reverte o fade: o volume volta ao que estava e a música continua.'],
      ['Toque num pad âmbar', 'A mesma música está a tocar noutra setlist: vai até ela.'],
      ['Toque longo', 'Abre o editor do pad (nome, cor, volume, ganho, Público, velocidade, tom, auto-play, início, fades…).'],
      ['Pad com cross-fade', 'Opção no editor (com duração). Ao tocá-lo com outra música a tocar, entra por cima dela com cross-fade em vez de a cortar. Com “Arrancar sozinho”, entra antes do fim da anterior (ignora o silêncio final).'],
      ['Velocidade e tom', 'Mudam-se no editor com o pad parado; a versão nova é calculada antes de tocar, com alta qualidade.'],
      ['Duplo toque sem querer', 'Dois toques em menos de 0,7 s contam como um só.'],
      ['Pad +', 'Importa músicas da app Ficheiros (podes escolher várias). Com “Confirmar antes de importar” (⋯ → Definições), aparece a lista com o nome completo de cada uma, todas marcadas: desmarca as que não queres e toca em Importar. No Mac também podes arrastar ficheiros para a zona dos pads.'],
    ]),
    sec('Cores e sinais dos pads', [
      ['Verde', 'A tocar (a luz roda à volta).'],
      ['Verde esbatido', 'A tocar em modo Público.'],
      ['Laranja', 'A fazer fade-out.'],
      ['Vermelho', 'A preparar a música: um instante; com velocidade ou tom alterados, uns segundos (mostra a %).'],
      ['Âmbar (só a luz)', 'Cópia da música que está a tocar noutro sítio.'],
      ['Branco a respirar', '<b>A seguir</b>: vai arrancar sozinho (auto-play).'],
      ['Laranja + contagem', 'Arranca em N s; o contorno do pad enche (sentido dos ponteiros do relógio) até ao arranque.'],
      ['▶ no número', 'É o próximo da setlist.'],
      ['PLAYED', 'Já tocou nesta sessão.'],
      ['⤨ 4s', 'O pad entra com cross-fade (4 s).'],
    ]),
    sec('Barra de baixo', [
      ['▶', 'Retoma a pausa; se nada estiver a tocar, toca o próximo da setlist.'],
      ['⏸', 'Pausa. Retoma no mesmo ponto com ▶ ou com um toque no pad.'],
      ['■', 'Pára já. Não dispara o auto-play.'],
      ['◣', 'Fade-out. Outra vez durante o fade: corta logo.'],
      ['◣◢ (laranja/verde)', 'Cross-fade já para a próxima música da setlist (potência constante): a atual desce enquanto a seguinte sobe. Duração: a do pad seguinte, se tiver cross-fade, senão 4 s.'],
      ['Barra de tempo', 'Arrasta para mudar a posição da música.'],
      ['Relógio', 'Toque: alterna entre a hora atual e a duração do concerto. O concerto começa ao fim de 8 min de música tocada, somando todas as músicas, terminadas ou não (as pausas não contam). A duração conta desde o início da primeira dessas músicas. Termina sozinho após 1 h sem música e recomeça se fechares a app. Recomeçar: ⋯ → Definições.'],
    ]),
    sec('Barra de cima', [
      ['Separadores', 'Setlists, com nº de músicas e duração. A luz verde no separador mostra onde está a tocar.'],
      [`<span class="help-sz">${$('#size-minus').innerHTML}${$('#size-plus').innerHTML}</span>`, 'Tamanho dos pads, mais pequenos ou maiores: 3 passos abaixo do padrão e 3 acima.'],
      ['🔊', 'Volume geral. Se 100% não chegar, ⋯ → Definições → Ganho extra soma até 6 dB a todas as músicas. Para uma só música, usa o Ganho no editor do pad (até 6 dB); os dois somam-se.'],
      ['✎ Editar', 'Modo edição: toque abre o editor; manter e arrastar muda a ordem dos pads e dos separadores. O círculo no canto de cada pad seleciona vários: com pads selecionados, tocar num deles (ou em “Opções…”) abre o mesmo editor de um pad, aplicado a todos (o que difere aparece como “vários”), com mover, copiar e retirar.'],
      ['⟳ Atualizar', 'Aparece quando há uma versão nova (só atualiza com nada a tocar).'],
    ]),
    sec('Gestos', [
      ['Deslizar para o lado', 'Na zona dos pads: setlist seguinte (dedo para a esquerda) ou anterior (para a direita).'],
      ['Deslizar para cima/baixo', 'Percorre os pads da setlist (só quando não cabem todos no ecrã).'],
      ['Zoom', 'Desligado: a pinça e o duplo toque não ampliam a app. As barras de cima e de baixo não se mexem.'],
      ['Manter e arrastar', 'No modo Editar: muda pads e separadores de lugar.'],
    ]),
  ].join('');
}

/**
 * ⋯ Definições — janela no mesmo estilo do editor dos pads: opções (ligar/desligar),
 * ações e informação. Novas definições da app entram na secção "Definições".
 */
async function openMenu() {
  const d = $('#settings');
  const files = new Map();
  for (const p of state.pads) files.set(p.fileId, p.fileSize || 0);
  const total = [...files.values()].reduce((a, b) => a + b, 0);
  const dg = audio.diag;
  const ready = [...bufCache.values()].filter((e) => e.buf).length;
  let storage = '';
  try {
    const est = await navigator.storage?.estimate?.();
    if (est) {
      const gb = (n) => (n / 1073741824).toFixed(2) + ' GB';
      storage = `${gb(est.usage || 0)} ${T('de', 'of')} ${gb(est.quota || 0)}`;
    }
  } catch {}
  const row = (label, value) => `<div class="info-row"><span>${label}</span><span>${value}</span></div>`;

  d.innerHTML = `
    <form method="dialog">
      <div class="dlg-head">
        <div class="set-tabs" role="tablist">
          <button type="button" role="tab" data-tab="set">${T('Definições', 'Settings')}</button>
          <button type="button" role="tab" data-tab="help">${T('Instruções', 'Instructions')}</button>
        </div>
        <button class="btn" value="close">${T('Fechar', 'Close')}</button>
      </div>
      <div class="dlg-body compact settings help-pane" data-pane="help">${helpHTML()}</div>
      <div class="dlg-body compact settings" data-pane="set">
        <div class="set-section">${T('Definições', 'Settings')}</div>
        <div class="set-row lang-row">
          <span class="set-text"><strong>Idioma · Language</strong>
            <small>${T('Língua dos textos da app. Fica guardada neste aparelho.', 'Language of the app’s texts. Saved on this device.')}</small></span>
          <div class="set-tabs lang-seg" role="radiogroup" aria-label="Idioma · Language">
            <button type="button" role="radio" data-lang="pt" class="${LANG === 'pt' ? 'sel' : ''}" aria-checked="${LANG === 'pt'}">Português</button>
            <button type="button" role="radio" data-lang="en" class="${LANG === 'en' ? 'sel' : ''}" aria-checked="${LANG === 'en'}">English</button>
          </div>
        </div>
        <div class="set-row lang-row">
          <span class="set-text"><strong>${T('Ganho extra', 'Extra gain')}</strong>
            <small>${T('Som mais forte do que o volume a 100%, com proteção contra distorção. Vale para todas as músicas.', 'Louder than the volume at 100%, with protection against distortion. Applies to every song.')}</small></span>
          <span class="set-range"><input type="range" name="boostDb" min="0" max="${BOOST_MAX}" step="1" value="${state.boostDb}" aria-label="${T('Ganho extra', 'Extra gain')}"><output data-out="boostDb">${dbText(state.boostDb)}</output></span>
        </div>
        <label class="set-toggle">
          <span class="set-text"><strong>${T('Luz ao ritmo da música', 'Light to the beat')}</strong>
            <small>${T('A luz do pad que está a tocar e o halo à volta ficam mais fortes nos momentos intensos.', 'The light on the playing pad and the glow around it get stronger in the intense moments.')}</small></span>
          <input type="checkbox" name="pulseLight" ${state.pulseLight ? 'checked' : ''}>
        </label>
        <label class="set-toggle">
          <span class="set-text"><strong>${T('Confirmar antes de importar', 'Confirm before importing')}</strong>
            <small>${T('Depois de escolheres as músicas, mostra a lista com o nome completo de cada uma, para escolheres as que entram.', 'After you pick the songs, shows the list with each one’s full name, so you can choose which ones go in.')}</small></span>
          <input type="checkbox" name="importConfirm" ${state.importConfirm ? 'checked' : ''}>
        </label>

        <div class="set-section">${T('Ações', 'Actions')}</div>
        <div class="set-actions">
          <div class="set-row">
            <span class="set-text"><strong>${T('Verificar atualizações', 'Check for updates')}</strong><small>${T('Tens a', 'You have')} v${esc(APP_LABEL)}.</small></span>
            <button type="button" class="btn" data-set="update">${T('Verificar', 'Check')}</button>
          </div>
          <div class="set-row">
            <span class="set-text"><strong>${T('Cor padrão em todos os pads', 'Default colour on all pads')}</strong><small>${T('Todos os pads, de todas as setlists, ficam na cor padrão.', 'All pads, in every setlist, go back to the default colour.')}</small></span>
            <button type="button" class="btn" data-set="color">${T('Aplicar', 'Apply')}</button>
          </div>
          <div class="set-row">
            <span class="set-text"><strong>${T('Limpar marcas “Played”', 'Clear “Played” marks')}</strong><small>${T('Em todas as setlists.', 'In every setlist.')}</small></span>
            <button type="button" class="btn" data-set="played">${T('Limpar', 'Clear')}</button>
          </div>
          <div class="set-row">
            <span class="set-text"><strong>${T('Recomeçar contagem do concerto', 'Restart concert timer')}</strong><small>${T('Volta a começar ao fim de 8 min de música tocada.', 'Starts again after 8 min of music played.')}</small></span>
            <button type="button" class="btn" data-set="concert">${T('Recomeçar', 'Restart')}</button>
          </div>
        </div>

        <div class="set-section">${T('Informação', 'Information')}</div>
        <div class="set-info">
          ${row(T('Versão', 'Version'), 'v' + esc(APP_LABEL))}
          ${row(T('Músicas guardadas', 'Saved songs'), `${files.size} · ${mb(total)} · ${state.pads.length} pad(s)`)}
          ${storage ? row(T('Espaço usado pelo browser', 'Space used by the browser'), storage) : ''}
          ${row(T('Velocidade e tom', 'Speed and pitch'), audio.stretchEngine === 'wsola' ? T('método simples (o principal não arrancou)', 'simple method (the main one did not start)') : audio.stretchEngine ? T('Signalsmith Stretch (alta qualidade)', 'Signalsmith Stretch (high quality)') : T('Signalsmith Stretch (ainda não usado)', 'Signalsmith Stretch (not used yet)'))}
          ${row(T('Desde que a app abriu', 'Since the app opened'), T(`tocadas ${dg.plays} · esperaram pela preparação ${dg.waited} · interrupções ${dg.interrupted} · motor reiniciado ${dg.rebuilds || 0} · prontas em memória ${ready}`, `played ${dg.plays} · waited for preparation ${dg.waited} · interruptions ${dg.interrupted} · engine restarted ${dg.rebuilds || 0} · ready in memory ${ready}`))}
        </div>

        <div class="sheet-footer">Palco v${esc(APP_LABEL)} · Designed and Developed by ${esc(AUTHOR)}</div>
      </div>
    </form>`;

  d.oninput = (e) => {
    if (e.target.name !== 'boostDb') return;
    setBoost(e.target.value);
    d.querySelector('[data-out="boostDb"]').textContent = dbText(state.boostDb);
  };
  d.onchange = (e) => {
    const t = e.target;
    if (t.name === 'pulseLight') {
      state.pulseLight = t.checked;
      save();
      applyPulseSetting();
    }
    if (t.name === 'importConfirm') {
      state.importConfirm = t.checked;
      save();
    }
  };
  const showTab = (t) => {
    ui.settingsTab = t;
    d.querySelectorAll('[data-tab]').forEach((b) => b.classList.toggle('sel', b.dataset.tab === t));
    d.querySelectorAll('[data-pane]').forEach((p) => { p.hidden = p.dataset.pane !== t; });
  };
  showTab('set'); // abre sempre em Definições
  d.onclick = (e) => {
    if (e.target === d) { d.close(); return; } // toque fora da janela: fecha
    const tb = e.target.closest('[data-tab]');
    if (tb) { showTab(tb.dataset.tab); return; }
    const lb = e.target.closest('[data-lang]');
    if (lb) { if (lb.dataset.lang !== LANG) { setLanguage(lb.dataset.lang); openMenu(); } return; }
    const b = e.target.closest('[data-set]');
    if (!b) return;
    switch (b.dataset.set) {
      case 'update': checkForUpdate(true); break; // o resultado aparece por cima; as Definições ficam abertas
      case 'color':
        state.pads.forEach((p) => { p.color = DEFAULT_COLOR; });
        save(); render(); toast(T('Todos os pads na cor padrão.', 'All pads back to the default colour.'));
        break;
      case 'played':
        state.played = []; save(); render(); toast(T('Marcas “Played” limpas em todas as setlists.', '“Played” marks cleared in every setlist.'));
        break;
      case 'concert':
        resetConcert();
        break;
    }
  };
  if (!d.open) d.showModal(); // ao mudar de idioma, a janela é redesenhada já aberta
}

/** Muda o idioma da app (sem recarregar: o que está a tocar continua). Guardado no aparelho. */
function setLanguage(lang) {
  if (!LANGS.includes(lang)) return;
  LANG = lang;
  try { localStorage.setItem('palco-lang', lang); } catch {}
  applyStaticTexts();
  if (!$('#btn-update').hidden) showUpdateButton();
  render();
}

/** Textos fixos do index.html (barra de cima, barra de baixo, botões). */
function applyStaticTexts() {
  document.documentElement.lang = T('pt-PT', 'en');
  const set = (sel, attrs) => {
    const el = $(sel);
    if (!el) return;
    for (const [k, v] of Object.entries(attrs)) {
      if (k === 'text') el.textContent = v; else el.setAttribute(k, v);
    }
  };
  set('.edit-badge', { text: T('✎ MODO EDIÇÃO', '✎ EDIT MODE') });
  set('.sizer', { title: T('Tamanho dos pads', 'Pad size') });
  set('#size-minus', { 'aria-label': T('Pads mais pequenos', 'Smaller pads') });
  set('#size-plus', { 'aria-label': T('Pads maiores', 'Bigger pads') });
  set('label.vol', { title: T('Volume geral', 'Master volume') });
  set('#btn-reorder', { title: T('Modo Editar: toque edita, arrastar muda a ordem', 'Edit mode: tap edits, drag changes the order') });
  set('#btn-menu', { title: T('Mais opções', 'More options') });
  set('.transport', { 'aria-label': T('Reprodução', 'Playback') });
  set('#t-play', { title: T('Tocar / retomar (toca o próximo da setlist)', 'Play / resume (plays the next one in the setlist)'), 'aria-label': T('Tocar', 'Play') });
  set('#t-pause', { title: T('Pausa / retomar', 'Pause / resume'), 'aria-label': T('Pausa', 'Pause') });
  set('#t-stop', { title: T('Parar já', 'Stop now'), 'aria-label': T('Parar', 'Stop') });
  set('#t-fade', { title: T('Fade out. Repetir = corte imediato.', 'Fade out. Again = cut at once.') });
  set('#t-xfade', { title: T('Cross-fade para a próxima música', 'Cross-fade to the next song') });
  set('#tl', { 'aria-label': T('Posição na música', 'Position in the song') });
  set('#clock', { 'aria-label': T('Hora atual', 'Current time') });
  const ub = $('#btn-update');
  if (ub && ub.hidden) { ub.textContent = T('⟳ Atualizar', '⟳ Update'); ub.title = T('Há uma versão nova da app', 'There is a new version of the app'); }
}

// =====================================================================
// Ligações de eventos
// =====================================================================

function wire() {
  // Desbloquear o áudio no primeiro gesto (fase de captura = corre primeiro).
  for (const ev of ['pointerup', 'touchend', 'click', 'keydown']) {
    document.addEventListener(ev, unlockAudio, { capture: true });
  }

  setupClock();
  applyPulseSetting();

  // Deslize horizontal na zona dos pads: setlist anterior / seguinte
  setupSwipe($('#main'));

  // Separadores (setlists)
  $('#tabs').addEventListener('click', (e) => {
    if (ui.justDragged && performance.now() - ui.justDragged < 400) return; // clique no fim de um arrasto
    const b = e.target.closest('[data-view]');
    if (!b) return;
    if (b.dataset.view === 'new') { newSetlist(); return; }
    if (b.dataset.view === ui.view) return;
    const from = state.setlists.findIndex((x) => x.id === ui.view);
    const to = state.setlists.findIndex((x) => x.id === b.dataset.view);
    showSetlist(b.dataset.view, to > from ? 1 : -1); // mesma transição que o deslize
  });

  // Modo Editar: arrastar os separadores muda a ordem das setlists
  setupReorder($('#tabs'), '.tab.sl', 'view', (ids) => {
    const byId = new Map(state.setlists.map((x) => [x.id, x]));
    state.setlists = ids.map((id) => byId.get(id)).filter(Boolean);
    save();
    render();
  }, (el) => { ui.view = el.dataset.view; render(); }, { scroller: $('#tabs'), axis: 'x' });

  // Barra superior
  const master = $('#master');
  master.value = Math.round(state.masterVolume * 100);
  master.addEventListener('input', () => setMasterVolume(Number(master.value) / 100));
  $('#size-minus').addEventListener('click', () => changePadSize(-1));
  $('#size-plus').addEventListener('click', () => changePadSize(1));
  applyPadSize();
  $('#btn-reorder').addEventListener('click', toggleReorder);
  $('#btn-menu').addEventListener('click', openMenu);
  $('#btn-update').addEventListener('click', doUpdate);

  // Barra inferior
  $('#t-play').addEventListener('click', transportPlay);
  $('#t-pause').addEventListener('click', transportPause);
  $('#t-stop').addEventListener('click', stopAllNow);
  $('#t-xfade').addEventListener('click', () => {
    const now = performance.now();
    if (now - (ui.lastXfTap || 0) < DOUBLE_TAP_MS) return; // duplo toque sem querer: só um
    ui.lastXfTap = now;
    crossfadeNow();
  });
  $('#t-fade').addEventListener('click', () => {
    // ◣ duas vezes muito depressa cortaria a música: o 2.º toque só conta depois de 0,7 s.
    const now = performance.now();
    if (now - (ui.lastFadeTap || 0) < DOUBLE_TAP_MS) return;
    ui.lastFadeTap = now;
    fadeOutCurrent();
  });
  const tl = $('#tl');
  tl.addEventListener('input', scrubPreview);
  tl.addEventListener('change', scrubCommit);
  tl.addEventListener('pointerup', () => { if (ui.scrubbing) scrubCommit(); });

  // Ficheiros
  $('#file-input').addEventListener('change', (e) => {
    const files = e.target.files;
    if (files && files.length) startImport([...files]); // copiar já: limpar o campo esvazia a lista
    e.target.value = '';
  });
  $('#replace-input').addEventListener('change', (e) => {
    const f = e.target.files && e.target.files[0];
    if (f && ui.replaceTarget) replacePadAudio(ui.replaceTarget, f);
    e.target.value = '';
  });

  const main = $('#main');

  // Pads: toque = tocar (o anterior pára) / modo Público se já estiver a tocar; toque longo = editar
  setupPress(main, '.pad',
    (el, e) => {
      const pad = padById(el.dataset.pad);
      if (!pad) return;
      // Duplo toque sem querer (p. ex. vibração do palco): conta só o primeiro.
      const now = performance.now();
      if (ui.lastTap && ui.lastTap.padId === pad.id && now - ui.lastTap.at < DOUBLE_TAP_MS) return;
      ui.lastTap = { padId: pad.id, at: now };
      const v = audio.voices.get(pad.id);
      if (v && el.classList.contains('echo')) { goToPlaying(); return; } // "eco": ir ter com o pad que toca
      if (v && v.paused) resumeVoice(v);
      else if (v && v.xfadeOut) return;             // a sair num cross-fade: não mexe
      else if (v && v.stopping) revertFade(v);      // toque durante o fade-out (◣): reverte-o
      else if (v && !v.preparing) toggleCrowd(v);   // modo Público ↔ volume normal (fade-out só no ◣)
      else {
        // Pad com cross-fade ligado: entra por cima da música atual em vez de a cortar
        const cv = currentVoice();
        const xf = pad.crossfade && cv && !cv.paused && !cv.preparing ? xfadeSecsOf(pad) : 0;
        playItem(ui.view, Number(el.dataset.index), xf ? { crossfade: xf } : {});
      }
    },
    (el) => openEditor(el.dataset.pad, { sid: ui.view, itemId: el.dataset.item }));

  // Modo Editar: toque = editar; manter e arrastar = mudar a ordem na setlist
  setupReorder(main, '.pad', 'item', (ids) => {
    const s = currentSetlist();
    const byId = new Map(s.items.map((i) => [i.id, i]));
    const nextId = s.items[nextIndex(s.id)]?.id;
    s.items = ids.map((id) => byId.get(id)).filter(Boolean);
    if (nextId) ui.cursors[s.id] = s.items.findIndex((i) => i.id === nextId);
    save();
    render();
  }, (el, e) => {
    // Modo Editar: o círculo seleciona; com seleção, tocar num pad selecionado abre as ações em grupo
    const id = el.dataset.item;
    if (e && e.target && e.target.closest && e.target.closest('.sel-box')) { toggleSelected(id); return; }
    if (ui.selected && ui.selected.size) {
      // Com seleção, os toques são para o grupo: só um pad selecionado abre as opções conjuntas
      if (ui.selected.has(id)) openBulkMenu();
      else toast(T('Há pads selecionados: toca num deles (ou em “Opções”) para as ações em grupo, ou no círculo para juntar este.', 'Some pads are selected: tap one of them (or “Options”) for group actions, or the circle to add this one.'), 3500);
      return;
    }
    openEditor(el.dataset.pad, { sid: ui.view, itemId: id });
  });

  // Controlos da setlist
  main.addEventListener('click', (e) => {
    const b = e.target.closest('button[data-act]');
    if (!b) return;
    if (['rename-setlist', 'clear-setlist', 'delete-setlist'].includes(b.dataset.act) && setlistBusy(ui.view)) {
      toast(T('Não disponível enquanto está a tocar uma música desta setlist.', 'Not available while a song from this setlist is playing.'));
      return;
    }
    switch (b.dataset.act) {
      case 'sel-all': ui.selected = new Set(currentSetlist().items.map((i) => i.id)); render(); return;
      case 'sel-clear': ui.selected = new Set(); render(); return;
      case 'sel-opts': openBulkMenu(); return;
      case 'clear-setlist': clearSetlist(ui.view); break;
      case 'rename-setlist': {
        const s = currentSetlist();
        askText(T('Nome da setlist:', 'Setlist name:'), s.name).then((name) => {
          if (name) { s.name = name; save(); render(); }
        });
        break;
      }
      case 'delete-setlist': deleteSetlist(ui.view); break;
    }
  });
  // Arrastar ficheiros (Mac)
  let dragDepth = 0;
  document.addEventListener('dragenter', (e) => { e.preventDefault(); dragDepth++; document.body.classList.add('dragging'); });
  document.addEventListener('dragleave', () => { if (--dragDepth <= 0) { dragDepth = 0; document.body.classList.remove('dragging'); } });
  document.addEventListener('dragover', (e) => e.preventDefault());
  document.addEventListener('drop', (e) => {
    e.preventDefault();
    dragDepth = 0;
    document.body.classList.remove('dragging');
    const files = [...(e.dataTransfer?.files || [])];
    if (files.length) startImport(files);
  });

  // Ao voltar à app: retomar o áudio e o bloqueio de ecrã
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') { audio.wasHidden = true; return; }
    if (!audio.unlocked) return;
    // Voltou do segundo plano: o motor de som é reconstruído no próximo toque
    // em que nada esteja a tocar (se algo estiver a tocar, é porque o som está a funcionar).
    if (audio.wasHidden) { audio.needsRebuild = true; audio.wasHidden = false; }
    if (audio.ctx && audio.ctx.state !== 'running') audio.ctx.resume().catch(() => {});
    requestWakeLock();
  });
  window.addEventListener('pageshow', (e) => { if (e.persisted && audio.unlocked) audio.needsRebuild = true; });
}

// =====================================================================
// Arranque
// =====================================================================

// ---------- Atualizações ----------

let swReg = null;
let serverLabel = null;

/**
 * Regista o service worker e procura versões novas (ao abrir e sempre que a app
 * volta a ficar visível). Quando uma versão nova fica instalada, aparece o botão
 * verde "Atualizar" na barra de cima — não interrompe o que está a tocar.
 */
function setupUpdates() {
  if (!('serviceWorker' in navigator) || location.protocol === 'file:') return;
  const hadController = !!navigator.serviceWorker.controller;
  navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' })
    .then((reg) => { swReg = reg; checkForUpdate(false); })
    .catch(() => {});
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (hadController) showUpdateButton();
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') checkForUpdate(false);
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Versão publicada no servidor (lida do sw.js, sem cache). */
async function serverVersion() {
  const resp = await fetch('sw.js?check=' + Date.now(), { cache: 'no-store' });
  if (!resp.ok) throw new Error(T('servidor respondeu ', 'server answered ') + resp.status);
  const text = await resp.text();
  const m = text.match(/palco-v(\d+)/);
  const l = text.match(/LABEL:\s*([\d.]+)/);
  serverLabel = l ? l[1] : null;
  return m ? Number(m[1]) : null;
}

/** Versão mais recente já descarregada para este dispositivo. */
async function newestCachedVersion() {
  const keys = await caches.keys();
  return Math.max(0, ...keys.map((k) => Number((k.match(/^palco-v(\d+)$/) || [])[1] || 0)));
}

/** Etiqueta (ex.: "1.1.2") da versão nova já descarregada, lida da cópia guardada. */
async function newestCachedLabel() {
  try {
    const keys = (await caches.keys()).filter((k) => /^palco-v\d+$/.test(k));
    if (!keys.length) return null;
    const newest = keys.sort((x, y) => Number(y.slice(7)) - Number(x.slice(7)))[0];
    const cache = await caches.open(newest);
    const resp = (await cache.match('./app.js')) || (await cache.match('app.js'));
    if (!resp) return null;
    const m = (await resp.text()).match(/const APP_LABEL = '([^']+)'/);
    return m ? m[1] : null;
  } catch { return null; }
}

/** Botão "Atualizar" com a versão nova (ex.: "⟳ Atualizar para v1.1.2"). */
async function showUpdateButton() {
  const b = $('#btn-update');
  const label = (await newestCachedLabel()) || serverLabel; // a cópia descarregada é a que vai entrar
  if (label) serverLabel = label;
  const was = !b.hidden;
  b.innerHTML = label
    ? `<span class="upd-full">${T('⟳ Atualizar para', '⟳ Update to')} v${esc(label)}</span><span class="upd-short">⟳ v${esc(label)}</span>`
    : T('⟳ Atualizar', '⟳ Update');
  b.title = label ? T(`Versão nova disponível: v${label} (tens a v${APP_LABEL})`, `New version available: v${label} (you have v${APP_LABEL})`) : T('Há uma versão nova da app', 'There is a new version of the app');
  b.hidden = false;
  if (!was) {
    toast(label ? T(`Nova versão do Palco disponível: v${label} (tens a v${APP_LABEL}). Toca em “Atualizar” quando quiseres.`, `New Palco version available: v${label} (you have v${APP_LABEL}). Tap “Update” whenever you like.`)
      : T('Há uma nova versão do Palco. Toca em “Atualizar” quando quiseres.', 'There is a new Palco version. Tap “Update” whenever you like.'), 6000);
  }
}

/** Só atualiza quando não está nada a tocar (o utilizador volta a tocar em Atualizar). */
function doUpdate() {
  if (currentVoice()) {
    toast(T('Não é possível atualizar com uma música a tocar. Quando nada estiver a tocar, toca de novo em “Atualizar”.', 'Can’t update while a song is playing. When nothing is playing, tap “Update” again.'), 6000);
    return;
  }
  location.reload();
}

/** Janela "versão pronta" com o botão para atualizar já. */
function showReadySheet() {
  const v = serverLabel ? 'v' + serverLabel : null;
  showSheet(T(`Versão ${v || 'nova'} pronta (tens a v${APP_LABEL}).`, `${v ? 'Version ' + v : 'New version'} ready (you have v${APP_LABEL}).`),
    [{ label: T(`⟳ Atualizar para ${v || 'a versão nova'}`, `⟳ Update to ${v || 'the new version'}`), fn: doUpdate, primary: true }]);
}

let checking = false;
/**
 * Procura uma versão nova. Se existir, descarrega-a (service worker) e mostra o botão
 * "Atualizar". Com `manual`, diz sempre o resultado e oferece atualizar logo.
 */
async function checkForUpdate(manual) {
  if (checking) return;
  checking = true;
  try {
    // Já descarregada antes (ex.: numa abertura anterior) mas ainda não em uso?
    if ((await newestCachedVersion()) > APP_VERSION) {
      await showUpdateButton();
      if (manual) showReadySheet();
      return;
    }
    if (!navigator.onLine) { if (manual) toast(T('Sem ligação à internet: não é possível verificar.', 'No internet connection: can’t check.')); return; }
    if (manual) toast(T('A verificar…', 'Checking…'), 10000);
    const sv = await serverVersion();
    if (!sv || sv <= APP_VERSION) {
      if (manual) toast(T(`Já tens a versão mais recente (v${APP_LABEL}).`, `You already have the latest version (v${APP_LABEL}).`));
      return;
    }
    if (manual) toast(T(`Versão ${serverLabel ? 'v' + serverLabel : 'nova'} disponível. A descarregar…`, `${serverLabel ? 'Version v' + serverLabel : 'New version'} available. Downloading…`), 20000);
    if (swReg) await swReg.update().catch(() => {});
    for (let i = 0; i < 40 && (await newestCachedVersion()) < sv; i++) await sleep(500);
    await showUpdateButton();
    if (manual) showReadySheet();
  } catch (e) {
    if (manual) toast(T('Não foi possível verificar: ', 'Could not check: ') + e.message, 5000);
  } finally {
    checking = false;
  }
}

async function init() {
  if (window.navigator.standalone) document.documentElement.classList.add('ios-standalone');
  try {
    db = await openDB();
    await loadLibrary();
    save();
    cleanupOrphans().catch(() => {});
  } catch (e) {
    normalize();
    toast(T('Erro na base de dados: ', 'Database error: ') + e.message, 5000);
  }
  applyStaticTexts();
  wire();
  render();
  $('#app-version').textContent = 'v' + APP_LABEL;
  setupUpdates();
}

init();
