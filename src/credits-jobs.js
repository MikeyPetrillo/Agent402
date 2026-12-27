// A long tool paid from credits on the connector (/mcp/credits).
//
// The connector waits under half a minute for a call and some clients less, so
// a video or a report cannot be answered in the call. The run becomes a job in
// the async job store (src/async-jobs.js): the call is replayed to its own paid
// route under the connector grant, which outlives the connector's answer, and
// the person gets a link at once. The link is a page for a phone: it shows
// progress, then the finished file.
//
// PAYMENT is the credits gate's, unchanged (src/credits.js): the price is held
// before the handler and debited only on a final 200. A run that fails gives
// the hold back, and so does one that outlives the job's own bound: the gate
// asks `voided` as it decides, so a run nobody is waiting for is never charged.
// A debited answer nobody received is owed, once, whichever way it was lost
// (cutLoopbackCall: the route books it at what the debit took): the store could
// not keep it, or the person left before the link was written. Leaving before
// the link also cancels a run still going, under the hang-up rule every other
// call follows (src/hangup-settlement.js). An answer delivered in the call is
// never owed, whatever the store did with its copy.
//
// THE LINK is the job's id (48 hex characters from 24 random bytes), which is
// the only credential it carries, for as long as the job is kept. Its path is
// under /r/, with the other private links: no analytics, no referrer, no index.
// The id is also the run's MCP task id: tasks/get reads by it (what the page
// shows), but only the balance that started the run may cancel it
// (`startedBy`, a digest of the grant's key id kept on the record; `mayCancel`).
import { ASYNC_JOBS_PER_CLIENT } from "./async-jobs.js";
import { CREDITS_JOB_LOOPBACK_EXTRA_MS } from "./run-limits.js";
import { NOT_CHARGED, withoutChargeClaim } from "./not-charged.js";
import { reserveJobResult, JOB_RESULT_BUSY_RETRY_SECONDS } from "./job-result-ceiling.js";
import { jobReadBudget, readHold, resultBytesOf, base64Layout, sendBase64Span, sendBytesSpan, storeHintOf, storeSizeOf, provisionalBytesOf, JOB_READ_BUSY_RETRY_SECONDS } from "./job-read-budget.js";
import { provenCallerKeysOf } from "./dispatch-caller.js";
import { createHash } from "node:crypto";
import { newRunKey, salesLedgerChargeOf, ORPHAN_LEDGER_UNLOADED, UNRETAINED } from "./mcp-tasks.js";
import { openGrantHandle, openLoopbackCall, closeLoopbackCall, cutLoopbackCall, onceCallerDone } from "./mcp-loopback.js";
import { registerProgressSink, throttledProgressWriter, progressView } from "./job-progress.js";
import { AI_GENERATED_HEADER } from "./ai-generated.js";
import { COMPANY_MAILBOXES } from "./company.js";
import { renderAnswerHtml } from "./answer-share.js";
import { ledgerShell, ledgerFooterCompact, esc } from "./ledger-chrome.js";

export const CREDITS_JOB_PATH = "/r/job";
/** Who started a run, as its record keeps it: a digest of the connector
 *  grant's key id (never the id itself), or null for a grant with none. */
export function jobStarterOf(grant) {
  const keyId = grant?.keyId;
  return typeof keyId === "string" && keyId ? createHash("sha256").update(`credits-job-starter\0${keyId}`).digest("hex") : null;
}
/** True when `grant` may cancel the run `rec`: the grant pays from the same
 *  key that started it. A record with no starter (made before this field)
 *  and a request with no grant are refused. */
export function mayCancel(rec, grant) {
  const mine = jobStarterOf(grant);
  return Boolean(mine && typeof rec?.startedBy === "string" && rec.startedBy === mine);
}
const ID_RE = /^[0-9a-f]{48}$/;
// The connector answers once the price is held and the handler has had this
// long to refuse its input; a gate that never reports a hold is not waited for
// past HOLD_WAIT_MS.
const REFUSAL_WAIT_MS = 1_500;
const HOLD_WAIT_MS = 8_000;
// How long the debit of a served answer is waited for before the answer is kept.
const CHARGE_WAIT_MS = 5_000;
const REFRESH_SECONDS = 5;

// A tool's name without its closing note: "Image to video", not "... (4-second clip)".
const shortName = (def, slug) => String(def?.name || slug).replace(/\s*\([^()]*\)$/, "");
const later = (ms, value) => new Promise((resolve) => { setTimeout(resolve, ms, value).unref?.(); });
/** Micro-dollars as a price: at least cents, and every digit that counts. */
export const exactUsd = (micro) => `$${(micro / 1e6).toFixed(6).replace(/(\.\d\d\d*?)0+$/, "$1")}`;
const inWords = (ms) => { const m = Math.round(ms / 60_000); return m % 60 === 0 ? `${m / 60} hour${m === 60 ? "" : "s"}` : `${m} minute${m === 1 ? "" : "s"}`; };
const runTime = (p) => {
  const s = Number(p?.expectedSeconds) || Number(p?.maxSeconds) || 0;
  if (!s) return "in a few minutes";
  return `${p.expectedSeconds ? "in about" : "within"} ${s < 100 ? `${s} seconds` : `${Math.ceil(s / 60)} minutes`}`;
};

// What a browser may be handed to show: the raster, audio and video types our
// tools make. Anything else downloads.
const SHOWN = /^(?:image\/(?:png|jpeg|webp|gif)|audio\/(?:mpeg|mp4|wav|x-wav|ogg|webm|aac|flac)|video\/(?:mp4|webm|quicktime))$/;
const EXT = { "image/jpeg": "jpg", "audio/mpeg": "mp3", "video/quicktime": "mov", "audio/x-wav": "wav" };
/** The generated file inside an answer ({ type, b64 }), or null: a byte answer,
 *  a clip or picture list (`data[].b64_json`), or a picture (`image`). */
export function mediaOf(body) {
  if (!body || typeof body !== "object") return null;
  if (body.encoding === "base64" && typeof body.data === "string") return { type: String(body.contentType || "application/octet-stream"), b64: body.data };
  const first = Array.isArray(body.data) ? body.data[0] : null;
  if (first && typeof first.b64_json === "string" && first.b64_json) return { type: String(first.media_type || "image/png"), b64: first.b64_json };
  if (typeof body.image === "string" && body.image.length > 64 && /^[A-Za-z0-9+/]+={0,2}$/.test(body.image)) return { type: "image/png", b64: body.image };
  return null;
}

const PAGE_CSS = `
.cj{max-width:760px;margin:0 auto;padding:var(--sp-6) var(--sp-4) var(--sp-7)}
.cj h1{font-family:var(--font-body);font-weight:800;font-size:var(--fs-2xl);letter-spacing:-.02em;line-height:1.2;margin:0 0 var(--sp-2);color:var(--ink);text-wrap:balance}
.cj p{font-size:var(--fs-md);line-height:1.55;color:var(--muted);margin:var(--sp-2) 0}
.cj video,.cj img,.cj audio{display:block;width:100%;height:auto;margin:var(--sp-4h) 0;border-radius:var(--radius)}
.cj audio{height:54px}
.cj .btn{min-height:44px}
.cj-text{margin:var(--sp-4h) 0;color:var(--ink);overflow-wrap:break-word}
.cj-text p,.cj-text li{color:var(--ink);font-size:var(--fs-md);line-height:1.6}
.cj-text a{color:var(--accent)}
.cj-table{overflow-x:auto;margin:var(--sp-4) 0}.cj-table table{border-collapse:collapse;font-size:var(--fs-sm)}
.cj-table th,.cj-table td{border-bottom:1px solid var(--hairline);padding:var(--sp-2) var(--sp-3) var(--sp-2) 0;text-align:left;vertical-align:top}
.cj-src{list-style:none;padding:0}
.cj-json{white-space:pre-wrap;overflow-wrap:anywhere;font-family:var(--font-mono);font-size:var(--fs-sm);color:var(--ink)}
`;

// The subject and prompt are fixed text: the page's private link is never in
// them, so it reaches nobody unless the person pastes it.
const REPORT = `<p><a href="mailto:${esc(COMPANY_MAILBOXES.operator)}?subject=${encodeURIComponent("Report a result")}&amp;body=${encodeURIComponent("Paste the link to the page here: ")}">Report this</a></p>`;

/** The async job store's chargeOf (src/mcp-tasks.js): a run a restart cut off
 *  first ends its credits hold, so a debit that was still on its way never
 *  lands, and only then is worded from the ledger. */
export function creditsRunChargeOf(credits, chargeOf = salesLedgerChargeOf) {
  return async (q) => {
    if (!q.runKey || !credits) return chargeOf(q);
    let ended;
    try { ended = await credits.endRun(q.runKey); } catch { return ORPHAN_LEDGER_UNLOADED; } // asked again by the next sweep
    if (ended?.releasedMicro != null) return null;
    // Debited: the key's own record names the key id the debt is repaid to
    // (the ledger keeps none for credits), and holds it before its sale is booked.
    if (ended?.chargedMicro > 0) return { tx: null, network: "credits", priceUsd: ended.chargedMicro / 1e6, payer: ended.keyId };
    return chargeOf(q);
  };
}

/** Long runs one balance holds at once, across every app it connected: one
 *  balance never takes every slot of the shared job store. Refused uncharged. */
export const CREDITS_JOBS_PER_BALANCE = 8;

/**
 * @param {object} o
 * @param {() => object} o.store     the async job store (read per call: it is made after the connector mounts)
 * @param {Function} o.loopback      createMcpMppLoopback()
 * @param {string} o.baseUrl
 * @param {(slug: string) => object|null} [o.defOf]  the catalog def, for its name and run time
 */
export function createCreditsJobs({ store, loopback, baseUrl, defOf = () => null, holdWaitMs = HOLD_WAIT_MS, refusalWaitMs = REFUSAL_WAIT_MS, log = console.log, readBudget = jobReadBudget, keyedMax = 5_000 }) {
  const running = new Map(); // grant id -> jobs in flight
  const runningByBalance = new Map(); // key id -> jobs in flight, across its grants
  // A call's idempotency key (under its grant, tool and input) -> its job: a
  // repeat is handed the same link, a file too large for the replay store included.
  // An entry is kept only while its run is under way or has a result: a run
  // that ended with none is forgotten (its retry is a new call either way).
  // When the map is full, the balance holding the most entries gives up its
  // own oldest: one balance's calls never push out another's entry.
  const keyed = new Map(); // digest -> Promise<job id | null>
  const keyedOf = new Map(); // balance -> Set of its digests, oldest first
  const KEYED_MAX = keyedMax;
  const dropKeyed = (balance, key) => {
    keyed.delete(key);
    const own = keyedOf.get(balance);
    if (own?.delete(key) && !own.size) keyedOf.delete(balance);
  };
  const makeRoomKeyed = () => {
    while (keyed.size > KEYED_MAX) {
      let most = null;
      for (const [balance, own] of keyedOf) if (!most || own.size > keyedOf.get(most).size) most = balance;
      if (most === null) { keyed.delete(keyed.keys().next().value); continue; }
      dropKeyed(most, keyedOf.get(most).values().next().value);
    }
  };
  // A job -> the callers still being written its link. Its run is canceled only
  // once every one of them left without it.
  const callers = new Map(); // job id -> { open, gone, done(delivered, kind) }
  const urlOf = (id) => `${baseUrl}${CREDITS_JOB_PATH}/${id}`;
  const refused = (text) => ({ refused: text });

  /**
   * Start a run. Answers { refused } (nothing was started), { again, url } (the same keyed call's job), { answered, chargedMicro }
   * when the route answered before the connector would have (its refusal, or a
   * quick result), or { rec, url, heldMicro }.
   */
  async function start(o) {
    if (!o.idempotencyKey) return begin(o);
    const key = createHash("sha256").update(JSON.stringify([o.grant.id, o.grant.keyId, o.def.slug, String(o.idempotencyKey), o.params ?? null])).digest("hex");
    const id = await keyed.get(key);
    const prior = id ? await read(id, { meta: true }).catch(() => null) : null;
    const others = id ? callers.get(id) : null;
    if ((prior?.status === "working" || prior?.status === "completed") && !others?.gone) {
      if (others?.open) { others.open++; onceCallerDone(o.signal, (delivered) => { others.done(delivered, "link"); if (others.over && !others.open) callers.delete(id); }); }
      return { again: true, rec: prior, url: urlOf(id) };
    }
    let made;
    const balance = String(o.grant.keyId ?? o.grant.id);
    dropKeyed(balance, key);
    const entry = new Promise((resolve) => { made = resolve; });
    keyed.set(key, entry);
    if (!keyedOf.has(balance)) keyedOf.set(balance, new Set());
    keyedOf.get(balance).add(key);
    makeRoomKeyed();
    const forget = () => { if (keyed.get(key) === entry) dropKeyed(balance, key); };
    let r;
    try { r = await begin({ ...o, made, forget }); return r; } finally {
      made(null);
      // A call that started nothing keeps no entry: its retry is a new call.
      if (r?.refused) forget();
    }
  }
  async function begin({ def, params, ip, signal = null, grant, heartbeatToken, named = false, made = null, forget = null }) {
    const jobs = store();
    if (jobs.atCapacity()) return refused(`Too many long runs are in progress right now. ${NOT_CHARGED} Try again in a minute.`);
    if ((running.get(grant.id) || 0) >= ASYNC_JOBS_PER_CLIENT) return refused(`This connection already has ${ASYNC_JOBS_PER_CLIENT} long runs in progress. ${NOT_CHARGED} Try again when one is finished.`);
    const balance = String(grant.keyId ?? grant.id);
    if ((runningByBalance.get(balance) || 0) >= CREDITS_JOBS_PER_BALANCE) return refused(`This balance already has ${CREDITS_JOBS_PER_BALANCE} long runs in progress across its connected apps. ${NOT_CHARGED} Try again when one is finished.`);
    // The memory a large answer (a video, an image) may take is reserved
    // before the run (src/job-result-ceiling.js) and given back with its place.
    const releaseResult = reserveJobResult(def.slug, params);
    if (!releaseResult) return refused(`Too many large results are being prepared right now. ${NOT_CHARGED} Try again in ${JOB_RESULT_BUSY_RETRY_SECONDS} seconds.`);
    running.set(grant.id, (running.get(grant.id) || 0) + 1);
    runningByBalance.set(balance, (runningByBalance.get(balance) || 0) + 1);
    const free = () => {
      releaseResult();
      const n = (running.get(grant.id) || 1) - 1; if (n > 0) running.set(grant.id, n); else running.delete(grant.id);
      const b = (runningByBalance.get(balance) || 1) - 1; if (b > 0) runningByBalance.set(balance, b); else runningByBalance.delete(balance);
    };
    const controller = new AbortController(), runKey = newRunKey();
    let rec = null;
    try { rec = await jobs.create({ slug: def.slug, controller, runKey, extra: { paidFrom: "credits", startedBy: jobStarterOf(grant), ...(named ? { named: true } : {}) } }); } catch { rec = null; }
    if (!rec) { free(); return refused(`This run could not be recorded, so it was not started. ${NOT_CHARGED} Try again in a minute.`); }

    const mine = { open: 1, gone: false, got: null, done(delivered, kind) {
      this.open--;
      if (delivered && this.got !== "answer") this.got = kind;
      if (this.open) return;
      got = this.got || "gone";
      if (got === "gone") { this.gone = true; forget?.(); Promise.resolve(jobs.cancel(rec.taskId)).catch(() => {}); }
      settleCall();
    } };
    callers.set(rec.taskId, mine);
    made?.(rec.taskId);

    const writer = throttledProgressWriter((patch) => jobs.update?.(rec.taskId, patch));
    const sink = registerProgressSink(writer);
    let heldMicro = null, chargedMicro = null, voided = false, deciding = false, onHold, onCharge;
    const held = new Promise((resolve) => { onHold = (h) => { heldMicro = h.heldMicro; resolve(true); }; });
    const charged = new Promise((resolve) => { onCharge = (c) => { chargedMicro = c.chargedMicro; resolve(true); }; });
    const callId = openLoopbackCall();
    // How the call ended for its route (`answered`: a 200 arrived) and for the
    // person: "answer" (delivered in the call), "link", or "gone" (neither).
    let answered = false, lost = false, got = null;
    const settleCall = () => {
      if (!answered || !got) return;
      if (got === "gone" || (got === "link" && lost)) cutLoopbackCall(callId); else closeLoopbackCall(callId);
    };
    const timer = setTimeout(() => { voided = true; controller.abort(); }, jobs.RUN_TIMEOUT_MS);
    timer.unref?.();

    const done = (async () => {
      let r;
      try {
        r = await loopback({
          def, params, ip, signal: controller.signal, heartbeatToken, callId, runKey, // no idempotency key: this job is the one copy of its answer (keyed, above)
          progressKey: sink.key,
          timeoutMs: jobs.RUN_TIMEOUT_MS + CREDITS_JOB_LOOPBACK_EXTRA_MS, // past this run's own bound, which voids the hold first (src/run-limits.js)
          grantHandle: openGrantHandle(grant, { onHold, onCharge, voided: () => { deciding = !voided; return voided; } }),
        });
      } catch (e) {
        // No answer. A debit already on its way is waited for, so the words are the books'.
        cutLoopbackCall(callId);
        await Promise.race([charged, later(CHARGE_WAIT_MS)]);
        log(`[credits-jobs] ${def.slug} ended without an answer (${voided ? "timeout" : String(e?.name || "error")})`);
        await jobs.fail(rec.taskId, { httpStatus: 504, message: voided ? "The run did not finish in time." : "The run could not be completed." },
          chargedMicro > 0 ? "The run was charged and its result could not be read. The charge is recorded as owed and repaid."
            : chargedMicro === 0 || (voided && !deciding) ? NOT_CHARGED : "If it was charged, the charge is recorded as owed and repaid.");
        forget?.(); // a failed run: the key's retry is a new call, so its entry goes
        return null;
      }
      if (r.status !== 200) {
        closeLoopbackCall(callId);
        const why = typeof r.json?.error === "string" ? r.json.error : typeof r.json?.error?.message === "string" ? r.json.error.message : "";
        await jobs.fail(rec.taskId, { httpStatus: r.status, message: withoutChargeClaim(why.slice(0, 600)) || "The run could not be completed." }, NOT_CHARGED);
        forget?.(); // as above
        return r;
      }
      await Promise.race([charged, later(CHARGE_WAIT_MS)]);
      const body = r.bytes ? { contentType: r.contentType.split(";")[0], encoding: "base64", data: r.bytes.toString("base64") } : r.json !== undefined ? r.json : { text: r.text };
      const kept = {};
      for (const h of [AI_GENERATED_HEADER.toLowerCase(), "agent402-receipt"]) { const v = r.headers.get(h); if (v) kept[h] = v; }
      await jobs.complete(rec.taskId, { httpStatus: 200, headers: kept, body, ...(chargedMicro != null ? { chargedMicro } : {}) }, { onLost: () => { lost = true; } });
      answered = true;
      settleCall();
      return r;
    })().catch((e) => { log(`[credits-jobs] ${def.slug} job could not be recorded: ${String(e?.message || e).slice(0, 160)}`); lost = answered = true; settleCall(); return null; })
      .finally(() => { clearTimeout(timer); writer.cancel(); sink.release(); free(); mine.over = true; if (!mine.open) callers.delete(rec.taskId); });

    const ended = await Promise.race([
      done.then((r) => ({ r })),
      held.then(() => later(refusalWaitMs, null)),
      later(holdWaitMs, null),
    ]);
    onceCallerDone(signal, (delivered) => { mine.done(delivered, ended?.r ? "answer" : "link"); if (mine.over && !mine.open) callers.delete(rec.taskId); });
    if (ended?.r) return { answered: ended.r, chargedMicro };
    return { rec, url: urlOf(rec.taskId), heldMicro };
  }

  /** What the person is told when a run has started. */
  function startedText({ def, url, heldMicro, again = false }) {
    if (again) return `This call was already made with the same idempotency key, so it was not started again. Its result is at this link: ${url}`;
    return `Started: ${shortName(def, def.slug)}. The result will be at this link ${runTime(def.asyncProfile)}: ${url}\n`
      + `${heldMicro > 0 ? `${exactUsd(heldMicro)} is held from your credits and charged` : "Your credits are charged"} only if the run succeeds. `
      + `The link works for ${inWords(store().TTL_MS)}, and anyone who has it can open it. Show the link as it is. Do not call this tool again to check on the run: that starts and charges another one.`;
  }

  /** The record, or with `meta` the record without its result (a caller that
   *  needs its state, not its answer, never loads the answer). */
  async function read(id, { meta = false } = {}) {
    const st = store();
    const rec = ID_RE.test(String(id)) ? await (meta && typeof st.getMeta === "function" ? st.getMeta(String(id)) : st.get(String(id))) : null;
    return rec && rec !== "expired" && rec.paidFrom !== "credits" ? null : rec;
  }

  /** The record as an MCP task (src/mcp-tasks.js detailedTask reads it). `toResult(rec)`
   *  makes the tool result of a finished run; a run that failed is a result that says so. */
  async function taskOf(id, toResult) {
    const rec = await read(id);
    if (!rec || rec === "expired") return rec;
    if (rec.status === "completed") return { ...rec, result: toResult(rec) };
    if (rec.status === "failed" && rec.error?.httpStatus) return { ...rec, status: "completed", result: { content: [{ type: "text", text: failedText(rec) }], isError: true } };
    return rec;
  }
  // Why a run has no result, and what became of the price. A result the store
  // could not keep was charged (the store booked it: jobs.complete above).
  const failedText = (rec) => {
    const why = rec.error?.httpStatus ? String(rec.error.message || "").trim() : "";
    return [why && (/[.!?]$/.test(why) ? why : `${why}.`), rec.statusMessage, rec.error?.message === UNRETAINED && "The charge is recorded as owed and repaid."].filter(Boolean).join(" ");
  };

  function page({ title, body }) {
    return ledgerShell({
      title: `${title} - Agent402`, description: "The result of a tool run on Agent402.", canonical: `${baseUrl}/tools`, baseUrl,
      extraCss: PAGE_CSS, robots: "noindex, nofollow", body: `<main class="cj"><h1>${esc(title)}</h1>${body}</main>${ledgerFooterCompact()}`,
    });
  }
  // Private to whoever holds the link: no cache keeps it, shared or not.
  const headers = (res) => res.set("Cache-Control", "private, no-store").set("X-Robots-Tag", "noindex, nofollow").set("Referrer-Policy", "no-referrer");
  const gone = (res, rec) => headers(res).status(rec === "expired" ? 410 : 404).type("html").send(page(rec === "expired"
    ? { title: "This result is no longer available", body: `<p>A result is kept for at most ${esc(inWords(store().TTL_MS))}.</p>` }
    : { title: "No result at this link", body: "<p>Check that the whole link was copied. A link stops working after a while.</p>" }));
  const unread = (res) => headers(res).set("Retry-After", "5").status(503).type("html").send(page({ title: "Try again in a moment", body: "<p>The result could not be read right now.</p>" }));
  const busy = (res) => headers(res).set("Retry-After", String(JOB_READ_BUSY_RETRY_SECONDS)).status(503).type("html").send(page({ title: "Try again in a moment", body: `<p>Many large results are being read right now. Try again in ${JOB_READ_BUSY_RETRY_SECONDS} seconds: the result is kept until the link expires.</p>` }));

  // A page or file read of a large result holds its size from the process's
  // read budget (src/job-read-budget.js) until it is answered, as a job poll
  // does: reads of one job share one hold and one read of its record, and a
  // read the budget cannot hold answers 503 with Retry-After. Nothing is run
  // or charged by a read: the job was paid when it ran.
  async function withRecord(req, res, fn) {
    const id = String(req.params.id || "");
    // The link is the credential: a page or file read proves only its
    // address (src/dispatch-caller.js provenCallerKeysOf).
    const hold = readHold(readBudget, { id: ID_RE.test(id) ? `credits-job:${id}` : null, who: provenCallerKeysOf(req) });
    try {
      let rec = null;
      try {
        if (ID_RE.test(id)) {
          const held = await hold.read({ sizeOf: () => storeSizeOf(store(), id), provisionalBytes: provisionalBytesOf(store()), load: () => read(id), loadState: typeof store().getMeta === "function" ? () => read(id, { meta: true }) : null });
          if (held.busy) return busy(res);
          rec = held.value;
        }
      } catch (e) { return e?.loadTimedOut ? busy(res) : unread(res); }
      const done = rec && rec !== "expired" && rec.status === "completed";
      if (!hold.fit(done ? resultBytesOf(rec) : 0, done ? rec : undefined)) return busy(res);
      return await fn(rec, hold);
    } finally { hold.release(); }
  }

  const pageHandler = (req, res) => withRecord(req, res, (rec) => {
    if (!rec || rec === "expired") return gone(res, rec);
    const def = defOf(rec.slug), name = shortName(def, rec.slug);
    if (rec.status === "working") {
      const p = progressView(rec, { pollSeconds: REFRESH_SECONDS, basisSeconds: def?.asyncProfile?.basisSeconds ?? null, expectedSeconds: def?.asyncProfile?.expectedSeconds ?? null, maxSeconds: def?.asyncProfile?.maxSeconds ?? null });
      return headers(res).set("Refresh", String(REFRESH_SECONDS)).type("html").send(page({
        title: `${name}: in progress`,
        body: `<p role="status">This page updates by itself${p.etaSeconds > 0 ? `. About ${esc(p.etaSeconds)} seconds left` : ""}.</p><p>Your credits are charged only if it succeeds.</p>`,
      }));
    }
    if (rec.status !== "completed") return headers(res).type("html").send(page({ title: `${name}: not finished`, body: `<p>${esc(failedText(rec) || "The run was canceled.")}</p><p><a href="/credits/account">Your credits balance</a></p>` }));
    const { body, chargedMicro } = rec.result || {};
    const media = mediaOf(body);
    const file = `${CREDITS_JOB_PATH}/${rec.taskId}/file`;
    const type = media?.type.toLowerCase() || "";
    const shown = !media ? textHtml(body)
      : !SHOWN.test(type) ? ""
        : type.startsWith("video/") ? `<video controls playsinline src="${file}"></video>`
          : type.startsWith("audio/") ? `<audio controls src="${file}"></audio>` : `<img src="${file}" alt="${esc(name)}">`;
    const ai = isAi(rec) ? "<p>AI-generated.</p>" : "";
    const cost = chargedMicro > 0 ? `<p>${exactUsd(chargedMicro)} was charged from your credits.</p>` : "";
    return headers(res).set(isAi(rec) ? { [AI_GENERATED_HEADER]: "true" } : {}).type("html").send(page({
      title: name, body: `${shown}${ai}<p><a class="btn btn-primary" href="${file}?download=1">Download</a></p>${cost}<p>Save it now: this link stops working ${esc(inWords(store().TTL_MS))} after the run was started.</p>${REPORT}`,
    }));
  });
  const isAi = (rec) => rec.result?.headers?.[AI_GENERATED_HEADER.toLowerCase()] === "true" || rec.result?.body?.aiGenerated === true;

  /** The finished file, with byte ranges (a phone's player asks for them).
   *  A file kept as plain base64 is decoded only for the bytes asked for, a
   *  slice at a time (src/job-read-budget.js sendBase64Span). */
  const fileHandler = (req, res) => withRecord(req, res, async (rec, hold) => {
    if (!rec || rec === "expired" || rec.status !== "completed") return gone(res, rec === "expired" ? rec : null);
    const media = mediaOf(rec.result?.body);
    const type = media ? media.type.toLowerCase() : "application/json";
    const layout = media ? await hold.memo("b64", () => base64Layout(media.b64)) : null;
    let bytes = null, size;
    if (layout?.clean) size = layout.bytes;
    else {
      bytes = media ? Buffer.from(media.b64, "base64") : Buffer.from(JSON.stringify(rec.result?.body ?? null, null, 2));
      if (!hold.grow(hold.bytes + bytes.length)) return busy(res);
      size = bytes.length;
    }
    const inline = SHOWN.test(type) && req.query.download === undefined;
    headers(res).set("Content-Type", SHOWN.test(type) || !media ? type : "application/octet-stream").set("Accept-Ranges", "bytes")
      .set("Content-Disposition", `${inline ? "inline" : "attachment"}; filename="${rec.slug.replace(/[^a-z0-9-]/gi, "")}.${EXT[type] || (/^[a-z]+\/([a-z0-9]{2,5})$/.exec(type) || [])[1] || "bin"}"`);
    if (isAi(rec)) res.set(AI_GENERATED_HEADER, "true");
    const range = req.headers.range ? req.range(size) : undefined;
    if (range === -1) return res.status(416).set("Content-Range", `bytes */${size}`).end();
    let from = 0, to = size - 1;
    if (Array.isArray(range) && range.type === "bytes" && range.length === 1) {
      ({ start: from, end: to } = range[0]);
      res.status(206).set("Content-Range", `bytes ${from}-${to}/${size}`);
    }
    res.set("Content-Length", String(Math.max(0, to - from + 1)));
    if (size === 0 || req.method === "HEAD") return res.end();
    // A player closes a range as it seeks, so only a cut for pace marks the caller slow.
    const pace = hold.pace({}, { markOnClose: false });
    return bytes ? sendBytesSpan(res, bytes, from, to, pace) : sendBase64Span(res, media.b64, from, to, pace);
  });

  function mount(app) {
    app.get(`${CREDITS_JOB_PATH}/:id`, pageHandler);
    app.get(`${CREDITS_JOB_PATH}/:id/file`, fileHandler);
  }
  /** The operator's early removal: the page and its file then answer 410. */
  async function remove(id) {
    const rec = await read(id, { meta: true });
    return rec ? store().remove(id) : null;
  }
  return {
    start, startedText, taskOf, urlOf, mount, remove, cancel: (id) => store().cancel(id),
    // What a connector read of a credits task reserves before it reads it (src/job-read-budget.js).
    resultBytesHint: (id) => storeHintOf(store(), id),
    resultSizeOf: (id) => storeSizeOf(store(), id),
    // A credits task's state without its result (the connector's tasks/cancel).
    metaOf: (id) => read(id, { meta: true }),
    get largestResultBytes() { return provisionalBytesOf(store()); },
  };
}

// A text answer: a report's own prose with its sources, else the fields as they are.
const cellsOf = (row) => row.trim().replace(/^\||\|$/g, "").split("|").map((c) => esc(c.trim().replace(/\*\*/g, "")));
function tableHtml(rows) {
  const [head, , ...body] = rows;
  return `<div class="cj-table"><table><thead><tr>${cellsOf(head).map((c) => `<th>${c}</th>`).join("")}</tr></thead><tbody>${body.map((r) => `<tr>${cellsOf(r).map((c) => `<td>${c}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`;
}
function textHtml(body) {
  const text = ["report", "dossier", "article", "markdown", "text", "answer"].map((k) => body?.[k]).find((v) => typeof v === "string" && v.trim());
  if (!text) return `<pre class="cj-json">${esc(JSON.stringify(body ?? null, null, 2).slice(0, 200_000))}</pre>`;
  const sources = Array.isArray(body.sources) ? body.sources.map((s) => ({ ...s, number: s?.n ?? s?.number })) : [];
  // Markdown tables apart; every run of other text through the shared renderer.
  const parts = [];
  for (const b of text.replace(/\r\n?/g, "\n").split(/\n{2,}/)) {
    const rows = b.trim().split("\n");
    const table = rows.length > 2 && rows.every((l) => l.trim().startsWith("|")) && /^[\s|:-]+$/.test(rows[1]);
    if (table) parts.push(tableHtml(rows));
    else if (Array.isArray(parts.at(-1))) parts.at(-1).push(b);
    else parts.push([b]);
  }
  const list = sources.filter((s) => Number.isInteger(s.number)).map((s) => {
    const url = /^https?:\/\//i.test(String(s.url || "")) ? String(s.url) : null, name = esc(String(s.title || s.url || "Source").slice(0, 300));
    return `<li id="source-${s.number}">[${s.number}] ${url ? `<a href="${esc(url)}" rel="nofollow noopener noreferrer">${name}</a>` : name}</li>`;
  }).join("");
  return `<div class="cj-text">${parts.map((p) => (Array.isArray(p) ? renderAnswerHtml(p.join("\n\n"), sources) : p)).join("\n")}${list ? `<h2>Sources</h2><ol class="cj-src">${list}</ol>` : ""}</div>`;
}
