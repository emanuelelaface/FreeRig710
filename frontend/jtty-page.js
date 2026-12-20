"use strict";

// FreeRig710 JTTY operating console.
//
// JTTY is the keyboard-to-keyboard mode introduced by WSJT-X 3.2: frames of
// 1.888 s, 4-GFSK at 31.25 baud, about 127 Hz wide, no timed T/R sequences.
// The browser decodes the FT-710 USB receive audio in a Worker (jtty-rx.js)
// and synthesizes transmit audio (jtty-codec.js); the ESP32 stages that PCM
// and owns PTT through the guarded staged digital TX path, as for RTTY.
//
// The radio works in split, as for FT8 and JS8: VFO A receives on the dial,
// every transmission is the same audio (lowest tone at TX_AUDIO_HZ) and VFO B
// carries the rest, so that the lowest tone is sent at dial + TX Hz.
(() => {
  const codec = (typeof window !== "undefined" && window.FT710_JTTY_CODEC)
    || (typeof globalThis !== "undefined" ? globalThis.FT710_JTTY_CODEC : null);
  if (!codec) throw new Error("jtty-page.js needs jtty-codec.js loaded first");

  const ASSET_VERSION = "1.0-jtty4";
  const SAMPLE_RATE = 48000;
  const DF_LOW = 200;
  const DF_HIGH = 3000;
  const DEFAULT_AUDIO_HZ = 1500;              // WSJT-X default Rx/Tx audio frequency (tone 0)
  const RX_HZ_MIN = 200;
  const RX_HZ_MAX = 2900;
  const TX_HZ_MIN = RX_HZ_MIN;                // split: TX Hz is an offset of VFO B, not an audio
  const TX_HZ_MAX = RX_HZ_MAX;                // frequency, and may be anywhere RX Hz may be
  // Tone 0 of every transmitted waveform. From 1500 Hz up the audio harmonics
  // of the tones start at 3 kHz, at the edge of the transmit filter or beyond
  // it (why WSJT-X keeps its split audio between 1500 and 2000 Hz), and the
  // TX level found once holds for any TX Hz.
  const TX_AUDIO_HZ = 1500;
  const VFO_MATCH_HZ = 5;                     // a VFO is where it should be within this, as for FT8
  const TX_VFO_SETTLE_MS = 250;               // TX Hz must rest this long before VFO B follows
  const SPLIT_CHECK_MAX_AGE_MS = 2000;        // a radio check older than this is repeated before keying
  const POLLED_DIAL_HOLD_MS = 2500;           // /api/v1/state lags behind a dial this page has just set
  const SIGNAL_SPAN_HZ = 3 * codec.TONE_SPACING_HZ;   // tone 0 to tone 3
  const SIGNAL_WIDTH_HZ = 125;                // nominal half-power bandwidth
  const DEFAULT_TOLERANCE_HZ = 20;
  const DEFAULT_TX_LEVEL_DBFS = -28;
  const JTTY_RADIO_MODE = "DATA-U";
  const JTTY_FILTER_WIDTH_CODE = 19;          // same wide data filter as the FT8/JS8 consoles
  const MAX_STAGED_BYTES = 12 * 1024 * 1024;
  const MAX_TX_FRAMES = 64;                   // 121 s, inside the ESP32 staged-TX lease
  const TX_PAD_MS = 40;
  const AUDIO_OWNER_CHANNEL = "freerig710-audio-owner-v1";
  const OWNER_ID = `jtty-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const LOG_STATUS_REFRESH_MIN_MS = 2000;
  const AUDIO_RELEASE_TIMEOUT_MS = 1500;
  const AUDIO_RELEASE_POLL_MS = 100;
  const AUDIO_RELEASE_GUARD_MS = 250;
  const RX_WF_RATE = 12000;
  const WATERFALL_FFT_SIZE = 1024;
  const MAX_ACTIVITY_ROWS = 400;
  const MAX_QSO_LINES = 200;
  const CALL_LABEL_SECONDS = 60;
  const STORAGE_PREFIX = "freerig710-jtty-";

  // Dial frequencies (USB) suggested by WSJT-X 3.3.0 betas. They are still
  // provisional upstream; use the Dial field to follow the activity.
  const JTTY_BANDS = Object.freeze([
    { label: "160m", hz: 1839000 },
    { label: "80m", hz: 3572000 },
    { label: "40m", hz: 7078000 },
    { label: "30m", hz: 10140000 },
    { label: "20m", hz: 14090000 },
    { label: "17m", hz: 18104000 },
    { label: "15m", hz: 21090000 },
    { label: "12m", hz: 24920000 },
    { label: "10m", hz: 28090000 },
    { label: "6m", hz: 50160000 },
  ]);

  // Built-in macro sets (Run, S&P, Chat), F1 to F8 each: from the codec.
  const DEFAULT_MACRO_SETS = codec.MACRO_SETS;
  const MACRO_SET_NAMES = Object.freeze({ run: "Run", sp: "S&P", chat: "Chat" });

  const clamp = (value, low, high) => Math.max(low, Math.min(high, value));
  const byId = (id) => (typeof document === "undefined" ? null : document.getElementById(id));
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));

  function normalizeBackend(value) {
    let raw = String(value || "").trim();
    if (!raw) return "";
    if (!/^https?:\/\//i.test(raw)) raw = `http://${raw}`;
    try {
      const url = new URL(raw);
      if (!/^https?:$/.test(url.protocol)) return "";
      return `${url.protocol}//${url.host}`;
    } catch {
      return "";
    }
  }

  const LOCAL_GUI_HOSTS = new Set(["localhost", "127.0.0.1", "::1"]);
  const isLocalGui = typeof window !== "undefined" && LOCAL_GUI_HOSTS.has(window.location?.hostname || "");
  let savedBackend = "";
  try {
    savedBackend = window.FreeRig710Settings?.get?.().backend || localStorage.getItem("freerig710-backend") || "";
  } catch {
    savedBackend = "";
  }
  const explicitBackend = normalizeBackend(typeof window !== "undefined" ? window.FREERIG710_BACKEND || "" : "");
  const defaultBackend = normalizeBackend(typeof window !== "undefined" ? window.FT710_CONFIG?.localDefaultBackend || "http://ft710.local" : "");
  const API_BASE = explicitBackend || (isLocalGui ? normalizeBackend(savedBackend) || defaultBackend : "");

  function apiUrl(path) {
    const clean = String(path || "").startsWith("/") ? String(path || "") : `/${path || ""}`;
    return `${API_BASE}${clean}`;
  }

  function websocketUrl(path) {
    const url = new URL(apiUrl(path), API_BASE || window.location.origin);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    return url.toString();
  }

  async function api(path, options = {}) {
    const method = String(options.method || "GET").toUpperCase();
    const headers = new Headers(options.headers || {});
    if (options.body != null && !headers.has("Content-Type")) {
      headers.set("Content-Type", "text/plain;charset=UTF-8");
    }
    const response = await fetch(apiUrl(path), {
      ...options,
      method,
      headers,
      cache: method === "GET" ? "no-store" : options.cache,
    });
    if (!response.ok) {
      let detail = "";
      try {
        const payload = await response.json();
        detail = payload?.detail || payload?.error || "";
      } catch {
        detail = await response.text().catch(() => "");
      }
      throw new Error(detail || `${response.status} ${response.statusText}`);
    }
    if (response.status === 204) return null;
    const type = response.headers.get("content-type") || "";
    return type.includes("application/json") ? response.json() : response.text();
  }

  function post(path, body = {}) {
    return api(path, { method: "POST", body: JSON.stringify(body) });
  }

  function formatUtc(date = new Date()) {
    return date.toISOString().slice(11, 19);
  }

  function formatFrequencyDigits(hz) {
    if (!Number.isFinite(Number(hz))) return "--.---.---";
    return String(Math.round(Number(hz))).replace(/\B(?=(\d{3})+(?!\d))/g, ".");
  }

  function formatKHz(hz) {
    return Number.isFinite(Number(hz)) ? (Number(hz) / 1000).toFixed(3) : "--";
  }

  function formatMHzInput(hz) {
    return Number.isFinite(Number(hz)) ? (Number(hz) / 1000000).toFixed(6) : "";
  }

  function parseDialMHz(value) {
    const mhz = Number(String(value || "").replace(",", "."));
    const hz = Math.round(mhz * 1000000);
    return Number.isFinite(hz) && hz > 0 ? hz : NaN;
  }

  function escapeHtml(value) {
    return String(value)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function sanitizeCall(value) {
    return String(value || "")
      .toUpperCase()
      .replace(/[^A-Z0-9/]/g, "")
      .slice(0, 16);
  }

  function sanitizeGrid(value) {
    return String(value || "")
      .toUpperCase()
      .replace(/[^A-R0-9]/g, "")
      .slice(0, 8);
  }

  function sharedStationSettings() {
    return window.FreeRig710Settings?.get?.() || { call: "", grid: "", backend: "" };
  }

  // FreeRig710Settings.set() always announces "freerig710-settings-changed",
  // and this page reloads the log status on that announcement. Write only what
  // differs from the stored values, and never the same thing twice in a row
  // (that also holds when the browser cannot store settings), or the page
  // would request /api/v1/log/status again and again without a pause.
  let lastStoredIdentity = "";
  function storeStationIdentity(call, grid) {
    const settings = window.FreeRig710Settings;
    if (!settings?.set) return;
    const stored = settings.get?.() || {};
    const update = {};
    if (call && (settings.normalizeCall?.(call) ?? call) !== stored.call) update.call = call;
    if (grid && (settings.normalizeGrid?.(grid) ?? grid) !== stored.grid) update.grid = grid;
    const signature = JSON.stringify(update);
    if (!Object.keys(update).length || signature === lastStoredIdentity) return;
    lastStoredIdentity = signature;
    settings.set(update);
  }

  function updatePill(el, text, status) {
    if (!el) return;
    el.textContent = text;
    el.classList.remove("is-ok", "is-warn", "is-bad", "is-idle");
    if (status) el.classList.add(status);
  }

  function bandFromFrequency(hz) {
    const f = Number(hz);
    if (!Number.isFinite(f)) return "--";
    const bands = [
      [135700, 137800, "2190m"], [472000, 479000, "630m"],
      [1800000, 2000000, "160m"], [3500000, 4000000, "80m"],
      [5060000, 5450000, "60m"], [7000000, 7300000, "40m"],
      [10100000, 10150000, "30m"], [14000000, 14350000, "20m"],
      [18068000, 18168000, "17m"], [21000000, 21450000, "15m"],
      [24890000, 24990000, "12m"], [28000000, 29700000, "10m"],
      [50000000, 54000000, "6m"], [70000000, 71000000, "4m"],
    ];
    return bands.find(([lo, hi]) => f >= lo && f <= hi)?.[2] || "OUT OF BAND";
  }

  const elements = {};
  const state = {
    logStatusRequestedAt: 0,
    activeBand: "",
    dialHz: NaN,
    radio: null,
    socket: null,
    rxRate: SAMPLE_RATE,
    txRate: SAMPLE_RATE,
    audioReady: false,
    audioReadyMessage: false,
    audioStarting: false,
    digitalStagedTx: false,
    audioChannel: null,
    waiters: [],
    rxEnabled: false,
    configuring: false,
    configGeneration: 0,
    radioQueue: Promise.resolve(),
    splitReady: false,
    txVfoHz: NaN,
    txVfoTimer: 0,
    dialSetAt: 0,
    txBusy: false,
    txOnAir: false,
    txAbort: false,
    rxHz: DEFAULT_AUDIO_HZ,
    txHz: DEFAULT_AUDIO_HZ,
    txLock: true,
    toleranceHz: DEFAULT_TOLERANCE_HZ,
    lowerCase: false,
    macroSet: "run",
    macros: {},
    callPrefix: true,
    worker: null,
    workerReady: false,
    workerRate: 0,
    streamSamples: 0,
    streamEpochMs: NaN,
    decoderLoad: 0,
    frameCount: 0,
    messages: new Map(),
    callLabels: new Map(),
    dxSnr: NaN,
    txHistory: [],
    txHistoryIndex: -1,
    rxLevelDb: null,
    logLines: [],
    wfCanvas: null,
    wfCtx: null,
    wfWindow: null,
    wfReal: null,
    wfImag: null,
    wfSpectrumDb: null,
    wfFloorDb: null,
    wfCeilDb: null,
    wfWriteAccumulator: [],
    rxAccum: 0,
    rxAccumCount: 0,
    waterfallDragging: false,
    qrzState: { configured: false, log_configured: false, station_callsign: null, qrz_enabled: true, gridtracker_enabled: false },
    qrzLogging: false,
  };

  function cacheElements() {
    [
      "jtty-radio-state", "jtty-audio-state", "jtty-rx-state", "jtty-tx-state", "jtty-clock-state",
      "jtty-waterfall", "jtty-waterfall-hitbox", "jtty-waterfall-range", "jtty-axis-top",
      "jtty-call-labels", "jtty-rx-cursor", "jtty-tx-cursor", "jtty-tone-label",
      "jtty-utc", "jtty-rx-dial", "jtty-audio-level", "jtty-tx-vfo-b", "jtty-decoder-state",
      "jtty-band-buttons", "jtty-band-select", "jtty-dial-mhz", "jtty-tune-dial", "jtty-tune-preset", "jtty-tx-to-rx",
      "jtty-enabled", "jtty-rx-hz", "jtty-tx-hz", "jtty-tx-lock", "jtty-ftol", "jtty-tx-level",
      "jtty-profile", "jtty-exchange", "jtty-serial", "jtty-lower-case", "jtty-radio-config-state",
      "jtty-clear-rx", "jtty-activity", "jtty-decoder-detail", "jtty-frames", "jtty-signal",
      "jtty-qso-text", "jtty-last-tx", "jtty-my-call", "jtty-dx-call", "jtty-next-call", "jtty-rcvd",
      "jtty-call-prefix", "jtty-macros", "jtty-message", "jtty-send", "jtty-clear-tx", "jtty-halt",
      "jtty-tx-detail", "jtty-tx-frames", "jtty-staged-bytes", "jtty-macro-editor-rows", "jtty-macro-restore",
      "jtty-log", "jtty-log-status", "jtty-log-station-call", "jtty-log-tx-frequency",
      "jtty-log-rx-frequency", "jtty-log-band", "jtty-log-mode", "jtty-log-power", "jtty-log-utc",
      "jtty-log-form", "jtty-log-call", "jtty-log-grid", "jtty-log-rst-sent", "jtty-log-rst-rcvd",
      "jtty-log-notes", "jtty-log-submit", "jtty-log-result",
      "toast",
    ].forEach((id) => {
      elements[id] = byId(id);
    });
  }

  // ------------------------------------------------------------------ settings

  function storageGet(key) {
    try { return localStorage.getItem(STORAGE_PREFIX + key); } catch { return null; }
  }

  function storageSet(key, value) {
    try { localStorage.setItem(STORAGE_PREFIX + key, String(value)); } catch { /* localStorage is optional. */ }
  }

  function cloneMacroSets(source = DEFAULT_MACRO_SETS) {
    const result = {};
    for (const name of Object.keys(DEFAULT_MACRO_SETS)) {
      const given = Array.isArray(source?.[name]) ? source[name] : [];
      result[name] = DEFAULT_MACRO_SETS[name].map((fallback, index) => ({
        label: String(given[index]?.label ?? fallback.label).slice(0, 16),
        text: String(given[index]?.text ?? fallback.text).slice(0, 120),
      }));
    }
    return result;
  }

  function loadSettings() {
    const number = (key, fallback, low, high) => {
      const raw = storageGet(key);
      const value = raw == null || raw === "" ? NaN : Number(raw);
      return Number.isFinite(value) ? clamp(value, low, high) : fallback;
    };
    state.rxHz = Math.round(number("rx-hz-v1", DEFAULT_AUDIO_HZ, RX_HZ_MIN, RX_HZ_MAX));
    state.txHz = Math.round(number("tx-hz-v1", DEFAULT_AUDIO_HZ, TX_HZ_MIN, TX_HZ_MAX));
    state.txLock = storageGet("tx-lock-v1") !== "0";
    state.toleranceHz = number("ftol-v1", DEFAULT_TOLERANCE_HZ, 2, 500);
    state.lowerCase = storageGet("lower-case-v1") === "1";
    state.callPrefix = storageGet("call-prefix-v1") !== "0";
    const set = storageGet("macro-set-v1");
    state.macroSet = Object.prototype.hasOwnProperty.call(DEFAULT_MACRO_SETS, set) ? set : "run";
    let saved = null;
    try { saved = JSON.parse(storageGet("macros-v1") || "null"); } catch { saved = null; }
    state.macros = cloneMacroSets(saved || DEFAULT_MACRO_SETS);
    if (elements["jtty-tx-level"]) elements["jtty-tx-level"].value = String(Math.round(number("tx-level-v1", DEFAULT_TX_LEVEL_DBFS, -40, -12)));
    if (elements["jtty-serial"]) elements["jtty-serial"].value = String(Math.round(number("serial-v1", 1, 0, 131071)));
    const profile = storageGet("profile-v1");
    if (elements["jtty-profile"] && ["none", "rtty-roundup", "field-day"].includes(profile)) elements["jtty-profile"].value = profile;
    if (elements["jtty-exchange"]) elements["jtty-exchange"].value = (storageGet("exchange-v1") || "").slice(0, 12);
    if (elements["jtty-ftol"]) elements["jtty-ftol"].value = String(state.toleranceHz);
    if (elements["jtty-tx-lock"]) elements["jtty-tx-lock"].checked = state.txLock;
    if (elements["jtty-lower-case"]) elements["jtty-lower-case"].checked = state.lowerCase;
    if (elements["jtty-call-prefix"]) elements["jtty-call-prefix"].checked = state.callPrefix;
  }

  function saveSettings() {
    storageSet("rx-hz-v1", state.rxHz);
    storageSet("tx-hz-v1", state.txHz);
    storageSet("tx-lock-v1", state.txLock ? "1" : "0");
    storageSet("ftol-v1", state.toleranceHz);
    storageSet("lower-case-v1", state.lowerCase ? "1" : "0");
    storageSet("call-prefix-v1", state.callPrefix ? "1" : "0");
    storageSet("macro-set-v1", state.macroSet);
    storageSet("macros-v1", JSON.stringify(state.macros));
    storageSet("tx-level-v1", txLevelDbfs());
    storageSet("serial-v1", serialNumber());
    storageSet("profile-v1", elements["jtty-profile"]?.value || "none");
    storageSet("exchange-v1", elements["jtty-exchange"]?.value || "");
  }

  function txLevelDbfs() {
    return clamp(Math.round(Number(elements["jtty-tx-level"]?.value) || DEFAULT_TX_LEVEL_DBFS), -40, -12);
  }

  function serialNumber() {
    return clamp(Math.round(Number(elements["jtty-serial"]?.value) || 0), 0, 131071);
  }

  function exchangeProfile() {
    const value = elements["jtty-profile"]?.value || "none";
    if (value === "rtty-roundup") return codec.PROFILE.RTTY_ROUNDUP;
    if (value === "field-day") return codec.PROFILE.FIELD_DAY;
    return codec.PROFILE.UNKNOWN;
  }

  function myCall() {
    return sanitizeCall(sharedStationSettings().call || state.qrzState?.station_callsign || "");
  }

  function macroContext() {
    return {
      myCall: myCall(),
      hisCall: sanitizeCall(elements["jtty-dx-call"]?.value || ""),
      nextCall: sanitizeCall(elements["jtty-next-call"]?.value || ""),
      serial: serialNumber(),
      profile: exchangeProfile(),
      exchange: String(elements["jtty-exchange"]?.value || ""),
      grid: sanitizeGrid(sharedStationSettings().grid || state.qrzState?.station_grid || ""),
      snr: Number.isFinite(state.dxSnr) ? state.dxSnr : -10,
    };
  }

  function applySharedStationSettings() {
    const call = myCall();
    if (elements["jtty-my-call"]) elements["jtty-my-call"].value = call;
    const message = elements["jtty-message"];
    if (message) message.placeholder = call ? "Type a message and press Enter · F1 to F8 run the macros" : "Set your call in the main Settings dialog first";
  }

  // ----------------------------------------------------------------- logging

  function log(line, level = "info") {
    state.logLines.unshift({ utc: formatUtc(), line, level });
    state.logLines = state.logLines.slice(0, 160);
    if (!elements["jtty-log"]) return;
    elements["jtty-log"].innerHTML = state.logLines
      .map((entry) => `<div class="jtty-log-line is-${entry.level}"><span>${entry.utc}</span>${escapeHtml(entry.line)}</div>`)
      .join("");
  }

  function showToast(message, isError = false) {
    const toast = elements.toast;
    if (!toast) return;
    toast.textContent = message;
    toast.classList.toggle("error", Boolean(isError));
    toast.classList.add("visible");
    clearTimeout(showToast.timer);
    showToast.timer = setTimeout(() => toast.classList.remove("visible"), 3200);
  }

  function isLogConfigured(status = state.qrzState) {
    if (Object.prototype.hasOwnProperty.call(status || {}, "log_configured")) return Boolean(status.log_configured);
    return Boolean(status?.configured);
  }

  function logDestinationLabel(status = state.qrzState) {
    const destinations = [];
    if (status?.qrz_enabled) destinations.push("QRZ");
    if (status?.gridtracker_enabled) destinations.push("GridTracker");
    return destinations.length ? destinations.join(" + ") : "no destination";
  }

  // RF frequencies of tone 0: USB dial plus the audio frequency.
  function logContext() {
    const dial = Number(state.dialHz);
    const txPower = Number(state.radio?.tx_power_w);
    return {
      txFrequency: Number.isFinite(dial) ? Math.round(dial + state.txHz) : NaN,
      rxFrequency: Number.isFinite(dial) ? Math.round(dial + state.rxHz) : NaN,
      // The Dial field can leave the band of the button that was pressed.
      band: Number.isFinite(dial) ? bandFromFrequency(dial + state.txHz) : (state.activeBand || "--"),
      mode: "JTTY",
      txPower: Number.isFinite(txPower) ? txPower : null,
    };
  }

  function setLogStatus(text, status = "") {
    const el = elements["jtty-log-status"];
    if (!el) return;
    el.textContent = text;
    el.className = `jtty-page-pill${status ? ` ${status}` : ""}`;
  }

  function updateLogButton() {
    const button = elements["jtty-log-submit"];
    if (!button) return;
    const call = sanitizeCall(elements["jtty-log-call"]?.value || "");
    const context = logContext();
    const radioReady = state.radio?.radio_power === "ON"
      && Number.isFinite(context.txFrequency)
      && context.band !== "--"
      && context.band !== "OUT OF BAND";
    button.classList.toggle("busy", state.qrzLogging);
    button.textContent = state.qrzLogging ? "Logging..." : "Log QSO";
    button.disabled = state.qrzLogging || !isLogConfigured(state.qrzState) || !radioReady || !call;
  }

  function renderLogPreview() {
    if (!elements["jtty-log-tx-frequency"]) return;
    const context = logContext();
    elements["jtty-log-station-call"].textContent = state.qrzState?.station_callsign || sharedStationSettings().call || "Not configured";
    elements["jtty-log-tx-frequency"].textContent = Number.isFinite(context.txFrequency) ? `${formatFrequencyDigits(context.txFrequency)} Hz` : "--.---.---";
    elements["jtty-log-rx-frequency"].textContent = Number.isFinite(context.rxFrequency) ? `${formatFrequencyDigits(context.rxFrequency)} Hz` : "--.---.---";
    elements["jtty-log-band"].textContent = context.band;
    elements["jtty-log-power"].textContent = context.txPower == null ? "--" : `${context.txPower} W`;
    elements["jtty-log-utc"].textContent = `${new Date().toISOString().slice(0, 19).replace("T", " ")} UTC`;
    updateLogButton();
  }

  function logQsoResultText(qso = {}, fallbackCall = "", context = {}) {
    const qrzLogId = qso.destinations?.qrz?.logid || qso.logid || "";
    const logIdText = qrzLogId ? ` · QRZ ${qrzLogId}` : "";
    const destinations = qso.destinations
      ? Object.entries(qso.destinations).filter(([, value]) => value?.enabled && value?.sent).map(([key]) => (key === "qrz" ? "QRZ" : "GridTracker"))
      : [];
    const destinationText = destinations.length ? ` · ${destinations.join(" + ")}` : "";
    return `${qso.call || fallbackCall} logged on ${qso.band || context.band || "--"} · ${qso.submode || qso.mode || "JTTY"} · TX ${formatFrequencyDigits(qso.frequency_hz || context.txFrequency)} Hz${logIdText}${destinationText}`;
  }

  async function loadLogStatus() {
    state.logStatusRequestedAt = Date.now();
    try {
      const response = await api("/api/v1/log/status");
      state.qrzState = response?.qrz || response?.log || response || state.qrzState;
      const call = sanitizeCall(state.qrzState?.station_callsign || state.qrzState?.callsign || "");
      const grid = sanitizeGrid(state.qrzState?.station_grid || state.qrzState?.grid || state.qrzState?.grid_square || "");
      storeStationIdentity(call, grid);
      if (isLogConfigured(state.qrzState)) {
        setLogStatus("READY", "is-ok");
        if (elements["jtty-log-result"] && /checking/i.test(elements["jtty-log-result"].textContent || "")) {
          elements["jtty-log-result"].textContent = `Ready for ${logDestinationLabel(state.qrzState)}.`;
        }
      } else {
        setLogStatus("NOT CONFIGURED", "is-bad");
        if (elements["jtty-log-result"] && /checking/i.test(elements["jtty-log-result"].textContent || "")) {
          elements["jtty-log-result"].textContent = "Configure QRZ and/or GridTracker in the main Settings panel.";
        }
      }
      applySharedStationSettings();
      renderLogPreview();
    } catch (error) {
      setLogStatus("ERROR", "is-bad");
      if (elements["jtty-log-result"]) elements["jtty-log-result"].textContent = error.message;
    }
  }

  // Firmware older than the JTTY update has no ADIF mapping for the mode.
  function explainLogError(error) {
    const message = String(error?.message || error || "");
    if (/cannot be mapped/i.test(message)) {
      return "This ESP32 firmware does not know the JTTY mode yet: rebuild and flash the firmware from this source tree (ADIF MODE=MFSK, SUBMODE=JTTY).";
    }
    return message;
  }

  // The ESP32 log record has no contest exchange fields, so the exchange is
  // kept in the comment ("SENT 001 RCVD 012").
  function logComment(notes, sentExchange, receivedExchange) {
    const parts = [];
    if (notes) parts.push(notes);
    const exchange = [
      sentExchange ? `SENT ${sentExchange}` : "",
      receivedExchange ? `RCVD ${receivedExchange}` : "",
    ].filter(Boolean).join(" ");
    if (exchange) parts.push(exchange);
    return parts.join(" · ").slice(0, 120);
  }

  async function submitLog(event, details = {}) {
    if (event?.preventDefault) event.preventDefault();
    if (state.qrzLogging) return false;
    const call = sanitizeCall(elements["jtty-log-call"]?.value || "");
    if (!call) {
      if (elements["jtty-log-result"]) elements["jtty-log-result"].textContent = "Enter the other station callsign first.";
      updateLogButton();
      return false;
    }
    const context = logContext();
    if (!Number.isFinite(context.txFrequency) || context.band === "--" || context.band === "OUT OF BAND") {
      if (elements["jtty-log-result"]) elements["jtty-log-result"].textContent = "Tune an amateur band before logging.";
      updateLogButton();
      return false;
    }
    state.qrzLogging = true;
    setLogStatus("LOGGING", "is-warn");
    if (elements["jtty-log-result"]) elements["jtty-log-result"].textContent = `Logging ${call} to ${logDestinationLabel(state.qrzState)}...`;
    updateLogButton();
    try {
      const notes = String(elements["jtty-log-notes"]?.value || "").trim();
      const received = details.receivedExchange ?? String(elements["jtty-rcvd"]?.value || "").trim().toUpperCase();
      const comment = logComment(notes, details.sentExchange || "", received);
      const payload = {
        call,
        mode: "JTTY",
        timestamp_utc: new Date().toISOString(),
        frequency_hz: Math.round(context.txFrequency),
        rx_frequency_hz: Math.round(context.rxFrequency),
        band: context.band,
        grid: sanitizeGrid(elements["jtty-log-grid"]?.value || ""),
        my_grid: sanitizeGrid(sharedStationSettings().grid || ""),
        rst_sent: String(elements["jtty-log-rst-sent"]?.value || "").trim(),
        rst_rcvd: String(elements["jtty-log-rst-rcvd"]?.value || "").trim(),
        comment,
        my_rig: "Yaesu FT-710",
      };
      if (Number(context.txPower) > 0) payload.tx_power_w = Math.round(Number(context.txPower));
      const accepted = await post("/api/v1/log/qso", payload);
      const jobId = Number(accepted?.job?.job_id || 0);
      if (!jobId) throw new Error("Log worker did not return a job id");
      let job = accepted.job;
      const deadline = Date.now() + 15000;
      while (["queued", "running"].includes(job?.state)) {
        if (Date.now() >= deadline) throw new Error("Log request timed out");
        await sleep(300);
        const status = await api("/api/v1/log/qso/status");
        if (Number(status?.job?.job_id) === jobId) job = status.job;
      }
      if (job?.state !== "ok") throw new Error(job?.detail || "Log rejected QSO");
      const qso = job.qso || {};
      if (qso.adif) console.info("Log ADIF sent:", qso.adif);
      setLogStatus("LOGGED", "is-ok");
      if (elements["jtty-log-result"]) elements["jtty-log-result"].textContent = logQsoResultText(qso, call, context);
      if (elements["jtty-log-call"]) elements["jtty-log-call"].value = "";
      showToast(`${qso.call || call} logged`);
      return true;
    } catch (error) {
      const text = explainLogError(error);
      setLogStatus("ERROR", "is-bad");
      if (elements["jtty-log-result"]) elements["jtty-log-result"].textContent = text;
      showToast(text, true);
      return false;
    } finally {
      state.qrzLogging = false;
      updateLogButton();
    }
  }

  // ---------------------------------------------------------- frequencies / UI

  function currentWaterfallRange() {
    return { low: DF_LOW, high: DF_HIGH, span: DF_HIGH - DF_LOW };
  }

  function placeCursor(el, toneZeroHz) {
    if (!el) return;
    const range = currentWaterfallRange();
    const lowEdge = toneZeroHz - (SIGNAL_WIDTH_HZ - SIGNAL_SPAN_HZ) / 2;
    el.style.left = `${clamp((lowEdge - range.low) * 100 / range.span, 0, 100)}%`;
    el.style.width = `${SIGNAL_WIDTH_HZ * 100 / range.span}%`;
  }

  function updateFrequencyUi() {
    if (elements["jtty-rx-hz"] && document.activeElement !== elements["jtty-rx-hz"]) elements["jtty-rx-hz"].value = String(state.rxHz);
    if (elements["jtty-tx-hz"] && document.activeElement !== elements["jtty-tx-hz"]) elements["jtty-tx-hz"].value = String(state.txHz);
    if (elements["jtty-tone-label"]) elements["jtty-tone-label"].textContent = `RX ${state.rxHz} Hz · TX ${state.txHz} Hz`;
    // What VFO B was last set to or found on; "--" until a band has set the radio up.
    if (elements["jtty-tx-vfo-b"]) elements["jtty-tx-vfo-b"].textContent = state.splitReady ? formatKHz(state.txVfoHz) : "--";
    placeCursor(elements["jtty-rx-cursor"], state.rxHz);
    placeCursor(elements["jtty-tx-cursor"], state.txHz);
    if (elements["jtty-rx-dial"]) elements["jtty-rx-dial"].textContent = formatKHz(state.dialHz);
    if (elements["jtty-dial-mhz"] && document.activeElement !== elements["jtty-dial-mhz"]) {
      elements["jtty-dial-mhz"].value = formatMHzInput(state.dialHz);
    }
  }

  function configureDecoder() {
    state.worker?.postMessage({
      type: "configure",
      options: { rxHz: state.rxHz, toleranceHz: state.toleranceHz },
    });
  }

  function setRxHz(hz, options = {}) {
    const txBefore = state.txHz;
    state.rxHz = Math.round(clamp(Number(hz) || DEFAULT_AUDIO_HZ, RX_HZ_MIN, RX_HZ_MAX));
    if (state.txLock && !options.keepTx) state.txHz = Math.round(clamp(state.rxHz, TX_HZ_MIN, TX_HZ_MAX));
    updateFrequencyUi();
    configureDecoder();
    refreshNearFlags();
    if (state.txHz !== txBefore) scheduleTxVfo();
    if (options.save !== false) saveSettings();
  }

  function setTxHz(hz, options = {}) {
    const txBefore = state.txHz;
    state.txHz = Math.round(clamp(Number(hz) || DEFAULT_AUDIO_HZ, TX_HZ_MIN, TX_HZ_MAX));
    updateFrequencyUi();
    if (state.txHz !== txBefore) scheduleTxVfo();
    if (options.save !== false) saveSettings();
  }

  function renderWaterfallAxis() {
    const range = currentWaterfallRange();
    if (elements["jtty-waterfall-range"]) elements["jtty-waterfall-range"].textContent = `Waterfall · ${range.low}–${range.high} Hz`;
    const axis = elements["jtty-axis-top"];
    if (!axis) return;
    const ticks = 7;
    axis.innerHTML = Array.from({ length: ticks + 1 }, (_, index) => {
      const left = index * 100 / ticks;
      const hz = Math.round(range.low + range.span * index / ticks);
      return `<span style="--jtty-axis-left:${left}%">${hz}${index === ticks ? " Hz" : ""}</span>`;
    }).join("");
  }

  function setRxUi() {
    if (elements["jtty-enabled"]) elements["jtty-enabled"].checked = state.rxEnabled;
    updatePill(elements["jtty-rx-state"], state.rxEnabled ? "RX ON" : "RX OFF", state.rxEnabled ? "is-ok" : "is-idle");
    updateDecoderStatus();
  }

  function updateDecoderStatus() {
    let text = "idle";
    if (state.rxEnabled) {
      if (!state.workerReady) text = "starting";
      else if (state.txOnAir) text = "paused (TX)";
      else text = `listening · load ${Math.round(state.decoderLoad * 100)}%`;
    }
    if (elements["jtty-decoder-state"]) elements["jtty-decoder-state"].textContent = text;
    if (elements["jtty-decoder-detail"]) elements["jtty-decoder-detail"].textContent = text;
    if (elements["jtty-frames"]) elements["jtty-frames"].textContent = String(state.frameCount);
  }

  // ------------------------------------------------------------ receive worker

  function initWorker() {
    if (state.worker || typeof Worker === "undefined") return;
    const worker = new Worker(`jtty-worker.js?v=${ASSET_VERSION}`);
    state.worker = worker;
    worker.onmessage = (event) => handleWorkerMessage(event.data || {});
    worker.onerror = (event) => {
      log(`JTTY decoder worker error: ${event.message || "unknown"}`, "bad");
      updatePill(elements["jtty-rx-state"], "DECODER ERROR", "is-bad");
    };
    startWorkerStream(state.rxRate || SAMPLE_RATE);
  }

  function startWorkerStream(rate) {
    if (!state.worker) return;
    state.workerRate = Math.round(rate);
    state.streamSamples = 0;
    state.streamEpochMs = NaN;
    state.worker.postMessage({
      type: "init",
      sampleRate: state.workerRate,
      options: { rxHz: state.rxHz, toleranceHz: state.toleranceHz, lowHz: RX_HZ_MIN, highHz: RX_HZ_MAX },
    });
  }

  function handleWorkerMessage(message) {
    if (message.type === "ready") {
      state.workerReady = true;
      updateDecoderStatus();
      log(`JTTY decoder ready (${message.version})`);
    } else if (message.type === "update") {
      onMessageUpdate(message.message);
    } else if (message.type === "frame") {
      state.frameCount += 1;
      const frame = message.frame;
      if (elements["jtty-signal"]) {
        elements["jtty-signal"].textContent = `${Math.round(frame.freq)} Hz ${Math.round(frame.snr)} dB ${frame.rung}`;
      }
      if (elements["jtty-frames"]) elements["jtty-frames"].textContent = String(state.frameCount);
    } else if (message.type === "stats") {
      state.decoderLoad = Number(message.load) || 0;
      updateDecoderStatus();
    } else if (message.type === "error") {
      log(`JTTY decoder: ${message.message}`, "bad");
    }
  }

  // Wall-clock time of the first sample handed to the decoder; decode times
  // (seconds into the stream) are mapped to UTC through it. Late network
  // delivery only makes an estimate later, so the earliest one is kept, with
  // a slow allowance for clock drift between the radio and the browser. A
  // jump means the stream paused (receive audio stops during transmit).
  function trackStreamClock(sampleCount) {
    state.streamSamples += sampleCount;
    const estimate = Date.now() - state.streamSamples * 1000 / (state.workerRate || SAMPLE_RATE);
    if (!Number.isFinite(state.streamEpochMs) || estimate > state.streamEpochMs + 400) {
      state.streamEpochMs = estimate;
    } else {
      state.streamEpochMs = Math.min(estimate, state.streamEpochMs + 0.5);
    }
  }

  function streamTimeToDate(seconds) {
    const epoch = Number.isFinite(state.streamEpochMs) ? state.streamEpochMs : Date.now();
    return new Date(epoch + Number(seconds) * 1000);
  }

  function feedDecoder(buffer, sampleCount) {
    if (!state.worker || !state.rxEnabled) return;
    if (Math.round(state.rxRate) !== state.workerRate) startWorkerStream(state.rxRate);
    trackStreamClock(sampleCount);
    if (state.txOnAir) {
      // Own transmission: keep the decoder's time base running, but do not
      // let it hear the transmit monitor.
      state.worker.postMessage({ type: "silence", samples: sampleCount });
    } else {
      state.worker.postMessage({ type: "pcm", buffer }, [buffer]);
    }
  }

  // ----------------------------------------------------------- decoded text

  function displayText(text) {
    return state.lowerCase ? String(text).toLowerCase() : String(text);
  }

  function isNear(freq) {
    return Math.abs(Number(freq) - state.rxHz) <= state.toleranceHz;
  }

  function rowClasses(entry) {
    const classes = ["jtty-activity-row"];
    if (entry.state === "growing") classes.push("is-growing");
    if (entry.state === "expired" || entry.state === "ended") classes.push("is-incomplete");
    if (isNear(entry.freq)) classes.push("is-near");
    if (entry.sender?.cq) classes.push("is-cq");
    const mine = myCall();
    if (mine && codec.textHasCall(entry.text, mine) && entry.sender?.call !== mine) classes.push("is-mycall");
    if (!entry.text) classes.push("is-hidden");
    return classes.join(" ");
  }

  function renderRow(entry) {
    const pane = elements["jtty-activity"];
    if (!pane) return;
    // Follow the newest line unless the operator has scrolled back.
    const follow = pane.scrollTop + pane.clientHeight >= pane.scrollHeight - 24;
    if (!entry.row) {
      entry.row = document.createElement("div");
      entry.row.dataset.id = String(entry.id);
      for (let i = 0; i < 4; i += 1) entry.row.appendChild(document.createElement("span"));
      pane.appendChild(entry.row);
      while (pane.childElementCount > MAX_ACTIVITY_ROWS) {
        const oldest = pane.firstElementChild;
        state.messages.delete(Number(oldest.dataset.id));
        oldest.remove();
      }
    }
    const cells = entry.row.children;
    cells[0].textContent = formatUtc(entry.date);
    cells[1].textContent = String(Math.round(entry.snr));
    cells[2].textContent = String(Math.round(entry.freq));
    cells[3].textContent = displayText(entry.text);
    entry.row.className = rowClasses(entry);
    if (follow) pane.scrollTop = pane.scrollHeight;
  }

  function renderQsoLine(entry) {
    const pane = elements["jtty-qso-text"];
    if (!pane) return;
    if (!entry.qsoLine) {
      if (!entry.text) return;
      entry.qsoLine = appendQsoLine(formatUtc(entry.date), "", false);
    }
    entry.qsoLine.lastChild.textContent = displayText(entry.text);
    entry.qsoLine.classList.toggle("is-growing", entry.state === "growing");
  }

  function appendQsoLine(stamp, text, isTx) {
    const pane = elements["jtty-qso-text"];
    if (!pane) return null;
    const line = document.createElement("div");
    if (isTx) line.className = "jtty-tx-line";
    const time = document.createElement("span");
    time.textContent = isTx ? `${stamp} TX` : stamp;
    line.appendChild(time);
    line.appendChild(document.createTextNode(text));
    pane.appendChild(line);
    while (pane.childElementCount > MAX_QSO_LINES) pane.firstElementChild.remove();
    pane.scrollTop = pane.scrollHeight;
    return line;
  }

  function onMessageUpdate(update) {
    let entry = state.messages.get(update.id);
    if (!entry) {
      entry = { id: update.id, date: streamTimeToDate(update.start), near: isNear(update.freq) };
      state.messages.set(update.id, entry);
    }
    entry.state = update.state;
    entry.freq = update.freq;
    entry.snr = update.snr;
    entry.text = update.text;
    entry.sender = codec.senderOfMessage(update.text);
    renderRow(entry);
    if (entry.near) renderQsoLine(entry);
    noteStation(entry);
    if (update.state !== "growing") {
      log(`RX ${Math.round(update.freq)} Hz ${Math.round(update.snr)} dB ${update.state}: ${update.text}`);
    }
  }

  function refreshNearFlags() {
    for (const entry of state.messages.values()) {
      if (entry.row) entry.row.classList.toggle("is-near", isNear(entry.freq));
    }
  }

  function clearActivity() {
    state.messages.clear();
    state.callLabels.clear();
    if (elements["jtty-activity"]) elements["jtty-activity"].textContent = "";
    if (elements["jtty-qso-text"]) elements["jtty-qso-text"].textContent = "";
    renderCallLabels();
    log("JTTY decodes cleared");
  }

  // Callsign labels above the waterfall: who is where.
  function noteStation(entry) {
    const call = entry.sender?.call;
    if (!call) return;
    const mine = myCall();
    state.callLabels.set(call, {
      call,
      freq: entry.freq,
      seen: Date.now(),
      cq: Boolean(entry.sender.cq),
      callingMe: Boolean(mine && call !== mine && (entry.sender.to === mine || codec.textHasCall(entry.text, mine))),
      snr: entry.snr,
    });
    const dx = sanitizeCall(elements["jtty-dx-call"]?.value || "");
    if (dx && dx === call) state.dxSnr = entry.snr;
    renderCallLabels();
  }

  function renderCallLabels() {
    const strip = elements["jtty-call-labels"];
    if (!strip) return;
    const now = Date.now();
    const range = currentWaterfallRange();
    const buttons = [];
    for (const [call, label] of state.callLabels) {
      if (now - label.seen > CALL_LABEL_SECONDS * 1000) {
        state.callLabels.delete(call);
        continue;
      }
      const left = clamp((label.freq - range.low) * 100 / range.span, 0, 96);
      const kind = label.callingMe ? " is-me" : label.cq ? " is-cq" : "";
      buttons.push(`<button type="button" class="${kind.trim()}" data-call="${escapeHtml(call)}" data-freq="${Math.round(label.freq)}" style="left:${left.toFixed(2)}%" title="${escapeHtml(call)} · ${Math.round(label.freq)} Hz · ${Math.round(label.snr)} dB">${escapeHtml(call)}</button>`);
    }
    strip.innerHTML = buttons.join("");
  }

  function selectStation(call, freq, snr) {
    if (Number.isFinite(Number(freq))) setRxHz(Math.round(Number(freq)));
    const clean = sanitizeCall(call);
    if (clean && clean !== myCall()) {
      if (elements["jtty-dx-call"]) elements["jtty-dx-call"].value = clean;
      if (elements["jtty-log-call"]) elements["jtty-log-call"].value = clean;
      if (elements["jtty-rcvd"]) elements["jtty-rcvd"].value = "";
      if (Number.isFinite(Number(snr))) state.dxSnr = Number(snr);
      updateLogButton();
      renderMacroButtons();
    }
  }

  // ---------------------------------------------------------------- macros

  function currentMacros() {
    return state.macros[state.macroSet] || [];
  }

  function renderMacroButtons() {
    const holder = elements["jtty-macros"];
    if (holder) {
      const context = macroContext();
      holder.innerHTML = currentMacros().map((macro, index) => {
        const empty = !macro.text.trim();
        const preview = empty ? "" : codec.expandMacro(macro.text, context).text.trim();
        return `<button type="button" data-macro="${index}"${empty ? " disabled" : ""} title="${escapeHtml(macro.text)}${preview ? ` → ${escapeHtml(preview)}` : ""}"><b>F${index + 1}</b><span>${escapeHtml(macro.label || preview || "—")}</span></button>`;
      }).join("");
    }
    document.querySelectorAll?.("[data-macro-set]").forEach((button) => {
      button.classList.toggle("is-active", button.dataset.macroSet === state.macroSet);
    });
    if (elements["jtty-call-prefix"]) elements["jtty-call-prefix"].disabled = state.macroSet !== "chat";
  }

  function renderMacroEditor() {
    const rows = elements["jtty-macro-editor-rows"];
    if (!rows) return;
    rows.innerHTML = currentMacros().map((macro, index) => (
      `<b>F${index + 1}</b>`
      + `<input type="text" maxlength="16" data-macro-label="${index}" value="${escapeHtml(macro.label)}" aria-label="F${index + 1} label" placeholder="label">`
      + `<input type="text" maxlength="120" data-macro-text="${index}" value="${escapeHtml(macro.text)}" aria-label="F${index + 1} macro" spellcheck="false" placeholder="macro">`
    )).join("");
  }

  function selectMacroSet(name) {
    if (!Object.prototype.hasOwnProperty.call(DEFAULT_MACRO_SETS, name)) return;
    state.macroSet = name;
    saveSettings();
    renderMacroButtons();
    renderMacroEditor();
  }

  function appendToMessageBox(text) {
    const box = elements["jtty-message"];
    if (!box) return;
    const current = box.value;
    const glue = current && !/\s$/.test(current) && text && !/^\s/.test(text) ? " " : "";
    box.value = (current + glue + text).slice(0, Number(box.maxLength) > 0 ? Number(box.maxLength) : 320);
    updateTxPreview();
  }

  // A function key, as in WSJT-X 3.3: the macro's text goes to the end of the
  // Tx box and %] sends the box. %L logs the QSO with the DX call; together
  // with %Q ("TU NOW %Q %E%L") it also opens the next QSO, whose exchange
  // takes the next serial number and whose call becomes the DX call.
  async function runMacro(index) {
    const macro = currentMacros()[index];
    if (!macro || !macro.text.trim()) return false;
    const context = macroContext();
    const logs = /%l/i.test(macro.text);
    const startsNextQso = logs && /%q/i.test(macro.text);
    if ((logs || /%h/i.test(macro.text)) && !context.hisCall) {
      showToast("Enter a DX Call before sending this macro.", true);
      elements["jtty-dx-call"]?.focus();
      return false;
    }
    if (/%q/i.test(macro.text) && !context.nextCall) {
      showToast("Enter a Call next before sending this macro.", true);
      elements["jtty-next-call"]?.focus();
      return false;
    }
    const sentExchange = codec.exchangeFieldText(context);
    const expanded = codec.expandMacro(macro.text, startsNextQso ? { ...context, serial: context.serial + 1 } : context);
    if (!expanded.ok) {
      showToast(`F${index + 1}: ${expanded.error}`, true);
      return false;
    }
    const box = elements["jtty-message"];
    const before = box ? box.value : "";
    appendToMessageBox(expanded.text);
    if (!expanded.sendNow) {
      box?.focus();
      if (expanded.log) await finishQso(context.hisCall, sentExchange);
      return true;
    }
    const combined = box ? box.value : expanded.text;
    const sent = await sendMessageBox();
    if (!sent) {
      // Nothing went out: do not leave the macro text behind to pile up.
      if (box && box.value === combined) {
        box.value = before;
        updateTxPreview();
      }
      return false;
    }
    if (expanded.log) await finishQso(context.hisCall, sentExchange);
    if (startsNextQso) {
      selectStation(context.nextCall, NaN, NaN);
      if (elements["jtty-next-call"]) elements["jtty-next-call"].value = "";
      renderMacroButtons();
    }
    return true;
  }

  // ------------------------------------------------------------------ audio

  function initAudioOwnerChannel() {
    if (!("BroadcastChannel" in window)) return;
    state.audioChannel = new BroadcastChannel(AUDIO_OWNER_CHANNEL);
    state.audioChannel.onmessage = (event) => {
      if (!event.data || event.data.owner === OWNER_ID) return;
      if (event.data.type === "claim") {
        log("Audio channel claimed by another FreeRig710 tool", "warn");
        closeAudio(false);
      }
    };
  }

  function claimAudioChannel() {
    state.audioChannel?.postMessage({ type: "claim", owner: OWNER_ID, tool: "JTTY" });
  }

  // Hand-over of the radio audio from another tab.
  //
  // The ESP32 serves one audio WebSocket. The tab that holds it closes its
  // socket when it receives our claim. Firmware without the hand-over fix
  // reboots when the next audio socket arrives within about 100 ms of that
  // close, so do not connect right away: wait until the ESP32 reports the audio
  // socket free - or AUDIO_RELEASE_TIMEOUT_MS at most, when another browser
  // holds it and has to be taken over - and then AUDIO_RELEASE_GUARD_MS more.
  async function waitForAudioRelease() {
    const deadline = Date.now() + AUDIO_RELEASE_TIMEOUT_MS;
    while (Date.now() < deadline) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), AUDIO_RELEASE_TIMEOUT_MS);
      let busy = false;
      try {
        const status = await api("/api/v1/ft8/status", { signal: controller.signal });
        busy = status?.ft8?.audio_ws_connected === true;
      } catch {
        busy = false; // cannot tell: the guard time below has to do
      } finally {
        clearTimeout(timer);
      }
      if (!busy) break;
      await sleep(AUDIO_RELEASE_POLL_MS);
    }
    await sleep(AUDIO_RELEASE_GUARD_MS);
  }

  async function ensureAudio() {
    if (state.socket && state.socket.readyState === WebSocket.OPEN && state.audioReadyMessage) return;
    if (state.audioStarting) {
      const started = Date.now();
      const limit = 8500 + AUDIO_RELEASE_TIMEOUT_MS + AUDIO_RELEASE_GUARD_MS;
      while (state.audioStarting && Date.now() - started < limit) await sleep(25);
      if (state.socket && state.socket.readyState === WebSocket.OPEN && state.audioReadyMessage) return;
      throw new Error("audio websocket timeout");
    }
    state.audioStarting = true;
    claimAudioChannel();
    updatePill(elements["jtty-audio-state"], "AUDIO CONNECTING", "is-warn");
    try {
      await waitForAudioRelease();
      await new Promise((resolve, reject) => {
        const socket = new WebSocket(websocketUrl("/api/v1/audio/ws"));
        state.socket = socket;
        socket.binaryType = "arraybuffer";
        const timeout = setTimeout(() => reject(new Error("audio websocket timeout")), 8000);
        socket.onopen = () => log("FreeRig audio WebSocket connected for JTTY");
        socket.onerror = () => {
          clearTimeout(timeout);
          reject(new Error("audio websocket error"));
        };
        socket.onclose = () => {
          clearTimeout(timeout);
          if (state.socket === socket) state.socket = null;
          state.audioReady = false;
          state.audioReadyMessage = false;
          state.digitalStagedTx = false;
          rejectWaiters("audio websocket closed");
          updatePill(elements["jtty-audio-state"], "AUDIO OFF", "is-idle");
        };
        socket.onmessage = (event) => {
          const message = handleAudioMessage(event.data);
          if (message?.type === "ready") {
            clearTimeout(timeout);
            resolve();
          }
        };
      });
    } catch (error) {
      state.audioReady = false;
      state.audioReadyMessage = false;
      state.digitalStagedTx = false;
      updatePill(elements["jtty-audio-state"], "AUDIO FAILED", "is-bad");
      log(`Audio start failed: ${error.message}`, "bad");
      throw error;
    } finally {
      state.audioStarting = false;
    }
  }

  function closeAudio(updateStatus = true) {
    if (state.socket) {
      try { state.socket.close(); } catch { /* already closed */ }
    }
    state.socket = null;
    state.audioReady = false;
    state.audioReadyMessage = false;
    state.digitalStagedTx = false;
    rejectWaiters("audio websocket closed");
    if (updateStatus) updatePill(elements["jtty-audio-state"], "AUDIO OFF", "is-idle");
  }

  function handleAudioMessage(data) {
    if (data instanceof ArrayBuffer) {
      handlePcm(data);
      return null;
    }
    if (typeof data !== "string") return null;
    let message = null;
    try {
      message = JSON.parse(data);
    } catch {
      log(`Audio message: ${data}`, "warn");
      return null;
    }
    if (message.type === "ready") {
      state.rxRate = Number(message.sample_rate || state.rxRate || SAMPLE_RATE);
      state.txRate = Number(message.tx_sample_rate || state.txRate || SAMPLE_RATE);
      state.digitalStagedTx = Boolean(message.digital_staged_tx);
      state.audioReady = true;
      state.audioReadyMessage = true;
      updatePill(elements["jtty-audio-state"], `AUDIO RX ${state.rxRate / 1000}K`, "is-ok");
    } else if (message.type === "digital_tx_state") {
      updatePill(elements["jtty-tx-state"], String(message.state || "TX"), "is-bad");
    } else if (message.type === "digital_waveform_error" || (message.type === "digital_tx_play" && message.ok === false) || message.type === "tx_abort") {
      log(`Audio ${message.type}: ${message.error || message.reason || JSON.stringify(message)}`, "bad");
    } else if (message.type === "error" || message.type === "warning") {
      log(`Audio ${message.type}: ${message.message || JSON.stringify(message)}`, message.type === "error" ? "bad" : "warn");
    }
    resolveWaiters(message);
    return message;
  }

  function sendAudioControl(message) {
    if (!state.socket || state.socket.readyState !== WebSocket.OPEN) throw new Error("audio websocket is not open");
    state.socket.send(JSON.stringify(message));
  }

  function waitForAudio(type, predicate = () => true, timeoutMs = 3000) {
    return new Promise((resolve, reject) => {
      const waiter = {
        type,
        predicate,
        resolve,
        reject,
        timer: setTimeout(() => {
          state.waiters = state.waiters.filter((entry) => entry !== waiter);
          reject(new Error(`timeout waiting for ${type}`));
        }, timeoutMs),
      };
      state.waiters.push(waiter);
    });
  }

  function resolveWaiters(message) {
    state.waiters = state.waiters.filter((waiter) => {
      if (message.type !== waiter.type || !waiter.predicate(message)) return true;
      clearTimeout(waiter.timer);
      waiter.resolve(message);
      return false;
    });
  }

  function rejectWaiters(reason) {
    while (state.waiters.length) {
      const waiter = state.waiters.pop();
      clearTimeout(waiter.timer);
      waiter.reject(new Error(reason));
    }
  }

  function handlePcm(buffer) {
    const samples = new Int16Array(buffer);
    if (!samples.length) return;
    let peak = 0;
    for (let i = 0; i < samples.length; i += 1) {
      const abs = Math.abs(samples[i] / 32768);
      if (abs > peak) peak = abs;
    }
    if (peak > 0) state.rxLevelDb = 20 * Math.log10(peak);
    if (elements["jtty-audio-level"]) {
      elements["jtty-audio-level"].textContent = state.rxLevelDb === null ? "-- dBFS" : `${Math.round(state.rxLevelDb)} dBFS`;
    }
    pushWaterfallFromPcm(samples);
    // Last: the buffer is transferred to the decoder worker.
    feedDecoder(buffer, samples.length);
  }

  // -------------------------------------------------------------- transmit

  function nextDigitalWaveformId() {
    const id = ((Date.now() & 0xfffffff) ^ Math.floor(Math.random() * 0x7fffffff)) >>> 0;
    return id || 1;
  }

  // giveUp() is asked before every block: an Error it returns ends the upload
  // (the radio check that runs meanwhile has found that there is no point).
  async function stageDigitalPcm(pcm, label = "JTTY", giveUp = () => null) {
    await ensureAudio();
    if (!state.digitalStagedTx) throw new Error("ESP32 firmware does not advertise staged digital TX");
    if (!(pcm instanceof Int16Array) || pcm.length === 0) throw new Error("No JTTY PCM audio to stage");
    if (pcm.byteLength > MAX_STAGED_BYTES) throw new Error("JTTY message exceeds staged TX buffer");
    const id = nextDigitalWaveformId();
    const bytes = new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength);
    const beginWait = waitForAudio("digital_waveform_begin", (message) => Number(message.id) === id || message.ok === false, 5000);
    sendAudioControl({ type: "digital_waveform_begin", id, bytes: bytes.byteLength, sample_rate: SAMPLE_RATE, label });
    const begin = await beginWait;
    if (begin.ok === false) throw new Error(begin.error || "staged digital upload rejected");
    const uploadTimeoutMs = Math.max(15000, Math.min(90000, 8000 + Math.ceil(bytes.byteLength / 160000) * 1000));
    const readyWait = waitForAudio("digital_waveform_ready", (message) => Number(message.id) === id, uploadTimeoutMs);
    const errorWait = waitForAudio("digital_waveform_error", () => true, uploadTimeoutMs).then(
      (message) => Promise.reject(new Error(message.error || "staged digital upload failed")),
      () => new Promise(() => {})
    );
    // An upload that is halted or given up leaves these two waiting on their own.
    readyWait.catch(() => null);
    errorWait.catch(() => null);
    const chunkBytes = 16000;
    for (let offset = 0; offset < bytes.byteLength; offset += chunkBytes) {
      if (state.txAbort) throw new Error("JTTY TX halted");
      const reason = giveUp();
      if (reason) throw reason;
      while (state.socket && state.socket.bufferedAmount > 65536) {
        if (state.txAbort) throw new Error("JTTY TX halted");
        await sleep(2);
      }
      const end = Math.min(offset + chunkBytes, bytes.byteLength);
      state.socket.send(bytes.subarray(offset, end));
      if (elements["jtty-staged-bytes"]) {
        const percent = Math.round(end * 100 / Math.max(1, bytes.byteLength));
        elements["jtty-staged-bytes"].textContent = `${percent}%`;
      }
    }
    const ready = await Promise.race([readyWait, errorWait]);
    if (Number(ready?.bytes) !== bytes.byteLength) throw new Error("ESP32 staged waveform ACK mismatch");
    return { id, bytes: bytes.byteLength };
  }

  async function playStagedDigitalPcm(staged, sampleCount, label = "JTTY") {
    const durationMs = Math.ceil(sampleCount * 1000 / SAMPLE_RATE);
    const pttDelayMs = 350;
    const tailMs = 280;
    const leaseMs = durationMs + pttDelayMs + tailMs + 4000;
    const completeWait = waitForAudio("digital_tx_complete", (message) => Number(message.id) === Number(staged.id), leaseMs + 5000);
    const playWait = waitForAudio("digital_tx_play", (message) => Number(message.id) === Number(staged.id), 3000);
    sendAudioControl({ type: "digital_tx_play", id: staged.id, label, ptt_delay_ms: pttDelayMs, tail_ms: tailMs, lease_ms: leaseMs });
    const play = await playWait;
    if (play.ok === false) throw new Error(play.error || "staged digital TX rejected");
    const complete = await completeWait;
    if (complete.ok === false) throw new Error(complete.reason || "staged digital TX failed");
    return complete;
  }

  // The text the Tx box would send now: in the Chat set the first text of an
  // over gets "MYCALL: " in front unless it already names the station.
  function outgoingText(raw) {
    const text = String(raw || "");
    if (state.macroSet === "chat" && state.callPrefix) return codec.withMyCallPrefix(text, myCall());
    return text;
  }

  function planForText(raw) {
    return codec.planTransmission(outgoingText(raw), { profile: exchangeProfile(), maxFrames: MAX_TX_FRAMES });
  }

  function updateTxPreview() {
    const box = elements["jtty-message"];
    const target = elements["jtty-tx-frames"];
    if (!box || !target) return;
    if (!box.value.trim()) {
      target.textContent = "--";
      return;
    }
    const plan = planForText(box.value);
    target.textContent = plan.ok ? `${plan.frames.length} · ${plan.seconds.toFixed(1)} s` : plan.error;
  }

  function setTxButtons() {
    const busy = state.txBusy;
    if (elements["jtty-send"]) elements["jtty-send"].disabled = busy;
    if (elements["jtty-halt"]) elements["jtty-halt"].disabled = !busy;
    elements["jtty-macros"]?.querySelectorAll?.("button").forEach((button) => {
      const macro = currentMacros()[Number(button.dataset.macro)];
      button.disabled = busy || !macro || !macro.text.trim();
    });
  }

  function rememberSent(text) {
    state.txHistory = [text, ...state.txHistory.filter((item) => item !== text)].slice(0, 20);
    state.txHistoryIndex = -1;
  }

  async function sendMessageBox(options = {}) {
    const box = elements["jtty-message"];
    const raw = box?.value || "";
    if (!raw.trim()) {
      showToast("JTTY message is empty", true);
      return false;
    }
    const sent = await transmitJtty(raw, options);
    if (sent && box && box.value === raw) {
      box.value = "";
      updateTxPreview();
    }
    return sent;
  }

  async function transmitJtty(raw, options = {}) {
    if (state.txBusy) {
      showToast("JTTY transmitter is busy", true);
      return false;
    }
    if (!state.activeBand) {
      showToast("Select a JTTY band before TX", true);
      return false;
    }
    const plan = planForText(raw);
    if (!plan.ok) {
      showToast(plan.error, true);
      return false;
    }
    // TX Hz of this transmission; moving it from here on is for the next one.
    const txHz = state.txHz;
    state.txBusy = true;
    state.txAbort = false;
    setTxButtons();
    updateDecoderStatus();
    updatePill(elements["jtty-tx-state"], "TX STAGING", "is-warn");
    if (elements["jtty-tx-detail"]) elements["jtty-tx-detail"].textContent = "encoding";
    const summary = plan.messages.map((message) => message.text).join(" / ");
    let staged = null;
    let shown = false;
    let completed = false;
    try {
      while (state.configuring) await sleep(80);
      // Is there a radio to key at all?
      await pollRadioState();
      const obstacle = radioNotReadyForTx();
      if (obstacle) throw new Error(obstacle);
      await ensureAudio();
      // Always the same audio: VFO B puts it on dial + TX Hz.
      const pcm = codec.synthesizePcm(plan.messages, {
        sampleRate: SAMPLE_RATE,
        f0: TX_AUDIO_HZ,
        levelDbfs: txLevelDbfs(),
        padMs: TX_PAD_MS,
      });
      if (pcm.byteLength > MAX_STAGED_BYTES) throw new Error("JTTY message exceeds staged TX buffer");
      if (elements["jtty-tx-frames"]) elements["jtty-tx-frames"].textContent = `${plan.frames.length} · ${plan.seconds.toFixed(1)} s`;
      if (elements["jtty-tx-detail"]) elements["jtty-tx-detail"].textContent = "uploading";
      // The radio is asked how it stands while the audio goes up to the
      // ESP32; it is keyed only when both are done and the answer is recent.
      let splitError = null;
      const splitCheck = prepareSplitForTx(txHz).catch((error) => { splitError = error; return null; });
      staged = await stageDigitalPcm(pcm, "JTTY", () => splitError);
      let split = await splitCheck;
      if (state.txAbort) throw new Error("JTTY TX halted");
      if (splitError) throw splitError;
      if (Date.now() - split.at > SPLIT_CHECK_MAX_AGE_MS) split = await prepareSplitForTx(txHz);
      if (state.txAbort) throw new Error("JTTY TX halted");
      if (elements["jtty-staged-bytes"]) elements["jtty-staged-bytes"].textContent = `${Math.round(staged.bytes / 1024)} KiB`;
      if (elements["jtty-last-tx"]) elements["jtty-last-tx"].textContent = `${formatUtc()} · ${summary.slice(0, 48)}`;
      for (const message of plan.messages) appendQsoLine(formatUtc(), displayText(message.text), true);
      shown = true;
      updatePill(elements["jtty-tx-state"], "TX ON AIR", "is-bad");
      if (elements["jtty-tx-detail"]) elements["jtty-tx-detail"].textContent = `on air · ${txHz} Hz`;
      state.txOnAir = true;
      updateDecoderStatus();
      await playStagedDigitalPcm(staged, pcm.length, "JTTY");
      completed = true;
      rememberSent(String(raw).trim());
      updatePill(elements["jtty-tx-state"], "TX COMPLETE", "is-ok");
      if (elements["jtty-tx-detail"]) elements["jtty-tx-detail"].textContent = "complete";
      log(`JTTY TX complete (${plan.frames.length} frames, TX ${txHz} Hz, VFO B ${formatKHz(split.vfoBHz)} kHz): ${summary.slice(0, 120)}`);
    } catch (error) {
      if (staged && !completed) {
        try { sendAudioControl({ type: "digital_tx_stop" }); } catch { /* socket already gone */ }
      }
      // The lines are already in the pane: say that they did not go out in full.
      if (shown && !completed) appendQsoLine(formatUtc(), state.txAbort ? "(halted)" : "(not sent)", true);
      updatePill(elements["jtty-tx-state"], state.txAbort ? "TX HALTED" : "TX FAILED", state.txAbort ? "is-warn" : "is-bad");
      if (elements["jtty-tx-detail"]) elements["jtty-tx-detail"].textContent = state.txAbort ? "halted" : error.message;
      log(`JTTY TX failed: ${error.message}`, "bad");
      if (!state.txAbort) showToast(error.message, true);
    } finally {
      state.txBusy = false;
      state.txOnAir = false;
      state.txAbort = false;
      setTxButtons();
      updateDecoderStatus();
      // TX Hz or the dial was moved meanwhile: VFO B catches up now.
      if (state.splitReady && txVfoBHz() !== state.txVfoHz) scheduleTxVfo();
      window.setTimeout(() => {
        if (!state.txBusy) updatePill(elements["jtty-tx-state"], "TX IDLE", "is-idle");
      }, 1800);
    }
    return completed;
  }

  // %L: the QSO is over. The serial number advances whether or not a log
  // destination takes the record; a failed upload stays in the Log form.
  async function finishQso(call, sentExchange) {
    const clean = sanitizeCall(call);
    if (!clean) return;
    const received = String(elements["jtty-rcvd"]?.value || "").trim().toUpperCase();
    if (elements["jtty-serial"]) elements["jtty-serial"].value = String(Math.min(131071, serialNumber() + 1));
    saveSettings();
    renderMacroButtons();
    if (!isLogConfigured(state.qrzState)) {
      log(`QSO with ${clean} not logged: no log destination is configured`, "warn");
      return;
    }
    if (elements["jtty-log-call"]) elements["jtty-log-call"].value = clean;
    await submitLog(null, { sentExchange, receivedExchange: received });
  }

  function haltTransmit() {
    if (!state.txBusy) return;
    state.txAbort = true;
    try { sendAudioControl({ type: "digital_tx_stop" }); } catch { /* socket already gone */ }
    if (elements["jtty-halt"]) elements["jtty-halt"].disabled = true;
    log("JTTY transmit halted", "warn");
  }

  // ------------------------------------------------------------------ radio

  function populateBandControls() {
    const buttons = elements["jtty-band-buttons"];
    const select = elements["jtty-band-select"];
    if (buttons) {
      buttons.innerHTML = JTTY_BANDS.map((band) =>
        `<button type="button" data-band="${band.label}" class="${band.label === state.activeBand ? "is-active" : ""}" title="${(band.hz / 1000).toFixed(1)} kHz USB">${band.label.replace("m", "")}</button>`
      ).join("");
      buttons.addEventListener("click", (event) => {
        const button = event.target.closest("[data-band]");
        if (button) void selectBand(button.dataset.band);
      });
    }
    if (select) {
      select.innerHTML = `<option value="">Select band...</option>` + JTTY_BANDS.map(
        (band) => `<option value="${band.label}">${band.label} - ${(band.hz / 1000000).toFixed(6)} MHz</option>`
      ).join("");
      select.value = state.activeBand;
      select.addEventListener("change", () => void selectBand(select.value));
    }
  }

  async function selectBand(label) {
    const band = JTTY_BANDS.find((item) => item.label === label);
    if (!band) return;
    if (state.txBusy) {
      showToast("Wait for the transmission to end before changing band", true);
      if (elements["jtty-band-select"]) elements["jtty-band-select"].value = state.activeBand;
      return;
    }
    state.activeBand = band.label;
    if (elements["jtty-band-select"]) elements["jtty-band-select"].value = band.label;
    document.querySelectorAll(".jtty-band-button-row [data-band]").forEach((button) => {
      button.classList.toggle("is-active", button.dataset.band === band.label);
    });
    await configureRadioForJtty({ tuneHz: band.hz });
  }

  // ------------------------------------------------------------ split A→B
  //
  // VFO A receives on the dial. Every transmission is the same audio, tone 0
  // at TX_AUDIO_HZ; VFO B, the transmit VFO, is kept TX Hz - TX_AUDIO_HZ away
  // from the dial, so that tone 0 goes out at dial + TX Hz wherever TX Hz is
  // on the waterfall. The log needs nothing else: it records dial + TX Hz.

  function txVfoBHz(txHz = state.txHz, dialHz = state.dialHz) {
    const dial = Number(dialHz);
    const audio = Number(txHz);
    if (!Number.isFinite(dial) || dial <= 0 || !Number.isFinite(audio)) return NaN;
    return Math.round(dial + audio - TX_AUDIO_HZ);
  }

  // One CAT sequence of this page at a time, in the order they were asked for:
  // a band setup, VFO B following TX Hz and the check before a transmission
  // never interleave their commands.
  function queueRadio(job) {
    const run = state.radioQueue.then(job);
    state.radioQueue = run.catch(() => null);
    return run;
  }

  const CAT_MODE_DATA_U = "C";
  const CAT_MODE_NAMES = Object.freeze({
    1: "LSB", 2: "USB", 3: "CW-U", 4: "FM", 5: "AM", 6: "RTTY-L", 7: "CW-L", 8: "DATA-L",
    9: "RTTY-U", A: "DATA-FM", B: "FM-N", C: "DATA-U", D: "AM-N", E: "PSK", F: "DATA-FM-N",
  });

  async function catQuery(command, pattern) {
    let result;
    try {
      result = await post("/api/v1/cat", { command, expect_reply: true });
    } catch (error) {
      throw new Error(`The radio did not answer ${command} (${error.message})`);
    }
    const text = String(result?.response || "").trim();
    const reply = pattern.exec(text);
    if (!reply) throw new Error(`Unexpected CAT reply to ${command} ${text || "(none)"}`);
    return reply[1];
  }

  const queryVfoAHz = async () => Number(await catQuery("FA;", /^FA(\d{9});$/));

  // How the radio stands now, from its own CAT replies. The ESP32 does not
  // wait for the radio to confirm a setting and polls its state about once a
  // second, so /api/v1/state can still show what was true before a command.
  async function readSplitState() {
    const rxVfo = await catQuery("VS;", /^VS([01]);$/);
    const split = await catQuery("ST;", /^ST([01]);$/);
    const vfoAHz = await queryVfoAHz();
    const vfoBHz = Number(await catQuery("FB;", /^FB(\d{9});$/));
    const modeA = await catQuery("MD0;", /^MD0([0-9A-F]);$/);
    const modeB = await catQuery("MD1;", /^MD1([0-9A-F]);$/);
    return { rxVfo, split, vfoAHz, vfoBHz, modeA, modeB, at: Date.now() };
  }

  // What keeps this radio state from being keyed for JTTY, or "". VFO B being
  // off its frequency is not in here: that is this page's own setting.
  function splitObstacle(radio) {
    if (!radio) return "The radio state is unknown";
    // MD0 and MD1 are VFO A and VFO B only while VFO A is the selected one.
    if (radio.rxVfo !== "0") return "VFO B is selected";
    if (radio.modeA !== CAT_MODE_DATA_U) return `VFO A is in ${CAT_MODE_NAMES[radio.modeA] || "another mode"}, not ${JTTY_RADIO_MODE}`;
    if (radio.modeB !== CAT_MODE_DATA_U) return `VFO B is in ${CAT_MODE_NAMES[radio.modeB] || "another mode"}, not ${JTTY_RADIO_MODE}`;
    if (radio.split !== "1") return "Split is off";
    return "";
  }

  function splitMismatch(radio, dialHz, vfoBHz) {
    const obstacle = splitObstacle(radio);
    if (obstacle) return obstacle;
    if (Math.abs(radio.vfoAHz - dialHz) > VFO_MATCH_HZ) return `VFO A is on ${formatKHz(radio.vfoAHz)} kHz, not on ${formatKHz(dialHz)} kHz`;
    if (Math.abs(radio.vfoBHz - vfoBHz) > VFO_MATCH_HZ) return `VFO B is on ${formatKHz(radio.vfoBHz)} kHz, not on ${formatKHz(vfoBHz)} kHz`;
    return "";
  }

  // The radio has been found set for JTTY, with VFO B where this TX Hz needs it.
  function splitConfirmed(dialHz, txHz, vfoBHz) {
    state.splitReady = true;
    state.dialHz = dialHz;
    state.txVfoHz = vfoBHz;
    updateFrequencyUi();
    updatePill(elements["jtty-radio-config-state"],
      `${JTTY_RADIO_MODE} split A→B · dial ${formatKHz(dialHz)} kHz · TX ${txHz} Hz → VFO B ${formatKHz(vfoBHz)} kHz`, "is-ok");
  }

  function splitLost(reason) {
    state.splitReady = false;
    updateFrequencyUi();
    updatePill(elements["jtty-radio-config-state"], reason, "is-bad");
  }

  async function setVfoB(hz) {
    try {
      await post("/api/v1/radio/frequency", { frequency_hz: hz, vfo: "B" });
    } catch (error) {
      throw new Error(`VFO B could not be set (${error.message})`);
    }
  }

  // VFO B follows TX Hz once it rests: a drag over the waterfall moves it many
  // times a second.
  function scheduleTxVfo() {
    if (!state.splitReady) return;
    clearTimeout(state.txVfoTimer);
    state.txVfoTimer = setTimeout(() => {
      state.txVfoTimer = 0;
      void followTxVfo();
    }, TX_VFO_SETTLE_MS);
  }

  // Puts VFO B where TX Hz and the dial want it. The dial is asked of the
  // radio: the one from the state poll may be a second old.
  function followTxVfo() {
    return queueRadio(async () => {
      // A transmission has made sure of its own VFO B and must not be moved
      // while it lasts; transmitJtty() comes back here when it is over.
      if (!state.splitReady || state.txBusy) return false;
      try {
        const dialHz = await queryVfoAHz();
        const txHz = state.txHz;
        const vfoBHz = txVfoBHz(txHz, dialHz);
        if (vfoBHz !== state.txVfoHz) await setVfoB(vfoBHz);
        splitConfirmed(dialHz, txHz, vfoBHz);
        return true;
      } catch (error) {
        log(`VFO B did not follow TX Hz: ${error.message}`, "warn");
        return false;
      }
    });
  }

  // Before every transmission, on fresh CAT replies. VFO B is moved when it is
  // not where this TX Hz needs it (the dial was turned, an update was still on
  // its way): its frequency is this page's own setting. Anything else that is
  // off was changed on the radio or by another page: that is reported, not
  // undone.
  function prepareSplitForTx(txHz) {
    return queueRadio(async () => {
      let moves = 0;
      // TX Hz was moved a moment ago (a click on a station, then the macro key)
      // and VFO B has not followed yet: send it on its way first, and look once.
      const expected = txVfoBHz(txHz);
      if (state.splitReady && Number.isFinite(expected) && expected !== state.txVfoHz) {
        await setVfoB(expected);
        moves = 1;
      }
      let radio = await readSplitState();
      for (; ; moves += 1) {
        const obstacle = splitObstacle(radio);
        if (obstacle) {
          splitLost(`${obstacle}: select the JTTY band again`);
          throw new Error(`${obstacle}: select the JTTY band again`);
        }
        const vfoBHz = txVfoBHz(txHz, radio.vfoAHz);
        if (Math.abs(radio.vfoBHz - vfoBHz) <= VFO_MATCH_HZ) {
          splitConfirmed(radio.vfoAHz, txHz, radio.vfoBHz);
          return { dialHz: radio.vfoAHz, vfoBHz: radio.vfoBHz, at: radio.at };
        }
        if (moves >= 2) throw new Error(`VFO B stays on ${formatKHz(radio.vfoBHz)} kHz instead of ${formatKHz(vfoBHz)} kHz`);
        await setVfoB(vfoBHz);
        radio = await readSplitState();
      }
    });
  }

  // Receive-only preparation: nothing here keys the radio. The modes come
  // first because the FT-710 can move its dial when it leaves CW.
  async function applyJttySplit(dialHz, vfoBHz) {
    await post("/api/v1/radio/vfo/split", { mode: "OFF" });
    await post("/api/v1/radio/vfo/select", { vfo: "A" });
    await post("/api/v1/radio/mode", { mode: JTTY_RADIO_MODE, vfo: "A" });
    await post("/api/v1/radio/mode", { mode: JTTY_RADIO_MODE, vfo: "B" });
    await post("/api/v1/radio/frequency", { frequency_hz: dialHz, vfo: "A" });
    await post("/api/v1/radio/frequency", { frequency_hz: vfoBHz, vfo: "B" });
    await post("/api/v1/radio/vfo/select", { vfo: "A" });
    await post("/api/v1/radio/vfo/split", { mode: "A_TO_B" });
  }

  // Band button and Tune: DATA-U on both VFOs, VFO A on the dial, VFO B on the
  // transmit frequency, split A→B, wide data filter; then the audio.
  function configureRadioForJtty(options = {}) {
    const band = JTTY_BANDS.find((item) => item.label === state.activeBand);
    if (!band) return Promise.resolve(false);
    const generation = ++state.configGeneration;
    const tuneHz = Math.round(Number(options.tuneHz));
    const shouldTune = Number.isFinite(tuneHz) && tuneHz > 0;
    state.configuring = true;
    updatePill(elements["jtty-radio-config-state"], "Configuring", "is-warn");
    return queueRadio(async () => {
      // A later band or dial request has taken over: that one sets the radio.
      if (generation !== state.configGeneration) return false;
      state.splitReady = false;
      updateFrequencyUi();
      updatePill(elements["jtty-radio-config-state"], "Configuring", "is-warn");
      try {
        const radioState = await api("/api/v1/state");
        state.radio = radioState || state.radio;
        if (radioState?.radio_power !== "ON") throw new Error("Radio must be ON before selecting a JTTY band");
        const dialHz = shouldTune ? tuneHz : await queryVfoAHz();
        const txHz = state.txHz;
        const vfoBHz = txVfoBHz(txHz, dialHz);
        // The CAT setters are not confirmed: look at what the radio says, and
        // send the setup once more if it does not say what was asked for.
        let mismatch = "";
        for (let pass = 0; pass < 2; pass += 1) {
          await applyJttySplit(dialHz, vfoBHz);
          state.dialHz = dialHz;
          state.dialSetAt = Date.now();
          updateFrequencyUi();
          mismatch = splitMismatch(await readSplitState(), dialHz, vfoBHz);
          if (!mismatch) break;
        }
        if (mismatch) throw new Error(`The radio did not take the JTTY setup: ${mismatch}`);
        if (generation !== state.configGeneration) return false;   // the next request does the rest
        await post("/api/v1/radio/rf-sql-vr", { value: "RF" }).catch(() => null);
        await post("/api/v1/radio/dnr", { enabled: false }).catch(() => null);
        await post("/api/v1/radio/noise-blanker", { enabled: false }).catch(() => null);
        await post("/api/v1/radio/auto-notch", { enabled: false }).catch(() => null);
        await post("/api/v1/radio/filter", {
          width_code: JTTY_FILTER_WIDTH_CODE,
          shift_hz: 0,
          manual_notch_enabled: false,
          contour_enabled: false,
        }).catch(() => null);
        await ensureAudio();
        state.rxEnabled = true;
        initWorker();
        setRxUi();
        state.dialSetAt = Date.now();
        splitConfirmed(dialHz, txHz, vfoBHz);
        log(`Radio set for JTTY ${band.label}: ${JTTY_RADIO_MODE} split A→B, VFO A ${formatFrequencyDigits(dialHz)} Hz, VFO B ${formatFrequencyDigits(vfoBHz)} Hz (TX ${txHz} Hz)`);
        if (state.txHz !== txHz) scheduleTxVfo();   // TX Hz was moved meanwhile
        return true;
      } catch (error) {
        updatePill(elements["jtty-radio-config-state"], "Radio failed", "is-bad");
        log(`Radio configuration failed: ${error.message}`, "bad");
        showToast(error.message, true);
        return false;
      } finally {
        if (generation === state.configGeneration) state.configuring = false;
      }
    });
  }

  // Is there a radio to key at all? From the ESP32's state poll, in one
  // request; how VFOs, modes and split stand is asked of the radio itself
  // (prepareSplitForTx).
  function radioNotReadyForTx() {
    const radio = state.radio;
    if (!radio) return "Radio state is unknown: check the connection to the ESP32";
    if (radio.radio_power && radio.radio_power !== "ON") return "Radio is not on";
    return "";
  }

  async function pollRadioState() {
    try {
      const status = await api("/api/v1/state");
      state.radio = status;
      const mode = status?.mode || status?.operating_mode || "--";
      const freq = Number(status?.vfo_a_hz || status?.frequency_hz || status?.active_vfo_hz);
      // Right after this page has set the dial the poll still shows the old one.
      const settled = Date.now() - state.dialSetAt >= POLLED_DIAL_HOLD_MS;
      if (Number.isFinite(freq) && settled) {
        const turned = freq !== state.dialHz;
        state.dialHz = freq;
        updateFrequencyUi();
        if (turned) scheduleTxVfo();   // the dial was turned: VFO B goes with it
      }
      updatePill(elements["jtty-radio-state"], Number.isFinite(freq) ? `${formatKHz(freq)} kHz ${mode}` : mode, "is-ok");
    } catch {
      state.radio = null;
      updatePill(elements["jtty-radio-state"], "RADIO OFFLINE", "is-warn");
    }
  }

  async function tuneJttyDial(frequencyHz) {
    const hz = Math.round(Number(frequencyHz));
    if (!Number.isFinite(hz) || hz <= 0) {
      showToast("Invalid JTTY dial frequency", true);
      return;
    }
    if (!state.activeBand) {
      showToast("Select a JTTY band before tuning", true);
      return;
    }
    if (state.txBusy) {
      showToast("Wait for the transmission to end before tuning", true);
      return;
    }
    await configureRadioForJtty({ tuneHz: hz });
  }

  function tuneJttyDialInput() {
    void tuneJttyDial(parseDialMHz(elements["jtty-dial-mhz"]?.value));
  }

  function tuneJttyBandPreset() {
    const band = JTTY_BANDS.find((item) => item.label === state.activeBand);
    if (!band) {
      showToast("Select a JTTY band first", true);
      return;
    }
    if (elements["jtty-dial-mhz"]) elements["jtty-dial-mhz"].value = formatMHzInput(band.hz);
    void tuneJttyDial(band.hz);
  }

  // -------------------------------------------------------------- waterfall

  function pushWaterfallFromPcm(samples) {
    if (!state.wfCtx || !state.wfCanvas) return;
    const ratio = (state.rxRate || SAMPLE_RATE) / RX_WF_RATE;
    if (Number.isInteger(ratio) && ratio >= 1) {
      let accum = state.rxAccum;
      let count = state.rxAccumCount;
      const down = [];
      for (let i = 0; i < samples.length; i += 1) {
        accum += samples[i] / 32768;
        count += 1;
        if (count >= ratio) {
          down.push(accum / count);
          accum = 0;
          count = 0;
        }
      }
      state.rxAccum = accum;
      state.rxAccumCount = count;
      if (down.length) pushWaterfallSamples(down);
      return;
    }
    pushWaterfallSamples(Array.from(samples, (sample) => sample / 32768));
  }

  function buildWaterfall() {
    const canvas = elements["jtty-waterfall"];
    if (!canvas) return;
    const dpr = window.devicePixelRatio || 1;
    const rect = canvas.getBoundingClientRect();
    canvas.width = Math.max(1, Math.round(rect.width * dpr));
    canvas.height = Math.max(1, Math.round(rect.height * dpr));
    state.wfCanvas = canvas;
    state.wfCtx = canvas.getContext("2d");
    state.wfWindow = null;
    state.wfReal = null;
    state.wfImag = null;
    state.wfSpectrumDb = null;
    state.wfFloorDb = null;
    state.wfCeilDb = null;
    state.wfWriteAccumulator = [];
    if (state.wfCtx) {
      state.wfCtx.fillStyle = "#071016";
      state.wfCtx.fillRect(0, 0, canvas.width, canvas.height);
    }
  }

  function pushWaterfallSamples(samples) {
    if (!state.wfCtx || !state.wfCanvas) return;
    state.wfWriteAccumulator.push(...samples);
    while (state.wfWriteAccumulator.length >= WATERFALL_FFT_SIZE) {
      const chunk = state.wfWriteAccumulator.splice(0, WATERFALL_FFT_SIZE);
      drawWaterfallLine(chunk);
    }
  }

  function ensureWaterfallFft() {
    if (state.wfWindow?.length === WATERFALL_FFT_SIZE) return;
    state.wfWindow = new Float32Array(WATERFALL_FFT_SIZE);
    state.wfReal = new Float32Array(WATERFALL_FFT_SIZE);
    state.wfImag = new Float32Array(WATERFALL_FFT_SIZE);
    state.wfSpectrumDb = new Float32Array(WATERFALL_FFT_SIZE / 2);
    for (let i = 0; i < WATERFALL_FFT_SIZE; i += 1) {
      state.wfWindow[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (WATERFALL_FFT_SIZE - 1));
    }
  }

  function fftInPlace(real, imag) {
    const n = real.length;
    for (let i = 1, j = 0; i < n; i += 1) {
      let bit = n >> 1;
      for (; j & bit; bit >>= 1) j ^= bit;
      j ^= bit;
      if (i < j) {
        const tr = real[i];
        const ti = imag[i];
        real[i] = real[j];
        imag[i] = imag[j];
        real[j] = tr;
        imag[j] = ti;
      }
    }
    for (let len = 2; len <= n; len <<= 1) {
      const angle = -2 * Math.PI / len;
      const wLenR = Math.cos(angle);
      const wLenI = Math.sin(angle);
      for (let i = 0; i < n; i += len) {
        let wr = 1;
        let wi = 0;
        for (let j = 0; j < len / 2; j += 1) {
          const u = i + j;
          const v = u + len / 2;
          const vr = real[v] * wr - imag[v] * wi;
          const vi = real[v] * wi + imag[v] * wr;
          real[v] = real[u] - vr;
          imag[v] = imag[u] - vi;
          real[u] += vr;
          imag[u] += vi;
          const nwr = wr * wLenR - wi * wLenI;
          wi = wr * wLenI + wi * wLenR;
          wr = nwr;
        }
      }
    }
  }

  function sampledPercentile(values, ratio) {
    if (!values.length) return -120;
    const step = Math.max(1, Math.floor(values.length / 700));
    const sample = [];
    for (let i = 0; i < values.length; i += step) sample.push(values[i]);
    sample.sort((a, b) => a - b);
    return sample[clamp(Math.round((sample.length - 1) * ratio), 0, sample.length - 1)];
  }

  function waterfallColor(value) {
    const t = clamp(value, 0, 1);
    if (t < 0.28) {
      const q = t / 0.28;
      return [Math.round(5 + q * 10), Math.round(14 + q * 25), Math.round(30 + q * 74)];
    }
    if (t < 0.58) {
      const q = (t - 0.28) / 0.3;
      return [Math.round(15 + q * 28), Math.round(39 + q * 105), Math.round(104 + q * 118)];
    }
    if (t < 0.84) {
      const q = (t - 0.58) / 0.26;
      return [Math.round(43 + q * 197), Math.round(144 + q * 78), Math.round(222 - q * 160)];
    }
    const q = (t - 0.84) / 0.16;
    return [Math.round(240 + q * 15), Math.round(222 + q * 31), Math.round(62 + q * 70)];
  }

  function drawWaterfallLine(samples) {
    const ctx = state.wfCtx;
    const canvas = state.wfCanvas;
    if (!ctx || !canvas) return;
    ensureWaterfallFft();
    let mean = 0;
    for (let i = 0; i < WATERFALL_FFT_SIZE; i += 1) mean += samples[i] || 0;
    mean /= WATERFALL_FFT_SIZE;
    for (let i = 0; i < WATERFALL_FFT_SIZE; i += 1) {
      state.wfReal[i] = ((samples[i] || 0) - mean) * state.wfWindow[i];
      state.wfImag[i] = 0;
    }
    fftInPlace(state.wfReal, state.wfImag);
    for (let i = 0; i < state.wfSpectrumDb.length; i += 1) {
      const mag = Math.hypot(state.wfReal[i], state.wfImag[i]) / (WATERFALL_FFT_SIZE / 2);
      state.wfSpectrumDb[i] = 20 * Math.log10(mag + 1e-12);
    }
    const width = canvas.width;
    const height = canvas.height;
    const range = currentWaterfallRange();
    const image = ctx.getImageData(0, 0, width, Math.max(1, height - 1));
    ctx.putImageData(image, 0, 1);
    const row = ctx.createImageData(width, 1);
    const rowDb = new Float32Array(width);
    for (let x = 0; x < width; x += 1) {
      const freq = range.low + x * range.span / Math.max(1, width - 1);
      const bin = freq * WATERFALL_FFT_SIZE / RX_WF_RATE;
      const lower = clamp(Math.floor(bin), 0, state.wfSpectrumDb.length - 2);
      const frac = bin - lower;
      rowDb[x] = state.wfSpectrumDb[lower] * (1 - frac) + state.wfSpectrumDb[lower + 1] * frac;
    }
    const targetFloor = sampledPercentile(rowDb, 0.48) - 2;
    let targetCeil = sampledPercentile(rowDb, 0.985) + 5;
    if (targetCeil - targetFloor < 18) targetCeil = targetFloor + 18;
    state.wfFloorDb = state.wfFloorDb === null ? targetFloor : state.wfFloorDb * 0.86 + targetFloor * 0.14;
    state.wfCeilDb = state.wfCeilDb === null ? targetCeil : state.wfCeilDb * 0.8 + targetCeil * 0.2;
    const contrastRange = Math.max(12, state.wfCeilDb - state.wfFloorDb);
    for (let x = 0; x < width; x += 1) {
      const hot = clamp((rowDb[x] - state.wfFloorDb) / contrastRange, 0, 1);
      const [r, g, b] = waterfallColor(hot);
      const idx = x * 4;
      row.data[idx] = r;
      row.data[idx + 1] = g;
      row.data[idx + 2] = b;
      row.data[idx + 3] = 255;
    }
    ctx.putImageData(row, 0, 0);
  }

  // A click is taken as the middle of a signal; tone 0 sits 47 Hz below it.
  // When a station was decoded close by, its measured frequency is used.
  function toneZeroFromWaterfallEvent(event) {
    const hitbox = elements["jtty-waterfall-hitbox"];
    if (!hitbox) return DEFAULT_AUDIO_HZ;
    const rect = hitbox.getBoundingClientRect();
    const ratio = clamp((event.clientX - rect.left) / Math.max(1, rect.width), 0, 1);
    const range = currentWaterfallRange();
    const clicked = range.low + ratio * range.span;
    const guess = clicked - SIGNAL_SPAN_HZ / 2;
    let best = null;
    const now = Date.now();
    for (const label of state.callLabels.values()) {
      if (now - label.seen > CALL_LABEL_SECONDS * 1000) continue;
      const distance = Math.abs(label.freq - guess);
      if (distance <= 45 && (!best || distance < best.distance)) best = { distance, freq: label.freq };
    }
    return Math.round(best ? best.freq : guess);
  }

  // ----------------------------------------------------------------- events

  function wordAtSelection() {
    const selection = window.getSelection?.();
    return String(selection?.toString() || "").trim().toUpperCase().replace(/[^A-Z0-9/+\-]/g, "");
  }

  function bindEvents() {
    elements["jtty-rx-hz"]?.addEventListener("change", () => setRxHz(elements["jtty-rx-hz"].value));
    elements["jtty-tx-hz"]?.addEventListener("change", () => {
      if (state.txLock && elements["jtty-tx-lock"]) {
        elements["jtty-tx-lock"].checked = false;     // a TX frequency of its own unlocks it
        state.txLock = false;
      }
      setTxHz(elements["jtty-tx-hz"].value);
    });
    elements["jtty-tx-lock"]?.addEventListener("change", () => {
      state.txLock = Boolean(elements["jtty-tx-lock"].checked);
      if (state.txLock) setTxHz(state.rxHz);
      saveSettings();
    });
    elements["jtty-tx-to-rx"]?.addEventListener("click", () => setTxHz(state.rxHz));
    elements["jtty-ftol"]?.addEventListener("change", () => {
      state.toleranceHz = clamp(Number(elements["jtty-ftol"].value) || DEFAULT_TOLERANCE_HZ, 2, 500);
      configureDecoder();
      refreshNearFlags();
      saveSettings();
    });
    elements["jtty-lower-case"]?.addEventListener("change", () => {
      state.lowerCase = Boolean(elements["jtty-lower-case"].checked);
      saveSettings();
      for (const entry of state.messages.values()) {
        if (entry.row) entry.row.children[3].textContent = displayText(entry.text);
      }
    });
    ["jtty-tx-level", "jtty-profile", "jtty-exchange", "jtty-serial"].forEach((id) => {
      elements[id]?.addEventListener("change", () => {
        saveSettings();
        renderMacroButtons();
        updateTxPreview();
      });
    });
    elements["jtty-call-prefix"]?.addEventListener("change", () => {
      state.callPrefix = Boolean(elements["jtty-call-prefix"].checked);
      saveSettings();
      updateTxPreview();
    });
    ["jtty-dx-call", "jtty-next-call"].forEach((id) => {
      elements[id]?.addEventListener("input", () => {
        const input = elements[id];
        const start = input.selectionStart;
        input.value = sanitizeCall(input.value);
        if (start != null) input.setSelectionRange(start, start);
        if (id === "jtty-dx-call" && elements["jtty-log-call"]) {
          elements["jtty-log-call"].value = input.value;
          updateLogButton();
        }
        renderMacroButtons();
      });
    });
    elements["jtty-tune-dial"]?.addEventListener("click", tuneJttyDialInput);
    elements["jtty-dial-mhz"]?.addEventListener("keydown", (event) => {
      if (event.key === "Enter") tuneJttyDialInput();
    });
    elements["jtty-tune-preset"]?.addEventListener("click", tuneJttyBandPreset);
    elements["jtty-enabled"]?.addEventListener("change", async () => {
      state.rxEnabled = Boolean(elements["jtty-enabled"].checked);
      if (state.rxEnabled) {
        try {
          await ensureAudio();
          initWorker();
        } catch (error) {
          state.rxEnabled = false;
          showToast(error.message, true);
        }
      }
      setRxUi();
    });
    elements["jtty-clear-rx"]?.addEventListener("click", clearActivity);

    document.querySelectorAll?.("[data-macro-set]").forEach((button) => {
      button.addEventListener("click", () => selectMacroSet(button.dataset.macroSet));
    });
    elements["jtty-macros"]?.addEventListener("click", (event) => {
      const button = event.target.closest("[data-macro]");
      if (button && !button.disabled) void runMacro(Number(button.dataset.macro));
    });
    elements["jtty-macro-editor-rows"]?.addEventListener("change", (event) => {
      const input = event.target;
      const macros = currentMacros();
      if (input.dataset.macroLabel != null) macros[Number(input.dataset.macroLabel)].label = input.value.slice(0, 16);
      if (input.dataset.macroText != null) macros[Number(input.dataset.macroText)].text = input.value.slice(0, 120);
      saveSettings();
      renderMacroButtons();
    });
    elements["jtty-macro-restore"]?.addEventListener("click", () => {
      state.macros[state.macroSet] = cloneMacroSets()[state.macroSet];
      saveSettings();
      renderMacroButtons();
      renderMacroEditor();
      showToast(`${MACRO_SET_NAMES[state.macroSet]} macros restored`);
    });

    elements["jtty-send"]?.addEventListener("click", () => void sendMessageBox());
    elements["jtty-clear-tx"]?.addEventListener("click", () => {
      if (elements["jtty-message"]) elements["jtty-message"].value = "";
      updateTxPreview();
    });
    elements["jtty-halt"]?.addEventListener("click", haltTransmit);
    elements["jtty-message"]?.addEventListener("input", updateTxPreview);
    elements["jtty-message"]?.addEventListener("keydown", (event) => {
      if (event.key === "Enter" && !event.shiftKey) {
        event.preventDefault();
        void sendMessageBox();
      } else if (event.ctrlKey && (event.key === "ArrowUp" || event.key === "ArrowDown") && state.txHistory.length) {
        event.preventDefault();
        const step = event.key === "ArrowUp" ? 1 : -1;
        state.txHistoryIndex = clamp(state.txHistoryIndex + step, -1, state.txHistory.length - 1);
        elements["jtty-message"].value = state.txHistoryIndex < 0 ? "" : state.txHistory[state.txHistoryIndex];
        updateTxPreview();
      }
    });
    document.addEventListener?.("keydown", (event) => {
      if (event.key === "Escape" && state.txBusy) {
        event.preventDefault();
        haltTransmit();
        return;
      }
      const match = /^F([1-8])$/.exec(event.key);
      if (match && !event.ctrlKey && !event.altKey && !event.metaKey && !event.shiftKey) {
        event.preventDefault();
        if (!state.txBusy) void runMacro(Number(match[1]) - 1);
      }
    });

    elements["jtty-activity"]?.addEventListener("click", (event) => {
      const row = event.target.closest(".jtty-activity-row");
      if (!row || String(window.getSelection?.() || "").trim()) return;
      const entry = state.messages.get(Number(row.dataset.id));
      if (entry) selectStation(entry.sender?.call || "", entry.freq, entry.snr);
    });
    // Double-click a callsign: DX Call. Shift: add the word to Rcvd. Ctrl: Call next.
    const onWord = (event) => {
      const word = wordAtSelection();
      if (!word) return;
      if (event.shiftKey) {
        const input = elements["jtty-rcvd"];
        if (input) input.value = `${input.value} ${word}`.trim().slice(0, 24);
      } else if (event.ctrlKey || event.metaKey) {
        if (elements["jtty-next-call"]) elements["jtty-next-call"].value = sanitizeCall(word);
        renderMacroButtons();
      } else if (/[0-9]/.test(word) && /[A-Z]/.test(word)) {
        selectStation(word, NaN, NaN);
      }
    };
    elements["jtty-activity"]?.addEventListener("dblclick", onWord);
    elements["jtty-qso-text"]?.addEventListener("dblclick", onWord);
    elements["jtty-call-labels"]?.addEventListener("click", (event) => {
      const button = event.target.closest("[data-call]");
      if (button) selectStation(button.dataset.call, Number(button.dataset.freq), state.callLabels.get(button.dataset.call)?.snr);
    });

    elements["jtty-log-call"]?.addEventListener("input", () => {
      const input = elements["jtty-log-call"];
      const start = input.selectionStart;
      input.value = sanitizeCall(input.value);
      if (start != null) input.setSelectionRange(start, start);
      updateLogButton();
    });
    elements["jtty-log-grid"]?.addEventListener("input", () => {
      const input = elements["jtty-log-grid"];
      const start = input.selectionStart;
      input.value = sanitizeGrid(input.value);
      if (start != null) input.setSelectionRange(start, start);
    });
    elements["jtty-log-form"]?.addEventListener("submit", (event) => void submitLog(event));

    const applyPointer = (event, final) => {
      const hz = toneZeroFromWaterfallEvent(event);
      if (event.shiftKey) setTxHz(hz, { save: final });
      else setRxHz(hz, { save: final });
    };
    elements["jtty-waterfall-hitbox"]?.addEventListener("pointerdown", (event) => {
      state.waterfallDragging = true;
      try { elements["jtty-waterfall-hitbox"].setPointerCapture?.(event.pointerId); } catch { /* optional */ }
      applyPointer(event, false);
      event.preventDefault();
    });
    elements["jtty-waterfall-hitbox"]?.addEventListener("pointermove", (event) => {
      if (!state.waterfallDragging) return;
      applyPointer(event, false);
      event.preventDefault();
    });
    const finishWaterfall = (event) => {
      if (!state.waterfallDragging) return;
      state.waterfallDragging = false;
      applyPointer(event, true);
      try { elements["jtty-waterfall-hitbox"].releasePointerCapture?.(event.pointerId); } catch { /* optional */ }
      event.preventDefault();
    };
    elements["jtty-waterfall-hitbox"]?.addEventListener("pointerup", finishWaterfall);
    elements["jtty-waterfall-hitbox"]?.addEventListener("pointercancel", finishWaterfall);
    window.addEventListener("resize", () => buildWaterfall());
    window.addEventListener("beforeunload", () => closeAudio(false));
    window.addEventListener("freerig710-settings-changed", () => {
      applySharedStationSettings();
      renderMacroButtons();
      void loadLogStatus();
    });
    // The station identity and the log destinations are set in the main page,
    // usually in another tab: read them again when the operator comes back.
    window.addEventListener("focus", () => {
      if (Date.now() - state.logStatusRequestedAt >= LOG_STATUS_REFRESH_MIN_MS) void loadLogStatus();
    });
  }

  function tick() {
    if (elements["jtty-utc"]) elements["jtty-utc"].textContent = `${formatUtc()} UTC`;
    updatePill(elements["jtty-clock-state"], "UTC LIVE", "is-ok");
    renderLogPreview();
    tick.count = (tick.count || 0) + 1;
    if (tick.count % 8 === 0) renderCallLabels();
  }

  async function initPage() {
    cacheElements();
    loadSettings();
    applySharedStationSettings();
    renderWaterfallAxis();
    updateFrequencyUi();
    populateBandControls();
    buildWaterfall();
    renderMacroButtons();
    renderMacroEditor();
    bindEvents();
    setRxUi();
    setTxButtons();
    await loadLogStatus();
    renderMacroButtons();
    initAudioOwnerChannel();
    tick();
    setInterval(tick, 250);
    await pollRadioState();
    setInterval(pollRadioState, 1250);
    log("JTTY console ready");
  }

  const exported = Object.freeze({
    codec,
    constants: Object.freeze({
      SAMPLE_RATE,
      DEFAULT_AUDIO_HZ,
      DEFAULT_TOLERANCE_HZ,
      DEFAULT_TX_LEVEL_DBFS,
      TX_AUDIO_HZ,
      JTTY_RADIO_MODE,
      JTTY_FILTER_WIDTH_CODE,
      MAX_STAGED_BYTES,
      MAX_TX_FRAMES,
      SIGNAL_SPAN_HZ,
      SIGNAL_WIDTH_HZ,
    }),
    bands: JTTY_BANDS,
    defaultMacroSets: DEFAULT_MACRO_SETS,
  });

  if (typeof window !== "undefined") {
    window.FreeRig710API = Object.freeze({ api, post, apiUrl, websocketUrl });
    window.FT710_JTTY = exported;
  }

  if (typeof document !== "undefined" && document.addEventListener) {
    document.addEventListener("DOMContentLoaded", () => {
      void initPage().catch((error) => {
        console.error(error);
        showToast(error.message || String(error), true);
      });
    });
  }
})();
