// SPDX-License-Identifier: GPL-3.0-or-later
"use strict";

// FreeRig710 JTTY receiver: a streaming, multi-signal decoder for the JTTY
// mode of WSJT-X 3.2 and later.
//
// The receive chain is FreeRig710's own design; the framing, code, gates and
// message-assembly rules follow the JTTY specification and the WSJT-X
// reference decoder (lib/jtty, GPL-3.0, Copyright (C) 2001-2026 by Joe Taylor,
// K1JT, and the WSJT Development Team) so that both ends agree on what a
// frame and a message are. See THIRD_PARTY_NOTICES.md.
//
//   audio (48 kHz) -> 8 kHz -> complex spectrogram (1/8-symbol steps, 7.8 Hz bins)
//     -> sync search over the whole passband: the 13 known sync tones of a
//        frame, first by energy, then added coherently over the sync block
//     -> timing/frequency refinement on the time-domain samples
//     -> 4-FSK tone correlations for all 59 symbols, decision-directed fine
//        frequency estimate
//     -> tail-biting list Viterbi (single-symbol, then 2- and 4-symbol
//        coherent blocks, then half-symbol energies), CRC-12 + reserved bit
//        + source grammar
//     -> verification of the decoded frame against the received signal:
//        coherence, and an envelope without gaps or tones in the wrong place
//     -> frames stitched into growing messages per signal.
//
// A strong frame is also seen, weaker, by candidates on its own frequency at
// another time and up to three tones away (part of its tones fall into their
// tone bins), and a tail-biting code now and then turns such a view into a
// codeword with a good CRC. Three things keep those out: a frame is decoded
// before the candidates that could be views of it, a decoded frame is
// compared with the frames decoded around it, and a decoded frame must
// account for the signal the way a constant-envelope FSK signal does. None
// of them stops a second station that overlaps the first: its own tones are
// all there, next to the other station's.
//
// No DOM dependency: loads through importScripts() in a Worker, as a classic
// <script>, or through require() in Node (tests).
(() => {
  const scope = typeof self !== "undefined" ? self : (typeof globalThis !== "undefined" ? globalThis : null);
  const codec = (typeof module !== "undefined" && module.exports)
    ? require("./jtty-codec.js")
    : scope.FT710_JTTY_CODEC;
  if (!codec) throw new Error("jtty-rx.js needs jtty-codec.js loaded first");

  const {
    SYNC_TONES, SYNC_SYMBOLS, DATA_SYMBOLS, FRAME_SYMBOLS, PAYLOAD_BITS, INFO_BITS,
    FRAME_SECONDS, TBCC_MEMORY, TBCC_STATES, INCOMING_TONE,
  } = codec;

  // ---------------------------------------------------------------- constants
  const FS = 8000;                    // internal sample rate
  const NSPS = 256;                   // samples per symbol at 8 kHz (31.25 baud)
  const FRAME_SAMPLES = FRAME_SYMBOLS * NSPS;          // 15104
  const HOP = 32;                     // spectrogram step: 1/8 symbol, 4 ms
  const ROWS_PER_SYMBOL = NSPS / HOP; // 8
  const NFFT = 1024;                  // zero-padded: 7.8125 Hz bins, 4 bins per tone
  const BIN_HZ = FS / NFFT;
  const BINS_PER_TONE = 4;
  const RING = 1 << 17;               // 16.4 s of 8 kHz audio
  const RING_MASK = RING - 1;
  const SPEC_ROWS = 128;              // spectrogram rows kept (covers one sync block)
  const SYNC_ROWS = 1024;             // sync-score rows kept (one frame ahead of the frame start examined)
  const SYNC_SPAN_ROWS = (SYNC_SYMBOLS - 1) * ROWS_PER_SYMBOL;   // 96
  const FRAME_ROWS = FRAME_SYMBOLS * ROWS_PER_SYMBOL;            // 472
  const PEAK_ROWS = 6;                // local-maximum half window in time (24 ms)
  const PEAK_BINS = 4;                // and in frequency (one tone spacing)
  // A view of a frame has its sync block inside that frame: the frame started
  // up to 56 symbols before the view or will start up to 13 symbols after it,
  // at most three and a half tones away.
  const VIEW_ROWS_AFTER = SYNC_SYMBOLS * ROWS_PER_SYMBOL;
  const VIEW_BINS = 3 * BINS_PER_TONE + 2;
  const DB_2500 = 10 * Math.log10(2500 / codec.BAUD);            // 19.03 dB
  const SNR_FLOOR_DB = -17;
  const GAP_MARK = "\u0001";          // a missed frame inside a message

  // Rotation tables exp(j 2 pi df j T) for a residual frequency df over
  // `symbols` consecutive symbols: steps of stepHz from -spanHz to +spanHz.
  function rotationTable(symbols, spanHz, stepHz) {
    const steps = 2 * Math.round(spanHz / stepHz) + 1;
    const tables = [];
    for (let step = 0; step < steps; step += 1) {
      const df = (step - (steps - 1) / 2) * stepHz;
      const table = new Float64Array(2 * symbols);
      for (let j = 0; j < symbols; j += 1) {
        const angle = 2 * Math.PI * df * j * NSPS / FS;
        table[2 * j] = Math.cos(angle);
        table[2 * j + 1] = Math.sin(angle);
      }
      tables.push(table);
    }
    return { steps, stepHz, spanHz, tables };
  }
  const COARSE_SCAN = rotationTable(SYNC_SYMBOLS, 4.0, 0.8);     // spectrogram stage, within one bin
  const SYNC_SCAN = rotationTable(SYNC_SYMBOLS, 6.0, 0.5);       // sync block on the samples
  const FRAME_SCAN = rotationTable(FRAME_SYMBOLS, 3.0, 0.1);     // whole frame, decision directed
  const VERIFY_SCAN = rotationTable(FRAME_SYMBOLS, 0.6, 0.05);   // whole frame, decoded tones
  // Segments of about ten symbols (0.32 s) that are added coherently.
  const SEGMENTS = Object.freeze([[0, 10], [10, 20], [20, 30], [30, 40], [40, 50], [50, 59]]);

  // Peak of a sampled curve by parabolic interpolation: { index, value }.
  function parabolicPeak(values, count) {
    let best = 0;
    for (let i = 1; i < count; i += 1) if (values[i] > values[best]) best = i;
    if (best === 0 || best === count - 1) return { index: best, value: values[best] };
    const y0 = values[best - 1];
    const y1 = values[best];
    const y2 = values[best + 1];
    const curvature = y0 - 2 * y1 + y2;
    if (curvature >= 0) return { index: best, value: y1 };
    const delta = 0.5 * (y0 - y2) / curvature;
    return { index: best + delta, value: y1 - 0.25 * (y0 - y2) * delta };
  }

  const DEFAULTS = Object.freeze({
    lowHz: 200,                       // lowest tone-0 frequency searched
    highHz: 2900,                     // highest tone-0 frequency searched
    rxHz: 1500,                       // operator's receive frequency (tone 0)
    toleranceHz: 20,                  // F Tol around rxHz with the relaxed sync gate
    coarseRatio: 1.5,                 // sync-tone energy over other-tone energy that earns a coherent look
    coarseCoherent: 13.0,             // coherent sync S/N (linear) in the spectrogram to become a candidate
    nearCoarseCoherent: 10.0,         //   ... within F Tol of rxHz
    wideCoherent: 16.0,               // coherent sync S/N on the samples to attempt a decode
    nearCoherent: 12.0,               //   ... within F Tol of rxHz or where a message continues
    syncHits: 5,                      // sync symbols (of 13) whose strongest tone is the sync tone
    syncSpread: 6,                    // sync symbols within 10 dB of the third strongest (constant envelope)
    syncDisplaced: 2,                 // most sync symbols with a strong wrong tone and no sync tone
    flutterSyncDb: 6.5,               // alternative gate for signals too unstable to add coherently:
    flutterSyncCount: 11,             //   per-symbol sync S/N (dB) and correct hard sync tones (of 13)
    verifyWide: 60.0,                 // decoded-frame coherence a frame needs to be accepted
    verifyNear: 50.0,                 //   ... within F Tol of rxHz or where a message continues
    maxDisplaced: 2,                  // most symbols (of 59) with a strong wrong tone and no decoded tone
    maxHoles: 35,                     // most symbols 12 dB below the frame's strong symbols
    hypotheses: 4,                    // CRC-tested candidates per decoder rung
    maxMessageLength: 400,
  });

  // --------------------------------------------------------------------- FFT
  class Fft {
    constructor(size) {
      this.size = size;
      this.re = new Float32Array(size);
      this.im = new Float32Array(size);
      this.rev = new Uint16Array(size);
      const bits = Math.round(Math.log2(size));
      for (let i = 0; i < size; i += 1) {
        let r = 0;
        for (let b = 0; b < bits; b += 1) r |= ((i >> b) & 1) << (bits - 1 - b);
        this.rev[i] = r;
      }
      this.cos = new Float32Array(size / 2);
      this.sin = new Float32Array(size / 2);
      for (let i = 0; i < size / 2; i += 1) {
        this.cos[i] = Math.cos(-2 * Math.PI * i / size);
        this.sin[i] = Math.sin(-2 * Math.PI * i / size);
      }
    }

    // In-place forward transform of this.re/this.im (already bit-reversed).
    run() {
      const { size, re, im, cos, sin } = this;
      for (let len = 2; len <= size; len <<= 1) {
        const half = len >> 1;
        const step = size / len;
        for (let start = 0; start < size; start += len) {
          for (let j = 0, k = 0; j < half; j += 1, k += step) {
            const a = start + j;
            const b = a + half;
            const wr = cos[k];
            const wi = sin[k];
            const xr = re[b] * wr - im[b] * wi;
            const xi = re[b] * wi + im[b] * wr;
            re[b] = re[a] - xr;
            im[b] = im[a] - xi;
            re[a] += xr;
            im[a] += xi;
          }
        }
      }
    }
  }

  // -------------------------------------------------------------- resampling

  // Kaiser-windowed low-pass prototype for an L/M polyphase resampler.
  function besselI0(x) {
    let sum = 1;
    let term = 1;
    for (let k = 1; k < 40; k += 1) {
      term *= (x / (2 * k)) * (x / (2 * k));
      sum += term;
      if (term < 1e-12 * sum) break;
    }
    return sum;
  }

  function designLowpass(rate, passHz, stopHz, attenuationDb) {
    const transition = 2 * Math.PI * (stopHz - passHz) / rate;
    let taps = Math.ceil((attenuationDb - 8) / (2.285 * transition)) + 1;
    if (taps % 2 === 0) taps += 1;
    const beta = 0.1102 * (attenuationDb - 8.7);
    const cutoff = (passHz + stopHz) / 2 / rate;             // cycles per sample
    const h = new Float64Array(taps);
    const mid = (taps - 1) / 2;
    let sum = 0;
    for (let i = 0; i < taps; i += 1) {
      const x = i - mid;
      const sinc = x === 0 ? 2 * cutoff : Math.sin(2 * Math.PI * cutoff * x) / (Math.PI * x);
      const w = besselI0(beta * Math.sqrt(1 - (x / mid) * (x / mid))) / besselI0(beta);
      h[i] = sinc * w;
      sum += h[i];
    }
    for (let i = 0; i < taps; i += 1) h[i] /= sum;
    return h;
  }

  function gcd(a, b) {
    while (b) [a, b] = [b, a % b];
    return a;
  }

  // Streaming rational resampler to 8 kHz. 48 kHz (the FT-710 USB rate) is a
  // plain decimation by 6; 12 kHz WAV files resample by 2/3.
  class Resampler {
    constructor(inputRate) {
      const rate = Math.round(Number(inputRate));
      if (!(rate >= FS)) throw new Error(`unsupported sample rate ${inputRate}`);
      const g = gcd(rate, FS);
      this.inputRate = rate;
      this.up = FS / g;
      this.down = rate / g;
      this.passthrough = this.up === 1 && this.down === 1;
      if (this.passthrough) return;
      if (this.up > 8) throw new Error(`unsupported sample rate ${inputRate}`);
      // Keep 0-3.1 kHz, reject what would alias into it (above 4.9 kHz).
      const proto = designLowpass(rate * this.up, 3100, 4900, 70);
      this.tapsPerPhase = Math.ceil(proto.length / this.up);
      this.phases = [];
      for (let p = 0; p < this.up; p += 1) {
        const taps = new Float32Array(this.tapsPerPhase);
        for (let k = 0; k < this.tapsPerPhase; k += 1) {
          const index = p + k * this.up;
          taps[k] = index < proto.length ? proto[index] * this.up : 0;
        }
        this.phases.push(taps);
      }
      this.history = new Float32Array(this.tapsPerPhase);    // most recent input last
      this.pending = new Float32Array(0);
      this.position = 0;            // next output, in upsampled-sample units past history end
    }

    // samples: Float32Array or Int16Array at the input rate (unit scale is kept).
    process(samples, out) {
      if (this.passthrough) {
        for (let i = 0; i < samples.length; i += 1) out.push(samples[i]);
        return;
      }
      const n = this.tapsPerPhase;
      const total = this.history.length + samples.length;
      const work = new Float32Array(total);
      work.set(this.history, 0);
      for (let i = 0; i < samples.length; i += 1) work[n + i] = samples[i];
      // position counts upsampled samples; input sample j sits at j * up.
      const { up, down } = this;
      const limit = samples.length * up;
      let pos = this.position;
      while (pos < limit) {
        const newest = Math.floor(pos / up);          // newest input index used
        const phase = pos - newest * up;
        const taps = this.phases[phase];
        let acc = 0;
        const base = n + newest;                      // index in work of that input
        for (let k = 0; k < n; k += 1) acc += taps[k] * work[base - k];
        out.push(acc);
        pos += down;
      }
      this.position = pos - limit;
      this.history = work.slice(total - n);
    }
  }

  // ------------------------------------------------------- tone correlations

  // Complex correlations of `count` consecutive symbols, starting at sample
  // `start` of the 8 kHz ring, against the four tones f, f+31.25, ... Hz.
  // The reference phase runs on from the first symbol, so consecutive symbols
  // of a continuous-phase signal add coherently.
  //   out.re/out.im  [symbol * 4 + tone]  whole-symbol correlations
  //   out.half       [symbol * 4 + tone]  energy of the two half-symbol sums
  const TONE_COS = new Float64Array(NSPS);
  const TONE_SIN = new Float64Array(NSPS);
  for (let i = 0; i < NSPS; i += 1) {
    TONE_COS[i] = Math.cos(2 * Math.PI * i / NSPS);
    TONE_SIN[i] = Math.sin(2 * Math.PI * i / NSPS);
  }

  function correlateSymbols(ring, start, freqHz, count, out, phaseSymbols = 0) {
    const omega = 2 * Math.PI * freqHz / FS;
    const stepRe = Math.cos(omega);
    const stepIm = -Math.sin(omega);
    // Phase of the mixer at the first sample, counted from `phaseSymbols`
    // symbols earlier (so sync and data blocks of one frame share a reference).
    let phase0 = -omega * NSPS * phaseSymbols;
    phase0 -= 2 * Math.PI * Math.floor(phase0 / (2 * Math.PI));
    let mr = Math.cos(phase0);
    let mi = Math.sin(phase0);
    const half = NSPS / 2;
    const { re, im, half: halfEnergy } = out;
    for (let s = 0; s < count; s += 1) {
      const base = s * 4;
      let energy0 = 0, energy1 = 0, energy2 = 0, energy3 = 0;
      let r0 = 0, i0 = 0, r1 = 0, i1 = 0, r2 = 0, i2 = 0, r3 = 0, i3 = 0;
      let index = (start + s * NSPS) & RING_MASK;
      for (let h = 0; h < 2; h += 1) {
        let a0 = 0, b0 = 0, a1 = 0, b1 = 0, a2 = 0, b2 = 0, a3 = 0, b3 = 0;
        const first = h * half;
        for (let m = first; m < first + half; m += 1) {
          const x = ring[index];
          index = (index + 1) & RING_MASK;
          const yr = x * mr;
          const yi = x * mi;
          const next = mr * stepRe - mi * stepIm;
          mi = mr * stepIm + mi * stepRe;
          mr = next;
          a0 += yr; b0 += yi;
          // tone k: multiply by exp(-j 2 pi k m / 256)
          const c1 = TONE_COS[m], s1 = TONE_SIN[m];
          a1 += yr * c1 + yi * s1; b1 += yi * c1 - yr * s1;
          const m2 = (2 * m) & 255;
          const c2 = TONE_COS[m2], s2 = TONE_SIN[m2];
          a2 += yr * c2 + yi * s2; b2 += yi * c2 - yr * s2;
          const m3 = (3 * m) & 255;
          const c3 = TONE_COS[m3], s3 = TONE_SIN[m3];
          a3 += yr * c3 + yi * s3; b3 += yi * c3 - yr * s3;
        }
        r0 += a0; i0 += b0; r1 += a1; i1 += b1; r2 += a2; i2 += b2; r3 += a3; i3 += b3;
        energy0 += a0 * a0 + b0 * b0;
        energy1 += a1 * a1 + b1 * b1;
        energy2 += a2 * a2 + b2 * b2;
        energy3 += a3 * a3 + b3 * b3;
      }
      // Renormalize the mixer once per symbol against rounding drift.
      const norm = 1 / Math.hypot(mr, mi);
      mr *= norm;
      mi *= norm;
      re[base] = r0; im[base] = i0;
      re[base + 1] = r1; im[base + 1] = i1;
      re[base + 2] = r2; im[base + 2] = i2;
      re[base + 3] = r3; im[base + 3] = i3;
      halfEnergy[base] = energy0;
      halfEnergy[base + 1] = energy1;
      halfEnergy[base + 2] = energy2;
      halfEnergy[base + 3] = energy3;
    }
  }

  const makeCorrelations = (symbols) => ({
    re: new Float64Array(symbols * 4),
    im: new Float64Array(symbols * 4),
    half: new Float64Array(symbols * 4),
  });

  // ------------------------------------------------------------- TBCC decoder

  // Trellis tables for 1-, 2- and 4-symbol steps. For a step of `len` input
  // bits from predecessor state p with input word u (first bit most
  // significant): the next state and the tones sent, two bits per tone.
  const TRELLIS = new Map();
  function trellisFor(len) {
    let table = TRELLIS.get(len);
    if (table) return table;
    const words = 1 << len;
    const tones = new Uint8Array(TBCC_STATES * words);
    for (let p = 0; p < TBCC_STATES; p += 1) {
      for (let u = 0; u < words; u += 1) {
        let state = p;
        let packed = 0;
        for (let i = 0; i < len; i += 1) {
          const bit = (u >> (len - 1 - i)) & 1;
          const next = ((state << 1) | bit) & (TBCC_STATES - 1);
          const dropped = (state >> (TBCC_MEMORY - 1)) & 1;
          packed |= INCOMING_TONE[2 * next + dropped] << (2 * i);
          state = next;
        }
        tones[p * words + u] = packed;
      }
    }
    table = { len, words, tones };
    TRELLIS.set(len, table);
    return table;
  }

  const workspace = {
    prev: new Float64Array(TBCC_STATES),
    curr: new Float64Array(TBCC_STATES),
    decisions: new Uint8Array(DATA_SYMBOLS * TBCC_STATES),
    branch: new Float64Array(DATA_SYMBOLS * TBCC_STATES * 16),
    bits: new Uint8Array(INFO_BITS),
  };

  // Branch metrics for coherent blocks of `blockLength` symbols (the last
  // block is shorter when 46 is not a multiple). metric = |sum of the block's
  // tone correlations|^2 / symbols in the block.
  function blockLayout(blockLength) {
    const blocks = [];
    for (let first = 0; first < DATA_SYMBOLS; first += blockLength) {
      blocks.push({ first, len: Math.min(blockLength, DATA_SYMBOLS - first) });
    }
    return blocks;
  }
  const LAYOUTS = new Map([1, 2, 4].map((len) => [len, blockLayout(len)]));

  function fillBranchMetrics(blocks, observation) {
    const { branch } = workspace;
    const { re, im, energy } = observation;
    for (let b = 0; b < blocks.length; b += 1) {
      const { first, len } = blocks[b];
      const { words, tones } = trellisFor(len);
      const base = b * TBCC_STATES * 16;
      for (let p = 0; p < TBCC_STATES; p += 1) {
        for (let u = 0; u < words; u += 1) {
          const packed = tones[p * words + u];
          let value;
          if (energy) {
            value = energy[first * 4 + (packed & 3)];
          } else {
            let sr = 0;
            let si = 0;
            for (let i = 0; i < len; i += 1) {
              const k = (first + i) * 4 + ((packed >> (2 * i)) & 3);
              sr += re[k];
              si += im[k];
            }
            value = (sr * sr + si * si) / len;
          }
          branch[base + p * 16 + u] = value;
        }
      }
    }
  }

  // Wrap-around Viterbi over the circular trellis, then every end state whose
  // survivor closes on itself is a candidate; candidates are ranked by their
  // own (single-pass) path metric. Returns up to `limit` candidates as
  // { bits: Uint8Array(46), metric }.
  function listDecode(observation, blockLength, limit, passes = 2) {
    const blocks = LAYOUTS.get(blockLength);
    fillBranchMetrics(blocks, observation);
    const { branch, decisions } = workspace;
    let { prev, curr } = workspace;
    prev.fill(0);
    for (let pass = 0; pass < passes; pass += 1) {
      for (let b = 0; b < blocks.length; b += 1) {
        const len = blocks[b].len;
        const words = 1 << len;
        const base = b * TBCC_STATES * 16;
        const shift = TBCC_MEMORY - len;
        const dec = b * TBCC_STATES;
        for (let s = 0; s < TBCC_STATES; s += 1) {
          // Predecessors of s share its high bits; `d` is what was shifted out.
          const u = s & (words - 1);
          const low = s >> len;
          let best = -Infinity;
          let bestD = 0;
          for (let d = 0; d < words; d += 1) {
            const p = low | (d << shift);
            const value = prev[p] + branch[base + p * 16 + u];
            if (value > best) { best = value; bestD = d; }
          }
          curr[s] = best;
          decisions[dec + s] = bestD;
        }
        const swap = prev; prev = curr; curr = swap;
      }
    }
    const found = [];
    for (let end = 0; end < TBCC_STATES; end += 1) {
      let state = end;
      let metric = 0;
      for (let b = blocks.length - 1; b >= 0; b -= 1) {
        const len = blocks[b].len;
        const words = 1 << len;
        const u = state & (words - 1);
        const p = (state >> len) | (decisions[b * TBCC_STATES + state] << (TBCC_MEMORY - len));
        metric += branch[b * TBCC_STATES * 16 + p * 16 + u];
        state = p;
      }
      if (state !== end) continue;
      found.push({ end, metric });
    }
    found.sort((a, b) => b.metric - a.metric);
    const result = [];
    for (let i = 0; i < found.length && result.length < limit; i += 1) {
      const bits = new Uint8Array(INFO_BITS);
      let state = found[i].end;
      for (let b = blocks.length - 1; b >= 0; b -= 1) {
        const { first, len } = blocks[b];
        const words = 1 << len;
        const u = state & (words - 1);
        for (let j = 0; j < len; j += 1) bits[first + j] = (u >> (len - 1 - j)) & 1;
        state = (state >> len) | (decisions[b * TBCC_STATES + state] << (TBCC_MEMORY - len));
      }
      result.push({ bits, metric: found[i].metric });
    }
    return result;
  }

  // The decoder ladder for one frame's 46 data-symbol observations.
  //   data.re/data.im/data.half as produced by correlateSymbols
  // A candidate is accepted when the reserved bit is zero, the CRC holds,
  // the payload is not the all-zero sentinel and the source grammar is valid.
  // Returns { payload, frame, rung, rank } or null.
  const RUNGS = Object.freeze([
    { name: "L1", block: 1, half: false },
    { name: "L2", block: 2, half: false },
    { name: "L4", block: 4, half: false },
    { name: "H1", block: 1, half: true },
  ]);

  function decodeData(data, options = {}) {
    const limit = options.hypotheses ?? DEFAULTS.hypotheses;
    const rungs = options.rungs ?? RUNGS.length;
    const energy = new Float64Array(DATA_SYMBOLS * 4);
    for (let r = 0; r < rungs; r += 1) {
      const rung = RUNGS[r];
      let observation;
      if (rung.half) {
        observation = { energy: data.half };
      } else if (rung.block === 1) {
        for (let i = 0; i < energy.length; i += 1) energy[i] = data.re[i] * data.re[i] + data.im[i] * data.im[i];
        observation = { energy };
      } else {
        observation = { re: data.re, im: data.im };
      }
      const candidates = listDecode(observation, rung.block, limit);
      for (let rank = 0; rank < candidates.length; rank += 1) {
        const { bits } = candidates[rank];
        if (options.inspect) options.inspect({ bits, rung: rung.name, rank });
        if (bits[32] !== 0) continue;                       // reserved-zero bit
        if (!codec.crcValid(bits)) continue;
        let any = 0;
        for (let i = 0; i < PAYLOAD_BITS; i += 1) any |= bits[i];
        if (!any) break;                                    // all-zero sentinel ends the rung
        const payload = bits.slice(0, PAYLOAD_BITS);
        const frame = codec.describeFrame(payload);
        if (!frame) continue;                               // not a valid source atom
        return { payload, frame, rung: rung.name, rank };
      }
    }
    return null;
  }

  // ----------------------------------------------------------------- receiver

  class Receiver {
    // callbacks.update(message)  a message started, grew, completed or expired
    // callbacks.frame(info)      every accepted frame (diagnostics)
    // Hooks for simulations and tests only: candidate (every look at a sync
    // peak), attempt (every decode attempt), reject (why a candidate or a
    // decoded frame was dropped), inspect (every codeword the decoder lists).
    constructor(callbacks = {}, options = {}) {
      this.callbacks = callbacks;
      this.options = { ...DEFAULTS, ...options };
      this.fft = new Fft(NFFT);
      this.reset(options.sampleRate || 48000);
    }

    configure(options = {}) {
      Object.assign(this.options, options);
      this.updateSearchBins();
    }

    reset(sampleRate = this.inputRate) {
      this.inputRate = Math.round(Number(sampleRate) || 48000);
      this.resampler = new Resampler(this.inputRate);
      this.ring = new Float32Array(RING);
      this.count = 0;                 // 8 kHz samples received
      this.rows = 0;                  // spectrogram rows computed
      this.syncRows = 0;              // sync-score rows computed
      this.scanRow = 0;               // next frame-start row to examine
      this.spec = null;
      this.updateSearchBins();
      this.active = [];
      this.recent = [];
      this.aliasRefs = [];
      this.nextId = 1;
      this.deferred = [];
      this.stats = {
        candidates: 0, deferred: 0, looks: 0, gated: 0, attempts: 0,
        frames: 0, sticky: 0, rejected: 0, implausible: 0, aliases: 0,
      };
      this.syncData = makeCorrelations(SYNC_SYMBOLS);
      this.frameData = makeCorrelations(FRAME_SYMBOLS);
      this.dataView = {
        re: this.frameData.re.subarray(SYNC_SYMBOLS * 4),
        im: this.frameData.im.subarray(SYNC_SYMBOLS * 4),
        half: this.frameData.half.subarray(SYNC_SYMBOLS * 4),
      };
      this.phasorRe = new Float64Array(FRAME_SYMBOLS);
      this.phasorIm = new Float64Array(FRAME_SYMBOLS);
      this.scanValues = new Float64Array(128);
      this.rowOffsets = new Int32Array(SYNC_SYMBOLS);
      this.syncOwn = new Float64Array(SYNC_SYMBOLS);
      this.syncSorted = new Float64Array(SYNC_SYMBOLS);
      this.syncOthers = new Float64Array(SYNC_SYMBOLS * 3);
      this.frameOwn = new Float64Array(FRAME_SYMBOLS);
      this.frameSorted = new Float64Array(FRAME_SYMBOLS);
      this.frameOthers = new Float64Array(FRAME_SYMBOLS * 3);
      this.segmentPower = new Float64Array(SEGMENTS.length);
      this.scratch = [];
    }

    updateSearchBins() {
      const low = Math.max(60, Math.min(3600, Number(this.options.lowHz) || DEFAULTS.lowHz));
      const high = Math.max(low, Math.min(3700, Number(this.options.highHz) || DEFAULTS.highHz));
      const first = Math.max(PEAK_BINS + 1, Math.ceil(low / BIN_HZ));
      const last = Math.min(NFFT / 2 - 3 * BINS_PER_TONE - PEAK_BINS - 2, Math.floor(high / BIN_HZ));
      if (this.spec && this.binFirst === first && this.binLast === Math.max(first, last)) return;
      this.binFirst = first;
      this.binLast = Math.max(first, last);
      this.searchBins = this.binLast - this.binFirst + 1;
      // The spectrogram keeps the searched tone-0 bins, the three tones above
      // them and the neighbours the peak test looks at.
      this.specFirst = this.binFirst - PEAK_BINS;
      this.syncWidth = this.searchBins + 2 * PEAK_BINS;
      this.specBins = this.syncWidth + 3 * BINS_PER_TONE;
      this.spec = new Float32Array(SPEC_ROWS * this.specBins);
      this.specRe = new Float32Array(SPEC_ROWS * this.specBins);
      this.specIm = new Float32Array(SPEC_ROWS * this.specBins);
      this.sync = new Float32Array(SYNC_ROWS * this.syncWidth);
      this.syncPower = new Float32Array(SYNC_ROWS * this.syncWidth);
      this.rows = this.count >= NSPS ? Math.floor((this.count - NSPS) / HOP) + 1 : 0;
      this.syncRows = Math.max(0, this.rows - SYNC_SPAN_ROWS);
      this.scanRow = this.syncRows;
      this.deferred = [];
    }

    get seconds() { return this.count / FS; }

    // Feed audio at the configured input rate: Int16Array (full scale 32768)
    // or Float32Array (full scale 1.0).
    feed(samples) {
      if (!samples || !samples.length) return;
      const out = this.scratch;
      out.length = 0;
      this.resampler.process(samples, out);
      const scale = samples instanceof Int16Array ? 1 / 32768 : 1;
      const ring = this.ring;
      for (let i = 0; i < out.length; i += 1) {
        ring[this.count & RING_MASK] = out[i] * scale;
        this.count += 1;
        if (this.count >= NSPS && ((this.count - NSPS) % HOP) === 0) this.advance();
      }
    }

    // Call when the audio stream stops: candidates still waiting get their
    // turn and open messages are closed as "ended".
    end() {
      const waiting = this.deferred.sort((a, b) => b.power - a.power);
      this.deferred = [];
      for (const item of waiting) {
        this.tryCandidate(item.row * HOP, (this.binFirst + item.column - PEAK_BINS) * BIN_HZ, { coarse: item.coarse });
      }
      for (const message of this.active) this.emit(message, "ended");
      this.active = [];
    }

    advance() {
      this.computeSpectrumRow();
      if (this.rows > SYNC_SPAN_ROWS) this.computeSyncRow();
      // A frame that starts at row r is complete (with a margin for the
      // timing refinement) once row r + FRAME_ROWS + 2 has been computed.
      while (this.scanRow + PEAK_ROWS < this.syncRows && this.scanRow + FRAME_ROWS + 2 <= this.rows) {
        this.scanFrameStarts(this.scanRow);
        this.scanRow += 1;
      }
    }

    computeSpectrumRow() {
      const { fft, ring, specBins } = this;
      const { re, im, rev } = fft;
      const start = this.rows * HOP;
      for (let i = 0; i < NFFT; i += 1) {
        const j = rev[i];
        re[j] = i < NSPS ? ring[(start + i) & RING_MASK] : 0;
        im[j] = 0;
      }
      fft.run();
      const base = (this.rows % SPEC_ROWS) * specBins;
      const first = this.specFirst;
      for (let b = 0; b < specBins; b += 1) {
        const k = first + b;
        this.specRe[base + b] = re[k];
        this.specIm[base + b] = im[k];
        this.spec[base + b] = re[k] * re[k] + im[k] * im[k];
      }
      this.rows += 1;
    }

    // Sync score for frames whose first symbol is spectrogram row `syncRows`.
    // Where the 13 sync tones carry clearly more energy than the other three
    // tones of the same symbols, the 13 complex bins are added coherently
    // (over a small residual frequency inside the bin) and the score is that
    // sum over the noise estimate; elsewhere the score is zero. The sum itself
    // is kept too: together they tell which of two overlapping candidates is
    // the frame.
    computeSyncRow() {
      const row = this.syncRows;
      const out = (row % SYNC_ROWS) * this.syncWidth;
      const { spec, specRe, specIm, specBins, syncWidth, rowOffsets } = this;
      const threshold = this.options.coarseRatio;
      for (let j = 0; j < SYNC_SYMBOLS; j += 1) {
        rowOffsets[j] = ((row + j * ROWS_PER_SYMBOL) % SPEC_ROWS) * specBins;
      }
      const zr = this.phasorRe;
      const zi = this.phasorIm;
      for (let c = 0; c < syncWidth; c += 1) {
        let signal = 0;
        let all = 0;
        for (let j = 0; j < SYNC_SYMBOLS; j += 1) {
          const at = rowOffsets[j] + c;
          const p0 = spec[at];
          const p1 = spec[at + 4];
          const p2 = spec[at + 8];
          const p3 = spec[at + 12];
          all += p0 + p1 + p2 + p3;
          const tone = SYNC_TONES[j];
          signal += tone === 0 ? p0 : tone === 1 ? p1 : tone === 2 ? p2 : p3;
        }
        const noise = (all - signal) / 3;
        let score = 0;
        let power = 0;
        if (noise > 0 && signal >= threshold * noise) {
          // A tone on bin b advances by b/4 turn per symbol between windows.
          const bin = this.specFirst + c;
          for (let j = 0; j < SYNC_SYMBOLS; j += 1) {
            const at = rowOffsets[j] + c + 4 * SYNC_TONES[j];
            const xr = specRe[at];
            const xi = specIm[at];
            switch ((bin * j) & 3) {
              case 0: zr[j] = xr; zi[j] = xi; break;
              case 1: zr[j] = xi; zi[j] = -xr; break;
              case 2: zr[j] = -xr; zi[j] = -xi; break;
              default: zr[j] = -xi; zi[j] = xr; break;
            }
          }
          let best = 0;
          for (let step = 0; step < COARSE_SCAN.steps; step += 1) {
            const table = COARSE_SCAN.tables[step];
            let sr = 0;
            let si = 0;
            for (let j = 0; j < SYNC_SYMBOLS; j += 1) {
              const co = table[2 * j];
              const sn = table[2 * j + 1];
              sr += zr[j] * co + zi[j] * sn;
              si += zi[j] * co - zr[j] * sn;
            }
            const power = sr * sr + si * si;
            if (power > best) best = power;
          }
          score = best / noise;
          power = best;
        }
        this.sync[out + c] = score;
        this.syncPower[out + c] = power;
      }
      this.syncRows += 1;
    }

    // Examine frame-start row `row`: retries that are due where open messages
    // expect a frame, then every local maximum of the sync score. A candidate
    // with a stronger sync starting shortly after it, close in frequency,
    // waits until that one has been decoded: it may be a view of it.
    scanFrameStarts(row) {
      const time = row * HOP / FS;
      this.prune(time);
      this.stickyRetries(time);
      if (row < PEAK_ROWS) return;
      const { options } = this;
      const lowest = Math.min(options.coarseCoherent, options.nearCoarseCoherent);
      const width = this.syncWidth;
      const at = (row % SYNC_ROWS) * width;
      for (let c = PEAK_BINS; c < width - PEAK_BINS; c += 1) {
        const value = this.sync[at + c];
        if (value < lowest) continue;
        if (value < options.coarseCoherent) {
          const hz = (this.binFirst + c - PEAK_BINS) * BIN_HZ;
          if (Math.abs(hz - options.rxHz) > options.toleranceHz + BIN_HZ) continue;
        }
        let peak = true;
        for (let dr = -PEAK_ROWS; dr <= PEAK_ROWS && peak; dr += 1) {
          const other = (((row + dr) % SYNC_ROWS) * width) + c;
          for (let dc = -PEAK_BINS; dc <= PEAK_BINS; dc += 1) {
            if (dr === 0 && dc === 0) continue;
            const v = this.sync[other + dc];
            // Of equal neighbours the earlier/lower one is the peak.
            if (v > value || (v === value && (dr < 0 || (dr === 0 && dc < 0)))) { peak = false; break; }
          }
        }
        if (!peak) continue;
        this.stats.candidates += 1;
        const power = this.syncPower[at + c];
        const later = this.strongerLater(row, c, power);
        if (later >= 0) {
          this.stats.deferred += 1;
          this.deferred.push({ row, column: c, power, coarse: value, after: later });
          continue;
        }
        this.tryCandidate(row * HOP, (this.binFirst + c - PEAK_BINS) * BIN_HZ, { coarse: value });
      }
      this.flushDeferred(row);
    }

    // Row of the strongest sync that starts within 13 symbols after (row,
    // column), at most three and a half tones away, and is at least 1 dB
    // stronger than `power` (a view is 2 dB or more below its frame); -1 when
    // there is none.
    strongerLater(row, column, power) {
      const width = this.syncWidth;
      const last = Math.min(this.syncRows - 1, row + VIEW_ROWS_AFTER);
      const low = Math.max(0, column - VIEW_BINS);
      const high = Math.min(width - 1, column + VIEW_BINS);
      let best = 1.26 * power;
      let bestRow = -1;
      for (let r = row + PEAK_ROWS + 1; r <= last; r += 1) {
        const at = (r % SYNC_ROWS) * width;
        for (let c = low; c <= high; c += 1) {
          if (this.syncPower[at + c] > best) { best = this.syncPower[at + c]; bestRow = r; }
        }
      }
      return bestRow;
    }

    // Decode the waiting candidates whose stronger neighbour has had its turn,
    // strongest first. One that still has a stronger candidate waiting close
    // after it keeps waiting for that one.
    flushDeferred(row) {
      if (!this.deferred.length) return;
      const waiting = this.deferred.sort((a, b) => b.power - a.power);
      this.deferred = [];
      for (const item of waiting) {
        let after = item.after;
        for (const other of waiting) {
          if (other.done || other.power <= item.power) continue;
          if (other.row <= item.row || other.row > item.row + VIEW_ROWS_AFTER) continue;
          if (Math.abs(other.column - item.column) > VIEW_BINS) continue;
          if (other.after > after) after = other.after;
        }
        if (after + PEAK_ROWS >= row) {
          item.after = after;
          this.deferred.push(item);
          continue;
        }
        item.done = true;
        this.tryCandidate(item.row * HOP, (this.binFirst + item.column - PEAK_BINS) * BIN_HZ, { coarse: item.coarse });
      }
    }

    // The 13 sync symbols at (start, freq) on the time-domain samples: tone
    // energies for the per-symbol statistics and, from the correlations on
    // the expected tones, the coherent sum over the block maximized over a
    // residual frequency. Noise is the mean energy of the three other tones.
    measureSync(start, freq) {
      const sync = this.syncData;
      correlateSymbols(this.ring, start, freq, SYNC_SYMBOLS, sync);
      let signal = 0;
      let all = 0;
      let hits = 0;
      const zr = this.phasorRe;
      const zi = this.phasorIm;
      for (let j = 0; j < SYNC_SYMBOLS; j += 1) {
        let bestTone = 0;
        let bestPower = -1;
        for (let k = 0; k < 4; k += 1) {
          const p = sync.re[j * 4 + k] * sync.re[j * 4 + k] + sync.im[j * 4 + k] * sync.im[j * 4 + k];
          all += p;
          if (k === SYNC_TONES[j]) signal += p;
          if (p > bestPower) { bestPower = p; bestTone = k; }
        }
        if (bestTone === SYNC_TONES[j]) hits += 1;
        zr[j] = sync.re[j * 4 + SYNC_TONES[j]];
        zi[j] = sync.im[j * 4 + SYNC_TONES[j]];
      }
      const noise = (all - signal) / 3;
      const scan = this.scanValues;
      for (let step = 0; step < SYNC_SCAN.steps; step += 1) {
        const table = SYNC_SCAN.tables[step];
        let sr = 0;
        let si = 0;
        for (let j = 0; j < SYNC_SYMBOLS; j += 1) {
          const co = table[2 * j];
          const sn = table[2 * j + 1];
          sr += zr[j] * co + zi[j] * sn;
          si += zi[j] * co - zr[j] * sn;
        }
        scan[step] = sr * sr + si * si;
      }
      const peak = parabolicPeak(scan, SYNC_SCAN.steps);
      return {
        signal, all, hits, noise,
        power: peak.value,
        syncDb: noise > 0 && signal > 0 ? 10 * Math.log10(signal / noise) : -99,
        coherent: noise > 0 ? peak.value / noise : 0,       // noise is already summed over the block
        dfHz: (peak.index - (SYNC_SCAN.steps - 1) / 2) * SYNC_SCAN.stepHz,
      };
    }

    // Constant-envelope evidence on the sync block last measured. A frame has
    // all 13 sync tones at about one level, also underneath another station;
    // a view of something else matches in a few symbols only, however
    // strongly, and has nothing where it does not match. Returns
    //   spread     symbols within 10 dB of the third strongest sync tone
    //   displaced  symbols where a wrong tone is strong and the sync tone is
    //              not within those 10 dB
    //   coherent   the coherent sum again, with no symbol counting for more
    //              than twice the third strongest amplitude
    syncEnvelope(sync) {
      const data = this.syncData;
      const own = this.syncOwn;
      const sorted = this.syncSorted;
      const others = this.syncOthers;
      const zr = this.phasorRe;
      const zi = this.phasorIm;
      let n = 0;
      for (let j = 0; j < SYNC_SYMBOLS; j += 1) {
        for (let k = 0; k < 4; k += 1) {
          const p = data.re[j * 4 + k] * data.re[j * 4 + k] + data.im[j * 4 + k] * data.im[j * 4 + k];
          if (k === SYNC_TONES[j]) own[j] = p;
          else { others[n] = p; n += 1; }
        }
        sorted[j] = own[j];
      }
      sorted.sort();
      const reference = sorted[SYNC_SYMBOLS - 3];
      // Median of the other tones: a noise floor that a few strong bins do not move.
      const ranked = Float64Array.from(others).sort();
      const floor = ranked[(ranked.length - 1) >> 1] / Math.LN2;
      const strong = Math.max(12 * floor, reference / 4);
      let spread = 0;
      let displaced = 0;
      for (let j = 0; j < SYNC_SYMBOLS; j += 1) {
        if (own[j] >= reference / 10) spread += 1;
        else if (Math.max(others[3 * j], others[3 * j + 1], others[3 * j + 2]) >= strong) displaced += 1;
        zr[j] = data.re[j * 4 + SYNC_TONES[j]];
        zi[j] = data.im[j * 4 + SYNC_TONES[j]];
        if (own[j] > 4 * reference && own[j] > 0) {
          const scale = Math.sqrt(4 * reference / own[j]);
          zr[j] *= scale;
          zi[j] *= scale;
        }
      }
      const scan = this.scanValues;
      for (let step = 0; step < SYNC_SCAN.steps; step += 1) {
        const table = SYNC_SCAN.tables[step];
        let sr = 0;
        let si = 0;
        for (let j = 0; j < SYNC_SYMBOLS; j += 1) {
          const co = table[2 * j];
          const sn = table[2 * j + 1];
          sr += zr[j] * co + zi[j] * sn;
          si += zi[j] * co - zr[j] * sn;
        }
        scan[step] = sr * sr + si * si;
      }
      const peak = parabolicPeak(scan, SYNC_SCAN.steps);
      return { spread, displaced, floor, coherent: sync.noise > 0 ? peak.value / sync.noise : 0 };
    }

    usable(start) {
      return start >= 0 && start + FRAME_SAMPLES <= this.count && this.count - start <= RING - 4 * NSPS;
    }

    // Refine the start sample around a coarse estimate by the coherent sync
    // power (a spectrogram step is 32 samples), then settle the frequency.
    refine(start, freq, first, span = 16) {
      let best = first;
      let bestStart = start;
      for (const step of [8, 2]) {
        const center = bestStart;
        for (let offset = -span; offset <= span; offset += step) {
          if (offset === 0 || !this.usable(center + offset)) continue;
          const trial = this.measureSync(center + offset, freq);
          if (trial.coherent > best.coherent) { best = trial; bestStart = center + offset; }
        }
        span = 6;
      }
      // Re-centre the mixer on the estimated frequency for the final numbers.
      const tuned = freq + best.dfHz;
      const sync = this.measureSync(bestStart, tuned);
      return { start: bestStart, freq: tuned + sync.dfHz, sync };
    }

    // Whether (time, freq) is where an open message expects its next frames.
    continuationOf(time, freq) {
      let best = null;
      for (const message of this.active) {
        const dt = time - message.latest;
        const gap = Math.round(dt / FRAME_SECONDS);
        if (gap < 1 || gap > 3) continue;
        if (Math.abs(dt - gap * FRAME_SECONDS) >= 0.1) continue;
        const df = Math.abs(freq - message.freq);
        if (df >= 10 + 3 * (gap - 1)) continue;
        if (!best || df < best.df) best = { message, gap, df };
      }
      return best;
    }

    isRecent(time, freq) {
      return this.recent.some((frame) => Math.abs(frame.freq - freq) < 12 && Math.abs(frame.time - time) < 0.05);
    }

    // A decoded frame whose tones repeat those of a frame accepted a moment
    // ago, a whole number of symbols and of tones away, is a view of that
    // frame (the WSJT-X decoder has the same test, on hard decisions). A
    // second station on top of the first has its own tones and agrees with it
    // by chance only. Should a view ever be accepted before its frame, the
    // frame still gets through: it has clearly more of its sync tones right
    // (`hits`), which neither fading nor phase can give a view.
    isAlias(time, freq, tones, hits) {
      for (const ref of this.aliasRefs) {
        if (hits >= ref.hits + 3) continue;
        const offset = (freq - ref.freq) / codec.TONE_SPACING_HZ;
        const tone = Math.round(offset);
        if (Math.abs(tone) > 3 || Math.abs(offset - tone) > 0.3) continue;
        const symbols = (time - ref.time) * codec.BAUD;
        const shift = Math.round(symbols);
        if (Math.abs(symbols - shift) > 0.3 || Math.abs(shift) >= FRAME_SYMBOLS) continue;
        if (shift === 0 && tone === 0) continue;             // the same frame again, not a view of it
        let overlap = 0;
        let agree = 0;
        for (let j = 0; j < FRAME_SYMBOLS; j += 1) {
          const m = j + shift;
          if (m < 0 || m >= FRAME_SYMBOLS) continue;
          const seen = ref.tones[m] - tone;                  // a higher candidate sees the frame's tones lower
          if (seen < 0 || seen > 3) continue;
          overlap += 1;
          if (tones[j] === seen) agree += 1;
        }
        // Unrelated frames agree in a quarter of the symbols.
        if (overlap >= 9 && agree >= 0.25 * overlap + 3 * Math.sqrt(0.1875 * overlap) + 1) return true;
      }
      return false;
    }

    // Correlate all 59 symbols of a frame; fills this.frameData and returns
    // the strongest tone of every symbol.
    demodulate(start, freq) {
      const frame = this.frameData;
      correlateSymbols(this.ring, start, freq, FRAME_SYMBOLS, frame);
      const hard = new Uint8Array(FRAME_SYMBOLS);
      for (let j = 0; j < FRAME_SYMBOLS; j += 1) {
        let bestTone = 0;
        let bestPower = -1;
        for (let k = 0; k < 4; k += 1) {
          const p = frame.re[j * 4 + k] * frame.re[j * 4 + k] + frame.im[j * 4 + k] * frame.im[j * 4 + k];
          if (p > bestPower) { bestPower = p; bestTone = k; }
        }
        hard[j] = bestTone;
      }
      return hard;
    }

    // Coherence of the frame along a tone sequence: the correlations on those
    // tones are added coherently within segments of about ten symbols, the
    // segment powers are summed, and the residual frequency that maximizes
    // the sum is found. Returns { value (per-symbol power units), dfHz } and
    // leaves the segment powers at that frequency in this.segmentPower.
    frameCoherence(tones, scan) {
      const frame = this.frameData;
      const zr = this.phasorRe;
      const zi = this.phasorIm;
      for (let j = 0; j < FRAME_SYMBOLS; j += 1) {
        zr[j] = frame.re[j * 4 + tones[j]];
        zi[j] = frame.im[j * 4 + tones[j]];
      }
      const values = this.scanValues;
      for (let step = 0; step < scan.steps; step += 1) {
        const table = scan.tables[step];
        let total = 0;
        for (let s = 0; s < SEGMENTS.length; s += 1) {
          const [first, last] = SEGMENTS[s];
          let sr = 0;
          let si = 0;
          for (let j = first; j < last; j += 1) {
            const co = table[2 * j];
            const sn = table[2 * j + 1];
            sr += zr[j] * co + zi[j] * sn;
            si += zi[j] * co - zr[j] * sn;
          }
          total += (sr * sr + si * si) / (last - first);
        }
        values[step] = total;
      }
      const peak = parabolicPeak(values, scan.steps);
      const table = scan.tables[Math.max(0, Math.min(scan.steps - 1, Math.round(peak.index)))];
      for (let s = 0; s < SEGMENTS.length; s += 1) {
        const [first, last] = SEGMENTS[s];
        let sr = 0;
        let si = 0;
        for (let j = first; j < last; j += 1) {
          sr += zr[j] * table[2 * j] + zi[j] * table[2 * j + 1];
          si += zi[j] * table[2 * j] - zr[j] * table[2 * j + 1];
        }
        this.segmentPower[s] = (sr * sr + si * si) / (last - first);
      }
      return { value: peak.value, dfHz: (peak.index - (scan.steps - 1) / 2) * scan.stepHz };
    }

    // How well a decoded frame (`tones`) accounts for the received symbols
    // (this.frameData; `hard` is the strongest tone of each symbol).
    //   coherence  segment-coherent power on the decoded tones over the mean
    //              power of the other tones; no segment counts for more than
    //              two and a half times the third weakest, so that a strong
    //              burst in part of the frame cannot carry the rest
    //   holes      symbols whose decoded tone is 12 dB below the frame's
    //              strong symbols: an FSK signal has no gaps in its envelope,
    //              and one that has faded in most of a frame does not decode
    //   displaced  holes in which another tone is strong: within 6 dB of the
    //              frame's strong symbols and far above the noise floor (the
    //              median of the other tones). Where a signal fades, noise
    //              takes the symbol and is not strong; a second station is
    //              strong next to the decoded tone, not instead of it; energy
    //              instead of the decoded tone is another signal's, of which
    //              the codeword fits only a part.
    assess(tones, hard) {
      const check = this.frameCoherence(tones, VERIFY_SCAN);
      const frame = this.frameData;
      const own = this.frameOwn;
      const sorted = this.frameSorted;
      const others = this.frameOthers;
      let signal = 0;
      let all = 0;
      let errors = 0;
      let n = 0;
      for (let j = 0; j < FRAME_SYMBOLS; j += 1) {
        for (let k = 0; k < 4; k += 1) {
          const p = frame.re[j * 4 + k] * frame.re[j * 4 + k] + frame.im[j * 4 + k] * frame.im[j * 4 + k];
          all += p;
          if (k === tones[j]) { signal += p; own[j] = p; }
          else { others[n] = p; n += 1; }
        }
        sorted[j] = own[j];
        if (hard[j] !== tones[j]) errors += 1;
      }
      const noise = (all - signal) / 3;                       // summed over 59 symbols
      const perSymbol = noise / FRAME_SYMBOLS;
      const segments = Float64Array.from(this.segmentPower).sort();
      const cap = 2.5 * segments[2];
      let capped = 0;
      for (let i = 0; i < segments.length; i += 1) capped += Math.min(segments[i], cap);

      sorted.sort();
      const reference = sorted[FRAME_SYMBOLS - 5];            // fifth strongest: the frame's strong symbols
      const ranked = Float64Array.from(others).sort();
      const floor = ranked[(ranked.length - 1) >> 1] / Math.LN2;
      const strong = Math.max(12 * floor, reference / 4);
      let holes = 0;
      let displaced = 0;
      for (let j = 0; j < FRAME_SYMBOLS; j += 1) {
        if (own[j] >= reference / 16) continue;
        holes += 1;
        if (Math.max(others[3 * j], others[3 * j + 1], others[3 * j + 2]) >= strong) displaced += 1;
      }

      return {
        coherence: perSymbol > 0 ? capped / perSymbol : 0,
        raw: perSymbol > 0 ? check.value / perSymbol : 0,
        dfHz: check.dfHz,
        signal, noise, errors, holes, displaced,
      };
    }

    // Remove a residual frequency from the frame's correlations (all tones of
    // symbol j turn by the same angle; the loss inside a symbol is negligible
    // for a fraction of a hertz).
    rotateFrame(dfHz) {
      const frame = this.frameData;
      const step = -2 * Math.PI * dfHz * NSPS / FS;
      for (let j = 0; j < FRAME_SYMBOLS; j += 1) {
        const co = Math.cos(step * j);
        const sn = Math.sin(step * j);
        for (let k = 0; k < 4; k += 1) {
          const index = j * 4 + k;
          const r = frame.re[index];
          const i = frame.im[index];
          frame.re[index] = r * co - i * sn;
          frame.im[index] = r * sn + i * co;
        }
      }
    }

    // Refine, gate, demodulate, decode and verify one candidate frame start.
    //   info.sticky   gap number when this is a retry at a remembered position
    tryCandidate(coarseStart, coarseFreq, info = {}) {
      if (!this.usable(coarseStart) || coarseStart + FRAME_SAMPLES + 24 > this.count) return false;
      const { options } = this;
      this.stats.looks += 1;
      const first = this.measureSync(coarseStart, coarseFreq);
      const refined = this.refine(coarseStart, coarseFreq, first, info.sticky ? 12 : 16);
      const { start, sync } = refined;
      let { freq } = refined;
      const time = start / FS;
      if (this.isRecent(time, freq)) return false;

      const continuation = info.sticky ? null : this.continuationOf(time, freq);
      const near = Math.abs(freq - options.rxHz) <= options.toleranceHz;
      const expected = Boolean(info.sticky || continuation || near);
      // Signals too unstable to add coherently over 0.4 s pass on per-symbol evidence.
      const unstable = sync.syncDb >= options.flutterSyncDb && sync.hits >= options.flutterSyncCount;
      const envelope = this.syncEnvelope(sync);
      this.callbacks.candidate?.({ time, freq, sync, envelope, coarse: info.coarse, sticky: info.sticky || 0, near, continuation: Boolean(continuation) });
      if (!info.sticky && !unstable) {
        if (envelope.coherent < (expected ? options.nearCoherent : options.wideCoherent)) {
          this.callbacks.reject?.({ time, freq, reason: "sync" });
          return false;
        }
        if (sync.hits < options.syncHits
          || envelope.spread < options.syncSpread
          || envelope.displaced > options.syncDisplaced) {
          this.stats.gated += 1;
          this.callbacks.reject?.({ time, freq, reason: sync.hits < options.syncHits ? "hits" : envelope.spread < options.syncSpread ? "spread" : "displaced sync" });
          return false;
        }
      }

      this.stats.attempts += 1;
      this.callbacks.attempt?.({ time, freq, sync, sticky: info.sticky || 0 });
      let hard = this.demodulate(start, freq);
      // Decision-directed frequency: the strongest tones of all 59 symbols
      // pin the frequency much better than the 13 sync symbols alone.
      const directed = this.frameCoherence(hard, FRAME_SCAN);
      if (Math.abs(directed.dfHz) > 1.2) {
        freq += directed.dfHz;
        hard = this.demodulate(start, freq);
      } else if (Math.abs(directed.dfHz) > 0.02) {
        freq += directed.dfHz;
        this.rotateFrame(directed.dfHz);
      }

      const decoded = decodeData(this.dataView, {
        hypotheses: options.hypotheses,
        // Half-symbol energies only help signals with fast phase changes,
        // which show per-symbol sync evidence without adding coherently.
        rungs: sync.syncDb >= 3 && sync.hits >= 8 ? RUNGS.length : RUNGS.length - 1,
        inspect: this.callbacks.inspect ? (candidate) => this.inspectCandidate(candidate, time, freq, hard, sync.hits) : null,
      });
      if (!decoded) {
        this.callbacks.reject?.({ time, freq, reason: "decode" });
        return false;
      }

      // Verify the decoded frame against the signal: with all 59 tones known,
      // a real frame adds up coherently segment by segment and has its tones
      // in every symbol; a codeword fitted to noise or to part of another
      // signal does not.
      const tones = codec.frameTones(decoded.payload);
      const verdict = this.assess(tones, hard);
      const { signal, noise, coherence } = verdict;
      if (!unstable && coherence < (expected ? options.verifyNear : options.verifyWide)) {
        this.stats.rejected += 1;
        this.callbacks.reject?.({ time, freq, reason: "coherence", verdict });
        return false;
      }
      if (verdict.displaced > options.maxDisplaced || verdict.holes > options.maxHoles) {
        this.stats.implausible += 1;
        this.callbacks.reject?.({ time, freq, reason: verdict.displaced > options.maxDisplaced ? "displaced" : "holes", verdict });
        return false;
      }
      freq += verdict.dfHz;
      let snr = SNR_FLOOR_DB;
      if (noise > 0 && signal > noise) snr = Math.max(SNR_FLOOR_DB, 10 * Math.log10((signal - noise) / noise) - DB_2500);

      if (this.isAlias(time, freq, tones, sync.hits)) {
        this.stats.aliases += 1;
        this.callbacks.reject?.({ time, freq, reason: "alias" });
        return false;
      }

      this.stats.frames += 1;
      if (info.sticky) this.stats.sticky += 1;
      this.aliasRefs.push({ time, freq, tones, hits: sync.hits });
      if (this.aliasRefs.length > 32) this.aliasRefs.shift();
      const accepted = {
        time, freq, snr, start,
        text: decoded.frame.text,
        structured: decoded.frame.structured,
        eom: decoded.frame.eom,
        atom: decoded.frame.atom,
        payload: decoded.payload,
        rung: decoded.rung,
        rank: decoded.rank,
        syncDb: sync.syncDb,
        syncHits: sync.hits,
        syncSpread: envelope.spread,
        coherentSync: envelope.coherent,
        coherence,
        unstable,
        syncDisplaced: envelope.displaced,
        symbolErrors: verdict.errors,
        holes: verdict.holes,
        displaced: verdict.displaced,
        sticky: info.sticky || 0,
      };
      this.callbacks.frame?.(accepted);
      this.merge(accepted);
      return true;
    }

    // Diagnostics for simulations: the verification numbers of any candidate
    // codeword of the decoder's lists, CRC or not.
    inspectCandidate(candidate, time, freq, hard, hits) {
      const tones = codec.frameTones(candidate.bits.slice(0, PAYLOAD_BITS));
      const verdict = this.assess(tones, hard);
      this.callbacks.inspect({
        time, freq, rung: candidate.rung, rank: candidate.rank,
        coherence: verdict.coherence,
        raw: verdict.raw,
        errors: verdict.errors,
        holes: verdict.holes,
        displaced: verdict.displaced,
        alias: this.isAlias(time, freq, tones, hits),
        crc: codec.crcValid(candidate.bits) && candidate.bits[32] === 0,
        bits: candidate.bits,
      });
    }

    merge(frame) {
      const continuation = this.continuationOf(frame.time, frame.freq);
      this.recent.push({ time: frame.time, freq: frame.freq });
      let message;
      if (continuation) {
        message = continuation.message;
        if (continuation.gap > 1) {
          message.raw += GAP_MARK + frame.text.replace(/^ /, "");
        } else {
          message.raw += (message.separator ? " " : "") + frame.text;
        }
        message.frames += 1;
      } else {
        message = {
          id: this.nextId,
          start: frame.time,
          snr: frame.snr,
          raw: frame.text,
          frames: 1,
          retries: 0,
        };
        this.nextId += 1;
        if (!frame.eom) this.active.push(message);
      }
      if (message.raw.length > this.options.maxMessageLength) message.raw = message.raw.slice(0, this.options.maxMessageLength);
      message.separator = frame.structured;
      message.freq = frame.freq;
      message.latest = frame.time;
      message.latestSnr = frame.snr;
      message.retries = 0;
      if (frame.eom) {
        this.active = this.active.filter((item) => item !== message);
        this.emit(message, "complete");
      } else {
        this.emit(message, "growing");
      }
    }

    emit(message, state) {
      const visible = message.raw.split(GAP_MARK).join(" ... ");
      this.callbacks.update?.({
        id: message.id,
        state,
        freq: message.freq,
        snr: message.snr,
        latestSnr: message.latestSnr,
        start: message.start,
        latest: message.latest,
        frames: message.frames,
        raw: visible,
        text: codec.stripFillerText(visible),
      });
    }

    // Try the decoder directly where an open message expects its next frame
    // when the sync search found nothing there.
    stickyRetries(time) {
      for (const message of this.active.slice()) {
        const next = message.retries + 1;
        if (next > 3) continue;
        const expected = message.latest + next * FRAME_SECONDS;
        if (time < expected + 0.12) continue;
        message.retries = next;
        if (this.isRecent(expected, message.freq)) continue;
        this.tryCandidate(Math.round(expected * FS), message.freq, { sticky: next });
      }
    }

    prune(time) {
      this.recent = this.recent.filter((frame) => frame.time > time - 2 * FRAME_SECONDS);
      this.aliasRefs = this.aliasRefs.filter((ref) => ref.time > time - 2 * FRAME_SECONDS);
      const keep = [];
      for (const message of this.active) {
        if (time - message.latest > 3 * FRAME_SECONDS + 0.2) this.emit(message, "expired");
        else keep.push(message);
      }
      this.active = keep;
    }
  }

  // Convenience for tests and offline use: decode a whole recording.
  // Returns the final state of every message, in order of appearance.
  function decodeBuffer(samples, sampleRate, options = {}) {
    const messages = new Map();
    const frames = [];
    const receiver = new Receiver({
      update: (message) => messages.set(message.id, message),
      frame: (frame) => frames.push(frame),
    }, { ...options, sampleRate });
    const chunk = Math.max(1, Math.round(sampleRate / 10));
    for (let offset = 0; offset < samples.length; offset += chunk) {
      receiver.feed(samples.subarray(offset, Math.min(samples.length, offset + chunk)));
    }
    // Flush: two frames of silence let the last frame and its retries finish.
    const tail = samples instanceof Int16Array ? new Int16Array(chunk) : new Float32Array(chunk);
    const flush = Math.ceil((FRAME_SECONDS * 5 + 1) * sampleRate / chunk);
    for (let i = 0; i < flush; i += 1) receiver.feed(tail);
    receiver.end();
    return { messages: [...messages.values()], frames, stats: receiver.stats };
  }

  const api = Object.freeze({
    FS, NSPS, FRAME_SAMPLES, HOP, BIN_HZ, DEFAULTS, GAP_MARK,
    Resampler, Receiver, decodeBuffer,
    correlateSymbols, makeCorrelations, decodeData, listDecode,
  });

  if (scope) scope.FT710_JTTY_RX = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})();
