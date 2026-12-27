// Pull the unified index from the main app and bring the local index, and its
// store, in step: new or changed rows upserted, vanished rows dropped, missing
// vectors embedded (a bounded number per cycle).
//
// A partial stream (the connection drops before the __end line) changes
// nothing: dropping every row the stream did not reach would empty the index
// on a network blip. Only a complete stream may delete.

import { embedText } from "../../src/decide/tool-rows.js";
import { quantize } from "./vectors.js";

const perCycle = () => {
  const n = Number(process.env.DECIDE_EMBED_PER_CYCLE);
  return Number.isFinite(n) && n >= 0 ? n : 20_000;
};

const MAX_LINE = 1_000_000;

/** Parse an NDJSON body (string or async iterable of chunks). */
export async function* ndjsonRows(body) {
  let buf = "";
  const chunks = typeof body === "string" ? [body] : body;
  const dec = new TextDecoder();
  for await (const c of chunks) {
    buf += typeof c === "string" ? c : dec.decode(c, { stream: true });
    if (buf.length > MAX_LINE && buf.indexOf("\n") < 0) throw new Error("index stream line too long");
    let nl;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (line) yield JSON.parse(line);
    }
  }
  if (buf.trim()) yield JSON.parse(buf.trim());
}

/** `cursor`: the one the last complete sync ended on, sent to the source so
 *  the main app can answer with the rows changed since (src/decide/index-export.js).
 *  An end line with mode "changes" holds only those rows and the removed ids
 *  (`__removed` lines): nothing else is deleted. Any other complete stream is
 *  the whole index: every row it did not stream is deleted. */
export async function syncIndex({ index, store, source, embed, now = Date.now(), cursor = null }) {
  const seen = new Set();
  const changed = [];
  const removedIds = [];
  let complete = false, total = 0, dupes = 0, mode = "full", nextCursor = null;
  for await (const row of ndjsonRows(await source(cursor))) {
    if (row && row.__end) {
      complete = true; total = row.rows;
      mode = row.mode === "changes" ? "changes" : "full";
      nextCursor = typeof row.cursor === "string" && row.cursor.length <= 64 ? row.cursor : null;
      break;
    }
    if (row && Array.isArray(row.__removed)) { for (const id of row.__removed) if (typeof id === "string") removedIds.push(id); continue; }
    if (!row || typeof row.id !== "string") continue;
    // An id seen earlier in this same stream is skipped: the first row wins,
    // and a batch never names one row twice (Postgres refuses an upsert that
    // touches the same row twice, which would fail the whole sync).
    if (seen.has(row.id)) { dupes++; continue; }
    seen.add(row.id);
    const prev = index.rows.get(row.id);
    // Besides the text, the fields a plan acts on: whether execute can pay the
    // tool, how well its inputs are described, and its output fields. A change
    // to any of them alone used to leave the old row in place until the text
    // or live time also moved.
    if (!prev || prev.contentHash !== row.contentHash || prev.lastLiveAt !== row.lastLiveAt || prev.health !== row.health
      || (prev.executable !== false) !== (row.executable !== false) || prev.schemaQuality !== row.schemaQuality
      || JSON.stringify(prev.outputFields || []) !== JSON.stringify(row.outputFields || [])
      // The input schema too: its names and its seller-provided mark are what
      // a prompt reads as tokens, and neither always moves the text.
      || JSON.stringify(prev.inputSchema || null) !== JSON.stringify(row.inputSchema || null)) {
      index.upsert(row);
      changed.push(row);
    }
  }
  if (changed.length) await store.upsert(changed);
  let removed = 0;
  if (complete) {
    // A changes stream deletes only the ids it names; a whole one, every row it did not stream.
    const gone = mode === "changes"
      ? removedIds.filter((id) => !seen.has(id) && index.rows.has(id))
      : [...index.rows.keys()].filter((id) => !seen.has(id));
    for (const id of gone) index.delete(id);
    if (gone.length) await store.deleteIds(gone);
    removed = gone.length;
  }
  let embedded = 0, embedError = null;
  const missing = index.missingVectors().slice(0, perCycle());
  for (let i = 0; i < missing.length; i += 512) {
    const ids = missing.slice(i, i + 512);
    try {
      const vecs = await embed(ids.map((id) => embedText(index.rows.get(id))));
      const pairs = ids.map((id, j) => ({ id, hash: index.rows.get(id).contentHash, vec: quantize(vecs[j]) }));
      for (const p of pairs) index.setVector(p.id, p.vec);
      await store.setVectors(pairs);
      embedded += ids.length;
    } catch (e) {
      embedError = String(e?.message || e).slice(0, 160);
      break;
    }
  }
  return { complete, mode, cursor: complete ? nextCursor : null, streamed: seen.size, duplicates: dupes, declared: total, changed: changed.length, removed, embedded, embedError, rows: index.size, vectors: index.vectors.count, at: now };
}

/** Load a persisted index at boot; `limits` as PgToolStore.load reads them. */
export async function loadIndex({ index, store, limits = null, progress = null }) {
  let n = 0;
  await store.load((row, vec) => {
    index.upsert(row);
    if (vec) index.setVector(row.id, vec);
    n++;
    if (progress) progress.rows = n; // read by the boot's progress line and /health
  }, limits);
  return n;
}
