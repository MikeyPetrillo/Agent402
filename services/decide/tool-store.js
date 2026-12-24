// Durable storage for the tool index: rows and their vectors in Postgres
// (decide_tools). MemoryToolStore has the same interface for tests and for a
// boot with no database configured.

import { toBytes, fromBytes } from "./vectors.js";

const PAGE_SQL = "SELECT id, row, embedding, embedded_hash, content_hash FROM decide_tools WHERE id > $1 ORDER BY id LIMIT $2";
const PAGE_ROWS = 5000;

/** Worth another try: a statement the server cut off, a connection it dropped
 *  or refused, or a failure of the connection itself (no SQLSTATE; every
 *  SQLSTATE class has a digit, a socket's own code such as EPIPE has none). An
 *  error in the statement or the data is the same on every try. */
const passing = (e) => !/^(?=.*\d)[0-9A-Z]{5}$/.test(String(e?.code || "")) || /^(08|53|57)/.test(e.code);

export class PgToolStore {
  constructor(pool) { this.pool = pool; }

  /** One page under a statement limit of its own. SET LOCAL ends with the
   *  transaction, so the connection goes back to the pool under the pool's
   *  limit; a connection that failed is not put back. */
  async pageWithin(after, ms, count = PAGE_ROWS) {
    const client = await this.pool.connect();
    const onError = () => {}; // a dropped connection rejects the query below
    client.on?.("error", onError);
    let failed = true;
    // The server ends the statement at `ms`; a server that has gone away
    // cannot, so the wait here ends shortly after.
    const run = (text, values) => client.query({ text, values, query_timeout: ms + 5_000 });
    try {
      await run("BEGIN READ ONLY");
      await run(`SET LOCAL statement_timeout = ${ms}`);
      const { rows } = await run(PAGE_SQL, [after, count]);
      await run("COMMIT");
      failed = false;
      return rows;
    } finally {
      client.off?.("error", onError);
      client.release(failed);
    }
  }

  /** `limits` ({ statementMs, tries, totalMs, pageRows }): each page read under
   *  its own statement limit and tried again on a passing failure, the whole
   *  load inside `totalMs`; `pageRows` smaller than the default leaves less to
   *  read again. Without it every page runs under the pool's limit. */
  async load(onRow, limits = null) {
    const end = limits ? Date.now() + limits.totalMs : Infinity;
    const page = async (after) => {
      if (!limits) return (await this.pool.query(PAGE_SQL, [after, PAGE_ROWS])).rows;
      for (let n = 1; ; n++) {
        const left = end - Date.now();
        if (left < 1_000) throw new Error(`the index load did not finish in ${Math.round(limits.totalMs / 1000)} s`);
        try { return await this.pageWithin(after, Math.floor(Math.min(limits.statementMs, left)), limits.pageRows); }
        catch (e) {
          if (n >= limits.tries || !passing(e)) throw e;
          console.warn(`[decide] index page read failed (try ${n} of ${limits.tries}): ${String(e?.message || e).slice(0, 120)}`);
          await new Promise((r) => setTimeout(r, n * 1_000)); // a database restarting gets a moment
        }
      }
    };
    // Cursor-free paging by id keeps memory flat on ~117k rows.
    let after = "";
    for (;;) {
      const rows = await page(after);
      if (!rows.length) break;
      for (const r of rows) onRow(r.row, r.embedding && r.embedded_hash === r.content_hash ? fromBytes(r.embedding) : null);
      after = rows[rows.length - 1].id;
    }
  }

  async upsert(rows) {
    for (let i = 0; i < rows.length; i += 500) {
      const chunk = rows.slice(i, i + 500);
      await this.pool.query(
        `INSERT INTO decide_tools (id, content_hash, row, updated_at)
         SELECT x.id, x.h, x.r, now() FROM jsonb_to_recordset($1::jsonb) AS x(id text, h text, r jsonb)
         ON CONFLICT (id) DO UPDATE SET content_hash = EXCLUDED.content_hash, row = EXCLUDED.row, updated_at = now()`,
        [JSON.stringify(chunk.map((r) => ({ id: r.id, h: r.contentHash, r })))]);
    }
  }

  // One statement per 500 vectors, not one per vector: this Postgres is shared
  // with the main app, and a full re-embed is tens of thousands of rows.
  async setVectors(pairs) {
    for (let i = 0; i < pairs.length; i += 500) {
      const chunk = pairs.slice(i, i + 500);
      await this.pool.query(
        `UPDATE decide_tools AS t SET embedding = x.v, embedded_hash = x.h
         FROM unnest($1::text[], $2::bytea[], $3::text[]) AS x(id, v, h) WHERE t.id = x.id`,
        [chunk.map((p) => p.id), chunk.map((p) => toBytes(p.vec)), chunk.map((p) => p.hash)]);
    }
  }

  async deleteIds(ids) {
    for (let i = 0; i < ids.length; i += 1000) {
      await this.pool.query("DELETE FROM decide_tools WHERE id = ANY($1::text[])", [ids.slice(i, i + 1000)]);
    }
  }
}

export class MemoryToolStore {
  constructor() { this.rows = new Map(); this.vecs = new Map(); }
  async load(onRow) { for (const [id, row] of this.rows) { const v = this.vecs.get(id); onRow(row, v && v.hash === row.contentHash ? v.vec : null); } }
  async upsert(rows) { for (const r of rows) this.rows.set(r.id, r); }
  async setVectors(pairs) { for (const { id, hash, vec } of pairs) this.vecs.set(id, { hash, vec }); }
  async deleteIds(ids) { for (const id of ids) { this.rows.delete(id); this.vecs.delete(id); } }
}
