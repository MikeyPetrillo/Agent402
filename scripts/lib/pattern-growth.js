// Finds the regular expressions of a source tree whose time grows faster than
// the text they read. regexLiterals(source) lists the literals of a module;
// growthOf(source, flags) builds texts out of the pattern's own parts (what
// comes before each repeat, and what the repeat takes), times it on a short and
// a longer one, and returns the worst shape when the time outgrows the text.
import { pushAll } from "./spread-safe.js";
import vm from "node:vm";

const VALUE_WORDS = new Set(["return", "typeof", "case", "in", "of", "delete", "void", "throw", "new", "else", "do", "yield", "await", "instanceof", "default", "extends"]);

/** The regex literals of a JavaScript source: [{ source, flags, line }]. */
export function regexLiterals(text) {
  const out = [];
  let i = 0, line = 1, prev = ""; // prev: the last token, "" at the start
  const braces = []; // what each open "{" is: "block" or "template"
  const parens = []; // for each open "(", whether it heads an if / while / for / with
  const step = () => { if (text[i] === "\n") line++; i++; };
  const template = () => { // from after "`" or the "}" that closes a ${ }
    while (i < text.length) {
      if (text[i] === "\\") { i++; step(); continue; }
      if (text[i] === "`") { i++; prev = "value"; return; }
      if (text[i] === "$" && text[i + 1] === "{") { i += 2; braces.push("template"); prev = "{"; return; }
      step();
    }
  };
  while (i < text.length) {
    const c = text[i], d = text[i + 1];
    if (/\s/.test(c)) { step(); continue; }
    if (c === "/" && d === "/") { while (i < text.length && text[i] !== "\n") i++; continue; }
    if (c === "/" && d === "*") { const e = text.indexOf("*/", i + 2); while (i < (e < 0 ? text.length : e + 2)) step(); continue; }
    if (c === "#" && i === 0 && d === "!") { while (i < text.length && text[i] !== "\n") i++; continue; }
    if (c === "\"" || c === "'") { i++; while (i < text.length && text[i] !== c) { if (text[i] === "\\") i++; step(); } i++; prev = "value"; continue; }
    if (c === "`") { i++; template(); continue; }
    if (/[\w$\u0080-￿]/.test(c)) { const m = /[\w$\u0080-￿]+(?:\.\d+)?/y; m.lastIndex = i; const w = m.exec(text)[0]; i += w.length; prev = prev === "." ? "value" : /^(?:if|while|for|with)$/.test(w) ? "head" : VALUE_WORDS.has(w) ? "word" : "value"; continue; }
    if (c === "/" && !(prev === "value" || prev === ")" || prev === "]")) {
      let j = i + 1, inClass = false;
      for (; j < text.length; j++) {
        if (text[j] === "\\") { j++; continue; }
        if (text[j] === "[") inClass = true;
        else if (text[j] === "]") inClass = false;
        else if (text[j] === "/" && !inClass) break;
      }
      const f = /[a-z]*/y; f.lastIndex = j + 1;
      const flags = f.exec(text)[0];
      out.push({ source: text.slice(i + 1, j), flags, line });
      i = j + 1 + flags.length; prev = "value"; continue;
    }
    if (c === "(") parens.push(prev === "head");
    if (c === ")") { prev = parens.pop() ? "word" : ")"; i++; continue; }
    if (c === "{") braces.push("block");
    if (c === "}" && braces.pop() === "template") { i++; template(); continue; }
    if ((c === "+" || c === "-") && d === c) { i += 2; continue; } // keeps what stood before it
    prev = c; i++;
  }
  return out;
}

// --- the pattern's own parts --------------------------------------------------
const CHARS = ["a", "A", "1", "0", " ", "\n", ".", "-", "_", "<", ">", "\"", "'", "/", ":", ",", "=", "(", ")", "[", "]", "{", "}", "*", "#", "|", "&", ";", "@", "\\", "`", "$", "%", "+", "\t", "!", "?", "é", "\0"];
const takes = new Map();
function charsOf(atom, flags) {
  const key = atom + "/" + flags;
  if (!takes.has(key)) {
    let re = null;
    try { re = new RegExp(`^(?:${atom})$`, flags); } catch { /* a backreference or a part that does not stand alone */ }
    takes.set(key, re ? CHARS.filter((c) => re.test(c)) : []);
  }
  return takes.get(key);
}
// A pattern as a list of alternatives, each a list of { atom | group, min, max }.
function parse(src) {
  let i = 0;
  const alternatives = () => {
    const alts = [[]];
    while (i < src.length && src[i] !== ")") {
      if (src[i] === "|") { alts.push([]); i++; continue; }
      const node = { min: 1, max: 1 };
      if (src[i] === "(") {
        const look = /^\(\?(?:<?[=!])/.test(src.slice(i, i + 4));
        const head = /^\((?:\?(?::|<?[=!]|<[^>]+>))?/.exec(src.slice(i, i + 80))[0];
        i += head.length; node.group = alternatives(); i++;
        node.look = look;
      } else if (src[i] === "[") {
        let j = i + 1;
        while (j < src.length && src[j] !== "]") j += src[j] === "\\" ? 2 : 1;
        node.atom = src.slice(i, j + 1); i = j + 1;
      } else if (src[i] === "\\") {
        const m = /^\\(?:u\{[^}]+\}|u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2}|c[A-Za-z]|[pP]\{[^}]+\}|k<[^>]+>|\d+|[^])/.exec(src.slice(i, i + 60))[0];
        node.atom = m; i += m.length; node.look = /^\\[bB]$/.test(m);
      } else { node.atom = src[i] === "{" || src[i] === "}" ? `\\${src[i]}` : src[i]; node.look = src[i] === "^" || src[i] === "$"; i++; }
      const q = /^(?:([*+?])|\{(\d+)(,(\d*))?\})\??/.exec(src.slice(i, i + 24));
      if (q) {
        i += q[0].length;
        if (q[1]) { node.min = q[1] === "+" ? 1 : 0; node.max = q[1] === "?" ? 1 : Infinity; }
        else { node.min = Number(q[2]); node.max = q[3] ? (q[4] ? Number(q[4]) : Infinity) : node.min; }
      }
      alts[alts.length - 1].push(node);
    }
    return alts;
  };
  return alternatives();
}
const one = (node, flags, pick = 0) => {
  if (node.look) return "";
  if (node.group) return all(node.group[Math.min(pick, node.group.length - 1)], flags);
  if (/^[\w\s<>/:;,"'=@#%&!~`-]$/.test(node.atom)) return node.atom;
  return charsOf(node.atom, flags)[0] ?? "";
};
const all = (alt, flags) => alt.map((n) => one(n, flags).repeat(Math.min(n.min, 50))).join("");
function repeats(alts, flags, before, out) {
  for (const alt of alts) {
    let lead = before;
    for (const n of alt) {
      if (n.max >= 40 && !n.look) {
        const units = n.group ? [0, 1, 2].map((k) => one(n, flags, k)) : charsOf(n.atom, flags);
        if (n.group) for (const a of n.group) for (const x of a) if (x.max >= 40 && x.atom) pushAll(units, charsOf(x.atom, flags).slice(0, 8));
        out.push({ lead, units: [...new Set(units)].filter(Boolean) });
      }
      if (n.group) repeats(n.group, flags, lead, out);
      lead += one(n, flags).repeat(Math.min(n.min, 50));
    }
  }
  return out;
}

const context = vm.createContext({});
const REPLACE = new vm.Script("s.replace(re, '')"), TEST = new vm.Script("re.test(s)");
// The thread CPU one run of the pattern takes, at most `limitMs`. The vm's
// timeout is a wall-clock watchdog, so on a loaded host it can end a run that
// has had only part of `limitMs` of CPU: such a run is given four times the
// wall time again (twice), and one that still ends early is read as the CPU it
// had, a lower bound of its cost. A pattern that outgrows its text spends its
// whole `limitMs` of CPU on any host and reads `limitMs`.
function timeOf(re, s, limitMs) {
  context.re = re; context.s = s;
  const cpuSince = (t) => { const u = process.threadCpuUsage(t); return (u.user + u.system) / 1000; };
  for (let wall = limitMs, tries = 0; ; wall *= 4, tries++) {
    const t = process.threadCpuUsage();
    try { (re.global ? REPLACE : TEST).runInContext(context, { timeout: wall }); }
    catch (e) {
      if (!/timed out/.test(e.message)) throw e;
      const had = cpuSince(t);
      if (had >= limitMs) return limitMs;
      if (tries >= 2) return had;
      continue;
    }
    return cpuSince(t);
  }
}

/** The worst shape of a pattern whose time outgrows its text, or null:
 *  { ms, ratio, lead, unit, tail } (`ratio`: the time at twice `chars` over the time at half of it).
 *  A shape under `floorMs` at twice `chars` is not counted: pass one scaled to the machine. */
export function growthOf(source, flags = "", { chars = 6000, floorMs = 6 } = {}) {
  if (!/[*+]|\{\d*,/.test(source)) return null;
  const re = new RegExp(source, flags.replace("y", "g"));
  const plain = flags.replace(/[gy]/g, "");
  const shapes = new Map();
  const add = (lead, unit, tail) => { if (unit) shapes.set(JSON.stringify([lead, unit, tail]), [lead, unit, tail]); };
  for (const { lead, units } of repeats(parse(source), plain, "", [])) {
    for (const tail of ["", "\u0001", "\n"]) {
      add("", lead, tail);
      for (const u of units) { add("", u, tail); if (lead) { add(lead, u, tail); add("", lead + u, tail); } }
    }
  }
  const text = ([lead, unit, tail], n) => lead + unit.repeat(Math.ceil(n / unit.length)) + tail;
  let list = [...shapes.values()];
  if (list.length > 600) { const every = Math.ceil(list.length / 600); list = list.filter((_, i) => i % every === 0); }
  for (const s of list) {
    if (timeOf(re, text(s, chars), 400) < floorMs / 6) continue;
    // The least of three runs at each length, the two lengths taken in turn:
    // a host that moves the thread to a slower core between them slows both
    // alike, so the ratio reads the pattern, not the moment.
    let big = Infinity, small = Infinity;
    for (let k = 0; k < 3; k++) { big = Math.min(big, timeOf(re, text(s, chars * 2), 400)); small = Math.min(small, timeOf(re, text(s, chars / 2), 400)); }
    if (big > floorMs && big / Math.max(small, 0.05) > 9) return { ms: big, ratio: big / Math.max(small, 0.05), lead: s[0], unit: s[1], tail: s[2] };
  }
  return null;
}
