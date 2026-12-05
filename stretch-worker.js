// Palco — velocidade e tom calculados antes de tocar, com qualidade profissional.
// Corre num "worker" (em paralelo), para não bloquear o ecrã nem o som.
//
// Recebe: { id, chans: [Float32Array, …], speed, semitones, sampleRate }
//         (speed 1.1 = 10% mais rápido; semitones +2 = dois meios-tons acima)
// Devolve: { id, chans: [Float32Array, …], engine }  ou  { id, error }
//
// Motor principal: Signalsmith Stretch (WASM, licença MIT — ver signalsmith-stretch.js),
// o mesmo tipo de algoritmo usado em apps profissionais: muda velocidade e tom em separado,
// com muito menos artefactos do que os métodos simples. Se por algum motivo não arrancar,
// usa o método antigo (WSOLA) como recurso.

let ssReady = null;
function loadSignalsmith() {
  if (!ssReady) {
    ssReady = new Promise((resolve, reject) => {
      try {
        importScripts('signalsmith-stretch.js');
        // eslint-disable-next-line no-undef
        SignalsmithStretch().then(resolve, reject);
      } catch (e) { reject(e); }
    });
  }
  return ssReady;
}

self.onmessage = async (e) => {
  const { id, chans, speed, semitones = 0, sampleRate = 48000 } = e.data;
  try {
    let out, engine = 'signalsmith';
    try {
      const M = await loadSignalsmith();
      let last = -1;
      out = signalsmith(M, chans, speed, semitones, sampleRate, (p) => {
        const q = Math.floor(p * 20);                        // de 5 em 5%
        if (q !== last) { last = q; self.postMessage({ id, progress: p }); }
      });
    } catch (err) {
      engine = 'wsola';
      out = fallback(chans, speed, semitones);
    }
    self.postMessage({ id, chans: out, engine }, out.map((c) => c.buffer));
  } catch (err) {
    self.postMessage({ id, error: String((err && err.message) || err) });
  }
};

/**
 * Processamento de uma música inteira (método "exato" da biblioteca):
 * 1) seek() com as primeiras amostras, para o processamento começar no início da música;
 * 2) process() por blocos (saída = entrada ÷ velocidade);
 * 3) mais umas amostras de silêncio + flush() para tirar o fim que ainda está "dentro";
 * 4) descarta-se o atraso inicial (outputLatency) — o resultado fica alinhado com o original.
 */
function signalsmith(M, chans, speed, semitones, sampleRate, onProgress) {
  const nch = chans.length;
  const len = chans[0].length;
  M._presetDefault(nch, sampleRate);
  M._setTransposeSemitones(semitones, 8000 / sampleRate); // "tonalityHz" 8000 (como a própria biblioteca)
  const inLat = M._inputLatency();
  const outLat = M._outputLatency();

  const CHUNK = 16384;                                     // amostras de entrada por bloco
  const BUF = Math.max(CHUNK, inLat) * Math.ceil(Math.max(1, 1 / speed) + 1);
  const ptr = M._setBuffers(nch, BUF);
  let hf = null;                                           // vista Float32 da memória do WASM
  const heap = () => {                                     // (refeita se a memória crescer)
    const b = M.HEAP8.buffer;
    if (!hf || hf.buffer !== b) hf = new Float32Array(b);
    return hf;
  };
  const inAt = (c) => (ptr >> 2) + BUF * c;
  const outAt = (c) => (ptr >> 2) + BUF * (c + nch);

  const total = Math.round(len / speed);
  const result = [];
  for (let c = 0; c < nch; c++) result.push(new Float32Array(outLat + total + outLat));
  let written = 0;

  const putIn = (from, n) => {
    const h = heap();
    for (let c = 0; c < nch; c++) {
      const dst = inAt(c);
      if (from >= 0 && from + n <= len) h.set(chans[c].subarray(from, from + n), dst);
      else for (let i = 0; i < n; i++) { const k = from + i; h[dst + i] = k >= 0 && k < len ? chans[c][k] : 0; }
    }
  };
  const takeOut = (n) => {
    const h = heap();
    for (let c = 0; c < nch; c++) {
      const src = outAt(c);
      const room = Math.min(n, result[c].length - written);
      if (room > 0) result[c].set(h.subarray(src, src + room), written);
    }
    written += n;
  };

  // 1) início
  const first = Math.min(inLat, len);
  putIn(0, inLat);
  M._seek(inLat, speed);

  // 2) corpo — a saída acumulada segue exatamente entrada ÷ velocidade
  let inPos = first;
  let outTarget = 0;
  const feed = (n) => {
    putIn(inPos, n);
    inPos += n;
    const want = Math.round((inPos - first) / speed) - outTarget;
    outTarget += want;
    M._process(n, want);
    takeOut(want);
  };
  while (inPos < len) {
    feed(Math.min(CHUNK, len - inPos));
    if (onProgress) onProgress(inPos / len);
  }

  // 3) fim: silêncio para a cauda sair, e flush
  let tail = inLat;
  while (tail > 0) { const n = Math.min(CHUNK, tail); feed(n); tail -= n; }
  M._flush(outLat);
  takeOut(outLat);

  // 4) alinhar: tirar o atraso inicial
  return result.map((c) => c.slice(outLat, outLat + total));
}

// ---------- Recurso (método antigo): WSOLA para a velocidade + reamostragem para o tom ----------

function fallback(chans, speed, semitones) {
  const ratio = Math.pow(2, (semitones || 0) / 12);       // tom: esticar por `ratio` e reamostrar
  let out = wsola(chans, speed / ratio);
  if (Math.abs(ratio - 1) > 1e-4) {
    const target = Math.round(chans[0].length / speed);
    out = out.map((c) => {
      const r = new Float32Array(target);
      for (let i = 0; i < target; i++) {
        const x = i * ratio, k = Math.floor(x), f = x - k;
        const a = c[k] || 0, b = c[k + 1] || 0;
        r[i] = a + (b - a) * f;
      }
      return r;
    });
  }
  return out;
}

function wsola(chans, speed) {
  const N = 2048, Hs = N / 2, Ha = Hs * speed, TOL = 512;
  const len = chans[0].length, nch = chans.length;
  const outLen = Math.max(1, Math.round(len / speed));
  const out = [];
  for (let c = 0; c < nch; c++) out.push(new Float32Array(outLen + N));
  const win = new Float32Array(N);
  for (let i = 0; i < N; i++) win[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / N);
  let mono = chans[0];
  if (nch > 1) {
    mono = new Float32Array(len);
    for (let c = 0; c < nch; c++) { const ch = chans[c]; for (let i = 0; i < len; i++) mono[i] += ch[i]; }
  }
  const score = (tgt, cand, step) => {
    let dot = 0, en = 1e-9;
    for (let i = 0; i < N; i += step) { const b = mono[cand + i]; dot += mono[tgt + i] * b; en += b * b; }
    return dot / Math.sqrt(en);
  };
  let prev = 0;
  for (let k = 0; ; k++) {
    const outPos = k * Hs;
    if (outPos >= outLen) break;
    const nominal = Math.round(k * Ha);
    if (nominal >= len) break;
    let best = Math.min(nominal, Math.max(0, len - N));
    const tgt = prev + Hs;
    if (k > 0 && tgt + N <= len) {
      const lo = Math.max(0, nominal - TOL), hi = Math.min(len - N, nominal + TOL);
      if (hi > lo) {
        let bs = -Infinity;
        for (let p = lo; p <= hi; p += 8) { const s = score(tgt, p, 8); if (s > bs) { bs = s; best = p; } }
        const lo2 = Math.max(lo, best - 8), hi2 = Math.min(hi, best + 8);
        bs = -Infinity; let fine = best;
        for (let p = lo2; p <= hi2; p++) { const s = score(tgt, p, 2); if (s > bs) { bs = s; fine = p; } }
        best = fine;
      }
    }
    const n = Math.min(N, len - best);
    for (let c = 0; c < nch; c++) { const src = chans[c], dst = out[c]; for (let i = 0; i < n; i++) dst[outPos + i] += src[best + i] * win[i]; }
    prev = best;
  }
  for (let c = 0; c < nch; c++) { const dst = out[c]; for (let i = 0; i < Hs && i < outLen; i++) dst[i] /= Math.max(win[i], 0.05); }
  return out.map((c) => c.slice(0, outLen));
}
