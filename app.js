'use strict';

/* =====================================================================
   Palco — pads de áudio organizados em setlists (web app / PWA)
   - Cada setlist mostra os seus pads em grelha. Só toca um pad de cada vez.
   - Áudio: Web Audio API. Cada pad toca num <audio>
     (AudioWorklet) → GainNode (fades) → volume geral.
   - Dados: IndexedDB (músicas + definições). Funciona offline.
   ===================================================================== */

// ---------- Constantes ----------

const APP_VERSION = 43;        // n.º interno: aumentar junto com CACHE em sw.js a cada versão publicada
const APP_LABEL = '0.43';      // versão visível (v0.xx até à v1.0, a versão para testar ao vivo)

const COLORS = {
  red: '#e5484d', orange: '#f76b15', yellow: '#d39b0b', green: '#30a46c', teal: '#12a594',
  blue: '#0090ff', indigo: '#3e63dd', purple: '#8e4ec6', pink: '#d6409f', gray: '#6f6e77',
};
const COLOR_KEYS = Object.keys(COLORS);
const POOL_SIZE = 3;          // só toca um pad de cada vez; os restantes elementos são reserva
const DEFAULT_COLOR = 'blue'; // cor de todos os pads novos
const DEFAULT_FADE = 5;       // fade-out padrão (segundos)
const DEFAULT_GAP = 1;        // intervalo padrão do auto-play (segundos)
const LONG_PRESS_MS = 500;

// ---------- Estado ----------

const state = { version: 3, pads: [], setlists: [], masterVolume: 1, padSizeIdx: 3, played: [] };
// Tamanho dos pads: 3 passos mais pequenos (até 50%), o normal (1) e 4 maiores (até ao dobro).
const PAD_SIZES = [0.5, 0.67, 0.83, 1, 1.25, 1.5, 1.75, 2];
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
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), ms);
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
    // versões anteriores guardavam "padSize" (0 = normal … 4 = dobro)
    state.padSizeIdx = data.padSizeIdx != null ? Number(data.padSizeIdx)
      : PAD_SIZE_NORMAL + (Number(data.padSize) || 0);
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
    if (p.autoPlay == null) p.autoPlay = false;
    if (p.autoGap == null) p.autoGap = DEFAULT_GAP; // intervalo padrão do auto-play
  }
  if (!state.setlists.length) state.setlists.push(makeSetlist('Setlist 1'));
  const padIds = new Set(state.pads.map((p) => p.id));
  for (const s of state.setlists) s.items = s.items.filter((i) => padIds.has(i.padId));
  const used = new Set(state.setlists.flatMap((s) => s.items.map((i) => i.padId)));
  for (const p of state.pads) {
    if (!used.has(p.id)) state.setlists[0].items.push({ id: uid(), padId: p.id });
  }
  if (!setlistById(ui.view)) ui.view = state.setlists[0].id;
  state.version = 3;
}

let saveTimer = null;
function save() {
  clearTimeout(saveTimer);
  try { sessionStorage.setItem('palco-played', JSON.stringify(state.played)); } catch {}
  saveTimer = setTimeout(() => {
    const data = JSON.parse(JSON.stringify(state));
    delete data.played; // não fica guardado em disco
    dbPut('kv', 'library', data).catch((e) => toast('Erro ao guardar: ' + e.message));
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
    volume: 1, startTime: 0, loop: false, fadeIn: 0, fadeOut: DEFAULT_FADE,
    speed: 1, pitch: 0, autoPlay: false, autoGap: DEFAULT_GAP,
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

/** Cada música importada passa a ser um pad e entra na setlist aberta. */
async function importAudioFiles(fileList) {
  // Não filtrar à partida: no iPad alguns ficheiros chegam sem tipo. Tenta-se ler cada um como áudio.
  const files = [...fileList];
  if (!files.length) { toast('Nenhum ficheiro selecionado.'); return; }
  const target = currentSetlist();
  navigator.storage?.persist?.().catch(() => {});
  toast(`A importar ${files.length} ficheiro(s)…`, 60000);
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
      if (!data.byteLength) throw new Error('ficheiro vazio');
      const type = (f.type && f.type.startsWith('audio/')) ? f.type : guessType(f.name);
      const duration = await probeDuration(new Blob([data], { type }), data);
      if (duration < 0 && !isAudioFile(f)) throw new Error('não é áudio');
      const fileId = uid();
      await dbPut('blobs', fileId, { type, data, name: f.name });
      const pad = makePad(f.name.replace(/\.[^.]+$/, '') || 'Música', fileId, Math.max(0, duration), f.name, f.size);
      state.pads.push(pad);
      target.items.push({ id: uid(), padId: pad.id });
      ok++;
    } catch (e) {
      failed.push(`${f.name || '(sem nome)'} [${f.type || 'sem tipo'}, ${(f.size / 1048576).toFixed(1)} MB: ${e.message || e.name}]`);
    }
  }
  save();
  render();
  const parts = [];
  if (ok) parts.push(`${ok} música(s) importada(s) para “${target.name}”.`);
  if (reused) parts.push(`${reused} já existia(m) noutra setlist: foi usado o mesmo pad.`);
  if (already) parts.push(`${already} já estava(m) nesta setlist.`);
  if (failed.length) parts.push(`Falharam: ${failed.join(', ')}`);
  toast(parts.join(' ') || 'Nada importado.', failed.length ? 12000 : 5000);
}

const urlCache = new Map(); // fileId -> object URL

const URL_CACHE_MAX = 3; // músicas mantidas em memória (as mais recentes)

async function padURL(pad) {
  let url = urlCache.get(pad.fileId);
  if (url) {
    // marcar como a mais recente
    urlCache.delete(pad.fileId);
    urlCache.set(pad.fileId, url);
    return url;
  }
  const rec = await dbGet('blobs', pad.fileId);
  if (!rec) throw new Error('ficheiro de áudio em falta');
  url = URL.createObjectURL(new Blob([rec.data], { type: rec.type }));
  urlCache.set(pad.fileId, url);
  pruneURLCache();
  return url;
}

/**
 * Liberta da memória as músicas tocadas há mais tempo, mantendo só as últimas
 * URL_CACHE_MAX (nunca a que está a tocar). Assim, num espetáculo longo, a memória
 * usada não cresce com o número de músicas tocadas.
 */
function pruneURLCache() {
  const inUse = new Set([...audio.voices.values()].map((v) => v.fileId));
  for (const fileId of [...urlCache.keys()]) {
    if (urlCache.size <= URL_CACHE_MAX) break;
    if (!inUse.has(fileId)) forgetURL(fileId);
  }
}

function forgetURL(fileId) {
  const url = urlCache.get(fileId);
  if (url) URL.revokeObjectURL(url);
  urlCache.delete(fileId);
}

/** Apaga a cópia guardada se nenhum pad a usa e nada a está a tocar. */
function releaseFile(fileId) {
  if (state.pads.some((p) => p.fileId === fileId)) return false;
  if ([...audio.voices.values()].some((v) => v.fileId === fileId)) return false;
  forgetURL(fileId);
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
    toast('Removido desta setlist (continua nas outras).');
  } else {
    const keepsMusic = padsSharing(pad).length > 0;
    const msg = `Remover “${pad.name}”?\n\nNão está em mais nenhuma setlist, por isso o pad é apagado`
      + (keepsMusic ? ' (a música continua guardada: é usada por outro pad).' : ' e a cópia da música também.');
    if (!(await askConfirm(msg, 'Apagar', true))) return false;
    const freed = deletePadNow(pad.id);
    toast(freed && pad.fileSize ? `Pad e música apagados (${mb(pad.fileSize)} libertados).` : 'Pad apagado.');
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
  const msg = `Apagar “${pad.name}” de todas as setlists?\n\nEstá em: ${used.map((s) => s.name).join(', ')}.`
    + (keepsMusic ? '\nA música continua guardada (é usada por outro pad).' : '\nA cópia da música também será apagada.');
  if (!(await askConfirm(msg, 'Apagar', true))) return false;
  const freed = deletePadNow(padId);
  toast(freed && pad.fileSize ? `Pad e música apagados (${mb(pad.fileSize)} libertados).` : 'Pad apagado.');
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
  toast(`Duplicado para “${to.name}” como “${copy.name}”.`);
}

/** Adicionar o mesmo pad a outra setlist (as alterações valem em todas). */
function addToSetlist(toSid, padId) {
  const to = setlistById(toSid);
  if (!to) return;
  if (to.items.some((i) => i.padId === padId)) { toast(`Já está em “${to.name}”.`); return; }
  to.items.push({ id: uid(), padId });
  save();
  render();
  toast(`Adicionado a “${to.name}”.`);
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
  toast(`Movido para “${to.name}”.`);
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
  if (audio.voices.has(padId)) { toast('Para substituir a música, primeiro pára este pad.'); return; }

  const oldFileId = pad.fileId;
  const oldBase = (pad.sourceName || '').replace(/\.[^.]+$/, '');
  try {
    const same = state.pads.find((p) => p.sourceName === file.name && p.fileSize === file.size);
    if (same && same.fileId === oldFileId) { toast('Esta já é a música do pad.'); return; }
    if (same) {
      pad.fileId = same.fileId;
      pad.duration = same.duration;
    } else {
      toast('A importar…', 60000);
      const data = await file.arrayBuffer();
      const type = (file.type && file.type.startsWith('audio/')) ? file.type : guessType(file.name);
      const duration = await probeDuration(new Blob([data], { type }), data);
      if (duration < 0 && !isAudioFile(file)) { toast('O ficheiro escolhido não é de áudio.'); return; }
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
    toast(playing ? 'Música substituída. A que está a tocar continua; a nova entra no próximo arranque.'
                  : 'Música substituída.', 4500);
    render();
    if (ui.editingPadId === pad.id) openEditor(pad.id, ui.editorCtx);
  } catch (e) {
    toast('Não foi possível substituir: ' + e.message, 4000);
  }
}

/** Apaga cópias de áudio que já nenhum pad usa (limpeza ao arrancar). */
async function cleanupOrphans() {
  const keys = await tx('blobs', 'readonly', (s) => s.getAllKeys());
  const used = new Set(state.pads.map((p) => p.fileId));
  for (const k of keys || []) if (!used.has(k)) await dbDel('blobs', k);
}

// =====================================================================
// Motor de áudio
// =====================================================================

const audio = {
  ctx: null,
  master: null,
  pool: [],               // { el, source, pitch, gain, voice, primed }
  voices: new Map(),      // padId -> voice (no máximo uma)
  unlocked: false,
  silent: null,
  pitchStatus: 'por iniciar', // 'ativo' | 'indisponível: …'
  diag: { waiting: 0, stalled: 0, interrupted: 0 }, // contagem de falhas (ver ⋯)
};

/** WAV de silêncio, usado para "desbloquear" os elementos <audio> no iOS. */
function silentWavURL() {
  const sr = 8000, n = 800;
  const buf = new ArrayBuffer(44 + n * 2);
  const v = new DataView(buf);
  const w = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  w(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); w(8, 'WAVE');
  w(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, sr, true); v.setUint32(28, sr * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  w(36, 'data'); v.setUint32(40, n * 2, true);
  return URL.createObjectURL(new Blob([buf], { type: 'audio/wav' }));
}

/**
 * Tem de correr dentro de um gesto do utilizador (toque, clique, tecla).
 * O iPad só deixa tocar som depois disso. Criamos um conjunto fixo de
 * elementos <audio> e "tocamo-los" em silêncio: a partir daí podem tocar
 * por programação (necessário para o auto-play da setlist).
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
    primeSlots();
    return;
  }
  audio.unlocked = true;
  try { if (navigator.audioSession) navigator.audioSession.type = 'playback'; } catch {}

  const Ctx = window.AudioContext || window.webkitAudioContext;
  // 'playback': buffers maiores — mais resistente a falhas do que o modo interativo (por omissão).
  try { audio.ctx = new Ctx({ latencyHint: 'playback' }); } catch { audio.ctx = new Ctx(); }
  audio.master = audio.ctx.createGain();
  audio.master.gain.value = state.masterVolume;
  audio.master.connect(audio.ctx.destination);
  audio.ctx.onstatechange = () => {
    if (audio.ctx.state !== 'running') audio.diag.interrupted++;
    const v = currentVoice();
    if (audio.ctx.state !== 'running' && v && !v.paused) {
      toast('O áudio foi interrompido pelo sistema. Toca em ▶ para continuar.', 6000);
    }
  };

  audio.silent = silentWavURL();
  for (let i = 0; i < POOL_SIZE; i++) {
    const el = new Audio();
    el.preload = 'auto';
    el.setAttribute('playsinline', '');
    // Diagnóstico: o leitor ficou à espera de dados a meio da música (engasgo de leitura)
    el.addEventListener('waiting', () => { if (!el.paused) audio.diag.waiting++; });
    el.addEventListener('stalled', () => { if (!el.paused) audio.diag.stalled++; });
    const source = audio.ctx.createMediaElementSource(el);
    const gain = audio.ctx.createGain();
    gain.gain.value = 0;
    source.connect(gain);
    gain.connect(audio.master);
    audio.pool.push({ el, source, pitch: null, routedPitch: false, gain, voice: null, primed: false });
  }
  primeSlots();
  audio.ctx.resume().catch(() => {});
  setupPitch();
  requestWakeLock();
}

/** Toca silêncio em cada elemento livre ainda não desbloqueado. */
function primeSlots() {
  for (const slot of audio.pool) {
    if (slot.primed || slot.voice) continue;
    slot.el.src = audio.silent;
    const p = slot.el.play();
    if (p) {
      p.then(() => { slot.primed = true; if (!slot.voice) slot.el.pause(); }).catch(() => {});
    }
  }
}

function acquireSlot(avoid = null) {
  let slot = audio.pool.find((s) => !s.voice && s !== avoid) || audio.pool.find((s) => !s.voice);
  if (!slot) {
    slot = audio.pool.reduce((a, b) => (a.voice.startedAt <= b.voice.startedAt ? a : b));
    hardStop(slot.voice);
  }
  return slot;
}

function waitFor(el, eventName, timeout = 5000) {
  return new Promise((resolve, reject) => {
    const ok = () => { cleanup(); resolve(); };
    const err = () => { cleanup(); reject(new Error('não foi possível ler o áudio')); };
    const timer = setTimeout(() => { cleanup(); reject(new Error('tempo esgotado a carregar o áudio')); }, timeout);
    function cleanup() {
      clearTimeout(timer);
      el.removeEventListener(eventName, ok);
      el.removeEventListener('error', err);
    }
    el.addEventListener(eventName, ok);
    el.addEventListener('error', err);
  });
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

/**
 * Desliga por completo o motor de som (contexto de áudio e leitores) para ser criado
 * de novo no próximo gesto. As músicas preparadas em memória mantêm-se.
 */
function teardownAudio() {
  for (const slot of audio.pool) {
    try { slot.el.onended = slot.el.onerror = slot.el.onpause = null; slot.el.pause(); } catch {}
    try { slot.el.removeAttribute('src'); slot.el.load(); } catch {}
    try { slot.source.disconnect(); } catch {}
    try { slot.pitch && slot.pitch.disconnect(); } catch {}
  }
  try { audio.ctx && audio.ctx.close(); } catch {}
  audio.ctx = null;
  audio.master = null;
  audio.pool = [];
  audio.unlocked = false;
  audio.needsRebuild = false;
  audio.pitchStatus = 'por iniciar';
  audio.diag.rebuilds = (audio.diag.rebuilds || 0) + 1;
}

/**
 * Tom: carrega o pitch shifter (pitch-worklet.js; se falhar, a mesma lógica via blob)
 * e insere-o entre cada <audio> e o seu volume.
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
      // O processador só entra no caminho do som quando o tom é diferente de 0 (ver routeSlot).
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

/** Tom: em meios-tons, sem mudar a velocidade. */
/** A velocidade usa sempre o motor do browser (preservesPitch). */
function speedEngine() { return 'browser'; }

/** Tom (meios-tons) a aplicar no processador: o do pad + a correção da velocidade, se for o caso. */
function effectiveSemitones(v, pad) {
  let semis = Number(pad.pitch) || 0;
  if (speedEngine() === 'palco') {
    const rate = clamp(Number(pad.speed) || 1, 0.5, 2);
    semis -= 12 * Math.log2(rate);
  }
  return semis;
}

/**
 * Caminho do som de um elemento: direto (<audio> → volume) ou pelo processador de tom.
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

/** Tom: em meios-tons, sem mudar a velocidade. Transição suave (~30 ms) para não estalar. */
function applyPitch(v, pad) {
  if (!v || !pad) return;
  routeSlot(v.slot, Math.abs(effectiveSemitones(v, pad)) > 0.001);
  if (!v.slot.pitch || !v.slot.routedPitch) return;
  try {
    const p = v.slot.pitch.parameters.get('semitones');
    const t = audio.ctx.currentTime;
    p.cancelScheduledValues(0);
    if (v.started) p.setTargetAtTime(effectiveSemitones(v, pad), t, 0.03); // a tocar: transição suave
    else p.setValueAtTime(effectiveSemitones(v, pad), t);                  // a arrancar: valor certo logo
  } catch { /* ignorar */ }
}

/** Velocidade: muda o andamento mantendo o tom (pelo motor escolhido). */
function applySpeed(v, pad) {
  if (!v || !pad) return;
  const el = v.slot.el;
  const rate = clamp(Number(pad.speed) || 1, 0.5, 2);
  const keep = speedEngine() === 'browser';
  // preservesPitch só se muda quando é preciso: mudá-lo reinicia o processamento do browser.
  if (el.preservesPitch !== keep) el.preservesPitch = keep;
  if ('webkitPreservesPitch' in el && el.webkitPreservesPitch !== keep) el.webkitPreservesPitch = keep;
  if (el.defaultPlaybackRate !== rate) el.defaultPlaybackRate = rate;
  if (Math.abs(el.playbackRate - rate) > 0.0005) el.playbackRate = rate;
  applyPitch(v, pad);
}

/**
 * Mudar a velocidade com a música a tocar.
 * Motor 'palco': muda logo (é só acelerar/abrandar + corrigir o tom), sem cortes.
 * Motor 'browser': junta alterações (máx. ~4/s) e baixa o volume ~25 ms durante a mudança
 * para esconder a pequena falha que o browser faz ao reajustar.
 */
let speedTimer = null, speedLast = 0;
function applySpeedLive(v, pad, immediate = false) {
  if (!v || !pad) return;
  const own = speedEngine() === 'palco';
  const run = () => {
    speedTimer = null;
    speedLast = performance.now();
    if (audio.voices.get(pad.id) !== v) return;
    const el = v.slot.el;
    const rate = clamp(Number(pad.speed) || 1, 0.5, 2);
    if (Math.abs(el.playbackRate - rate) < 0.0005) return;
    const g = v.slot.gain.gain;
    const canDip = !own && audio.ctx && !v.stopping && !v.paused && audio.ctx.currentTime >= v.fadeUntil;
    if (!canDip) { applySpeed(v, pad); return; }
    try {
      const t0 = audio.ctx.currentTime;
      g.cancelScheduledValues(0);
      g.setValueAtTime(g.value, t0);
      g.linearRampToValueAtTime(0, t0 + 0.025);
    } catch { /* ignorar */ }
    setTimeout(() => {
      if (audio.voices.get(pad.id) !== v) return;
      applySpeed(v, pad);
      if (v.stopping || v.paused) return;
      try {
        const t1 = audio.ctx.currentTime;
        g.cancelScheduledValues(0);
        g.setValueAtTime(0, t1);
        g.linearRampToValueAtTime(pad.volume, t1 + 0.06);
      } catch { setGain(g, pad.volume); }
    }, 35);
  };
  clearTimeout(speedTimer);
  const minGap = own ? 60 : 250;
  const wait = immediate ? 0 : Math.max(0, minGap - (performance.now() - speedLast));
  speedTimer = setTimeout(run, wait);
}

/**
 * Tocar um pad. opts.from = posição de arranque (retomar depois de pausa);
 * opts.quickIn = entrada suave curta; opts.avoidSlot = usar outro leitor (leitor limpo).
 */
async function playPad(pad, sid = null, opts = {}) {
  unlockAudio();
  // Só um pad de cada vez: o que estiver a tocar (ou em fade) termina já.
  for (const v of [...audio.voices.values()]) hardStop(v);

  const slot = acquireSlot(opts.avoidSlot || null);
  const loopStart = Math.max(0, pad.startTime || 0);
  const voice = {
    padId: pad.id, fileId: pad.fileId, slot,
    loop: pad.loop,
    startTime: loopStart,                                   // ponto de início / de repetição
    seekTo: opts.from != null ? Math.max(0, opts.from) : loopStart, // onde arranca agora
    stopping: false,
    paused: false,
    started: false,
    stopTimer: null,
    fadeUntil: 0,
    startedAt: performance.now(),
    sid,                       // setlist de onde foi tocado (destaque no separador)
  };
  slot.voice = voice;
  audio.voices.set(pad.id, voice);
  render();

  const el = slot.el;
  const stillCurrent = () => audio.voices.get(pad.id) === voice;

  try {
    const url = await padURL(pad);
    if (!stillCurrent()) return;
    el.onended = null;
    el.onerror = null;
    el.onpause = null;
    el.pause();
    el.loop = voice.loop && voice.startTime < 0.05; // loop nativo quando começa do início
    el.src = url;
    el.load();
    try {
      if (el.readyState < 1) await waitFor(el, 'loadedmetadata', 4000);
    } catch {
      await el.play();
      if (el.readyState < 1) await waitFor(el, 'loadedmetadata', 4000);
    }
    if (!stillCurrent()) return;

    // A duração real é a do leitor (a calculada na importação pode diferir umas décimas,
    // sobretudo em MP3). Atualiza-se já e sempre que o leitor a corrigir.
    const syncDuration = () => {
      if (isFinite(el.duration) && el.duration > 0 && Math.abs((pad.duration || 0) - el.duration) > 0.02) {
        pad.duration = el.duration;
        save();
      }
    };
    syncDuration();
    el.ondurationchange = () => { if (stillCurrent()) syncDuration(); };
    if (voice.seekTo > 0 && voice.seekTo < (el.duration || Infinity)) {
      el.currentTime = voice.seekTo;
      if (opts.from != null) await waitFor(el, 'seeked', 3000).catch(() => {});
    }

    applySpeed(voice, pad);
    applyPitch(voice, pad);
    voice.started = true;
    el.onended = () => onEnded(voice);
    el.onerror = () => { if (stillCurrent()) { hardStop(voice); toast(`Erro ao tocar “${pad.name}”`); } };
    // Pausa que não veio da app (o iPad pode pausar o som: chamada, Siri, auscultadores
    // desligados, outra app com som…). Marca-se como "Pausa" para o ▶ ou um toque retomarem.
    el.onpause = () => {
      if (!stillCurrent() || voice.paused || voice.stopping) return;
      if (el.ended || (el.duration && el.currentTime >= el.duration - 0.3)) return; // fim normal
      voice.paused = true;
      voice.pausedAt = el.currentTime || 0;
      render();
      toast('A música foi interrompida pelo sistema. Toca em ▶ para continuar.', 6000);
    };
    await el.play();
    if (!stillCurrent()) return;
    applySpeed(voice, pad); // alguns browsers repõem a velocidade ao arrancar

    const g = slot.gain.gain;
    if (opts.quickIn) {
      // Retomar: deixar o leitor estabilizar e entrar suavemente (sem se ouvir o arranque).
      setGain(g, 0);
      await sleepMs(70);
      if (!stillCurrent()) return;
      try {
        const t = audio.ctx.currentTime;
        g.cancelScheduledValues(0);
        g.setValueAtTime(0, t);
        g.linearRampToValueAtTime(pad.volume, t + 0.08);
      } catch { setGain(g, pad.volume); }
    } else if (pad.fadeIn > 0) {
      setGain(g, 0);
      ramp(g, pad.volume, pad.fadeIn);
      voice.fadeUntil = audio.ctx.currentTime + pad.fadeIn;
    } else {
      setGain(g, pad.volume);
    }
    render();
  } catch (e) {
    if (stillCurrent()) hardStop(voice);
    toast(`Não foi possível tocar “${pad.name}”: ${e.message}`, 4000);
  }
}

function onEnded(voice) {
  if (audio.voices.get(voice.padId) !== voice || voice.stopping) return;
  if (voice.loop) {
    voice.slot.el.currentTime = voice.startTime;
    voice.slot.el.play().catch(() => hardStop(voice));
    return;
  }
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
    // (espera que o volume volte ao normal — ~80 ms — para o fade começar do volume certo)
    resumeVoice(v).then(() => sleepMs(100)).then(() => {
      const nv = audio.voices.get(padId);
      if (nv && !nv.paused && !nv.stopping) stopPad(padId, fade, false);
    });
    return;
  }
  if (!audio.ctx || fade <= 0.01 || v.slot.el.paused) { endByFade(v); return; }
  v.stopping = true;
  ramp(v.slot.gain.gain, 0, fade);
  v.stopTimer = setTimeout(() => endByFade(v), fade * 1000 + 150);
  render();
}

function endByFade(v) {
  const wasCurrent = audio.voices.get(v.padId) === v;
  try { hardStop(v); } catch (e) { console.warn(e); }
  if (wasCurrent) padFinished(v.padId);
}

/**
 * Tempo que o som ainda demora a sair depois de o leitor o entregar (a "fila" do motor
 * de som). No fim natural de uma música, só se corta o volume depois disto — senão
 * perdia-se o último bocado da música.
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
  const { el, gain } = v.slot;
  el.onended = null;
  el.onerror = null;
  el.onpause = null;
  el.ondurationchange = null;
  const release = () => {
    el.pause();
    if (audio.ctx) setGain(gain.gain, 0);
    if (v.slot.voice === v) v.slot.voice = null;
  };
  if (opts.drain && audio.ctx) {
    // Fim natural: o leitor fica reservado mais um instante para o fim da música sair inteiro.
    setTimeout(release, drainMs());
  } else {
    release();
  }
  if (v.started && !state.played.includes(v.padId)) { state.played.push(v.padId); save(); }
  if (v.fileId) releaseFile(v.fileId); // música substituída enquanto tocava? apaga-a agora
  render();
}

const currentVoice = () => [...audio.voices.values()][0] || null;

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

/** Duração real da música a tocar (a do leitor; se ainda não houver, a guardada). */
function realDuration(v, pad) {
  const d = v && v.slot.el.duration;
  return (isFinite(d) && d > 0) ? d : ((pad && pad.duration) || 0);
}

/** Posição atual do pad (em pausa: a posição exata onde parou). */
const voicePos = (v) => (v.paused && v.pausedAt != null ? v.pausedAt : (v.slot.el.currentTime || 0));

/**
 * Pausa: baixa o volume em 40 ms (sem estalido), pára o leitor e guarda a posição exata.
 * Só pausa — se já está em pausa, ou em fade-out, não faz nada.
 */
function pauseVoice(v) {
  if (!v || v.paused || v.stopping || v.resuming) return;
  const el = v.slot.el;
  v.paused = true;          // antes de pausar: assim não conta como pausa do sistema
  v.pausedAt = el.currentTime || 0;
  const g = v.slot.gain.gain;
  try {
    const t = audio.ctx.currentTime;
    g.cancelScheduledValues(0);
    g.setValueAtTime(g.value, t);
    g.linearRampToValueAtTime(0, t + 0.04);
  } catch { setGain(g, 0); }
  clearTimeout(v.pauseTimer);
  v.pauseTimer = setTimeout(() => {
    if (!v.paused || audio.voices.get(v.padId) !== v) return;
    el.pause();
    v.pausedAt = el.currentTime || v.pausedAt; // posição exata onde o som parou
  }, 50);
  render();
}

/**
 * Retomar depois de uma pausa. No Safari (iPad), voltar a pôr a tocar um leitor pausado
 * faz o som engasgar e "correr atrás do tempo perdido". Por isso NÃO se reaproveita o
 * leitor pausado: a música arranca de novo num leitor limpo, na posição exata onde parou,
 * com uma entrada suave de 80 ms. Devolve uma promessa (resolve quando está a tocar).
 */
async function resumeVoice(v) {
  if (!v || !v.paused || v.resuming) return;
  v.resuming = true;
  clearTimeout(v.pauseTimer);
  const pad = padById(v.padId);
  if (!pad) { hardStop(v); return; }
  const from = v.pausedAt != null ? v.pausedAt : (v.slot.el.currentTime || 0);
  await playPad(pad, v.sid, { from, quickIn: true, avoidSlot: v.slot });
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

/** Garante que a música atual está mesmo a soar (motor de áudio ativo e elemento a tocar). */
function kickVoice(v) {
  unlockAudio();
  if (audio.ctx && audio.ctx.state !== 'running') audio.ctx.resume().catch(() => {});
  if (!v.stopping && v.slot.el.paused) v.slot.el.play().catch(() => {});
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
  if (audio.ctx.currentTime < v.fadeUntil) return;
  const g = v.slot.gain.gain;
  setGain(g, pad.volume);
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
  if (i >= s.items.length) { toast('Fim da setlist. Usa ⏮ para voltar ao início.'); return; }
  playItem(sid, i);
}

function playItem(sid, index) {
  const s = setlistById(sid);
  if (!s || index < 0 || index >= s.items.length) return;
  unlockAudio();
  cancelAuto();
  const item = s.items[index];
  ui.cursors[sid] = index + 1;
  const pad = padById(item.padId);
  if (!pad) { render(); return; }
  ui.current = { setlistId: sid, itemId: item.id, padId: pad.id };
  playPad(pad, sid);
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
  if (state.setlists.length === 1) { toast('Tem de existir pelo menos uma setlist.'); return; }
  const onlyHere = [...new Set(s.items.map((i) => i.padId))]
    .filter((pid) => !state.setlists.some((x) => x.id !== sid && x.items.some((i) => i.padId === pid)));
  let msg = `Apagar a setlist “${s.name}”?`;
  if (onlyHere.length) {
    msg += `\n\n${onlyHere.length} pad(s) só existem nesta setlist e também serão apagados`
      + ' (com as músicas, se nenhum outro pad as usar).';
  }
  if (!(await askConfirm(msg, 'Apagar setlist', true))) return;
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
  let msg = `Limpar a setlist “${s.name}”? Vai ficar vazia.`;
  if (onlyHere.length) msg += `\n\n${onlyHere.length} pad(s) só existem aqui e serão apagados (com as músicas, se nenhum outro pad as usar).`;
  if (inOthers) msg += `\n${inOthers} pad(s) continuam nas outras setlists.`;
  if (!(await askConfirm(msg, 'Limpar', true))) return;
  const playing = currentVoice();
  if (playing && playing.sid === sid) stopAllNow();
  s.items = [];
  ui.cursors[sid] = 0;
  if (ui.current?.setlistId === sid) { cancelAuto(); ui.current = null; }
  let freed = 0;
  for (const pid of onlyHere) if (deletePadNow(pid)) freed++;
  save();
  render();
  toast(`Setlist limpa.${freed ? ` ${freed} música(s) apagada(s) da app.` : ''}`);
}

// =====================================================================
// Interface
// =====================================================================

function applyPadSize() {
  const i = clamp(Number(state.padSizeIdx ?? PAD_SIZE_NORMAL), 0, PAD_SIZES.length - 1);
  document.documentElement.style.setProperty('--ps', PAD_SIZES[i]);
  $('#size-minus').disabled = i === 0;
  $('#size-plus').disabled = i === PAD_SIZES.length - 1;
}

function changePadSize(delta) {
  state.padSizeIdx = clamp(Number(state.padSizeIdx ?? PAD_SIZE_NORMAL) + delta, 0, PAD_SIZES.length - 1);
  applyPadSize();
  save();
}

function render() {
  if (ui.dragging) return; // não reconstruir a página a meio de um arrasto
  if (!setlistById(ui.view)) ui.view = state.setlists[0]?.id;
  try { localStorage.setItem('palco-view', ui.view); } catch {}
  document.body.classList.toggle('reordering', ui.reorder);
  const rb = $('#btn-reorder');
  if (rb) rb.textContent = ui.reorder ? '✓ Concluir' : '✎ Editar';
  const cv = currentVoice();
  $('#t-play').classList.toggle('on', !!cv && !cv.paused && !cv.stopping);
  $('#t-pause').classList.toggle('on', !!cv && !!cv.paused);
  $('#t-fade').classList.toggle('on', !!cv && !!cv.stopping);
  renderTabs();
  renderSetlist(currentSetlist());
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
        ${live ? `style="${phase}" title="Está a tocar um pad desta setlist"` : ''}><span class="tab-name">♫ ${esc(s.name)}</span><span class="tab-count">${s.items.length} ${s.items.length === 1 ? 'música' : 'músicas'}</span></button>`;
    }),
    `<button class="tab add" data-view="new">＋ Setlist</button>`,
  ].join('');
}

/**
 * Item que está mesmo a tocar: o da setlist com a luz no separador (o que foi tocado,
 * ou a primeira vez que o pad aparece nessa setlist).
 */
/** Leva o utilizador à setlist onde está o pad a tocar e mostra-o (destaque breve). */
function goToPlaying() {
  const v = currentVoice();
  if (!v) return;
  if (v.sid && v.sid !== ui.view) { ui.view = v.sid; render(); }
  const tile = document.querySelector('.grid .pad.playing');
  if (!tile) return;
  tile.scrollIntoView({ block: 'center', behavior: 'smooth' });
  tile.classList.add('flash');
  setTimeout(() => tile.classList.remove('flash'), 900);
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
  const cls = ['pad', v ? 'playing' : '', v?.stopping ? 'fading' : '', v?.paused ? 'paused' : '',
    echo ? 'echo' : '', played ? 'played' : '', isNext ? 'next' : ''].join(' ');
  const speed = Number(p.speed) || 1, pitch = Number(p.pitch) || 0;
  const rate = speed;
  return `
    <button class="${cls}" data-item="${item.id}" data-pad="${p.id}" data-index="${index}"
            style="--c:${COLORS[p.color] || COLORS.blue}${voice ? `;--d:-${((performance.now() % 1800) / 1000).toFixed(2)}s` : ''}"
            ${echo ? 'title="Esta música está a tocar noutro sítio — toca para ir até ela"' : ''}>
      <div class="pad-top">
        <span class="pad-num">${index + 1}</span>
        <span class="pad-name">${esc(p.name)}</span>
      </div>
      <div>
        <div class="pad-meta">
          ${p.loop ? '<span title="Loop">⟲</span>' : ''}
          ${p.startTime > 0 ? '<span title="Ponto de início">⇥</span>' : ''}
          ${speed !== 1 ? `<span class="fx-tag" title="Velocidade">${Math.round(speed * 100)}%</span>` : ''}
          ${pitch !== 0 ? `<span class="fx-tag" title="Tom">${pitch > 0 ? '♯+' + pitch : '♭' + pitch}</span>` : ''}
          ${p.autoPlay ? `<span class="auto-tag" title="Arranca sozinho quando o anterior termina">AUTO${p.autoGap ? ' ' + p.autoGap + 's' : ''}</span>` : ''}
          ${ui.countdownEnd && ui.countdownItemId === item.id ? '<span id="countdown" class="countdown-tag"></span>' : ''}
          <span class="fade-tag">fade…</span>
          ${v?.paused ? '<span class="pause-tag">Pausa</span>' : ''}
          ${played ? '<span class="played-tag">Played</span>' : ''}
          <span class="time" ${v ? `data-time="${p.id}"` : ''}>${fmt((p.duration - (p.startTime || 0)) / rate)}</span>
        </div>
        <div class="bar"><div class="fill" ${v ? `data-fill="${p.id}"` : ''}></div></div>
      </div>
    </button>`;
}

/** A setlist tem a música que está a tocar? (então não se renomeia, limpa nem apaga) */
const setlistBusy = (sid) => !!currentVoice() && currentVoice().sid === sid;

function renderSetlist(s) {
  if (!s) return;
  const dis = setlistBusy(s.id) ? 'disabled title="Não disponível enquanto está a tocar uma música desta setlist"' : '';
  $('#main').innerHTML = `
    <div class="grid">
      ${s.items.map((item, i) => tileHTML(item, i, s)).join('')}
      <button class="pad-add" data-act="add-music" title="Importar música(s) para esta setlist" aria-label="Importar música">
        <svg viewBox="0 0 24 24"><path d="M10.5 3h3v7.5H21v3h-7.5V21h-3v-7.5H3v-3h7.5z"/></svg>
      </button>
    </div>
    ${s.items.length ? '' : `<p class="empty-hint">Setlist vazia. Toca no <strong>+</strong> para escolher músicas da app Ficheiros — cada música passa a ser um pad. No Mac também podes arrastar ficheiros de áudio para aqui.</p>`}
    <div class="sl-foot">
      <span class="hint">${ui.reorder
        ? 'Modo edição: toque = editar · manter e arrastar = mudar de lugar'
        : 'Toque: tocar (o anterior pára) · Toque no que está a tocar: fade-out · Toque longo: editar'}</span>
      <span class="spacer"></span>
      <button class="btn" data-act="rename-setlist" ${dis}>Renomear setlist</button>
      ${s.items.length ? `<button class="btn danger" data-act="clear-setlist" ${dis}>Limpar pads da setlist</button>` : ''}
      <button class="btn danger" data-act="delete-setlist" ${dis}>Apagar setlist</button>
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
  const el = v.slot.el;
  const dur = realDuration(v, pad);
  const pos = voicePos(v);
  const frac = dur ? clamp(pos / dur, 0, 1) : 0;
  tl.value = Math.round(frac * 1000);
  $('#tl-elapsed').textContent = fmt(pos);
  $('#tl-remaining').textContent = '-' + fmt((dur - pos) / (el.playbackRate || 1));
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
  $('#tl-remaining').textContent = '-' + fmt((dur - frac * dur) / (v.slot.el.playbackRate || 1));
  placeElapsed(frac);
}

function scrubCommit() {
  const v = currentVoice();
  const pad = v && padById(v.padId);
  ui.scrubbing = false;
  if (!pad) return;
  const dur = realDuration(v, pad);
  const target = clamp((Number($('#tl').value) / 1000) * dur, 0, Math.max(0, dur - 0.05));
  v.slot.el.currentTime = target;
  if (v.paused) v.pausedAt = target; // em pausa: retoma a partir daqui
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
    const el = v.slot.el;
    const pos = voicePos(v);
    const dur = realDuration(v, pad);
    const timeText = '-' + fmt(Math.max(0, dur - pos) / (el.playbackRate || 1));
    const width = (dur ? clamp(pos / dur, 0, 1) * 100 : 0) + '%';
    document.querySelectorAll(`[data-time="${padId}"]`).forEach((e) => { e.textContent = timeText; });
    document.querySelectorAll(`[data-fill="${padId}"]`).forEach((e) => { e.style.width = width; });
  }
  updateTimeline();
  const cd = $('#countdown');
  if (cd) {
    cd.textContent = ui.countdownEnd
      ? `em ${Math.max(0, (ui.countdownEnd - performance.now()) / 1000).toFixed(1)} s` : '';
  }
  if (audio.voices.size || ui.countdownEnd) startTicker();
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
      onTap(el);
      return;
    }
    finish();
  });
  root.addEventListener('pointercancel', (e) => { if (drag && e.pointerId === drag.pointerId) finish(); });
}

// Durante um arrasto por toque, impedir o scroll da página.
document.addEventListener('touchmove', (e) => { if (ui.dragging) e.preventDefault(); }, { passive: false });

function toggleReorder() {
  ui.reorder = !ui.reorder;
  if (ui.reorder) {
    toast('Modo Editar: toque = editar o pad · manter e arrastar = mudar de lugar. A reprodução não é afetada.', 5000);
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
          <button type="button" class="btn" data-no>Cancelar</button>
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
          <button type="button" class="btn" data-no>Cancelar</button>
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

function showSheet(title, actions) {
  const d = $('#sheet');
  d.innerHTML = `
    <div class="sheet">
      ${title ? `<div class="sheet-title">${esc(title)}</div>` : ''}
      ${actions.map((a, i) => `<button class="btn ${a.danger ? 'danger' : ''}" data-i="${i}">${esc(a.label)}</button>`).join('')}
      <button class="btn" data-i="-1">Cancelar</button>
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
    { label: currentVoice() ? `＋ Nova setlist (“${nextSetlistName()}”)` : '＋ Nova setlist…', fn: async () => {
      // A tocar: nome automático, sem perguntar nada (não distrai nem interrompe).
      // Sem música: pergunta o nome (janela da própria app).
      let name = nextSetlistName();
      if (!currentVoice()) {
        const typed = await askText('Nome da nova setlist:', name);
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

function openEditor(padId, ctx) {
  const pad = padById(padId);
  if (!pad) return;
  ctx = ctx || { sid: ui.view, itemId: currentSetlist().items.find((i) => i.padId === padId)?.id };
  ui.editingPadId = padId;
  ui.editorCtx = ctx;
  const d = $('#editor');
  const maxStart = Math.max(0.1, (pad.duration || 0) - 0.5).toFixed(1);
  const range = (name, min, max, step, value) =>
    `<input type="range" name="${name}" min="${min}" max="${max}" step="${step}" value="${value}"><output data-out="${name}"></output>`;
  const used = setlistsUsing(pad.id);
  const sharing = padsSharing(pad).length;
  const inSeveral = used.length > 1;

  d.innerHTML = `
    <form method="dialog">
      <div class="dlg-head">
        <strong>Editar pad</strong>
        <button class="btn" value="close">Fechar</button>
      </div>
      <div class="dlg-body compact">
        <label class="field"><span>Nome</span><input name="name" value="${esc(pad.name)}" autocomplete="off"></label>
        <div class="field"><span>Cor</span><div class="swatches">
          ${COLOR_KEYS.map((k) => `<button type="button" class="swatch ${pad.color === k ? 'sel' : ''}" data-color="${k}" style="--c:${COLORS[k]}" aria-label="${k}"></button>`).join('')}
        </div></div>
        <label class="field"><span>Volume</span>${range('volume', 0, 100, 1, Math.round(pad.volume * 100))}</label>
        <div class="field fx-row">
          <span class="inline grow"><span class="lbl">Velocidade</span>
            <button type="button" class="step" data-ed="spd-" title="−2%">−</button>${range('speed', 50, 150, 1, Math.round((pad.speed || 1) * 100))}<button type="button" class="step" data-ed="spd+" title="+2%">+</button></span>
          <span class="inline grow"><span class="lbl" title="Tom: ${esc(audio.pitchStatus)}">Tom${audio.pitchStatus.startsWith('indisponível') ? ' ⚠︎' : ''}</span>
            <button type="button" class="step" data-ed="pit-" title="−½ tom">−</button>${range('pitch', -12, 12, 1, pad.pitch || 0)}<button type="button" class="step" data-ed="pit+" title="+½ tom">+</button></span>
          <button type="button" class="mini" data-ed="resetfx" title="Repor velocidade 100% e tom 0">↺</button>
        </div>
        <div class="field auto-row">
          <label class="inline" title="Este pad começa sozinho quando a música anterior da setlist termina (ou faz fade-out)">
            <input type="checkbox" name="autoPlay" ${pad.autoPlay ? 'checked' : ''}> Arrancar sozinho</label>
          <span class="inline grow"><span class="lbl">Intervalo</span>${range('autoGap', 0, 30, 1, pad.autoGap || 0)}</span>
        </div>
        <label class="field"><span>Início</span>${range('startTime', 0, maxStart, 0.1, pad.startTime)}</label>
        <div class="field"><span></span><div class="inline">
          <button type="button" class="btn sm" data-ed="usepos">Usar posição atual</button>
          <button type="button" class="btn sm" data-ed="zero">0:00</button>
          <label class="inline loop-lbl"><input type="checkbox" name="loop" ${pad.loop ? 'checked' : ''}> Repetir (loop)</label>
        </div></div>
        <label class="field"><span>Fade-in</span>${range('fadeIn', 0, 10, 0.5, pad.fadeIn)}</label>
        <label class="field"><span>Fade-out</span>${range('fadeOut', 0, 10, 0.5, pad.fadeOut)}</label>
        <div class="info-line">${fmt(pad.duration)}${pad.fileSize ? ` · ${mb(pad.fileSize)}` : ''} · Setlists: ${used.map((s) => esc(s.name)).join(', ')}${sharing ? ` · música partilhada com ${sharing} pad(s)` : ''}</div>
        <div class="row-btns">
          <button type="button" class="btn" data-ed="replace" ${audio.voices.has(pad.id) ? 'disabled' : ''}
            title="Não disponível enquanto este pad está a tocar">Substituir música…</button>
          <button type="button" class="btn" data-ed="moveto">Mover para setlist…</button>
          <button type="button" class="btn" data-ed="addto">Copiar para setlist…</button>
        </div>
        <div class="row-btns">
          <button type="button" class="btn danger" data-ed="remove" ${audio.voices.has(pad.id) ? 'disabled' : ''}
            title="Não disponível enquanto este pad está a tocar">${inSeveral ? 'Remover desta setlist' : 'Apagar pad'}</button>
          ${inSeveral ? `<button type="button" class="btn danger" data-ed="deleteall" ${audio.voices.has(pad.id) ? 'disabled' : ''}
            title="Não disponível enquanto este pad está a tocar">Apagar de todas</button>` : ''}
        </div>
      </div>
    </form>`;

  const form = d.querySelector('form');
  const outputs = () => {
    d.querySelector('[data-out="volume"]').textContent = Math.round(pad.volume * 100) + '%';
    d.querySelector('[data-out="speed"]').textContent = Math.round((pad.speed || 1) * 100) + '%';
    const pt = Number(pad.pitch) || 0;
    d.querySelector('[data-out="pitch"]').textContent = pt > 0 ? '+' + pt : String(pt);
    d.querySelector('[data-out="startTime"]').textContent = fmt(pad.startTime);
    d.querySelector('[data-out="fadeIn"]').textContent = Number(pad.fadeIn).toFixed(1) + ' s';
    d.querySelector('[data-out="fadeOut"]').textContent = Number(pad.fadeOut).toFixed(1) + ' s';
    d.querySelector('[data-out="autoGap"]').textContent = (pad.autoGap || 0) + ' s';
    d.querySelector('[name="autoGap"]').disabled = !pad.autoPlay;
  };
  outputs();

  const live = () => audio.voices.get(pad.id);
  const onField = (e) => {
    const t = e.target;
    if (!t.name) return;
    switch (t.name) {
      case 'name': pad.name = t.value; break;
      case 'volume': pad.volume = Number(t.value) / 100; updateLiveVolume(pad); break;
      case 'speed': pad.speed = Number(t.value) / 100; applySpeedLive(live(), pad, e.type === 'change'); break;
      case 'pitch': pad.pitch = Number(t.value); applyPitch(live(), pad); break;
      case 'startTime': pad.startTime = Number(t.value); break;
      case 'loop': pad.loop = t.checked; break;
      case 'fadeIn': pad.fadeIn = Number(t.value); break;
      case 'autoPlay': pad.autoPlay = t.checked; break;
      case 'autoGap': pad.autoGap = Number(t.value); break;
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
      d.querySelectorAll('.swatch').forEach((x) => x.classList.toggle('sel', x === sw));
      save(); render();
      return;
    }
    const b = e.target.closest('button[data-ed]');
    if (!b) return;
    const s = setlistById(ctx.sid);
    const idx = s ? s.items.findIndex((i) => i.id === ctx.itemId) : -1;
    const stepFx = (kind, delta) => {
      if (kind === 'speed') {
        pad.speed = clamp(Math.round((pad.speed || 1) * 100) + delta, 50, 150) / 100;
        form.elements.speed.value = Math.round(pad.speed * 100);
        applySpeedLive(live(), pad);
      } else {
        pad.pitch = clamp((Number(pad.pitch) || 0) + delta, -12, 12);
        form.elements.pitch.value = pad.pitch;
        applyPitch(live(), pad);
      }
      outputs(); save(); render();
    };
    switch (b.dataset.ed) {
      case 'spd-': stepFx('speed', -2); break;
      case 'spd+': stepFx('speed', 2); break;
      case 'pit-': stepFx('pitch', -1); break;
      case 'pit+': stepFx('pitch', 1); break;
      case 'resetfx':
        pad.speed = 1; pad.pitch = 0;
        form.elements.speed.value = 100; form.elements.pitch.value = 0;
        applySpeedLive(live(), pad, true); applyPitch(live(), pad);
        outputs(); save(); render();
        break;
      case 'usepos': {
        const v = live();
        if (!v) { toast('Toca o pad primeiro.'); return; }
        pad.startTime = Math.round(v.slot.el.currentTime * 10) / 10;
        form.elements.startTime.value = pad.startTime;
        outputs(); save(); render();
        break;
      }
      case 'zero':
        pad.startTime = 0;
        form.elements.startTime.value = 0;
        outputs(); save(); render();
        break;
      case 'replace':
        if (audio.voices.has(pad.id)) { toast('Para substituir a música, primeiro pára este pad.'); break; }
        ui.replaceTarget = pad.id;
        $('#replace-input').click();
        break;
      case 'moveto':
        pickSetlist('Mover para a setlist:', ctx.sid, (t) => { moveItem(ctx.sid, ctx.itemId, t.id); d.close(); });
        break;
      case 'addto':
        pickSetlist('Copiar para setlist (o mesmo pad — alterações valem em todas):', ctx.sid, (t) => { addToSetlist(t.id, pad.id); openEditor(pad.id, ctx); });
        break;
      case 'remove':
        if (audio.voices.has(pad.id)) { toast('Para apagar este pad, primeiro pára a música.'); break; }
        removeItem(ctx.sid, ctx.itemId).then((ok) => { if (ok) d.close(); });
        break;
      case 'deleteall':
        if (audio.voices.has(pad.id)) { toast('Para apagar este pad, primeiro pára a música.'); break; }
        deletePadEverywhere(pad.id).then((ok) => { if (ok) d.close(); });
        break;
    }
  });

  d.onclick = (e) => { if (e.target === d) d.close(); };
  d.onclose = () => { if (d.open) return; ui.editingPadId = null; ui.editorCtx = null; render(); };
  if (!d.open) d.showModal();
}

async function openMenu() {
  const files = new Map();
  for (const p of state.pads) files.set(p.fileId, p.fileSize || 0);
  const total = [...files.values()].reduce((a, b) => a + b, 0);
  const dg = audio.diag;
  let info = `Diagnóstico de áudio (desde que a app abriu): esperas ${dg.waiting} · bloqueios ${dg.stalled} · interrupções ${dg.interrupted} · motor reiniciado ${dg.rebuilds || 0}\n`;
  info += `Palco v${APP_LABEL} · Tom: ${audio.unlocked ? audio.pitchStatus : 'toca um pad primeiro'}\n${files.size} música(s) guardada(s) · ${mb(total)} · ${state.pads.length} pad(s)\n`;
  try {
    const est = await navigator.storage?.estimate?.();
    const persisted = await navigator.storage?.persisted?.();
    if (est) {
      const gb = (n) => (n / 1073741824).toFixed(2) + ' GB';
      info += `Espaço usado pelo browser: ${gb(est.usage || 0)} de ${gb(est.quota || 0)}`;
      if (persisted !== undefined) info += `\nArmazenamento persistente: ${persisted ? 'sim' : 'não'}`;
    }
  } catch {}
  showSheet(info, [
    { label: `Verificar atualizações (tens a v${APP_LABEL})`, fn: () => checkForUpdate(true) },
    { label: 'Pôr todos os pads na cor padrão', fn: () => { state.pads.forEach((p) => { p.color = DEFAULT_COLOR; }); save(); render(); } },
    { label: 'Limpar marcas “Played” (todas as setlists)', fn: () => { state.played = []; save(); render(); toast('Marcas “Played” limpas em todas as setlists.'); } },
  ]);
}

// =====================================================================
// Ligações de eventos
// =====================================================================

function wire() {
  // Desbloquear o áudio no primeiro gesto (fase de captura = corre primeiro).
  for (const ev of ['pointerup', 'touchend', 'click', 'keydown']) {
    document.addEventListener(ev, unlockAudio, { capture: true });
  }

  // Separadores (setlists)
  $('#tabs').addEventListener('click', (e) => {
    if (ui.justDragged && performance.now() - ui.justDragged < 400) return; // clique no fim de um arrasto
    const b = e.target.closest('[data-view]');
    if (!b) return;
    if (b.dataset.view === 'new') { newSetlist(); return; }
    ui.view = b.dataset.view;
    render();
    $('#main').scrollTop = 0;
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
  $('#t-fade').addEventListener('click', fadeOutCurrent);
  const tl = $('#tl');
  tl.addEventListener('input', scrubPreview);
  tl.addEventListener('change', scrubCommit);
  tl.addEventListener('pointerup', () => { if (ui.scrubbing) scrubCommit(); });

  // Ficheiros
  $('#file-input').addEventListener('change', (e) => {
    const files = e.target.files;
    if (files && files.length) importAudioFiles(files);
    e.target.value = '';
  });
  $('#replace-input').addEventListener('change', (e) => {
    const f = e.target.files && e.target.files[0];
    if (f && ui.replaceTarget) replacePadAudio(ui.replaceTarget, f);
    e.target.value = '';
  });

  const main = $('#main');

  // Pads: toque = tocar (o anterior pára) / fade-out se já estiver a tocar; toque longo = editar
  setupPress(main, '.pad',
    (el, e) => {
      const pad = padById(el.dataset.pad);
      if (!pad) return;
      const v = audio.voices.get(pad.id);
      if (v && el.classList.contains('echo')) { goToPlaying(); return; } // "eco": ir ter com o pad que toca
      if (v && v.paused) resumeVoice(v);
      else if (v) stopPad(pad.id, fadeTimeOf(pad));
      else playItem(ui.view, Number(el.dataset.index));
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
  }, (el) => openEditor(el.dataset.pad, { sid: ui.view, itemId: el.dataset.item }));

  // Controlos da setlist
  main.addEventListener('click', (e) => {
    const b = e.target.closest('button[data-act]');
    if (!b) return;
    if (['rename-setlist', 'clear-setlist', 'delete-setlist'].includes(b.dataset.act) && setlistBusy(ui.view)) {
      toast('Não disponível enquanto está a tocar uma música desta setlist.');
      return;
    }
    switch (b.dataset.act) {
      case 'add-music': $('#file-input').click(); break;
      case 'clear-setlist': clearSetlist(ui.view); break;
      case 'rename-setlist': {
        const s = currentSetlist();
        askText('Nome da setlist:', s.name).then((name) => {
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
    if (files.length) importAudioFiles(files);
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
  if (!resp.ok) throw new Error('servidor respondeu ' + resp.status);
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

function showUpdateButton() {
  const b = $('#btn-update');
  if (!b.hidden) return;
  b.hidden = false;
  toast('Há uma nova versão do Palco. Toca em “Atualizar” quando quiseres.', 6000);
}

/** Só atualiza quando não está nada a tocar (o utilizador volta a tocar em Atualizar). */
function doUpdate() {
  if (currentVoice()) {
    toast('Não é possível atualizar com uma música a tocar. Quando nada estiver a tocar, toca de novo em “Atualizar”.', 6000);
    return;
  }
  location.reload();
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
      showUpdateButton();
      if (manual) showSheet(`Há uma versão nova pronta (tens a v${APP_LABEL}).`, [{ label: 'Atualizar agora', fn: doUpdate }]);
      return;
    }
    if (!navigator.onLine) { if (manual) toast('Sem ligação à internet: não é possível verificar.'); return; }
    if (manual) toast('A verificar…', 10000);
    const sv = await serverVersion();
    if (!sv || sv <= APP_VERSION) {
      if (manual) toast(`Já tens a versão mais recente (v${APP_LABEL}).`);
      return;
    }
    if (manual) toast(`Versão ${serverLabel ? 'v' + serverLabel : 'nova'} disponível. A descarregar…`, 20000);
    if (swReg) await swReg.update().catch(() => {});
    for (let i = 0; i < 40 && (await newestCachedVersion()) < sv; i++) await sleep(500);
    showUpdateButton();
    if (manual) showSheet(`Versão ${serverLabel ? 'v' + serverLabel : 'nova'} pronta (tens a v${APP_LABEL}).`, [{ label: 'Atualizar agora', fn: doUpdate }]);
  } catch (e) {
    if (manual) toast('Não foi possível verificar: ' + e.message, 5000);
  } finally {
    checking = false;
  }
}

/**
 * Altura da app. No iPhone, a altura do ecrã visível (dvh) oscila durante alguns segundos
 * depois de rodar, entre o valor certo e um valor ~68 pt mais curto — a barra de baixo
 * tremia. A app mede essa altura durante 2,5 s depois de cada rotação e fica com o MAIOR
 * valor visto: a altura só cresce até ao valor certo (uma vez) e nunca fica a saltar.
 */
function setupAppHeight() {
  const probe = document.createElement('div');
  probe.style.cssText = 'position:fixed;top:0;left:0;width:0;height:100vh;height:100dvh;visibility:hidden;pointer-events:none';
  document.body.appendChild(probe);
  let maxH = 0, lastW = window.innerWidth, until = 0, running = false;
  const apply = (h) => document.documentElement.style.setProperty('--app-h', Math.round(h) + 'px');
  const sample = () => {
    const h = probe.getBoundingClientRect().height || window.innerHeight;
    if (h > maxH + 0.5) { maxH = h; apply(h); }
    if (performance.now() < until) requestAnimationFrame(sample); else running = false;
  };
  const start = () => {
    if (window.innerWidth !== lastW) { lastW = window.innerWidth; maxH = 0; } // nova orientação
    until = performance.now() + 2500;
    if (!running) { running = true; requestAnimationFrame(sample); }
  };
  start();
  window.addEventListener('resize', start);
  window.addEventListener('orientationchange', start);
}

async function init() {
  setupAppHeight();
  if (window.navigator.standalone) document.documentElement.classList.add('ios-standalone');
  try {
    db = await openDB();
    await loadLibrary();
    save();
    cleanupOrphans().catch(() => {});
  } catch (e) {
    normalize();
    toast('Erro na base de dados: ' + e.message, 5000);
  }
  wire();
  render();
  $('#app-version').textContent = 'v' + APP_LABEL;
  setupUpdates();
}

init();
