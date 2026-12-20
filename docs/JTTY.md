# JTTY operating console

FreeRig710 includes a browser console for **JTTY**, the keyboard-to-keyboard mode introduced with WSJT-X 3.2. JTTY is meant for the kind of contacts RTTY is used for — ragchews and RTTY-style contest exchanges — with forward error correction and a much lower decoding threshold. It has no timed T/R periods: a station transmits when the operator sends a line, as in RTTY.

The browser decodes the FT-710 USB receive audio locally, in a Worker, and generates 48 kHz transmit audio. The ESP32 stages that PCM in PSRAM and owns PTT during playback through the existing guarded staged digital TX path, exactly as for RTTY. Nothing in the firmware knows about JTTY except the log mode (see [Logging](#logging)).

JTTY is still in beta upstream. The on-air format has been the same from WSJT-X 3.2.0-rc1 to 3.3.0-beta13 (the version this console follows), but operating conventions and frequencies may still change.

## Signal

| | |
|---|---|
| Modulation | 4-GFSK, continuous phase, BT 2.0, modulation index 1 |
| Symbol rate and tone spacing | 31.25 baud, 31.25 Hz |
| Occupied bandwidth | about 127 Hz |
| Frame | 13 sync + 46 data symbols, 1.888 s |
| Payload | 34 bits per frame (32-bit source word, one reserved bit, end-of-message bit) |
| Error control | CRC-12, then a tail-biting rate-1/2 convolutional code, constraint length 10 |
| Message | 1 to 16 frames, up to 80 characters; the last frame carries the end-of-message bit |
| Sideband | USB; the frequency of a signal is that of its lowest tone |

A frame carries a callsign with a standard phrase (`CQ K1ABC CQ`, `K1ABC TU`, `TU NOW K1ABC`, ...), a contest exchange (`599 123`, `599 MA`, `1D EMA`, a grid, ...), one of 18 control phrases (`AGN?`, `QSL TU`, ...) or five characters of free text. The console picks the shortest packing by itself: type the text, and the frame counter shows what it costs.

## Radio setup

No band is selected when the page opens, and nothing is sent to the radio until one is. Selecting a band configures the FT-710 for **DATA-U in split A→B** with the wide data filter: VFO A receives on the band's JTTY dial frequency, VFO B is the transmit VFO (see [Split operation](#split-operation)). The page then claims the audio WebSocket and starts decoding. DNR, the noise blanker, the auto notch and the contour are switched off, as for the other digital consoles.

Dial frequencies (USB), as suggested by WSJT-X 3.3.0-beta13:

| Band | kHz | Band | kHz |
|---|---|---|---|
| 160 m | 1839 | 17 m | 18104 |
| 80 m | 3572 | 15 m | 21090 |
| 40 m | 7078 | 12 m | 24920 |
| 30 m | 10140 | 10 m | 28090 |
| 20 m | 14090 | 6 m | 50160 |

Use the **Dial MHz** field and **Tune** to go where the activity is; **Preset** returns to the table value. Both repeat the whole setup on the new dial.

**RX Hz** and **TX Hz** (200 to 2900 Hz) say where the lowest tone is above the dial: the RF frequency is the dial plus that value. With **Lock** on, TX follows RX. The waterfall shows 200 to 3000 Hz with the receive (green) and transmit (red) passbands.

### Split operation

The console works the radio in split, as the FT8 and JS8 consoles do and as WSJT-X does with its *Rig* split setting. The transmit audio never moves: the lowest tone of every transmission is at 1500 Hz, and VFO B is set to `dial + TX Hz − 1500 Hz`, so that the tone goes out at `dial + TX Hz`. With TX Hz at 2210 Hz on a dial of 14090.000 kHz, VFO B is on 14090.710 kHz and the lowest tone on 14092.210 kHz.

- TX Hz can be anywhere RX Hz can be, also near the edges of the passband.
- The audio harmonics of the tones start at 3 kHz, at the edge of the transmit filter or beyond it.
- The **TX level** found once holds for every TX Hz.

The price is at the band edges: with a dial closer than 1.3 kHz to the lower edge of a band and a TX Hz below 1500 Hz, VFO B can lie outside the band although the signal itself would be inside, and the radio then does not transmit. The dial frequencies of the table are far from that.

VFO B follows TX Hz a quarter of a second after it stops moving, and it follows the dial, also when the dial is turned on the radio. **TX VFO B** under the waterfall and the line under the controls show where it is; `--` means that the radio has not been set up, or that a transmission found it changed (see below).

The ESP32 does not wait for the radio to confirm a setting, and its state poll is about a second behind. The page therefore asks the radio itself (`VS`, `ST`, `FA`, `FB`, `MD0` and `MD1` queries through `/api/v1/cat`):

- after a band setup: if the radio does not answer what was asked for, the setup is sent once more, and the band is reported as failed if that does not help;
- before every transmission, while the audio is uploaded to the ESP32. The radio is keyed only if it receives on VFO A, split is on and both VFOs are in DATA-U. If VFO B is not where TX Hz needs it (the dial was turned a moment ago, VFO B was moved on the radio), it is put there and the radio is asked again.

Anything else that is off — split switched off, another mode, VFO B selected — was changed on the radio or from another page. The transmission is then refused with the reason, the text stays in the Tx box, and the page does not undo the change by itself: select the band again, or press **Tune** to repeat the setup on the dial shown in **Dial MHz**.

The page sends nothing to the radio while it transmits. A TX Hz moved during a transmission is for the next one; VFO B follows when the transmission is over.

The radio stays in split when you leave the page, as after FT8 or JS8: switch split off on the main page or on the radio before you transmit in another mode by hand.

The page uses the shared station settings (call, grid, ESP32 backend, Log destinations) from the main Settings dialog.

## Receiving

The decoder searches the whole passband all the time; **Band Activity** lists every message it finds with UTC, signal-to-noise ratio (dB in 2500 Hz, as WSJT-X reports it) and audio frequency. A message grows on its line frame by frame, about every two seconds; the cursor at its end disappears when the last frame has arrived.

- **RX Frequency** repeats the messages within **F Tol** of RX Hz, together with your own transmissions. Signals there and frames that continue a message already being received pass a slightly lower sync threshold.
- `...` inside a message marks a frame that was not decoded. A message whose end never arrived is shown dimmed. CQ calls are green, lines with your call red.
- Idle filler frames (`<<<<<`, sent by WSJT-X while the operator is not typing) are received but not shown.
- Callsign labels above the waterfall show who was heard where during the last minute, in the same colours.
- Click a line or a label to move RX (and TX, when locked) to that station and put its call into **DX Call**. Click the waterfall on a signal to tune to it; Shift+click moves TX only.
- Double-click a callsign in the text to make it the DX Call; Shift+double-click appends the word to **Rcvd**; Ctrl+double-click puts it into **Call next**.

In simulation with white noise the receiver decodes about half of the frames at -17 dB, nine in ten at -16 dB and practically all from -15 dB up; two stations of similar strength on top of each other are both decoded. It does not subtract decoded signals: a station 6 dB or more below another one less than about 80 Hz away is usually lost while the two overlap.

## Transmitting

Type into the Tx box and press **Enter** (or **Send**). The frame counter shows the number of frames and the duration before you send. Text is upper-cased; the 64 characters of the JTTY alphabet are letters, digits, space and `+-./?!"#$%,&*()_'=[]{}<>|:;`.

- A text longer than one message (80 characters, 16 frames) is sent as several messages back to back in one transmission, split between words. Shift+Enter starts a new message at that point.
- One transmission is limited to 64 frames (121 s), the size of the ESP32 staged buffer and of its TX lease.
- **Halt TX** or **Esc** stops a transmission. Ctrl+Up/Down recall earlier lines.
- **TX level** is the peak level of the audio sent to the radio. JTTY is a constant-envelope, 100 % duty-cycle signal: start with low RF power, keep ALC at or below its onset and check the signal on a dummy load first. Because of the split the audio is the same for every TX Hz, so the setting does not have to be checked again after moving TX Hz.

Unlike WSJT-X 3.3, the console does not transmit while you type: the ESP32 plays a staged waveform, so a transmission is complete before it starts and no filler frames are sent. The receiving side sees no difference.

## Macros

**F1** to **F8** (keys or buttons) run the macros of the selected set. **Run** and **S&P** are the contest sets, **Chat** is for conversation. A macro's text is appended to the Tx box; these tokens are replaced:

| Token | Replaced by |
|---|---|
| `%M` | my call |
| `%H` | DX Call |
| `%Q` | Call next |
| `%E` | my exchange (see below) |
| `%N` | serial number |
| `%G` | my grid, four characters |
| `%R` | signal report for the DX Call, from the last decode |
| `%[` `%]` | start of the over; `%]` sends the Tx box at once |
| `%L` | log the QSO with the DX Call and advance the serial number |

A macro without `%]` only fills the Tx box, so that you can go on typing (Chat F2 opens an over with the two calls, F3 closes and sends it). Macros with `%H` or `%L` need a DX Call, those with `%Q` a Call next. `TU NOW %Q %E%L` logs the QSO in hand and starts the next one: its exchange takes the next serial number and Call next becomes the DX Call.

In the Chat set, **MyCall: prefix** puts `MYCALL: ` in front of a text that does not name your call, as WSJT-X does, so that the other side knows who is typing.

**Edit macros** changes the labels and texts of the current set; they are kept in the browser. **Restore defaults** brings back the WSJT-X 3.3 texts.

### Contest exchange

**Contest** selects how exchanges are packed and what `%E` sends:

- **None**: `%E` is the serial number (`001`). JTTY sends no signal report; type `599` yourself if you want it on the air.
- **RTTY Roundup**: `%E` is the **Exchange** field (a state or province) or, when that is empty, the serial number; `599 5` is sent as the serial `599 005`.
- **Field Day**: `%E` is the Exchange field, class and section (`1D EMA`).

## Logging

The **Log QSO** panel works like the one of the other consoles and submits through the ESP32 to the enabled shared Log destinations. A JTTY contact is logged the way WSJT-X logs it, as ADIF `MODE=MFSK` with `SUBMODE=JTTY`; GridTracker receives mode `JTTY`. Frequencies are those of the lowest tone (dial plus TX Hz, dial plus RX Hz). The exchange sent and the text of the **Rcvd** field go into the comment (`SENT 001 RCVD 012`), because the shared log record has no contest fields.

The firmware must know the mode: build and flash the firmware of this source tree (`components/web_api/control_api.c`). An older firmware answers `frequency/mode cannot be mapped to QRZ ADIF`, and the console says so. Everything else on the page works with the older firmware.

## Implementation

| File | Role |
|---|---|
| `frontend/jtty.html`, `jtty-page.js`, `jtty-page.css` | the console |
| `frontend/console-common.css` | the look it shares with the JS8 and RTTY consoles |
| `frontend/jtty-codec.js` | source codec, CRC-12, convolutional encoder, automatic text packing, macros, GFSK modulator |
| `frontend/jtty-rx.js` | streaming multi-signal receiver |
| `frontend/jtty-worker.js` | runs the receiver off the UI thread |

The receiver resamples to 8 kHz, keeps a complex spectrogram in steps of an eighth of a symbol, searches every frequency for the 13 sync tones (coherently over the sync block), refines time and frequency on the samples, and decodes with a tail-biting list Viterbi decoder over single symbols and over coherent blocks of two and four symbols. A decoded frame must pass the CRC, the source grammar and a check against the received signal; frames that are shifted views of a stronger frame are recognized and dropped. Frames are stitched into messages by time and frequency.

The codec and the receiver are FreeRig710's own JavaScript, written from the WSJT-X sources (`lib/jtty`) and therefore GPL-3.0-or-later; see [../THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md).

Tests:

```sh
node tests/test_jtty_codec.js   # reference frames and encoder vector of WSJT-X, text packing, macros, modulator
node tests/test_jtty_modem.js   # transmit audio through noise into the receiver
node tests/test_jtty_page.js    # page contract, frequencies, macros, transmit planning, logging, split A→B on a simulated radio
```

The Windows `tools/serve_gui.exe` bundles the frontend; rebuild it with `tools/build_windows_webserver.bat` to include this console.
