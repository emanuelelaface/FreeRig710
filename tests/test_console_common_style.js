"use strict";
// The JS8, RTTY and JTTY consoles share one look (frontend/console-common.css).
//
// The three pages are built from the same parts under different class prefixes.
// They used to carry three copies of the same rules, and the copies drifted:
// other sizes, other fonts, "40m" on one band button and "40" on another. Now
// the shared parts are styled once. This test keeps it that way without a
// browser:
//
// 1. every page loads styles.css, console-common.css and its own stylesheet,
//    in this order, and the three pages load the same console-common.css;
// 2. every selector of console-common.css names something its page really has;
// 3. a rule of console-common.css covers the three pages, unless the part does
//    not exist on a page;
// 4. the page stylesheets do not restyle the parts that are meant to be equal;
// 5. the page scripts write the same band labels and the same status wording.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const root = path.resolve(__dirname, "..");
const read = (...parts) => fs.readFileSync(path.join(root, ...parts), "utf8");
const PAGES = ["js8", "rtty", "jtty"];

const common = read("frontend", "console-common.css");
const html = Object.fromEntries(PAGES.map((page) => [page, read("frontend", `${page}.html`)]));
const script = Object.fromEntries(PAGES.map((page) => [page, read("frontend", `${page}-page.js`)]));
const pageCss = Object.fromEntries(PAGES.map((page) => [page, read("frontend", `${page}-page.css`)]));

// ---- 1. load order ----------------------------------------------------------

const versions = new Set();
for (const page of PAGES) {
  const links = [...html[page].matchAll(/<link rel="stylesheet" href="([^"?]+)\?v=([^"]+)">/g)].map((match) => [match[1], match[2]]);
  assert.deepEqual(links.map(([file]) => file), ["styles.css", "console-common.css", `${page}-page.css`],
    `${page}.html must load styles.css, console-common.css and ${page}-page.css, in this order`);
  versions.add(links[1][1]);
}
assert.equal(versions.size, 1, "the three pages must load the same console-common.css version");

// ---- 2. and 3. the shared stylesheet ---------------------------------------

function rules(css) {
  const out = [];
  const text = css.replace(/\/\*[\s\S]*?\*\//g, "");
  // Selector lists of ordinary rules, also inside @media blocks.
  for (const match of text.matchAll(/(^|[{}])\s*([^{}@]+?)\s*\{/g)) out.push(match[2].replace(/\s+/g, " ").trim());
  return out;
}

function splitSelectors(list) {
  const parts = [];
  let depth = 0;
  let current = "";
  for (const char of list) {
    if (char === "(") depth += 1;
    else if (char === ")") depth -= 1;
    if (char === "," && depth === 0) { parts.push(current.trim()); current = ""; } else current += char;
  }
  if (current.trim()) parts.push(current.trim());
  return parts;
}

const pageOf = (selector) => PAGES.find((page) => new RegExp(`[.#]${page}-`).test(selector)) || null;
// Parts that only some of the consoles have.
const PARTIAL = [/-tune-row\b/, /#(rtty|jtty)-message\b/];

const commonRules = rules(common);
assert.ok(commonRules.length > 80, "console-common.css was not parsed");
let covered = 0;
for (const list of commonRules) {
  const selectors = splitSelectors(list);
  const pages = new Set();
  for (const selector of selectors) {
    const page = pageOf(selector);
    if (!page) continue; // [hidden] and the like
    pages.add(page);
    for (const match of selector.matchAll(/[.#]((?:js8|rtty|jtty)-[a-z0-9-]+)/g)) {
      const name = match[1];
      const owner = name.split("-")[0];
      assert.equal(owner, page, `mixed pages in one selector: ${selector}`);
      assert.ok(html[page].includes(name) || script[page].includes(name),
        `console-common.css styles ${match[0]}, which ${page}.html and ${page}-page.js do not have`);
    }
  }
  if (!pages.size) continue;
  covered += 1;
  if (pages.size < PAGES.length) {
    assert.ok(PARTIAL.some((pattern) => selectors.every((selector) => pattern.test(selector))),
      `this rule of console-common.css leaves out ${PAGES.filter((page) => !pages.has(page)).join(", ")}: ${list}`);
  }
}
assert.ok(covered > 80, "too few shared rules");

// ---- 4. page stylesheets keep to their own parts ----------------------------

const SHARED_PARTS = [
  "page-body", "page-shell", "page-header", "title-block", "header-status", "page-pill", "back-button",
  "section-title", "waterfall-title", "native-band-select", "band-button-row", "readouts", "readout-box",
  "control-cell", "switch-line", "operating-note", "diagnostics-card", "log-line", "page-footer-status",
];
for (const page of PAGES) {
  for (const list of rules(pageCss[page])) {
    for (const selector of splitSelectors(list)) {
      for (const part of SHARED_PARTS) {
        assert.ok(!new RegExp(`\\.${page}-${part}(?![a-z0-9-])`).test(selector),
          `${page}-page.css restyles .${page}-${part} (${selector}); the three consoles share that part: change console-common.css`);
      }
    }
  }
  // Nothing in a page stylesheet goes back to its own font stack or to the old accent colours of the controls.
  assert.ok(!/ui-monospace/.test(pageCss[page]), `${page}-page.css: use var(--console-mono)`);
  assert.ok(!/accent-color/.test(pageCss[page]), `${page}-page.css: checkboxes take their colour from console-common.css`);
}

// ---- 5. same labels and wording ---------------------------------------------

for (const page of PAGES) {
  assert.ok(script[page].includes('${band.label.replace("m", "")}</button>'),
    `${page}: band buttons show "40", not "40m" (the band keeps its name in the data and in the log)`);
  for (const wording of ['"AUDIO CONNECTING"', '"AUDIO OFF"', '"AUDIO FAILED"', "`AUDIO RX ${state.rxRate / 1000}K`", '"RX ON" : "RX OFF"', '"UTC LIVE"', '"RADIO OFFLINE"']) {
    assert.ok(script[page].includes(wording), `${page}-page.js: status pill wording ${wording}`);
  }
  assert.ok(!/updatePill\(elements\["[a-z0-9-]+-(audio|rx|clock|codec)-state"\], [`"][A-Z][a-z]/.test(script[page]),
    `${page}-page.js: header pills are written in capitals, like the static page and the FT8 console`);
  assert.match(html[page], /<strong[^>]*>Waterfall · 200–3000 Hz<\/strong>/, `${page}.html: waterfall title`);
}
assert.ok(script.rtty.includes("`Waterfall · ${low}–${high} Hz`") && script.jtty.includes("`Waterfall · ${range.low}–${range.high} Hz`"),
  "RTTY and JTTY write the waterfall title in the same form as the static pages");

// The FT8 console is the reference and keeps its own stylesheet; its plain readouts follow the same cell.
const ft8Css = read("frontend", "ft8-page.css");
assert.ok(ft8Css.includes(".ft8-wsjtx-readouts div.ft8-readout-box{display:flex;flex-direction:column;justify-content:flex-start;gap:2px}"),
  "FT8 plain readouts: label at the top of the cell");
for (const [name, value] of [["micro", ".58rem"], ["small", ".64rem"], ["control", ".70rem"], ["emphasis", ".72rem"]]) {
  assert.ok(ft8Css.includes(`--ft8-font-${name}:${value}`) && common.includes(`--console-font-${name}: ${value}`),
    `type scale "${name}" is ${value} in ft8-page.css and in console-common.css`);
}
assert.ok(ft8Css.includes("--ft8-control-height:31px") && common.includes("--console-control-height: 31px"), "control height");

console.log(`Console shared look (${PAGES.length} pages, ${covered} shared rules): OK`);
