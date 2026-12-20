"use strict";

// FreeRig710 JTTY receive worker: runs the streaming JTTY decoder off the UI
// thread. The page posts the FT-710 receive audio (48 kHz Int16 PCM) and gets
// back message updates as frames are decoded.
//
//   page -> worker
//     { type: "init", sampleRate, options }     create/reset the receiver
//     { type: "configure", options }            rxHz, toleranceHz, lowHz, highHz
//     { type: "pcm", buffer }                   ArrayBuffer of Int16 samples (transferred)
//     { type: "silence", samples }              keep the time base running without audio (TX)
//     { type: "reset" }                         drop all receive state
//   worker -> page
//     { type: "ready", version }
//     { type: "update", message }               see Receiver.emit in jtty-rx.js
//     { type: "frame", frame }                  every accepted frame (diagnostics)
//     { type: "stats", seconds, load, ... }     about once per second of audio
//     { type: "error", message }
const ASSET_VERSION = "1.0-jtty2";
importScripts(`jtty-codec.js?v=${ASSET_VERSION}`, `jtty-rx.js?v=${ASSET_VERSION}`);

const { Receiver, FS } = self.FT710_JTTY_RX;
let receiver = null;
let sampleRate = 48000;
let busyMs = 0;
let lastStatsSeconds = 0;

function createReceiver(options = {}) {
  receiver = new Receiver({
    update: (message) => self.postMessage({ type: "update", message }),
    frame: (frame) => self.postMessage({
      type: "frame",
      frame: {
        time: frame.time, freq: frame.freq, snr: frame.snr, text: frame.text, eom: frame.eom,
        rung: frame.rung, rank: frame.rank, syncDb: frame.syncDb, syncHits: frame.syncHits,
        coherentSync: frame.coherentSync, coherence: frame.coherence, unstable: frame.unstable,
        symbolErrors: frame.symbolErrors, sticky: frame.sticky,
      },
    }),
  }, { ...options, sampleRate });
  busyMs = 0;
  lastStatsSeconds = 0;
}

function feed(samples) {
  if (!receiver) createReceiver();
  const started = performance.now();
  receiver.feed(samples);
  busyMs += performance.now() - started;
  const seconds = receiver.seconds;
  if (seconds - lastStatsSeconds >= 1) {
    const span = seconds - lastStatsSeconds;
    self.postMessage({
      type: "stats",
      seconds,
      load: busyMs / (span * 1000),
      candidates: receiver.stats.candidates,
      attempts: receiver.stats.attempts,
      frames: receiver.stats.frames,
      active: receiver.active.length,
    });
    busyMs = 0;
    lastStatsSeconds = seconds;
  }
}

self.onmessage = (event) => {
  const message = event.data || {};
  try {
    switch (message.type) {
      case "init":
        sampleRate = Math.round(Number(message.sampleRate) || 48000);
        createReceiver(message.options || {});
        self.postMessage({ type: "ready", version: ASSET_VERSION, internalRate: FS });
        break;
      case "configure":
        if (!receiver) createReceiver(message.options || {});
        else receiver.configure(message.options || {});
        break;
      case "pcm":
        feed(new Int16Array(message.buffer));
        break;
      case "silence":
        feed(new Int16Array(Math.max(0, Math.min(sampleRate * 2, Math.round(Number(message.samples) || 0)))));
        break;
      case "reset":
        if (receiver) {
          receiver.end();
          receiver.reset(sampleRate);
          lastStatsSeconds = 0;
          busyMs = 0;
        }
        break;
      default:
        break;
    }
  } catch (error) {
    self.postMessage({ type: "error", message: error?.message || String(error) });
  }
};
