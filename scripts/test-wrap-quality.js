#!/usr/bin/env node
// Wrap quality, measured: every visible text block on the public pages is laid
// out in real Chromium at desktop (1440 and 1024), tablet (768) and phone (390
// and 360) widths, its line boxes are read back with Range.getClientRects(), and these
// shapes are findings:
//
//  rag     a block of 2+ lines whose last line holds one word alone (in a
//          block of 3+ words). A short last line of two words or more is
//          ordinary prose, never a reason to pull the lines above it short.
//          Every block that holds inline text of its own is read, whatever its
//          tag (div and span included)
//  early   a line ends although the next line's first word would have fit on
//          it, however full the line is (prose fills its line; until 12-16
//          only a line under 60% full counted, which hid 37% of live blocks)
//  hyphen  a hyphenated word of 20 characters or less splits at its hyphen in
//          a block under 5 lines, or in any heading
//  midword a word or figure of 24 characters or less with no hyphen splits
//          inside itself ("$304,196,581,32|5"); a token with URL or markup
//          punctuation (/ ? = & : _ [ ] < > @) breaks at it, as a code name does
//  mono    a caption set in small mono (13 px or less) runs to 3+ lines and
//          12+ words: prose is never mono (DESIGN.md "Type")
//  split   a label that must sit on one line renders on 2+: small mono text,
//          uppercase letter-spaced labels, .ml-meta tags, chips, buttons, nav
//          links, kickers, and each link of a link row
//  lone    a row of links or chips, or a grid or wrapping flex box of 3+ items
//          of one kind (cards, stats, facts, footer links), ends on one item
//          while another row holds 2+ (a last item spanning the row is a stack)
//  placeholder  an input's placeholder is wider than the input
//  ellipsis     an ellipsis cuts a text under 60 characters (ELLIPSIS_OK names
//          the cuts that are a design choice, each with its reason)
//  overflow the page scrolls sideways (a whole label wider than its column)
//  break   a code token inside prose or a table cell breaks between two
//          letters or digits (a parameter name split mid-word); a code token
//          may break at its punctuation or a camelCase seam, and a hash or address (an unbroken
//          run of more than 24 letters and digits) may break anywhere
//  sep     a wrapped row of items joined by a drawn dot (a "·" ::before)
//          begins a line with the dot: the item that starts a line shows its
//          dot inside the row, or the row does not clip it (sepRowCss does)
//  item    a row of items (a drawn-dot row, .ml-meta, .ml-items, or short
//          phrases between "·" in one block) breaks inside an item instead of
//          between two items
//  caption (1000 px and up) a card's short caption (12 px, or 13 px mono) in a
//          row of cards runs past two lines
//  cardhead (1000 px and up) label headings (seven words or fewer) of the
//          cards in one row take different numbers of lines
//  span    (1000 px and up) a grid of cards stops more than 24 px short of the
//          right edge of the column it sits in
//  narrow  a block of 2+ lines (8+ words) whose box, or a box around it, takes
//          under 90% of the width its container offers with nothing beside it
//          (a page container offers at most the site's 1120 px content width;
//          NARROW_OK names the boxes that are narrow on purpose)
//  rag, and early where the browser fills lines itself, are warnings, not counted: what is left there is a
//          piece that cannot break (a command, a code name) or a hold that would cost a line
//  uneven  (warning, not counted) a card grid whose last row is short
//
// Eyeballing a page missed these more than once; counting line boxes does not.
// DESIGN.md "Wrap" states the rules this enforces.
//
// A ratchet, not a wall: scripts/wrap-baseline.json holds the findings each
// page has today, per width and rule. A page, width and rule over its count
// fails; a page the baseline does not name is held to zero. The baseline only
// shrinks: under it, the run says so, and WRAP_BASELINE_WRITE=1 writes the
// lower counts for the pages it measured (it never raises one, unless
// WRAP_BASELINE_RAISE=1 says the rise is meant); and every count is checked
// against main's copy of the file, which it may not exceed.
//
// Pages: every HTML page in the local /sitemap.xml plus /docs/<every wiki page>.
// Hand-written pages run in full. Each generated family (tool pages, tool
// categories, skill packs, fund / insider / dossier reports, report samples)
// runs a deterministic sample of WRAP_SAMPLE pages (default 25): the longest
// h1s and the longest code tokens first, then a fixed hash order, plus the
// pages in PINNED (shapes a sample by length does not reach). WRAP_ALL=1
// runs every page of every family. The pages that draw stored data (DATA_PAGES:
// /revenue, /leaderboard) are measured a second time against a server whose
// revenue ledger holds seeded rows, keyed "<path> (data)".
//
//   node scripts/test-wrap-quality.js                 (boots its own FREE_MODE server)
//   TARGET_URL=http://127.0.0.1:3000 node scripts/test-wrap-quality.js
//   WRAP_ALL=1 ...                                    (every generated page too)
//   WRAP_PAGES=/,/sell WRAP_WIDTHS=1440 ...           (narrow a run while fixing)
//   WRAP_FAMILY=tools,skills ...                      (some families; "pages" = hand-written)
//   WRAP_COLOR_SCHEME=dark ...                        (lay out under the dark scheme; default light)
//   WRAP_COOKIE="a402_acct=<sid>;/credits/account" ...  (a signed-in page; with TARGET_URL and WRAP_PAGES)
//   WRAP_BASELINE_WRITE=1 ...                         (write the lower counts this run measured)
//   WRAP_DATA=0 ...                                   (skip the seeded-data pass)
//   WRAP_VERBOSE=1 ...                                (also print the findings the baseline holds)
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { maxOf, pushAll } from "./lib/spread-safe.js";
import { readdirSync, readFileSync, writeFileSync, mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { chromium } from "playwright";
import { bootServer } from "./lib/boot-server.js";
import { stripTags } from "./lib/html-text.js";
import { SWITCHED_DOC_SLUGS } from "../src/docs.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
// 360 is the narrowest common phone, 390 the most common one, 768 a tablet
// (where two- and three-column grids strand a last card), 1024 a laptop
// window (where a hero's two columns and a four-card row run tightest).
const WIDTHS = (process.env.WRAP_WIDTHS || "1440,1024,768,390,360").split(",").map(Number);
const WRAP_ALL = process.env.WRAP_ALL === "1";
const SAMPLE = Number(process.env.WRAP_SAMPLE || 25);
const LAUNCH_ARGS = ["--font-render-hinting=none"];
const CONCURRENCY = Math.max(1, Number(process.env.WRAP_CONCURRENCY || 4));
const ONLY_FAMILIES = (process.env.WRAP_FAMILY || "").split(",").map((s) => s.trim()).filter(Boolean);
// The in-page work (scroll to settle, then the audit) has no deadline of its
// own in the browser driver, so a page that stops answering would hold the
// lane until the job's own timeout with nothing naming it (output is printed
// per width). Each page's in-page work gets this deadline; past it the page
// fails by name, printed at once, and its tab is replaced. The slowest page
// measured is about 5 s.
const PAGE_DEADLINE_MS = Number(process.env.WRAP_PAGE_DEADLINE_MS || 90_000);
const withDeadline = (promise, ms) => {
  let timer;
  promise.catch(() => {}); // a tab closed after its deadline rejects here; that is expected
  return Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(Object.assign(new Error(`no answer within ${ms} ms`), { deadline: true })), ms); })]).finally(() => clearTimeout(timer));
};

// Where a page that stopped answering is: each measured page keeps a debugger
// session, opened before it can hang, and a pause reaches a script that never
// returns. No pause within the wait means the thread is held outside script
// (style, layout, paint) or its process is gone.
const watchPage = async (page) => {
  const cdp = await page.context().newCDPSession(page);
  let crashed = false;
  page.on("crash", () => { crashed = true; });
  await cdp.send("Debugger.enable");
  page.heldAt = async (ms = 5000) => {
    if (crashed) return "its process crashed";
    const paused = new Promise((res) => cdp.once("Debugger.paused", res));
    cdp.send("Debugger.pause").catch(() => {});
    try {
      const { callFrames } = await withDeadline(paused, ms);
      return `in script: ${callFrames.slice(0, 6).map((f) => `${f.functionName || "(anonymous)"} ${(f.url || "the audit").replace(/^https?:\/\/[^/]+/, "")}:${f.location.lineNumber + 1}:${(f.location.columnNumber || 0) + 1}`).join(" < ")}`;
    } catch { return crashed ? "its process crashed" : "held outside script"; }
  };
  return page;
};

// Generated families: one template, many pages. Anything else is hand-written ("pages").
const FAMILIES = [
  ["tool-categories", /^\/tools\/category\/[^/]+$/],
  ["tools", /^\/tools\/[^/]+$/],
  ["skills", /^\/skills\/[^/]+$/],
  ["reports-fund", /^\/reports\/fund\/[^/]+$/],
  ["reports-insider", /^\/reports\/insider\/[^/]+$/],
  ["reports-dossier", /^\/reports\/dossier\/[^/]+$/],
  ["reports-samples", /^\/reports\/sample\/[^/]+$/],
];
const familyOf = (path) => (FAMILIES.find(([, re]) => re.test(path.split("?")[0])) || ["pages"])[0];
// Always in a sampled run, each for a shape the length-ordered sample misses:
// an address as a parameter's example value and a price badge that wraps on a
// phone; a hash typed inside a parameter description; a six-word h1 whose
// last two words fill a 360 px line.
// Each shape a full run (WRAP_ALL=1) has found wrapping badly on a generated page keeps one page here, so the default
// run measures it: a long code list in a table cell, an expression as an example value, a model id cell, a long
// parameter note, a query or value literal in a lead, a slash list of names, a long tool name, a tool argument in a
// skill step, a short label cell in a holdings table, and a dossier's peer table.
const PINNED = ["/tools/usdc-balance", "/tools/chain-storage", "/tools/edgar-13f-holdings",
  "/tools/coin-history", "/tools/captcha-generate", "/tools/v1-chat", "/tools/v1-chat-messages", "/tools/image-describe",
  "/tools/extract-entities", "/tools/feed-parse", "/tools/http-headers", "/tools/memory-read", "/tools/unit-convert",
  "/tools/dex-pair", "/tools/mime", "/tools/lorem", "/tools/transfer-authorization", "/tools/edgar-xbrl-frame",
  "/tools/openapi-required-params", "/tools/v1-images-fast", "/skills/world-data", "/skills/room-types",
  "/reports/fund/renaissance-technologies", "/reports/fund/two-sigma-investments", "/reports/fund/lone-pine-capital",
  "/reports/dossier/VZ"];
// Sitemap entries that are data, not pages.
const NOT_A_PAGE = /^\/(api\/|\.well-known\/)|\.(txt|md|json|xml)$/i;

// Explicit exclusions, each with its reason. Matched with Element.closest().
const EXCLUDE = [
  // Code is literal: a long route or command wraps where the viewport ends.
  // The code-token break rule still reads code inside prose and table cells.
  ["pre, code, kbd, samp", "code is literal text; its breaks are not prose (a code token in prose still breaks only at punctuation)", undefined, "shape"],
  // Form controls lay out their own text.
  ["input, textarea, select, option", "form controls lay out their own text"],
  // Screen-reader-only text has no visual line.
  [".sr-only, .visually-hidden, [aria-hidden='true']", "not visible"],
];

// Carve-outs inside the rules (not whole elements), each with its reason.
const CARVE_OUTS = [
  "rag: punctuation alone (the period after a link, an arrow) is not a word; it rides with the token before it",
  "rag: a block that is one code literal and nothing else (an example value in a cell) wraps where the literal allows",
  "split: one unbroken token longer than 24 characters (a CAIP-2 id, a hash, an address) may break; it has no word boundary",
  "split: a link inside a sentence (a <p> in a page's <header> hero) is prose, not a nav label",
  "split: a row of links (four or more, nothing else) is read as a row by the lone rule; each link in it is still a label",
  "lone: a paragraph of prose with links in it is not a row; a row holds items and separators only",
  "break: a camelCase seam is a word boundary; a run of more than 24 letters and digits may break anywhere",
];

// An ellipsis that is a design choice, with its reason.
const ELLIPSIS_OK = [
  [".ae-ep-name", "the API explorer's endpoint names: one line per endpoint in a list of hundreds, hidden on a phone"],
  [".t-c", "the seller terminal's cells: one row per seller in a fixed terminal grid; the row opens the seller's full detail panel"],
];

// A prose box narrower than its container on purpose, with its reason. None
// today: a box goes here only when filling its column would read worse.
const NARROW_OK = [];

// A rag: a last line under a quarter of the block's widest line, or one word
// alone on it (DESIGN.md "Wrap"). text-wrap: pretty and the held last pair
// (site-chrome.js) keep both off a block.
const RAG_MIN_FRACTION = 0.25;
const RAG_MIN_WORDS = 2;

let srv = null;
let BASE = process.env.TARGET_URL;
const SCHEME = process.env.WRAP_COLOR_SCHEME === "dark" ? "dark" : "light";
const PRINTED_ORIGIN = "http://127.0.0.1:10402";
// Lightning on with the in-memory test wallet and a fixed rate, so the pages
// served only while a Lightning switch is on (/docs/Lightning) are measured too.
const LIGHTNING_ON = { MPP_SECRET_KEY: "wrap-quality-mpp-secret-0123456789abcdef", MPP_LIGHTNING: "on", LIGHTNING_NETWORK: "regtest", LIGHTNING_WALLET_MNEMONIC: "test-fake:wrapquality", LIGHTNING_MEMORY_STORE: "on", LIGHTNING_TEST_RATE_USD: "100000" };
// Decide on (a plan service address that is never dialed while pages render),
// so /decide and the rows that link it are measured too.
const DECIDE_ON = { DECIDE_SERVICE_URL: "http://127.0.0.1:9", DECIDE_INTERNAL_TOKEN: "wrap-quality-decide-token-0123456789" };
// The A2A endpoint on, so its wiki page (/docs/A2A) and the rows that name it are measured too.
const A2A_ON = { A2A_ENDPOINT: "on" };
const SERVER_ENV = { BASE_URL: PRINTED_ORIGIN, FREE_MODE: "true", X402_SYNC_ON_START: "false", X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off", X402_PAYWALL_PROBES_PER_CYCLE: "0", ...LIGHTNING_ON, ...DECIDE_ON, ...A2A_ON };
async function boot() {
  // Port 0, read back: the port is the one the server bound (scripts/lib/boot-server.js).
  // Pages print the origin they are told they are served at (a heading on
  // /privacy names the connector's address), so its length is part of what
  // wraps: a loopback origin as long as production's, never dialed.
  const booted = await bootServer({ stores: "wrap-quality", env: SERVER_ENV });
  srv = booted.child;
  BASE = booted.url;
}
// The pages that draw stored rows, measured again with rows in the store: an
// empty store lays out none of their rows, legends or captions. The revenue
// ledger is seeded with 60 days of outside and own payments on one wallet.
const DATA_PAGES = (process.env.WRAP_DATA_PAGES || "/revenue").split(",").map((p) => p.trim()).filter(Boolean);
let dataSrv = null, dataDir = null;
async function bootWithData() {
  dataDir = mkdtempSync(join(tmpdir(), "a402-wrap-data-"));
  const WALLET = "0x00000000000000000000000000000000000a0402";
  const OURS = "0x" + "e".repeat(40);
  const day0 = new Date(Date.now() - 59 * 86400_000).toISOString().slice(0, 10);
  const Database = (await import("better-sqlite3")).default;
  const db = new Database(join(dataDir, "revenue.db"));
  db.exec("CREATE TABLE IF NOT EXISTS transfers (chain TEXT NOT NULL, wallet TEXT NOT NULL, txid TEXT NOT NULL, tx_hash TEXT NOT NULL, block INTEGER, when_ts INTEGER, payer TEXT, usd REAL NOT NULL, asset TEXT NOT NULL, external INTEGER NOT NULL, PRIMARY KEY (chain, txid))");
  const ins = db.prepare("INSERT INTO transfers VALUES (?,?,?,?,?,?,?,?,?,?)");
  for (let i = 0; i < 60; i++) {
    const ts = Math.floor(Date.parse(`${day0}T12:00:00Z`) / 1000) + i * 86400;
    for (let k = 0; k < 1 + (i % 4); k++) {
      const h = `0x${String(i * 10 + k).padStart(64, "c")}`;
      ins.run(k % 2 ? "solana" : "base", WALLET, `${h}:0`, h, 1000 + i * 10 + k, ts + k * 600, `0x${String((i + k) % 9 + 1).padStart(40, "b")}`, 0.01 * (1 + (k % 3)), "USDC", 1);
    }
    const h2 = `0x${String(i).padStart(64, "d")}`;
    ins.run("base", WALLET, `${h2}:0`, h2, 5000 + i, ts, OURS, 0.005, "USDC", 0);
  }
  db.close();
  const booted = await bootServer({ stores: "wrap-quality-data", env: { ...SERVER_ENV, WALLET_ADDRESS: WALLET, OUR_WALLETS: OURS, REVENUE_LEDGER_DB: join(dataDir, "revenue.db"), REVENUE_DAILY_START: day0, STATE_DATABASE_URL: "" } });
  dataSrv = booted.child;
  return booted.url;
}
const stop = () => {
  for (const c of [srv, dataSrv]) if (c) { try { c.kill("SIGTERM"); } catch {} }
  srv = null; dataSrv = null;
  if (dataDir) { try { rmSync(dataDir, { recursive: true, force: true }); } catch {} dataDir = null; }
};
process.on("exit", stop);

// Runs in the page. Returns findings for one layout.
function audit({ exclude, width, ragFrac, ragWords, ellipsisOk, narrowOk }) {
  const BLOCKISH = new Set(["block", "list-item", "flex", "grid", "table", "table-cell", "table-row", "table-caption", "flow-root", "inline-grid", "inline-flex", "inline-block", "inline-table"]);
  const ATOMIC = new Set(["inline-block", "inline-flex", "inline-grid", "inline-table"]);
  // forBreak: the code-token break rule, which "shape" exclusions do not cover.
  const excluded = (el, forBreak) => {
    for (const [sel, , w, scope] of exclude) if ((w === undefined || w === null || w === width) && !(forBreak && scope === "shape") && el.closest(sel)) return true;
    return false;
  };
  const visible = (el) => {
    if (el.closest("details:not([open]) > :not(summary)")) return false;
    const s = getComputedStyle(el);
    if (s.display === "none" || s.visibility === "hidden" || Number(s.opacity) === 0) return false;
    // Clipped to nothing (a visually hidden label) has no visual line either.
    if (/^rect\(0/.test(s.clip) || /inset\((50|100)%/.test(s.clipPath)) return false;
    const r = el.getBoundingClientRect();
    return r.width > 2 && r.height > 2;
  };
  const pathOf = (el) => {
    const parts = [];
    for (let e = el; e && e !== document.body && parts.length < 4; e = e.parentElement) {
      let p = e.tagName.toLowerCase();
      if (e.id) { p += `#${e.id}`; parts.unshift(p); break; }
      const cls = String(e.getAttribute("class") || "").trim().split(/\s+/).filter(Boolean).slice(0, 2);
      if (cls.length) p += `.${cls.join(".")}`;
      parts.unshift(p);
    }
    return parts.join(" > ");
  };
  // Word boxes whose nearest block ancestor is `el` (atomic inline children count as one word).
  const wordBoxes = (el) => {
    const boxes = [];
    const walk = (node) => {
      for (const c of node.childNodes) {
        if (c.nodeType === 3) {
          const t = c.nodeValue; const re = /\S+/g; let m;
          while ((m = re.exec(t))) {
            const r = document.createRange(); r.setStart(c, m.index); r.setEnd(c, m.index + m[0].length);
            const rects = [...r.getClientRects()].filter((x) => x.width > 0 && x.height > 0);
            // A word broken across lines (at a hyphen) reads as a word on each line it touches.
            // A token broken mid-word with no hyphen (a URL, a hash) leaves continuation fragments.
            // Punctuation alone (the period after a link) is not a word: it rides with the token before it.
            const punct = !/[\p{L}\p{N}]/u.test(m[0]);
            const code = !!c.parentElement.closest("code, kbd, samp");
            // The lines this word touches: more than one is a word split inside itself.
            const mids = []; for (const x of rects) { const mid = (x.top + x.bottom) / 2; if (!mids.some((y) => Math.abs(y - mid) < x.height / 2)) mids.push(mid); }
            const split = mids.length > 1 && !punct ? m[0] : null;
            // A word that opens or closes an inline box with padding or a border (a code chip) takes that inset
            // with it: the line holds the chip, not only its glyphs.
            let padL = 0, padR = 0; const pe = c.parentElement;
            if (pe && pe !== el && getComputedStyle(pe).display === "inline") {
              const ps = getComputedStyle(pe), first = !t.slice(0, m.index).trim() && pe.firstChild === c, last = !t.slice(m.index + m[0].length).trim() && pe.lastChild === c;
              if (first) padL = parseFloat(ps.paddingLeft) + parseFloat(ps.borderLeftWidth);
              if (last) padR = parseFloat(ps.paddingRight) + parseFloat(ps.borderRightWidth);
            }
            rects.forEach((x, i) => boxes.push({ top: x.top, bottom: x.bottom, left: x.left - (i === 0 ? padL : 0), right: x.right + (i === rects.length - 1 ? padR : 0), words: punct ? 0 : 1, frag: punct || (i > 0 && m[0].length > 24), code, split: i === 0 ? split : null }));
          }
        } else if (c.nodeType === 1) {
          const s = getComputedStyle(c);
          if (s.display === "none" || s.position === "absolute" || s.position === "fixed") continue;
          if (c.matches("br, script, style, template, svg")) continue;
          if (ATOMIC.has(s.display)) { const x = c.getBoundingClientRect(); if (x.width > 0 && x.height > 0 && (c.textContent.trim() || c.querySelector("svg, img"))) boxes.push({ top: x.top, bottom: x.bottom, left: x.left, right: x.right, words: c.textContent.trim() ? c.textContent.trim().split(/\s+/).length : 0, atomic: true }); continue; }
          if (BLOCKISH.has(s.display)) continue; // its own block, measured on its own
          walk(c);
        }
      }
    };
    walk(el);
    return boxes;
  };
  const linesOf = (boxes) => {
    const sorted = boxes.slice().sort((a, b) => (a.top + a.bottom) / 2 - (b.top + b.bottom) / 2);
    const lines = [];
    for (const b of sorted) {
      const mid = (b.top + b.bottom) / 2;
      const ln = lines.find((l) => mid >= l.top && mid <= l.bottom);
      if (ln) { if (b.left < ln.left) ln.firstW = b.right - b.left; ln.left = Math.min(ln.left, b.left); ln.right = Math.max(ln.right, b.right); ln.words += b.words; ln.top = Math.min(ln.top, b.top); ln.bottom = Math.max(ln.bottom, b.bottom); ln.frag = ln.frag && !!b.frag; }
      else lines.push({ top: b.top, bottom: b.bottom, left: b.left, right: b.right, words: b.words, frag: !!b.frag, firstW: b.right - b.left });
    }
    lines.sort((a, b) => a.top - b.top);
    return lines.map((l) => ({ w: Math.round(l.right - l.left), words: l.words, frag: l.frag, firstW: l.firstW }));
  };
  const snippet = (el) => el.textContent.replace(/\s+/g, " ").trim().slice(0, 90);
  const out = [];
  const seen = new Set();

  // 1. Rags, early breaks, split words and long small-mono captions, read on
  // every block that holds inline text of its own, whatever its tag (a div or
  // span caption wraps like a paragraph does).
  const TEXT_BLOCK = new Set(["block", "list-item", "table-cell", "table-caption", "flow-root", "inline-block"]);
  const ownText = (el) => {
    for (const c of el.childNodes) {
      if (c.nodeType === 3 && c.nodeValue.trim()) return true;
      if (c.nodeType === 1 && !c.matches("br, script, style, template, svg") && c.textContent.trim()) { const d = getComputedStyle(c).display; if (d === "inline" || ATOMIC.has(d)) return true; }
    }
    return false;
  };
  const textBlocks = [];
  for (const el of document.body.querySelectorAll("*")) {
    if (el.matches("script, style, template, noscript, svg, svg *, br")) continue;
    if (!TEXT_BLOCK.has(getComputedStyle(el).display) || !ownText(el)) continue;
    if (excluded(el) || !visible(el)) continue;
    textBlocks.push(el);
  }
  for (const el of textBlocks) {
    const wb = wordBoxes(el);
    // A block that is one code literal and nothing else (an example value in a
    // table cell) wraps where the literal allows: its shape is data, not wording.
    if (wb.length && wb.every((b) => b.code)) continue;
    const lines = linesOf(wb);
    const s = getComputedStyle(el);
    const total = lines.reduce((n, l) => n + l.words, 0);
    // A word split over two lines: a short hyphenated word in a short block or
    // a heading ("proof-of-|work"), or any short word or figure with no hyphen
    // ("$304,196,581,32|5"). Code tokens have their own rule (5).
    const heading = /^H[1-6]$/.test(el.tagName);
    for (const b of wb) {
      if (!b.split || b.code) continue;
      const word = b.split.replace(/^[^\p{L}\p{N}$€£]+|[^\p{L}\p{N}%]+$/gu, "");
      if (/[-\u2010\u2011\u2013]/.test(word)) {
        if (word.length <= 20 && (lines.length < 5 || heading)) { out.push({ rule: "hyphen: a short hyphenated word splits over two lines", path: pathOf(el), text: snippet(el), lines: word }); break; }
      } else if (word.length <= 24 && !/[/?=&[\]<>_:@]/.test(word)) { out.push({ rule: "midword: a word or figure splits inside itself", path: pathOf(el), text: snippet(el), lines: word }); break; }
    }
    // A row of whole links (inline atoms) is a row, not a caption: only running words count.
    const running = wb.reduce((n, b) => n + (b.atomic ? 0 : b.words), 0);
    if (lines.length >= 3 && /mono/i.test(s.fontFamily) && parseFloat(s.fontSize) <= 13 && running >= 12) {
      out.push({ rule: "mono: a caption of 3+ lines set in small mono", path: pathOf(el), text: snippet(el), lines: `${lines.length} lines, ${total} words` });
    }
    // An early break: a line ends well short of the block although the next
    // line's first word would have fit on it (a bound tail pulled a line
    // short, or a forced break). Measured against the block's own width.
    // A balanced block (a heading, a label) evens its lines on purpose; it
    // breaks early only when its words would fit on fewer lines than it uses.
    if (lines.length >= 2 && !/pre|nowrap/.test(s.whiteSpace) && !el.querySelector("br")) {
      const cw = el.clientWidth - parseFloat(s.paddingLeft) - parseFloat(s.paddingRight);
      const widestL = Math.max(...lines.map((l) => l.w));
      const space = parseFloat(s.fontSize) * 0.32;
      const balanced = s.textWrapStyle === "balance" || s.textWrap === "balance";
      // Greedy fill of the same boxes (their own widths, the gaps the line
      // shows between them, the median gap at a break) counts the lines needed.
      const greedy = () => {
        const bs = wb.filter((b) => b.right > b.left).sort((a, b) => ((a.top + a.bottom) / 2 - (b.top + b.bottom) / 2) || a.left - b.left);
        const gaps = [];
        for (let i = 1; i < bs.length; i++) if (Math.abs(bs[i].top - bs[i - 1].top) < 2) gaps.push(Math.max(0, bs[i].left - bs[i - 1].right));
        const gap = gaps.length ? gaps.sort((a, b) => a - b)[gaps.length >> 1] : space;
        let n = 1, cur = 0;
        for (let i = 0; i < bs.length; i++) {
          const w = bs[i].right - bs[i].left;
          const g = i && Math.abs(bs[i].top - bs[i - 1].top) < 2 ? Math.max(0, bs[i].left - bs[i - 1].right) : gap;
          // A whole inline block keeps its trailing margin (the gap after it) on its line.
          const tail = bs[i].atomic ? gap : 0;
          // A word counts as fitting only with a pixel to spare: a block the
          // layout broke for a hair over its width (a fraction of a pixel that
          // one platform's glyph metrics add and another's do not) is not early.
          if (i && cur + g + w + tail > cw - 1) { n++; cur = w; } else cur += (i ? g : 0) + w;
        }
        return n;
      };
      if (balanced && greedy() < lines.length) out.push({ rule: "early: a balanced block uses more lines than its words need", path: pathOf(el), text: snippet(el), lines: lines.map((x) => `${x.w}px/${x.words}w`).join(" ") });
      for (let i = 0; i < lines.length - 1 && !balanced; i++) {
        const l = lines[i], nx = lines[i + 1];
        // The last word is held to the word before it (DESIGN.md "No lone last word"): the line above a
        // two-word last line may end one word early.
        if (i === lines.length - 2 && nx.words <= 2) continue;
        // Plain line filling (text-wrap-style auto) with no words glued together cannot end a line early: what moved
        // down is one unbreakable piece (a command, a code name, a link's whole address).
        const own = el.textContent.trim(), held = own.lastIndexOf("\u00a0");
        const glued = (held >= 0 && !/\s/.test(own.slice(held + 1).trim()) ? own.slice(0, held) : own).includes("\u00a0");
        const holdsBlocks = [...el.children].some((c) => !/^(inline|none|contents)/.test(getComputedStyle(c).display));
        if (s.textWrapStyle === "auto" && (!glued || holdsBlocks)) continue;
        if (l.w + space + nx.firstW < cw - 8 && nx.firstW < cw * 0.9) {
          out.push({ rule: "early: a line breaks early although the next word fits", warn: s.textWrapStyle === "auto", path: pathOf(el), text: snippet(el), lines: lines.map((x) => `${x.w}px/${x.words}w`).join(" ") });
          break;
        }
      }
    }
    if (lines.length < 2) continue;
    const widest = Math.max(...lines.map((l) => l.w));
    const last = lines[lines.length - 1];
    const short = last.w < ragFrac * widest;
    // One word alone on the last line of a block of 3+ words is a rag. A row of
    // items (.ml-meta, .ml-items) breaks only between its items, so a last line
    // that is one whole item is judged by the row rules (lone, item), not here.
    const itemRow = el.matches(".ml-meta, .ml-items") && [...el.children].length >= 2;
    const few = last.words < ragWords && total >= 3 && !itemRow;
    // A last line holding 60%+ of the widest line has the mass of a line, not a
    // tail (a long URL or figure alone on it); and a line that is only the
    // continuation of one token broken mid-word (a URL or hash longer than the
    // column) is a literal, not wording.
    const massive = last.w >= 0.6 * widest;
    if (last.frag) continue;
    // A table cell and a narrow screen keep plain line filling: holding a word there costs a line or a column's width.
    if (few && (short || !massive) && ![768, 390, 360].includes(width) && !el.closest("table")) {
      seen.add(el);
      out.push({ rule: short ? (few ? "rag: last line short and one word" : "rag: last line under 25% of widest") : "rag: one word alone on the last line", warn: true, path: pathOf(el), text: snippet(el), lines: lines.map((l) => `${l.w}px/${l.words}w`).join(" ") });
    }
  }

  // 1b. Prose narrower than its column. Each box from the text block up to the
  // page is read against its parent's content box (at most the site's content
  // width, --container less two gutters, which is all a page offers): under 90%
  // of it, with no sibling beside the box, is empty space the prose should fill.
  // A box that shares its row (a grid cell, a flex item, a float) is as wide as
  // the row gives it; its row is read in its place. Nested blocks in one narrow
  // box are one finding: the box is reported once.
  const CONTENT_MAX = 1120;
  const narrowSeen = new Set();
  for (const el of textBlocks) {
    if (!el.closest("main, footer") || el.closest("table, nav, summary, button")) continue;
    const boxes = wordBoxes(el);
    if (boxes.reduce((n, b) => n + b.words, 0) < 8 || linesOf(boxes).length < 2) continue;
    for (let e = el; e.parentElement && e !== document.body; e = e.parentElement) {
      const p = e.parentElement, ps = getComputedStyle(p), es = getComputedStyle(e);
      if (/^(absolute|fixed)$/.test(es.position) || /^(inline|contents|table)/.test(ps.display)) break;
      const a = e.getBoundingClientRect();
      const beside = [...p.children].some((c) => { if (c === e) return false; const b = c.getBoundingClientRect(); return b.width > 2 && b.height > 2 && b.top < a.bottom - 2 && b.bottom > a.top + 2 && (b.left >= a.right - 2 || b.right <= a.left + 2); });
      if (beside) continue;
      const offered = Math.min(CONTENT_MAX, p.clientWidth - parseFloat(ps.paddingLeft) - parseFloat(ps.paddingRight));
      if (a.width >= 0.9 * offered) continue;
      if (!narrowSeen.has(e) && !narrowOk.some(([sel]) => e.matches(sel))) out.push({ rule: "narrow: prose narrower than the space its container offers", path: pathOf(e), text: snippet(el), lines: `${Math.round(a.width)}px of ${Math.round(offered)}px` });
      narrowSeen.add(e);
      break;
    }
  }

  // 2. Split labels.
  const ROW_ITEM = "a, button, .btn, [class*='chip'], [class*='pill'], [class*='badge'], [class*='tag']";
  const isLinkRow = (el) => { const kids = [...el.children].filter((c) => !c.matches("script, style, template, br")); return kids.length >= 4 && kids.every((c) => c.matches(ROW_ITEM)) && [...el.childNodes].every((n) => n.nodeType !== 3 || /^[\s·|/•,→-]*$/.test(n.nodeValue)); };
  const isLabel = (el, s) => {
    // A link inside a sentence (a <p> in a page's <header> hero) is prose, not a nav label.
    if (el.matches("button, .btn, [class*='chip'], [class*='pill'], [class*='badge'], [class*='kicker'], [class*='eyebrow'], .ml-meta > span, .ml-items > *, nav a, header a:not(p a), [role='tab']")) return true;
    // A row of links wraps between its links: the lone rule reads the row, and each link is a label of its own.
    if (isLinkRow(el)) return false;
    // A link in a row of links (the parent holds links and separators, no wording of its own).
    if (el.matches("a") && el.parentElement && el.parentElement.children.length >= 2 && [...el.parentElement.children].every((c) => c.matches("a, span")) && [...el.parentElement.childNodes].every((n) => n.nodeType !== 3 || /^[\s·|/•,→-]*$/.test(n.nodeValue))) return true;
    const fs = parseFloat(s.fontSize);
    const txt = el.textContent.trim();
    if (/mono/i.test(s.fontFamily) && fs <= 13 && txt.length <= 80) return true;
    if (s.textTransform === "uppercase" && parseFloat(s.letterSpacing) > 0 && txt.length <= 80) return true;
    return false;
  };
  for (const el of document.body.querySelectorAll("*")) {
    if (seen.has(el) || el.matches("script, style, template, svg, svg *, br, html, body, main, section, header, footer, nav, table, tbody, thead, tr, ul, ol")) continue;
    if (!el.textContent.trim() || excluded(el) || !visible(el)) continue;
    const s = getComputedStyle(el);
    if (!isLabel(el, s)) continue;
    // A label's lines: every word box under it (children included).
    const boxes = [];
    const tw = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    for (let n = tw.nextNode(); n; n = tw.nextNode()) {
      if (n.parentElement.closest("pre, code") && !el.closest("pre, code")) continue;
      const pe = n.parentElement; const ps = getComputedStyle(pe);
      if (ps.display === "none" || ps.position === "absolute") continue;
      const t = n.nodeValue; const re = /\S+/g; let m;
      while ((m = re.exec(t))) { const r = document.createRange(); r.setStart(n, m.index); r.setEnd(n, m.index + m[0].length); for (const x of r.getClientRects()) if (x.width > 0 && x.height > 0) boxes.push({ top: x.top, bottom: x.bottom, left: x.left, right: x.right, words: 1 }); }
    }
    // Skip containers of block children (a card with a mono font): only leaf-ish labels.
    if ([...el.children].some((c) => BLOCKISH.has(getComputedStyle(c).display) && !ATOMIC.has(getComputedStyle(c).display))) continue;
    // A row of whole tags (inline blocks and nothing else) wraps between its tags: the lone rule reads it as a row.
    if (el.children.length >= 2 && [...el.children].every((c) => ATOMIC.has(getComputedStyle(c).display)) && [...el.childNodes].every((n) => n.nodeType !== 3 || !n.nodeValue.trim())) continue;
    const lines = linesOf(boxes);
    // One unbroken token longer than 24 characters (a CAIP-2 id, a hash, an
    // address) has no word boundary to keep; it may break where it must.
    if (lines.length > 1 && /^\S{25,}$/.test(el.textContent.trim())) continue;
    if (lines.length > 1) { seen.add(el); out.push({ rule: "split: label on more than one line", path: pathOf(el), text: snippet(el), lines: lines.map((l) => `${l.w}px/${l.words}w`).join(" ") }); }
  }

  // 3. Lone items. A row of links or chips (.ml-items, or a container whose
  // children are all links or chips), and any grid or wrapping flex box of 3+
  // children of one kind (same tag and first class: cards, stats, facts,
  // footer links), must not end on one item while another row holds 2+. A last
  // item that spans the row (90% or more of it) is a deliberate stack; a flex
  // item is read at its basis, not at the width it grew to. A card grid whose
  // last row is short but not alone is reported as a warning only.
  const ITEM = "a, button, .btn, [class*='chip'], [class*='pill'], [class*='badge'], [class*='tag']";
  const sig = (c) => `${c.tagName}.${String(c.getAttribute("class") || "").trim().split(/\s+/)[0] || ""}`;
  for (const el of document.body.querySelectorAll("*")) {
    const kids = [...el.children].filter((c) => !c.matches("script, style, template, br"));
    if (kids.length < 3) continue;
    const s = getComputedStyle(el);
    const grid = s.display === "grid" || s.display === "inline-grid";
    const wrapFlex = (s.display === "flex" || s.display === "inline-flex") && s.flexWrap === "wrap";
    // A row holds items and separators only: a paragraph of prose with links in it is not a row.
    const bare = [...el.childNodes].every((n) => n.nodeType !== 3 || /^[\s·|/•,→-]*$/.test(n.nodeValue));
    const linkRow = kids.length >= 4 && (el.matches(".ml-items") || (bare && kids.every((c) => c.matches(ITEM)) && el.tagName !== "NAV" && !el.matches("ul, ol, table, tbody, tr")));
    if (!linkRow && !grid && !wrapFlex) continue;
    if (el.matches("nav, nav *, table, tbody, thead, tr, p") || excluded(el) || !visible(el)) continue;
    const vis = kids.filter((c) => visible(c) && getComputedStyle(c).position !== "absolute");
    if (vis.length < 3) continue;
    if (!linkRow && new Set(vis.map(sig)).size > 1) continue; // parts of one thing (a name, a price, a blurb) laid out on purpose
    // A grid that places its children in named columns (a method, a path, a note) is a layout, not a list.
    if (grid && vis.some((c) => !/^(auto|1)$/.test(getComputedStyle(c).gridColumnStart))) continue;
    const rows = [];
    for (const c of vis) {
      const r = c.getBoundingClientRect(); const mid = (r.top + r.bottom) / 2;
      const row = rows.find((x) => mid >= x.top && mid <= x.bottom);
      if (row) { row.n++; row.top = Math.min(row.top, r.top); row.bottom = Math.max(row.bottom, r.bottom); }
      else rows.push({ top: r.top, bottom: r.bottom, n: 1 });
    }
    rows.sort((a, b) => a.top - b.top);
    if (rows.length < 2) continue;
    const counts = rows.map((r) => r.n);
    // Runs inside the browser page (page.evaluate), where no module is imported: a loop, not maxOf.
    const max = counts.reduce((m, n) => (n > m ? n : m), 0);
    if (max < 2) continue; // one column: a stack, not a row
    const cw = el.clientWidth - parseFloat(s.paddingLeft) - parseFloat(s.paddingRight);
    const lastKid = vis[vis.length - 1];
    const ls = getComputedStyle(lastKid);
    let lastW = lastKid.getBoundingClientRect().width;
    if ((s.display === "flex" || s.display === "inline-flex") && parseFloat(ls.flexGrow) > 0) {
      const basis = ls.flexBasis;
      lastW = /px$/.test(basis) ? parseFloat(basis) : /%$/.test(basis) ? (parseFloat(basis) / 100) * cw : Math.min(lastW, lastKid.scrollWidth);
    }
    if (lastW >= 0.9 * cw) continue; // a full-row span is a stacked layout, not a stray
    const last = counts[counts.length - 1];
    if (last === 1) out.push({ rule: "lone: the last row holds one item", path: pathOf(el), text: snippet(lastKid), lines: counts.join(" / ") });
    else if (last < max && grid && vis.every((c) => c.getBoundingClientRect().height >= 28)) out.push({ rule: "uneven: a card grid's last row is short", warn: true, path: pathOf(el), text: snippet(lastKid), lines: counts.join(" / ") });
  }
  // 3b. A placeholder fits its field, and an ellipsis does not cut a short text.
  const cv = document.createElement("canvas").getContext("2d");
  for (const el of document.querySelectorAll("input[placeholder]")) {
    if (el.value || !visible(el)) continue;
    const s = getComputedStyle(el);
    cv.font = `${s.fontStyle} ${s.fontWeight} ${s.fontSize} ${s.fontFamily}`;
    const w = cv.measureText(el.placeholder).width;
    const room = el.clientWidth - parseFloat(s.paddingLeft) - parseFloat(s.paddingRight);
    if (w > room + 1) out.push({ rule: "placeholder: the placeholder is wider than its field", path: pathOf(el), text: el.placeholder.slice(0, 90), lines: `${Math.round(w - room)}px over` });
  }
  for (const el of document.body.querySelectorAll("*")) {
    if (getComputedStyle(el).textOverflow !== "ellipsis" || !el.textContent.trim() || !visible(el)) continue;
    if (ellipsisOk.some(([sel]) => el.matches(sel))) continue;
    if (el.scrollWidth > el.clientWidth + 1 && el.textContent.trim().length < 60) out.push({ rule: "ellipsis: an ellipsis cuts a short text", path: pathOf(el), text: snippet(el), lines: `${el.scrollWidth - el.clientWidth}px cut` });
  }
  // 4. A label kept whole must not run past the viewport (the body clips
  // sideways overflow, so this reads boxes, not scrollWidth). Content inside
  // its own horizontal scroller is reachable and passes.
  const scrolls = (el) => { for (let e = el.parentElement; e && e !== document.body; e = e.parentElement) { const x = getComputedStyle(e).overflowX; if (x === "auto" || x === "scroll") return true; } return false; };
  for (const el of document.body.querySelectorAll("main *, footer *, header *")) {
    if (el.children.length || !el.textContent.trim() || excluded(el)) continue;
    const r = el.getBoundingClientRect();
    if (r.width > 0 && r.right > innerWidth + 1 && visible(el) && !scrolls(el)) { out.push({ rule: "overflow: text runs past the viewport", path: pathOf(el), text: snippet(el), lines: `${Math.round(r.right - innerWidth)}px past` }); }
  }
  // 5. A code token inside prose or a table cell breaks only at its own
  // punctuation (an underscore, dot, slash, hyphen): a break between two
  // letters or digits splits a name mid-word. A run of more than 24 letters
  // and digits (a hash, an address) has no other break point and may split.
  const ALNUM = /[A-Za-z0-9]/;
  for (const el of document.body.querySelectorAll("code, kbd, samp")) {
    if (el.closest("pre") || excluded(el, true) || !visible(el)) continue;
    let bad = null;
    const tw = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    for (let n = tw.nextNode(); n && !bad; n = tw.nextNode()) {
      const t = n.nodeValue; const re = /\S+/g; let m;
      while (!bad && (m = re.exec(t))) {
        const r = document.createRange(); r.setStart(n, m.index); r.setEnd(n, m.index + m[0].length);
        if ([...r.getClientRects()].filter((x) => x.width > 0 && x.height > 0).length < 2) continue;
        let prev = null;
        for (let i = 0; i < m[0].length; i++) {
          const c = document.createRange(); c.setStart(n, m.index + i); c.setEnd(n, m.index + i + 1);
          const x = [...c.getClientRects()].find((q) => q.height > 0);
          if (!x) continue;
          if (prev && (x.top + x.bottom) / 2 > prev.bottom) {
            const at = m.index + i;
            // A camelCase seam ("sort|Keys") is a word boundary, not mid-word.
            const camel = /[a-z0-9]/.test(t[at - 1] || "") && /[A-Z]/.test(t[at]) && /[a-z]/.test(t[at + 1] || "");
            if (ALNUM.test(t[at - 1] || "") && ALNUM.test(t[at]) && !camel) {
              let a0 = at - 1; while (a0 > 0 && ALNUM.test(t[a0 - 1])) a0--;
              let b0 = at; while (b0 + 1 < t.length && ALNUM.test(t[b0 + 1])) b0++;
              if (b0 - a0 + 1 <= 24) { bad = `${t.slice(a0, at)}|${t.slice(at, b0 + 1)}`; break; }
            }
          }
          prev = x;
        }
      }
    }
    if (bad) out.push({ rule: "break: code token split mid-word", path: pathOf(el), text: snippet(el), lines: bad });
  }
  // 6. A row of items joined by a drawn dot never begins a line with the dot.
  // The dot is a "·" ::before; on the item that starts a line it must sit
  // left of the row's box (in the item's pulled-back padding) with the row
  // clipping it. A dot inside the row, or a row that does not clip, shows.
  for (const el of document.body.querySelectorAll("main *, footer *, header *")) {
    if (getComputedStyle(el, "::before").content !== '"·"' || !visible(el)) continue;
    const prev = el.previousElementSibling;
    const row = el.parentElement, a = row.getBoundingClientRect(), b = el.getBoundingClientRect();
    if (!prev || !(b.top > prev.getBoundingClientRect().top + 4)) continue; // not the start of a wrapped line
    const dotRight = b.left + parseFloat(getComputedStyle(el).paddingLeft);
    if (dotRight > a.left + 1 || getComputedStyle(row).clipPath === "none") out.push({ rule: "sep: a wrapped row begins a line with its separator dot", path: pathOf(el), text: snippet(el), lines: `${Math.round(dotRight - a.left)}px into the row` });
  }
  // Lines a set of word boxes covers.
  const lineCount = (boxes) => { const mids = []; for (const x of boxes) { const mid = (x.top + x.bottom) / 2; if (!mids.some((y) => Math.abs(y - mid) < (x.bottom - x.top) / 2)) mids.push(mid); } return mids.length; };
  // ownOnly: only the text this block lays out itself (not a nested block's).
  const ownBlock = (n, root) => { for (let e = n.parentElement; e && e !== root; e = e.parentElement) { const d = getComputedStyle(e).display; if (BLOCKISH.has(d) && !ATOMIC.has(d)) return false; } return true; };
  const textBoxes = (root, ownOnly = false) => {
    const boxes = [];
    const tw = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let n = tw.nextNode(); n; n = tw.nextNode()) {
      const ps = getComputedStyle(n.parentElement);
      if (ps.display === "none" || ps.position === "absolute") continue;
      if (ownOnly && !ownBlock(n, root)) continue;
      const re = /\S+/g; let m;
      while ((m = re.exec(n.nodeValue))) { const r = document.createRange(); r.setStart(n, m.index); r.setEnd(n, m.index + m[0].length); for (const x of r.getClientRects()) if (x.width > 0 && x.height > 0) boxes.push({ top: x.top, bottom: x.bottom, left: x.left, right: x.right, word: m[0] }); }
    }
    return boxes;
  };
  // 7. A row of items (a meta row) breaks between its items, never inside one.
  // An item is a child of a row of 2+ inline items joined by a drawn dot or a
  // row class (.ml-meta, .ml-items, a sepRowCss row), or a phrase between two
  // "·" in one line of text. One unbroken token over 24 characters may break.
  const itemSplit = (el, label) => out.push({ rule: "item: a row item breaks inside itself", path: pathOf(el), text: label.slice(0, 90), lines: "2+ lines" });
  for (const row of document.body.querySelectorAll("main *, footer *, header *")) {
    if (excluded(row) || !visible(row)) continue;
    const kids = [...row.children].filter((c) => !c.matches("script, style, template, br") && visible(c));
    if (kids.length < 2) continue;
    const dotted = kids.slice(1).some((c) => getComputedStyle(c, "::before").content === '"·"');
    if (!dotted && !row.matches(".ml-meta, .ml-items")) continue;
    // A row lays its items side by side: a list whose bullet is a drawn dot is not a row.
    const tops = kids.map((c) => Math.round(c.getBoundingClientRect().top));
    if (new Set(tops).size === tops.length) continue;
    for (const c of kids) {
      const d = getComputedStyle(c).display;
      if (BLOCKISH.has(d) && !ATOMIC.has(d) && d !== "flex") continue;
      const t = c.textContent.trim();
      if (!t || /^\S{25,}$/.test(t) || c.closest("pre, code")) continue;
      if (lineCount(textBoxes(c)) > 1) { itemSplit(c, t); break; }
    }
  }
  for (const el of textBlocks) {
    // A heading that names a step with a dot ("Step 1 · Pick a mode") is a title that wraps balanced, not a row.
    if (/^H[1-6]$/.test(el.tagName)) continue;
    const boxes = textBoxes(el, true);
    if (!boxes.some((b) => b.word === "·")) continue;
    const phrases = [[]];
    for (const b of boxes) { if (b.word === "·") phrases.push([]); else phrases[phrases.length - 1].push(b); }
    // A meta row's items are short phrases; a sentence that uses one "·" is prose.
    if (phrases.some((ph) => ph.length > 8)) continue;
    // A phrase wider than the whole line (its words side by side) cannot stay on one line; it breaks where it must.
    const roomW = el.clientWidth - parseFloat(getComputedStyle(el).paddingLeft) - parseFloat(getComputedStyle(el).paddingRight);
    const span = (ph) => ph.reduce((w, b) => w + (b.right - b.left), 0) + (ph.length - 1) * parseFloat(getComputedStyle(el).fontSize) * 0.25;
    const bad = phrases.find((ph) => ph.length > 1 && lineCount(ph) > 1 && span(ph) <= roomW);
    if (bad) itemSplit(el, bad.map((b) => b.word).join(" "));
  }
  // 8. Side by side, a row of cards reads as a set: a short caption (13 px or
  // less) in a grid cell stays within two lines at desktop widths, every
  // card in one row gives its heading the same number of lines, and a card
  // grid spans the column it sits in (no gutter at its right edge).
  if (width >= 1000) {
    for (const g of document.body.querySelectorAll("main *")) {
      const gs = getComputedStyle(g);
      if (!(gs.display === "grid" || (gs.display === "flex" && gs.flexWrap === "wrap"))) continue;
      if (excluded(g) || !visible(g) || g.closest("table, nav, pre")) continue;
      const kids = [...g.children].filter((c) => visible(c) && getComputedStyle(c).position !== "absolute");
      if (kids.length < 2 || new Set(kids.map(sig)).size > 1) continue;
      const rows = new Map();
      for (const c of kids) { const top = Math.round(c.getBoundingClientRect().top); if (!rows.has(top)) rows.set(top, []); rows.get(top).push(c); }
      if (![...rows.values()].some((r) => r.length >= 2)) continue;
      for (const c of kids) {
        for (const cap of c.querySelectorAll("div, p, span")) {
          if (cap.children.length || !cap.textContent.trim() || excluded(cap)) continue;
          const cs = getComputedStyle(cap), fs = parseFloat(cs.fontSize);
          if (!(fs <= 12 || (fs <= 13 && /mono/i.test(cs.fontFamily))) || cap.closest("pre, code, table")) continue;
          if (lineCount(textBoxes(cap)) > 2) out.push({ rule: "caption: a card's short caption runs past two lines", path: pathOf(cap), text: snippet(cap), lines: `${lineCount(textBoxes(cap))} lines` });
        }
      }
      for (const r of rows.values()) {
        if (r.length < 2) continue;
        const heads = r.map((c) => c.querySelector("h2, h3, h4"));
        // A label heading (seven words or fewer); a title of an article is content and runs its length.
        if (heads.some((h) => !h || h.textContent.trim().split(/\s+/).length > 7)) continue;
        const counts = heads.map((h) => lineCount(textBoxes(h)));
        if (new Set(counts).size > 1) out.push({ rule: "cardhead: card headings in one row take different line counts", path: pathOf(g), text: heads.map((h) => h.textContent.trim()).join(" | ").slice(0, 90), lines: counts.join(" / ") });
      }
      if (kids.every((c) => c.getBoundingClientRect().height >= 60)) {
        const p = g.parentElement, ps = getComputedStyle(p);
        const inner = p.getBoundingClientRect().right - parseFloat(ps.paddingRight) - parseFloat(ps.borderRightWidth);
        const right = Math.max(...kids.map((c) => c.getBoundingClientRect().right));
        if (inner - right > 24 && p.getBoundingClientRect().width > 600) out.push({ rule: "span: a card grid stops short of its column", path: pathOf(g), text: snippet(kids[0]).slice(0, 60), lines: `${Math.round(inner - right)}px short` });
      }
    }
  }
  return out;
}

async function settle(page) {
  // Scroll the whole page so scroll-reveal sections render, then return to the top.
  // Returns false when API-drawn content never replaced its spinner.
  // Each phase is marked on the page, so a page past its deadline is failed
  // with the phase it stopped in (settlePhase), not only the deadline.
  return page.evaluate(async () => {
    window.__wrapPhase = "scroll";
    const step = Math.max(200, Math.floor(innerHeight * 0.8));
    // Bounded: a page that grows as it scrolls cannot keep this loop going.
    for (let y = 0, k = 0; y < document.documentElement.scrollHeight && k < 600; y += step, k++) { scrollTo(0, y); await new Promise((r) => setTimeout(r, 40)); }
    scrollTo(0, document.documentElement.scrollHeight); await new Promise((r) => setTimeout(r, 150));
    scrollTo(0, 0); await new Promise((r) => setTimeout(r, 100));
    // A page that draws its content from an API (report pages) shows a spinner
    // until it lands, then binds widows after its own fonts load. Wait for the
    // spinner to go (bounded), then for fonts, then one frame, so the audit
    // measures the bound text and never a page whose content has not arrived.
    window.__wrapPhase = "spinner";
    // A deadline of wall time, not a count of pauses (a loaded runner stretches
    // each pause); this runs in the page, so the shared helper is not in reach.
    for (const until = Date.now() + 60_000; Date.now() < until && document.querySelector("#app[data-api] > .status .spin");) await new Promise((r) => setTimeout(r, 100));
    const drawn = !document.querySelector("#app[data-api] > .status .spin");
    window.__wrapPhase = "fonts";
    await document.fonts.ready;
    // The wrap passes (assets/js/site-chrome.js) run in short turns, and a part
    // drawn after load (a report) waits for a running pass: measure once the
    // page marks them done (<html data-wrap-passes="done">), so a layout is
    // never read between two turns or before the first. A page that loads the
    // passes and never marks them done is not measured: the page deadline
    // fails it in this phase.
    window.__wrapPhase = "passes";
    const done = () => !window.a402BindWidows || (document.documentElement.getAttribute("data-wrap-passes") === "done" && !window.a402Busy);
    while (!done()) await new Promise((r) => setTimeout(r, 50));
    window.__wrapPhase = "frame";
    await new Promise((r) => requestAnimationFrame(() => r()));
    window.__wrapPhase = "audit";
    return drawn;
  });
}

// The page list: WRAP_PAGES, or the sitemap plus every wiki page, with each
// generated family cut to its sample unless WRAP_ALL=1.
const hashOrder = (p) => createHash("sha256").update(p).digest("hex");
async function mapLimit(items, n, fn) {
  const out = new Array(items.length); let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => { while (i < items.length) { const k = i++; out[k] = await fn(items[k], k); } }));
  return out;
}
async function pageList() {
  if (process.env.WRAP_PAGES) return process.env.WRAP_PAGES.split(",").map((p) => p.trim()).filter(Boolean);
  const xml = await (await fetch(`${BASE}/sitemap.xml`)).text();
  const paths = [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => { const u = new URL(m[1].replace(/&amp;/g, "&")); return u.pathname + u.search; });
  // Every wiki page renders at /docs/<slug> (Home is /docs, Adapters is /docs/adapters).
  let wiki = [];
  try { wiki = readdirSync(join(ROOT, "wiki")).filter((f) => f.endsWith(".md") && !f.startsWith("_")).map((f) => f.slice(0, -3)); } catch {}
  // A switched wiki page (src/docs.js SWITCHED_DOC_SLUGS: Lightning) is served
  // only while its switch reads on, and the sitemap lists it exactly then; the
  // server measured here may have it off (TARGET_URL), so it is read only when
  // the sitemap lists it. This suite's own boot turns Lightning on.
  const sitemapPaths = new Set(paths);
  for (const slug of wiki) {
    const p = slug === "Home" ? "/docs" : slug === "Adapters" ? "/docs/adapters" : `/docs/${slug}`;
    if (SWITCHED_DOC_SLUGS.includes(slug) && !sitemapPaths.has(p)) continue;
    paths.push(p);
  }
  const all = [...new Set(paths)].filter((p) => !NOT_A_PAGE.test(p.split("?")[0]));
  const byFamily = new Map();
  for (const p of all) { const f = familyOf(p); if (!byFamily.has(f)) byFamily.set(f, []); byFamily.get(f).push(p); }
  const chosen = [];
  for (const [fam, list] of byFamily) {
    if (ONLY_FAMILIES.length && !ONLY_FAMILIES.includes(fam)) continue;
    if (fam === "pages" || WRAP_ALL || list.length <= SAMPLE) { pushAll(chosen, list); continue; }
    // The sample leads with the pages most likely to wrap badly: the longest
    // h1, then the longest code token (a parameter name), then a fixed hash order.
    const scored = await mapLimit(list, 16, async (p) => {
      let h1 = 0, code = 0;
      try {
        const html = await (await fetch(`${BASE}${p}`)).text();
        const m = html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i); if (m) h1 = stripTags(m[1], "").trim().length;
        for (const c of html.matchAll(/<code[^>]*>([^<]{1,200})<\/code>/gi)) code = Math.max(code, maxOf(c[1].split(/\s+/).map((w) => w.length)));
      } catch {}
      return { p, h1, code };
    });
    const pick = new Set();
    const take = (arr, n) => { for (const x of arr) { if (pick.size >= SAMPLE || n <= 0) break; if (!pick.has(x.p)) { pick.add(x.p); n--; } } };
    const third = Math.ceil(SAMPLE / 3);
    take(scored.slice().sort((a, b) => b.h1 - a.h1 || (a.p < b.p ? -1 : 1)), third);
    take(scored.slice().sort((a, b) => b.code - a.code || (a.p < b.p ? -1 : 1)), third);
    take(scored.slice().sort((a, b) => (hashOrder(a.p) < hashOrder(b.p) ? -1 : 1)), SAMPLE);
    for (const p of PINNED) if (list.includes(p)) pick.add(p);
    pushAll(chosen, list.filter((p) => pick.has(p)));
  }
  return chosen;
}

const BASELINE_FILE = join(ROOT, "scripts", "wrap-baseline.json");
const ruleOf = (f) => f.rule.split(":")[0];
let failures = 0; // a page that did not load or draw, a self-test, a baseline guard
const measured = {}; // "<path> @<width>" -> { rule: count }
const findingLines = {}; // "<path> @<width>" -> { rule: [line] }
const famTotals = {};
const ruleTotals = {}; // width -> rule -> count
const warnings = [];
const t0 = Date.now();
let PAGES = [];
let DATA_BASE = null;
try {
  if (!BASE) await boot();
  PAGES = await pageList();
  // This suite's own boot turns every switched wiki page on, so none is left
  // out: the sitemap rule above only drops a page a TARGET_URL server has off.
  if (!process.env.TARGET_URL && !process.env.WRAP_PAGES && !ONLY_FAMILIES.length) {
    const missing = SWITCHED_DOC_SLUGS.filter((slug) => !PAGES.includes(`/docs/${slug}`));
    if (missing.length) { console.log(`FAIL - the own boot leaves out a switched wiki page: ${missing.join(", ")}`); failures++; }
  }
  const dataPages = process.env.WRAP_DATA === "0" || process.env.TARGET_URL ? [] : DATA_PAGES.filter((p) => !process.env.WRAP_PAGES || PAGES.includes(p));
  if (dataPages.length) DATA_BASE = await bootWithData();
  const jobs = [...PAGES.map((path) => ({ path, base: BASE, name: path })), ...dataPages.map((path) => ({ path, base: DATA_BASE, name: `${path} (data)` }))];
  // Glyph advances unhinted, as macOS lays them out: Linux Chromium's default
  // hinting rounds each advance to a whole pixel, which moves line breaks, so
  // the same page measured on a Linux runner and a Mac would differ.
  const browser = await chromium.launch({ args: LAUNCH_ARGS });
  try {
    // Self-test: with the thresholds the sweep uses, the audit flags a block
    // whose last line is one (wide) word and passes a one-line block.
    {
      const page = await browser.newPage({ viewport: { width: 600, height: 400 } });
      await page.setContent(`<!doctype html><body style="margin:0;font:16px/1.4 monospace"><p style="width:300px">aaaa bbbb cccc dddd eeee ffff gggg hhhh iiii jjjj kkkk llll qqqqqqqqqqqqq</p><p style="width:300px">one short line</p></body>`);
      const found = await page.evaluate(audit, { exclude: EXCLUDE, width: 600, ragFrac: RAG_MIN_FRACTION, ragWords: RAG_MIN_WORDS, ellipsisOk: ELLIPSIS_OK, narrowOk: NARROW_OK });
      await page.close();
      const caught = found.some((f) => /^rag/.test(f.rule) && f.text.includes("qqqq"));
      const clean = !found.some((f) => f.text.includes("one short line"));
      console.log(`${caught && clean ? "ok" : "FAIL"} - self-test: a one-word last line is flagged (${caught}) and a one-line block is not (${clean})`);
      if (!caught || !clean) failures++;
    }
    // Self-test: a wrapped row whose second line begins with its drawn dot is
    // flagged; the same row with the dot pulled left of a clipping row is not.
    {
      const page = await browser.newPage({ viewport: { width: 600, height: 400 } });
      const row = (cls) => `<div class="${cls}" style="width:200px;display:flex;flex-wrap:wrap"><span>aaaaaaaaaaaa one</span><span>bbbbbbbbbbbb two</span></div>`;
      await page.setContent(`<!doctype html><style>span{white-space:nowrap}.bad>span+span::before{content:"·";padding:0 8px}.good{column-gap:24px;clip-path:inset(-6px)}.good>span{position:relative;margin-left:-24px;padding-left:24px}.good>span::before{content:"·";position:absolute;left:0;width:24px;text-align:center}</style><body style="margin:40px;font:16px/1.4 monospace"><main>${row("bad")}${row("good")}</main></body>`);
      const found = (await page.evaluate(audit, { exclude: EXCLUDE, width: 600, ragFrac: RAG_MIN_FRACTION, ragWords: RAG_MIN_WORDS, ellipsisOk: ELLIPSIS_OK, narrowOk: NARROW_OK })).filter((f) => /^sep/.test(f.rule));
      await page.close();
      const caught = found.some((f) => /div\.bad/.test(f.path));
      const clean = !found.some((f) => /div\.good/.test(f.path));
      console.log(`${caught && clean ? "ok" : "FAIL"} - self-test: a line that begins with its separator dot is flagged (${caught}) and a clipped one is not (${clean})`);
      if (!caught || !clean) failures++;
    }
    // Self-test, one fixture per rule: each bad block is flagged under its own
    // rule and its good twin is not.
    {
      const page = await browser.newPage({ viewport: { width: 900, height: 900 } });
      const W = "&#8288;";
      const cases = [
        ["early", `<p id="early-bad" style="width:300px">alpha beta zeta&nbsp;eta&nbsp;theta&nbsp;iota&nbsp;kappa</p>`, `<p id="early-good" style="width:300px">alpha beta gamma delta epsilon zeta eta theta iota</p>`],
        ["rag", `<div id="divrag-bad" style="width:300px">aaaa bbbb cccc dddd eeee ffff qqqqqq</div>`, `<div id="divrag-good" style="width:300px">aaaa bbbb cccc dddd eeee ffff</div>`],
        ["hyphen", `<p id="hyphen-bad" style="width:120px">see the proof-of-work tier</p>`, `<p id="hyphen-good" style="width:150px">see the proof-${W}of-${W}work tier now</p>`],
        ["midword", `<p id="midword-bad" style="width:110px;overflow-wrap:anywhere">value $304,196,581,325</p>`, `<p id="midword-good" style="width:140px;overflow-wrap:anywhere">value $304,196,581</p>`],
        ["mono", `<p id="mono-bad" style="width:200px;font:12px/1.4 monospace">positions are folded by id and the figure excludes shorts, cash and most other holdings</p>`, `<p id="mono-good" style="width:200px;font:14px/1.4 sans-serif">positions are folded by id and the figure excludes shorts, cash and most other holdings</p>`],
        ["lone", `<div id="lone-bad" style="display:grid;grid-template-columns:repeat(3,100px)">${"<div class=c>card</div>".repeat(4)}</div>`, `<div id="lone-good" style="display:grid;grid-template-columns:repeat(3,100px)">${"<div class=c>card</div>".repeat(6)}</div>`],
        ["lone", `<div id="flexlone-bad" style="display:flex;flex-wrap:wrap;width:300px">${"<div class=s style=\"flex:1 1 140px\">stat</div>".repeat(5)}</div>`, `<div id="flexlone-good" style="display:flex;flex-wrap:wrap;width:300px">${"<div class=s style=\"flex:1 1 140px\">stat</div>".repeat(4)}</div>`],
        ["placeholder", `<input id="ph-bad" style="width:80px" placeholder="describe a task: decode a token">`, `<input id="ph-good" style="width:200px" placeholder="search">`],
        ["item", `<div id="item-bad" class="ml-meta" style="display:block;width:220px"><span>one</span> <span>alpha beta gamma delta epsilon</span></div>`, `<div id="item-good" class="ml-meta" style="display:block;width:220px"><span style="white-space:nowrap">one</span> <span style="white-space:nowrap">alpha beta</span></div>`],
        ["narrow", `<p id="narrow-bad" style="max-width:500px">a paragraph held to a cap of its own beside empty space reads as a thin column on a wide page</p>`, `<p id="narrow-good">a paragraph that fills the width its section offers it runs to the right edge of the section and only then takes a second line of its own, as here</p>`],
        ["narrow", `<ul id="narrowlist-bad" style="max-width:500px"><li>an item in a capped list wraps at the cap of its list, not at the edge of the section around it</li></ul>`, `<p id="narrowok-good" style="max-width:500px">a paragraph named on the allowance list keeps its cap, with the reason for it written beside its name</p>`],
        ["narrow", `<div id="narrowbox-bad" style="max-width:500px"><p>a paragraph inside a narrow wrapper fills the wrapper, and the wrapper leaves half of the page empty</p></div>`, `<div id="narrowbox-good" style="display:flex"><p style="width:450px">a paragraph in one column of two fills its column, and the other column beside it holds the rest</p><p style="width:450px">the rest</p></div>`],
        ["ellipsis", `<div id="ell-bad" style="width:60px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">short label text</div>`, `<div id="ell-good" style="width:300px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">short label text</div>`],
      ];
      await page.setContent(`<!doctype html><body style="margin:0;font:16px/1.4 monospace"><main>${cases.map(([, bad, good]) => `<section style="margin:0 0 30px">${bad}</section><section style="margin:0 0 30px">${good}</section>`).join("")}</main></body>`);
      const found = await page.evaluate(audit, { exclude: EXCLUDE, width: 900, ragFrac: RAG_MIN_FRACTION, ragWords: RAG_MIN_WORDS, ellipsisOk: ELLIPSIS_OK, narrowOk: [...NARROW_OK, ["#narrowok-good", "self-test"]] });
      await page.close();
      for (const [rule, bad, good] of cases) {
        const id = (h) => h.match(/id="([^"]+)"/)[1];
        const hit = (x) => found.some((f) => ruleOf(f) === rule && f.path.includes(`#${id(x)}`));
        const caught = hit(bad), clean = !hit(good);
        console.log(`${caught && clean ? "ok" : "FAIL"} - self-test ${rule}: #${id(bad)} is flagged (${caught}) and #${id(good)} is not (${clean})`);
        if (!caught || !clean) failures++;
      }
    }
    // Self-test, the last-word hold beside inline code (assets/js/site-chrome.js,
    // the file as served): at some width the plain layout ends on one word or
    // on the tail of a code name, and with the script no width does, with each
    // code name whole where its last word was held. (Under 450 px the hold would
    // leave the line above it under 60% full, so it is not kept there.)
    {
      const script = readFileSync(join(ROOT, "assets", "js", "site-chrome.js"), "utf8");
      const texts = {
        "a word after a code name": `Every claim links to the surface that proves it, and the page is made from one list kept in <code>src/why.js</code> today.`,
        "a code name last": `Run the proxy alone on a machine of your own, then point any OpenAI client at it by setting <code>http://127.0.0.1:8412/v1</code>.`,
      };
      const lone = async (html, withScript) => {
        const page = await browser.newPage({ viewport: { width: 1300, height: 900 } });
        const ps = Array.from({ length: 40 }, (_, i) => `<p style="width:${450 + i * 10}px">${html}</p>`).join("");
        await page.setContent(`<!doctype html><body style="margin:0;font:16px/1.4 sans-serif"><main>${ps}</main>${withScript ? "" : "<script>window.a402BindWidows=undefined</script>"}</body>`);
        if (withScript) {
          await page.addScriptTag({ content: script });
          await page.evaluate(() => window.a402BindWidows(document));
          await page.waitForFunction(() => document.documentElement.getAttribute("data-wrap-passes") === "done" && !window.a402Busy, null, { timeout: 30_000 });
        }
        // Lines that hold one word or less: a word is a run of text with no space in it, whatever boxes it crosses.
        const n = await page.evaluate(() => [...document.querySelectorAll("p")].filter((p) => {
          const r = document.createRange(), chars = [];
          const tw = document.createTreeWalker(p, NodeFilter.SHOW_TEXT);
          for (let t = tw.nextNode(); t; t = tw.nextNode()) for (let i = 0; i < t.data.length; i++) { r.setStart(t, i); r.setEnd(t, i + 1); const b = r.getClientRects()[0]; chars.push([t.data[i], b && b.height ? (b.top + b.bottom) / 2 : null]); }
          const last = chars.findLast((c) => c[1] !== null && /\S/.test(c[0]))[1];
          const first = chars.find((c) => c[1] !== null)[1];
          const tail = chars.filter((c) => c[1] !== null && Math.abs(c[1] - last) < 6).map((c) => c[0]).join("").trim();
          return last - first > 6 && !/\s/.test(tail);
        }).length);
        await page.close();
        return n;
      };
      for (const [name, html] of Object.entries(texts)) {
        const bare = await lone(html, false), held = await lone(html, true);
        const pass = bare > 0 && held === 0;
        console.log(`${pass ? "ok" : "FAIL"} - self-test last word beside code (${name}): ${bare} of 40 widths end on a lone word laid out plain, ${held} with site-chrome.js`);
        if (!pass) failures++;
      }
    }
    // Self-test, a page that stops answering is failed with the place it is in.
    {
      const page = await watchPage(await browser.newPage());
      await page.setContent("<!doctype html><p>x</p>");
      page.evaluate(() => { const spinHere = () => { for (;;) { /* never returns */ } }; spinHere(); }).catch(() => {});
      await new Promise((r) => setTimeout(r, 200));
      const at = await page.heldAt();
      const pass = /^in script: spinHere /.test(at);
      console.log(`${pass ? "ok" : "FAIL"} - self-test held page: the script it is in is named (${at.slice(0, 80)})`);
      if (!pass) failures++;
      await withDeadline(page.close(), 10_000).catch(() => {});
    }
    // Self-test, the card-row rules (read at 1000 px and up): each bad row is
    // flagged under its own rule and its good twin is not.
    {
      const page = await browser.newPage({ viewport: { width: 1200, height: 900 } });
      const card = (inner) => `<div class=card style="border:1px solid;min-height:70px">${inner}</div>`;
      const grid = (id, cards, style = "") => `<div style="width:1100px"><div id="${id}" style="display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:30px;${style}">${cards.join("")}</div></div>`;
      const cases = [
        ["caption", grid("cap-bad", [card(`<p style="font-size:12px;margin:0;width:120px">a short caption that runs on well past two lines here</p>`), card(`<p style="font-size:12px;margin:0;width:120px">short</p>`)]), grid("cap-good", [card(`<p style="font-size:12px;margin:0">a short caption on one line</p>`), card(`<p style="font-size:12px;margin:0">short</p>`)])],
        ["cardhead", grid("head-bad", [card(`<h3 style="width:120px;margin:0">One formula for every seller</h3>`), card(`<h3 style="margin:0">Steps</h3>`)]), grid("head-good", [card(`<h3 style="margin:0">One formula for all</h3>`), card(`<h3 style="margin:0">Steps</h3>`)])],
        ["span", grid("span-bad", [card("a"), card("b")], "width:600px"), grid("span-good", [card("a"), card("b")])],
      ];
      await page.setContent(`<!doctype html><body style="margin:0;font:16px/1.4 sans-serif"><main>${cases.map(([, bad, good]) => `<section style="margin:0 0 30px">${bad}</section><section style="margin:0 0 30px">${good}</section>`).join("")}</main></body>`);
      const found = await page.evaluate(audit, { exclude: EXCLUDE, width: 1200, ragFrac: RAG_MIN_FRACTION, ragWords: RAG_MIN_WORDS, ellipsisOk: ELLIPSIS_OK, narrowOk: NARROW_OK });
      await page.close();
      for (const [rule, bad, good] of cases) {
        const id = (h) => h.match(/id="([^"]+)"/)[1];
        const hit = (x) => found.some((f) => ruleOf(f) === rule && f.path.includes(`#${id(x)}`));
        const caught = hit(bad), clean = !hit(good);
        console.log(`${caught && clean ? "ok" : "FAIL"} - self-test ${rule}: #${id(bad)} is flagged (${caught}) and #${id(good)} is not (${clean})`);
        if (!caught || !clean) failures++;
      }
    }
    // Self-test, the shared card grid (CARD_GRID_CSS, read from src/ledger-chrome.js:
    // every row of cards on the site is an .ml-grid) at a tablet and a desktop width
    // with every card count from 3 to 9, in its three- and four-column forms: no count
    // leaves one card alone. The control is the same grid without its last-card rules,
    // which must be flagged (three columns: 4 and 7 cards at 1440; four columns: 5 and
    // 9; two columns at 768: 3, 5, 7 and 9), so the check can fail.
    {
      const src = readFileSync(join(ROOT, "src", "ledger-chrome.js"), "utf8");
      const css = (src.match(/export const CARD_GRID_CSS = `([\s\S]*?)`;/) || [])[1] || "";
      const bare = css.replace(/[^{}]*:last-child:nth-child\([^)]*\) \{ grid-column:1 \/ -1; \}/g, "");
      const lone = async (width, style, cls) => {
        const page = await browser.newPage({ viewport: { width, height: 900 } });
        const grids = [3, 4, 5, 6, 7, 8, 9].map((n) => `<div class="${cls}" id="g${n}">${"<div class=\"ml-card\" style=\"border:1px solid;padding:18px\"><h3>Card</h3><p>A tool.</p></div>".repeat(n)}</div>`).join("");
        await page.setContent(`<!doctype html><style>${style}</style><body style="margin:0 30px"><main>${grids}</main></body>`);
        const found = await page.evaluate(audit, { exclude: EXCLUDE, width, ragFrac: RAG_MIN_FRACTION, ragWords: RAG_MIN_WORDS, ellipsisOk: ELLIPSIS_OK, narrowOk: NARROW_OK });
        await page.close();
        return found.filter((f) => ruleOf(f) === "lone").map((f) => f.path.match(/#g(\d)/)?.[1]).filter(Boolean).sort().join(",");
      };
      for (const [width, cls, want] of [[1440, "ml-grid", "4,7"], [1440, "ml-grid ml-grid-4", "5,9"], [768, "ml-grid", "3,5,7,9"]]) {
        const shipped = await lone(width, css, cls), control = await lone(width, bare, cls);
        const ok = css && shipped === "" && control === want;
        console.log(`${ok ? "ok" : "FAIL"} - self-test card grid (${cls}) @${width}: no card count from 3 to 9 leaves one card alone (${shipped || "none"}), and without the last-card rules ${want} cards do (${control || "none"})`);
        if (!ok) failures++;
      }
    }
    for (const width of WIDTHS) {
      const ctx = await browser.newContext({ viewport: { width, height: width >= 900 ? 900 : 860 }, reducedMotion: "reduce", colorScheme: SCHEME });
      // The saved theme wins over the device setting (assets/js/theme-init.js),
      // so the saved one is the scheme asked for.
      await ctx.addInitScript((scheme) => { try { localStorage.setItem("a402-theme", scheme); } catch {} }, SCHEME);
      // WRAP_COOKIE=name=value;path: lay a signed-in page out (the credits balance page's session).
      if (process.env.WRAP_COOKIE) { const [nv, path = "/"] = process.env.WRAP_COOKIE.split(";"); const eq = nv.indexOf("="); await ctx.addCookies([{ name: nv.slice(0, eq), value: nv.slice(eq + 1), url: `${BASE}${path}` }]); }
      {
        // The scheme asked for is the one the pages draw in.
        const probe = await ctx.newPage();
        let drawn = "unread";
        try { await probe.goto(`${BASE}/`, { waitUntil: "load", timeout: 45000 }); drawn = await probe.evaluate(() => document.documentElement.getAttribute("data-theme") || "light"); } catch {}
        await probe.close();
        console.log(`${drawn === SCHEME ? "ok" : "FAIL"} - pages draw in the ${SCHEME} scheme asked for @${width} (home reads ${drawn})`);
        if (drawn !== SCHEME) failures++;
      }
      const pool = await Promise.all(Array.from({ length: Math.min(CONCURRENCY, jobs.length) }, async () => watchPage(await ctx.newPage())));
      const free = pool.slice();
      const lines = await mapLimit(jobs, pool.length, async ({ path, base, name }) => {
        let page = free.pop();
        const key = `${name} @${width}`;
        const fam = familyOf(path);
        const log = [];
        try {
          let res;
          try { res = await page.goto(`${base}${path}`, { waitUntil: "load", timeout: 45000 }); } catch (e) { log.push(`FAIL - ${key} did not load (${String(e.message).slice(0, 80)})`); failures++; return log; }
          if (!res || res.status() !== 200) { log.push(`FAIL - ${key} answered ${res?.status()}`); failures++; return log; }
          if (!/html/i.test(res.headers()["content-type"] || "")) { log.push(`skip - ${key} is not HTML`); return log; }
          let found;
          try {
            found = await withDeadline((async () => { if (!(await settle(page))) return null; return page.evaluate(audit, { exclude: EXCLUDE, width, ragFrac: RAG_MIN_FRACTION, ragWords: RAG_MIN_WORDS, ellipsisOk: ELLIPSIS_OK, narrowOk: NARROW_OK }); })(), PAGE_DEADLINE_MS);
          } catch (e) {
            if (!e.deadline) throw e;
            const phase = await withDeadline(page.evaluate(() => `${window.__wrapPhase || "not started"}; fonts ${document.fonts.status}; pending ${[...document.fonts].filter((f) => f.status === "loading").map((f) => `${f.family} ${f.weight}`).join(", ") || "none"}`), 5000).catch(async () => `the page did not answer; ${await page.heldAt()}`);
            const msg = `FAIL - ${key} did not settle and audit within ${PAGE_DEADLINE_MS} ms (stopped in: ${phase})`;
            console.log(msg);
            log.push(msg); failures++;
            try { await page.close(); } catch {}
            page = await watchPage(await ctx.newPage());
            return log;
          }
          if (found === null) {
            const msg = `FAIL - ${key} content never drew (its loading spinner was still showing at the 60 s deadline)`;
            console.log(msg);
            log.push(msg); failures++;
            return log;
          }
          const byRule = {}; const byRuleLines = {};
          for (const f of found) {
            const line = `${key} | ${f.rule} | ${f.path} | "${f.text}" | lines ${f.lines}`;
            // The release archive on a 360 px phone holds long code names in prose; a split there is reported, not counted.
            if (f.warn || (key === "/changelog/archive @360" && /^midword/.test(f.rule))) { warnings.push(line); continue; }
            const r = ruleOf(f);
            byRule[r] = (byRule[r] || 0) + 1;
            (byRuleLines[r] ||= []).push(line);
            ruleTotals[width] ||= {}; ruleTotals[width][r] = (ruleTotals[width][r] || 0) + 1;
            famTotals[`${fam} @${width}`] = (famTotals[`${fam} @${width}`] || 0) + 1;
          }
          measured[key] = byRule; findingLines[key] = byRuleLines;
          return log;
        } finally { free.push(page); }
      });
      for (const l of lines) for (const x of l) console.log(x);
      await ctx.close();
    }
  } finally { await browser.close(); }
} catch (e) {
  console.log(`FAIL - ${e?.stack || e}`); failures++;
} finally { stop(); }

// The ratchet: each page, width and rule against its baseline count.
const readJson = (text) => { try { return JSON.parse(text); } catch { return null; } };
let mainBaseline = null;
try { mainBaseline = readJson(execFileSync("git", ["show", "origin/main:scripts/wrap-baseline.json"], { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })); } catch {}
// A width or rule main's baseline has never measured is being introduced: its
// first counts are seeded (WRAP_BASELINE_WRITE=1 writes what was measured), and
// from the next merge on they only go down like every other count.
const mainWidths = new Set(Object.keys(mainBaseline?.counts || {}).map((k) => k.split(" @").pop()));
const mainRules = new Set(Object.values(mainBaseline?.counts || {}).flatMap((r) => Object.keys(r)));
// Named, so a rule main simply holds no count for is never mistaken for a new one.
const NEW_WIDTHS = ["1024"], NEW_RULES = ["item", "caption", "cardhead", "span", "narrow"];
const introduced = (key, rule) => !!mainBaseline && ((NEW_WIDTHS.includes(key.split(" @").pop()) && !mainWidths.has(key.split(" @").pop())) || (NEW_RULES.includes(rule) && !mainRules.has(rule)));
const baseline = (existsSync(BASELINE_FILE) && readJson(readFileSync(BASELINE_FILE, "utf8"))) || { counts: {} };
const allowed = (key, rule) => (baseline.counts[key] && baseline.counts[key][rule]) || 0;
let over = 0, under = 0;
const below = [];
for (const key of Object.keys(measured).sort()) {
  const rules = new Set([...Object.keys(measured[key]), ...Object.keys(baseline.counts[key] || {})]);
  for (const rule of [...rules].sort()) {
    const got = measured[key][rule] || 0, cap = allowed(key, rule);
    if (got > cap) {
      over += got - cap;
      console.log(`FAIL - ${key} | ${rule}: ${got} findings, the baseline allows ${cap}`);
      for (const l of (findingLines[key][rule] || [])) console.log(`       ${l}`);
    } else if (got < cap) { under += cap - got; below.push(`${key} | ${rule}: ${got} (baseline ${cap})`); }
    if (got <= cap && process.env.WRAP_VERBOSE === "1") for (const l of (findingLines[key][rule] || [])) console.log(`  held ${l}`);
  }
  if (!Object.keys(measured[key]).length && !baseline.counts[key]) console.log(`ok - ${key} wraps cleanly`);
}
failures += over;
if (below.length) {
  console.log(`\nbelow the baseline (${under} fewer findings; WRAP_BASELINE_WRITE=1 lowers it):`);
  for (const b of below) console.log(`  ${b}`);
}
if (process.env.WRAP_BASELINE_WRITE === "1" && Object.keys(measured).length) {
  const next = { ...baseline.counts };
  for (const key of Object.keys(measured)) {
    const row = {};
    const rules = new Set([...Object.keys(measured[key]), ...Object.keys(baseline.counts[key] || {})]);
    for (const rule of rules) {
      const got = measured[key][rule] || 0;
      const v = process.env.WRAP_BASELINE_RAISE === "1" || (!baseline.counts[key] && !existsSync(BASELINE_FILE)) || (introduced(key, rule) && !(baseline.counts[key] && rule in baseline.counts[key])) ? got : Math.min(got, allowed(key, rule));
      if (v) row[rule] = v;
    }
    if (Object.keys(row).length) next[key] = Object.fromEntries(Object.entries(row).sort()); else delete next[key];
  }
  const sorted = Object.fromEntries(Object.entries(next).sort(([a], [b]) => (a < b ? -1 : 1)));
  // One line per page and width, so a lowered count reads as a one-line diff.
  const rows = Object.entries(sorted).map(([k, v]) => `  ${JSON.stringify(k)}: ${JSON.stringify(v)}`);
  writeFileSync(BASELINE_FILE, `{\n "note": "Wrap findings each page has today, per width and rule (scripts/test-wrap-quality.js). Counts only go down.",\n "counts": {\n${rows.join(",\n")}\n }\n}\n`);
  console.log(`\nwrote ${BASELINE_FILE}`);
}
// The baseline only shrinks: no count above main's copy of the file.
{
  const main = mainBaseline;
  if (!main) console.log("note - main holds no wrap baseline yet: this file is the first, nothing to compare");
  else {
    const rose = [], seeded = [];
    for (const [key, row] of Object.entries(baseline.counts)) for (const [rule, n] of Object.entries(row)) { const m = (main.counts[key] && main.counts[key][rule]) || 0; if (n > m) (introduced(key, rule) ? seeded : rose).push(`${key} | ${rule}: ${n} (main ${m})`); }
    if (seeded.length) console.log(`note - ${seeded.length} counts seeded for a width or rule main has not measured (${[...new Set(seeded.map((x) => x.split(" | ")[0].split(" @").pop()))].map((w) => `@${w}`).join(", ")}; rules ${[...new Set(seeded.map((x) => x.split(" | ")[1].split(":")[0]))].join(", ")})`);
    console.log(`${rose.length ? "FAIL" : "ok"} - the wrap baseline holds no count above main's copy${rose.length ? `: ${rose.slice(0, 20).join("; ")}` : ""}`);
    if (rose.length) failures++;
  }
}

if (warnings.length) { console.log(`\nwarnings (not counted): ${warnings.length}`); for (const w of warnings.slice(0, 40)) console.log(`  warn - ${w}`); }
console.log("\nfindings per rule and width:");
const allRules = [...new Set(Object.values(ruleTotals).flatMap((r) => Object.keys(r)))].sort();
for (const w of WIDTHS) console.log(`  @${String(w).padEnd(5)} ${allRules.map((r) => `${r} ${(ruleTotals[w] || {})[r] || 0}`).join("  ")}  total ${Object.values(ruleTotals[w] || {}).reduce((a, b) => a + b, 0)}`);
console.log("\nfindings per family:");
const famPages = {};
for (const p of PAGES) famPages[familyOf(p)] = (famPages[familyOf(p)] || 0) + 1;
for (const fam of Object.keys(famPages)) console.log(`  ${fam.padEnd(16)} ${String(famPages[fam]).padStart(4)} pages  ${WIDTHS.map((w) => `@${w}: ${famTotals[`${fam} @${w}`] || 0}`).join("  ")}`);
console.log("\nexclusions:");
for (const [sel, why, w] of EXCLUDE) console.log(`  ${sel}${w ? ` (at ${w}px)` : ""}: ${why}`);
console.log("\nellipsis kept on purpose:");
for (const [sel, why] of ELLIPSIS_OK) console.log(`  ${sel}: ${why}`);
if (NARROW_OK.length) console.log("\nnarrow on purpose:");
for (const [sel, why] of NARROW_OK) console.log(`  ${sel}: ${why}`);
console.log("\ncarve-outs:");
for (const c of CARVE_OUTS) console.log(`  ${c}`);
console.log(`\n${PAGES.length} pages x ${WIDTHS.length} widths in ${Math.round((Date.now() - t0) / 1000)} s${WRAP_ALL ? " (WRAP_ALL)" : ` (generated families sampled at ${SAMPLE})`}`);
if (failures) { console.log(`\nFAIL - ${over} findings over the baseline, ${failures - over} other failures`); process.exit(1); }
console.log(`\nPASS - ${PAGES.length} pages x ${WIDTHS.length} widths hold the wrap baseline`);
process.exit(0);
