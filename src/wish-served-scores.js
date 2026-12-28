// The operator demand board's "closest catalog match", kept per request text
// and bounded in time per read. Each match is one catalog search, and a read
// of 500 rows searched for every one of them, every time: past 30 s on a busy
// server, so the read never answered. A match is now kept for an hour, one
// read works for `budgetMs` at most, and the rows it did not reach are
// answered at once, marked `matchPending`, while their matches are worked out
// behind it for the next read.
//
// What is kept is named by a digest of the text, never the text: a wording
// removed from the board (src/wish.js) is not held here.
import { createHash } from "node:crypto";
import { contained } from "./contained-turn.js";

const keyOf = (text) => createHash("sha256").update(String(text ?? "")).digest("base64url");
const turn = () => new Promise((r) => setImmediate(r));

/**
 * `scoreFn(text)` answers { slug, score, named } or null; a match below
 * `minScore` is not shown, unless `named`: the tool's own names carry every
 * word the request turns on. annotate(agg) marks agg.clusters in place and returns agg, with
 * agg.matchesPending when rows wait.
 */
export function createServedMatches({ scoreFn, minScore, budgetMs = 8_000, ttlMs = 60 * 60_000, max = 5_000, sliceMs = 8, now = Date.now } = {}) {
  const kept = new Map(); // digest -> { at, top }
  const queued = new Map(); // digest -> text, waiting for the pass behind a read
  let behind = null;
  const heldFor = (key) => { const e = kept.get(key); return e && now() - e.at < ttlMs ? e : null; };
  function work(key, text) {
    let top = null;
    try { top = scoreFn(text) || null; } catch { return { top: null }; /* a label on a board: the row is shown without it, and searched again next time */ }
    const e = { at: now(), top: top ? { slug: top.slug, score: top.score, named: top.named === true } : null };
    kept.delete(key); kept.set(key, e);
    if (kept.size > max) kept.delete(kept.keys().next().value);
    return e;
  }
  const mark = (c, { top }) => { if (top && (top.score >= minScore || top.named)) c.closestMatch = { slug: top.slug, score: Math.round(top.score) }; };
  // Works through `next()` until it answers null, handing the event loop back every sliceMs.
  async function sliced(next) {
    let start = performance.now();
    for (let step = next(); step; step = next()) {
      step();
      if (performance.now() - start >= sliceMs) { await turn(); start = performance.now(); }
    }
  }
  const startBehind = contained("wish-matches", () => {
    // On a turn of its own, so the read it follows is answered first.
    behind = turn().then(() => sliced(() => {
      const first = queued.entries().next();
      if (first.done) return null;
      const [key, text] = first.value;
      return () => { queued.delete(key); if (!heldFor(key)) work(key, text); };
    })).finally(() => { behind = null; });
    return behind;
  });
  async function annotate(agg) {
    const rows = agg?.clusters || [], until = now() + budgetMs;
    let i = 0, pending = 0;
    await sliced(() => {
      if (i >= rows.length) return null;
      const c = rows[i++];
      return () => {
        const key = keyOf(c.text), e = heldFor(key) || (now() < until ? work(key, c.text) : null);
        if (e) return mark(c, e);
        c.matchPending = true; pending++;
        if (queued.size < max) queued.set(key, c.text);
      };
    });
    if (pending) {
      agg.matchesPending = pending;
      agg.matchesNote = `${pending} of ${rows.length} rows are marked matchPending: their closest catalog match is still being worked out. Read again in a minute.`;
      if (!behind) startBehind();
    }
    return agg;
  }
  return { annotate, size: () => kept.size, settled: () => behind || Promise.resolve() };
}
