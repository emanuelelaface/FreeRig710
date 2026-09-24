# FT8 operating console

![FT8 console](images/ft8-console.png)

FreeRig710 includes its own browser FT8 console. It is not a noVNC view of WSJT-X.

## Processing split

### Browser

The browser receives 48 kHz FT-710 USB audio from the ESP32, builds 15-second FT8 slots, performs decode work in a Web Worker, maintains Band Activity, the QSO state machine, offline geography, worked/logbook indexes and the operator UI.

### ESP32-P4

The ESP32 validates radio state, synchronizes UTC, owns PTT/deadlines, receives the complete staged 48 kHz TX waveform and feeds the FT-710 UAC1 output. It can refuse TX when the expected A/B DATA-U split/frequencies/power/audio/clock conditions are not satisfied.

## Waterfall

The operating waterfall covers approximately 200–3000 Hz. Clicking it moves the TX audio cursor/DF. **TX VFO B** mirrors the frequency shown on the FT-710 display. The transmitted FT8 tone remains at `dial + TX DF`; the staged waveform is centered at 1500 Hz, so the VFO-B dial is intentionally `dial + TX DF - 1500 Hz`.

## Band Activity

Columns are deliberately compact:

```text
UTC | SNR | MESSAGE | CALL | LOCATION | WORKED
```

`DT` and `DF` remain in the decoded row data for filtering/QSO/frequency logic but are hidden from the fixed columns; they are available from row context/tooltip.

A single click on **any valid decoded message**, not only `CQ`, selects the station and prepares the QSO, including its callsign, frequency, slot parity, report and next message. Band Activity, RX Activity and GridTracker Reply use the same selection behavior. **Auto-arm TX on station selection** is on by default and saved in this browser. Turn it off to prepare the QSO without enabling TX, then press **Enable TX** when ready.

An automatically decoded callsign cannot steal an already-active QSO. An explicit operator selection of another station safely halts the old automatic sequence before selecting the new station; arming it follows the auto-arm preference. Changing the preference does not stop TX that is already enabled; use **Halt TX** to stop it.

When a Chromium-based browser restores FT8 after leaving the tab in the background, the page first reconciles the ESP32 TX state, reconnects stale audio and probes the codec Web Worker. A Band Activity click waits for that recovery to finish; an unresponsive Worker or a stale decode operation is recreated automatically, without requiring a forced page reload.

If TX or Tune is still running on a healthy connection, recovery preserves it and defers radio verification until RX. A VFO mismatch must be confirmed by fresh CAT queries before recovery reapplies the band configuration. New TX starts wait for recovery, and connection/configuration failures display their original error detail. This recovery works with the existing firmware.

Band Activity selection tracks a press on the stable table body through pointer release. Consequently a physical trackpad click remains valid even if an incoming decode or QSO update redraws the row while the button is held; pointer movement beyond the click tolerance is treated as scrolling and does not select a station.

## Location

When a decode contains a Maidenhead locator, the offline geography index can show:

- continent;
- country;
- region/admin area;
- representative nearby city.

The city is an estimate derived from the Maidenhead area, not the station's exact position, and is shown with `~` where appropriate. Geography learned from a locator is cached per callsign for later report/RR73/73 messages that do not repeat the grid.

## Worked status and colors

The local logbook can mark rows as worked, new call, new country, new DXCC or related band-specific states. Color rules are priority-based and can be edited from the **Colors** section.

Default logic gives new DXCC/new country a higher priority than ordinary CQ, so a CQ from a genuinely new entity/country is visually distinct from a normal green CQ.

Country names from QRZ/ADIF/offline geography are normalized before comparison. Broad country normalization is independent from DXCC: for example England and Scotland belong to the UK country family for `NEW COUNTRY`, while they can still be separate DXCC entities.

## Band selection

Choosing a band configures the FT-710 for integrated FT8 operation and sets the standard dial frequency stored in `ft8.html`. The page reports the band ready only after it has observed the requested VFO A, VFO B, DATA-U modes and A→B split in the radio state; a failed first application is retried once. 60 m and 4 m are explicitly marked regional.

## Receiver controls

- **Monitor** starts/stops FT8 receive processing.
- **Auto RF Gain** adjusts FT-710 RF gain toward the **RX Target**; the visible gain readout has fixed-width typography so it does not jump while learning/updating.
- Disabling Auto RF Gain enables the manual RX RF Gain slider.
- **RX Filters** filters the decode list without changing the decoder core.

## Calling CQ

**Enable CQ** prepares the CQ sequence **and arms TX**; it is not only a message-preparation button. The CQ preview shows the message that will be sent.

## Calling a decoded station

Select the desired Band Activity or RX Activity row, or select its decode in GridTracker. FreeRig710 prepares the QSO and attempts to arm TX if **Auto-arm TX on station selection** is on. Otherwise, press **Enable TX** to arm the prepared message. Once TX is enabled, Auto Seq progresses through the QSO as usual.

## QSO controls

- **Enable TX** — arms the selected prepared message for the appropriate slot.
- **Halt TX** — cancels armed/active automatic TX.
- **Tune ALC / Stop Tune** — bounded calibration helper.
- **Auto Seq** — automatically advances message stages from received replies.
- **Auto-arm TX on station selection** — enables TX when selecting a decoded station; independent of Auto Seq. **Enable CQ** and **Enable TX** always request TX explicitly, regardless of this preference.
- **Call 1st** — CQ response behavior.
- **Hold TX frequency** — keeps selected TX DF while receiving replies elsewhere.
- **Retry max / Timeout slots** — bounds automatic retry behavior.
- **Reset** — resets the current QSO state.

## Log QSO

The FT8 logbook is local-first:

1. a completed contact is stored in IndexedDB;
2. the completion dialog can submit it to the enabled Log destinations;
3. on successful logging the dialog closes automatically;
4. on logging failure the local copy remains and the dialog stays available for retry.

The **Auto log completed QSO** checkbox keeps the existing automatic prompt behavior after an FT8 QSO closes. Manual **Log QSO** is also available from the FT8 Log section.

Use the main page **Settings > Log** section for ADI file import and QRZ Sync. Those tools update the shared browser logbook/worked cache used by FT8 and the other logging panels. When GridTracker integration is enabled, the live FT8 console publishes WSJT-X heartbeat, status, decode, clear and logging messages through the ESP32.

## External FT8 runtime dependencies

The current worker loads pinned FT8 codec modules from jsDelivr at runtime:

- RX: `ft8js` 0.0.2 / `ft8_lib`;
- TX: `@e04/ft8ts` 0.0.14.

Therefore the geography/worked database is offline, but the current decoder/encoder module loading is not fully air-gapped. See [../THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md).
