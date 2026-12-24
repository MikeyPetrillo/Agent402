// Schema for the decide service, applied in order at boot. Credits and
// execution runs are money state and live in the main app's ledger
// (src/decide/ledger.js), not here. Each entry runs once
// (decide_migrations records it). Additive only: a migration never drops or
// rewrites a column another deploy may still be reading.

export const MIGRATIONS = [
  {
    id: 1,
    name: "tool index, decisions, feedback, reliability",
    sql: `
      CREATE TABLE IF NOT EXISTS decide_tools (
        id TEXT PRIMARY KEY,
        content_hash TEXT NOT NULL,
        row JSONB NOT NULL,
        embedding BYTEA,
        embedded_hash TEXT,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      CREATE TABLE IF NOT EXISTS decide_decisions (
        id TEXT PRIMARY KEY,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        task TEXT NOT NULL,
        constraints JSONB NOT NULL DEFAULT '{}'::jsonb,
        depth TEXT NOT NULL,
        cache_key TEXT,
        payer TEXT,
        rail TEXT,
        price_usd NUMERIC(12,6) NOT NULL DEFAULT 0,
        confidence REAL,
        result JSONB NOT NULL,
        ranking_weights JSONB
      );
      CREATE INDEX IF NOT EXISTS decide_decisions_cache ON decide_decisions (cache_key, created_at DESC);
      CREATE TABLE IF NOT EXISTS decide_decision_steps (
        decision_id TEXT NOT NULL REFERENCES decide_decisions(id) ON DELETE CASCADE,
        step INT NOT NULL,
        role TEXT NOT NULL,
        tool_id TEXT NOT NULL,
        seller TEXT NOT NULL,
        first_party BOOLEAN NOT NULL,
        score JSONB,
        PRIMARY KEY (decision_id, step, role, tool_id)
      );
      CREATE TABLE IF NOT EXISTS decide_feedback (
        id BIGSERIAL PRIMARY KEY,
        decision_id TEXT NOT NULL,
        step INT NOT NULL,
        tool_id TEXT,
        outcome TEXT NOT NULL,
        quality SMALLINT,
        latency_ms INT,
        reporter TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      CREATE INDEX IF NOT EXISTS decide_feedback_tool ON decide_feedback (tool_id, created_at DESC);
      CREATE TABLE IF NOT EXISTS decide_tool_reliability (
        tool_id TEXT PRIMARY KEY,
        successes INT NOT NULL DEFAULT 0,
        failures INT NOT NULL DEFAULT 0,
        latency_p95_ms INT,
        last_success_at TIMESTAMPTZ,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
    `,
  },
  {
    id: 2,
    name: "separate buyer-report counts on reliability",
    sql: `
      ALTER TABLE decide_tool_reliability ADD COLUMN IF NOT EXISTS fb_successes INT NOT NULL DEFAULT 0;
      ALTER TABLE decide_tool_reliability ADD COLUMN IF NOT EXISTS fb_failures INT NOT NULL DEFAULT 0;
    `,
  },
  {
    id: 3,
    name: "per-decision serving cost",
    sql: `
      ALTER TABLE decide_decisions ADD COLUMN IF NOT EXISTS cost JSONB;
    `,
  },
  {
    id: 4,
    name: "planner version, own-traffic flag, text-free plan shapes",
    // decide_plan_shapes holds no task text, payer or parameter value, and no
    // foreign key to decide_decisions: the 30-day prune of decisions leaves
    // it, so outcomes by shape outlive the text that produced them.
    sql: `
      ALTER TABLE decide_decisions ADD COLUMN IF NOT EXISTS planner_version TEXT;
      ALTER TABLE decide_decisions ADD COLUMN IF NOT EXISTS synthetic BOOLEAN NOT NULL DEFAULT false;
      CREATE TABLE IF NOT EXISTS decide_plan_shapes (
        decision_id TEXT PRIMARY KEY,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        depth TEXT NOT NULL,
        planner_version TEXT,
        step_count INT NOT NULL,
        slugs JSONB NOT NULL,
        categories JSONB NOT NULL,
        edges JSONB NOT NULL,
        gap_count INT NOT NULL DEFAULT 0,
        collapsed_to_one_step BOOLEAN NOT NULL DEFAULT false,
        judge_failed BOOLEAN NOT NULL DEFAULT false,
        shape_key TEXT NOT NULL,
        synthetic BOOLEAN NOT NULL DEFAULT false
      );
      CREATE INDEX IF NOT EXISTS decide_plan_shapes_key ON decide_plan_shapes (shape_key, created_at DESC);
      CREATE INDEX IF NOT EXISTS decide_plan_shapes_created ON decide_plan_shapes (created_at);
    `,
  },
];

// Two deploys of this service can overlap (it has no volume), and both run
// migrate at boot: a session advisory lock makes them take turns.
const MIGRATE_LOCK = 402020;

// Longer than the pool's statement limit, so the server's own answer comes
// first; it ends the wait on a server that has gone silent.
const SETUP_QUERY_MS = 20_000;

/** One client for `fn`, each query bounded. A client whose work failed is
 *  closed, not reused: its transaction and its advisory lock end with it. */
async function withClient(pool, fn) {
  const c = await pool.connect();
  const onError = () => {}; // a dropped connection rejects the query in progress
  c.on?.("error", onError);
  let failed = true;
  try {
    const out = await fn((text, values) => c.query({ text, values, query_timeout: SETUP_QUERY_MS }));
    failed = false;
    return out;
  } finally {
    c.off?.("error", onError);
    c.release(failed);
  }
}

/** Apply what is not applied yet. Safe to run again after any failure: each
 *  migration and its record commit together or not at all. */
export async function migrate(pool) {
  await withClient(pool, async (lock) => {
    await lock("SELECT pg_advisory_lock($1)", [MIGRATE_LOCK]);
    await migrateLocked(pool);
    await lock("SELECT pg_advisory_unlock($1)", [MIGRATE_LOCK]);
  });
}

async function migrateLocked(pool) {
  const done = await withClient(pool, async (q) => {
    await q("CREATE TABLE IF NOT EXISTS decide_migrations (id INT PRIMARY KEY, name TEXT, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())");
    return new Set((await q("SELECT id FROM decide_migrations")).rows.map((r) => r.id));
  });
  for (const m of MIGRATIONS) {
    if (done.has(m.id)) continue;
    await withClient(pool, async (q) => {
      await q("BEGIN");
      await q(m.sql);
      await q("INSERT INTO decide_migrations (id, name) VALUES ($1, $2)", [m.id, m.name]);
      await q("COMMIT");
    });
  }
}

// A socket's or resolver's own codes, and what pg says without one.
const CONNECTION_CODES = new Set(["ECONNREFUSED", "ECONNRESET", "ECONNABORTED", "EPIPE", "ETIMEDOUT", "EHOSTUNREACH", "EHOSTDOWN", "ENETUNREACH", "ENETDOWN", "EAI_AGAIN", "ENOTFOUND"]);
const CONNECTION_WORDS = /^(Connection terminated|timeout (expired|exceeded when trying to connect)|Query read timeout|Client has encountered a connection error)/;
/** Did the connection fail, or the wait run out, rather than the statement or
 *  the credentials? SQLSTATE class 08 (connection), 57P (the server stopping or
 *  starting), 53300 (no connection free), 57014 (a statement cut off). */
export function connectionFailure(e) {
  const code = String(e?.code || "");
  return code ? CONNECTION_CODES.has(code) || /^(08|57P)/.test(code) || code === "53300" || code === "57014" : CONNECTION_WORDS.test(String(e?.message || ""));
}

const CUT_OFF_TRIES = 3; // a statement that keeps running out its limit
/** Run a repeatable setup step, again after a connection failure, while the
 *  next try can start before `endAt`. Any other error is thrown at once. */
export async function whileConnecting(step, endAt) {
  let cutOff = 0;
  for (let n = 1; ; n++) {
    try { return await step(); }
    catch (e) {
      const wait = Math.min(n * 1_000, 5_000);
      if (!connectionFailure(e) || (e.code === "57014" && ++cutOff >= CUT_OFF_TRIES) || Date.now() + wait >= endAt) throw e;
      console.warn(`[decide] database setup failed (try ${n}): ${String(e?.message || e.code || e).slice(0, 120)}`);
      await new Promise((r) => setTimeout(r, wait));
    }
  }
}
