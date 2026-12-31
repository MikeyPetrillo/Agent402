// The weekly seller note's routes (src/seller-weekly-note.js), mounted by src/server.js:
//   POST /marketplace/seller-weekly-note               the form on the proven status page  (404 while off)
//   GET  /marketplace/seller-weekly-note/confirm       a button; a mail scanner that opens the link confirms nothing
//   POST /marketplace/seller-weekly-note/confirm
//   GET  /marketplace/seller-weekly-note/unsubscribe   a button
//   POST /marketplace/seller-weekly-note/unsubscribe   with page=1 the button; without, a mail app's one click (RFC 8058)
//   GET, POST /marketplace/seller-weekly-note/stop     "Don't email me again", from a confirm email
//   GET  /__operator/seller-weekly-note.json           counts, never an address or a seller
// While the note is off, a request whose link is not one this server signed
// falls through to the site's 404 as before; a link from mail already sent
// keeps working, so an unsubscribe is never lost to the switch.
import { WEEKLY_NOTE_PATH, NOTE_SENT_TITLE, NOTE_SENT_TEXT, NOTE_REFUSED, NOTE_PAGES } from "./seller-weekly-note-copy.js";

export function mountWeeklyNoteRoutes(app, { note, express, clientIp, sameOrigin, limitedWithRetryAfter, signupLimiter, linkLimiter, page, esc, operatorAuthed, operatorNotFound, log = console.warn }) {
  const form = express.urlencoded({ extended: false, limit: "4kb", parameterLimit: 20 });
  const quiet = (res) => res.set("Cache-Control", "no-store").set("X-Robots-Tag", "noindex, nofollow");
  const str = (v) => (typeof v === "string" ? v : "");
  const say = ([title, words], extra = "") => page(title, `<p>${esc(words)}</p>${extra}`);
  const refuse = (res, status, reason) => res.status(status).send(say(["That did not work", NOTE_REFUSED[reason] || NOTE_REFUSED.unavailable]));

  app.post(WEEKLY_NOTE_PATH, (req, res, next) => (note.enabled() ? next() : next("route")), form, async (req, res) => {
    quiet(res).type("html");
    if (!sameOrigin(req)) return refuse(res, 403, "origin");
    if (limitedWithRetryAfter(res, signupLimiter.check(clientIp(req)))) return refuse(res, 429, "rate");
    const b = req.body || {};
    try {
      await note.signup({ seller: str(b.seller), digest: str(b.digest), exp: str(b.exp), sig: str(b.sig), email: str(b.email) });
      return res.send(say([NOTE_SENT_TITLE, NOTE_SENT_TEXT]));
    } catch (e) {
      if (e?.reason) return refuse(res, e.statusCode || 400, e.reason);
      log("[seller-weekly-note] a signup failed");
      return refuse(res, 500, "unavailable");
    }
  });

  const RUN = { confirm: "confirm", unsubscribe: "unsubscribe", stop: "stopMail" };
  for (const action of Object.keys(RUN)) {
    const path = `${WEEKLY_NOTE_PATH}/${action}`, words = NOTE_PAGES[action];
    const slow = (req, res) => limitedWithRetryAfter(res, linkLimiter.check(clientIp(req)));
    const signed = (req) => note.linkOk(str(req.query.id), str(req.query.k), action);
    const button = (req) => `<form method="post" action="${esc(`${path}?id=${encodeURIComponent(str(req.query.id))}&k=${encodeURIComponent(str(req.query.k))}&page=1`)}"><button class="btn btn-primary" type="submit">${esc(words.ask[2])}</button></form>`;
    // Off, only the links that take an address away still answer: a confirm link adds one, so it is the site's 404.
    const gone = (req) => !note.enabled() && (action === "confirm" || !signed(req));
    app.get(path, async (req, res, next) => {
      if (gone(req)) return next();
      quiet(res).type("html");
      if (slow(req, res)) return res.status(429).send(say(NOTE_PAGES.busy));
      if (!signed(req)) return res.status(400).send(say(NOTE_PAGES.bad));
      if (action === "confirm") {
        const state = await note.confirmState(str(req.query.id), str(req.query.k));
        if (state === "gone") return res.status(400).send(say(NOTE_PAGES.bad));
        if (state === "done") return res.send(say(words.already));
      }
      res.send(say(words.ask, button(req)));
    });
    app.post(path, async (req, res, next) => {
      if (gone(req)) return next();
      const asPage = req.query.page === "1" || action === "confirm";
      quiet(res); if (asPage) res.type("html");
      if (slow(req, res)) return asPage ? res.status(429).send(say(NOTE_PAGES.busy)) : res.status(429).json({ ok: false, error: "rate_limited" });
      const r = await note[RUN[action]](str(req.query.id), str(req.query.k));
      if (r.reason === "unavailable") { res.status(503).set("Retry-After", "30"); return asPage ? res.send(say(NOTE_PAGES.busy)) : res.json({ ok: false, error: "unavailable" }); }
      if (!asPage) return res.status(r.ok ? 200 : 400).json({ ok: r.ok });
      return r.ok ? res.send(say(words.done)) : res.status(400).send(say(NOTE_PAGES.bad));
    });
  }

  app.get("/__operator/seller-weekly-note.json", async (req, res) => {
    if (!operatorAuthed(req)) return operatorNotFound(req, res);
    res.set("Cache-Control", "no-store");
    try { res.json(await note.stats()); } catch { res.status(503).json({ error: "unavailable" }); }
  });
}
