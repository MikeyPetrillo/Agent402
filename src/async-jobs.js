// Submit now, collect later, for the slow paid routes (reports, media,
// decide-execute): the HTTP twin of the connector's MCP tasks (src/mcp-tasks.js).
//
// WHY: a report runs one to four minutes, and many agent HTTP clients give up
// at about 30 seconds. A client that hangs up loses the answer, and once its
// hang-up allowance is spent the call is charged and has to be refunded. With
//   Prefer: respond-async
// on a PAID call to a slow route, the buyer gets 202 and a job link at once and
// collects the answer from GET /api/jobs/:id when it is ready.
//
// PAYMENT (unchanged, and the reason this is a loopback): the 202 is answered
// by this middleware, which is mounted BEFORE every payment gate, so it never
// reaches a paywall and nothing settles on it. The real call is then replayed
// to this same server over 127.0.0.1 carrying the buyer's own payment headers,
// and THAT request goes through the normal chain: verify, run the handler,
// settle only on a final 200. So:
//   - a run that fails answers non-200 on the loopback: settlement is cancelled,
//     the buyer is not charged, and the job says so;
//   - a refused payment answers 402 on the loopback: the job carries that 402;
//   - a process restart kills the loopback before any 200: not charged, and the
//     boot sweep marks the job failed;
//   - the charged-but-undelivered cases (a settled 200 whose result cannot be
//     stored, or whose body cannot be read after its headers arrived) record a
//     debt on the refund ledger (onChargedFailure, the MCP tasks' booking),
//     only on the receipt's positive proof of charge. A loopback that ends
//     before any answer is a disconnect the hang-up hook books or forgives.
// The loopback is our own client and never hangs up early (its deadline is past
// the longest run budget), so the hang-up rules never apply to it.
//
// The job id is a bearer capability (48 hex chars, short TTL), as on /mcp.
//
// PROGRESS (src/job-progress.js): the job is `queued` until the paid handler
// starts (the payment gate has passed), then `running` with a stage, a 0-1
// progress and an ETA. Handlers that know their steps report them through a
// sink registered for this job and keyed on the loopback request; any other
// route reports elapsed time against its typical run, labeled estimated.
// GET /api/jobs/:id sets Retry-After on every state that is not final.
import { randomBytes } from "node:crypto";
import { secretEqual } from "./secret-equal.js";
import { SETTLE_FIRST_SENTENCE } from "./settle-first-copy.js";
import { carriesPaymentAttempt } from "./payment-attempt.js";
import { limiterKey } from "./rate-limit.js";
import { provenCallerKeysOf } from "./dispatch-caller.js";
import { NOT_CHARGED } from "./not-charged.js";
import { PUSH_FAILURE_NOTE, PUSH_UNCLAIMED_OWED_NOTE, PUSH_UNCLAIMED_NOTE } from "./push-refusal-body.js";
import { SETTLED_FIRST_CHANGE_NOTE, SETTLED_FIRST_FAILURE_NOTE } from "./settle-first-body.js";
import { JOB_PUSH_EXCEPTION } from "./tempo-push-debts.js";
import { PROGRESS_HEADER, registerProgressSink, throttledProgressWriter, progressView } from "./job-progress.js";
import { newRunKey } from "./mcp-tasks.js";
import { viaPlaceHeaders } from "./provider-regions.js";
import { jobNotices as defaultJobNotices, NOTIFY_HEADER, NOTIFY_EMAIL_HEADER, NOTIFY_EMAIL_FIELD } from "./job-notify.js";
import { loopbackFetch } from "./loopback-dispatcher.js";
import { isTextualContentType } from "./answer-content-type.js";
import { remapAppliesTo, presentedFailure } from "./cdn-status-remap.js";
import { jobResultTicket, JOB_RESULT_BUSY_RETRY_SECONDS } from "./job-result-ceiling.js";
import { jobReadBudget, readHold, resultBytesOf, sendJson, sendReadBusy, storeSizeOf, provisionalBytesOf, JOB_READ_BUSY_RETRY_SECONDS } from "./job-read-budget.js";

/** What a failed run's job says about the charge. The loopback answer is the
 *  source, read at the top level and under `details` (the Tempo gate's
 *  problem documents nest their payment fields there, src/mpp-tempo.js):
 *   - a body the push gate rewrote (src/push-refusal-body.js) says the
 *     transfer was claimed and is owed;
 *   - a refusal that booked an unclaimed transfer (`refundOwed`) says it is
 *     owed and how it is repaid;
 *   - a refusal about a transfer that was sent and neither claimed nor booked
 *     (`transferClaimed` false or null with no `charged: false` beside it, or
 *     the gate's own `payment` sentence) points at the answer;
 *   - any other failed run was not settled.
 *  Exported for tests. */
export function failedRunSummary(status, body) {
  const obj = (v) => !!v && typeof v === "object" && !Array.isArray(v);
  const levels = obj(body) ? [body, ...(obj(body.details) ? [body.details] : [])] : [];
  const head = status === 402 ? "The payment was not accepted, so the call did not run." : `The call ended with HTTP ${status}.`;
  // A payment settled before the run (src/settle-first-body.js): the body
  // says the charge is owed back, in its own words.
  if (obj(body) && (body.payment === SETTLED_FIRST_FAILURE_NOTE || body.payment === SETTLED_FIRST_CHANGE_NOTE)) return `The call ended with HTTP ${status}. ${body.payment} The answer is in error.body.`;
  if (levels.some((l) => l.transferClaimed === true || l.charged === true)) return `The call ended with HTTP ${status}. ${PUSH_FAILURE_NOTE} The answer is in error.body.`;
  if (levels.some((l) => l.refundOwed === true)) return `${head} ${PUSH_UNCLAIMED_OWED_NOTE} The answer is in error.body.`;
  const gateNote = obj(body) && typeof body.payment === "string" && /\btransfer\b/i.test(body.payment) ? body.payment.slice(0, 600) : "";
  if (gateNote) return `${head} ${gateNote}`;
  if (levels.some((l) => (l.transferClaimed === false || l.transferClaimed === null) && l.charged !== false)) return `${head} ${PUSH_UNCLAIMED_NOTE}`;
  return status === 402
    ? `${head} ${NOT_CHARGED} The 402 is in error.body.`
    : `${head} ${NOT_CHARGED}`;
}

export const LOOPBACK_HEADER = "x-agent402-async-loopback";
// The job run's key (src/mcp-tasks.js newRunKey), sent beside the loopback
// token and read only with it: the route books it on the sale it makes for
// the replay (src/sale-path.js saleRunKeyOf), so a job a restart cut off is
// read against its own sale and never another call's.
export const RUN_HEADER = "x-agent402-async-run";
const RUN_RE = /^[0-9a-f]{32}$/;
const PREFER_ASYNC = /(^|[\s,;])respond-async(?=$|[\s,;=])/i;
/** RFC 7240: the client asks for an asynchronous answer. */
export const wantsAsync = (req) => PREFER_ASYNC.test(String(req?.headers?.prefer || ""));

// Request headers the paid call needs, and nothing else.
// user-agent: the replay keeps the buyer's client token, so the sale books the
// path the call arrived on (src/sale-path.js), not the loopback's own.
const FORWARD = ["content-type", "accept", "payment-signature", "x-payment", "payment-identifier", "authorization", "idempotency-key", "x-pow-solution", "x-heartbeat-token", "user-agent"];
// Response headers worth keeping with the result (the receipts, the balance).
// agent402-receipt: the signed receipt over the run's answer (a JSON result is
// that answer parsed, so JSON.stringify(result.body) recomputes its digest).
// x-charged-usd: the amount an upto run named below its quote (src/actual-charge.js),
// so a debt for a lost answer books what was settled, not the ceiling signed.
const KEEP = ["payment-response", "payment-receipt", "agent402-receipt", "x-credits-balance", "x-idempotent-replay", "x-metered-usd", "x-charged-usd", "x-cache"];

function decodeReceipt(b64) {
  if (!b64) return null;
  try { return JSON.parse(Buffer.from(String(b64), "base64").toString("utf8")); } catch { return null; }
}
const sameToken = (a, b) => {
  const x = String(a || ""), y = String(b || "");
  return x.length > 0 && secretEqual(x, y);
};

// The loopback tokens of this process's job runners, so a middleware mounted
// before the runner (src/trust-proxy.js) can tell a genuine replay from a
// client that copied the header name.
const liveLoopbackTokens = new Set();
/** True when `value` is the loopback token of a job runner in this process. */
export function isAsyncLoopbackToken(value) {
  for (const t of liveLoopbackTokens) if (sameToken(value, t)) return true;
  return false;
}

/** What GET /api/jobs/:id returns: no owner, pid or boot id.
 *  `status` keeps its original values (working | completed | failed), so a
 *  poller written for them still finishes; `state` is the lifecycle
 *  (queued | running | succeeded | failed) with the progress fields. `profile` is the route's
 *  async profile (src/slow-routes.js) with its estimate basis, or null. */
export function publicJob(rec, { basePath = "/api/jobs", profile = null, now = Date.now() } = {}) {
  const expiresAt = rec.ttlMs != null ? new Date((rec.createdAtMs || 0) + rec.ttlMs).toISOString() : null;
  const pollSeconds = Math.max(1, Math.round((rec.pollIntervalMs || 5000) / 1000));
  const { retryAfterSeconds, ...progress } = progressView(rec, {
    now, pollSeconds,
    basisSeconds: profile?.basisSeconds ?? null, expectedSeconds: profile?.expectedSeconds ?? null, maxSeconds: profile?.maxSeconds ?? null,
  });
  const final = progress.state === "succeeded" || progress.state === "failed";
  return {
    jobId: rec.taskId, status: rec.status, ...progress, slug: rec.slug,
    ...(rec.statusMessage ? { message: rec.statusMessage } : {}),
    createdAt: rec.createdAt, updatedAt: rec.lastUpdatedAt, expiresAt,
    statusUrl: `${basePath}/${rec.taskId}`,
    ...(!final ? { pollIntervalSeconds: retryAfterSeconds } : {}),
    ...(rec.status === "completed" ? { result: rec.result } : {}),
    ...(final && rec.status !== "completed" ? { error: rec.error } : {}),
    // A paid result the store could not keep (src/mcp-tasks.js markUnretained):
    // charged, owed back, and where the refund is followed.
    ...(final && rec.status === "failed" && rec.payment && typeof rec.payment === "object" ? rec.payment : {}),
  };
}

// What a catalog def lists ("$0.005"), the price a job books without a quote.
const listPriceUsd = (def) => Number(String(def?.price ?? "").replace(/[^0-9.]/g, "")) || 0;

/**
 * @param {object} o
 * @param {number} o.port            this server's port (the loopback target)
 * @param {(req) => object|null} o.asyncRouteOf  the catalog def when this POST may run async
 * @param {object} o.store           createTaskStore() instance for these jobs
 * @param {(def, req) => number} [o.quoteOf]  the USD the gate will hold for this
 *   request (a per-request quote, else the list price), read when the job is
 *   made, so the booked debt is the price the buyer paid, not the catalog's.
 * @param {(o) => number} [o.paidOf]  the USD that quote came to on the chain
 *   the receipt names (premium, floor) or that the meter settled.
 * @param {(req) => Promise<string|null>} [o.accountEmailOf]  the email on the
 *   card-credits balance whose key this request presents, or null: the only
 *   address a job-done email may go to (src/job-notify.js).
 */
/** Jobs one client address may have running at once (the default below). */
export const ASYNC_JOBS_PER_CLIENT = 4;
export function createAsyncJobs({ port, host = "127.0.0.1", asyncRouteOf, store, fetchImpl = loopbackFetch, maxPerIp = ASYNC_JOBS_PER_CLIENT, basePath = "/api/jobs", log = console.log, onChargedFailure = null, profileOfSlug = () => null, pushException = (req, message) => message, readBudget = jobReadBudget, readPace = {},
  quoteOf = listPriceUsd, paidOf = ({ basePriceUsd, meteredUsd }) => (Number(meteredUsd) > 0 ? Number(meteredUsd) : basePriceUsd), notices = null, accountEmailOf = async () => null }) {
  if (!port || !store || typeof asyncRouteOf !== "function") throw new Error("createAsyncJobs: port, store and asyncRouteOf are required");
  const loopbackToken = randomBytes(24).toString("hex");
  liveLoopbackTokens.add(loopbackToken);
  const perIp = new Map();
  const dec = (ip) => { const n = (perIp.get(ip) || 1) - 1; if (n <= 0) perIp.delete(ip); else perIp.set(ip, n); };

  // The store's durable methods resolve at once on the file backend and after
  // the row is stored on the state database; the handlers await either way.
  async function middleware(req, res, next) {
    // Our own replay: pass it through to the normal paid chain. A forged marker
    // is stripped and the request is served as an ordinary synchronous call.
    const run = req.headers[RUN_HEADER];
    if (run !== undefined) delete req.headers[RUN_HEADER];
    if (req.headers[LOOPBACK_HEADER] !== undefined) {
      const genuine = sameToken(req.headers[LOOPBACK_HEADER], loopbackToken);
      delete req.headers[LOOPBACK_HEADER];
      if (genuine) {
        req.asyncJobLoopback = true;
        if (typeof run === "string" && RUN_RE.test(run.trim())) req.asyncRunKey = run.trim();
      }
      return next();
    }
    if (req.method !== "POST" || !wantsAsync(req)) return next();
    const def = asyncRouteOf(req);
    if (!def) return next();
    // The replay is sent to this host at the request's own target, so only an
    // origin-form target (a path, "/x?q") becomes a job. An absolute-form one
    // ("POST http://host/x") matches a route by its path but cannot be
    // replayed, so it is refused here rather than held as a job that fails.
    const target = String(req.originalUrl || "");
    if (!target.startsWith("/") || target.startsWith("//")) {
      return res.status(400).json({ error: "request_target_not_origin_form", hint: pushException(req, `Send the request target as a path (POST /route), not as an absolute URL. ${NOT_CHARGED}`) });
    }
    // The replay sends the parsed JSON body; any other body (a multipart
    // upload) is served synchronously rather than replayed without its bytes.
    const ct = String(req.headers["content-type"] || "");
    if (ct && !/^application\/(?:[\w.+-]*\+)?json\b/i.test(ct)) return next();
    // Unpaid: the ordinary 402 (the route's description names this mode).
    // Async is for a call that is ready to pay, so a job is never created for
    // a request that could not settle anything.
    if (!carriesPaymentAttempt(req)) return next();
    if (store.atCapacity()) return res.status(503).set("Retry-After", "30").json({ error: "async_capacity", hint: pushException(req, `Too many jobs are running right now. Retry in a minute, or send the call with Prefer: wait=<seconds> (the route's maxSeconds) instead of Prefer: respond-async to wait for the answer on this connection. ${NOT_CHARGED}`) });
    // Per client address as limiterKey reads it (an IPv6 /64 is one client).
    const ip = limiterKey(String(req.ip || ""));
    if ((perIp.get(ip) || 0) >= maxPerIp) return res.status(429).set("Retry-After", "30").json({ error: "async_jobs_per_client", hint: pushException(req, `At most ${maxPerIp} jobs may run at once per client. Collect a finished one first. ${NOT_CHARGED}`) });

    // A job-done notice (src/job-notify.js): the URL is checked before the
    // job is made, so a refused one refuses the call before anything runs.
    const notifyRaw = req.headers[NOTIFY_HEADER];
    let notifyTarget = null;
    if (notifyRaw !== undefined) {
      try { notifyTarget = await (notices || defaultJobNotices()).validate(String(notifyRaw), "X-Agent402-Notify-Url header"); }
      catch (e) { return res.status(e.statusCode || 400).set("Cache-Control", "no-store").json({ error: "notify_url_refused", hint: pushException(req, `${e.message} ${NOT_CHARGED}`) }); }
    }
    // An email notice: the body field (taken out before the tool sees its
    // input) or the header. It goes only to the proven address: the email on
    // the credits balance whose key pays this call (accountEmailOf, read only
    // when an email is asked for); never echoed.
    const bodyObj = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : null;
    const emailRaw = bodyObj && Object.hasOwn(bodyObj, NOTIFY_EMAIL_FIELD) ? bodyObj[NOTIFY_EMAIL_FIELD] : req.headers[NOTIFY_EMAIL_HEADER];
    let notifyEmail = null;
    if (emailRaw !== undefined) {
      let accountEmail = null;
      try { accountEmail = await accountEmailOf(req); } catch { accountEmail = null; }
      try { notifyEmail = (notices || defaultJobNotices()).validateEmail(emailRaw, bodyObj && Object.hasOwn(bodyObj, NOTIFY_EMAIL_FIELD) ? NOTIFY_EMAIL_FIELD : "X-Agent402-Notify-Email header", { accountEmail }); }
      catch (e) { return res.status(e.statusCode || 400).set("Cache-Control", "no-store").json({ error: "notify_email_refused", hint: pushException(req, `${e.message} ${NOT_CHARGED}`) }); }
    }
    // The memory a large answer (a video, an image) may take is checked
    // before the job is made (src/job-result-ceiling.js); spent, the call is
    // refused here, before any payment is read. It is reserved only once the
    // paid route is about to run its handler (its payment verified), checked
    // again then, so a request whose payment is refused reserves nothing and
    // runs verified together never pass the budget.
    const resultTicket = jobResultTicket(def.slug, { ...(req.query || {}), ...(bodyObj || {}) });
    const releaseResult = () => resultTicket?.release();
    if (!resultTicket) return res.status(503).set({ "Retry-After": String(JOB_RESULT_BUSY_RETRY_SECONDS), "Cache-Control": "no-store" }).json({ error: "async_busy", retryAfterSeconds: JOB_RESULT_BUSY_RETRY_SECONDS, hint: pushException(req, `Too many large results are being prepared right now. Retry after ${JOB_RESULT_BUSY_RETRY_SECONDS} seconds. ${NOT_CHARGED}`) });
    const ctl = new AbortController();
    let rec = null;
    // The run's key rides on the record (never on the wire) and on the
    // replay, so a job orphaned by a restart is worded from its own sale
    // (src/mcp-tasks.js).
    const runKey = newRunKey();
    try { rec = await store.create({ slug: def.slug, controller: ctl, runKey, caller: ip }); } catch { rec = null; }
    if (!rec) releaseResult();
    if (!rec) return res.status(503).json({ error: "async_unavailable", hint: pushException(req, `A job could not be recorded. Send the call with Prefer: wait=<seconds> (the route's maxSeconds) instead of Prefer: respond-async to wait on this connection. ${NOT_CHARGED}`) });
    perIp.set(ip, (perIp.get(ip) || 0) + 1);
    const notify = notifyTarget ? (notices || defaultJobNotices()).register(rec.taskId, notifyTarget, { kind: "job", statusUrl: `${basePath}/${rec.taskId}`, ttlMs: store.TTL_MS }) : null;
    const notifyMail = notifyEmail ? await (notices || defaultJobNotices()).registerEmail(rec.taskId, notifyEmail, { kind: "job", statusUrl: `${basePath}/${rec.taskId}`, ttlMs: store.TTL_MS, client: ip }) : null;
    notifyEmail = null;

    const headers = {};
    for (const h of FORWARD) if (req.headers[h] !== undefined) headers[h] = String(req.headers[h]);
    headers["content-type"] = "application/json";
    headers["x-forwarded-for"] = ip || "127.0.0.1";
    headers[LOOPBACK_HEADER] = loopbackToken;
    headers[RUN_HEADER] = runKey;
    Object.assign(headers, viaPlaceHeaders()); // the caller's place, read beside the token above
    // The handler's progress reaches this job's record through a sink keyed
    // on the loopback (src/job-progress.js); writes are throttled and never
    // reopen a terminal record.
    const progressWriter = throttledProgressWriter((patch) => store.update?.(rec.taskId, patch));
    // The handler's start (the gate verified the payment or the proof of
    // work) admits the job's notices (src/job-notify.js): a job whose replay
    // the gate refuses sends none.
    const admitNotices = () => { if (notify || notifyMail) { try { (notices || defaultJobNotices()).admit(rec.taskId); } catch { /* notices never fail a run */ } } };
    // The route asks the ticket before its handler runs (admitJobRunStart):
    // spent by runs already started, the run is refused 503 there, uncharged.
    const progressSink = registerProgressSink((patch) => { if (patch?.phase === "running") { resultTicket.start(); admitNotices(); } return progressWriter(patch); }, { admit: () => resultTicket.start() });
    headers[PROGRESS_HEADER] = progressSink.key;
    const { [NOTIFY_EMAIL_FIELD]: _notifyEmail, ...toolInput } = bodyObj || {};
    const body = JSON.stringify(bodyObj ? toolInput : (req.body ?? {}));
    // `port` may be a function: the bound port, read once the server listens
    // (a boot on PORT=0 binds another).
    const url = `http://${host}:${typeof port === "function" ? port() : port}${req.originalUrl}`;
    // The price this request is gated at, read now: the replay is priced the
    // same way, and a debt for a lost answer books what was paid.
    let quotedUsd;
    try { quotedUsd = Number(quoteOf(def, req)) || 0; } catch { quotedUsd = listPriceUsd(def); }
    const paidUsd = (receipt, meteredUsd) => { try { return paidOf({ basePriceUsd: quotedUsd, receipt, meteredUsd, req }); } catch { return quotedUsd; } };

    // A job created through the CDN records a failed run as a synchronous
    // call through it reads (src/cdn-status-remap.js): a 502 or 504 is 503
    // with originalStatus. Only the record changes: the charge booking below
    // reads the run's own status.
    const present = remapAppliesTo(req) ? presentedFailure : (part) => part;
    (async () => {
      let r = null;
      // Progress stops before the terminal write, so a late update is never
      // queued behind it (and the store refuses one that is).
      const endProgress = () => { progressWriter.cancel(); progressSink.release(); };
      try {
        r = await fetchImpl(url, { method: "POST", headers, body, redirect: "manual", signal: AbortSignal.any([ctl.signal, AbortSignal.timeout(store.RUN_TIMEOUT_MS)]) });
        const ct = r.headers.get("content-type") || "";
        let payload;
        if (/json/i.test(ct)) { const t = await r.text(); try { payload = JSON.parse(t); } catch { payload = { text: t }; } }
        // Any answer that is not text (a zip or a PDF as well as media) is kept
        // as base64: read as text it would be garbled (isTextualContentType).
        else if (!isTextualContentType(ct)) payload = { contentType: ct.split(";")[0], encoding: "base64", data: Buffer.from(await r.arrayBuffer()).toString("base64") };
        else payload = { text: await r.text() };
        const kept = {};
        for (const h of KEEP) { const v = r.headers.get(h); if (v) kept[h] = v; }
        endProgress();
        if (r.status === 200) {
          admitNotices();
          const receipt = decodeReceipt(kept["payment-response"]);
          await store.complete(rec.taskId, { httpStatus: 200, headers: kept, body: payload }, { receipt, priceUsd: paidUsd(receipt, kept["x-metered-usd"] ?? kept["x-charged-usd"]) });
        } else {
          const part = present({ httpStatus: r.status, body: payload, ...(Object.keys(kept).length ? { headers: kept } : {}) });
          await store.fail(rec.taskId, part, failedRunSummary(part.httpStatus, part.body));
        }
      } catch (e) {
        endProgress();
        const aborted = e?.name === "AbortError" || e?.name === "TimeoutError";
        // A 200 whose headers arrived has settled (settlement comes before
        // the answer is written); its body was then lost. Book it here, on
        // the receipt's proof, and say only what was done.
        let booked = false;
        if (r && r.status === 200) {
          const receipt = decodeReceipt(r.headers.get("payment-response"));
          if (receipt && receipt.success === true && typeof onChargedFailure === "function") {
            try { booked = (await onChargedFailure({ slug: def.slug, receipt, priceUsd: paidUsd(receipt, r.headers.get("x-metered-usd") ?? r.headers.get("x-charged-usd")) })) !== false; } catch { booked = false; }
          }
        }
        const message = !r || r.status !== 200
          ? "The call did not finish. If it had already been paid and settled, the charge is recorded as owed in our refund ledger and repaid; otherwise nothing was charged."
          : booked
            ? "The call was paid and settled, but its answer could not be read. The charge is recorded as owed in our refund ledger and repaid."
            : "The call answered, but its answer could not be read. Quote this job id when asking about the charge.";
        await store.fail(rec.taskId, present({ httpStatus: 504, message: aborted ? "The run did not finish in time." : "The run could not be completed." }), message);
        log(`[async-jobs] ${def.slug} job ended without an answer (${aborted ? "timeout" : "error"}${r ? `, loopback ${r.status}` : ""}${booked ? ", recorded as owed" : ""})`);
      } finally { endProgress(); dec(ip); releaseResult(); }
    })();

    const statusUrl = `${basePath}/${rec.taskId}`;
    const doc = publicJob(rec, { basePath, profile: profileOfSlug(def.slug) });
    // The notice the caller asked for (never the address itself).
    if (notify || notifyMail) doc.notify = { ...(notify || {}), ...(notifyMail || {}) };
    res.status(202).set({ Location: statusUrl, "Preference-Applied": "respond-async", "Retry-After": String(doc.pollIntervalSeconds || Math.max(1, Math.round(store.POLL_MS / 1000))), "Cache-Control": "no-store" })
      .json({ ...doc, message: `Running ${def.slug}. Poll ${statusUrl} (free), waiting Retry-After seconds between polls, until status is completed or failed (state shows queued, running, succeeded or failed). Payment settles only when the result is ready${JOB_PUSH_EXCEPTION}; on x402 a failed run is not charged. ${SETTLE_FIRST_SENTENCE}`.trim() });
  }

  /** GET /api/jobs/:id - free. A large result is read under the process's
   *  read budget (src/job-read-budget.js), held before the record is read:
   *  its size when the store knows it or reads it without the result, else a
   *  provisional hold of the largest record, set to the record's own size
   *  once it is read; a read that finds
   *  the budget spent answers 503 with Retry-After, and the result stays for
   *  the next poll. The answer is written in slices. */
  async function statusHandler(req, res) {
    const id = String(req.params.id || "");
    const valid = /^[0-9a-f]{48}$/.test(id);
    // Every poll of this job shares one hold and one read of its record; the
    // keys the request proves (its address: no paywall verified a payment
    // header here) bound its share of the budget (src/job-read-budget.js).
    const hold = readHold(readBudget, { id: valid ? `job:${id}` : null, who: provenCallerKeysOf(req) });
    const busy = () => sendReadBusy(res, { error: "job_read_busy", retryAfterSeconds: JOB_READ_BUSY_RETRY_SECONDS, hint: `Many large results are being read right now. Retry after ${JOB_READ_BUSY_RETRY_SECONDS} seconds; the result is kept until the job link expires.` });
    try {
      let rec = null;
      try {
        if (valid) {
          const read = await hold.read({ sizeOf: () => storeSizeOf(store, id), provisionalBytes: provisionalBytesOf(store), load: () => store.get(id), loadState: typeof store.getMeta === "function" ? () => store.getMeta(id) : null });
          if (read.busy) return busy();
          rec = read.value;
        }
      } catch (e) {
        if (e?.loadTimedOut) return busy();
        return res.status(503).set({ "Cache-Control": "no-store", "Retry-After": String(JOB_READ_BUSY_RETRY_SECONDS) }).json({ error: "job_store_unavailable", hint: "The job store could not be read. Retry shortly." });
      }
      res.set("Cache-Control", "no-store");
      const done = rec && rec !== "expired" && rec.status === "completed";
      if (!hold.fit(done ? resultBytesOf(rec) : 0, done ? rec : undefined)) return busy();
      if (!rec) return res.status(404).json({ error: "job_not_found", hint: "Unknown job id. Job links are valid for one hour." });
      if (rec === "expired") return res.status(410).json({ error: "job_expired", hint: "This job link has expired. Job links are valid for one hour." });
      const doc = publicJob(rec, { basePath, profile: profileOfSlug(rec.slug) });
      // A finished answer handed over: a full store may let it go first.
      if (done) { try { store.noteRead?.(id); } catch { /* advisory */ } }
      if (doc.pollIntervalSeconds) res.set("Retry-After", String(doc.pollIntervalSeconds));
      return await sendJson(res, doc, hold.pace(readPace));
    } finally { hold.release(); }
  }

  return { middleware, statusHandler, loopbackToken, activeFor: (ip) => perIp.get(limiterKey(String(ip ?? ""))) || 0 };
}
