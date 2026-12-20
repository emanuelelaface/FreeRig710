"use strict";

// JTTY console: static contract of the page files and the operating logic of
// frontend/jtty-page.js (frequencies, macros, transmit planning, logging) in
// an isolated context with a minimal document. Radio and audio are not
// involved: the transmit and log calls are replaced by recorders.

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

function loadConsole({ saved = new Map(), call = "SA7CHI", grid = "JO65" } = {}) {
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
  };
  const context = vm.createContext({
    window,
    document: { getElementById: (id) => elements[id] || null, querySelectorAll: () => [], activeElement: null },
    localStorage: {
      getItem: (key) => saved.get(key) ?? null,
      setItem: (key, value) => saved.set(key, String(value)),
      removeItem: (key) => saved.delete(key),
    },
    URL, Headers: class {}, console, Date, Math, JSON, Number, String, Object, Array, Map, Set, Promise,
    setTimeout() { return 0; }, clearTimeout() {}, setInterval() { return 0; },
  });
  // Expose private functions only inside this isolated test context.
  vm.runInContext(source.replace("  const exported = Object.freeze({", `
    window.testJtty = {
      state, elements, cacheElements, loadSettings, saveSettings, applySharedStationSettings,
      setRxHz, setTxHz, macroContext, outgoingText, planForText, runMacro, selectMacroSet,
      toneZeroFromWaterfallEvent, logComment, logContext, explainLogError, bandFromFrequency,
      radioNotReadyForTx,
      streamTimeToDate, trackStreamClock,
      replace(hooks) {
        if (hooks.transmitJtty) transmitJtty = hooks.transmitJtty;
        if (hooks.submitLog) submitLog = hooks.submitLog;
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
  assert.deepEqual([state.rxHz, state.txHz], [2900, 2800], "TX stays clear of the filter edge");
  state.txLock = false;
  ui.setRxHz(1000);
  assert.deepEqual([state.rxHz, state.txHz], [1000, 2800], "unlocked TX stays put");
  ui.setTxHz(1700);
  assert.equal(state.txHz, 1700);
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
  state.radio = null;
  assert.match(ui.radioNotReadyForTx(), /unknown/);
  state.radio = { radio_power: "ON", mode: "DATA-U", split_enabled: false, active_vfo: "A" };
  assert.equal(ui.radioNotReadyForTx(), "");
  assert.match((state.radio.mode = "LSB", ui.radioNotReadyForTx()), /LSB, not DATA-U/);
  state.radio.mode = "DATA-U";
  assert.match((state.radio.split_enabled = true, ui.radioNotReadyForTx()), /Split/);
  state.radio.split_enabled = false;
  assert.match((state.radio.active_vfo = "B", ui.radioNotReadyForTx()), /VFO B/);
  state.radio.active_vfo = "A";
  assert.match((state.radio.radio_power = "OFF", ui.radioNotReadyForTx()), /not on/);
  state.radio = null;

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

  console.log(`JTTY console (${cached.length} page elements, frequencies, macros, transmit planning, logging): OK`);
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
