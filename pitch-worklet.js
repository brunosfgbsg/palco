// Pitch shifter (AudioWorklet): muda o tom em meios-tons sem mudar a velocidade.
// Duas "cabeças de leitura" num buffer circular, com janelas sobrepostas
// (técnica de delay-line / granular). Com 0 meios-tons o som passa direto.

class PitchShifter extends AudioWorkletProcessor {
  static get parameterDescriptors() {
    return [{ name: 'semitones', defaultValue: 0, minValue: -24, maxValue: 24, automationRate: 'k-rate' }];
  }

  constructor() {
    super();
    this.size = 16384;
    this.mask = this.size - 1;
    this.buf = [new Float32Array(this.size), new Float32Array(this.size)];
    this.w = 0;
    this.phase = 0;
    this.win = 3072;
  }

  process(inputs, outputs, params) {
    const input = inputs[0], output = outputs[0];
    if (!output || !output.length) return true;
    const n = output[0].length;
    if (!input || !input.length) { for (const o of output) o.fill(0); return true; }
    const semis = params.semitones[0];
    const mask = this.mask;

    if (Math.abs(semis) < 0.01) {
      for (let c = 0; c < output.length; c++) {
        const inp = input[Math.min(c, input.length - 1)], out = output[c], b = this.buf[Math.min(c, 1)];
        let w = this.w;
        for (let i = 0; i < n; i++) { const x = inp[i]; out[i] = x; b[w] = x; w = (w + 1) & mask; }
      }
      this.w = (this.w + n) & mask;
      return true;
    }

    const ratio = Math.pow(2, semis / 12);
    const W = this.win;
    const step = (1 - ratio) / W;
    let endW = this.w, endPhase = this.phase;
    for (let c = 0; c < output.length; c++) {
      const inp = input[Math.min(c, input.length - 1)], out = output[c], b = this.buf[Math.min(c, 1)];
      let w = this.w, phase = this.phase;
      for (let i = 0; i < n; i++) {
        b[w] = inp[i];
        phase += step;
        phase -= Math.floor(phase);
        let y = 0;
        for (let k = 0; k < 2; k++) {
          let p = phase + k * 0.5;
          if (p >= 1) p -= 1;
          const r = w - (p * W + 1);
          const ri = Math.floor(r);
          const frac = r - ri;
          const a = b[ri & mask], a2 = b[(ri + 1) & mask];
          const g = 0.5 - 0.5 * Math.cos(6.283185307179586 * p);
          y += (a + (a2 - a) * frac) * g;
        }
        out[i] = y;
        w = (w + 1) & mask;
      }
      endW = w; endPhase = phase;
    }
    this.w = endW;
    this.phase = endPhase;
    return true;
  }
}

registerProcessor('pitch-shifter', PitchShifter);
