// SQL execution-certificate firewall — the deterministic core.
//
// Built for the 2026-07-28 demand cluster: "agents that write mutating SQL to
// production postgres need an execution certificate firewall: ed25519 pass
// before execute". The shape of the need: an agent (or its DB proxy) submits
// the EXACT statement it is about to run, gets a policy verdict, and — when it
// passes — a signed certificate binding that verdict to the statement's hash.
// The execution layer then refuses any statement without a valid certificate,
// so the check cannot be skipped by a confused or compromised agent.
//
// This file holds the risk catalogue, the text scrubber and the certificates.
// The judgment itself is ./sql-judge.js, which reads PostgreSQL's own parse
// tree and runs in a process of its own (./sql-guard-pool.js).
//
// HONEST SCOPE (stated in the tool description too): the verdict is for
// PostgreSQL. It cannot know that `WHERE tenant_id = 7` is the wrong tenant, it
// does not read what a function does when a query calls it, apart from the named
// system functions, or how many rows a range matches.
//
// No LLM, no network, no clock-dependent logic except the certificate's
// issued-at/expiry. Covered by scripts/test-sql-guard.js.
import { createHash, sign as edSign, verify as edVerify, createPrivateKey } from "node:crypto";
import { publicKeyFromOutsidePem } from "../caller-pem-key.js";

// ---------------------------------------------------------------------------
// Scrubbing: literals and comments become same-length filler (a SPACE - which
// is also exactly what postgres does with a comment, so comment-splitting like
// `DR/**/OP TABLE` cannot evade this guard) so every offset
// stays meaningful and no keyword INSIDE a string is ever matched. A guard
// that flags `INSERT INTO log (msg) VALUES ('drop table users')` as a DROP is
// worse than useless — it trains agents to ignore it.
// ---------------------------------------------------------------------------
// A second statement in a dollar-quoted body: another database reads the tag
// as a name, so any `;` followed by a token there starts a statement of its
// own, whatever its verb (WITH, VACUUM INTO, SHUTDOWN, KILL, FLUSH ...). Only
// the comments every such engine reads are blanked first, in one linear pass:
// a block comment, `#` to the end of the line, and `--` followed by
// whitespace or the end of the line (`--1` is not a comment there).
const SPAN_COMMENTS = /\/\*[\s\S]*?(?:\*\/|$)|--(?=\s|$)[^\r\n]*|#[^\r\n]*/g;
const STACKED_STATEMENT = /;\s*[^\s;]/;
const stackedWriteInSpan = (body) => body.includes(";") && STACKED_STATEMENT.test(body.replace(SPAN_COMMENTS, " "));
const FILL = " ";
// A body that ends inside a comment as another database reads it (an open
// block comment, or a line comment with no line break before the closing
// tag) after a statement separator: that comment runs on past the tag, to
// the next `*/` or the end of the line, and whatever follows it is a
// statement of its own there. One linear pass over the body and one over
// the rest of the text.
function stackedPastSpan(body, src, end, seen) {
  if (!body.includes(";")) return false;
  let last = null;
  const read = body.replace(SPAN_COMMENTS, (m, at) => { last = { m, at }; return " "; });
  if (!last || last.at + last.m.length !== body.length || !read.includes(";")) return false;
  const block = last.m.startsWith("/*");
  if (block && last.m.length >= 4 && last.m.endsWith("*/")) return false;
  // Where that comment ends in the rest of the text, found once and kept
  // while it still lies ahead; and whether anything but comments follows it.
  const k = block ? "block" : "line";
  if (seen[k] !== -1 && seen[k] < end) {
    seen[k] = block ? src.indexOf("*/", end) : end + src.slice(end).search(/[\r\n]/);
    if (seen[k] < end) seen[k] = -1;
  }
  const to = seen[k];
  if (to < 0) return false;
  const from = to + (block ? 2 : 1);
  if (!seen.live.has(from)) seen.live.set(from, src.slice(from).replace(SPAN_COMMENTS, " ").trim() !== "");
  return seen.live.get(from);
}
/** Whether a body holds a form engines read differently: a backslash, or a
 *  run of dashes followed by a character other than whitespace, "=", "*",
 *  ">" or "-" (the /\\|--+[^\s=*>-]/ test, read in one pass). */
function engineSplitForm(text) {
  if (text.includes("\\")) return true;
  for (let i = text.indexOf("--"); i !== -1; i = text.indexOf("--", i)) {
    let j = i + 2;
    while (text.charCodeAt(j) === 45) j++;
    if (j < text.length && !/[\s=*>-]/.test(text[j])) return true;
    i = j;
  }
  return false;
}

// How deep a held function body is read again for bodies inside it.
const BODY_DEPTH_MAX = 4;
export function scrubSql(sql, depth = 0) {
  const src = String(sql);
  let out = "";
  let i = 0;
  let hadComment = false;
  let unterminated = null;
  let dialect = false; // text another database runs as code
  // #>, #>>, #- and #= are PostgreSQL operators, and to an engine that reads # as
  // a comment the rest of the line is not there. hashOp: one stands in code.
  // hashSplit: a string or comment opened after one on its line runs on to a
  // later line, so that engine reads the later lines as code this reading never saw.
  let hashOp = false, hashSplit = false, hashLine = false;
  const span = (from, to) => { if (hashLine && /[\n\r]/.test(src.slice(from, to))) hashSplit = true; };
  const functionBodies = []; // stacked dollar bodies held for the judgment (functionBodyAt)
  let heldTo = -1; // where the last held body ended
  const pastSpan = { block: 0, line: 0, live: new Map() }; // stackedPastSpan's kept reads
  while (i < src.length) {
    const c = src[i];
    const two = src.slice(i, i + 2);
    // line comment
    if (two === "--") {
      hadComment = true;
      // A carriage return ends a line comment too.
      let end = i;
      while (end < src.length && src[end] !== "\n" && src[end] !== "\r") end++;
      if (/^--+[^\s=*>-]/.test(src.slice(i, end))) dialect = true;
      out += FILL.repeat(end - i);
      i = end;
      continue;
    }
    // block comment (postgres nests them)
    if (two === "/*") {
      hadComment = true;
      let depth = 1;
      let j = i + 2;
      if (/^M?!/.test(src.slice(j, j + 2))) dialect = true;
      while (j < src.length && depth > 0) {
        if (src.slice(j, j + 2) === "/*") { dialect = true; depth++; j += 2; continue; }
        if (src.slice(j, j + 2) === "*/") { depth--; j += 2; continue; }
        j++;
      }
      if (depth > 0) unterminated = unterminated || "block comment";
      span(i, j);
      out += FILL.repeat(j - i);
      i = j;
      continue;
    }
    // dollar-quoted string: $tag$ ... $tag$
    // (a $ inside a name, as in x$$, opens nothing)
    if (c === "$" && !/[A-Za-z0-9_$\u0080-\uffff]/.test(src[i - 1] || "")) {
      const m = /^\$(?:[A-Za-z_\u0080-\uffff][A-Za-z0-9_\u0080-\uffff]*)?\$/.exec(src.slice(i, i + 256));
      if (m) {
        const tag = m[0];
        const close = src.indexOf(tag, i + tag.length);
        const end = close === -1 ? src.length : close + tag.length;
        if (close === -1) unterminated = unterminated || "dollar-quoted string";
        // A body is a string only to PostgreSQL. Another database reads the
        // tag as a name, so a statement separator followed by a token inside
        // the body is a second statement there. One exception: the body that
        // follows AS in a CREATE [OR REPLACE] FUNCTION or PROCEDURE, when it
        // carries none of the forms engines read differently (a backslash,
        // `--` with no space after it). It is held for the judgment
        // (functionBodies), which reads it as SQL and judges every statement
        // in it as a top-level one, or refuses it as other-dialect.
        const body = src.slice(i, end);
        const inner = src.slice(i + tag.length, close === -1 ? src.length : close);
        if (/\/\*M?!|`|#(?![>#=-])/.test(body)) dialect = true;
        else if (stackedWriteInSpan(inner)) {
          // (The head is read back once per string, so never when the answer is known:
          // the text is another dialect's already, or nothing follows the last body.)
          if (!dialect && close !== -1 && !(heldTo >= 0 && !out.slice(heldTo).trim()) && functionBodyAt(out) && !engineSplitForm(inner)) {
            functionBodies.push(inner);
            heldTo = end;
            // The held body is read as this function reads the whole text: a
            // dollar-quoted string inside it that hides a second statement
            // ($x$; DROP TABLE t; $x$) is another dialect's reading too.
            const held = depth >= BODY_DEPTH_MAX ? null : scrubSql(inner, depth + 1);
            if (!held || held.dialect || held.hashSplit) dialect = true;
            else if (held.hashOp) hashOp = true; // the body's statements are code
          } else dialect = true;
        }
        if (!dialect && close !== -1 && stackedPastSpan(inner, src, end, pastSpan)) dialect = true;
        span(i, end);
        out += FILL.repeat(end - i);
        i = end;
        continue;
      }
    }
    // single/double-quoted (double = identifier in postgres, still scrubbed:
    // a quoted identifier cannot carry a keyword we need to see)
    if (c === "'" || c === '"') {
      let j = i + 1;
      let closed = false;
      const eLiteral = c === "'" && /[eE]/.test(src[i - 1] || "") && !/[A-Za-z0-9_$]/.test(src[i - 2] || "");
      while (j < src.length) {
        if (src[j] === c) {
          if (src[j + 1] === c) { j += 2; continue; } // escaped by doubling
          closed = true;
          j++;
          break;
        }
        // A backslash escapes only inside an E'...' literal (standard_conforming_strings
        // is on by default since PostgreSQL 9.1). Treating it as an escape everywhere let
        // SELECT '\'; DELETE FROM users; --' certify as one read statement (2026-08-28).
        if (src[j] === "\\" && c === "'" && eLiteral) { j += 2; continue; }
        // In a standard string a backslash is a plain character to
        // PostgreSQL, but an escape to an engine that reads backslash
        // escapes (or to PostgreSQL with standard_conforming_strings off),
        // where it moves the string's end: SELECT '\' AS a, ';DELETE FROM
        // users;-- ' AS b runs a DELETE there. Another dialect's reading.
        if (src[j] === "\\" && c === "'") dialect = true;
        j++;
      }
      if (!closed) unterminated = unterminated || `${c === "'" ? "string" : "quoted identifier"} literal`;
      span(i, j);
      out += FILL.repeat(j - i);
      i = j;
      continue;
    }
    if (c === "#" && /[>#=-]/.test(src[i + 1] || "")) hashOp = hashLine = true;
    else if (c === "\n" || c === "\r") hashLine = false;
    out += c;
    i++;
  }
  return { scrubbed: out, hadComment, unterminated, dialect: dialect || /`|#(?![>#=-])/.test(out), hashOp, hashSplit, functionBodies };
}

/** True when the scrubbed text so far ends a CREATE [OR REPLACE] FUNCTION or
 *  PROCEDURE statement's head at its AS: a dollar string here is its body. */
function functionBodyAt(scrubbedSoFar) {
  const stmt = scrubbedSoFar.slice(scrubbedSoFar.lastIndexOf(";") + 1);
  return /^\s*CREATE\s+(?:OR\s+REPLACE\s+)?(?:FUNCTION|PROCEDURE)\s/i.test(stmt) && /(?:^|\s)AS$/i.test(stmt.trimEnd());
}

/** Split on top-level semicolons using the scrubbed text, returning slices of
 *  the ORIGINAL so reported statements read as the author wrote them. */
export function splitStatements(sql, scrubbed) {
  const parts = [];
  let start = 0;
  for (let i = 0; i < scrubbed.length; i++) {
    if (scrubbed[i] === ";") {
      parts.push({ raw: sql.slice(start, i), scrub: scrubbed.slice(start, i) });
      start = i + 1;
    }
  }
  parts.push({ raw: sql.slice(start), scrub: scrubbed.slice(start) });
  return parts.filter((p) => p.scrub.trim().length > 0);
}

// Every risk this guard knows how to see. `severity` is the DEFAULT; a policy
// can downgrade an id to a warning via `allow`. This list IS the coverage.
export const RISK_CATALOGUE = {
  "multi-statement": { severity: "block", why: "more than one statement in a single submission - the classic injection shape, and only the first is ever reviewed by eye" },
  "unbounded-update": { severity: "block", why: "UPDATE with no WHERE clause (or a MERGE update no condition bounds) rewrites every row in the table" },
  "unbounded-delete": { severity: "block", why: "DELETE with no WHERE clause (or a MERGE delete no condition bounds) empties the table" },
  "tautological-where": { severity: "block", why: "the WHERE clause is always true, so the statement is unbounded in effect" },
  "bound-not-proven": { severity: "warn", why: "nothing here proves which rows the write is limited to (a search_path changed in the same submission leaves its table unproven too). One that is proven: an UPDATE or DELETE of one table, with no join or WITH, whose WHERE ties one of its columns to a value (=, IN or = ANY with listed values, IS NULL, LIKE with text before any %, or a range closed at both ends), or an INSERT of plain VALUES. Each end of a range is a bound parameter, a plain number short of the integer types' limits, a quoted date (a four-digit year), time inside the day (with no offset but zero) or interval, other quoted text that starts with a letter, _, # or @ and cannot be read as a number, date, time or run of 12 or more hexadecimal digits (text that holds a colon or has five digits in a row counts as readable, and text that starts with a digit is none of these, except a short code such as '100-A'), or the current time, not rounded as LOCALTIME(0) is; a typed date, a parameter or the current time may have an interval of up to 1,000 years added or taken away. A date plus or minus a number of days is not proven: for current_date - 7 write current_date - interval '7 days'. A range from midnight to the last minute of a day, any offsets applied, is not proven, since a time column reads only the clock: cast both ends to the column's own type (timestamp or timestamptz). How much of the table a closed range covers is not judged otherwise" },
  "drop-object": { severity: "block", why: "DROP destroys a table, schema or database outright" },
  "truncate": { severity: "block", why: "TRUNCATE empties a table and usually cannot be rolled back into an undo log you can read" },
  "copy-from-program": { severity: "block", why: "COPY ... FROM PROGRAM executes a shell command on the database host" },
  "privilege-change": { severity: "block", why: "grants, revokes or role changes alter who can do this again later" },
  "replication-role-bypass": { severity: "block", why: "SET session_replication_role disables triggers and foreign keys for the session" },
  "disable-trigger-or-constraint": { severity: "block", why: "disabling triggers or constraints removes the integrity checks the schema relies on" },
  "system-catalog-write": { severity: "block", why: "writing to pg_catalog / information_schema corrupts the database's own metadata" },
  "unread-statement": { severity: "block", why: "the text does not parse as PostgreSQL (a ? or :name placeholder does not, $1 does) or nests too deep to read, or the statement runs code this check cannot see (DO, CALL, EXECUTE)" },
  "other-dialect": { severity: "block", why: "this check reads PostgreSQL, and another database runs part of this text differently (/*! or nested comments, -- with no space after it, # or a backtick, a #> or #- operator in a statement that changes something or ahead of a string or comment that runs on to a later line, a backslash in a standard string, a second statement inside a dollar-quoted string other than a LANGUAGE sql function or procedure body, whose statements are judged as top-level ones)" },
  "server-access": { severity: "block", why: "the statement reaches past its tables: a server file, another session (its queries, its locks, a message to it, a connection held asleep), the server's configuration, or SQL held in a string (a named system function, COPY with a file, LOAD, ALTER SYSTEM, NOTIFY, LISTEN)" },
  "lock-or-maintenance": { severity: "block", why: "the statement locks out other sessions while it runs or until its transaction ends: LOCK, VACUUM FULL, CLUSTER, REINDEX, CHECKPOINT, PREPARE TRANSACTION" },
  "search-path-change": { severity: "warn", why: "points search_path at a scheduler's or the server's own schema (cron, information_schema, pg_toast), or at a value that is not written out here. A table name with no schema is judged as written, so a later statement's plain name would then be a table of that schema; name the schema on the table instead" },
  "row-lock": { severity: "warn", why: "SELECT ... FOR UPDATE or FOR SHARE holds its rows against other sessions' writes until the transaction ends" },
  "extension-function": { severity: "warn", why: "calls a function of an extension that sends, queues, schedules, moves or deletes past this statement (net, aws_lambda, pgmq, partman, http_post, drop_chunks and the like), which this check does not read" },
  "unknown-pg-name": { severity: "warn", why: "names a pg_ relation or function in a schema of your own that this check does not know. PostgreSQL and its extensions use the pg_ prefix, so it may be an extension's view of other sessions or of the server; if it is your own object, send allow: [\"unknown-pg-name\"]" },
  "drop-column": { severity: "block", why: "DROP COLUMN destroys the data in that column" },
  "ddl": { severity: "warn", why: "schema change - review that a migration path exists" },
  "unterminated-literal": { severity: "block", why: "an unterminated string or comment means the statement does not parse as submitted" },
};

// ---------------------------------------------------------------------------
// Certificates. A certificate is a compact `base64url(payload).base64url(sig)`
// pair — deliberately NOT a JWT: there is no alg field to confuse, only
// Ed25519, so an attacker cannot downgrade it to "none". The payload binds the
// statement HASH (never the statement itself: SQL can carry customer data, and
// a certificate travels through logs).
// ---------------------------------------------------------------------------
const b64u = (buf) => Buffer.from(buf).toString("base64url");
const unb64u = (s) => Buffer.from(String(s), "base64url");

export function canonicalPayload(p) {
  // Fixed key order — the signature covers these bytes exactly.
  return JSON.stringify({ v: p.v, sha256: p.sha256, verdict: p.verdict, policy: p.policy, iat: p.iat, exp: p.exp });
}

/** Sign a passing analysis. Returns null when no key is configured — the
 *  caller reports that honestly rather than shipping an unsigned "certificate". */
export function issueCertificate(analysis, { privateKeyPem, ttlSeconds = 300, now = Date.now() }) {
  if (!privateKeyPem) return null;
  const iat = Math.floor(now / 1000);
  const payload = {
    v: 1,
    sha256: analysis.sha256,
    verdict: analysis.verdict,
    policy: createHash("sha256").update(JSON.stringify(analysis.policy)).digest("hex").slice(0, 16),
    iat,
    exp: iat + Math.max(30, Math.min(3600, ttlSeconds)),
  };
  const canonical = canonicalPayload(payload);
  const key = typeof privateKeyPem === "string" ? createPrivateKey(privateKeyPem) : privateKeyPem;
  const sig = edSign(null, Buffer.from(canonical, "utf8"), key);
  return { token: `${b64u(canonical)}.${b64u(sig)}`, payload };
}

/**
 * Verify a certificate against the statement the caller is about to run.
 * Returns { valid, reason, payload } — never throws on a malformed token, so
 * an execution layer gets one uniform answer to "may I run this".
 */
export function verifyCertificate(sql, token, { publicKeyPem, now = Date.now() } = {}) {
  const fail = (reason, payload = null) => ({ valid: false, reason, payload });
  if (!publicKeyPem) return fail("no public key available to verify against");
  const parts = String(token || "").split(".");
  if (parts.length !== 2) return fail("malformed certificate (expected payload.signature)");
  let canonical;
  let payload;
  try {
    canonical = unb64u(parts[0]).toString("utf8");
    payload = JSON.parse(canonical);
  } catch { return fail("malformed certificate payload"); }
  let ok = false;
  try {
    const key = publicKeyFromOutsidePem(publicKeyPem);
    ok = edVerify(null, Buffer.from(canonical, "utf8"), key, unb64u(parts[1]));
  } catch { return fail("signature could not be checked", payload); }
  if (!ok) return fail("signature does not verify", payload);
  if (payload.v !== 1) return fail(`unsupported certificate version ${payload.v}`, payload);
  const nowSec = Math.floor(now / 1000);
  if (typeof payload.exp !== "number" || nowSec > payload.exp) return fail("certificate expired", payload);
  if (typeof payload.iat === "number" && payload.iat > nowSec + 60) return fail("certificate issued in the future", payload);
  if (payload.verdict !== "pass") return fail(`certificate records verdict "${payload.verdict}", not pass`, payload);
  const digest = createHash("sha256").update(String(sql), "utf8").digest("hex");
  if (digest !== payload.sha256) return fail("certificate is for a different statement (hash mismatch)", payload);
  return { valid: true, reason: null, payload };
}

// A committed sample keypair + certificate so the verify tool has a worked
// example that genuinely verifies, forever, on any deployment. THIS KEY IS
// PUBLIC AND SIGNS NOTHING REAL — the sample certificate's expiry is in 2099
// precisely so the example is stable; production certificates live 5 minutes.
export const SAMPLE_PUBLIC_KEY =
  "-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEA+dgN+1FKr9VoA3fbT4bimUF4W8ORBYKwR6XiZldGxgw=\n-----END PUBLIC KEY-----\n";
export const SAMPLE_SQL = "UPDATE users SET plan = 'pro' WHERE id = 42";
export const SAMPLE_CERTIFICATE =
  "eyJ2IjoxLCJzaGEyNTYiOiI2MzVjZjIwYTdhMzM3NzFjOGJiZjY3OTljOTJlNTdkOTRiNGY0MmFjMTYzMzkyMTg3MTg1Zjc5OWE4OGFjYTAyIiwidmVyZGljdCI6InBhc3MiLCJwb2xpY3kiOiI1MzljNzhjZDhiZTZjMzUwIiwiaWF0IjoxNzg1MDAwMDAwLCJleHAiOjQwNzA5MDg4MDB9.iOLcl81N_N2-b3Tq1YdLCbRkmgQB8fWG9TA0oRQG81CgXtLrvBi4dsk6Oww-FR3mWqtDmLxT0TZLbDxbBo5dBw";
