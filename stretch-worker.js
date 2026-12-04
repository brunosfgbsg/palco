// Palco — mudança de velocidade sem mudar o tom (WSOLA), calculada antes de tocar.
// Corre num "worker" (em paralelo), para não bloquear o ecrã nem o som.
//
// Recebe: { id, chans: [Float32Array, …], speed }   (speed 1.1 = 10% mais rápido)
// Devolve: { id, chans: [Float32Array, …] }  ou  { id, error }
//
// Como funciona: corta a música em pedaços de ~46 ms que se sobrepõem a meio. Para tocar
// mais depressa, salta-se um pouco à frente entre pedaços (mais devagar: um pouco atrás).
// Cada pedaço é escolhido, perto da posição ideal, onde a forma de onda melhor continua o
// anterior — assim as junções não se ouvem e o tom não muda.

self.onmessage = (e) => {
  const { id, chans, speed } = e.data;
  try {
    const out = wsola(chans, speed);
    self.postMessage({ id, chans: out }, out.map((c) => c.buffer));
  } catch (err) {
    self.postMessage({ id, error: String(err && err.message || err) });
  }
};

function wsola(chans, speed) {
  const N = 2048;            // tamanho do pedaço
  const Hs = N / 2;          // passo à saída (sobreposição de 50%)
  const Ha = Hs * speed;     // passo à entrada
  const TOL = 512;           // procura ± amostras à volta da posição ideal
  const len = chans[0].length;
  const nch = chans.length;
  const outLen = Math.max(1, Math.round(len / speed));
  const out = [];
  for (let c = 0; c < nch; c++) out.push(new Float32Array(outLen + N));

  // janela de Hann (com 50% de sobreposição, a soma dá exatamente 1)
  const win = new Float32Array(N);
  for (let i = 0; i < N; i++) win[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / N);

  // sinal mono só para escolher os pedaços
  let mono = chans[0];
  if (nch > 1) {
    mono = new Float32Array(len);
    for (let c = 0; c < nch; c++) {
      const ch = chans[c];
      for (let i = 0; i < len; i++) mono[i] += ch[i];
    }
  }

  const score = (tgt, cand, step) => {
    let dot = 0, en = 1e-9;
    for (let i = 0; i < N; i += step) {
      const b = mono[cand + i];
      dot += mono[tgt + i] * b;
      en += b * b;
    }
    return dot / Math.sqrt(en);
  };

  let prev = 0;
  for (let k = 0; ; k++) {
    const outPos = k * Hs;
    if (outPos >= outLen) break;
    const nominal = Math.round(k * Ha);
    if (nominal >= len) break;
    let best = Math.min(nominal, Math.max(0, len - N));
    const tgt = prev + Hs; // continuação natural do pedaço anterior
    if (k > 0 && tgt + N <= len) {
      const lo = Math.max(0, nominal - TOL);
      const hi = Math.min(len - N, nominal + TOL);
      if (hi > lo) {
        // procura grossa (de 8 em 8) e depois fina (de 1 em 1) à volta da melhor
        let bs = -Infinity;
        for (let p = lo; p <= hi; p += 8) {
          const s = score(tgt, p, 8);
          if (s > bs) { bs = s; best = p; }
        }
        const lo2 = Math.max(lo, best - 8), hi2 = Math.min(hi, best + 8);
        bs = -Infinity;
        let fine = best;
        for (let p = lo2; p <= hi2; p++) {
          const s = score(tgt, p, 2);
          if (s > bs) { bs = s; fine = p; }
        }
        best = fine;
      }
    }
    const n = Math.min(N, len - best);
    for (let c = 0; c < nch; c++) {
      const src = chans[c], dst = out[c];
      for (let i = 0; i < n; i++) dst[outPos + i] += src[best + i] * win[i];
    }
    prev = best;
  }
  // o primeiro meio pedaço só tem metade da janela: repor o volume
  for (let c = 0; c < nch; c++) {
    const dst = out[c];
    for (let i = 0; i < Hs && i < outLen; i++) dst[i] /= Math.max(win[i], 0.05);
  }
  return out.map((c) => c.slice(0, outLen));
}
