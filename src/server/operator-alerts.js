// Operator routes for the free email alerts (stats and a manual run) and the
// signed data request by wallet (erase or export).
//
// Moved from src/server.js unchanged. Importing this module has no effect:
// the exported function runs the moved code, and src/server.js calls it at the
// line the code held (its `// @inline` marker), so every route registers, and
// every environment read happens, in the same order as before. The moved
// lines keep their indentation, so every handler keeps its source text;
// scripts read them inlined back into server.js through
// scripts/lib/server-source.js.
import { stateDbEnabled, stateDbSchema, stateQuery } from "../state-db.js";
import { verifySubjectRequest, walletSubjectRun } from "../subject-wallet.js";
import { redactSecrets } from "../tools/redact.js";
import express from "express";

export function registerOperatorAlerts(app, ctx) {
const { _freeAlerts, operatorAuthed, operatorNotFound } = ctx;
// @inline-begin
app.get("/__operator/alerts.json", (req, res) => {
  if (!operatorAuthed(req)) return operatorNotFound(req, res);
  res.set("Cache-Control", "no-store").json(_freeAlerts.stats());
});
app.post("/__operator/alerts/run", async (req, res) => {
  if (!operatorAuthed(req)) return operatorNotFound(req, res);
  res.set("Cache-Control", "no-store").json(await _freeAlerts.tick({ force: req.query.force === "1" }));
});
// A data request by wallet (/privacy "Your rights"): erase or export, run only
// on a message the wallet signed (src/subject-wallet.js). Body { action,
// wallet, message, signature, dry }. The same run as scripts/erase-subject.js
// --wallet; the state database only.
app.post("/__operator/subject-request", express.json({ limit: "16kb" }), async (req, res) => {
  if (!operatorAuthed(req)) return operatorNotFound(req, res);
  res.set("Cache-Control", "private, no-store");
  const { action, wallet, message, signature } = req.body || {};
  const v = await verifySubjectRequest({ action, wallet, message, signature });
  if (!v.ok) return res.status(400).json({ error: v.reason });
  if (!stateDbEnabled()) return res.status(503).json({ error: "a wallet request runs against the state database, which this server does not have" });
  try {
    const out = await walletSubjectRun({ query: (t, p) => stateQuery(t, p), schema: stateDbSchema(), wallet: String(wallet).trim(), action, dry: req.body?.dry === true });
    res.status(out.failed ? 500 : 200).json({ action, kind: v.kind, signedOn: v.date, dry: req.body?.dry === true, report: out.report, ...(action === "export" ? { data: out.data } : {}) });
  } catch (e) { res.status(503).json({ error: redactSecrets(String(e?.message || e)).slice(0, 200) }); }
});
// @inline-end
}
