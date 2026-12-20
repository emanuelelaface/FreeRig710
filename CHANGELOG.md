# Changelog

## Unreleased

- New **JTTY** operating console (`jtty.html`) for the keyboard-to-keyboard mode of WSJT-X 3.2 and later: multi-signal browser decoder, staged digital transmit, function-key macros (Run, S&P and Chat sets), contest exchanges, callsign labels on the waterfall and the shared Log QSO panel. See [docs/JTTY.md](docs/JTTY.md).
- The JTTY console works the radio in **split A→B**, as the FT8 and JS8 consoles do. The transmit audio is always the same, lowest tone at 1500 Hz, and VFO B is kept at `dial + TX Hz − 1500 Hz`: TX Hz can be anywhere on the waterfall (200 to 2900 Hz) and the TX level does not depend on it. VFO B follows TX Hz and the dial. After a band setup and before every transmission the page asks the radio itself (`/api/v1/cat` queries) how VFOs, modes and split stand; it moves VFO B if needed and refuses to transmit, with the reason, when the radio is no longer as the band button left it. Frontend only; `tests/test_jtty_page.js` runs the sequences against a simulated radio.
- Firmware: the Log accepts mode `JTTY` and writes ADIF `MODE=MFSK`, `SUBMODE=JTTY`. The ESP32 must be rebuilt and flashed for JTTY logging.
- The JTTY codec and receiver are GPL-3.0-or-later (based on WSJT-X code); see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
- Fixed, firmware: the ESP32 rebooted when a browser tab took the radio audio over within about 100 ms of another tab releasing it, for example audio enabled on the main page, then RTTY and a band. The new connection usually got the socket number the old one had just released, the sender task of the old connection took it for its own, and two tasks ended up reading the RX PCM stream buffer, which FreeRTOS answers with an assertion. An audio session is now identified by a generation as well as by its socket number, one sender at a time reads the PCM stream, and a WebSocket CLOSE no longer leaves a second, late close behind that could drop the connection of the tab taking over. The ESP32 must be rebuilt and flashed. See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md#radio-audio-ownership).
- Fixed, RTTY, JS8 and JTTY consoles: before connecting, the page waits until the previous owner has released the radio audio. This also keeps firmware without the fix above from rebooting when one of these consoles takes the audio over.
- The JS8, RTTY and JTTY consoles share one look, the one of the FT8 console: `frontend/console-common.css` styles every part the three pages have in common (header and status pills, waterfall block, band row, control cells, the two panels, Log, diagnostics) with the type scale, cell sizes and colours of `ft8-page.css`. Visible changes: JS8 band buttons read `160 … 6` like the others; status pills use the same wording on the three pages, the one of the static pages and of FT8 (`AUDIO OFF`, `AUDIO RX 48K`, `RX ON`, `UTC LIVE`); waterfall titles read `Waterfall · 200–3000 Hz`; switches, inputs and readouts sit in the same 48 px cells; decoded text is monospace everywhere; the Log card has one layout; the panels are two equal columns down to a 980 px wide window (the same steps as FT8). `tests/test_console_common_style.js` keeps the three pages on the shared stylesheet. In the FT8 console the RX Freq, TX VFO B and RX Level readouts now line up with the cells next to them; nothing else changed there.
- Fixed, RTTY and JS8 consoles: the page requested `/api/v1/log/status` in an endless loop whenever the ESP32 reported a station callsign or grid. The log status is now read when the page loads, when the shared settings change and when the operator returns to the tab.

## 1.0 — 2026-08-20

First public ESP32-P4 release, promoted from the validated FT8.6.5.22 engineering baseline.

Highlights:

- Waveshare ESP32-P4-NANO implementation replaces the old Raspberry Pi runtime.
- Direct FT-710 CAT-2 control and bidirectional UAC1 audio over USB Host.
- TC358743 DVI/HDMI-to-CSI capture with 800×480 MJPEG video.
- Integrated main radio web console.
- Integrated FT8 waterfall/decoder, QSO sequencing and staged RF TX.
- Any valid Band Activity message can start a QSO attempt, not only CQ rows.
- CQ Enable prepares CQ and arms TX.
- QRZ Logbook upload/import/sync and local worked database.
- Offline Maidenhead geography and worked/new DXCC/country/call highlighting.
- Country alias normalization for QRZ/GeoNames differences.
- Compact Band Activity columns: UTC, SNR, MESSAGE, CALL, LOCATION, WORKED.
- Apache same-origin HTTPS deployment with form/session authentication.
- Printable top/bottom STL enclosure files and complete public documentation.
