// SPDX-License-Identifier: GPL-3.0-or-later
"use strict";

// FreeRig710 JTTY codec: source encoding, CRC/convolutional framing and the
// 4-GFSK transmit waveform of the JTTY mode introduced by WSJT-X 3.2.
//
// This is a JavaScript implementation written for FreeRig710 from the JTTY
// protocol specification (lib/jtty/jtty_source_encoding.txt) and with
// reference to the WSJT-X sources (lib/jtty, tag v3.3.0-beta13), which are
// Copyright (C) 2001-2026 by Joe Taylor, K1JT, and the WSJT Development Team
// and licensed under the GNU General Public License, version 3. This file is
// therefore distributed under GPL-3.0-or-later; see THIRD_PARTY_NOTICES.md.
// FreeRig710 is not affiliated with or endorsed by the WSJT Development Team.
//
// The file has no DOM dependency. It loads as a classic <script>, through
// importScripts() in a Worker, and through require() in Node (tests).
(() => {
  // ---------------------------------------------------------------- constants
  const ALPHABET = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ +-./?!\"#$%,&*()_'=[]{}<>|:;";
  const BASE36 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ";
  const SYNC_TONES = Object.freeze([0, 2, 2, 3, 0, 0, 3, 2, 1, 3, 1, 2, 0]);
  const PAYLOAD_BITS = 34;
  const CRC_BITS = 12;
  const INFO_BITS = PAYLOAD_BITS + CRC_BITS;      // 46
  const SYNC_SYMBOLS = SYNC_TONES.length;         // 13
  const DATA_SYMBOLS = INFO_BITS;                 // 46 (rate 1/2, two bits per tone)
  const FRAME_SYMBOLS = SYNC_SYMBOLS + DATA_SYMBOLS; // 59
  const BAUD = 31.25;                             // 12000 / 384
  const TONE_SPACING_HZ = BAUD;
  const FRAME_SECONDS = FRAME_SYMBOLS / BAUD;     // 1.888
  const MAX_FRAMES = 16;                          // per source message
  const MAX_MESSAGE_LENGTH = 80;
  const RECEIVER_COLUMNS = 80;
  const GFSK_BT = 2.0;
  const FILLER_TEXT = "<<<<<";

  // Convolutional code: K=10 (memory 9), rate 1/2, tail-biting.
  const TBCC_MEMORY = 9;
  const TBCC_STATES = 1 << TBCC_MEMORY;           // 512
  const TBCC_STATE_MASK = TBCC_STATES - 1;
  const TBCC_REGISTER_MASK = (1 << (TBCC_MEMORY + 1)) - 1;
  const TBCC_G0 = 0o1167;
  const TBCC_G1 = 0o1545;
  const CRC_POLY = 0x80f;                         // x^12 + x^11 + x^3 + x^2 + x + 1

  // 28-bit callsign number space (shared with the 77-bit WSJT-X messages).
  const NTOKENS = 2063592;
  const MAX22 = 4194304;

  const PROFILE = Object.freeze({ UNKNOWN: 0, FIELD_DAY: 1, RTTY_ROUNDUP: 2 });

  const ATOM = Object.freeze({
    CALL: 0, EXCH_NUM: 1, EXCH_LOC: 2, EXCH_PAIR: 3, EXCH_NUM_TIME: 4, CONTROL: 5, GRID4: 6, TEXT5: 7,
  });
  const CALL_ACTION = Object.freeze({ CQ: 0, CALL: 1, TU_CQ: 2, CALL_TU: 3, CALL_AGN: 4, TU_NOW: 5 });
  const ROLE = Object.freeze({ FIELD_ONLY: 0, FULL: 1 });
  const NUM_KIND = Object.freeze({
    SERIAL: 0, CQ_ZONE: 1, ITU_ZONE: 2, AGE: 3, POWER: 4, CHECK: 5, LICENSE_YEAR: 6, GENERIC: 7,
  });
  const LOC_KIND = Object.freeze({
    STATE_PROVINCE: 0, SECTION: 1, COUNTRY_PREFIX: 2, QTH: 3, ADMIN_CODE: 4,
  });
  const PAIR_SCHEMA = Object.freeze({ ZONE_LOC3: 0, CLASS_SECTION: 1 });
  const MISC_SUBTYPE = Object.freeze({ CONTROL: 0, GRID4: 1 });
  const CONTROL_TEXT = Object.freeze([
    "AGN?", "CALL?", "AGN CALL", "NR?", "AGN NR", "EXCH?", "STATE?", "SECTION?",
    "ZONE?", "GRID?", "RPRT?", "QSL TU", "TU", "QRZ?", "QSO B4", "WAIT", "NIL?", "OK?",
  ]);
  // ARRL/RAC section registry shared with the 77-bit Field Day message (index 1..86).
  const ARRL_SECTIONS = Object.freeze([
    "AB", "AK", "AL", "AR", "AZ", "BC", "CO", "CT", "DE", "EB",
    "EMA", "ENY", "EPA", "EWA", "GA", "GH", "IA", "ID", "IL", "IN",
    "KS", "KY", "LA", "LAX", "NS", "MB", "MDC", "ME", "MI", "MN",
    "MO", "MS", "MT", "NC", "ND", "NE", "NFL", "NH", "NL", "NLI",
    "NM", "NNJ", "NNY", "TER", "NTX", "NV", "OH", "OK", "ONE", "ONN",
    "ONS", "OR", "ORG", "PAC", "PR", "QC", "RI", "SB", "SC", "SCV",
    "SD", "SDG", "SF", "SFL", "SJV", "SK", "SNJ", "STX", "SV", "TN",
    "UT", "VA", "VI", "VT", "WCF", "WI", "WMA", "WNY", "WPA", "WTX",
    "WV", "WWA", "WY", "DX", "PE", "NB",
  ]);

  const charIndex = new Map();
  for (let i = 0; i < ALPHABET.length; i += 1) charIndex.set(ALPHABET[i], i);

  const isDigit = (c) => c >= "0" && c <= "9";
  const isLetter = (c) => c >= "A" && c <= "Z";
  const isAlnum = (c) => isDigit(c) || isLetter(c);

  // ------------------------------------------------------------ text handling

  // Fold operator text into the JTTY source alphabet: upper case, unsupported
  // characters become '#', '~' and NUL become blanks, blanks are collapsed.
  function normalizeText(raw) {
    let out = "";
    let lastSpace = true;
    for (const original of String(raw ?? "")) {
      let c = original;
      if (c === "\0" || c === "~") c = " ";
      if (c >= "a" && c <= "z") c = c.toUpperCase();
      if (!charIndex.has(c)) c = "#";
      if (c === " ") {
        if (lastSpace) continue;
        lastSpace = true;
      } else {
        lastSpace = false;
      }
      out += c;
    }
    return out.endsWith(" ") ? out.slice(0, -1) : out;
  }

  // The literal source interface takes an 80-character field: longer text is
  // truncated before normalization, exactly as the reference encoder does.
  function normalizeMessage(raw) {
    return normalizeText(Array.from(String(raw ?? "")).slice(0, MAX_MESSAGE_LENGTH).join(""));
  }

  function stripFillerText(text) {
    return String(text ?? "")
      .replace(/\s*(?:<{5}\s*)+/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  }

  function isFillerText(text) {
    const trimmed = String(text ?? "").trim();
    return trimmed.length > 0 && /^[< ]+$/.test(trimmed);
  }

  // ------------------------------------------------------------- 28-bit calls

  // chkcall: the syntax filter for a standard or compound call. JTTY only
  // carries calls without '/', so the compound branch is not needed here.
  function checkCallSyntax(call) {
    const w = String(call || "");
    const n = w.length;
    if (n < 1 || n > 11) return false;
    if (/[.+\-?]/.test(w)) return false;
    if (n > 6) return false;                      // longer calls need a '/'
    const c1 = w[0] || " ";
    const c2 = w[1] || " ";
    const c3 = w[2] || " ";
    if (!isLetter(c1) && !isLetter(c2)) return false;
    if (c1 === "Q" && w.slice(0, 5) !== "QU1RK") return false;
    let area = 0;
    if (isDigit(c2)) area = 2;
    if (isDigit(c3)) area = 3;
    if (area === 0 || area === n) return false;
    for (let i = area; i < n; i += 1) if (!isLetter(w[i])) return false;
    const suffix = n - area;
    return suffix >= 1 && suffix <= 3;
  }

  // The c28 "standard callsign" shape: 3-6 letters/digits, call-area digit in
  // position 2 or 3, a letter in the prefix, and at most three suffix letters.
  function standardShape(call) {
    const n = call.length;
    if (n < 3 || n > 6) return 0;
    for (let i = 0; i < n; i += 1) if (!isAlnum(call[i])) return 0;
    let area = 0;
    for (let i = n; i >= 2; i -= 1) {
      if (isDigit(call[i - 1])) { area = i; break; }
    }
    if (area !== 2 && area !== 3) return 0;
    let digits = 0;
    let letters = 0;
    for (let i = 0; i < area - 1; i += 1) {
      if (isDigit(call[i])) digits += 1;
      else letters += 1;
    }
    if (letters === 0 || digits >= area - 1) return 0;
    for (let i = area; i < n; i += 1) if (!isLetter(call[i])) return 0;
    return n - area <= 3 ? area : 0;
  }

  const A1 = " 0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ";
  const A4 = " ABCDEFGHIJKLMNOPQRSTUVWXYZ";

  // Standard-call branch of pack28. Returns -1 for anything that the 77-bit
  // codec would hash or treat as a special token: JTTY cannot carry those.
  function pack28(call) {
    const text = String(call || "");
    const area = standardShape(text);
    if (!area) return -1;
    const six = (area === 2 ? ` ${text}` : text).padEnd(6, " ").slice(0, 6);
    const i1 = A1.indexOf(six[0]);
    const i2 = BASE36.indexOf(six[1]);
    const i3 = "0123456789".indexOf(six[2]);
    const i4 = A4.indexOf(six[3]);
    const i5 = A4.indexOf(six[4]);
    const i6 = A4.indexOf(six[5]);
    if (i1 < 0 || i2 < 0 || i3 < 0 || i4 < 0 || i5 < 0 || i6 < 0) return -1;
    const n = ((((i1 * 36 + i2) * 10 + i3) * 27 + i4) * 27 + i5) * 27 + i6;
    return n + NTOKENS + MAX22;
  }

  function callOk(call) {
    const n = call.length;
    if (n < 3 || call[0] === "Q") return false;
    let area = 0;
    for (let i = n; i >= 1; i -= 1) {
      if (isDigit(call[i - 1])) { area = i; break; }
    }
    if (area !== 2 && area !== 3) return false;
    let letters = 0;
    for (let i = 0; i < area - 1; i += 1) {
      if (isLetter(call[i])) letters += 1;
      else if (!isDigit(call[i])) return false;
    }
    if (letters === 0) return false;
    const suffix = n - area;
    if (suffix < 1 || suffix > 3) return false;
    for (let i = area; i < n; i += 1) if (!isLetter(call[i])) return false;
    return true;
  }

  // Standard-call branch of unpack28; null for tokens, hashes and bad calls.
  function unpack28(n28) {
    let n = Number(n28);
    if (!Number.isInteger(n) || n < NTOKENS + MAX22 || n >= 268435456) return null;
    n -= NTOKENS + MAX22;
    const i6 = n % 27; n = (n - i6) / 27;
    const i5 = n % 27; n = (n - i5) / 27;
    const i4 = n % 27; n = (n - i4) / 27;
    const i3 = n % 10; n = (n - i3) / 10;
    const i2 = n % 36; n = (n - i2) / 36;
    const i1 = n;
    if (i1 >= A1.length) return null;
    const raw = `${A1[i1]}${BASE36[i2]}${i3}${A4[i4]}${A4[i5]}${A4[i6]}`;
    const call = raw.replace(/^ +/, "").replace(/ +$/, "");
    if (call.includes(" ") || !callOk(call)) return null;
    return call;
  }

  // True only for calls a JTTY call atom can carry (28-bit round trip).
  function isStandardCall(call) {
    const text = String(call || "");
    if (!checkCallSyntax(text)) return false;
    if (text.includes("/") || text[0] === "Q") return false;
    if (!/^[A-Z0-9]+$/.test(text)) return false;
    const n28 = pack28(text);
    return n28 >= 0 && unpack28(n28) === text;
  }

  // -------------------------------------------------------------- source atoms

  const atoms = Object.freeze({
    call: (action, call) => ({ kind: ATOM.CALL, subtype: action, role: 0, value: 0, value2: 0, text: String(call || "") }),
    exchNum: (role, kind, value) => ({ kind: ATOM.EXCH_NUM, subtype: kind, role, value, value2: 0, text: "" }),
    exchLoc: (role, kind, token) => ({ kind: ATOM.EXCH_LOC, subtype: kind, role, value: 0, value2: 0, text: String(token || "") }),
    zoneLoc: (zone, token) => ({ kind: ATOM.EXCH_PAIR, subtype: PAIR_SCHEMA.ZONE_LOC3, role: 0, value: zone, value2: 0, text: String(token || "") }),
    classSection: (count, classLetter, sectionIndex) => ({
      kind: ATOM.EXCH_PAIR, subtype: PAIR_SCHEMA.CLASS_SECTION, role: 0, value: count, value2: sectionIndex, text: String(classLetter || ""),
    }),
    numTime: (role, serial, minuteOfDay) => ({ kind: ATOM.EXCH_NUM_TIME, subtype: 0, role, value: serial, value2: minuteOfDay, text: "" }),
    control: (phraseId) => ({ kind: ATOM.CONTROL, subtype: phraseId, role: 0, value: 0, value2: 0, text: "" }),
    grid4: (role, grid) => ({ kind: ATOM.GRID4, subtype: 0, role, value: 0, value2: 0, text: String(grid || "") }),
    text5: (text) => ({ kind: ATOM.TEXT5, subtype: 0, role: 0, value: 0, value2: 0, text: String(text || "").slice(0, 5) }),
  });

  function arrlSectionIndex(section) {
    // The reference compares the first three characters of the word only;
    // the exact-render check in the packer rejects longer words afterwards.
    const key = String(section || "").slice(0, 3).trimEnd();
    const index = ARRL_SECTIONS.indexOf(key);
    return index < 0 ? -1 : index + 1;
  }

  const validRole = (role) => role === ROLE.FIELD_ONLY || role === ROLE.FULL;

  function validNumber(kind, value) {
    if (!Number.isInteger(kind) || !Number.isInteger(value)) return false;
    if (kind < 0 || kind > 7 || value < 0 || value > 131071) return false;
    if (kind === NUM_KIND.CQ_ZONE) return value >= 1 && value <= 40;
    if (kind === NUM_KIND.ITU_ZONE) return value >= 1 && value <= 90;
    if (kind === NUM_KIND.LICENSE_YEAR) return value <= 9999;
    return true;
  }

  function packBase36(token) {
    if (token.length !== 2 && token.length !== 3) return -1;
    let value = 0;
    for (const c of token) {
      const digit = BASE36.indexOf(c);
      if (digit < 0) return -1;
      value = value * 36 + digit;
    }
    if (token.length === 3 && value < 36 * 36) return -1;   // has a 2-character spelling
    return value;
  }

  function unpackBase36(value, length) {
    let work = value;
    let token = "";
    for (let i = 0; i < length; i += 1) {
      token = BASE36[work % 36] + token;
      work = Math.floor(work / 36);
    }
    return token;
  }

  function gridToIndex(grid) {
    if (grid.length !== 4) return -1;
    const a = grid.charCodeAt(0) - 65;
    const b = grid.charCodeAt(1) - 65;
    const c = grid.charCodeAt(2) - 48;
    const d = grid.charCodeAt(3) - 48;
    if (a < 0 || a >= 18 || b < 0 || b >= 18 || c < 0 || c >= 10 || d < 0 || d >= 10) return -1;
    return ((a * 18 + b) * 10 + c) * 10 + d;
  }

  function indexToGrid(index) {
    let work = index;
    const d = work % 10; work = (work - d) / 10;
    const c = work % 10; work = (work - c) / 10;
    const b = work % 18;
    const a = (work - b) / 18;
    return String.fromCharCode(65 + a, 65 + b, 48 + c, 48 + d);
  }

  function bitsFromNumber(n32, eom) {
    const bits = new Uint8Array(PAYLOAD_BITS);
    let value = n32;
    for (let i = 31; i >= 0; i -= 1) {
      bits[i] = value % 2;
      value = Math.floor(value / 2);
    }
    bits[32] = 0;                 // reserved, always zero in protocol version 1
    bits[33] = eom ? 1 : 0;       // end of message
    return bits;
  }

  function numberFromBits(bits, first, count) {
    let value = 0;
    for (let i = 0; i < count; i += 1) value = value * 2 + (bits[first + i] ? 1 : 0);
    return value;
  }

  const structWord = (body, family) => 4 * (8 * body + family) + 2;

  // Pack one source atom into the 34 payload bits; null when it is invalid.
  function packAtom(atom, eom = false) {
    if (!atom) return null;
    let n32 = 0;
    switch (atom.kind) {
      case ATOM.CALL: {
        if (!Number.isInteger(atom.subtype) || atom.subtype < 0 || atom.subtype > 5) return null;
        if (!isStandardCall(atom.text)) return null;
        const n28 = pack28(atom.text);
        const i2 = atom.subtype <= 3 ? 0 : 1;
        const n2 = atom.subtype <= 3 ? atom.subtype : atom.subtype - 4;
        n32 = n28 * 16 + 4 * n2 + i2;
        break;
      }
      case ATOM.EXCH_NUM: {
        if (!validRole(atom.role) || !validNumber(atom.subtype, atom.value)) return null;
        n32 = structWord(atom.role * 67108864 + atom.subtype * 4194304 + atom.value * 32, 0);
        break;
      }
      case ATOM.EXCH_LOC: {
        if (!validRole(atom.role) || !Number.isInteger(atom.subtype) || atom.subtype < 0 || atom.subtype > 4) return null;
        const token = packBase36(atom.text);
        if (token < 0) return null;
        n32 = structWord(atom.role * 67108864 + atom.subtype * 4194304 + (atom.text.length - 2) * 2097152 + token * 32, 1);
        break;
      }
      case ATOM.EXCH_PAIR: {
        let pairData = 0;
        if (atom.subtype === PAIR_SCHEMA.ZONE_LOC3) {
          if (!Number.isInteger(atom.value) || atom.value < 1 || atom.value > 40) return null;
          const token = packBase36(atom.text);
          if (token < 0) return null;
          pairData = atom.value * 131072 + (atom.text.length - 2) * 65536 + token;
        } else if (atom.subtype === PAIR_SCHEMA.CLASS_SECTION) {
          if (!Number.isInteger(atom.value) || atom.value < 1 || atom.value > 32) return null;
          if (!Number.isInteger(atom.value2) || atom.value2 < 1 || atom.value2 > ARRL_SECTIONS.length) return null;
          if (atom.text.length !== 1) return null;
          const classIndex = atom.text.charCodeAt(0) - 65;
          if (classIndex < 0 || classIndex > 5) return null;
          pairData = atom.value * 131072 + classIndex * 16384 + atom.value2 * 128;
        } else {
          return null;
        }
        n32 = structWord(atom.subtype * 16777216 + pairData * 2, 2);
        break;
      }
      case ATOM.EXCH_NUM_TIME: {
        if (!validRole(atom.role)) return null;
        if (!Number.isInteger(atom.value) || atom.value < 0 || atom.value > 16383) return null;
        if (!Number.isInteger(atom.value2) || atom.value2 < 0 || atom.value2 > 1439) return null;
        n32 = structWord(atom.role * 67108864 + atom.value * 4096 + atom.value2 * 2, 3);
        break;
      }
      case ATOM.CONTROL: {
        if (!Number.isInteger(atom.subtype) || atom.subtype < 0 || atom.subtype >= CONTROL_TEXT.length) return null;
        n32 = structWord(MISC_SUBTYPE.CONTROL * 8388608 + atom.subtype * 65536, 4);
        break;
      }
      case ATOM.GRID4: {
        if (!validRole(atom.role)) return null;
        const index = gridToIndex(atom.text);
        if (index < 0) return null;
        n32 = structWord(MISC_SUBTYPE.GRID4 * 8388608 + atom.role * 4194304 + index * 128, 4);
        break;
      }
      case ATOM.TEXT5: {
        const text = atom.text.padEnd(5, " ").slice(0, 5);
        let top30 = 0;
        for (const c of text) {
          if (!charIndex.has(c)) return null;
          top30 = top30 * 64 + charIndex.get(c);
        }
        n32 = 4 * top30 + 3;
        break;
      }
      default:
        return null;
    }
    return bitsFromNumber(n32, eom);
  }

  // Unpack 34 payload bits. Returns { atom, eom } or null when the word is
  // not a valid version-1 source atom (reserved bit, sentinel, unassigned
  // type/family/subtype, out-of-range field or nonzero padding).
  function unpackAtom(bits) {
    if (!bits || bits.length !== PAYLOAD_BITS) return null;
    for (let i = 0; i < PAYLOAD_BITS; i += 1) if (bits[i] !== 0 && bits[i] !== 1) return null;
    if (bits[32] !== 0) return null;
    let any = 0;
    for (let i = 0; i < 32; i += 1) any |= bits[i];
    if (!any) return null;
    const eom = bits[33] === 1;
    const i2 = numberFromBits(bits, 30, 2);
    if (i2 === 0 || i2 === 1) {
      const n28 = numberFromBits(bits, 0, 28);
      const n2 = numberFromBits(bits, 28, 2);
      if (i2 === 1 && n2 > 1) return null;
      const call = unpack28(n28);
      if (!call || !isStandardCall(call)) return null;
      return { atom: atoms.call(i2 === 0 ? n2 : n2 + 4, call), eom };
    }
    if (i2 === 3) {
      let text = "";
      for (let i = 0; i < 5; i += 1) text += ALPHABET[numberFromBits(bits, 6 * i, 6)];
      return { atom: atoms.text5(text), eom };
    }
    // STRUCT30: bits 1-27 body, bits 28-30 family.
    const family = numberFromBits(bits, 27, 3);
    const field = (first, count) => numberFromBits(bits, first - 1, count);   // 1-based bit number
    switch (family) {
      case 0: {
        const role = field(1, 1);
        const kind = field(2, 4);
        const value = field(6, 17);
        if (field(23, 5) !== 0 || !validNumber(kind, value)) return null;
        return { atom: atoms.exchNum(role, kind, value), eom };
      }
      case 1: {
        const role = field(1, 1);
        const kind = field(2, 4);
        const length = field(6, 1) + 2;
        const token = field(7, 16);
        if (field(23, 5) !== 0 || kind > 4 || token >= 36 ** length) return null;
        if (length === 3 && token < 36 * 36) return null;
        return { atom: atoms.exchLoc(role, kind, unpackBase36(token, length)), eom };
      }
      case 2: {
        const schema = field(1, 3);
        if (field(27, 1) !== 0) return null;
        if (schema === PAIR_SCHEMA.ZONE_LOC3) {
          const zone = field(4, 6);
          const length = field(10, 1) + 2;
          const token = field(11, 16);
          if (zone < 1 || zone > 40 || token >= 36 ** length) return null;
          if (length === 3 && token < 36 * 36) return null;
          return { atom: atoms.zoneLoc(zone, unpackBase36(token, length)), eom };
        }
        if (schema === PAIR_SCHEMA.CLASS_SECTION) {
          const count = field(4, 6);
          const classIndex = field(10, 3);
          const section = field(13, 7);
          if (field(20, 7) !== 0) return null;
          if (count < 1 || count > 32 || classIndex > 5) return null;
          if (section < 1 || section > ARRL_SECTIONS.length) return null;
          return { atom: atoms.classSection(count, String.fromCharCode(65 + classIndex), section), eom };
        }
        return null;
      }
      case 3: {
        const role = field(1, 1);
        const serial = field(2, 14);
        const minute = field(16, 11);
        if (field(27, 1) !== 0 || minute > 1439) return null;
        return { atom: atoms.numTime(role, serial, minute), eom };
      }
      case 4: {
        const subtype = field(1, 4);
        if (subtype === MISC_SUBTYPE.CONTROL) {
          const phrase = field(5, 7);
          if (field(12, 16) !== 0 || phrase >= CONTROL_TEXT.length) return null;
          return { atom: atoms.control(phrase), eom };
        }
        if (subtype === MISC_SUBTYPE.GRID4) {
          const role = field(5, 1);
          const index = field(6, 15);
          if (field(21, 7) !== 0 || index >= 32400) return null;
          return { atom: atoms.grid4(role, indexToGrid(index)), eom };
        }
        return null;
      }
      default:
        return null;                 // families 5-7 are reserved/invalid in version 1
    }
  }

  const zeroPad = (value, width) => String(value).padStart(width, "0");

  function renderNumber(kind, value) {
    switch (kind) {
      case NUM_KIND.SERIAL: return value < 1000 ? zeroPad(value, 3) : String(value);
      case NUM_KIND.CQ_ZONE:
      case NUM_KIND.ITU_ZONE:
      case NUM_KIND.CHECK: return value < 100 ? zeroPad(value, 2) : String(value);
      case NUM_KIND.LICENSE_YEAR: return zeroPad(value, 4);
      default: return String(value);
    }
  }

  const withRole = (role, field) => (role === ROLE.FULL ? `599 ${field}` : field);

  // Canonical text of a source atom; null when the atom cannot be rendered.
  function renderAtom(atom) {
    if (!atom) return null;
    switch (atom.kind) {
      case ATOM.CALL:
        switch (atom.subtype) {
          case CALL_ACTION.CQ: return `CQ ${atom.text} CQ`;
          case CALL_ACTION.CALL: return atom.text;
          case CALL_ACTION.TU_CQ: return `TU ${atom.text} CQ`;
          case CALL_ACTION.CALL_TU: return `${atom.text} TU`;
          case CALL_ACTION.CALL_AGN: return `${atom.text} AGN?`;
          case CALL_ACTION.TU_NOW: return `TU NOW ${atom.text}`;
          default: return null;
        }
      case ATOM.EXCH_NUM:
        if (!validRole(atom.role) || !validNumber(atom.subtype, atom.value)) return null;
        return withRole(atom.role, renderNumber(atom.subtype, atom.value));
      case ATOM.EXCH_LOC:
        if (atom.subtype < 0 || atom.subtype > 4) return null;
        return withRole(atom.role, atom.text);
      case ATOM.EXCH_PAIR:
        if (atom.subtype === PAIR_SCHEMA.ZONE_LOC3) return `599 ${zeroPad(atom.value, 2)} ${atom.text}`;
        if (atom.subtype === PAIR_SCHEMA.CLASS_SECTION) {
          if (atom.value2 < 1 || atom.value2 > ARRL_SECTIONS.length) return null;
          return `${atom.value}${atom.text[0]} ${ARRL_SECTIONS[atom.value2 - 1]}`;
        }
        return null;
      case ATOM.EXCH_NUM_TIME: {
        if (!validRole(atom.role) || atom.value < 0 || atom.value > 16383 || atom.value2 < 0 || atom.value2 > 1439) return null;
        const hhmm = zeroPad(Math.floor(atom.value2 / 60), 2) + zeroPad(atom.value2 % 60, 2);
        return withRole(atom.role, `${renderNumber(NUM_KIND.SERIAL, atom.value)} ${hhmm}`);
      }
      case ATOM.CONTROL:
        return atom.subtype >= 0 && atom.subtype < CONTROL_TEXT.length ? CONTROL_TEXT[atom.subtype] : null;
      case ATOM.GRID4:
        return withRole(atom.role, atom.text.slice(0, 4));
      case ATOM.TEXT5:
        return atom.text.padEnd(5, " ").slice(0, 5);
      default:
        return null;
    }
  }

  // What one decoded frame contributes to a message as it is assembled by a
  // receiver: its text and whether it owes one blank column before the next
  // frame (every typed atom does, TEXT5 does not).
  function describeFrame(bits) {
    const unpacked = unpackAtom(bits);
    if (!unpacked) return null;
    const text = renderAtom(unpacked.atom);
    if (text == null) return null;
    return {
      atom: unpacked.atom,
      eom: unpacked.eom,
      text,
      structured: unpacked.atom.kind !== ATOM.TEXT5,
    };
  }

  // Message text carried by consecutive frames of one transmission, as a
  // receiver would show it (before filler stripping).
  function renderFrames(frames) {
    let text = "";
    let separator = false;
    for (const bits of frames || []) {
      const frame = describeFrame(bits);
      if (!frame) continue;
      text += (separator ? " " : "") + frame.text;
      separator = frame.structured;
    }
    return text.replace(/ +$/, "");
  }

  // Width a WSJT-X receiver's 80-column message buffer reaches for frames
  // that follow one another without a gap. Text past column 80 is dropped by
  // that receiver, so transmit planning ends a message before it gets there.
  function receiverColumns(frames) {
    let columns = 0;
    let separator = false;
    let fresh = true;
    for (const bits of frames || []) {
      const frame = describeFrame(bits);
      if (!frame) return -1;
      const n = frame.structured ? frame.text.length : 5;
      if (fresh) {
        columns = n + (frame.structured && frame.text.startsWith("599 ") ? 1 : 0);
        fresh = false;
      } else {
        columns += n + (separator ? 1 : 0);
      }
      separator = frame.structured;
    }
    return columns;
  }

  // ------------------------------------------------------ automatic packing

  function decimalValue(text) {
    if (text.length < 1 || text.length > 6 || !/^[0-9]+$/.test(text)) return -1;
    const value = Number(text);
    return value <= 131071 ? value : -1;
  }

  // RTTY Roundup: a decimal token after a complete "599" token is spelled
  // as a serial (at least three digits). Returns null past 80 characters.
  function normalizeSerials(msg) {
    const words = msg.length ? msg.split(" ") : [];
    const out = [];
    for (let i = 0; i < words.length; i += 1) {
      if (words[i] === "599" && i + 1 < words.length) {
        const value = decimalValue(words[i + 1]);
        if (value >= 0) {
          out.push(renderAtom(atoms.exchNum(ROLE.FULL, NUM_KIND.SERIAL, value)));
          i += 1;
          continue;
        }
      }
      out.push(words[i]);
    }
    const result = out.join(" ");
    return result.length > MAX_MESSAGE_LENGTH ? null : result;
  }

  // Pack one message (at most 80 characters) into the minimum number of
  // frames under the automatic text-packing policy of the specification.
  //   options.profile   PROFILE.* exchange profile (default UNKNOWN)
  //   options.isFinal   false leaves the end-of-message bit clear
  // Returns { ok, text, frames, atoms, frameStarts } where text is the
  // canonical message the frames carry.
  function packMessage(message, options = {}) {
    const profile = options.profile ?? PROFILE.UNKNOWN;
    const isFinal = options.isFinal !== false;
    const fail = (text = "") => ({ ok: false, text, frames: [], atoms: [], frameStarts: [] });
    if (![PROFILE.UNKNOWN, PROFILE.FIELD_DAY, PROFILE.RTTY_ROUNDUP].includes(profile)) return fail();
    let msg = normalizeMessage(message);
    if (profile === PROFILE.RTTY_ROUNDUP) {
      msg = normalizeSerials(msg);
      if (msg == null) return fail();
    }
    const n = msg.length;
    if (n === 0) return { ok: true, text: "", frames: [], atoms: [], frameStarts: [] };

    const INF = 999;
    // 1-based positions as in the reference: dp[i] is the minimum frame
    // count for msg[i..n], successor[i] the position after the chosen atom.
    const dp = new Array(n + 2).fill(INF);
    const successor = new Array(n + 2).fill(0);
    const choice = new Array(n + 2).fill(null);
    dp[n + 1] = 0;
    const sub = (first, last) => msg.slice(first - 1, last);   // inclusive, 1-based
    const atomKey = (atom) => (atom ? 100 * atom.kind + 2 * atom.subtype + atom.role : -100);

    let ipos = 0;
    const consider = (atom, next) => {
      const cost = 1 + dp[next];
      if (cost > MAX_FRAMES || cost > dp[ipos]) return;
      if (cost === dp[ipos]) {
        const rank = atom.kind === ATOM.TEXT5 ? 1 : 0;
        const bestRank = choice[ipos] && choice[ipos].kind === ATOM.TEXT5 ? 1 : 0;
        if (rank > bestRank) return;
        if (rank === bestRank) {
          if (next < successor[ipos]) return;
          if (next === successor[ipos] && atomKey(atom) >= atomKey(choice[ipos])) return;
        }
      }
      dp[ipos] = cost;
      successor[ipos] = next;
      choice[ipos] = atom;
    };
    const offer = (atom) => {
      const frame = packAtom(atom, false);
      if (!frame) return;
      const decoded = unpackAtom(frame);
      if (!decoded) return;
      const rendered = renderAtom(decoded.atom);
      if (!rendered) return;
      const last = ipos + rendered.length - 1;
      if (last > n || sub(ipos, last) !== rendered) return;
      let next = n + 1;
      if (last < n) {
        if (msg[last] !== " ") return;          // msg[last] is the 1-based character last+1
        next = last + 2;                        // a typed atom supplies one separator column
      }
      consider(atom, next);
    };
    const tryCompact = () => {
      const words = [];
      let first = ipos;
      while (words.length < 3 && first <= n) {
        const space = msg.indexOf(" ", first - 1);
        const last = space < 0 ? n : space;     // 1-based index of the word's last character
        words.push(sub(first, last));
        first = last + 2;
      }
      for (const word of words) {
        if (word.length > 13) continue;
        for (let action = CALL_ACTION.CQ; action <= CALL_ACTION.TU_NOW; action += 1) offer(atoms.call(action, word));
      }
      for (let id = 0; id < CONTROL_TEXT.length; id += 1) offer(atoms.control(id));
      for (const role of [ROLE.FIELD_ONLY, ROLE.FULL]) {
        let word = words[0] || "";
        if (role === ROLE.FULL) {
          if (words[0] !== "599" || words.length < 2) continue;
          word = words[1];
        }
        const value = decimalValue(word);
        if (value >= 0) offer(atoms.exchNum(role, NUM_KIND.GENERIC, value));
        if (value >= 0 && role === ROLE.FULL && profile === PROFILE.RTTY_ROUNDUP) {
          offer(atoms.exchNum(role, NUM_KIND.SERIAL, value));
        }
        if (word.length === 4) offer(atoms.grid4(role, word));
        if (role !== ROLE.FULL || word.length < 2 || word.length > 3) continue;
        if (!/[A-Z]/.test(word)) continue;
        offer(atoms.exchLoc(role, LOC_KIND.QTH, word));
        if (profile === PROFILE.RTTY_ROUNDUP) offer(atoms.exchLoc(role, LOC_KIND.STATE_PROVINCE, word));
      }
      const head = words[0] || "";
      if (words.length < 2 || head.length < 2 || head.length > 3) return;
      const count = decimalValue(head.slice(0, -1));
      if (count < 0) return;
      offer(atoms.classSection(count, head.slice(-1), arrlSectionIndex(words[1])));
    };

    for (ipos = n; ipos >= 1; ipos -= 1) {
      const inext = Math.min(n + 1, ipos + 5);
      consider(atoms.text5(sub(ipos, inext - 1)), inext);
      if (ipos > 1 && msg[ipos - 2] !== " ") continue;       // compact atoms start at a token
      tryCompact();
    }
    if (dp[1] > MAX_FRAMES) return fail(msg);

    const chosen = [];
    const frameStarts = [];
    for (let pos = 1; pos <= n; pos = successor[pos]) {
      if (!choice[pos] || successor[pos] <= pos) return fail(msg);
      chosen.push(choice[pos]);
      frameStarts.push(pos - 1);                 // 0-based column in text
    }
    const frames = packAtoms(chosen, isFinal);
    if (!frames) return fail(msg);
    return { ok: true, text: msg, frames, atoms: chosen, frameStarts };
  }

  // Pack explicit atoms (1..16); the last one carries the end-of-message bit
  // unless isFinal is false. Returns null when any atom is invalid.
  function packAtoms(list, isFinal = true) {
    if (!Array.isArray(list) || list.length < 1 || list.length > MAX_FRAMES) return null;
    const frames = [];
    for (let i = 0; i < list.length; i += 1) {
      const frame = packAtom(list[i], i === list.length - 1 && isFinal);
      if (!frame) return null;
      frames.push(frame);
    }
    return frames;
  }

  // ----------------------------------------------------------------- macros

  const formatSerial = (serial) => zeroPad(Math.max(0, Math.round(Number(serial) || 0)), 3);

  function formatSnr(snr) {
    const value = Math.round(Number(snr) || 0);
    return `${value < 0 ? "-" : "+"}${zeroPad(Math.abs(value), 2)}`;
  }

  function normalizedFieldDayExchange(value) {
    const exchange = String(value || "").toUpperCase().replace(/\s+/g, " ").trim();
    if (exchange.includes(" ")) return exchange;
    const match = /^([0-9]+[A-F])(.+)$/.exec(exchange);
    return match ? `${match[1]} ${match[2]}` : exchange;
  }

  // The bare exchange field a %E placeholder sends under each profile.
  function exchangeFieldText(context = {}) {
    const profile = context.profile ?? PROFILE.UNKNOWN;
    const configured = profile === PROFILE.FIELD_DAY
      ? normalizedFieldDayExchange(context.exchange)
      : String(context.exchange || "").toUpperCase().replace(/\s+/g, " ").trim();
    if (profile === PROFILE.UNKNOWN) return formatSerial(context.serial);
    if (profile === PROFILE.RTTY_ROUNDUP && (configured === "" || configured === "DX" || configured === "#")) {
      return formatSerial(context.serial);
    }
    return configured;
  }

  // The built-in function-key macro sets of WSJT-X 3.3 (F1 to F8): Run and
  // S&P for contests, Chat for conversation. "%[ ... %]" sends at once; a
  // macro without "%]" only puts its text into the Tx box.
  const MACRO_SETS = Object.freeze({
    run: Object.freeze([
      Object.freeze({ label: "CQ", text: "%[CQ %M CQ%]" }),
      Object.freeze({ label: "Call Exch", text: "%[%H %E%]" }),
      Object.freeze({ label: "TU CQ", text: "%[%H TU CQ %M CQ%L%]" }),
      Object.freeze({ label: "My call", text: "%[%M%]" }),
      Object.freeze({ label: "His call", text: "%[%H%]" }),
      Object.freeze({ label: "TU Now", text: "%[TU NOW %Q %E%L%]" }),
      Object.freeze({ label: "AGN?", text: "%[%H AGN?%]" }),
      Object.freeze({ label: "Exch", text: "%[%E%]" }),
    ]),
    sp: Object.freeze([
      Object.freeze({ label: "My call", text: "%[%M%]" }),
      Object.freeze({ label: "Call Exch", text: "%[%H %E%]" }),
      Object.freeze({ label: "TU", text: "%[TU %M%L%]" }),
      Object.freeze({ label: "My call", text: "%[%M%]" }),
      Object.freeze({ label: "His call", text: "%[%H%]" }),
      Object.freeze({ label: "", text: "" }),
      Object.freeze({ label: "AGN?", text: "%[AGN?%]" }),
      Object.freeze({ label: "Exch", text: "%[%E%]" }),
    ]),
    chat: Object.freeze([
      Object.freeze({ label: "CQ", text: "%[CQ CQ CQ DE %M %M K%]" }),
      Object.freeze({ label: "Open", text: "%[%H DE %M " }),
      Object.freeze({ label: "Over", text: "BTU %H DE %M K%]" }),
      Object.freeze({ label: "Sign off", text: "%H DE %M SK%]" }),
      Object.freeze({ label: "CQ grid", text: "%[CQ %M %G%]" }),
      Object.freeze({ label: "", text: "" }),
      Object.freeze({ label: "", text: "" }),
      Object.freeze({ label: "", text: "" }),
    ]),
  });

  // Expand a function-key macro. Text placeholders (either case):
  //   %M my call   %H his call   %Q next call   %E exchange   %N serial
  //   %G my grid (4 characters)   %R signal report for his call
  // Action placeholders are reported, not expanded:
  //   %[ PTT on   %] send everything then PTT off   %L log the QSO
  function expandMacro(template, context = {}) {
    const source = String(template ?? "");
    const used = new Set();
    const text = source.replace(/%([MHQENGRL[\]])/gi, (_, raw) => {
      const token = raw.toUpperCase();
      used.add(token);
      switch (token) {
        case "M": return String(context.myCall || "").trim().toUpperCase();
        case "H": return String(context.hisCall || "").trim().toUpperCase();
        case "Q": return String(context.nextCall || "").trim().toUpperCase();
        case "E": return exchangeFieldText(context);
        case "N": return formatSerial(context.serial);
        case "G": return String(context.grid || "").trim().toUpperCase().slice(0, 4);
        case "R": return formatSnr(context.snr ?? -10);
        default: return "";                     // %[ %] %L carry no text
      }
    });
    let error = "";
    if (used.has("M") && !String(context.myCall || "").trim()) error = "My call is not configured";
    else if ((used.has("H") || used.has("L")) && !String(context.hisCall || "").trim()) error = "DX Call is empty";
    else if (used.has("Q") && !String(context.nextCall || "").trim()) error = "Call next is empty";
    else if (used.has("G") && !/^[A-R]{2}[0-9]{2}/i.test(String(context.grid || "").trim())) error = "My grid is not configured";
    return {
      ok: !error,
      error,
      text,
      pttOn: used.has("["),
      sendNow: used.has("]"),
      log: used.has("L"),
    };
  }

  // True when text names the station (so a chat over needs no "CALL:" prefix).
  function textHasCall(text, myCall) {
    const call = String(myCall || "").trim().toUpperCase();
    if (!call) return false;
    let base = call;
    for (const part of call.split("/")) {
      if (part.length > base.length || base.includes("/")) base = part;
    }
    for (const raw of String(text || "").toUpperCase().split(/\s+/)) {
      const word = raw.replace(/[<>]/g, "").replace(/[.,;:!?]+$/, "");
      if (!word) continue;
      if (word === call) return true;
      if (word.split("/").includes(base)) return true;
    }
    return false;
  }

  function withMyCallPrefix(text, myCall) {
    const call = String(myCall || "").trim().toUpperCase();
    const body = String(text || "").trim();
    if (!call || !body || textHasCall(body, call)) return String(text || "");
    return `${call}: ${body}`;
  }

  // The station a received line most likely comes from, by the conventions
  // WSJT-X uses for its JTTY callsign labels; "" when the line names none.
  const CALL_PATTERN = "(?:[A-Z0-9]{1,4}/)?[A-Z0-9]{0,2}[A-Z][A-Z0-9]?[0-9][A-Z]{1,4}(?:/[A-Z0-9]{1,4})?";
  const SENDER_PATTERNS = Object.freeze([
    { re: new RegExp(`(?:^| )CQ(?: [A-Z]{2,4})? (${CALL_PATTERN})(?= |$)`), cq: true },
    { re: new RegExp(`^TU (${CALL_PATTERN}) CQ$`), cq: true },
    { re: new RegExp(`(?:^| )DE (${CALL_PATTERN})(?= |$)`), cq: null },
    { re: new RegExp(`^(${CALL_PATTERN}):`), cq: false },
  ]);
  const TWO_CALLS = new RegExp(`^(${CALL_PATTERN}) (${CALL_PATTERN})(?= |$)`);

  function senderOfMessage(text) {
    const clean = stripFillerText(text).toUpperCase();
    for (const pattern of SENDER_PATTERNS) {
      const match = pattern.re.exec(clean);
      if (match) return { call: match[1], cq: pattern.cq == null ? /(?:^| )CQ(?: |$)/.test(clean) : pattern.cq, to: "" };
    }
    const pair = TWO_CALLS.exec(clean);
    if (pair) return { call: pair[2], cq: false, to: pair[1] };
    return { call: "", cq: false, to: "" };
  }

  // -------------------------------------------------------- transmit planning

  // Split operator text into source messages, each within 80 characters and
  // within the 80 columns a WSJT-X receiver keeps, cut at word boundaries and
  // each ending with the end-of-message bit. A line break forces a boundary.
  //   options.profile     exchange profile
  //   options.maxFrames   limit for the whole transmission (default 64)
  // Returns { ok, error, messages: [{ text, frames, atoms, columns }],
  //           frames, text, seconds }.
  function planTransmission(raw, options = {}) {
    const profile = options.profile ?? PROFILE.UNKNOWN;
    const maxFrames = Math.max(1, Math.round(options.maxFrames ?? 64));
    const messages = [];
    const fail = (error) => ({ ok: false, error, messages: [], frames: [], text: "", seconds: 0 });
    for (const line of String(raw ?? "").split(/\r\n|\r|\n/)) {
      let rest = normalizeText(line);
      while (rest.length > 0) {
        let length = Math.min(rest.length, MAX_MESSAGE_LENGTH);
        if (length < rest.length && rest[length] !== " ") {
          const cut = rest.lastIndexOf(" ", length - 1);
          if (cut > 0) length = cut;
        }
        let packed = null;
        let byCharacter = false;
        for (;;) {
          const piece = rest.slice(0, length).trim();
          // "599" stays with the token after it when both fit one message.
          const keepsReport = !byCharacter && length < rest.length && /(?:^| )599$/.test(piece) && piece.length > 3;
          if (!keepsReport) {
            const attempt = packMessage(piece, { profile, isFinal: true });
            if (attempt.ok && attempt.frames.length > 0) {
              const columns = receiverColumns(attempt.frames);
              if (columns >= 0 && columns <= RECEIVER_COLUMNS) {
                packed = { text: attempt.text, frames: attempt.frames, atoms: attempt.atoms, columns };
                break;
              }
            }
          }
          const cut = byCharacter ? -1 : rest.lastIndexOf(" ", length - 2);
          if (cut > 0) {
            length = cut;
          } else {
            byCharacter = true;                 // one word wider than a message
            length -= 1;
            if (length <= 0) return fail("Text cannot be encoded as JTTY frames");
          }
        }
        messages.push(packed);
        rest = rest.slice(length).replace(/^ +/, "");
      }
    }
    if (!messages.length) return fail("Message is empty");
    const frames = messages.flatMap((message) => message.frames);
    if (frames.length > maxFrames) {
      return fail(`Message needs ${frames.length} frames (${(frames.length * FRAME_SECONDS).toFixed(0)} s); the limit is ${maxFrames}`);
    }
    return {
      ok: true,
      error: "",
      messages,
      frames,
      text: messages.map((message) => message.text).join("\n"),
      seconds: frames.length * FRAME_SECONDS,
    };
  }

  // --------------------------------------------------------------- CRC + FEC

  // Append the 12-bit outer check to the 34 payload bits (46 information bits).
  function appendCrc(payload) {
    const info = new Uint8Array(INFO_BITS);
    let reg = 0;
    for (let i = 0; i < PAYLOAD_BITS; i += 1) {
      const bit = payload[i] ? 1 : 0;
      info[i] = bit;
      reg ^= bit << (CRC_BITS - 1);
      reg = (reg & 0x800) ? ((reg << 1) ^ CRC_POLY) : (reg << 1);
      reg &= 0xfff;
    }
    for (let i = 0; i < CRC_BITS; i += 1) info[PAYLOAD_BITS + i] = (reg >> (CRC_BITS - 1 - i)) & 1;
    return info;
  }

  function crcValid(info) {
    let reg = 0;
    for (let i = 0; i < INFO_BITS; i += 1) {
      reg ^= (info[i] ? 1 : 0) << (CRC_BITS - 1);
      reg = (reg & 0x800) ? ((reg << 1) ^ CRC_POLY) : (reg << 1);
      reg &= 0xfff;
    }
    return reg === 0;
  }

  const parity10 = (value) => {
    let v = value;
    v ^= v >> 8; v ^= v >> 4; v ^= v >> 2; v ^= v >> 1;
    return v & 1;
  };

  // Gray map of the two coded bits to a tone: 00,01,11,10 -> 0,1,2,3.
  const GRAY_TONE = Object.freeze([0, 1, 3, 2]);

  // Tone sent on the transition that enters `state` after dropping `dropped`
  // from the 10-bit register (the trellis as seen by the decoder).
  const INCOMING_TONE = new Uint8Array(2 * TBCC_STATES);
  for (let state = 0; state < TBCC_STATES; state += 1) {
    for (let dropped = 0; dropped < 2; dropped += 1) {
      const register = state | (dropped << TBCC_MEMORY);
      INCOMING_TONE[2 * state + dropped] = GRAY_TONE[2 * parity10(register & TBCC_G0) + parity10(register & TBCC_G1)];
    }
  }

  // Tail-biting encode of the 46 information bits into 46 four-level tones.
  function encodeInfoBits(info) {
    const tones = new Uint8Array(DATA_SYMBOLS);
    let state = 0;
    for (let t = INFO_BITS - TBCC_MEMORY; t < INFO_BITS; t += 1) {
      state = ((state << 1) | info[t]) & TBCC_STATE_MASK;
    }
    for (let t = 0; t < INFO_BITS; t += 1) {
      const register = ((state << 1) | info[t]) & TBCC_REGISTER_MASK;
      tones[t] = GRAY_TONE[2 * parity10(register & TBCC_G0) + parity10(register & TBCC_G1)];
      state = register & TBCC_STATE_MASK;
    }
    return tones;
  }

  const encodePayload = (payload) => encodeInfoBits(appendCrc(payload));

  // The 59 channel symbols of one frame: 13 sync tones, then 46 data tones.
  function frameTones(payload) {
    const tones = new Uint8Array(FRAME_SYMBOLS);
    tones.set(SYNC_TONES, 0);
    tones.set(encodePayload(payload), SYNC_SYMBOLS);
    return tones;
  }

  function tonesForFrames(frames) {
    const tones = new Uint8Array(FRAME_SYMBOLS * frames.length);
    frames.forEach((payload, index) => tones.set(frameTones(payload), index * FRAME_SYMBOLS));
    return tones;
  }

  // ---------------------------------------------------------------- waveform

  // erf to about 1e-15 (series near the origin, continued fraction beyond).
  function erf(x) {
    const ax = Math.abs(x);
    if (ax < 2.5) {
      let sum = ax;
      let term = ax;
      for (let n = 1; n < 80; n += 1) {
        term *= (-ax * ax) / n;
        const add = term / (2 * n + 1);
        sum += add;
        if (Math.abs(add) < 1e-17 * Math.abs(sum)) break;
      }
      const value = (2 / Math.sqrt(Math.PI)) * sum;
      return x < 0 ? -value : value;
    }
    let fraction = 0;
    for (let k = 60; k >= 1; k -= 1) fraction = (k / 2) / (ax + fraction);
    const erfc = Math.exp(-ax * ax) / ((ax + fraction) * Math.sqrt(Math.PI));
    return x < 0 ? erfc - 1 : 1 - erfc;
  }

  function gfskPulse(bt, t) {
    const c = Math.PI * Math.sqrt(2 / Math.log(2));
    return 0.5 * (erf(c * bt * (t + 0.5)) - erf(c * bt * (t - 0.5)));
  }

  const pulseCache = new Map();
  function pulseTable(nsps, bt) {
    const key = `${nsps}:${bt}`;
    let pulse = pulseCache.get(key);
    if (!pulse) {
      pulse = new Float64Array(3 * nsps);
      for (let i = 0; i < 3 * nsps; i += 1) pulse[i] = gfskPulse(bt, (i + 1 - 1.5 * nsps) / nsps);
      pulseCache.set(key, pulse);
    }
    return pulse;
  }

  // Gaussian-smoothed 4-FSK (h = 1, BT = 2) for a tone sequence, as one
  // continuous-phase segment with a raised-cosine ramp of 1/8 symbol at each
  // end. f0 is the audio frequency of tone 0, the lowest tone.
  //   options.sampleRate  default 48000 (must give a whole number of samples per symbol)
  //   options.f0          default 1500 Hz
  //   options.amplitude   peak amplitude 0..1 (default 1)
  // Returns Float32Array with tones.length * samplesPerSymbol samples.
  function synthesize(tones, options = {}) {
    const sampleRate = Number(options.sampleRate) || 48000;
    const f0 = Number(options.f0) || 1500;
    const amplitude = options.amplitude == null ? 1 : Number(options.amplitude);
    const nsps = Math.round(sampleRate / BAUD);
    if (Math.abs(nsps * BAUD - sampleRate) > 1e-6) throw new Error("sample rate must be a multiple of 31.25 Hz");
    const nsym = tones.length;
    const wave = new Float32Array(nsym * nsps);
    if (nsym === 0) return wave;
    const pulse = pulseTable(nsps, options.bt ?? GFSK_BT);
    const twoPi = 2 * Math.PI;
    const peak = twoPi / nsps;                               // modulation index 1
    const dphi = new Float64Array((nsym + 2) * nsps);
    for (let j = 0; j < nsym; j += 1) {
      const tone = tones[j];
      if (!tone) continue;
      const base = j * nsps;
      for (let i = 0; i < 3 * nsps; i += 1) dphi[base + i] += peak * tone * pulse[i];
    }
    // Virtual symbols before and after hold the first and last tones.
    for (let i = 0; i < 2 * nsps; i += 1) {
      dphi[i] += peak * tones[0] * pulse[nsps + i];
      dphi[nsym * nsps + i] += peak * tones[nsym - 1] * pulse[i];
    }
    const carrier = twoPi * f0 / sampleRate;
    let phi = 0;
    for (let k = 0; k < wave.length; k += 1) {
      wave[k] = amplitude * Math.sin(phi);
      phi += dphi[nsps + k] + carrier;
      if (phi >= twoPi) phi -= twoPi * Math.floor(phi / twoPi);
    }
    const nramp = Math.round(nsps / 8);
    for (let i = 0; i < nramp; i += 1) {
      wave[i] *= (1 - Math.cos(twoPi * i / (2 * nramp))) / 2;
      wave[nsym * nsps - nramp + i] *= (1 + Math.cos(twoPi * i / (2 * nramp))) / 2;
    }
    return wave;
  }

  // Transmit audio for a planned transmission: every source message is its
  // own continuous-phase segment and the segments follow one another without
  // a gap, as WSJT-X queues them. Optional silence pads both ends.
  //   options.levelDbfs   peak level of the tones (default -6)
  //   options.padMs       silence before and after (default 0)
  // Returns Int16Array.
  function synthesizePcm(messages, options = {}) {
    const sampleRate = Number(options.sampleRate) || 48000;
    const levelDbfs = Math.max(-60, Math.min(0, Number(options.levelDbfs ?? -6)));
    const amplitude = Math.pow(10, levelDbfs / 20);
    const pad = Math.max(0, Math.round(sampleRate * (Number(options.padMs) || 0) / 1000));
    const segments = (messages || []).map((message) => synthesize(
      tonesForFrames(message.frames || message),
      { sampleRate, f0: options.f0, amplitude },
    ));
    const total = segments.reduce((sum, segment) => sum + segment.length, 0);
    const pcm = new Int16Array(total + 2 * pad);
    let offset = pad;
    for (const segment of segments) {
      for (let i = 0; i < segment.length; i += 1) {
        pcm[offset + i] = Math.max(-32768, Math.min(32767, Math.round(segment[i] * 32767)));
      }
      offset += segment.length;
    }
    return pcm;
  }

  // ------------------------------------------------------------------ helpers

  const bitsToString = (bits) => Array.from(bits, (bit) => (bit ? "1" : "0")).join("");

  function bitsFromString(text) {
    const clean = String(text || "").replace(/[^01]/g, "");
    return Uint8Array.from(clean, (c) => (c === "1" ? 1 : 0));
  }

  // 34 bits as the nine-digit hexadecimal number the specification lists.
  function bitsToHex(bits) {
    let high = 0;
    let low = 0;
    for (let i = 0; i < 2; i += 1) high = high * 2 + bits[i];
    for (let i = 2; i < PAYLOAD_BITS; i += 1) low = low * 2 + bits[i];
    return `0x${high.toString(16).toUpperCase()}${low.toString(16).toUpperCase().padStart(8, "0")}`;
  }

  const api = Object.freeze({
    ALPHABET, SYNC_TONES, PAYLOAD_BITS, CRC_BITS, INFO_BITS, SYNC_SYMBOLS, DATA_SYMBOLS,
    FRAME_SYMBOLS, BAUD, TONE_SPACING_HZ, FRAME_SECONDS, MAX_FRAMES, MAX_MESSAGE_LENGTH,
    RECEIVER_COLUMNS, GFSK_BT, FILLER_TEXT,
    TBCC_MEMORY, TBCC_STATES, TBCC_G0, TBCC_G1, CRC_POLY, INCOMING_TONE, GRAY_TONE,
    PROFILE, ATOM, CALL_ACTION, ROLE, NUM_KIND, LOC_KIND, PAIR_SCHEMA, MISC_SUBTYPE,
    CONTROL_TEXT, ARRL_SECTIONS,
    normalizeText, normalizeMessage, stripFillerText, isFillerText,
    isStandardCall, pack28, unpack28, arrlSectionIndex,
    atoms, packAtom, unpackAtom, renderAtom, describeFrame, renderFrames, receiverColumns,
    packMessage, packAtoms,
    MACRO_SETS, formatSerial, formatSnr, exchangeFieldText, expandMacro, textHasCall, withMyCallPrefix, senderOfMessage,
    planTransmission,
    appendCrc, crcValid, encodeInfoBits, encodePayload, frameTones, tonesForFrames,
    synthesize, synthesizePcm,
    bitsToString, bitsFromString, bitsToHex,
  });

  const scope = typeof self !== "undefined" ? self : (typeof globalThis !== "undefined" ? globalThis : null);
  if (scope) scope.FT710_JTTY_CODEC = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})();
