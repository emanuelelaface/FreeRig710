"use strict";

// JTTY modem loopback: transmit audio from frontend/jtty-codec.js, through
// band noise, into the streaming receiver of frontend/jtty-rx.js (the code the
// JTTY console runs in its decoder Worker). Deterministic: fixed random seeds.

const assert = require("assert");
const path = require("path");

const frontend = path.join(__dirname, "..", "frontend");
const codec = require(path.join(frontend, "jtty-codec.js"));
const rx = require(path.join(frontend, "jtty-rx.js"));

function makeRandom(seed) {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  let spare = null;
  const gauss = () => {
    if (spare !== null) { const value = spare; spare = null; return value; }
    let u;
    let v;
    let s;
    do { u = 2 * next() - 1; v = 2 * next() - 1; s = u * u + v * v; } while (s >= 1 || s === 0);
    const scale = Math.sqrt(-2 * Math.log(s) / s);
    spare = v * scale;
    return u * scale;
  };
  return { next, gauss };
}

// Standard deviation of white noise that puts a tone of amplitude 1 at
// `snrDb` in a 2500 Hz bandwidth (the reference bandwidth of WSJT-X reports).
function noiseSigma(snrDb, rate) {
  return Math.sqrt(0.5 * rate / (5000 * Math.pow(10, snrDb / 10)));
}

// A buffer of noise with the given transmissions in it.
//   signals: [{ text, f0, start (s), gainDb, profile, drop: [frame indexes to blank] }]
function scene({ rate, seconds, snrDb, seed, signals, level = 0.02 }) {
  const random = makeRandom(seed);
  const sigma = Number.isFinite(snrDb) ? noiseSigma(snrDb, rate) : 0;
  const buffer = new Float32Array(Math.round(seconds * rate));
  for (let i = 0; i < buffer.length; i += 1) buffer[i] = sigma ? sigma * random.gauss() : 0;
  const sent = [];
  for (const signal of signals) {
    const plan = codec.planTransmission(signal.text, { profile: signal.profile });
    assert.ok(plan.ok, plan.error);
    const amplitude = Math.pow(10, (signal.gainDb || 0) / 20);
    let offset = Math.round(signal.start * rate);
    let frame = 0;
    for (const message of plan.messages) {
      const wave = codec.synthesize(codec.tonesForFrames(message.frames), { sampleRate: rate, f0: signal.f0, amplitude });
      const frameSamples = wave.length / message.frames.length;
      for (let i = 0; i < wave.length; i += 1) {
        if (signal.drop && signal.drop.includes(frame + Math.floor(i / frameSamples))) continue;
        buffer[offset + i] += wave[i];
      }
      offset += wave.length;
      frame += message.frames.length;
      sent.push({ text: message.text, frames: message.frames.length, f0: signal.f0 });
    }
  }
  // Scale to an ordinary receive level.
  const scale = level / Math.max(sigma, 0.05);
  for (let i = 0; i < buffer.length; i += 1) buffer[i] *= scale;
  return { buffer, sent };
}

function toInt16(buffer) {
  const pcm = new Int16Array(buffer.length);
  for (let i = 0; i < buffer.length; i += 1) pcm[i] = Math.max(-32768, Math.min(32767, Math.round(buffer[i] * 32768)));
  return pcm;
}

const byFrequency = (a, b) => a.freq - b.freq;
let framesDecoded = 0;

// ---- 1. the console's own transmit audio (48 kHz, 16 bit, -28 dBFS) decodes cleanly
{
  const plan = codec.planTransmission("CQ CQ CQ DE SA7CHI SA7CHI K");
  const pcm = codec.synthesizePcm(plan.messages, { sampleRate: 48000, f0: 1500, levelDbfs: -28, padMs: 40 });
  const { messages, frames } = rx.decodeBuffer(pcm, 48000);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].state, "complete");
  assert.equal(messages[0].text, "CQ CQ CQ DE SA7CHI SA7CHI K");
  assert.equal(messages[0].frames, plan.frames.length);
  assert.ok(Math.abs(messages[0].freq - 1500) < 0.5, `frequency ${messages[0].freq}`);
  assert.ok(Math.abs(messages[0].start - 0.04) < 0.01, `start time ${messages[0].start}`);
  assert.equal(frames.length, plan.frames.length);
  framesDecoded += frames.length;
}

// ---- 2. three stations in noise at -12 dB, 48 kHz 16-bit audio as from the radio
{
  const { buffer, sent } = scene({
    rate: 48000, seconds: 24, snrDb: -12, seed: 12,
    signals: [
      { text: "CQ K1ABC CQ", f0: 612.4, start: 1.3 },
      { text: "SA7CHI DE OK2PDH UR 599 599 BTU", f0: 1503.7, start: 2.05 },
      { text: "TU NOW IH9YPJ 599 001", f0: 2347.1, start: 6.2 },
    ],
  });
  const { messages, frames } = rx.decodeBuffer(toInt16(buffer), 48000);
  messages.sort(byFrequency);
  assert.deepEqual(messages.map((message) => [message.state, message.text]), [
    ["complete", "CQ K1ABC CQ"],
    ["complete", "SA7CHI DE OK2PDH UR 599 599 BTU"],
    ["complete", "TU NOW IH9YPJ 599 001"],
  ]);
  messages.forEach((message, index) => {
    assert.ok(Math.abs(message.freq - sent[index].f0) < 2, `frequency of ${message.text}: ${message.freq}`);
    assert.ok(Math.abs(message.snr + 12) < 2.5, `reported S/N of ${message.text}: ${message.snr}`);
  });
  assert.equal(frames.length, sent.reduce((sum, message) => sum + message.frames, 0), "no frame beyond those sent");
  framesDecoded += frames.length;
}

// ---- 3. weak signals: at -15 dB nearly every frame decodes, and nothing else
{
  let sentFrames = 0;
  let decoded = 0;
  let extra = 0;
  for (let trial = 0; trial < 8; trial += 1) {
    const f0 = 500 + 290 * trial + 7.3;
    const { buffer, sent } = scene({
      rate: 8000, seconds: 9.5, snrDb: -15, seed: 150 + trial,
      signals: [{ text: `DE SM${trial}XYZ 599 TU`, f0, start: 1.1 + 0.07 * trial }],
    });
    const { frames } = rx.decodeBuffer(buffer, 8000);
    const mine = frames.filter((frame) => Math.abs(frame.freq - f0) < 4);
    sentFrames += sent[0].frames;
    decoded += mine.length;
    extra += frames.length - mine.length;
  }
  assert.ok(decoded >= 0.9 * sentFrames, `-15 dB: ${decoded} of ${sentFrames} frames`);
  assert.equal(extra, 0, "no false frames next to a weak signal");
  framesDecoded += decoded;
}

// ---- 4. noise alone decodes to nothing
{
  const { buffer } = scene({ rate: 8000, seconds: 90, snrDb: 0, seed: 4, signals: [] });
  const { frames, stats } = rx.decodeBuffer(buffer, 8000);
  assert.equal(frames.length, 0, "no frames from noise");
  assert.ok(stats.candidates > 100, "the sync search did look at the noise");
}

// ---- 5. a strong signal gives its own frames only: no shifted views of them
for (const snrDb of [0, 15]) {
  const text = "K1ABC DE SA7CHI GM UR 599 599 NAME EMANUELE QTH LUND BTU";
  const { buffer, sent } = scene({ rate: 8000, seconds: 34, snrDb, seed: 500 + snrDb, signals: [{ text, f0: 1418.9, start: 1.7 }] });
  const { messages, frames } = rx.decodeBuffer(buffer, 8000);
  assert.deepEqual(messages.map((message) => [message.state, message.text]), [["complete", text]]);
  assert.equal(frames.length, sent[0].frames, `${frames.length} frames decoded at ${snrDb} dB for ${sent[0].frames} sent`);
  framesDecoded += frames.length;
}

// ---- 6. two stations on top of each other, two tones apart, both decode
{
  const { buffer } = scene({
    rate: 8000, seconds: 14, snrDb: -4, seed: 62,
    signals: [
      { text: "CQ CQ DE K1ABC K1ABC K", f0: 1400, start: 1.0 },
      { text: "SA7CHI DE OK2PDH 599 TU", f0: 1462.5, start: 1.9 },
    ],
  });
  const { messages } = rx.decodeBuffer(buffer, 8000);
  messages.sort(byFrequency);
  assert.deepEqual(messages.map((message) => [message.state, message.text]), [
    ["complete", "CQ CQ DE K1ABC K1ABC K"],
    ["complete", "SA7CHI DE OK2PDH 599 TU"],
  ]);
  framesDecoded += messages.reduce((sum, message) => sum + message.frames, 0);
}

// ---- 7. a lost frame leaves a gap mark, the message still completes
{
  const text = "RAN ALL NIGHT ON BAND NOISE";
  const { buffer, sent } = scene({ rate: 8000, seconds: 16, snrDb: -8, seed: 7, signals: [{ text, f0: 1500, start: 1.2, drop: [2] }] });
  const { messages } = rx.decodeBuffer(buffer, 8000);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].state, "complete");
  assert.equal(messages[0].frames, sent[0].frames - 1);
  assert.match(messages[0].text, /^RAN ALL NI.* \.\.\. .*NOISE$/, messages[0].text);
  framesDecoded += messages[0].frames;
}

// ---- 8. a transmission that stops without its last frame expires as it stands
{
  const text = "CQ CQ DE K1ABC K1ABC K";
  const { buffer } = scene({ rate: 8000, seconds: 24, snrDb: -6, seed: 8, signals: [{ text, f0: 900, start: 1.0, drop: [4] }] });
  const { messages } = rx.decodeBuffer(buffer, 8000);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].state, "expired");
  assert.equal(messages[0].text, "CQ CQ DE K1ABC K1ABC");
  framesDecoded += messages[0].frames;
}

// ---- 9. idle filler frames are received and left out of the text
{
  const text = "NAME ALAN <<<<< <<<<< QTH NOTTINGHAM";
  const { buffer, sent } = scene({ rate: 8000, seconds: 22, snrDb: -8, seed: 9, signals: [{ text, f0: 1750, start: 1.0 }] });
  const { messages } = rx.decodeBuffer(buffer, 8000);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].state, "complete");
  assert.equal(messages[0].frames, sent[0].frames);
  assert.equal(messages[0].text, "NAME ALAN QTH NOTTINGHAM");
  assert.ok(messages[0].raw.includes("<<<<<"));
  framesDecoded += messages[0].frames;
}

// ---- 10. other sample rates (12 kHz recordings) and any chunking of the stream
{
  const { buffer } = scene({ rate: 12000, seconds: 9, snrDb: -10, seed: 10, signals: [{ text: "OK2PDH PD1ADA R+12", f0: 1511.5, start: 1.0 }] });
  const whole = rx.decodeBuffer(buffer, 12000);
  assert.deepEqual(whole.messages.map((message) => [message.state, message.text]), [["complete", "OK2PDH PD1ADA R+12"]]);
  const updates = [];
  const receiver = new rx.Receiver({ update: (message) => updates.push(message) }, { sampleRate: 12000 });
  for (let offset = 0, step = 1; offset < buffer.length; offset += step, step = 1 + (step * 7) % 1999) {
    receiver.feed(buffer.subarray(offset, Math.min(buffer.length, offset + step)));
  }
  receiver.feed(new Float32Array(12000 * 3));
  receiver.end();
  assert.deepEqual(updates.map((message) => message.state), ["growing", "growing", "complete"]);
  assert.equal(updates[2].text, whole.messages[0].text);
  assert.ok(Math.abs(updates[2].freq - whole.messages[0].freq) < 0.01);
  assert.ok(Math.abs(updates[2].start - whole.messages[0].start) < 0.001);
  framesDecoded += whole.frames.length;
}

// ---- 11. the receive frequency and tolerance only relax the sync gate: they hide nothing
{
  const { buffer } = scene({ rate: 8000, seconds: 6, snrDb: -10, seed: 11, signals: [{ text: "CQ K1ABC CQ", f0: 2600, start: 1.0 }] });
  const { messages } = rx.decodeBuffer(buffer, 8000, { rxHz: 700, toleranceHz: 10 });
  assert.deepEqual(messages.map((message) => message.text), ["CQ K1ABC CQ"]);
  framesDecoded += 1;
}

console.log(`JTTY modem loopback (${framesDecoded} frames through noise): OK`);
