"use strict";

// Exercise the real page/recovery code with a radio whose CAT cache can lag
// behind its TX state. No radio, browser timers, or RF transmission is needed.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const source = fs.readFileSync(path.join(__dirname, "../frontend/ft8-page.js"), "utf8");
const noop = () => {};

async function fixture() {
  let now = 0;
  let sequence = 0;
  const timers = new Map();
  const elements = new Map();
  const events = new Map();
  const requests = [];
  const counters = { halt: 0, close: 0, audio: 0, worker: 0 };
  const setTimer = (fn, ms) => {
    const key = ++sequence;
    timers.set(key, { fn, at: now + ms });
    return key;
  };
  const element = (name) => {
    if (!elements.has(name)) elements.set(name, {
      value: "", textContent: "", checked: false, dataset: {},
      style: { setProperty: noop }, classList: { add: noop, remove: noop, toggle: noop },
      addEventListener: noop,
    });
    return elements.get(name);
  };
  const state = {
    radio_power: "ON", rx_vfo: "A", tx_vfo: "B", split_enabled: true,
    vfo_a_hz: 14074000, vfo_b_hz: 14074000,
    vfo_a_mode: "DATA-U", vfo_b_mode: "DATA-U", ptt_active: false, tx_state: "RX",
  };
  const radio = {
    connected: true, state_valid: true, power: "ON", active_vfo: "A",
    split_enabled: true, vfo_a_hz: 14074000, vfo_b_hz: 14074000,
    vfo_a_mode: "DATA-U", vfo_b_mode: "DATA-U",
  };
  const diagnostics = { tx: { running: false, active: false }, tune: { running: false } };
  let handler = null;
  const context = {
    console, URL, Headers, AbortController, performance: { now: () => now },
    setTimeout: setTimer, clearTimeout: (key) => timers.delete(key),
    setInterval: () => 0, clearInterval: noop,
    localStorage: { getItem: () => null, setItem: noop },
    WebSocket: class { static OPEN = 1; static CLOSING = 2; },
    document: {
      hidden: false, getElementById: element, querySelectorAll: () => [], querySelector: () => null,
      addEventListener: (type, fn) => events.set(type, fn),
    },
    window: {
      location: { hostname: "test.invalid", origin: "http://test.invalid" },
      setTimeout: setTimer, clearTimeout: (key) => timers.delete(key),
      addEventListener: (type, fn) => events.set(type, fn),
      FT710_FT8: {
        init: noop, setControlSender: noop, setTxSlotParity: noop, setAudioReady: noop,
        enableDecode: noop, preloadEncoder: noop, getTxPlan: () => ({ message: "CQ TEST AA00" }),
        recoverFromSuspension: async () => { counters.worker++; },
      },
    },
    fetch: async (url, options) => {
      const request = { url, method: options.method, body: options.body ? JSON.parse(options.body) : null };
      requests.push(request);
      const custom = handler && await handler(request);
      if (custom) return { ok: custom.status < 400, status: custom.status, json: async () => custom.payload };
      if (options.method === "POST" && (url.startsWith("/api/v1/radio/") || url === "/api/v1/cat") &&
          (diagnostics.tx.running || diagnostics.tune.running)) {
        return { ok: false, status: 409, json: async () => ({ detail: "radio controls are locked during FT8 TX/Tune" }) };
      }
      let payload;
      if (url === "/api/v1/state") payload = { ...state };
      else if (url === "/api/v1/ft8/status") payload = { ft8: JSON.parse(JSON.stringify(diagnostics)) };
      else if (url === "/api/v1/cat") {
        assert.equal(request.body.expect_reply, true, "recovery may only query raw CAT");
        const replies = {
          "VS;": `VS${radio.active_vfo === "A" ? 0 : 1};`,
          "ST;": `ST${radio.split_enabled ? 1 : 0};`,
          "FA;": `FA${String(radio.vfo_a_hz).padStart(9, "0")};`,
          "FB;": `FB${String(radio.vfo_b_hz).padStart(9, "0")};`,
          "MD0;": `MD0${radio.vfo_a_mode === "DATA-U" ? "C" : "2"};`,
          "MD1;": `MD1${radio.vfo_b_mode === "DATA-U" ? "C" : "2"};`,
        };
        assert.ok(replies[request.body.command], "unexpected raw CAT command");
        payload = { ok: true, response: replies[request.body.command] };
      }
      else if (options.method === "POST") {
        const body = request.body;
        if (url.endsWith("/frequency")) radio[`vfo_${body.vfo.toLowerCase()}_hz`] = state[`vfo_${body.vfo.toLowerCase()}_hz`] = body.frequency_hz;
        if (url.endsWith("/mode")) radio[`vfo_${body.vfo.toLowerCase()}_mode`] = state[`vfo_${body.vfo.toLowerCase()}_mode`] = body.mode;
        if (url.endsWith("/select")) radio.active_vfo = state.rx_vfo = body.vfo;
        if (url.endsWith("/split")) {
          radio.split_enabled = state.split_enabled = body.mode !== "OFF";
          state.tx_vfo = state.split_enabled ? "B" : "A";
        }
        payload = { ok: true };
      } else throw new Error(`Unexpected request: ${url}`);
      return { ok: true, status: 200, json: async () => payload };
    },
  };
  vm.runInNewContext(source, context);
  const page = context.window.FT710_FT8_PAGE;
  // Drive only timers needed by the operation under test; pending retries stay
  // queued when it completes, as they would in a visible browser window.
  async function run(promise) {
    let done = false;
    let result;
    let error;
    promise.then((value) => { done = true; result = value; }, (e) => { done = true; error = e; });
    for (let step = 0; !done && step < 100; step++) {
      for (let i = 0; i < 100; i++) await Promise.resolve();
      if (done) break;
      const next = [...timers].sort((a, b) => a[1].at - b[1].at)[0];
      assert.ok(next, "operation stalled without a timer");
      timers.delete(next[0]);
      now = next[1].at;
      next[1].fn();
    }
    assert.ok(done, "operation did not complete");
    if (error) throw error;
    return result;
  }
  await run(page.statePollPromise);
  page.activeBand = "20m";
  page.dialHz = 14074000;
  page.txDfHz = 1500;
  page.audioReady = true;
  page.waitForFreshAudio = async () => true;
  page.ensureAudio = async () => { counters.audio++; };
  page.haltAutoTx = async () => { counters.halt++; };
  page.closeAudio = () => { counters.close++; };
  requests.length = 0;
  return {
    page, state, radio, diagnostics, requests, counters, events, run, context,
    handle: (fn) => { handler = fn; },
    writes: () => requests.filter((request) => request.method === "POST" && request.url !== "/api/v1/cat"),
    toast: () => element("toast").textContent,
  };
}

(async () => {
  // An ordinary focus change with matching state preserves the QSO and audio.
  {
    const f = await fixture();
    f.page.autoTxEnabled = true;
    assert.equal(await f.run(f.page.recoverFromSuspension()), true);
    assert.equal(f.writes().length, 0);
    assert.ok(!f.requests.some(({ url }) => url === "/api/v1/cat"));
    assert.equal(f.counters.halt + f.counters.close, 0);
    assert.equal(f.page.autoTxEnabled, true);
  }

  // Focus during TX used to trigger split OFF against a frozen/stale cache.
  // Also cover armed-but-not-keyed TX and Tune, both locked by the ESP32.
  for (const operation of ["active", "armed", "tune"]) {
    const f = await fixture();
    f.page.autoTxEnabled = operation !== "tune";
    f.state.vfo_b_hz = 14073500;
    const backend = operation === "tune" ? f.diagnostics.tune : f.diagnostics.tx;
    backend.running = true;
    backend.active = operation !== "armed";
    f.events.get("blur")();
    f.events.get("focus")();
    assert.equal(await f.run(f.page.resumeRecoveryPromise), false);
    assert.equal(f.writes().length, 0);
    assert.equal(f.counters.halt + f.counters.close, 0);
    assert.equal(f.page.autoTxEnabled, operation !== "tune");
    assert.equal(f.toast(), "");
    assert.ok(f.page.resumeRetryTimer);

    // Once RX resumes, the stale cache must not trigger reconfiguration when
    // actual CAT replies already report the selected configuration.
    backend.running = backend.active = false;
    let reads = 0;
    f.handle(({ url }) => {
      if (url === "/api/v1/cat") reads++;
    });
    assert.equal(await f.run(f.page.recoverFromSuspension()), true);
    assert.equal(reads, 6);
    assert.equal(f.writes().length, 0);
    assert.equal(f.page.suspensionRecoveryRequired, false);
    assert.equal(f.page.resumeRetryTimer, null);
  }

  // A stable wrong band is still repaired, but only after fresh CAT replies.
  {
    const f = await fixture();
    f.state.vfo_a_hz = f.radio.vfo_a_hz = 7074000;
    let reads = 0;
    f.handle(({ url, method }) => {
      if (url === "/api/v1/cat") reads++;
      else if (method === "POST") assert.ok(reads >= 6, "setter preceded fresh CAT queries");
    });
    assert.equal(await f.run(f.page.recoverFromSuspension()), true);
    assert.equal(f.state.vfo_a_hz, 14074000);
    assert.ok(f.writes().some(({ url }) => url.endsWith("/frequency")));
  }

  // A malformed CAT reply is not evidence that the VFO needs reconfiguration.
  {
    const f = await fixture();
    f.state.vfo_b_hz -= 500;
    f.handle(({ url }) => url === "/api/v1/cat" ? { status: 200, payload: { response: "?;" } } : null);
    assert.equal(await f.run(f.page.recoverFromSuspension()), false);
    assert.equal(f.writes().length, 0);
    assert.match(f.toast(), /Invalid CAT reply/);
  }

  // A late backend lock also applies to raw queries; a CAT timeout keeps its
  // original detail and never causes an attempted repair based on missing data.
  for (const status of [409, 502]) {
    const f = await fixture();
    f.state.vfo_b_hz -= 500;
    const detail = status === 409 ? "raw CAT is locked during FT8 TX/Tune" : "ESP_ERR_TIMEOUT";
    f.handle(({ url }) => url === "/api/v1/cat" ? { status, payload: { detail } } : null);
    assert.equal(await f.run(f.page.recoverFromSuspension()), false);
    assert.equal(f.writes().length, 0);
    assert.equal(f.toast(), status === 409 ? "" : `FT8 resume recovery failed: ${detail}`);
  }

  // A lost audio transport still takes the existing stop/reconnect path.
  {
    const f = await fixture();
    f.page.autoTxEnabled = true;
    f.page.waitForFreshAudio = async () => false;
    assert.equal(await f.run(f.page.recoverFromSuspension()), true);
    assert.equal(f.counters.halt, 1);
    assert.equal(f.counters.close, 1);
    assert.equal(f.counters.audio, 1);
  }

  // Wait for a cursor setter already in flight before capturing the target.
  {
    const f = await fixture();
    f.page.txVfoApplyPromise = new Promise((resolve) => f.context.setTimeout(() => {
      f.page.txDfHz = 2000;
      f.state.vfo_b_hz = f.radio.vfo_b_hz = 14074500;
      resolve(true);
    }, 50));
    assert.equal(await f.run(f.page.recoverFromSuspension()), true);
    assert.equal(f.writes().length, 0);
    assert.equal(f.toast(), "");
  }

  // Failure to read TX status cannot be treated as permission to configure.
  {
    const f = await fixture();
    f.handle(({ url }) => url === "/api/v1/ft8/status" ? { status: 503, payload: { detail: "offline" } } : null);
    assert.equal(await f.run(f.page.recoverFromSuspension()), false);
    assert.equal(f.writes().length, 0);
    assert.match(f.toast(), /TX\/Tune status is unavailable/);
  }

  // Keep actual CAT failure details; another client's late TX lock is deferred.
  for (const status of [502, 409]) {
    const f = await fixture();
    f.state.vfo_b_hz = f.radio.vfo_b_hz = 14073500;
    const detail = status === 502 ? "ESP_ERR_TIMEOUT" : "radio reconfiguration is locked during FT8 TX/Tune";
    f.handle(({ url, method }) => {
      if (method === "POST" && url !== "/api/v1/cat") return { status, payload: { detail } };
    });
    assert.equal(await f.run(f.page.recoverFromSuspension()), false);
    assert.equal(f.page.configuring, false);
    assert.equal(f.toast(), status === 502 ? `FT8 resume recovery failed: ${detail}` : "");
  }

  // A newer cursor selection invalidates the old recovery target harmlessly.
  {
    const f = await fixture();
    f.state.vfo_b_hz -= 500;
    f.handle(({ url }) => {
      if (url === "/api/v1/cat") f.page.txDfHz = 2000;
    });
    assert.equal(await f.run(f.page.recoverFromSuspension()), false);
    assert.equal(f.writes().length, 0);
    assert.equal(f.toast(), "");
  }

  // No new scheduler/arm operation may start during a deferred recovery.
  {
    const f = await fixture();
    f.page.autoTxEnabled = true;
    f.page.scheduleResumeRetry();
    await f.page.autoTxSchedulerTick();
    await f.page.runAutoTxSlot(1, "CQ TEST AA00", 1);
    assert.equal(f.requests.length, 0);
  }

  // An already-running arm preparation must recheck after its async work.
  {
    const f = await fixture();
    const message = "CQ TEST AA00";
    f.page.autoTxEnabled = true;
    f.page.socket = { readyState: 1 };
    f.page.txPlanStillCurrent = () => true;
    f.page.prepareAutoTxWaveform = async () => true;
    f.page.verifyAutoTxWaveformStaged = async () => true;
    f.page.stagedWaveformId = 1;
    f.page.stagedWaveformMessage = message;
    f.page.stagedWaveformRevision = f.page.txPlanRevision;
    f.handle(({ url }) => {
      if (url === "/api/v1/state") f.page.scheduleResumeRetry();
    });
    await f.run(f.page.runAutoTxSlot(1, message, 1));
    assert.equal(f.writes().length, 0);
    assert.equal(f.page.autoTxEnabled, true);
  }

  console.log("FT8 resume radio recovery: OK (TX/Tune, stale CAT, repair, errors, and arm races)");
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
