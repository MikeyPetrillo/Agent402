// Our representatives in the EU and in the UK for data protection, printed on
// /privacy (Your rights) and /dpa from two settings, so the representative's
// name lives in the deployment and not in the repository:
//   PRIVACY_EU_REPRESENTATIVE, PRIVACY_UK_REPRESENTATIVE: JSON (raw or
//   base64) { "name", "address", "email", "since" }. name, address and email
//   are required; since (YYYY-MM-DD) is the day the appointment took effect,
//   and the pages' printed date moves to it once reached when it is later.
// Unset or unreadable: the page prints nothing about that representative
// (never a placeholder), and the operator view of /api/gateway-status reads
// privacyRepresentatives: attention (missing names which one). The public
// view carries no word for it.

const FIELD_MAX = { name: 120, address: 240, email: 120 };
const EMAIL_RE = /^[^\s@<>"']{1,64}@[A-Za-z0-9.-]{1,180}\.[A-Za-z]{2,24}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const DATE_LINE = /last updated (\d{4}-\d{2}-\d{2})\./;

// eslint-disable-next-line no-control-regex
const INVISIBLE = /[\u0000-\u001f\u007f-\u009f­​-‏‪-‮⁠-⁤⁦-⁩︀-️﻿]|[\u{e0000}-\u{e007f}]/gu;
const clean = (v, max) => (typeof v === "string" ? v.replace(INVISIBLE, " ").replace(/\s+/g, " ").trim().slice(0, max) : "");
const escHtml = (v) => String(v).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

/** One representative from its setting, or null when unset or unreadable. */
export function representativeOf(raw) {
  const s = typeof raw === "string" ? raw.trim() : "";
  if (!s) return null;
  let o = null;
  try { o = JSON.parse(s); } catch {
    try { o = JSON.parse(Buffer.from(s, "base64").toString("utf8")); } catch { return null; }
  }
  if (!o || typeof o !== "object" || Array.isArray(o)) return null;
  const name = clean(o.name, FIELD_MAX.name), address = clean(o.address, FIELD_MAX.address), email = clean(o.email, FIELD_MAX.email);
  if (!name || !address || !EMAIL_RE.test(email)) return null;
  const since = typeof o.since === "string" && DATE_RE.test(o.since) && !Number.isNaN(Date.parse(o.since)) ? o.since : null;
  return { name, address, email, since };
}

/** { eu, uk }: each a representative or null. */
export function privacyRepresentatives(env = process.env) {
  return { eu: representativeOf(env.PRIVACY_EU_REPRESENTATIVE), uk: representativeOf(env.PRIVACY_UK_REPRESENTATIVE) };
}

const line = (where, r) => `Our representative in ${where} is <strong>${escHtml(r.name)}</strong>, ${escHtml(r.address)}, <a href="mailto:${escHtml(r.email)}">${escHtml(r.email)}</a>.`;

/** The sentences naming the representatives that are set, or "" when neither is. */
export function representativesText(env = process.env) {
  const { eu, uk } = privacyRepresentatives(env);
  const parts = [];
  if (eu) parts.push(line("the European Union", eu));
  if (uk) parts.push(line("the United Kingdom", uk));
  return parts.length ? `${parts.join(" ")} You may contact a representative instead of us about anything on this page.` : "";
}

/** The page's printed date moved to the latest appointment's `since`, once reached, when later. */
export function withRepresentativesDate(html, env = process.env, today = new Date().toISOString().slice(0, 10)) {
  const { eu, uk } = privacyRepresentatives(env);
  const latest = [eu?.since, uk?.since].filter((d) => d && d <= today).sort().pop() || null;
  if (!latest) return String(html);
  return String(html).replace(DATE_LINE, (m, own) => `last updated ${latest > own ? latest : own}.`);
}

/** The operator's word: ok while both are set, attention otherwise (missing names which). */
export function privacyRepresentativesStatus(env = process.env) {
  const { eu, uk } = privacyRepresentatives(env);
  const missing = [...(eu ? [] : ["eu"]), ...(uk ? [] : ["uk"])];
  return missing.length ? { status: "attention", missing } : { status: "ok" };
}
