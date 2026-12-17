// The meaning leg of the catalog search (src/find.js findTools): how close a
// query is to each tool by what it says, not by the words it shares. "recover a
// page that was deleted" shares no word with the archive tool and means it.
//
// How: every word piece has a fixed vector (src/data/find-word-vectors.bin, built
// by scripts/build-find-vectors.js; license in src/data/LICENSE.md). A text's
// vector is the sum of its pieces' vectors, and closeness is the cosine. No
// network, no model run, no worker: a query costs a table lookup per piece and
// one pass over the tools' vectors, well under a millisecond.
//
// Each tool is read as its name with its tags, its description, and the phrases
// buyers use for it (src/find-phrases.js). Its vectors are kept beside its
// catalog entry and rebuilt when those texts change, so they never go stale.
//
// Deterministic: the same catalog and query give the same numbers. When the
// vector file cannot be read the leg is off and the word ranking serves alone.
import { readFileSync } from "node:fs";
import { FIND_PHRASES } from "./find-phrases.js";

const FILE = new URL("./data/find-word-vectors.bin", import.meta.url);
const TEXT_MAX = 600;
const WORD_MAX = 40;

let table; // undefined: not read yet; null: unavailable
function vectors() {
  if (table !== undefined) return table;
  try {
    const raw = readFileSync(FILE);
    const ab = raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.length);
    const head = new DataView(ab);
    if (raw.toString("latin1", 0, 4) !== "A4FV") throw new Error("not a vector file");
    const rows = head.getUint32(4, true), dim = head.getUint32(8, true), bytes = head.getUint32(12, true);
    const at = 16 + Math.ceil(bytes / 4) * 4;
    if (raw.length !== at + rows * 4 + rows * dim) throw new Error("wrong length");
    const ids = new Map(raw.toString("utf8", 16, 16 + bytes).split("\n").map((w, i) => [w, i]));
    table = { dim, ids, scales: new Float32Array(ab, at, rows), body: new Int8Array(ab, at + rows * 4, rows * dim) };
  } catch (e) {
    table = null;
    console.warn(`[find] the meaning leg is off, words alone rank: ${String(e?.message || e).slice(0, 120)}`);
  }
  return table;
}

/** A word's pieces, longest first; null when part of it has none. */
function piecesOf(ids, word) {
  const out = [];
  for (let i = 0; i < word.length;) {
    let j = word.length, id;
    for (; j > i; j--) { id = ids.get((i ? "##" : "") + word.slice(i, j)); if (id !== undefined) break; }
    if (j === i) return null;
    out.push(id);
    i = j;
  }
  return out;
}

/** The unit vector of a text, or null when no word of it has one. */
function vectorOf(t, text) {
  const v = new Float32Array(t.dim);
  let any = false;
  const words = String(text ?? "").slice(0, TEXT_MAX).toLowerCase().normalize("NFD").replace(/\p{M}/gu, "").match(/[\p{L}\p{N}]+/gu) || [];
  for (const w of words) {
    const ids = w.length <= WORD_MAX ? piecesOf(t.ids, w) : null;
    if (!ids) continue;
    any = true;
    for (const id of ids) { const s = t.scales[id], at = id * t.dim; for (let d = 0; d < t.dim; d++) v[d] += s * t.body[at + d]; }
  }
  let n = 0;
  for (let d = 0; d < t.dim; d++) n += v[d] * v[d];
  if (!any || n === 0) return null;
  n = Math.sqrt(n);
  for (let d = 0; d < t.dim; d++) v[d] /= n;
  return v;
}

const cosine = (a, b) => { if (!a) return 0; let s = 0; for (let d = 0; d < b.length; d++) s += a[d] * b[d]; return s; };

// Keyed on the entry object the catalog holds; the texts are compared on every
// use, so an entry edited in place is read again.
const memo = new WeakMap();
function toolVectors(t, tool, entry, ranked) {
  const key = entry !== null && typeof entry === "object" ? entry : tool;
  const tags = Array.isArray(tool.tags) ? tool.tags.join(" ") : "";
  const m = memo.get(key);
  if (m && m.slug === tool.slug && m.name === tool.name && m.description === tool.description && m.tags === tags) return m;
  const phrases = Object.hasOwn(FIND_PHRASES, tool.slug) ? FIND_PHRASES[tool.slug].split("; ") : [];
  const made = {
    slug: tool.slug, name: tool.name, description: tool.description, tags,
    title: vectorOf(t, `${tool.name ?? tool.slug}. ${tags}`),
    text: vectorOf(t, String(ranked ?? "").slice(0, 400)),
    phrases: phrases.map((p) => vectorOf(t, p)).filter(Boolean),
  };
  memo.set(key, made);
  return made;
}

/**
 * How close each tool is to the query, 0 to 1: half its best name or phrase,
 * half its name and description together, so one lucky phrase does not carry a
 * tool whose own text is about something else.
 * @param {Array<{ t: object, text: string }>} all  findTools' list (t: the catalog
 *   row, text: its description without attribution and advice notices)
 * @param {object} catalog            route -> entry
 * @param {string} query
 * @returns {Float32Array|null} one number per row of `all`; null when the leg
 *   has nothing to say (no vectors, or no word of the query has one)
 */
export function meaningScores(all, catalog, query) {
  const t = vectors();
  const q = t && vectorOf(t, query);
  if (!q) return null;
  const out = new Float32Array(all.length);
  for (let i = 0; i < all.length; i++) {
    const m = toolVectors(t, all[i].t, catalog[all[i].t.route], all[i].text);
    const title = cosine(m.title, q), text = cosine(m.text, q);
    let best = title;
    for (const p of m.phrases) best = Math.max(best, cosine(p, q));
    out[i] = Math.max(0, 0.5 * best + 0.25 * (title + text));
  }
  return out;
}

/** Read the vector file and the tools' texts ahead of the first search, a few
 *  tools at a time so no request waits behind it. Never rejects.
 *  @param {Array<{ t: object, text: string }>} all  as meaningScores takes it */
export async function warmMeaning(all, catalog, { slice = 20 } = {}) {
  try {
    const t = vectors();
    for (let i = 0; t && i < all.length; i++) {
      toolVectors(t, all[i].t, catalog[all[i].t.route], all[i].text);
      if (i % slice === slice - 1) await new Promise((r) => setImmediate(r));
    }
    return t !== null;
  } catch { return false; }
}
