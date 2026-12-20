# Architecture

FreeRig710 moves the old Raspberry Pi responsibilities into the ESP32-P4 firmware and the browser.

## Firmware components

- `board` — fixed Waveshare ESP32-P4-NANO board wiring.
- `network_eth` — Ethernet, DHCP, mDNS and SNTP.
- `tc358743` — HDMI/DVI receiver and EDID/CSI transmitter configuration.
- `video_capture` — ESP32-P4 CSI capture and recovery.
- `video_jpeg` — hardware JPEG/MJPEG path.
- `ft710_usb` — USB host topology enumeration and Full-Speed host workaround.
- `ft710_cat` — CP2105 CAT-2/AUX transport and radio state polling/control.
- `ft710_audio` — UAC1 receive stream.
- `ft710_audio_tx` — UAC1 transmit stream.
- `freerig_config` — NVS station/logging/memory metadata.
- `freerig_memories` — FT-710 memory synchronization.
- `web_api` — HTTP API, MJPEG, bidirectional audio WebSocket, QRZ logging, the persistent WSJT-X/GridTracker UDP transport and FT8 TX services.

## Frontend

- `index.html`, `app.js`, `styles.css` — main station UI.
- `ft8.html`, `ft8-page.js`, `ft8.js`, `ft8-page.css` — FT8 operating console.
- `ft8-worker.js` — FT8 RX/TX codec worker and waveform preparation.
- `ft8-qso-machine.js` — QSO state machine.
- `ft8-logbook.js` — local ADIF/IndexedDB worked/QSO database and QRZ sync support.
- `ft8-decode-rules.js` — FT8 filter/color rule matching.
- `ft8-geo.js` — compact offline Maidenhead geography index.
- `console-common.css` — look shared by the JS8, RTTY and JTTY consoles (header, waterfall block, band row, control cells, panels, log), with the sizes and colours of the FT8 console; each of the three pages loads it between `styles.css` and its own `*-page.css`, which keeps only what belongs to that mode.
- `js8.html`, `js8-page.js`, `js8-page.css` — native browser JS8 operating console.
- `vendor/js8/` — vendored JS8 WASM codec assets from wfweb/JS8Call-improved.
- `rtty.html`, `rtty-page.js`, `rtty-page.css` — RTTY operating console.
- `jtty.html`, `jtty-page.js`, `jtty-page.css` — JTTY operating console.
- `jtty-codec.js`, `jtty-rx.js`, `jtty-worker.js` — JTTY codec/modulator and streaming receiver, run in a Worker (GPL-3.0-or-later, based on WSJT-X code).
- `winlink.html` — browser Winlink/ARDOP console adapted from DL2MAN's ARDOP Winlink work.
- `settings.js` — shared station/backend settings used by Radio, FT8, JS8 and Winlink.
- `audio-worklet.js` — shared browser audio processing.
- `cw.js`, `sstv.js` — auxiliary browser modes.

## Radio audio ownership

The ESP32 serves one `/api/v1/audio/ws` session at a time; a new connection takes the audio over from the previous one. Pages in the same browser announce a take-over on the `freerig710-audio-owner-v1` BroadcastChannel, and the page that holds the audio closes its socket when it sees the claim.

In the firmware a session is identified by its socket number and a generation counter (`s_audio_ws_generation` in `web_api/control_api.c`). The socket number alone is not enough: lwIP hands the number of a connection that just closed to the next one, so the sender task of the old session could mistake the new session for its own. Only the sender that holds `s_audio_ws_reader_mutex` reads the RX PCM stream, because a FreeRTOS stream buffer allows a single blocked reader.

The RTTY, JS8 and JTTY consoles wait after their claim until `/api/v1/ft8/status` reports `audio_ws_connected: false` (1.5 s at most), plus 250 ms, before they connect. The FT8 console waits a fixed 120 ms; the main page and Winlink connect as soon as their audio is set up.

`tests/test_audio_ws_handover.py` replays hand-overs against the firmware functions in a host simulation; `tests/test_console_audio_handover.js` covers the console pages.

## Important API paths

```text
/api/v1/state
/api/v1/radio/*
/api/v1/memories/*
/api/v1/qrz/*
/api/v1/ft8/*
/api/v1/audio/ws
/video.mjpeg
/video.jpg
```

Apache should proxy only the API/audio/video paths. `index.html`, `ft8.html`, `js8.html` and `winlink.html` are static files served directly from the web root.
