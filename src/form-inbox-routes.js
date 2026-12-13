// The free routes of form inboxes (src/form-inbox.js), mounted by server.js
// on the app itself, before CORS and every payment gate:
//   POST /forms/:id                         a site's form posts here (urlencoded or JSON)
//   OPTIONS /forms/:id                      the preflight of a fetch() post, per allowed origin
//   GET  /api/form-inbox/:id                the owner's view of the inbox     (Bearer <readKey>)
//   GET  /api/form-inbox/:id/submissions    a page of submissions, JSON or CSV (Bearer <readKey>)
//   POST /api/form-inbox/:id/submissions/:sid/delete                           (Bearer <readKey>)
//   POST /api/form-inbox/:id/delete         the whole inbox                   (Bearer <readKey>)
//   GET  /__operator/form-inbox.json        counts; ?id= one inbox and a page of it (a legal request)
//   POST /__operator/form-inbox/takedown    { id, on, note }: no posts, no owner reads
//   POST /__operator/form-inbox/hold        { id, on, note }: a records hold, every deletion suspended
//   POST /__operator/form-inbox/delete-submission  { id, sid }: a visitor's request through us
// Posts are taken only while FORM_INBOX is on; owner reads, exports and
// deletes while it is on or closing; unset, every route answers 503.
// POST and OPTIONS /forms/:id meet a per-address limiter (`postLimiter`,
// "form-inbox-post") before anything is read, and read the inbox once per
// request (lookup(), which answers a well-formed id with no inbox from a
// short memory, MISS_CACHE_MS), shared by the CORS headers and the post.
import { formInboxes, FORM_INBOX_SLUG, MAX_POST_BYTES, PAGE_DEFAULT, removedNote } from "./form-inbox.js";
import { formInboxEnabled, formInboxDataServed } from "./form-inbox-switch.js";

const NOT_OFFERED = { ok: false, error: "not-offered", slug: FORM_INBOX_SLUG, message: "This tool is not currently offered on this server." };
const bearerOf = (req) => { const m = /^Bearer\s+(\S+)\s*$/.exec(String(req.headers?.authorization || "")); return m ? m[1] : ""; };
const wantsJson = (req) => /json/i.test(String(req.headers["content-type"] || "")) || /json/i.test(String(req.headers.accept || "")) && !/html/i.test(String(req.headers.accept || ""));

function sendError(res, e, { json = true } = {}) {
  const status = Number.isInteger(e?.statusCode) && e.statusCode >= 400 && e.statusCode < 600 ? e.statusCode : 500;
  if (e?.retryAfterSeconds) res.set("Retry-After", String(e.retryAfterSeconds));
  if (!res.get("Cache-Control")) res.set("Cache-Control", "no-store");
  const message = status === 500 ? "The form inbox could not answer; try again shortly." : String(e?.message || "refused");
  if (!json) return res.status(status).type("text/plain; charset=utf-8").send(`${message}\n`);
  return res.status(status).json({ ok: false, error: e?.error || (status === 404 ? "not_found" : status === 429 ? "rate_limited" : "refused"), message, ...(e?.field ? { field: e.field } : {}), ...(e?.refusedField ? { field: e.refusedField } : {}) });
}

export function mountFormInboxRoutes(app, { express, clientIp, operatorAuthed, operatorNotFound, limiter, postLimiter, env = process.env, service = formInboxes } = {}) {
  const parseForm = express.urlencoded({ extended: false, limit: MAX_POST_BYTES, parameterLimit: 100 });
  const parseJson = express.json({ limit: MAX_POST_BYTES });
  const parseOp = express.json({ limit: "4kb" });
  const ipOf = (req) => (typeof clientIp === "function" ? clientIp(req) : req.ip) || "";
  const limitedBy = (lim) => (req, res) => {
    const rl = lim ? lim.check(ipOf(req)) : { limited: false };
    if (!rl.limited) return false;
    res.set("Retry-After", String(rl.retryAfterSeconds || 60));
    res.set("Cache-Control", "no-store");
    res.status(429).json({ ok: false, error: "rate_limited", message: "Too many requests from this address; retry after Retry-After." });
    return true;
  };
  const limited = limitedBy(limiter);
  const postLimited = limitedBy(postLimiter);

  // ---- a site's form ----
  const lookup = async (req) => { try { return await service().lookup(String(req.params.id)); } catch { return null; } };
  const corsFor = (req, res, rec) => {
    const origin = String(req.headers.origin || "");
    res.vary("Origin");
    if (!origin) return;
    if (rec && !rec.pending && rec.allowedOrigins.includes(origin)) {
      res.set("Access-Control-Allow-Origin", origin);
      res.set("Access-Control-Allow-Methods", "POST, OPTIONS");
      res.set("Access-Control-Allow-Headers", "Content-Type");
      res.set("Access-Control-Max-Age", "600");
    }
  };
  app.options("/forms/:id", async (req, res) => {
    if (!formInboxEnabled(env)) return res.status(503).json(NOT_OFFERED);
    if (postLimited(req, res)) return;
    corsFor(req, res, req.headers.origin ? await lookup(req) : null);
    return res.status(204).end();
  });
  app.post("/forms/:id", (req, res, next) => {
    if (!formInboxEnabled(env)) return res.status(503).set("Cache-Control", "no-store").json(NOT_OFFERED);
    if (postLimited(req, res)) return;
    const type = String(req.headers["content-type"] || "").toLowerCase();
    if (type.startsWith("multipart/")) return res.status(415).type("text/plain; charset=utf-8").send("This form takes text fields only: send it as application/x-www-form-urlencoded (the default) or JSON, with no file inputs.\n");
    return (type.includes("json") ? parseJson : parseForm)(req, res, next);
  }, async (req, res) => {
    const json = wantsJson(req);
    const rec = await lookup(req);
    corsFor(req, res, rec);
    res.set("Cache-Control", "no-store");
    try {
      const out = await service().post(String(req.params.id), { origin: String(req.headers.origin || ""), ip: ipOf(req), body: req.body, rec });
      // A post with something masked is delivered; its confirmation names
      // what was removed in one line, and a redirect to the owner's page
      // carries the kinds in REMOVED_PARAM (post() adds it) for that page to show.
      const note = out.masked ? removedNote(out.removed || []) : "";
      if (!json && out.redirect) return res.redirect(303, out.redirect);
      if (json) return res.status(200).json(out.masked ? { ok: true, masked: true, removed: out.removed, note } : { ok: true });
      return res.status(200).type("text/plain; charset=utf-8").send(`Thanks, your message was sent.\n${note ? `${note}\n` : ""}`);
    } catch (e) {
      return sendError(res, e, { json });
    }
  });

  // ---- the owner ----
  const owner = (fn) => async (req, res) => {
    res.set("Cache-Control", "private, no-store");
    if (!formInboxDataServed(env)) return res.status(503).json(NOT_OFFERED);
    if (limited(req, res)) return;
    try { return await fn(req, res, bearerOf(req)); } catch (e) { return sendError(res, e); }
  };
  app.get("/api/form-inbox/:id", owner(async (req, res, key) => res.json(await service().info(String(req.params.id), key))));
  app.get("/api/form-inbox/:id/submissions", owner(async (req, res, key) => {
    const q = req.query || {};
    const one = (v) => (Array.isArray(v) ? v[0] : v);
    const lim = one(q.limit) === undefined ? PAGE_DEFAULT : Number(one(q.limit));
    if (!Number.isInteger(lim) || lim < 1) throw Object.assign(new Error('"limit" must be a whole number from 1 to 500'), { statusCode: 400 });
    const format = String(one(q.format) || "json").toLowerCase();
    if (format !== "json" && format !== "csv") throw Object.assign(new Error('"format" must be json or csv'), { statusCode: 400 });
    const page = await service().read(String(req.params.id), key, { since: one(q.since) ?? null, field: one(q.field) ?? null, equals: one(q.equals) ?? null, limit: lim, cursor: String(one(q.cursor) || "") });
    if (format === "csv") {
      if (page.nextCursor) res.set("X-Next-Cursor", page.nextCursor);
      res.set("Content-Disposition", `attachment; filename="${page.inbox}.csv"`);
      return res.type("text/csv; charset=utf-8").send(service().toCsv(page));
    }
    return res.json(page);
  }));
  app.post("/api/form-inbox/:id/submissions/:sid/delete", owner(async (req, res, key) => res.json(await service().deleteSubmission(String(req.params.id), key, String(req.params.sid)))));
  app.post("/api/form-inbox/:id/delete", owner(async (req, res, key) => res.json(await service().deleteInbox(String(req.params.id), key))));

  // ---- the operator ----
  const op = (fn) => async (req, res) => {
    if (!operatorAuthed(req)) return operatorNotFound(req, res);
    res.set("Cache-Control", "private, no-store");
    try { return await fn(req, res); } catch (e) { return sendError(res, e); }
  };
  app.get("/__operator/form-inbox.json", op(async (req, res) => {
    const id = typeof req.query?.id === "string" ? req.query.id : "";
    if (!id) return res.json({ switch: { posts: formInboxEnabled(env), data: formInboxDataServed(env) }, ...(await service().status()) });
    const out = await service().operatorExport(id, { cursor: String(req.query.cursor || ""), limit: Number(req.query.limit) || undefined });
    return out ? res.json(out) : res.status(404).json({ ok: false, error: "unknown" });
  }));
  const setter = (field) => op(async (req, res) => {
    const b = req.body || {};
    if (typeof b.id !== "string" || typeof b.on !== "boolean" || typeof b.note !== "string" || b.note.trim().length < 3) return res.status(400).json({ ok: false, error: 'send { "id", "on": true|false, "note": "what was checked" }' });
    const out = await service().operatorSet(b.id, { [field]: b.on, note: b.note.trim() });
    return res.status(out.status === "unknown" ? 404 : 200).json(out);
  });
  app.post("/__operator/form-inbox/takedown", parseOp, setter("takedown"));
  app.post("/__operator/form-inbox/hold", parseOp, setter("hold"));
  app.post("/__operator/form-inbox/delete-submission", parseOp, op(async (req, res) => {
    const b = req.body || {};
    const out = await service().operatorDeleteSubmission(String(b.id || ""), String(b.sid || ""));
    return res.status(out.status === "unknown" ? 404 : out.status === "held" ? 409 : 200).json(out);
  }));
}
