# Third-party notices

The FreeRig710 source in this repository is licensed under the MIT License. The following external software/data are used by the FT8, JS8, JTTY and Winlink implementations and keep their own licenses.

## ft8js 0.0.2 / ft8_lib

`frontend/ft8-worker.js` loads the pinned decoder module from jsDelivr:

```text
https://cdn.jsdelivr.net/npm/ft8js@0.0.2/wasm/decode.js
```

- package: `ft8js` 0.0.2
- upstream: `e04/ft8js`
- package license: MIT
- codec: `kgoba/ft8_lib`
- `ft8_lib` license: MIT, Copyright (c) 2018 Kārlis Goba

The dependency is not vendored in this repository.

## @e04/ft8ts 0.0.14

`frontend/ft8-worker.js` loads the pinned transmit encoder from jsDelivr:

```text
https://cdn.jsdelivr.net/npm/@e04/ft8ts@0.0.14/+esm
```

The source comments identify this package as a TypeScript port of the WSJT-X FT8 implementation and as **GPL-3.0 licensed**. It is loaded at runtime and is not vendored into this MIT source tree. Review the upstream license before redistributing a bundled/offline copy.

## GeoNames data

`frontend/ft8-geo.js` contains a compact derivative geographic index built from GeoNames-compatible data.

GeoNames geographic data is licensed under **Creative Commons Attribution 4.0 (CC BY 4.0)**.

Attribution: **GeoNames — https://www.geonames.org/**

The generator uses the GeoNames `cities500`, `admin1CodesASCII` and `countryInfo` formats. The generated runtime index stores compact country/continent, admin-region and representative populated-place labels associated with Maidenhead-4 cells. It is intentionally not an exact station-location database.

License: <https://creativecommons.org/licenses/by/4.0/>

GeoNames export documentation: <https://download.geonames.org/export/dump/readme.txt>

## JS8 WASM codec from wfweb / JS8Call-improved

`frontend/js8.html` loads the vendored browser JS8 codec from:

```text
frontend/vendor/js8/js8.mjs
frontend/vendor/js8/wasm/js8.mjs
frontend/vendor/js8/wasm/js8.wasm
```

- wfweb: https://github.com/adecarolis/wfweb
- wfweb license: GPL-3.0
- copied wfweb commit: `07179615dd5a5cded0c6512d5d5aed4e2de04cf0`
- JS8Call-improved: https://github.com/JS8Call-improved/JS8Call-improved
- JS8Call-improved license: GPL-3.0
- JS8Call-improved source commit referenced by wfweb vendoring notes: `3f1b548965a45d41eaae57b61a23c2f42fc8d4cc`

Notes: FreeRig710 uses these files for native browser JS8 encode/decode while keeping CAT, audio routing and PTT on the existing FreeRig710 browser/ESP32 path. Review the GPL-3.0 terms before redistributing builds that include these vendored JS8 assets.

## JTTY, based on WSJT-X

`frontend/jtty-codec.js` and `frontend/jtty-rx.js` implement the JTTY mode of WSJT-X 3.2 and later. They are JavaScript written for FreeRig710, not a copy or a port of the WSJT-X programs, but they were written from the WSJT-X sources and follow them: the source encoding and text packing, CRC, convolutional code and GFSK pulse of `lib/jtty`, the message-assembly rules and alias test of its decoder, and the macro tokens and default macro sets of the 3.3 betas. `tests/test_jtty_codec.js` contains reference values and packing expectations from the WSJT-X test suite. These three files are therefore licensed **GPL-3.0-or-later** (`SPDX-License-Identifier` in each file), unlike the MIT-licensed rest of this tree; the JTTY page, style sheet and worker glue (`jtty.html`, `jtty-page.js`, `jtty-page.css`, `jtty-worker.js`) are MIT but only work together with them.

- upstream: https://github.com/WSJTX/wsjtx (studied at tags `v3.2.0-rc1` and `v3.3.0-beta13`)
- license: GNU General Public License version 3
- nothing from WSJT-X is vendored or loaded at runtime

WSJT-X asks derivative works to display this notice:

> The algorithms, source code, look-and-feel of WSJT-X, MAP65, QMAP, and related programs, and protocol specifications for the modes FSK441, FST4, FST4W, FT4, FT8, ISCAT, JT4, JT6M, JT9, JT65, JTMS, JTTY, MSK144, QRA64, Q65, and WSPR are Copyright (C) 2001-2026 by one or more of the following authors: Joseph Taylor, K1JT; Bill Somerville, G4WJS; Steven Franke, K9AN; Nico Palermo, IV3NWV; Greg Beam, KI7MT; Michael Black, W9MDB; Edson Pereira, PY2SDR; Philip Karn, KA9Q; Uwe Risse, DG2YCB; Brian Moran, N9ADG; Roger Rehr, W3SZ; John Nelson, G4KLA; Charlie Suckling, DL3WDG; Terrell Deppe, KJ5HST; David Christle, KD0BTO; and other members of the WSJT™ Development Team.

The same notice is shown at the bottom of the JTTY page. FreeRig710 is not affiliated with or endorsed by the WSJT Development Team; WSJT and WSJT-X are their trademarks and are used here only to say what the JTTY console is based on and interoperates with. Review the GPL-3.0 terms before redistributing builds that include the JTTY files.

## ARDOP Winlink by DL2MAN

- Source: https://dl2man.de/ARDOP/ and https://dl2man.de/ARDOP/client/
- License: MIT, as stated by the upstream client credits.
- Notes: Browser ARDOP/Winlink client used as the base for `frontend/winlink.html`, adapted to FreeRig710 CAT and browser audio transport.
