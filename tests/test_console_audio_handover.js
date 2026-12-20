"use strict";

// RTTY, JS8 and JTTY consoles: two regressions in how they talk to the ESP32.
//
// 1. Log status reload loop. FreeRig710Settings.set() always announces
//    "freerig710-settings-changed" and the consoles reload the log status on
//    that announcement. Storing the callsign and grid the ESP32 reports on
//    every load therefore made the page request /api/v1/log/status again and
//    again without a pause (about 150 requests per second against a local
//    test backend).
//
// 2. Audio hand-over. A console that takes the radio audio over from another
//    tab must not open its audio WebSocket right after claiming it: firmware
//    without the hand-over fix reboots when the new socket arrives within
//    about 100 ms of the old one closing. The consoles wait until the ESP32
//    reports the audio socket free, then a guard time.
//
// The functions are cut out of the page scripts and run here with a fake
// clock, a fake backend and the real frontend/settings.js.

const assert = require("assert");
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const frontend = path.join(__dirname, "..", "frontend");
const read = (name) => fs.readFileSync(path.join(frontend, name), "utf8");
const settingsSource = read("settings.js");

const PAGES = [
  { script: "rtty-page.js", html: "rtty.html" },
  { script: "js8-page.js", html: "js8.html" },
  { script: "jtty-page.js", html: "jtty.html" },
];

// Text of `function name(...) { ... }` (with a leading `async` if present).
function functionSource(source, name) {
  const match = new RegExp(`^[ \\t]*(?:async )?function ${name}\\(`, "m").exec(source);
  assert.ok(match, `${name}() not found`);
  let i = source.indexOf("{", source.indexOf(")", match.index));
  let depth = 0;
  for (; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === '"' || ch === "'" || ch === "`") {
      const quote = ch;
      for (i += 1; source[i] !== quote; i += 1) if (source[i] === "\\") i += 1;
    } else if (source.startsWith("//", i)) {
      i = source.indexOf("\n", i);
    } else if (ch === "{") {
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return source.slice(match.index, i + 1);
    }
  }
  throw new Error(`${name}() is not closed`);
}

function constant(source, name) {
  const match = new RegExp(`^[ \\t]*const ${name} = (\\d+);`, "m").exec(source);
  assert.ok(match, `${name} not found`);
  return Number(match[1]);
}

// ---- 1. log status reload loop ---------------------------------------------

function settingsSandbox({ stored = {}, brokenStorage = false } = {}) {
  const storage = new Map(Object.entries(stored));
  const listeners = [];
  const window = {
    addEventListener: (type, fn) => listeners.push([type, fn]),
    dispatchEvent: (event) => { for (const [type, fn] of listeners) if (type === event.type) fn(event); return true; },
  };
  const localStorage = {
    getItem: (key) => (storage.has(key) ? storage.get(key) : null),
    setItem: (key, value) => { if (brokenStorage) throw new Error("storage disabled"); storage.set(key, String(value)); },
    removeItem: (key) => { if (brokenStorage) throw new Error("storage disabled"); storage.delete(key); },
  };
  class CustomEvent { constructor(type, init = {}) { this.type = type; this.detail = init.detail; } }
  const sandbox = { window, localStorage, CustomEvent, JSON, Object, String, Number };
  vm.createContext(sandbox);
  vm.runInContext(settingsSource, sandbox, { filename: "settings.js" });
  return { sandbox, window, storage };
}

// Runs the page's own storeStationIdentity() the way the page does: every
// "settings changed" announcement reloads the status, which reports the same
// identity again. Returns how many announcements that produced.
function announcements(pageSource, identity, options = {}, later = null) {
  const { sandbox, window, storage } = settingsSandbox(options);
  vm.runInContext(`let lastStoredIdentity = "";\n${functionSource(pageSource, "storeStationIdentity")}`, sandbox);
  let reported = identity;
  let count = 0;
  window.addEventListener("freerig710-settings-changed", () => {
    count += 1;
    assert.ok(count < 50, "the page keeps reloading the log status");
    sandbox.storeStationIdentity(reported.call, reported.grid);
  });
  sandbox.storeStationIdentity(reported.call, reported.grid);
  const first = count;
  if (later) {
    reported = later;
    sandbox.storeStationIdentity(reported.call, reported.grid);
  }
  return { first, total: count, storage, settings: window.FreeRig710Settings.get() };
}

for (const page of PAGES) {
  const source = read(page.script);
  const label = page.script;

  assert.ok(!/if \(call\) update\.call = call;/.test(source), `${label}: identity is stored unconditionally`);
  assert.ok(/storeStationIdentity\(call, grid\);/.test(source), `${label}: the status loader stores the identity through the guard`);
  assert.ok(source.includes('window.addEventListener("freerig710-settings-changed"'), `${label}: settings listener`);

  // First visit: nothing stored yet. One write, one announcement, then quiet.
  let run = announcements(source, { call: "SA7CHI", grid: "JO65" });
  assert.equal(run.total, 1, `${label}: first identity is announced once`);
  assert.equal(run.settings.call, "SA7CHI");
  assert.equal(run.settings.grid, "JO65");

  // Normal case: the browser already has the same identity. Nothing to announce.
  run = announcements(source, { call: "SA7CHI", grid: "JO65" },
    { stored: { "freerig710-settings-call": "SA7CHI", "freerig710-settings-grid": "JO65" } });
  assert.equal(run.total, 0, `${label}: an unchanged identity is not written again`);

  // The identity changed on the ESP32: announced once more, then quiet again.
  run = announcements(source, { call: "SA7CHI", grid: "JO65" }, {}, { call: "SA7CHI", grid: "JO75" });
  assert.equal(run.total - run.first, 1, `${label}: a new grid is announced once`);
  assert.equal(run.settings.grid, "JO75");

  // The shared settings normalise what they store ("-" is dropped from calls,
  // locator letters outside A-R too): the comparison must use the same form.
  run = announcements(source, { call: "SA7CHI-1", grid: "JO65TX" });
  assert.ok(run.total <= 1, `${label}: values that are stored in another form do not loop`);

  // A browser that cannot store anything must not turn this into a loop either.
  run = announcements(source, { call: "SA7CHI", grid: "JO65" }, { brokenStorage: true });
  assert.ok(run.total <= 1, `${label}: no loop when localStorage is unavailable`);

  // An ESP32 without a station callsign leaves the browser settings alone.
  run = announcements(source, { call: "", grid: "" }, { stored: { "freerig710-settings-call": "SA7CHI" } });
  assert.equal(run.total, 0);
  assert.equal(run.settings.call, "SA7CHI");
}

// ---- 2. audio hand-over ----------------------------------------------------

// Runs the page's waitForAudioRelease() against a scripted backend. Time only
// moves when the function sleeps or waits for a reply.
async function handover(pageSource, replies, latencyMs = 20) {
  let clock = 1_000_000;
  const calls = [];
  const sandbox = {
    AUDIO_RELEASE_TIMEOUT_MS: constant(pageSource, "AUDIO_RELEASE_TIMEOUT_MS"),
    AUDIO_RELEASE_POLL_MS: constant(pageSource, "AUDIO_RELEASE_POLL_MS"),
    AUDIO_RELEASE_GUARD_MS: constant(pageSource, "AUDIO_RELEASE_GUARD_MS"),
    Date: { now: () => clock },
    AbortController,
    setTimeout: () => 1,
    clearTimeout: () => {},
    sleep: async (ms) => { clock += ms; },
    api: async (pathname, options) => {
      assert.equal(pathname, "/api/v1/ft8/status");
      assert.ok(options?.signal, "the status request can be aborted");
      clock += latencyMs;
      const reply = replies.length > 1 ? replies.shift() : replies[0];
      calls.push(clock);
      if (reply instanceof Error) throw reply;
      return reply;
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(functionSource(pageSource, "waitForAudioRelease"), sandbox);
  const started = clock;
  await sandbox.waitForAudioRelease();
  return { elapsed: clock - started, polls: calls.length, afterLastPoll: calls.length ? clock - calls[calls.length - 1] : null };
}

const busy = { ok: true, ft8: { audio_ws_connected: true } };
const free = { ok: true, ft8: { audio_ws_connected: false } };

(async () => {
  for (const page of PAGES) {
    const source = read(page.script);
    const label = page.script;
    const timeout = constant(source, "AUDIO_RELEASE_TIMEOUT_MS");
    const poll = constant(source, "AUDIO_RELEASE_POLL_MS");
    const guard = constant(source, "AUDIO_RELEASE_GUARD_MS");
    // The unfixed firmware needs 100 ms after the old socket closed; FT8 uses 120 ms.
    assert.ok(guard >= 200, `${label}: guard time`);
    assert.ok(timeout >= 1000 && timeout <= 3000, `${label}: release timeout`);

    // Order inside ensureAudio(): claim, wait for the release, then connect.
    const ensure = functionSource(source, "ensureAudio");
    const claim = ensure.indexOf("claimAudioChannel();");
    const wait = ensure.indexOf("await waitForAudioRelease();");
    const connect = ensure.indexOf('new WebSocket(websocketUrl("/api/v1/audio/ws"))');
    assert.ok(claim >= 0 && wait > claim && connect > wait, `${label}: claim, wait for the release, connect`);
    assert.equal(ensure.split("new WebSocket(").length, 2, `${label}: one place opens the audio socket`);
    // The tab that loses the audio still lets go at once.
    assert.match(functionSource(source, "initAudioOwnerChannel"), /event\.data\.type === "claim"[\s\S]*closeAudio\(false\)/);

    // Nobody holds the audio: one look, then the guard time.
    let run = await handover(source, [free]);
    assert.equal(run.polls, 1, `${label}: one status request when the audio is free`);
    assert.equal(run.afterLastPoll, guard);

    // The other tab needs a moment to let go: keep looking, then the guard time.
    run = await handover(source, [busy, busy, free]);
    assert.equal(run.polls, 3, `${label}: polls until the audio is free`);
    assert.equal(run.afterLastPoll, guard, `${label}: guard time counts from the moment the socket was seen free`);
    assert.ok(run.elapsed >= 2 * poll + guard);

    // Another browser holds the audio and never lets go: take over after the timeout.
    run = await handover(source, [busy]);
    assert.ok(run.elapsed >= timeout + guard && run.elapsed <= timeout + guard + poll + 20, `${label}: bounded wait (${run.elapsed} ms)`);
    assert.ok(run.polls >= 5);

    // The status cannot be read: fall back to the guard time alone.
    run = await handover(source, [new Error("network")]);
    assert.equal(run.polls, 1);
    assert.equal(run.afterLastPoll, guard, `${label}: guard time without a status`);

    // A reply without the field (other firmware) counts as free.
    run = await handover(source, [{ ok: true }]);
    assert.equal(run.polls, 1);
    assert.equal(run.afterLastPoll, guard);

    // The page is delivered with a new cache key.
    const html = read(page.html);
    const versioned = new RegExp(`${page.script.replace(".", "\\.")}\\?v=[\\w.-]+`).exec(html);
    assert.ok(versioned, `${page.html} loads ${page.script} with a version`);
  }
  console.log(`Console log-status loop and audio hand-over (${PAGES.length} pages): OK`);
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
