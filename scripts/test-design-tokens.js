#!/usr/bin/env node
// Design-token guard: page modules speak in DESIGN.md tokens, not literals.
//
// The site drifted to 159 distinct hex colors and 78 distinct font sizes
// because every page re-picked its own values, and a renamed accent left
// failure states rendering in the brand green. This keeps the drift from
// coming back. Scope: every top-level page module in src/ and every browser
// script in assets/js/.
//
// Two rules:
//   TOKEN rule (the default). No raw hex color in a style context and no
//     literal font-size: colors come from var(--token), sizes from
//     var(--fs-*) (or inherit / a clamp() over var(--fs-*) bounds).
//   LITERAL rule (email and other places a stylesheet cannot reach). Literals
//     are allowed, but a hex must be a DESIGN.md palette value (any value the
//     token file defines, in either theme) and a font-size must be a step of
//     the type scale in px.
//
// Where the LITERAL rule applies, and why (each entry is the documented
// allowlist this guard was asked for):
//   - LITERAL_FILES below: whole modules that only build email HTML.
//   - a line ending in a "design-tokens: literal" comment: one inline email
//     body inside a mixed module.
//   - a region between "design-tokens: literal-start (reason)" and
//     "design-tokens: literal-end": print CSS, a standalone HTML fallback page,
//     the public SVG badge.
// Fully exempt (no rule):
//   - token declarations (--name: value) in the token file, src/ledger-chrome.js.
//   - EXEMPT_FILES below.
//   - a region between "design-tokens: off-start (reason)" and
//     "design-tokens: off-end": SVG rasterized to PNG (no CSS engine at all)
//     and a data-viz categorical palette.
// SVG presentation attributes (font-size="30") are user units, not CSS, and
// are not checked.
//
// Run: node scripts/test-design-tokens.js            (repo tree)
//      node scripts/test-design-tokens.js --self-test (proves it can fail)
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { pushAll } from "./lib/spread-safe.js";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { stripTags } from "./lib/html-text.js";
import { srcFiles } from "./lib/src-files.js";
import { JSDOM } from "jsdom";

const ROOT = new URL("../", import.meta.url);
const TOKEN_FILE = "src/ledger-chrome.js";

const EXEMPT_FILES = {
  "src/og-cards.js": "social cards are SVG rasterized to PNG by resvg, which has no CSS custom properties",
  "src/aifi-card.js": "SVG rasterized to PNG, same reason as og-cards",
};
const LITERAL_FILES = {
  "src/email.js": "transactional email HTML: mail clients strip <style> and custom properties",
  "src/followups.js": "follow-up email HTML",
  "src/free-alerts.js": "alert email HTML",
};

// ---- palette and scale, read from the token file ------------------------------
const tokenSrc = readFileSync(new URL(TOKEN_FILE, ROOT), "utf8");
const norm = (h) => {
  let x = h.slice(1).toLowerCase();
  if (x.length === 3 || x.length === 4) x = [...x].map((c) => c + c).join("");
  return "#" + x;
};
// Palette = every hex value inside a token declaration (--name: ...;) in the
// token file, both themes. Gradients count: their stops are palette values.
const PALETTE = new Set();
for (const m of tokenSrc.matchAll(/--[a-z0-9-]+:\s*([^;]+);/g)) {
  for (const h of m[1].matchAll(/#[0-9a-fA-F]{3,8}\b/g)) PALETTE.add(norm(h[0]));
}
const SCALE_PX = new Set();
for (const m of tokenSrc.matchAll(/--fs-[a-z0-9-]+:\s*([\d.]+)px;/g)) SCALE_PX.add(Number(m[1]));

// ---- source scanning ------------------------------------------------------------
// Comments carry issue numbers (#645) and history; strip them, keeping line
// breaks so line numbers stay true. A // only starts a comment when it is not
// part of a URL (preceded by ":") or a string that contains one.
function stripComments(src) {
  let out = src.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "));
  out = out.split("\n").map((l) => l.replace(/(^|[\s;,{}()])\/\/(?!\/).*$/, (m, p) => p)).join("\n");
  return out;
}
// A hex color in a style context: after ":" (CSS), "=" or a quote (attribute,
// JS string), "(" or "," (functions, fallbacks), or whitespace (border shorthand).
const HEX_RE = /(?<=[:=\s(,"'`])#([0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{4}|[0-9a-fA-F]{3})(?![0-9a-zA-Z_-])/g;
// A token that is all decimal digits is almost always an issue or PR number
// (#645, #402) rather than a color; the only digit-only colors in use are
// repeated-digit grays (#000, #555, #999999).
// A short all-letter token is a CSS id or anchor (#add, #faq) unless it is a
// repeated-letter gray (#fff, #eee).
const looksLikeColor = (body) => {
  if (/^[a-fA-F]{3,4}$/.test(body)) return /^(.)\1+$/i.test(body);
  return /[a-fA-F]/.test(body) || /^(\d)\1+$/.test(body);
};
const FS_RE = /font-size\s*:\s*([^;"'`}]+)/g;
const RADIUS_RE = /border(?:-[a-z]+)*-radius\s*:\s*([^;"'`}!]+)/g;
const PRIMARY_CTX = /btn-primary|--btn-bg|ml-nav-cta|ml-mm-cta/;
const FONT_SHORT_RE = /(?<![-\w])font\s*:\s*([^;"'`}]+)/g;

function classify(rel, lines) {
  // Returns a per-line rule: "token" | "literal" | "off".
  const fileRule = EXEMPT_FILES[rel] ? "off" : LITERAL_FILES[rel] ? "literal" : "token";
  const rules = [];
  let region = null;
  for (const line of lines) {
    if (/design-tokens:\s*(literal|off)-end/.test(line)) { rules.push(region || fileRule); region = null; continue; }
    const start = line.match(/design-tokens:\s*(literal|off)-start/);
    if (start) { region = start[1]; rules.push(region); continue; }
    if (region) { rules.push(region); continue; }
    if (/design-tokens:\s*literal\b(?!-)/.test(line)) { rules.push("literal"); continue; }
    rules.push(fileRule);
  }
  return rules;
}

export function scan(rel, src) {
  const rawLines = src.split("\n");
  const rules = classify(rel, rawLines);
  const lines = stripComments(src).split("\n");
  const problems = [];
  lines.forEach((line, i) => {
    const rule = rules[i];
    if (rule === "off") return;
    // A custom-property declaration is a token definition: legal only in the
    // token file, a violation anywhere else (a page minting its own palette).
    if (/^\s*--[a-z0-9-]+\s*:/.test(line)) {
      if (rel !== TOKEN_FILE && HEX_RE.test(line)) problems.push(`${rel}:${i + 1}: a page module defines its own color token (define it in ${TOKEN_FILE})`);
      HEX_RE.lastIndex = 0;
      return;
    }
    for (const m of line.matchAll(HEX_RE)) {
      if (!looksLikeColor(m[1])) continue;
      if (line[m.index - 1] === "&") continue; // &#160; entity
      const hex = "#" + m[1];
      if (rule === "token") problems.push(`${rel}:${i + 1}: raw color ${hex} (use a var(--token) from DESIGN.md)`);
      else if (!PALETTE.has(norm(hex))) problems.push(`${rel}:${i + 1}: ${hex} is not a DESIGN.md palette value`);
    }
    // Radius stance: surfaces and controls take var(--radius), the primary
    // (money) button alone takes var(--radius-pill), 50% draws a dot. Literal
    // regions may write the same values out: 0, 50%, 4px, 999px.
    for (const m of line.matchAll(RADIUS_RE)) {
      const v = m[1].trim();
      if (rule === "token") {
        const parts = v.split(/\s+/);
        if (!parts.every((p) => /^(0|0px|50%|var\(--radius\)|var\(--radius-pill\))$/.test(p))) problems.push(`${rel}:${i + 1}: border radius "${v}" (use var(--radius), var(--radius-pill) or 50%)`);
      } else if (!v.split(/\s+/).every((p) => /^(0|0px|50%|4px|999px)$/.test(p))) problems.push(`${rel}:${i + 1}: border radius "${v}" is off the DESIGN.md stance (0, 50%, 4px, 999px)`);
    }
    if (rule === "token" && line.includes("var(--radius-pill)") && !PRIMARY_CTX.test(line)) problems.push(`${rel}:${i + 1}: the pill radius belongs to the primary button only`);
    const sizes = [...line.matchAll(FS_RE)].map((m) => m[1]);
    for (const m of line.matchAll(FONT_SHORT_RE)) sizes.push(m[1]);
    for (const raw of sizes) {
      const v = raw.trim();
      const lits = [...v.replace(/var\([^)]*\)/g, "").matchAll(/(\d*\.?\d+)(px|rem|em|pt)\b/g)];
      if (!lits.length) continue;
      if (rule === "token") { problems.push(`${rel}:${i + 1}: literal font size "${v.slice(0, 40)}" (use var(--fs-*))`); continue; }
      for (const l of lits) {
        if (l[2] !== "px" || !SCALE_PX.has(Number(l[1]))) problems.push(`${rel}:${i + 1}: font size ${l[0]} is off the DESIGN.md scale (${[...SCALE_PX].join(", ")}px)`);
      }
    }
  });
  if (!EXEMPT_FILES[rel] && !LITERAL_FILES[rel] && rel !== TOKEN_FILE) pushAll(problems, scanHeadings(rel, stripComments(src)));
  return problems;
}

// Headings: one weight per level (h1 800, h2 700, h3 600), and the display
// serif only on h1, where it is set at 400 (Instrument Serif ships one weight;
// anything heavier is a synthesized fake bold). Read from inline <hN style>
// and from CSS rules whose selector names the level (h1, .x-h1, .x h2).
export const HEADING_WEIGHT = { h1: "800", h2: "700", h3: "600" };
export function scanHeadings(rel, src) {
  const out = [];
  const lineOf = (idx) => src.slice(0, idx).split("\n").length;
  const check = (level, decls, idx) => {
    const w = (decls.match(/font-weight\s*:\s*(\d+)/) || [])[1];
    const display = /var\(--font-display\)/.test(decls);
    if (display && level !== "h1") out.push(`${rel}:${lineOf(idx)}: the display serif is for h1 only (found on ${level})`);
    else if (display && w && w !== "400") out.push(`${rel}:${lineOf(idx)}: display h1 weight ${w} (the serif is set at 400)`);
    else if (!display && w && w !== HEADING_WEIGHT[level]) out.push(`${rel}:${lineOf(idx)}: ${level} weight ${w} (DESIGN.md: ${HEADING_WEIGHT[level]})`);
  };
  for (const m of src.matchAll(/<(h[1-6])\b[^>]*?\sstyle="([^"]*)"/g)) if (HEADING_WEIGHT[m[1]] || /--font-display/.test(m[2])) check(m[1], m[2], m.index);
  for (const m of src.matchAll(/([^{}\n`]*)\{([^{}]*)\}/g)) {
    const sel = m[1].trim();
    if (!/^[\s.#a-zA-Z0-9_,>:\-\[\]="*()+~]+$/.test(sel) || /\b(return|const|let|if|function)\b|=>/.test(sel) || !/font-/.test(m[2]) || /[=`]/.test(m[2])) continue;
    const lv = sel.match(/(?:^|[\s,.>#-])(h[1-6])(?![\w])/);
    if (lv && HEADING_WEIGHT[lv[1]]) check(lv[1], m[2], m.index);
    else if (/var\(--font-display\)/.test(m[2])) out.push(`${rel}:${lineOf(m.index)}: the display serif is for h1 only (selector "${sel.slice(0, 40)}")`);
  }
  // A display face anywhere else (an inline style on a non-heading element).
  for (const m of src.matchAll(/<(?!h[1-6]\b)([a-z0-9]+)\b[^>]*?\sstyle="[^"]*var\(--font-display\)/g)) out.push(`${rel}:${lineOf(m.index)}: the display serif is for h1 only (found on <${m[1]}>)`);
  pushAll(out, scanSerifSizes(rel, src));
  return out;
}

// The serif is for h1 at --fs-4xl and up only, at every width: a selector set
// in the display face anywhere in a file may not take a smaller --fs-* step in
// any rule of that file (a phone media query included), and an inline display
// h1 may not either. A phone h1 under 4xl switches to Geist 800 instead.
const SERIF_SIZES = new Set(["4xl", "5xl", "hero"]);
export function scanSerifSizes(rel, src) {
  const out = [];
  const lineOf = (idx) => src.slice(0, idx).split("\n").length;
  const rules = [];
  for (const m of src.matchAll(/([^{}\n`]*)\{([^{}]*)\}/g)) {
    const sel = m[1].trim();
    if (!/^[\s.#a-zA-Z0-9_,>:\-\[\]="*()+~]+$/.test(sel) || /\b(return|const|let|if|function)\b|=>/.test(sel)) continue;
    rules.push({ sels: sel.split(",").map((x) => x.trim()).filter(Boolean), decls: m[2], idx: m.index });
  }
  const serifSels = new Set();
  for (const r of rules) if (/font-family\s*:\s*var\(--font-display\)/.test(r.decls)) r.sels.forEach((x) => serifSels.add(x));
  for (const r of rules) {
    const size = (r.decls.match(/font-size\s*:\s*var\(--fs-([a-z0-9]+)\)/) || [])[1];
    if (!size || SERIF_SIZES.has(size)) continue;
    // A rule that sets the body face back is the fix, not a finding.
    if (/font-family\s*:\s*var\(--font-(body|mono)\)/.test(r.decls)) continue;
    const hit = r.sels.find((x) => serifSels.has(x));
    if (hit) out.push(`${rel}:${lineOf(r.idx)}: the display serif at --fs-${size} on "${hit.slice(0, 40)}" (serif only at --fs-4xl and up; use Geist 800 below it)`);
  }
  for (const m of src.matchAll(/<h1\b[^>]*?\sstyle="([^"]*var\(--font-display\)[^"]*)"/g)) {
    const size = (m[1].match(/font-size\s*:\s*var\(--fs-([a-z0-9]+)\)/) || [])[1];
    if (size && !SERIF_SIZES.has(size)) out.push(`${rel}:${lineOf(m.index)}: an inline display h1 at --fs-${size} (serif only at --fs-4xl and up)`);
  }
  return out;
}

// ---- the h1 scale (DESIGN.md "Type", the page head) ---------------------------
// A page's display h1 is the shell's .ml-h1-display (--fs-4xl, Geist 800 at
// --fs-3xl on a phone) and its Geist h1 .ml-h1 or a rule at --fs-3xl or under:
// no module sets the display serif on an h1, or an h1 at --fs-4xl and up, in a
// style of its own, so two sibling pages never draw their h1 at two sizes.
// The one h1 outside the scale is the home hero (DESIGN.md: --fs-hero, home
// hero only): its inline h1 in the home module at --fs-hero and nothing else.
// There is no exception list: every other h1 takes the shell's classes.
export const HOME_HERO = { rel: "src/ledger-home.js", cls: "ml-hero-h1" };
export function h1ScaleProblems(rel, src) {
  if (rel === TOKEN_FILE) return [];
  const out = [];
  const lineOf = (idx) => src.slice(0, idx).split("\n").length;
  const big = /font-size\s*:\s*(?:var\(--fs-(?:4xl|5xl|hero)\)|clamp\([^;]*--fs-(?:4xl|5xl))/;
  const serif = /font-family\s*:\s*var\(--font-display\)/;
  const h1Classes = new Set();
  for (const m of src.matchAll(/<h1\b[^>]*\sclass="([^"]*)"/g)) for (const c of m[1].split(/\s+/)) if (c && !c.startsWith("ml-h1")) h1Classes.add(c);
  for (const m of src.matchAll(/<h1\b([^>]*?)\sstyle="([^"]*)"/g)) {
    const cls = (m[1].match(/class="([^"]*)"/) || [, ""])[1].split(/\s+/).filter(Boolean);
    if (!(serif.test(m[2]) || big.test(m[2]))) continue;
    if (rel === HOME_HERO.rel && cls.includes(HOME_HERO.cls) && /font-size\s*:\s*var\(--fs-hero\)/.test(m[2])) continue;
    out.push(`${rel}:${lineOf(m.index)}: an h1 sets the display face or a display size in its own style (use class="ml-h1-display")`);
  }
  for (const m of src.matchAll(/([^{}\n`]*)\{([^{}]*)\}/g)) {
    const sel = m[1].trim();
    if (!/^[\s.#a-zA-Z0-9_,>:\-\[\]="*()+~]+$/.test(sel) || /\b(return|const|let|if|function)\b|=>/.test(sel)) continue;
    if (!(serif.test(m[2]) || big.test(m[2]))) continue;
    for (const one of sel.split(",").map((x) => x.trim()).filter(Boolean)) {
      const targetsH1 = /(^|[\s>+~])h1\b/.test(one) || [...one.matchAll(/\.([a-zA-Z0-9_-]+)/g)].some((c) => h1Classes.has(c[1]));
      if (!targetsH1) continue;
      out.push(`${rel}:${lineOf(m.index)}: "${one.slice(0, 40)}" sets an h1's display face or a display size (use class="ml-h1-display" or "ml-h1")`);
    }
  }
  return out;
}

// ---- spacing (DESIGN.md "Spacing"; the spec's D-2) ------------------------------
// Padding, margin and gap take var(--sp-*) (or a layout token), never a raw
// pixel figure. Modules written before the scale hold a count of raw figures
// in scripts/spacing-allowlist.json that may only go down: a module over its
// count, or a module not on the list that writes one, fails. After moving a
// module onto the tokens: node scripts/test-design-tokens.js --write-spacing
export const SPACING_ALLOWLIST_FILE = "scripts/spacing-allowlist.json";
export function rawSpacingCount(src) {
  let n = 0;
  for (const m of stripComments(src).matchAll(/(?:^|[\s;{"'`])(?:padding|margin|gap|row-gap|column-gap)(?:-(?:top|right|bottom|left|inline|block)(?:-(?:start|end))?)?\s*:\s*([^;"'`}<>]*)/g)) {
    for (const px of m[1].matchAll(/(?<![\w.-])(\d+(?:\.\d+)?)px\b/g)) if (Number(px[1]) !== 0) n++;
  }
  return n;
}
function spacingProblems() {
  let allow = {};
  try { allow = JSON.parse(readFileSync(new URL(SPACING_ALLOWLIST_FILE, ROOT), "utf8")); } catch { /* none yet */ }
  const counts = {};
  // Only lines that speak in tokens count: an email body or a standalone page (LITERAL_FILES, a
  // "design-tokens: literal" line or region) has no stylesheet to read a var(--sp-*) from.
  for (const rel of pageModules()) {
    const lines = readFileSync(new URL(rel, ROOT), "utf8").split("\n"), rules = classify(rel, lines);
    const c = rawSpacingCount(lines.map((l, i) => (rules[i] === "token" ? l : "")).join("\n"));
    if (c) counts[rel] = c;
  }
  if (process.argv.includes("--write-spacing")) {
    writeFileSync(new URL(SPACING_ALLOWLIST_FILE, ROOT), `${JSON.stringify(Object.fromEntries(Object.entries(counts).sort()), null, 1)}\n`);
    console.log(`wrote ${SPACING_ALLOWLIST_FILE}: ${Object.keys(counts).length} modules, ${Object.values(counts).reduce((a, b) => a + b, 0)} raw figures`);
    return [];
  }
  const out = [];
  for (const [rel, c] of Object.entries(counts)) {
    const cap = allow[rel] || 0;
    if (c > cap) out.push(`${rel}: ${c} raw px spacing figures, over its allowance of ${cap} (use var(--sp-*); the allowance only goes down)`);
  }
  const total = Object.values(counts).reduce((a, b) => a + b, 0), capTotal = Object.values(allow).reduce((a, b) => a + b, 0);
  if (total < capTotal) console.log(`note - raw px spacing: ${total} of an allowance of ${capTotal}; tighten it with --write-spacing`);
  return out;
}

// ---- controls, focus, prose step, skip link and code blocks (DESIGN.md "Controls and focus") ----
// WCAG 1.4.11 asks 3:1 for the boundary of a control and for a focus
// indicator, against every ground it sits on. Computed from the token file in
// both themes, so a palette edit that drops one under 3:1 fails here.
const themeBlock = (re) => (tokenSrc.match(re) || [, ""])[1];
const LIGHT = themeBlock(/\n:root \{\n([\s\S]*?--fs-base[\s\S]*?)\n\}/);
const DARK = themeBlock(/:root\[data-theme="dark"\] \{\n([\s\S]*?)\n\}/);
const tokenIn = (block, name) => (block.match(new RegExp(`--${name}:\\s*(#[0-9a-fA-F]{6})\\s*;`)) || [])[1] || null;
const lum = (hex) => { const f = (i) => { const v = parseInt(hex.slice(i, i + 2), 16) / 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); }; return 0.2126 * f(1) + 0.7152 * f(3) + 0.0722 * f(5); };
export const contrast = (a, b) => { const x = lum(a), y = lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
const GROUNDS = ["paper", "card", "card-zebra", "footer-bg"];
const PANELS = ["panel"];
// A rule that styles a form field and bounds it with --hairline or --dash (1.2 to 1.7:1).
const CONTROL_SEL = /(^|[\s,>.#-])(input|select|textarea|field)\b|search|-sel\b/;
const CONTROL_BORDER_PENDING = {
  "src/operator.js": "the operator sign-in field sits on an obsidian panel and takes panel rules",
};
export function controlRuleProblems(rel, src) {
  if (CONTROL_BORDER_PENDING[rel] || EXEMPT_FILES[rel] || LITERAL_FILES[rel]) return [];
  const out = [];
  const code = stripComments(src);
  for (const m of code.matchAll(/([^{}\n`]*)\{([^{}]*)\}/g)) {
    const sel = m[1].trim();
    if (!sel || /\b(return|const|let|if|function)\b|=>/.test(sel) || !CONTROL_SEL.test(sel) || /wrap\b|-tw\b|label|btn/.test(sel) && !/search-wrap/.test(sel)) continue;
    if (/border(-color)?\s*:[^;]*var\(--(hairline|dash)\)/.test(m[2])) out.push(`${rel}:${code.slice(0, m.index).split("\n").length}: "${sel.slice(0, 50)}" bounds a form control with --hairline or --dash (use var(--control))`);
  }
  return out;
}
function checkControlsAndFocus() {
  for (const [theme, block] of [["light", LIGHT], ["dark", DARK]]) {
    const control = tokenIn(block, "control");
    ok(!!control, `${theme}: the token file defines --control (got ${control})`);
    if (!control) continue;
    for (const g of GROUNDS) {
      const bg = tokenIn(block, g);
      const r = bg ? contrast(control, bg) : 0;
      ok(r >= 3, `${theme}: --control ${control} on --${g} ${bg} is ${r.toFixed(2)}:1 (WCAG 1.4.11 needs 3:1)`);
      const accent = tokenIn(block, "accent");
      const ra = bg && accent ? contrast(accent, bg) : 0;
      ok(ra >= 3, `${theme}: the focus ring (--accent ${accent}) on --${g} is ${ra.toFixed(2)}:1`);
    }
    for (const g of PANELS) {
      const bg = tokenIn(block, g), lit = tokenIn(block, "accent-lit") || tokenIn(LIGHT, "accent-lit");
      const r = bg && lit ? contrast(lit, bg) : 0;
      ok(r >= 3, `${theme}: the panel focus ring (--accent-lit ${lit}) on --${g} ${bg} is ${r.toFixed(2)}:1`);
      const pc = tokenIn(LIGHT, "on-panel-faint"), rp = bg && pc ? contrast(pc, bg) : 0;
      ok(rp >= 3, `${theme}: an outlined button on a panel (--on-panel-faint ${pc}) is ${rp.toFixed(2)}:1 on --${g}`);
    }
  }
  ok(/--fs-prose:\s*16px;/.test(LIGHT) && SCALE_PX.has(16), "the type scale has the 16px prose step (--fs-prose)");
  // Cards: a surface drawn as a card (--card ground, 1px --hairline border) has
  // the 4px radius (DESIGN.md "card"); table parts keep their square edges.
  {
    // A grid row drawn as a bordered box (.mlr-row) is a card; real table parts and code are not.
    const TABLEISH = /\b(table|thead|tbody|tr|td|th|input|select|textarea|option|code)\b|-(cell|tr|td|th)\b/;
    const isCard = (d) => /background:\s*var\(--(card|panel|card-zebra|paper)\)/.test(d) && /border:\s*1(\.5)?px solid var\(--(hairline|panel-rule)\)/.test(d) && !/radius/.test(d);
    const squareCards = (rel, src) => {
      const out = [];
      for (const m of src.matchAll(/([.#\w][^{}\n`<>"]{0,80})\{([^{}]*)\}/g)) if (isCard(m[2]) && !TABLEISH.test(m[1])) out.push(`${rel}: ${m[1].trim().slice(0, 40)}`);
      // A style attribute may carry a template expression with quotes inside (${dark ? "..." : "..."}).
      for (const m of src.matchAll(/<([a-zA-Z0-9]+)\b[^<>]*?\sstyle="((?:[^"$]|\$(?!\{)|\$\{[^}]*\})*)"/g)) if (isCard(m[2]) && !TABLEISH.test(m[1])) out.push(`${rel}: <${m[1]} style>`);
      return out;
    };
    ok(squareCards("x", `.mlr-row{display:grid;border:1px solid var(--hairline);background:var(--card)}`).length === 1 && squareCards("x", `<div style="border:1px solid var(--hairline);\${dark ? "background:var(--panel);" : "background:var(--card);"}padding:14px">`).length === 1 && squareCards("x", `<div style="margin:0;border:1px solid var(--hairline);background:var(--paper)">`).length === 1 && squareCards("x", `.f{border:1.5px solid var(--hairline);background:var(--card)}`).length === 1, "the square-card check reads a bordered grid row, a style holding a template expression, a --paper card and a 1.5px rule");
    ok(squareCards("x", `.c{background:var(--card);border:1px solid var(--hairline)}`).length === 1 && squareCards("x", `.c{background:var(--card);border:1px solid var(--hairline);border-radius:var(--radius)}`).length === 0 && squareCards("x", `<td style="background:var(--card);border:1px solid var(--hairline)">`).length === 0, "the square-card check catches a card with no radius, passes one with it, and leaves a table cell alone");
    const found = [];
    for (const f of srcFiles()) if (f.endsWith(".js") && !EXEMPT_FILES[`src/${f}`] && !LITERAL_FILES[`src/${f}`]) pushAll(found, squareCards(`src/${f}`, readFileSync(new URL(`src/${f}`, ROOT), "utf8")));
    ok(found.length === 0, `every card surface has the 4px radius (${found.slice(0, 6).join("; ") || "all do"})`);
  }
  // Buttons: no page styles its own button in bold or uppercase mono (DESIGN.md
  // "Buttons": the shared .btn classes, Geist, sentence case).
  {
    const ownButtons = (rel, src) => {
      const out = [];
      const loud = (d) => /font-family:\s*var\(--font-mono\)/.test(d) && (/font-weight:\s*(700|800)/.test(d) || /uppercase/.test(d));
      for (const m of src.matchAll(/([.#\w][^{}\n`<>"]{0,80})\{([^{}]*)\}/g)) if (/(^|[\s,>.])button\b|btn|toggle/.test(m[1]) && loud(m[2])) out.push(`${rel}: ${m[1].trim().slice(0, 40)}`);
      for (const m of src.matchAll(/<button\b[^>]*style="([^"]*)"/g)) if (loud(m[1])) out.push(`${rel}: <button style>`);
      return out;
    };
    ok(ownButtons("x", `.pg-btn{font-family:var(--font-mono);font-weight:700}`).length === 1 && ownButtons("x", `<button style="font-family:var(--font-mono);font-weight:700">FIND</button>`).length === 1 && ownButtons("x", `.pg-note{font-family:var(--font-mono);font-weight:700}`).length === 0, "the own-button check catches a bold mono button rule and inline button, and leaves other rules alone");
    const found = [];
    for (const f of srcFiles()) if (f.endsWith(".js") && !EXEMPT_FILES[`src/${f}`] && !LITERAL_FILES[`src/${f}`]) pushAll(found, ownButtons(`src/${f}`, readFileSync(new URL(`src/${f}`, ROOT), "utf8")));
    ok(found.length === 0, `no page styles its own bold or uppercase mono button (${found.slice(0, 6).join("; ") || "none"})`);
  }
  // Spacing: the --sp-* steps in the token file are DESIGN.md's spacing tokens,
  // value for value, and no module reads a spacing or layout token that is not declared.
  {
    const design = readFileSync(new URL("DESIGN.md", ROOT), "utf8");
    const docSteps = Object.fromEntries([...((design.match(/\n  tokens: \{([^}]*)\}/) || [, ""])[1]).matchAll(/(sp-[0-9a-z]+):\s*(\d+)/g)].map((m) => [m[1], Number(m[2])]));
    const codeSteps = Object.fromEntries([...LIGHT.matchAll(/--(sp-[0-9a-z]+):\s*(\d+)px;/g)].map((m) => [m[1], Number(m[2])]));
    ok(Object.keys(codeSteps).length >= 9 && JSON.stringify(docSteps) === JSON.stringify(codeSteps), `DESIGN.md's spacing tokens are the token file's --sp-* steps (${JSON.stringify(docSteps)} vs ${JSON.stringify(codeSteps)})`);
    const declared = new Set([...tokenSrc.matchAll(/(--[a-z0-9-]+):/g)].map((m) => m[1]));
    const LAYOUT = /var\((--(?:sp-[0-9a-z]+|container|gutter|measure|section-gap|head-top|crumb-gap|h1-gap|head-bottom|tap-min|ctl-h))\)/g;
    const unknown = [];
    for (const f of srcFiles()) if (f.endsWith(".js")) for (const m of readFileSync(new URL(`src/${f}`, ROOT), "utf8").matchAll(LAYOUT)) if (!declared.has(m[1])) unknown.push(`src/${f}: ${m[1]}`);
    ok(unknown.length === 0, `every spacing and layout token a module reads is declared (${unknown.slice(0, 5).join(", ") || "all declared"})`);
    ok(/@media \(max-width: 600px\) \{\n  :root \{ --gutter: var\(--sp-4\);/.test(tokenSrc), "the phone gutter is one token override (16px)");
  }
  const css = tokenSrc;
  ok(/\n:focus-visible \{ outline: 2px solid var\(--accent\) !important; outline-offset: 2px; \}/.test(css), "one 2px --accent focus ring for every interactive element");
  ok(/\.on-panel :focus-visible[^{]*\.ml-code :focus-visible[^{]*\{ outline-color: var\(--accent-lit\) !important; \}/.test(css), "on a panel or a code block the ring is --accent-lit");
  ok(/\.btn-secondary \{[^}]*border-color:var\(--control\)/.test(css) && /\.mfb-sel,\.mfb-search\{[^}]*border:1px solid var\(--control\)/.test(css), "the outlined button and the shared filter fields are bounded by --control");
  ok(/:where\(input:not\([^)]*\), select, textarea\) \{ border-color: var\(--control\); \}/.test(css), "a field with no page rule is bounded by --control");
  ok(/<body[^>]*><!--email_off-->\n<a class="ml-skip" href="#main">Skip to content<\/a>\n\$\{minimal \? minimalHeader\(\) : nav\(activePath(?:, credits)?\)\}\n<main id="main" tabindex="-1">/.test(css), "the shell's first focusable element is the skip link to <main id=main>");
  ok(/\.ml-skip:focus \{ top: 12px; \}/.test(css), "the skip link shows when it has focus");
  ok(/\.ml-nav-link \{ display: inline-block; min-height: 24px;/.test(css) && /\.ml-foot-links > a \{[^}]*min-height: 24px; min-width: 24px;/.test(css), "nav and footer links are at least 24px targets");
  // Code blocks: the shared component, and no hand-made <pre> in the modules that moved to it.
  ok(/\.ml-code \{ position: relative;[^}]*background: var\(--panel\)/.test(css) && /\.ml-code-copy \{[^}]*min-height: 36px/.test(css), "the code block component and its copy button are styled from tokens in the token file");
  // One type step for every block: the token file sets the size once and no class steps it down.
  ok(/\.ml-code > pre \{[^}]*font-size: var\(--fs-sm\)/.test(css) && !/\.ml-code[a-z-]* > pre \{[^}]*font-size: var\(--fs-(?!sm\))/.test(css), "every code block reads at --fs-sm (no class steps it down)");
  for (const rel of ["src/pages.js", "src/ledger-docs.js", "src/badges.js", "src/page-html.js"]) {
    const src = stripComments(readFileSync(new URL(rel, ROOT), "utf8"));
    ok(!/<pre[\s>]/.test(src) && /codeBlock\(/.test(src), `${rel}: every code block is codeBlock() (no hand-made <pre>)`);
  }
  // Modules that write a block literally (no codeBlock() call) open it with the
  // component's own wrapper; none styles its own <pre>.
  const CODE_MODULES = ["decide-page", "ledger-catalog", "what-is-x402", "what-is-mpp", "learn", "skills", "integration-pages", "ledger-integrations",
    "webhooks", "sell", "x402-test-page", "market-page", "credits-page", "markets", "revenue-live", "analytics-page", "quickstart", "contribute"];
  for (const name of CODE_MODULES) {
    const src = stripComments(readFileSync(new URL(`src/${name}.js`, ROOT), "utf8"));
    const bare = [...src.matchAll(/<pre[\s>]/g)].filter((m) => !/<div class="ml-code[^"<>]*"[^<>]*>$/.test(src.slice(Math.max(0, m.index - 200), m.index)));
    ok(bare.length === 0 && !/(^|[\s.}#])[\w.-]*\s+pre\s*\{|(^|\n)pre\s*\{|class="[^"]*-pre\b/.test(src), `src/${name}.js: every code block is the shared component (${bare.length} hand-made <pre>)`);
  }
  for (const rel of ["src/guides.js", "src/docs.js", "src/blog.js"]) {
    const src = readFileSync(new URL(rel, ROOT), "utf8");
    ok(/wrapCodeBlocks\(/.test(src) && !/(^|[\s.}])(gp-body|post-body|ml-docs-main) pre\s*\{/m.test(src), `${rel}: rendered markdown code goes through wrapCodeBlocks() and no page rule restyles it`);
  }
  // The stylesheet is inlined in every page's head: a tag name in its comments
  // (a main, pre, nav or footer tag) is read as markup by every HTML reader that slices a page.
  const cssText = (tokenSrc.match(/export const LEDGER_CSS = `([\s\S]*?)`;/) || [, ""])[1];
  ok(cssText.length > 1000 && !/<\/?(main|pre|nav|footer|script|style|body)\b/.test(cssText), "the shared stylesheet names no landmark or block tag as markup");
  // A printed page never leaves a reveal section faded, and an anchor jumped
  // to lands below the sticky nav on every page (the shared stylesheet).
  ok(/@media print \{ \.ml-reveal \{ opacity: 1 !important; transform: none !important;/.test(cssText), "the shared stylesheet shows every .ml-reveal section in print");
  ok(/\[id\] \{ scroll-margin-top: calc\(var\(--nav-h, 67px\) \+ 16px\); \}/.test(cssText), "the shared stylesheet keeps a jumped-to anchor below the sticky nav");
  const chromeJs = readFileSync(new URL("assets/js/site-chrome.js", ROOT), "utf8");
  // Sideways-scrolling tables on the pages that ship them (the tool page's
  // .tp-tw, the skill pages' .sk-scroll and .sk-tt-wrap) are reached by
  // keyboard: an overflowing one gets tabindex=0, role=region and a label;
  // one that fits gets none of it. Each class is one a page module renders.
  {
    const start = chromeJs.indexOf("(function(){function mark(){");
    const block = chromeJs.slice(start, chromeJs.indexOf("})();", start) + 5);
    const dom = new JSDOM('<!doctype html><body><main><div class="tp-tw" id="a" style="overflow-x:auto"></div><div class="sk-scroll" id="b" style="overflow-x:auto"></div><div class="sk-tt-wrap" id="c" style="overflow-x:auto"></div><div class="tp-tw" id="fits" style="overflow-x:auto"></div><div class="s101-table" id="d" style="overflow-x:auto"></div><div class="pg-agent" id="e" style="overflow-x:auto"></div><div class="hero-wrap" id="visible"></div></main></body>', { runScripts: "outside-only" });
    const w = dom.window;
    for (const id of ["a", "b", "c", "fits", "d", "e", "visible"]) { const el = w.document.getElementById(id); Object.defineProperty(el, "scrollWidth", { value: id === "fits" ? 100 : 900 }); Object.defineProperty(el, "clientWidth", { value: 100 }); }
    w.eval(block);
    const got = ["a", "b", "c", "d", "e"].map((id) => w.document.getElementById(id));
    const fits = w.document.getElementById("fits");
    ok(!w.document.getElementById("visible").hasAttribute("tabindex"), "control: a wrapper in main that does not scroll sideways (overflow visible) takes no tabindex, however wide its content");
    ok(start > 0 && got.every((el) => el.getAttribute("tabindex") === "0" && el.getAttribute("role") === "region" && /scrolls sideways/.test(el.getAttribute("aria-label") || "")) && !fits.hasAttribute("tabindex") && !fits.hasAttribute("role"),
      `an overflowing .tp-tw, .sk-scroll, .sk-tt-wrap, and a scroller in main whose class names no scroll (.pg-agent) get tabindex=0, role=region and a label; one that fits gets none (${got.map((el) => `${el.className}:${el.getAttribute("tabindex")}/${el.getAttribute("role")}`).join(", ")})`);
    const pageSrc = srcFiles().filter((f) => f.endsWith(".js")).map((f) => readFileSync(new URL(`src/${f}`, ROOT), "utf8"));
    const used = (cls) => pageSrc.some((t) => new RegExp(`class="${cls}"`).test(t));
    // The named classes (the attribute and \`main [class*=...]\` selectors are the generic sweep).
    const listed = (chromeJs.match(/querySelectorAll\('pre, ([^']+)'\)/) || [, ""])[1].split(",").map((x) => x.trim()).filter((x) => /^\.[\w-]+$/.test(x)).map((x) => x.slice(1));
    ok(listed.length > 0 && listed.filter((c) => c !== "pg-table-wrap" && c !== "gp-tw" && c !== "wx-scroll" && c !== "tablewrap").every(used), `every scroller class site-chrome.js reads is one a page renders (${listed.join(", ")})`);
  }
  ok(/window\.a402CodeBlocks=function/.test(chromeJs) && /setAttribute\('aria-live','polite'\)/.test(chromeJs) && /btn\.type='button'/.test(chromeJs), "site-chrome.js adds a real copy button and a polite live region to every code block");
}

// DESIGN.md, Voice: no taglines, helper text or secondary labels. A label
// written as a code comment above a heading (a block whose whole text is
// "// ...") is one; a comment inside a code sample (a span in a code block)
// is not.
const PSEUDO_LABEL_RE = /<(?:div|p|h[1-6])\b[^>]*>\s*\/\/ [^<\n]{1,80}<\/(?:div|p|h[1-6])>/g;
function pseudoLabelProblems(rel, text) {
  const out = [];
  for (const m of text.matchAll(PSEUDO_LABEL_RE)) out.push(`${rel}: a label written as a code comment (${stripTags(m[0], "").trim().slice(0, 60)})`);
  return out;
}

function pageModules() {
  const out = [];
  for (const f of srcFiles()) if (f.endsWith(".js")) out.push(`src/${f}`);
  for (const f of readdirSync(new URL("assets/js/", ROOT))) if (f.endsWith(".js")) out.push(`assets/js/${f}`);
  // Page scripts served from a route of their own (the credits balance page's, served only while sales are on).
  for (const f of readdirSync(new URL("assets/credits/", ROOT))) if (f.endsWith(".js")) out.push(`assets/credits/${f}`);
  return out.sort();
}

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; } else { fail++; console.error(`FAIL - ${m}`); } };

if (process.argv.includes("--self-test")) {
  // The guard has to be able to fail: each of these must be caught.
  ok(scan("src/x.js", `const css = ".a{color:#4ade80}";`).length === 1, "a stray hex in a page module is caught");
  ok(scan("src/x.js", `<div style="font-size:13px">`).length === 1, "a literal font size is caught");
  ok(scan("src/x.js", `.a{font:14px/1.4 system-ui}`).length === 1, "a font shorthand size is caught");
  ok(scan("src/x.js", `// see #645 and #402\nconst s = "PR #985";`).length === 0, "issue numbers are not colors");
  ok(scan("src/x.js", `<a href="/docs#add">`).length === 0, "anchors are not colors");
  ok(scan("src/x.js", `#quickstart, #how, #add { scroll-margin-top:80px }`).length === 0, "id selectors are not colors");
  ok(scan("src/x.js", `.a{color:#fff}`).length === 1, "a short repeated-letter gray is still a color");
  ok(scan("src/x.js", `.a{font-size:var(--fs-sm);color:var(--ink)}`).length === 0, "tokens pass");
  ok(scan("src/email.js", `<p style="color:#0F5E43;font-size:13px">`).length === 0, "email: palette hex and scale size pass");
  ok(scan("src/email.js", `<p style="color:#8a948c;font-size:12.5px">`).length === 2, "email: off-palette hex and off-scale size fail");
  ok(scan("src/x.js", `x // design-tokens: off-start (svg)\nfill="#123456"\n// design-tokens: off-end`).length === 0, "an off region is exempt");
  ok(scan("src/x.js", `html: \`<p style="color:#0F5E43">\`, // design-tokens: literal`).length === 0, "a literal-pragma line takes palette values");
  ok(PALETTE.has("#0f5e43") && PALETTE.has("#34a877") && SCALE_PX.has(13), "palette and scale are read from the token file");
  ok(pseudoLabelProblems("src/x.js", `<div style="font-family:var(--font-mono);color:var(--accent);">// from-price by category</div>\n<h2>What each call costs.</h2>`).length === 1, "a label written as a code comment above a heading is caught");
  ok(pseudoLabelProblems("src/x.js", `<span style="color:var(--on-panel-faint);">// your own code bounds spend</span>`).length === 0 && pseudoLabelProblems("src/x.js", `<p>See https://example.com for more</p>`).length === 0, "a comment inside a code sample, and a URL in prose, are not labels");
  ok(!PALETTE.has("#4ade80"), "the retired Tailwind green is not in the palette");
  ok(scan("src/x.js", `.card{border-radius:12px}`).length === 1, "a literal radius is caught");
  ok(scan("src/x.js", `.chip{border-radius:var(--radius-pill)}`).length === 1, "a pill outside the primary button is caught");
  ok(scan("src/x.js", `.btn-primary{border-radius:var(--radius-pill)} .dot{border-radius:50%} .c{border-radius:var(--radius) var(--radius) 0 0}`).length === 0, "token radii, the primary pill and dots pass");
  ok(scan("src/x.js", `<h2 style="font-family:var(--font-display);font-weight:400">`).length === 1, "the serif on an h2 is caught");
  ok(scan("src/x.js", `<div style="font-family:var(--font-display)">`).length === 1, "the serif on a non-heading is caught");
  ok(scan("src/x.js", `<h1 style="font-family:var(--font-display);font-weight:800">`).length === 1, "a fake-bold serif h1 is caught");
  ok(scan("src/x.js", `<h1 style="font-family:var(--font-display);font-weight:400">`).length === 0, "a display h1 at 400 passes");
  ok(scanSerifSizes("src/x.js", `.ix-h1{font-family:var(--font-display);font-weight:400;font-size:var(--fs-4xl)}\n@media(max-width:720px){.ix-h1{font-size:var(--fs-2xl)}}`).length === 1, "a serif h1 stepped under 4xl in a phone query is caught (D-13)");
  ok(scanSerifSizes("src/x.js", `.ix-h1{font-family:var(--font-display);font-weight:400;font-size:var(--fs-4xl)}\n@media(max-width:720px){.ix-h1{font-family:var(--font-body);font-weight:800;font-size:var(--fs-2xl)}}`).length === 0, "control: the phone step that switches to Geist passes");
  ok(scanSerifSizes("src/x.js", `<h1 style="font-family:var(--font-display);font-weight:400;font-size:var(--fs-2xl)">`).length === 1 && scanSerifSizes("src/x.js", `<h1 style="font-family:var(--font-display);font-weight:400;font-size:var(--fs-5xl)">`).length === 0, "an inline serif h1 under 4xl is caught; at 5xl it passes");
  ok(scan("src/x.js", `.x-h2{font-weight:800;font-size:var(--fs-xl)}`).length === 1, "an off-level heading weight is caught");
  ok(scan("src/x.js", `<h3 style="font-weight:600">`).length === 0, "the level weight passes");
  ok(controlRuleProblems("src/x.js", `.x-search input{padding:8px;border:1px solid var(--hairline);}`).length === 1, "a field bounded by the hairline is caught");
  ok(controlRuleProblems("src/x.js", `.x select{border:1px solid var(--control)} .x-card{border:1px solid var(--hairline)}`).length === 0, "a field on --control and a card on the hairline pass");
  ok(h1ScaleProblems("src/x.js", `<h1 style="font-family:var(--font-display);font-weight:400;font-size:var(--fs-5xl)">T</h1>`).length === 1, "an inline display h1 is caught (use .ml-h1-display)");
  ok(h1ScaleProblems("src/x.js", `.x-title{font-family:var(--font-body);font-weight:800;font-size:var(--fs-5xl)}<h1 class="x-title">T</h1>`).length === 1, "a Geist h1 at a display size set by its own class is caught");
  ok(h1ScaleProblems("src/x.js", `.x-wrap h1{font-family:var(--font-display);font-size:var(--fs-4xl)}`).length === 1, "a display h1 set by a descendant rule is caught");
  ok(h1ScaleProblems("src/x.js", `<h1 class="ml-h1-display x-h1">T</h1>.x-h1{color:var(--ink);max-width:900px}.x-big{font-size:var(--fs-5xl)}<span class="x-big">$0</span>`).length === 0, "control: the shared class, a color rule on the h1 and a big figure that is no h1 pass");
  ok(h1ScaleProblems("src/ledger-home.js", `<h1 class="ml-hero-h1" style="font-family:var(--font-display);font-size:var(--fs-hero)">T</h1>`).length === 0, "control: a named exception (the home hero) passes");
  ok(rawSpacingCount(`.x{padding:12px 18px;margin:0 0 10px}<div style="gap:6px;margin-top:var(--sp-4)">`) === 4, "raw px spacing figures are counted (padding, margin, gap; 0 and tokens are not)");
  ok(rawSpacingCount(`.x{padding:var(--sp-3) var(--sp-4);margin:0;font-size:14px;width:320px;border:1px solid var(--hairline)}`) === 0, "control: tokens, zero, a size and a border are not spacing figures");
} else {
  const problems = [];
  for (const rel of pageModules()) pushAll(problems, scan(rel, readFileSync(new URL(rel, ROOT), "utf8")));
  for (const rel of pageModules()) pushAll(problems, controlRuleProblems(rel, readFileSync(new URL(rel, ROOT), "utf8")));
  for (const rel of pageModules()) pushAll(problems, pseudoLabelProblems(rel, readFileSync(new URL(rel, ROOT), "utf8")));
  for (const rel of pageModules()) pushAll(problems, h1ScaleProblems(rel, readFileSync(new URL(rel, ROOT), "utf8")));
  pushAll(problems, spacingProblems());
  // The page head pass (markPageHead, DESIGN.md "One page head"): the trail, the h1 under it and its lede are
  // marked; a date set above the h1 moves under it; a bare status number stays; a page whose h1 is far from
  // its trail, or that has no trail, is left as written (controls).
  {
    const { markPageHead } = await import("../src/ledger-chrome.js");
    const trail = '<nav aria-label="Breadcrumb" class="ml-crumb-nav"><a href="/">Home</a></nav>';
    const a = markPageHead(`<div class="x-wrap">${trail}<span class="bp-date">2026-10-21</span><h1>T</h1><p>Lede</p></div>`);
    ok(/<h1 class="ml-ph-h1">T<\/h1><span class="ml-ph-meta bp-date">2026-10-21<\/span><p class="ml-ph-lede">Lede/.test(a) && /class="ml-ph-trail ml-crumb-nav"/.test(a) && /class="ml-ph-top ml-ph-col x-wrap"|class="ml-ph-col ml-ph-top x-wrap"/.test(a), `markPageHead: trail, h1 and lede are marked, a date moves under the h1, the column takes the phone gutter (${a.slice(0, 260)})`);
    const m = markPageHead(`<header>${trail}<h1>T</h1><div class="rpt-meta"><span>Dossier</span><span>August 28, 2026</span></div><p class="lede">Lede</p></header>`);
    ok(/<div class="ml-ph-meta rpt-meta"><span>Dossier<\/span>/.test(m) && /<p class="ml-ph-lede lede">Lede/.test(m), `markPageHead: a meta line of spans under the h1 is marked, and so is the lede under it (${m.slice(0, 300)})`);
    const tb = markPageHead(`<div class="tp-wrap">${trail}<h1>T</h1><div class="tp-badge ml-ph-meta"><div class="row"><span>$1</span></div></div><p class="tp-lead">Lede</p></div>`);
    ok(/<\/div><\/div><p class="ml-ph-lede tp-lead">Lede/.test(tb), `markPageHead: a module's own ml-ph-meta line (a price badge, any markup inside) is followed by a marked lede (${tb.slice(0, 300)})`);
    const b = markPageHead(`<div class="ml-gone">${trail}<div class="ml-gone-code">404</div><h1 class="ml-gone-h1">Gone</h1></div>`);
    ok(b.indexOf("404") < b.indexOf("<h1"), "markPageHead: a bare status number over the h1 stays above it");
    const far = `<div>${trail}<p>${"words ".repeat(80)}</p><h1>T</h1></div>`;
    ok(markPageHead(far) === far && markPageHead("<div><h1>T</h1></div>") === "<div><h1>T</h1></div>", "control: an h1 far from its trail, and a page with no trail, are left as written");
    const eb = markPageHead(`<div>${trail}<div class="x-eyebrow">$ GET /api/x</div><h1>T</h1><p>Lede</p></div>`);
    ok(eb.indexOf("$ GET /api/x") < eb.indexOf("<h1") && /class="ml-ph-kept x-eyebrow"/.test(eb) && /<p class="ml-ph-lede">Lede/.test(eb), `markPageHead: an eyebrow stays above the h1 it labels, spaced like the trail (${eb.slice(0, 260)})`);
    const legal = markPageHead(`<div>${trail}<div class="tm-eyebrow">$ GET /terms</div><h1>Terms</h1><p class="tm-updated">last updated 2026-12-10.</p><p>Text</p></div>`);
    ok(legal.indexOf("$ GET /terms") < legal.indexOf("<h1") && /class="ml-ph-kept tm-eyebrow"/.test(legal), "markPageHead: a page pinned to its printed date keeps its reading order (the line stays above the h1, spaced like the trail)");
    const card = markPageHead(`<div>${trail}<div class="ml-card" style="background:var(--card)"><h1>T</h1></div></div>`);
    ok(/<div class="ml-card"/.test(card), "control: a surface the h1 sits in keeps its own padding (not marked)");
  }
  checkControlsAndFocus();
  ok(SCALE_PX.size >= 8, `the token file defines a type scale (${SCALE_PX.size} steps)`);
  ok(PALETTE.size >= 20, `the token file defines a palette (${PALETTE.size} values)`);
  ok(problems.length === 0, `page modules stay on DESIGN.md tokens (${problems.length} problems)\n  ${problems.slice(0, Number(process.env.SHOW || 60)).join("\n  ")}${problems.length > Number(process.env.SHOW || 60) ? `\n  ... ${problems.length - Number(process.env.SHOW || 60)} more` : ""}`);
}

console.log(`${fail ? "FAILED" : "OK"}: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
