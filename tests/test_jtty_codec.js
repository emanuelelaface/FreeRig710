// SPDX-License-Identifier: GPL-3.0-or-later
"use strict";

// JTTY source codec, CRC-12, convolutional code and modulator of
// frontend/jtty-codec.js against reference values of WSJT-X 3.3.0-beta13:
// the worked examples of lib/jtty/jtty_design.md, the encoder vector of
// test_jtty_tbcc_code_profile.f90 and the packing expectations of
// test_jtty_source_codec.f90 (GPL-3.0, Copyright (C) 2001-2026 by Joe Taylor,
// K1JT, and the WSJT Development Team).

const assert = require("assert");
const path = require("path");

const J = require(path.join(__dirname, "..", "frontend", "jtty-codec.js"));
const P = J.PROFILE;
const A = J.atoms;
const R = J.ROLE;
const N = J.NUM_KIND;
const L = J.LOC_KIND;

// ---- protocol constants
assert.equal(J.FRAME_SYMBOLS, 59);
assert.equal(J.SYNC_SYMBOLS, 13);
assert.equal(J.DATA_SYMBOLS, 46);
assert.equal(J.PAYLOAD_BITS, 34);
assert.equal(J.INFO_BITS, 46);
assert.equal(J.BAUD, 31.25);
assert.equal(J.TONE_SPACING_HZ, 31.25);
assert.equal(J.FRAME_SECONDS, 1.888);
assert.equal(J.MAX_FRAMES, 16);
assert.deepEqual(Array.from(J.SYNC_TONES), [0, 2, 2, 3, 0, 0, 3, 2, 1, 3, 1, 2, 0]);
assert.equal(J.ALPHABET.length, 64);
assert.equal(new Set(J.ALPHABET).size, 64);
assert.equal(J.CRC_POLY, 0x80f);

// ---- worked examples of the specification: text, atom, end of message, bits 1-34
const golden = [
  ["CQ K1ABC CQ", A.call(J.CALL_ACTION.CQ, "K1ABC"), true, "0000100110111101111000110101000001", "0x026F78D41"],
  ["599 123", A.exchNum(R.FULL, N.SERIAL, 123), false, "1000000000000001111011000000001000", "0x20007B008"],
  ["599 123", A.exchNum(R.FULL, N.SERIAL, 123), true, "1000000000000001111011000000001001", "0x20007B009"],
  ["599 CA", A.exchLoc(R.FULL, L.STATE_PROVINCE, "CA"), true, "1000000000000110111010000000011001", "0x2001BA019"],
  ["599 05 NWT", A.zoneLoc(5, "NWT"), true, "0000001011011110010000110100101001", "0x00B790D29"],
  ["1D EMA", A.classSection(1, "D", J.arrlSectionIndex("EMA")), true, "0010000010110001011000000000101001", "0x082C58029"],
  ["599 156 1749", A.numTime(R.FULL, 156, 17 * 60 + 49), true, "1000000100111001000010110100111001", "0x204E42D39"],
  ["AGN?", A.control(0), true, "0000000000000000000000000001001001", "0x000000049"],
  ["FN42", A.grid4(R.FIELD_ONLY, "FN42"), true, "0001001010000110011000000001001001", "0x04A198049"],
  ["HELLO", A.text5("HELLO"), true, "0100010011100101010101010110001101", "0x11395558D"],
];
for (const [text, atom, eom, bits, hex] of golden) {
  const packed = J.packAtom(atom, eom);
  assert.ok(packed, text);
  assert.equal(J.bitsToString(packed), bits, `bits of ${text}`);
  assert.equal(J.bitsToHex(packed), hex, `hex of ${text}`);
  const unpacked = J.unpackAtom(packed);
  assert.ok(unpacked && unpacked.eom === eom, `unpack ${text}`);
  assert.equal(J.renderAtom(unpacked.atom).trim(), text, `render ${text}`);
}

// ---- CRC-12 and tail-biting convolutional code: reference encoder vector
const payload = [1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1];
const withCrc = [...payload, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 1, 0];
const dataTones = [3, 0, 1, 0, 3, 2, 1, 2, 1, 2, 0, 1, 2, 0, 1, 2, 0, 1, 2, 0, 1, 2, 0, 1, 2, 0, 1, 2, 0, 1, 2, 0, 1, 2, 0, 1, 2, 0, 1, 2, 0, 1, 2, 0, 3, 3];
assert.deepEqual(Array.from(J.appendCrc(payload)), withCrc, "CRC-12");
assert.deepEqual(Array.from(J.encodePayload(payload)), dataTones, "data tones");
assert.deepEqual(Array.from(J.frameTones(payload)), [...J.SYNC_TONES, ...dataTones], "frame tones");
assert.ok(J.crcValid(J.appendCrc(payload)));
for (let bit = 0; bit < J.INFO_BITS; bit += 1) {
  const damaged = Array.from(J.appendCrc(payload));
  damaged[bit] ^= 1;
  assert.ok(!J.crcValid(damaged), `CRC must catch an error in bit ${bit + 1}`);
}

// ---- automatic text packing: [text, frames, i2/n2 of frame 1, i2/n2 of frame 2, profile, canonical text]
// (-1: not checked)
const packing = [
  ["CQ KA1ABC CQ", 1, 0, 0, -1, -1], ["CQ K1ABC CQ", 1, 0, 0, -1, -1], ["K1A", 1, 0, 1, -1, -1], ["WB9XYZ", 1, 0, 1, -1, -1],
  ["TU WB9XYZ CQ", 1, 0, 2, -1, -1], ["WB9XYZ TU", 1, 0, 3, -1, -1], ["WB9XYZ AGN?", 1, 1, 0, -1, -1], ["TU NOW WB9XYZ", 1, 1, 1, -1, -1],
  ["WB9XYZ TU CQ KA1ABC CQ", 2, 0, 3, 0, 0], ["K1ABC TU NOW W1XYZ", 2, 0, 1, 1, 1], ["WB9XYZ 599 123", 2, 0, 1, 2, -1],
  ["599 MA", 1, 2, -1, -1, -1], ["599 FN42", 1, 2, -1, -1, -1], ["FN42", 1, 2, -1, -1, -1], ["1D EMA", 1, 2, -1, -1, -1], ["32F EMA", 1, 2, -1, -1, -1],
  ["1F DX", 1, 2, -1, -1, -1], ["2A CT", 1, 2, -1, -1, -1], ["10A CT", 1, 2, -1, -1, -1], ["32F DX", 1, 2, -1, -1, -1], ["0", 1, 2, -1, -1, -1],
  ["131071", 1, 2, -1, -1, -1], ["599 131071", 1, 2, -1, -1, -1], ["599 001", 2, -1, -1, -1, -1], ["599 05", 2, -1, -1, -1, -1],
  ["599 BRUCE", 2, -1, -1, -1, -1], ["131072", 2, 3, -1, 3, -1], ["000001", 2, 3, -1, 3, -1], ["01D EMA", 2, 3, -1, 3, -1], ["33D EMA", 2, 3, -1, 3, -1],
  ["1G EMA", 2, 3, -1, 3, -1], ["1D ZZZ", 2, 3, -1, 3, -1], ["1D EMAX", 2, 3, -1, 3, -1], ["K1ABC 1D EMAX QSL TU", 4, 0, 1, 3, -1],
  ["K1ABC 1D EMAX X QSL TU", 4, 0, 1, 3, -1], ["599 SA00", 2, -1, -1, -1, -1], ["599 A!", 2, -1, -1, -1, -1], ["599 XYZ", 1, 2, -1, -1, -1],
  ["599 0AB", 2, -1, -1, -1, -1], ["CQ K1ABC CQ!", 3, -1, -1, -1, -1], ["TEST WB9XYZ", 2, 3, -1, 0, 1], ["HI WB9XYZ", 2, 3, -1, 3, -1],
  ["K1ABC HELLO", 2, 0, 1, 3, -1], ["TEST AGN NR", 2, 3, -1, 2, -1], ["A".repeat(80), 16, 3, -1, 3, -1], ["", 0, -1, -1, -1, -1], ["   ", 0, -1, -1, -1, -1],
  ["599 A", 1, 3, -1, -1, -1], ["599 BRUCE F", 3, -1, -1, -1, -1], ["A599 MA", 2, 3, -1, 3, -1], ["VP2/KF2GHI", 2, 3, -1, 3, -1],
  ["VP2/KA1ABC", 2, 3, -1, 3, -1], ["QU1RK", 1, 3, -1, -1, -1], ["TU QU1RKP CQ", 3, 2, -1, 3, -1], ["WB9XYZABC", 2, 3, -1, 3, -1],
  ["K1A A", 1, 3, -1, -1, -1], ["PSE AGN NR", 2, -1, -1, -1, -1], ["AGN NR PSE", 2, 2, -1, 3, -1],
  ["cq  ka1abc   cq", 1, 0, 0, -1, -1], ["  vp2/kf2ghi  ", 2, 3, -1, 3, -1], ["A\0B", 1, 3, -1, -1, -1], ["A~B", 1, 3, -1, -1, -1], ["HELLO~", 1, 3, -1, -1, -1],
  ["HELLO\tWORLD", 3, 3, -1, 3, -1], ["HELLO\nWORLD", 3, 3, -1, 3, -1], ["HELLO\rWORLD", 3, 3, -1, 3, -1],
  // exchange profiles
  ["599 001", 1, 2, -1, -1, -1, P.RTTY_ROUNDUP], ["K1ABC 599 001", 2, 0, 1, 2, -1, P.RTTY_ROUNDUP], ["K1ABC 599 001", 3, 0, 1, -1, -1, P.UNKNOWN],
  ["599 05", 1, 2, -1, -1, -1, P.RTTY_ROUNDUP, "599 005"], ["599 0123", 1, 2, -1, -1, -1, P.RTTY_ROUNDUP, "599 123"],
  ["K1ABC 599 05 QSL TU", 3, 0, 1, 2, -1, P.RTTY_ROUNDUP, "K1ABC 599 005 QSL TU"], ["599 05 599 0123", 2, 2, -1, 2, -1, P.RTTY_ROUNDUP, "599 005 599 123"],
  ["599 000005", 1, 2, -1, -1, -1, P.RTTY_ROUNDUP, "599 005"], ["599 0", 1, 2, -1, -1, -1, P.RTTY_ROUNDUP, "599 000"],
  ["599 0000005", 3, -1, -1, -1, -1, P.RTTY_ROUNDUP], ["599 131072", 2, -1, -1, -1, -1, P.RTTY_ROUNDUP], ["599 05A", 2, -1, -1, -1, -1, P.RTTY_ROUNDUP],
  ["A599 05", 2, 3, -1, 3, -1, P.RTTY_ROUNDUP], ["599 05!", 2, -1, -1, -1, -1, P.RTTY_ROUNDUP], ["05", 1, 3, -1, -1, -1, P.RTTY_ROUNDUP],
  ["599 05", 2, -1, -1, -1, -1, P.FIELD_DAY], ["A".repeat(72) + " 599 05", 16, 3, -1, 3, -1, P.RTTY_ROUNDUP, "A".repeat(72) + " 599 005"],
  ["A".repeat(64) + " 599 05 599 0123", 15, 3, -1, 3, -1, P.RTTY_ROUNDUP, "A".repeat(64) + " 599 005 599 123"], ["001", 1, 3, -1, -1, -1, P.RTTY_ROUNDUP],
];
for (const [text, frames, i2a, n2a, i2b, n2b, profile, canonical] of packing) {
  const want = canonical ?? J.normalizeMessage(text);
  const packed = J.packMessage(text, { profile: profile ?? P.UNKNOWN });
  const label = JSON.stringify(text);
  assert.ok(packed.ok, `pack ${label}`);
  assert.equal(packed.text, want, `canonical text of ${label}`);
  assert.equal(packed.frames.length, frames, `frame count of ${label}`);
  assert.equal(J.renderFrames(packed.frames), want, `round trip of ${label}`);
  packed.frames.forEach((frame, index) => {
    assert.equal(frame[32], 0, "reserved bit");
    assert.equal(frame[33], index === packed.frames.length - 1 ? 1 : 0, `end-of-message bit of ${label}`);
    const i2 = frame[30] * 2 + frame[31];
    const n2 = frame[28] * 2 + frame[29];
    assert.ok(!(i2 === 1 && n2 >= 2), "unassigned frame type");
    if (index === 0 && i2a >= 0) assert.equal(i2, i2a, `i2 of frame 1 of ${label}`);
    if (index === 0 && n2a >= 0) assert.equal(n2, n2a, `n2 of frame 1 of ${label}`);
    if (index === 1 && i2b >= 0) assert.equal(i2, i2b, `i2 of frame 2 of ${label}`);
    if (index === 1 && n2b >= 0) assert.equal(n2, n2b, `n2 of frame 2 of ${label}`);
  });
}

// ---- the structured atom a text packs into: [text, atom, profile]
const atomChoice = [
  ["1F DX", A.classSection(1, "F", J.arrlSectionIndex("DX"))],
  ["2A CT", A.classSection(2, "A", J.arrlSectionIndex("CT"))],
  ["599 123", A.exchNum(R.FULL, N.GENERIC, 123)],
  ["123", A.exchNum(R.FIELD_ONLY, N.GENERIC, 123)],
  ["599 MA", A.exchLoc(R.FULL, L.QTH, "MA")],
  ["599 FN42", A.grid4(R.FULL, "FN42")],
  ["599 001", A.exchNum(R.FULL, N.SERIAL, 1), P.RTTY_ROUNDUP],
  ["599 123", A.exchNum(R.FULL, N.SERIAL, 123), P.RTTY_ROUNDUP],
  ["599 MA", A.exchLoc(R.FULL, L.STATE_PROVINCE, "MA"), P.RTTY_ROUNDUP],
  ["123", A.exchNum(R.FIELD_ONLY, N.GENERIC, 123), P.RTTY_ROUNDUP],
  ["599 123", A.exchNum(R.FULL, N.GENERIC, 123), P.FIELD_DAY],
  ["599 MA", A.exchLoc(R.FULL, L.QTH, "MA"), P.FIELD_DAY],
];
for (const [text, atom, profile] of atomChoice) {
  const packed = J.packMessage(text, { profile: profile ?? P.UNKNOWN });
  assert.equal(packed.frames.length, 1, text);
  assert.equal(J.bitsToString(packed.frames[0]), J.bitsToString(J.packAtom(atom, true)), `atom of ${text}`);
}

// ---- rejected input
assert.equal(J.packMessage("599 001", { profile: -1 }).ok, false);
assert.equal(J.packMessage("599 001", { profile: 3 }).ok, false);
assert.equal(J.packMessage("A".repeat(73) + " 599 05", { profile: P.RTTY_ROUNDUP }).ok, false, "canonical text over 80 characters");

// ---- the 18 control phrases are single frames
assert.equal(J.CONTROL_TEXT.length, 18);
J.CONTROL_TEXT.forEach((phrase, id) => {
  const packed = J.packMessage(id === 4 ? "  agn   nr  " : phrase);
  assert.equal(packed.frames.length, 1, phrase);
  const unpacked = J.unpackAtom(packed.frames[0]);
  assert.ok(unpacked.eom && unpacked.atom.kind === J.ATOM.CONTROL && unpacked.atom.subtype === id, phrase);
});

// ---- frame types 1.2 and 1.3 are unassigned: a receiver must not print them
for (const n2 of [2, 3]) {
  const word = J.pack28("K1ABC") * 16 + 4 * n2 + 1;
  assert.equal(J.unpackAtom(J.bitsFromString(word.toString(2).padStart(32, "0") + "00")), null);
}

// ---- frame counts quoted in the design notes
for (const [text, frames] of [
  ["CQ K1ABC CQ", 1], ["CQ KA1ABC CQ", 1], ["WB9XYZ", 1], ["WB9XYZ TU CQ KA1ABC CQ", 2], ["WB9XYZ 599 123", 2],
  ["599 123", 1], ["599 MA", 1], ["599 FN42", 1], ["1D EMA", 1], ["599 001", 2], ["599 05", 2], ["599 BRUCE", 2],
  ["WB9XYZ 599 101", 2], ["599 057", 2], ["TU NOW JA6DEF 599 102", 2], ["JA6DEF AGN?", 1], ["599 292", 1], ["TU KA1ABC CQ", 1],
  ["CQ CQ DE K1ABC K1ABC K", 5],
]) {
  assert.equal(J.packMessage(text).frames.length, frames, text);
}

// ---- everyday messages survive pack -> tones -> unpack
for (const text of [
  "CQ CQ CQ DE SA7CHI SA7CHI K", "K1ABC DE SA7CHI GM UR 599 599 NAME EMANUELE QTH LUND BTU", "SA7CHI: TNX FER QSO 73",
  "OK2PDH PD1ADA R+12", "TU NOW IH9YPJ 599 001", "RAN ALL NIGHT ON BAND NOISE - NO FALSE DECODES!",
  "RIG FT-710 ANT DIPOLE PWR 20W", "WX: +3C, SNOW? (NO) [OK] {A} <B> 'C' \"D\" #1 $2 %3 &4 *5 _6 =7 |8 ;9",
]) {
  const packed = J.packMessage(text);
  assert.ok(packed.ok, text);
  assert.ok(packed.frames.length <= J.MAX_FRAMES, text);
  assert.equal(J.renderFrames(packed.frames), text);
  for (const frame of packed.frames) {
    const tones = J.frameTones(frame);
    assert.equal(tones.length, J.FRAME_SYMBOLS);
    assert.ok(tones.every((tone) => tone >= 0 && tone <= 3));
  }
}

// ---- idle filler is an ordinary text frame that receivers do not display
assert.equal(J.FILLER_TEXT, "<<<<<");
assert.equal(J.packMessage(J.FILLER_TEXT).frames.length, 1);
assert.ok(J.isFillerText("<<<<<"));
assert.equal(J.stripFillerText("ABC <<<<< <<<<< DEF"), "ABC DEF");
assert.equal(J.stripFillerText("<<<<< HI"), "HI");

// ---- function-key macros
assert.deepEqual(Object.keys(J.MACRO_SETS), ["run", "sp", "chat"]);
for (const macros of Object.values(J.MACRO_SETS)) {
  assert.equal(macros.length, 8, "F1 to F8");
  for (const macro of macros) assert.ok(typeof macro.label === "string" && typeof macro.text === "string");
}
assert.equal(J.MACRO_SETS.run[0].text, "%[CQ %M CQ%]");
const station = { myCall: "SA7CHI", hisCall: "K1ABC", nextCall: "ok2pdh", serial: 7, grid: "jo65xx", snr: -7.4 };
assert.deepEqual(J.expandMacro("%[CQ %M CQ%]", station), { ok: true, error: "", text: "CQ SA7CHI CQ", pttOn: true, sendNow: true, log: false });
assert.deepEqual(J.expandMacro("%[%H TU CQ %M CQ%L%]", station), { ok: true, error: "", text: "K1ABC TU CQ SA7CHI CQ", pttOn: true, sendNow: true, log: true });
assert.equal(J.expandMacro("%[TU NOW %Q %E%L%]", station).text, "TU NOW OK2PDH 007");
assert.equal(J.expandMacro("%[cq %m %g%]", station).text, "cq SA7CHI JO65", "tokens are case-insensitive, text is not touched");
assert.equal(J.expandMacro("%H %R", station).text, "K1ABC -07");
assert.equal(J.expandMacro("%N", { serial: 1234 }).text, "1234");
assert.deepEqual(J.expandMacro("%[%H DE %M ", station), { ok: true, error: "", text: "K1ABC DE SA7CHI ", pttOn: true, sendNow: false, log: false });
assert.equal(J.expandMacro("%[%H %E%]", { myCall: "SA7CHI" }).ok, false, "his call is required");
assert.equal(J.expandMacro("%[TU NOW %Q%]", { myCall: "SA7CHI", hisCall: "K1ABC" }).ok, false, "next call is required");
assert.equal(J.expandMacro("%[CQ %M%]", {}).ok, false, "my call is required");
assert.equal(J.exchangeFieldText({ serial: 3 }), "003");
assert.equal(J.exchangeFieldText({ profile: P.RTTY_ROUNDUP, exchange: "ma" }), "MA");
assert.equal(J.exchangeFieldText({ profile: P.RTTY_ROUNDUP, exchange: "", serial: 12 }), "012");
assert.equal(J.exchangeFieldText({ profile: P.FIELD_DAY, exchange: "1d ema" }), "1D EMA");

// ---- chat helpers
assert.equal(J.withMyCallPrefix("hello", "SA7CHI"), "SA7CHI: hello");
assert.equal(J.withMyCallPrefix("K1ABC DE SA7CHI", "SA7CHI"), "K1ABC DE SA7CHI");
assert.deepEqual(J.senderOfMessage("CQ K1ABC CQ"), { call: "K1ABC", cq: true, to: "" });
assert.deepEqual(J.senderOfMessage("CQ CQ CQ DE OK2PDH OK2PDH K"), { call: "OK2PDH", cq: true, to: "" });
assert.deepEqual(J.senderOfMessage("SA7CHI K1ABC 599 012"), { call: "K1ABC", cq: false, to: "SA7CHI" });
assert.deepEqual(J.senderOfMessage("PD1ADA: GLAD TO BE"), { call: "PD1ADA", cq: false, to: "" });
assert.equal(J.senderOfMessage("K1ABC DE SA7CHI K").call, "SA7CHI");
assert.equal(J.senderOfMessage("HELLO").call, "");

// ---- a transmission: one or more messages of at most 80 receiver columns
const short = J.planTransmission("cq cq de sa7chi sa7chi k");
assert.ok(short.ok);
assert.equal(short.messages.length, 1);
assert.equal(short.text, "CQ CQ DE SA7CHI SA7CHI K");
assert.equal(short.frames.length, 5);
assert.ok(Math.abs(short.seconds - 5 * J.FRAME_SECONDS) < 1e-9);
const longText = "THIS IS A LONG OVER TO CHECK THAT FREERIG710 SPLITS THE TEXT INTO SEVERAL MESSAGES WHEN IT DOES NOT FIT INTO ONE LINE OF THE RECEIVER BTU";
const long = J.planTransmission(longText);
assert.ok(long.ok);
assert.ok(long.messages.length >= 2);
assert.equal(long.messages.map((message) => message.text).join(" "), longText);
for (const message of long.messages) {
  assert.ok(message.text.length <= J.MAX_MESSAGE_LENGTH && message.columns <= J.RECEIVER_COLUMNS && message.frames.length <= J.MAX_FRAMES);
  assert.equal(message.frames[message.frames.length - 1][33], 1, "every message ends with the end-of-message bit");
  assert.equal(J.renderFrames(message.frames), message.text);
}
assert.equal(long.frames.length, long.messages.reduce((sum, message) => sum + message.frames.length, 0));
const tooLong = J.planTransmission("X".repeat(400), { maxFrames: 64 });
assert.equal(tooLong.ok, false);
assert.match(tooLong.error, /limit is 64/);
assert.equal(J.planTransmission("   ").ok, false);

// ---- modulator: 4-GFSK, tone 0 lowest, 31.25 Hz apart, 59 symbols of 32 ms
const tones = J.frameTones(J.packMessage("HELLO").frames[0]);
const rate = 48000;
const nsps = rate / J.BAUD;
const f0 = 1500;
const wave = J.synthesize(tones, { sampleRate: rate, f0, amplitude: 1 });
assert.equal(wave.length, J.FRAME_SYMBOLS * nsps);
let peak = 0;
for (const value of wave) peak = Math.max(peak, Math.abs(value));
assert.ok(peak <= 1.0001 && peak > 0.99, "constant envelope");
for (let symbol = 0; symbol < J.FRAME_SYMBOLS; symbol += 1) {
  // Energy of the middle half of the symbol on each of the four tones.
  const energy = [0, 1, 2, 3].map((tone) => {
    const omega = 2 * Math.PI * (f0 + tone * J.TONE_SPACING_HZ) / rate;
    let re = 0;
    let im = 0;
    for (let i = symbol * nsps + nsps / 4; i < symbol * nsps + 3 * nsps / 4; i += 1) {
      re += wave[i] * Math.cos(omega * i);
      im += wave[i] * Math.sin(omega * i);
    }
    return re * re + im * im;
  });
  const strongest = energy.indexOf(Math.max(...energy));
  assert.equal(strongest, tones[symbol], `tone of symbol ${symbol + 1}`);
}

// ---- transmit audio: 16-bit PCM at the requested level, padded, gapless between messages
const pcm = J.synthesizePcm(long.messages, { sampleRate: rate, f0, levelDbfs: -28, padMs: 40 });
assert.ok(pcm instanceof Int16Array);
assert.equal(pcm.length, long.frames.length * J.FRAME_SYMBOLS * nsps + 2 * 0.04 * rate);
let pcmPeak = 0;
for (const value of pcm) pcmPeak = Math.max(pcmPeak, Math.abs(value));
assert.ok(Math.abs(20 * Math.log10(pcmPeak / 32768) + 28) < 0.1, "peak level -28 dBFS");
assert.ok(pcm.subarray(0, 0.04 * rate).every((value) => value === 0), "leading pad is silent");
assert.ok(pcm.subarray(pcm.length - 0.04 * rate).every((value) => value === 0), "trailing pad is silent");

console.log(`JTTY codec: ${golden.length} reference frames, ${packing.length} packing cases, CRC/FEC vector, macros, planner and modulator: OK`);
