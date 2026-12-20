"use strict";

// JTTY console: static contract of the page files and the operating logic of
// frontend/jtty-page.js (frequencies, macros, transmit planning, logging) in
// an isolated context with a minimal document. Audio is not involved: the
// transmit and log calls are replaced by recorders. The split A→B section
// runs the page's radio code against a simulated FT-710 that answers the
// ESP32 endpoints the way the firmware does (setters are plain writes, the
// state poll lags, CAT queries are fresh).

const assert = require("assert");
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const root = path.join(__dirname, "..");
const frontend = path.join(root, "frontend");
const read = (...parts) => fs.readFileSync(path.join(root, ...parts), "utf8");
const html = read("frontend", "jtty.html");
const source = read("frontend", "jtty-page.js");
const worker = read("frontend", "jtty-worker.js");
const codecSource = read("frontend", "jtty-codec.js");
const receiverSource = read("frontend", "jtty-rx.js");
const codec = require(path.join(frontend, "jtty-codec.js"));
const receiver = require(path.join(frontend, "jtty-rx.js"));

// ---- static contract --------------------------------------------------------

// Every element the page script looks up exists in the page.
const cached = source.match(/function cacheElements\(\) \{\s*\[(.*?)\]\.forEach/s)[1].match(/"([^"]+)"/g).map((id) => id.slice(1, -1));
assert.ok(cached.length > 60, "element list was not found");
for (const id of cached) assert.ok(html.includes(`id="${id}"`), `jtty.html has no #${id}`);

// One asset version across the page, its scripts and the worker.
const version = source.match(/const ASSET_VERSION = "([^"]+)";/)[1];
assert.equal(worker.match(/const ASSET_VERSION = "([^"]+)";/)[1], version, "worker asset version");
for (const asset of ["jtty-codec.js", "jtty-page.js", "jtty-page.css"]) {
  assert.ok(html.includes(`${asset}?v=${version}`), `jtty.html loads ${asset}?v=${version}`);
}
assert.ok(html.indexOf("jtty-codec.js") < html.indexOf("jtty-page.js"), "the codec loads before the page script");
assert.ok(html.includes('src="settings.js') && html.includes('src="config.js'), "shared settings and config are loaded");
assert.match(worker, /importScripts\(`jtty-codec\.js\?v=\$\{ASSET_VERSION\}`, `jtty-rx\.js\?v=\$\{ASSET_VERSION\}`\)/);
assert.ok(source.includes("new Worker(`jtty-worker.js?v=${ASSET_VERSION}`)"));

// The codec and the receiver follow the GPL-licensed WSJT-X reference and say so.
for (const [name, text] of [["jtty-codec.js", codecSource], ["jtty-rx.js", receiverSource]]) {
  assert.ok(text.startsWith("// SPDX-License-Identifier: GPL-3.0-or-later"), `${name} licence header`);
}
assert.match(read("THIRD_PARTY_NOTICES.md"), /JTTY/);

// The console is reachable from the main page and documented.
const index = read("frontend", "index.html");
assert.ok(index.includes('id="jtty-open-button"') && index.includes('href="jtty.html"'), "launcher on the main page");
assert.ok(read("frontend", "styles.css").includes(".station-button.jtty-launch-button"), "launcher style");
assert.ok(fs.existsSync(path.join(root, "docs", "JTTY.md")), "docs/JTTY.md");

// Transmit goes through the staged digital TX path only; the log uses the shared ESP32 endpoint.
for (const token of ["digital_waveform_begin", "digital_waveform_ready", "digital_tx_play", "digital_tx_complete", "digital_tx_stop",
  "/api/v1/log/qso", "/api/v1/log/qso/status", "/api/v1/log/status", "station_grid", "grid_square"]) {
  assert.ok(source.includes(token), token);
}
assert.ok(!/\/api\/v1\/radio\/ptt|"ptt"/i.test(source), "the page never keys the transmitter itself");

// The firmware logs the mode the way WSJT-X does: MODE=MFSK, SUBMODE=JTTY.
const api = read("components", "web_api", "control_api.c");
assert.ok(api.includes('!strcasecmp(override, "JTTY")) { snprintf(mode, ms, "MFSK"); snprintf(sub, ss, "JTTY"); }'), "ADIF mapping for JTTY");
assert.ok(index.includes('<option value="JTTY">JTTY</option>'), "JTTY in the manual log form");

// ---- the console in an isolated context ---------------------------------------

// `timers` collects the page's timeouts instead of dropping them, so that a
// test can let them fire; `clock` is a Date whose time the test moves.
function loadConsole({ saved = new Map(), call = "SA7CHI", grid = "JO65", timers = null, clock = Date } = {}) {
  const setTimer = timers
    ? (run, ms) => { timers.push({ run, ms, cancelled: false }); return timers.length; }
    : () => 0;
  const clearTimer = timers ? (id) => { if (timers[id - 1]) timers[id - 1].cancelled = true; } : () => {};
  const elements = {};
  for (const match of html.matchAll(/<([a-z0-9]+)\b[^>]*\bid="([^"]+)"[^>]*>/g)) {
    const [tag, kind, id] = match;
    let value = tag.match(/\bvalue="([^"]*)"/)?.[1] || "";
    if (kind === "select") {
      const options = html.slice(match.index + tag.length).split("</select>")[0];
      value = options.match(/<option value="([^"]*)" selected>/)?.[1] ?? options.match(/<option value="([^"]*)"/)?.[1] ?? "";
    }
    elements[id] = {
      id, value, checked: /\bchecked\b/.test(tag), disabled: false, textContent: "", innerHTML: "", placeholder: "",
      maxLength: Number(tag.match(/\bmaxlength="(\d+)"/)?.[1] || -1), style: {}, dataset: {}, listeners: {},
      classList: { add() {}, remove() {}, toggle() {} },
      addEventListener(event, listener) { this.listeners[event] = listener; },
      querySelectorAll() { return []; },
      getBoundingClientRect() { return { left: 0, top: 0, width: 1400, height: 200 }; },
      focus() { elements.focused = id; },
      setSelectionRange() {},
    };
  }
  const window = {
    location: { hostname: "localhost", origin: "http://localhost" },
    FT710_CONFIG: {},
    FT710_JTTY_CODEC: codec,
    FreeRig710Settings: { get: () => ({ call, grid, backend: "" }) },
    addEventListener() {},
    getSelection: () => ({ toString: () => "" }),
    setTimeout: setTimer,
  };
  const context = vm.createContext({
    window,
    document: { getElementById: (id) => elements[id] || null, querySelectorAll: () => [], activeElement: null },
    localStorage: {
      getItem: (key) => saved.get(key) ?? null,
      setItem: (key, value) => saved.set(key, String(value)),
      removeItem: (key) => saved.delete(key),
    },
    URL, Headers: class {}, console, Date: clock, Math, JSON, Number, String, Object, Array, Map, Set, Promise,
    Int16Array, Uint8Array, Error,
    setTimeout: setTimer, clearTimeout: clearTimer, setInterval() { return 0; },
  });
  // Expose private functions only inside this isolated test context.
  vm.runInContext(source.replace("  const exported = Object.freeze({", `
    window.testJtty = {
      state, elements, cacheElements, loadSettings, saveSettings, applySharedStationSettings,
      setRxHz, setTxHz, macroContext, outgoingText, planForText, runMacro, selectMacroSet,
      toneZeroFromWaterfallEvent, logComment, logContext, explainLogError, bandFromFrequency,
      radioNotReadyForTx,
      streamTimeToDate, trackStreamClock,
      txVfoBHz, splitObstacle, selectBand, tuneJttyDial, pollRadioState, followTxVfo,
      keyRadio: transmitJtty,      // the page's own transmit function, whatever replace() does
      replace(hooks) {
        if (hooks.transmitJtty) transmitJtty = hooks.transmitJtty;
        if (hooks.submitLog) submitLog = hooks.submitLog;
        if (hooks.api) api = hooks.api;
        if (hooks.ensureAudio) ensureAudio = hooks.ensureAudio;
        if (hooks.initWorker) initWorker = hooks.initWorker;
        if (hooks.stageDigitalPcm) stageDigitalPcm = hooks.stageDigitalPcm;
        if (hooks.playStagedDigitalPcm) playStagedDigitalPcm = hooks.playStagedDigitalPcm;
        if (hooks.appendQsoLine) appendQsoLine = hooks.appendQsoLine;
      },
    };
    const exported = Object.freeze({`), context);
  const ui = window.testJtty;
  ui.cacheElements();
  ui.loadSettings();
  ui.applySharedStationSettings();
  const sent = [];
  const logged = [];
  ui.replace({
    transmitJtty: async (raw) => { sent.push(ui.outgoingText(raw)); return ui.state.testTransmitOk !== false; },
    submitLog: async (event, details) => { logged.push({ call: elements["jtty-log-call"].value, ...details }); return true; },
  });
  ui.state.activeBand = "20m";
  ui.state.dialHz = 14090000;
  ui.state.qrzState = { log_configured: true, qrz_enabled: true, station_callsign: call };
  return { ui, elements, window, saved, sent, logged, exported: window.FT710_JTTY };
}

// ---- a simulated FT-710 behind the ESP32 endpoints ------------------------------

// Setters change the radio and answer {ok:true} without a word about the
// result; GET /api/v1/state is the firmware's last poll, which lags until
// poll() runs when autoPoll is off; POST /api/v1/cat is the radio's own reply.
function simulateRadio() {
  const NAMES = { 1: "LSB", 2: "USB", 3: "CW-U", C: "DATA-U" };
  const CODES = { LSB: "1", USB: "2", "CW-U": "3", "DATA-U": "C" };
  const radio = {
    power: "ON", vs: "0", st: "0", fa: 7078000, fb: 7074000, md0: "2", md1: "1",
    events: [],                 // every request of the page, in order
    autoPoll: true,
    polled: null,
    dropFbSets: 0,              // this many VFO B settings are lost on the way
    modeBStuck: false,          // the mode of VFO B cannot be changed
    silent: false,              // CAT queries time out
  };
  const nine = (hz) => String(hz).padStart(9, "0");
  radio.poll = () => {
    const a = radio.vs === "0" ? radio.md0 : radio.md1;
    const b = radio.vs === "0" ? radio.md1 : radio.md0;
    radio.polled = {
      radio_power: radio.power, vfo_a_hz: radio.fa, vfo_b_hz: radio.fb, tx_power_w: 20,
      active_vfo: radio.vs === "0" ? "A" : "B", split_enabled: radio.st === "1",
      mode: radio.vs === "0" ? NAMES[a] : NAMES[b], vfo_a_mode: NAMES[a], vfo_b_mode: NAMES[b],
    };
  };
  radio.poll();
  radio.api = async (path, options = {}) => {
    const body = options.body ? JSON.parse(options.body) : {};
    if (path === "/api/v1/state") {
      if (radio.autoPoll) radio.poll();
      return { ...radio.polled };
    }
    if (path === "/api/v1/cat") {
      radio.events.push(`CAT ${body.command}`);
      if (radio.silent) throw new Error("ESP_ERR_TIMEOUT");
      const replies = {
        "VS;": `VS${radio.vs};`, "ST;": `ST${radio.st};`, "FA;": `FA${nine(radio.fa)};`, "FB;": `FB${nine(radio.fb)};`,
        "MD0;": `MD0${radio.md0};`, "MD1;": `MD1${radio.md1};`,
      };
      assert.ok(body.expect_reply === true && replies[body.command], `raw CAT is used for queries only: ${body.command}`);
      return { ok: true, response: replies[body.command] };
    }
    assert.equal(options.method, "POST", path);
    radio.events.push(`${path.replace("/api/v1/radio/", "")} ${JSON.stringify(body)}`);
    if (path === "/api/v1/radio/vfo/split") {
      if (body.mode === "OFF") radio.st = "0";
      else if (body.mode === "A_TO_B") { radio.vs = "0"; radio.st = "1"; }
      else assert.fail(`split ${body.mode}`);
    } else if (path === "/api/v1/radio/vfo/select") {
      radio.vs = body.vfo === "B" ? "1" : "0";
    } else if (path === "/api/v1/radio/mode") {
      const main = (body.vfo === "A") === (radio.vs === "0");
      if (main) radio.md0 = CODES[body.mode];
      else if (!radio.modeBStuck) radio.md1 = CODES[body.mode];
    } else if (path === "/api/v1/radio/frequency") {
      assert.ok(Number.isInteger(body.frequency_hz) && body.frequency_hz >= 30000 && body.frequency_hz <= 75000000, "a frequency the firmware takes");
      if (body.vfo === "A") radio.fa = body.frequency_hz;
      else if (radio.dropFbSets > 0) radio.dropFbSets -= 1;
      else radio.fb = body.frequency_hz;
    }
    return { ok: true };
  };
  // What the page asked the radio to change, without the queries.
  radio.setters = (from = 0) => radio.events.slice(from).filter((event) => !event.startsWith("CAT "));
  radio.queries = (from = 0) => radio.events.slice(from).filter((event) => event.startsWith("CAT ")).map((event) => event.slice(4));
  return radio;
}

function makeClock() {
  let ahead = 0;
  class Clock extends Date {
    constructor(...args) { if (args.length) super(...args); else super(Date.now() + ahead); }
    static now() { return Date.now() + ahead; }
  }
  return { Date: Clock, advance(ms) { ahead += ms; } };
}

// The console with the simulated radio, its own transmit function, and the
// audio path replaced by recorders: `staged` are the waveforms handed to the
// ESP32, `keyed` is how the radio stood at each key-down.
function loadRadioConsole() {
  const timers = [];
  const clock = makeClock();
  const radio = simulateRadio();
  const loaded = loadConsole({ timers, clock: clock.Date });
  const { ui, elements } = loaded;
  const staged = [];
  const keyed = [];
  const qso = [];
  const hooks = { upload: null };
  ui.replace({
    api: radio.api,
    ensureAudio: async () => {},
    initWorker: () => {},
    stageDigitalPcm: async (pcm, label, giveUp) => {
      if (hooks.upload) await hooks.upload(giveUp);
      staged.push(pcm);
      return { id: staged.length, bytes: pcm.byteLength };
    },
    playStagedDigitalPcm: async () => {
      keyed.push({ vs: radio.vs, st: radio.st, fa: radio.fa, fb: radio.fb, md0: radio.md0, md1: radio.md1, events: radio.events.length });
      return { ok: true };
    },
    appendQsoLine: (stamp, text) => { qso.push(text); return null; },
  });
  ui.state.activeBand = "";
  ui.state.dialHz = NaN;
  // Lets the pending timeouts of the page fire and its radio commands finish.
  const settle = async () => {
    for (let round = 0; round < 6; round += 1) {
      for (const timer of timers.splice(0)) if (!timer.cancelled) timer.run();
      await ui.state.radioQueue;
      await new Promise((resolve) => setImmediate(resolve));
    }
  };
  const toneZeroOf = (pcm) => receiver.decodeBuffer(pcm, 48000).messages.map((message) => [message.text, Math.round(message.freq)]);
  return { ...loaded, ui, elements, radio, clock, timers, staged, keyed, qso, hooks, settle, toneZeroOf };
}

(async () => {
  const { ui, elements, saved, sent, logged, exported } = loadConsole();
  const { state } = ui;

  // ---- band plan: every preset is a USB dial frequency inside an amateur band
  assert.deepEqual(exported.bands.map((band) => band.label), ["160m", "80m", "40m", "30m", "20m", "17m", "15m", "12m", "10m", "6m"]);
  for (const band of exported.bands) {
    assert.equal(ui.bandFromFrequency(band.hz), band.label, `${band.hz} Hz`);
    assert.equal(ui.bandFromFrequency(band.hz + 3000), band.label, `${band.label} passband stays in the band`);
  }
  assert.equal(exported.constants.JTTY_RADIO_MODE, "DATA-U");
  assert.equal(exported.constants.SAMPLE_RATE, 48000);
  // The longest transmission fits the ESP32 staged buffer and its TX lease.
  const longestSeconds = exported.constants.MAX_TX_FRAMES * codec.FRAME_SECONDS;
  assert.ok(longestSeconds * 48000 * 2 + 2 * 0.04 * 48000 * 2 <= exported.constants.MAX_STAGED_BYTES);
  assert.ok(longestSeconds + 0.35 + 0.28 + 4 <= 135, "inside the firmware's 135 s lease limit");

  // ---- receive and transmit audio frequency (tone 0)
  assert.equal(state.rxHz, 1500);
  assert.equal(state.txHz, 1500);
  assert.equal(state.txLock, true);
  ui.setRxHz(1234.4);
  assert.deepEqual([state.rxHz, state.txHz], [1234, 1234], "TX follows RX while locked");
  ui.setRxHz(50);
  assert.equal(state.rxHz, 200, "RX is kept inside the passband");
  ui.setRxHz(5000);
  assert.deepEqual([state.rxHz, state.txHz], [2900, 2900], "split: TX goes wherever RX goes");
  state.txLock = false;
  ui.setRxHz(1000);
  assert.deepEqual([state.rxHz, state.txHz], [1000, 2900], "unlocked TX stays put");
  ui.setTxHz(50);
  assert.equal(state.txHz, 200, "TX is kept inside the waterfall");
  ui.setTxHz(1700);
  assert.equal(state.txHz, 1700);
  for (const id of ["jtty-rx-hz", "jtty-tx-hz"]) {
    const tag = html.match(new RegExp(`<input id="${id}"[^>]*>`))[0];
    assert.ok(tag.includes('min="200"') && tag.includes('max="2900"'), `${id} takes 200 to 2900 Hz`);
  }
  assert.equal(saved.get("freerig710-jtty-rx-hz-v1"), "1000");
  assert.equal(saved.get("freerig710-jtty-tx-hz-v1"), "1700");
  assert.deepEqual(ui.logContext(), { txFrequency: 14091700, rxFrequency: 14091000, band: "20m", mode: "JTTY", txPower: null });

  // ---- waterfall: a click is the middle of a signal; tone 0 is 46.875 Hz below it
  const click = (hz) => ({ clientX: (hz - 200) / 2800 * 1400 });
  assert.equal(ui.toneZeroFromWaterfallEvent(click(1546.875)), 1500);
  assert.equal(ui.toneZeroFromWaterfallEvent(click(200)), 153, "left edge (clamped later by setRxHz)");
  state.callLabels.set("K1ABC", { call: "K1ABC", freq: 1511.6, seen: Date.now(), cq: true, snr: -8 });
  assert.equal(ui.toneZeroFromWaterfallEvent(click(1511.6 + 46.875 + 30)), 1512, "a click on a decoded station snaps to it");
  assert.equal(ui.toneZeroFromWaterfallEvent(click(1511.6 + 46.875 + 80)), 1592, "but not from further away");
  state.callLabels.clear();

  // ---- macros (WSJT-X 3.3 function-key rules)
  ui.setRxHz(1500);
  elements["jtty-serial"].value = "1";
  assert.deepEqual(Object.keys(exported.defaultMacroSets), ["run", "sp", "chat"]);
  for (const [name, macros] of Object.entries(exported.defaultMacroSets)) {
    assert.equal(macros.length, 8, `${name} has F1..F8`);
    for (const macro of macros) {
      if (!macro.text) continue;
      const expanded = codec.expandMacro(macro.text, { myCall: "SA7CHI", hisCall: "K1ABC", nextCall: "OK2PDH", serial: 1, grid: "JO65", snr: -9 });
      assert.ok(expanded.ok, `${name} "${macro.text}": ${expanded.error}`);
      if (expanded.text.trim()) assert.ok(codec.planTransmission(expanded.text).ok, `${name} "${macro.text}" is sendable`);
    }
  }

  // F1 (CQ) needs no DX call and is sent at once.
  assert.equal(await ui.runMacro(0), true);
  assert.deepEqual(sent, ["CQ SA7CHI CQ"]);
  assert.equal(elements["jtty-message"].value, "", "the Tx box is empty after sending");

  // F2 (call + exchange) refuses to run without a DX call and leaves nothing behind.
  assert.equal(await ui.runMacro(1), false);
  assert.equal(sent.length, 1);
  assert.equal(elements["jtty-message"].value, "");
  assert.match(elements.toast.textContent, /Enter a DX Call/);
  elements["jtty-dx-call"].value = "K1ABC";
  assert.equal(await ui.runMacro(1), true);
  assert.equal(sent[1], "K1ABC 001");

  // Text typed before a macro goes out with it.
  elements["jtty-message"].value = "GM";
  assert.equal(await ui.runMacro(7), true);
  assert.equal(sent[2], "GM 001");

  // A transmission that fails leaves the Tx box as it was before the key.
  state.testTransmitOk = false;
  elements["jtty-message"].value = "GM";
  assert.equal(await ui.runMacro(0), false);
  assert.equal(elements["jtty-message"].value, "GM");
  state.testTransmitOk = true;
  elements["jtty-message"].value = "";
  sent.length = 0;

  // F6 "TU NOW %Q %E%L" needs the next call, logs the QSO in hand and opens the next one.
  elements["jtty-rcvd"].value = "012";
  assert.equal(await ui.runMacro(5), false);
  assert.match(elements.toast.textContent, /Enter a Call next/);
  elements["jtty-next-call"].value = "OK2PDH";
  assert.equal(await ui.runMacro(5), true);
  assert.deepEqual(sent, ["TU NOW OK2PDH 002"], "the next QSO's exchange takes the next serial number");
  assert.deepEqual(logged, [{ call: "K1ABC", sentExchange: "001", receivedExchange: "012" }]);
  assert.equal(elements["jtty-serial"].value, "2");
  assert.equal(elements["jtty-dx-call"].value, "OK2PDH");
  assert.equal(elements["jtty-next-call"].value, "");
  assert.equal(saved.get("freerig710-jtty-serial-v1"), "2");

  // F3 "TU CQ" logs and advances the serial number once more.
  assert.equal(await ui.runMacro(2), true);
  assert.equal(sent[1], "OK2PDH TU CQ SA7CHI CQ");
  assert.equal(logged[1].call, "OK2PDH");
  assert.equal(logged[1].sentExchange, "002");
  assert.equal(elements["jtty-serial"].value, "3");

  // Contest exchanges come from the Contest and Exchange fields.
  elements["jtty-profile"].value = "field-day";
  elements["jtty-exchange"].value = "1d ema";
  assert.equal(ui.macroContext().profile, codec.PROFILE.FIELD_DAY);
  elements["jtty-dx-call"].value = "W1AW";
  sent.length = 0;
  assert.equal(await ui.runMacro(1), true);
  assert.equal(sent[0], "W1AW 1D EMA");
  assert.equal(ui.planForText("W1AW 1D EMA").frames.length, 2, "call + Field Day exchange is two frames");
  elements["jtty-profile"].value = "none";
  elements["jtty-exchange"].value = "";

  // ---- chat set: free text is prefixed with the station's call unless it names it
  ui.selectMacroSet("chat");
  assert.equal(state.macroSet, "chat");
  assert.equal(ui.outgoingText("hello"), "SA7CHI: hello");
  assert.equal(ui.outgoingText("W1AW DE SA7CHI K"), "W1AW DE SA7CHI K");
  state.callPrefix = false;
  assert.equal(ui.outgoingText("hello"), "hello");
  state.callPrefix = true;
  // F2 (open the over) only fills the Tx box; F3 (BTU) completes and sends it.
  sent.length = 0;
  assert.equal(await ui.runMacro(1), true);
  assert.equal(sent.length, 0);
  assert.equal(elements["jtty-message"].value, "W1AW DE SA7CHI ");
  elements["jtty-message"].value += "ur 599 in lund";
  assert.equal(await ui.runMacro(2), true);
  assert.deepEqual(sent, ["W1AW DE SA7CHI ur 599 in lund BTU W1AW DE SA7CHI K"]);
  ui.selectMacroSet("run");
  assert.equal(ui.outgoingText("hello"), "hello", "no prefix outside the chat set");

  // ---- transmit planning
  const plan = ui.planForText("cq cq de sa7chi sa7chi k");
  assert.ok(plan.ok);
  assert.equal(plan.frames.length, 5);
  assert.ok(ui.planForText("LONG ".repeat(64)).ok, "64 frames is the most one transmission takes");
  const tooLong = ui.planForText("LONG ".repeat(65));
  assert.equal(tooLong.ok, false);
  assert.match(tooLong.error, /limit is 64/);

  // ---- the transmitter is keyed only while the radio is as the band button left it
  // From the ESP32's state poll: is there a radio to key at all?
  state.radio = null;
  assert.match(ui.radioNotReadyForTx(), /unknown/);
  state.radio = { radio_power: "ON", mode: "DATA-U", split_enabled: true, active_vfo: "A" };
  assert.equal(ui.radioNotReadyForTx(), "");
  assert.match((state.radio.radio_power = "OFF", ui.radioNotReadyForTx()), /not on/);
  state.radio = null;
  // From the radio's own CAT replies: receive on VFO A, DATA-U on both VFOs, split on.
  const asLeft = { rxVfo: "0", split: "1", vfoAHz: 14090000, vfoBHz: 14090200, modeA: "C", modeB: "C" };
  assert.equal(ui.splitObstacle(asLeft), "");
  assert.match(ui.splitObstacle(null), /unknown/);
  assert.match(ui.splitObstacle({ ...asLeft, modeA: "1" }), /^VFO A is in LSB, not DATA-U$/);
  assert.match(ui.splitObstacle({ ...asLeft, modeB: "2" }), /^VFO B is in USB, not DATA-U$/);
  assert.match(ui.splitObstacle({ ...asLeft, split: "0" }), /^Split is off$/);
  assert.match(ui.splitObstacle({ ...asLeft, rxVfo: "1" }), /^VFO B is selected$/);

  // ---- split: VFO B sits TX Hz - 1500 Hz from the dial, the audio is always at 1500 Hz
  assert.equal(exported.constants.TX_AUDIO_HZ, 1500);
  assert.equal(ui.txVfoBHz(1500, 14090000), 14090000);
  assert.equal(ui.txVfoBHz(1700, 14090000), 14090200);
  assert.equal(ui.txVfoBHz(200, 14090000), 14088700);
  assert.equal(ui.txVfoBHz(2900, 14090000), 14091400);
  assert.equal(ui.txVfoBHz(1700, 7078000) + exported.constants.TX_AUDIO_HZ, 7078000 + 1700, "tone 0 goes out at dial + TX Hz");
  assert.ok(Number.isNaN(ui.txVfoBHz(1700, NaN)), "no dial, no VFO B");

  // ---- log record
  state.dialHz = 7078000;
  assert.equal(ui.logContext().band, "40m", "the logged band follows the dial, not the band button");
  state.dialHz = 7299950;
  assert.equal(ui.logContext().band, "OUT OF BAND");
  state.dialHz = 14090000;
  assert.equal(ui.logComment("", "001", "012"), "SENT 001 RCVD 012");
  assert.equal(ui.logComment("nice signal", "", "1D EMA"), "nice signal · RCVD 1D EMA");
  assert.equal(ui.logComment("", "", ""), "");
  assert.ok(ui.logComment("x".repeat(200), "001", "012").length <= 120);
  assert.match(ui.explainLogError(new Error("frequency/mode cannot be mapped to QRZ ADIF")), /rebuild and flash the firmware/);
  assert.equal(ui.explainLogError(new Error("QRZ: invalid key")), "QRZ: invalid key");

  // ---- decode times: stream seconds map to wall-clock time, also across a pause
  state.workerRate = 48000;
  state.streamSamples = 0;
  state.streamEpochMs = NaN;
  const before = Date.now();
  ui.trackStreamClock(48000);
  const mapped = ui.streamTimeToDate(1).getTime();
  assert.ok(Math.abs(mapped - before) < 100, "one second into a one-second stream is now");

  // ---- settings survive a reload
  const again = loadConsole({ saved });
  assert.equal(again.ui.state.rxHz, 1500);
  assert.equal(again.ui.state.macroSet, "run");
  assert.equal(again.elements["jtty-serial"].value, "3");
  assert.equal(again.elements["jtty-my-call"].value, "SA7CHI");

  // ================= split A→B on a simulated radio =================
  const SETUP = (dial, vfoB) => [
    'vfo/split {"mode":"OFF"}', 'vfo/select {"vfo":"A"}',
    'mode {"mode":"DATA-U","vfo":"A"}', 'mode {"mode":"DATA-U","vfo":"B"}',
    `frequency {"frequency_hz":${dial},"vfo":"A"}`, `frequency {"frequency_hz":${vfoB},"vfo":"B"}`,
    'vfo/select {"vfo":"A"}', 'vfo/split {"mode":"A_TO_B"}',
  ];
  const SNAPSHOT = ["VS;", "ST;", "FA;", "FB;", "MD0;", "MD1;"];
  const inSplit = (radio, dial, vfoB) => assert.deepEqual(
    { vs: radio.vs, st: radio.st, fa: radio.fa, fb: radio.fb, md0: radio.md0, md1: radio.md1 },
    { vs: "0", st: "1", fa: dial, fb: vfoB, md0: "C", md1: "C" });

  {
    // ---- band button: modes first, then both VFOs, then split; verified on fresh CAT replies
    const { ui, elements, radio, clock, settle } = loadRadioConsole();
    const { state } = ui;
    ui.setRxHz(1700);                                   // locked: TX Hz 1700
    assert.deepEqual(radio.events, [], "nothing is sent to the radio before a band is chosen");
    assert.equal(elements["jtty-tx-vfo-b"].textContent, "--");
    await ui.selectBand("20m");
    assert.deepEqual(radio.setters().slice(0, 8), SETUP(14090000, 14090200));
    assert.deepEqual(radio.queries(), SNAPSHOT, "one look at the radio after the setup");
    assert.ok(radio.events.indexOf("CAT VS;") > radio.events.indexOf('vfo/split {"mode":"A_TO_B"}'), "verified after the setup");
    assert.ok(radio.setters().includes('filter {"width_code":19,"shift_hz":0,"manual_notch_enabled":false,"contour_enabled":false}'));
    inSplit(radio, 14090000, 14090200);
    assert.equal(state.splitReady, true);
    assert.equal(state.rxEnabled, true);
    assert.equal(elements["jtty-tx-vfo-b"].textContent, "14090.200");
    assert.equal(elements["jtty-radio-config-state"].textContent, "DATA-U split A→B · dial 14090.000 kHz · TX 1700 Hz → VFO B 14090.200 kHz");
    assert.deepEqual(ui.logContext(), { txFrequency: 14091700, rxFrequency: 14091700, band: "20m", mode: "JTTY", txPower: 20 });

    // ---- VFO B follows TX Hz once it rests; a drag sends one command, not one per step
    let mark = radio.events.length;
    state.txLock = false;
    for (const hz of [1710, 1800, 1950, 2100, 2200]) ui.setTxHz(hz, { save: false });
    assert.deepEqual(radio.events.slice(mark), [], "nothing while TX Hz is still moving");
    await settle();
    assert.deepEqual(radio.events.slice(mark), ["CAT FA;", 'frequency {"frequency_hz":14090700,"vfo":"B"}']);
    inSplit(radio, 14090000, 14090700);
    assert.equal(elements["jtty-tx-vfo-b"].textContent, "14090.700");
    assert.match(elements["jtty-radio-config-state"].textContent, /TX 2200 Hz → VFO B 14090\.700 kHz$/);
    // RX Hz alone does not concern the radio; with the lock on it takes TX Hz and VFO B along.
    mark = radio.events.length;
    ui.setRxHz(900);
    await settle();
    assert.deepEqual(radio.events.slice(mark), []);
    state.txLock = true;
    ui.setRxHz(300);
    await settle();
    assert.deepEqual(radio.setters(mark), ['frequency {"frequency_hz":14088800,"vfo":"B"}'], "below the dial when TX Hz is under 1500");
    // A TX Hz that is set again to what it is costs nothing.
    mark = radio.events.length;
    ui.setTxHz(300);
    await settle();
    assert.deepEqual(radio.events.slice(mark), []);

    // ---- the dial is turned on the radio: VFO B goes with it
    mark = radio.events.length;
    clock.advance(3000);                                 // the band button is a while ago
    radio.fa = 14091250;
    await ui.pollRadioState();
    await settle();
    assert.deepEqual(radio.setters(mark), ['frequency {"frequency_hz":14090050,"vfo":"B"}']);
    assert.equal(state.dialHz, 14091250);
    assert.deepEqual([ui.logContext().txFrequency, radio.fb + 1500], [14091550, 14091550], "what is logged is what is sent");

    // ---- Tune: the same setup on the typed dial, with the TX Hz of the moment
    mark = radio.events.length;
    await ui.tuneJttyDial(14095000);
    assert.deepEqual(radio.setters(mark).slice(0, 8), SETUP(14095000, 14093800));
    inSplit(radio, 14095000, 14093800);

    // ---- the state poll of the ESP32 lags behind: it must not drag VFO B back to the old dial
    radio.autoPoll = false;                              // the poll still shows 14095000 from now on
    mark = radio.events.length;
    await ui.selectBand("40m");
    inSplit(radio, 7078000, 7076800);
    const afterSetup = radio.events.length;
    await ui.pollRadioState();                           // stale: 14095000
    assert.equal(state.dialHz, 7078000, "a dial this page has just set is not overwritten by an old poll");
    assert.equal(elements["jtty-rx-dial"].textContent, "7078.000");
    await settle();
    assert.deepEqual(radio.events.slice(afterSetup), [], "and the radio is not bothered because of it");
    assert.deepEqual(radio.setters(mark).filter((event) => event.startsWith("frequency")),
      ['frequency {"frequency_hz":7078000,"vfo":"A"}', 'frequency {"frequency_hz":7076800,"vfo":"B"}']);
    // Once the poll has caught up it is believed again.
    radio.autoPoll = true;
    clock.advance(3000);
    radio.fa = 7078100;
    await ui.pollRadioState();
    await settle();
    inSplit(radio, 7078100, 7076900);

    // ---- two bands in a row: the second request waits for the first and wins
    mark = radio.events.length;
    const first = ui.selectBand("30m");
    const second = ui.selectBand("17m");
    assert.equal(state.configuring, true);
    assert.deepEqual(await Promise.all([first, second]), [undefined, undefined]);
    inSplit(radio, 18104000, 18102800);
    assert.equal(state.activeBand, "17m");
    assert.equal(state.configuring, false);
    assert.equal(radio.setters(mark).filter((event) => event === 'vfo/split {"mode":"A_TO_B"}').length, 1, "the overtaken request sends nothing");
  }

  {
    // ---- a setting lost on the way is seen and sent again; a radio that will not obey is reported
    const { ui, elements, radio } = loadRadioConsole();
    radio.dropFbSets = 1;
    await ui.selectBand("20m");
    assert.deepEqual(radio.setters().slice(0, 16), [...SETUP(14090000, 14090000), ...SETUP(14090000, 14090000)]);
    assert.deepEqual(radio.queries(), [...SNAPSHOT, ...SNAPSHOT]);
    inSplit(radio, 14090000, 14090000);
    assert.equal(ui.state.splitReady, true);

    radio.modeBStuck = true;
    radio.md1 = "1";
    await ui.selectBand("40m");
    assert.equal(ui.state.splitReady, false);
    assert.equal(elements["jtty-radio-config-state"].textContent, "Radio failed");
    assert.equal(elements.toast.textContent, "The radio did not take the JTTY setup: VFO B is in LSB, not DATA-U");
    assert.equal(elements["jtty-tx-vfo-b"].textContent, "--");
    // A transmission after a failed setup looks at the radio before it touches anything.
    ui.setTxHz(1800);
    let untouched = radio.events.length;
    assert.equal(await ui.keyRadio("CQ SA7CHI CQ"), false);
    assert.equal(elements.toast.textContent, "VFO B is in LSB, not DATA-U: select the JTTY band again");
    assert.deepEqual(radio.setters(untouched), []);
    radio.modeBStuck = false;

    radio.power = "OFF";
    const mark = radio.events.length;
    await ui.selectBand("20m");
    assert.equal(elements.toast.textContent, "Radio must be ON before selecting a JTTY band");
    assert.deepEqual(radio.events.slice(mark), [], "a radio that is off is left alone");
  }

  {
    // ---- transmitting: always the same audio, VFO B puts it on dial + TX Hz
    const { ui, elements, radio, clock, staged, keyed, qso, hooks, settle, toneZeroOf } = loadRadioConsole();
    const { state } = ui;
    assert.equal(await ui.keyRadio("CQ SA7CHI CQ"), false, "no band, no transmission");
    await ui.selectBand("20m");
    let mark = radio.events.length;
    assert.equal(await ui.keyRadio("CQ SA7CHI CQ"), true);
    assert.deepEqual(radio.events.slice(mark), SNAPSHOT.map((query) => `CAT ${query}`), "one look at the radio, nothing to change");
    assert.equal(keyed.length, 1);
    assert.equal(keyed[0].events, radio.events.length, "the radio was asked before it was keyed");
    assert.deepEqual(toneZeroOf(staged[0]), [["CQ SA7CHI CQ", 1500]]);
    assert.deepEqual(qso, ["CQ SA7CHI CQ"]);

    // TX Hz at the top of the waterfall, moved a moment before sending: VFO B is not there yet.
    state.txLock = false;
    ui.setTxHz(2900);
    mark = radio.events.length;
    assert.equal(await ui.keyRadio("SA7CHI K1ABC 599 012"), true);
    assert.deepEqual(radio.events.slice(mark), ['frequency {"frequency_hz":14091400,"vfo":"B"}', ...SNAPSHOT.map((query) => `CAT ${query}`)],
      "VFO B is sent on its way first, then one look at the radio");
    assert.deepEqual({ fa: keyed[1].fa, fb: keyed[1].fb, st: keyed[1].st, vs: keyed[1].vs }, { fa: 14090000, fb: 14091400, st: "1", vs: "0" });
    assert.deepEqual(toneZeroOf(staged[1]), [["SA7CHI K1ABC 599 012", 1500]], "the audio does not move with TX Hz");
    assert.equal(keyed[1].fb + 1500, ui.logContext().txFrequency);
    await settle();
    assert.deepEqual(radio.setters(mark).length, 1, "nothing left to follow after the transmission");

    // The lowest TX Hz.
    ui.setTxHz(200);
    await settle();
    assert.equal(await ui.keyRadio("K1ABC TU"), true);
    assert.equal(keyed[2].fb, 14088700);
    assert.deepEqual(toneZeroOf(staged[2]), [["K1ABC TU", 1500]]);

    // The dial was turned on the radio and the poll has not seen it yet.
    radio.fa = 14090500;
    assert.equal(await ui.keyRadio("K1ABC TU"), true);
    assert.deepEqual({ fa: keyed[3].fa, fb: keyed[3].fb }, { fa: 14090500, fb: 14089200 });
    assert.equal(state.dialHz, 14090500, "the dial of the log is the dial of the transmission");

    // VFO B was moved on the radio: it is put back, the rest is left alone.
    radio.fb = 14200000;
    mark = radio.events.length;
    assert.equal(await ui.keyRadio("K1ABC TU"), true);
    assert.deepEqual(radio.setters(mark), ['frequency {"frequency_hz":14089200,"vfo":"B"}']);
    assert.deepEqual(radio.queries(mark), [...SNAPSHOT, ...SNAPSHOT], "looked at again after VFO B was moved");
    assert.equal(keyed[4].fb, 14089200);

    // Within 5 Hz is where it should be (the tolerance of the FT8 console).
    radio.fb = 14089204;
    mark = radio.events.length;
    assert.equal(await ui.keyRadio("K1ABC TU"), true);
    assert.deepEqual(radio.setters(mark), []);
    await settle();
    assert.deepEqual(radio.setters(mark), ['frequency {"frequency_hz":14089200,"vfo":"B"}'], "and is put right afterwards");

    // ---- anything else that is off was changed elsewhere: reported, not undone, not keyed
    const refused = async (change, restore, message) => {
      change();
      const sets = radio.setters().length;
      const before = keyed.length;
      const uploads = staged.length;
      const lines = qso.length;
      assert.equal(await ui.keyRadio("K1ABC TU"), false, message);
      assert.equal(keyed.length, before, `${message}: not keyed`);
      assert.equal(radio.setters().length, sets, `${message}: nothing is changed on the radio`);
      assert.equal(qso.length, lines, `${message}: nothing appears as sent`);
      assert.equal(elements.toast.textContent, message);
      assert.equal(elements["jtty-tx-detail"].textContent, message);
      restore();
      return staged.length - uploads;
    };
    await refused(() => { radio.st = "0"; }, () => { radio.st = "1"; }, "Split is off: select the JTTY band again");
    assert.equal(state.splitReady, false);
    assert.equal(elements["jtty-radio-config-state"].textContent, "Split is off: select the JTTY band again");
    assert.equal(elements["jtty-tx-vfo-b"].textContent, "--");
    // While the setup is in doubt, moving TX Hz sends nothing.
    mark = radio.events.length;
    ui.setTxHz(1500);
    await settle();
    assert.deepEqual(radio.events.slice(mark), []);
    // A transmission that finds the radio in order again takes it from there.
    assert.equal(await ui.keyRadio("K1ABC TU"), true);
    assert.equal(state.splitReady, true);
    assert.equal(keyed[keyed.length - 1].fb, 14090500);
    // TX Hz moved and split switched off in the same moment: VFO B gets its
    // frequency, which is this page's own setting, and split stays as it is.
    ui.setTxHz(1600);
    radio.st = "0";
    mark = radio.events.length;
    assert.equal(await ui.keyRadio("K1ABC TU"), false);
    assert.deepEqual(radio.setters(mark), ['frequency {"frequency_hz":14090600,"vfo":"B"}']);
    assert.equal(radio.st, "0");
    radio.st = "1";
    ui.setTxHz(1500);
    assert.equal(await ui.keyRadio("K1ABC TU"), true);
    assert.equal(keyed[keyed.length - 1].fb, 14090500);
    await refused(() => { radio.md0 = "2"; }, () => { radio.md0 = "C"; }, "VFO A is in USB, not DATA-U: select the JTTY band again");
    await refused(() => { radio.md1 = "1"; }, () => { radio.md1 = "C"; }, "VFO B is in LSB, not DATA-U: select the JTTY band again");
    await refused(() => { radio.vs = "1"; }, () => { radio.vs = "0"; }, "VFO B is selected: select the JTTY band again");
    await refused(() => { radio.power = "OFF"; }, () => { radio.power = "ON"; }, "Radio is not on");
    await refused(() => { radio.silent = true; }, () => { radio.silent = false; }, "The radio did not answer VS; (ESP_ERR_TIMEOUT)");

    // A radio that does not take VFO B: two attempts, then no transmission.
    assert.equal(await ui.keyRadio("K1ABC TU"), true);
    ui.setTxHz(1000);
    radio.dropFbSets = 99;
    mark = radio.events.length;
    const before = keyed.length;
    assert.equal(await ui.keyRadio("K1ABC TU"), false);
    assert.equal(keyed.length, before);
    assert.deepEqual(radio.setters(mark), Array(2).fill('frequency {"frequency_hz":14090000,"vfo":"B"}'));
    assert.equal(elements.toast.textContent, "VFO B stays on 14090.500 kHz instead of 14090.000 kHz");
    radio.dropFbSets = 0;
    assert.equal(await ui.keyRadio("K1ABC TU"), true, "and goes on the air once VFO B obeys again");
    assert.equal(keyed[keyed.length - 1].fb, 14090000);

    // ---- the upload does not go on once the radio check has failed
    let gaveUp = null;
    hooks.upload = async (giveUp) => {
      for (let block = 0; block < 50 && !gaveUp; block += 1) {
        await new Promise((resolve) => setImmediate(resolve));
        gaveUp = giveUp();
      }
      if (gaveUp) throw gaveUp;
    };
    const uploads = await refused(() => { radio.st = "0"; }, () => { radio.st = "1"; }, "Split is off: select the JTTY band again");
    assert.ok(gaveUp instanceof Error && uploads === 0, "the upload was given up");
    hooks.upload = null;
    assert.equal(await ui.keyRadio("K1ABC TU"), true);

    // ---- a long upload: the radio is asked again when the first answer is no longer recent
    hooks.upload = async () => {
      await ui.state.radioQueue;                         // the check finishes while the audio goes up
      clock.advance(5000);                               // ... and the upload takes five more seconds
      radio.fb = 14123456;                               // in which VFO B is moved on the radio
    };
    mark = radio.events.length;
    assert.equal(await ui.keyRadio("K1ABC TU"), true);
    assert.deepEqual(radio.queries(mark), [...SNAPSHOT, ...SNAPSHOT, ...SNAPSHOT]);
    assert.equal(keyed[keyed.length - 1].fb, 14090000, "keyed on the transmit frequency all the same");
    // A short upload costs one look only.
    hooks.upload = async () => { await ui.state.radioQueue; clock.advance(1200); };
    mark = radio.events.length;
    assert.equal(await ui.keyRadio("K1ABC TU"), true);
    assert.deepEqual(radio.queries(mark), SNAPSHOT);
    hooks.upload = null;

    // ---- TX Hz moved during a transmission is for the next one: VFO B waits for the end
    let duringTx = null;
    ui.replace({
      playStagedDigitalPcm: async () => {
        keyed.push({ fb: radio.fb });
        ui.setTxHz(2000);
        await settle();
        duringTx = radio.fb;
        return { ok: true };
      },
    });
    assert.equal(await ui.keyRadio("K1ABC TU"), true);
    assert.equal(duringTx, 14090000, "VFO B is not touched while the radio transmits");
    await settle();
    assert.equal(radio.fb, 14091000, "it follows when the transmission is over");
    assert.equal(elements["jtty-tx-vfo-b"].textContent, "14091.000");
  }

  console.log(`JTTY console (${cached.length} page elements, frequencies, macros, transmit planning, logging, split A→B on a simulated radio): OK`);
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
