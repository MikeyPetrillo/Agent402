// Who runs this server, in one place.
//
// The hosted service at agent402.tools is run by the company named in
// src/legal-entity.js. A copy of this software running anywhere else is run by
// someone else, and must not present itself as that company: its pages, its
// payment manifest, its legal pages and its security contact name the
// operator's own identity, read from the OPERATOR_* settings below, or say
// plainly that the server is run by its operator when they are unset.
//
// The one signal is the public origin: a server whose BASE_URL is the
// production origin is the hosted service, and every other server is not. The
// origin is what the canonical-host redirect, every link and every payment
// resource URL already read, so a copy cannot carry it without also sending
// its visitors to the hosted service. On the hosted service nothing here reads
// an OPERATOR_* setting: its identity is the legal entity, as before.
//
// The legal pages' TEXT is the hosted company's own agreement with its
// customers. This module only decides which server shows it.
import { LEGAL_ENTITY_NAME } from "./legal-entity.js";
import { COMPANY_MAILBOXES } from "./company-mailboxes.js";
import { REPO_URL } from "./repo-link.js";

export const HOSTED_ORIGIN = "https://agent402.tools";
// The www spelling redirects to the origin above; a server configured with it
// is the same service (the home page has read both since its live view shipped).
const HOSTED_WWW_ORIGIN = HOSTED_ORIGIN.replace("https://", "https://www.");
/** The hosted service's Base name for its receiving wallet. A display label
 *  only: the payTo is always the configured address. */
export const HOSTED_WALLET_NAME = "agent402.base.eth";
export const HOSTED_COMPANY_URL = "https://havok.holdings";
export const HOSTED_SITE_NAME = "Agent402";
/** What a page says in place of an operator's name when none is set. */
export const UNNAMED_OPERATOR_SENTENCE = "This server is run by its operator.";
export const SOFTWARE_LICENSE_URL = `${REPO_URL}/blob/main/LICENSE`;
export const SOFTWARE_NAME = "Agent402";

const originOf = (u) => { try { return new URL(String(u || "")).origin.toLowerCase(); } catch { return ""; } };

/** Whether the server at `baseUrl` is the hosted service. With no argument it
 *  reads this process's BASE_URL, which is unset (so: not hosted) on a server
 *  that names no public origin. */
export function isHostedService(baseUrl = process.env.BASE_URL, env = process.env) {
  const o = originOf(baseUrl);
  return o === HOSTED_ORIGIN || o === HOSTED_WWW_ORIGIN || rendersAsHostedForTests(env);
}

/** The test seam. The repository's suites boot the server on a loopback
 *  address and assert what the HOSTED service serves (its legal pages, its
 *  mailboxes, its claims), so the test helpers (scripts/lib/boot-server.js,
 *  scripts/lib/offline-stores.js) set TEST_RENDER_AS_HOSTED=1 and a loopback
 *  boot renders as the hosted service does. It is not a setting: it is read
 *  only outside NODE_ENV=production, which the project's image and the hosted
 *  service both run under, and it is in no starter file. */
function rendersAsHostedForTests(env) {
  return env.NODE_ENV !== "production" && env.TEST_RENDER_AS_HOSTED === "1";
}

const clean = (v, max = 120) => String(v ?? "").replace(/[\u0000-\u001f\u007f<>]/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
// One "@", a dot inside the domain, and none of the characters that end an
// address in a page or a header. Split by hand: one pass over the text.
const ADDRESS_CHARS = /^[^\s<>"',;]+$/;
const emailOf = (v) => {
  const s = clean(v, 254);
  const at = s.indexOf("@");
  if (at < 1 || at !== s.lastIndexOf("@") || !ADDRESS_CHARS.test(s)) return "";
  const dot = s.indexOf(".", at + 2);
  return dot > 0 && dot < s.length - 1 ? s : "";
};
const httpsUrlOf = (v) => {
  const s = clean(v, 500);
  if (!s) return "";
  try { const u = new URL(s); return u.protocol === "https:" || u.protocol === "http:" ? u.href : ""; } catch { return ""; }
};
/** A security contact as security.txt takes it: an email address, or a web
 *  page (https). Returns { kind, value } or null. */
function securityContactOf(v) {
  const s = clean(v, 500);
  if (!s) return null;
  if (emailOf(s)) return { kind: "email", value: s };
  const u = httpsUrlOf(s);
  return u && u.startsWith("https:") ? { kind: "url", value: u } : null;
}

/** OPERATOR_DOCS=off on a self-hosted copy leaves out the software's own docs
 *  and guides (/docs/<page>, /guides): out of the menus, the sitemap and
 *  search, and an old link goes to the same page in the public repository.
 *  /docs, /docs/api and the other pages made from this server's own catalog
 *  stay. The hosted service does not read it. */
export const bundledDocsShown = (env = process.env) => isHostedService(env.BASE_URL, env) || !/^(?:off|false|0|no)$/i.test(String(env.OPERATOR_DOCS || "").trim());

/** The settings a non-hosted server reads, with the problems found in them.
 *  A value that does not parse is treated as unset and named in `problems`,
 *  so a typo never puts half an address on a page. */
export function operatorSettings(env = process.env) {
  const problems = [];
  const email = (name) => {
    const raw = clean(env[name], 254);
    if (!raw) return "";
    const v = emailOf(raw);
    if (!v) problems.push(`${name} is not an email address and is ignored`);
    return v;
  };
  const url = (name) => {
    const raw = clean(env[name], 500);
    if (!raw) return "";
    const v = httpsUrlOf(raw);
    if (!v) problems.push(`${name} is not an http(s) URL and is ignored`);
    return v;
  };
  const securityRaw = clean(env.SECURITY_CONTACT_EMAIL, 500);
  const security = securityContactOf(securityRaw);
  if (securityRaw && !security) problems.push("SECURITY_CONTACT_EMAIL is neither an email address nor an https URL and is ignored");
  return {
    name: clean(env.OPERATOR_NAME),
    legalEntity: clean(env.OPERATOR_LEGAL_ENTITY),
    siteName: clean(env.OPERATOR_SITE_NAME, 60),
    contactEmail: email("OPERATOR_CONTACT_EMAIL"),
    security,
    termsUrl: url("OPERATOR_TERMS_URL"),
    privacyUrl: url("OPERATOR_PRIVACY_URL"),
    refundUrl: url("OPERATOR_REFUND_URL"),
    problems,
  };
}

/**
 * This server's operator, as every public surface names it.
 *
 *   hosted           the hosted service (isHostedService)
 *   name             who runs the server, or "" when no name is set
 *   legalEntity      the contracting entity, or ""
 *   siteName         what the site calls itself, or "" (a non-hosted server with none set)
 *   url              the operator's own site, or ""
 *   contactEmail     the public contact address, or ""
 *   security         { kind: "email" | "url", value } or null
 *   termsUrl         the operator's own terms (non-hosted only), or ""
 *   privacyUrl       the operator's own privacy notice (non-hosted only), or ""
 *   refundUrl        the operator's own refund policy (non-hosted only), or ""
 *   operatedBy       a clause: "operated by <name>", or "run by its operator"
 *   sentence         a sentence naming who runs the server
 */
export function operatorIdentity(baseUrl = process.env.BASE_URL, env = process.env) {
  if (isHostedService(baseUrl, env)) {
    const security = securityContactOf(env.SECURITY_CONTACT_EMAIL) || { kind: "email", value: COMPANY_MAILBOXES.security };
    return Object.freeze({
      hosted: true, name: LEGAL_ENTITY_NAME, legalEntity: LEGAL_ENTITY_NAME, siteName: HOSTED_SITE_NAME, url: HOSTED_COMPANY_URL,
      contactEmail: COMPANY_MAILBOXES.operator, security, termsUrl: "", privacyUrl: "", refundUrl: "",
      operatedBy: `operated by ${LEGAL_ENTITY_NAME}`, sentence: `Operated by ${LEGAL_ENTITY_NAME}.`,
    });
  }
  const s = operatorSettings(env);
  const name = s.name || s.legalEntity;
  const security = s.security || (s.contactEmail ? { kind: "email", value: s.contactEmail } : null);
  return Object.freeze({
    hosted: false, name, legalEntity: s.legalEntity, siteName: s.siteName, url: "",
    contactEmail: s.contactEmail, security, termsUrl: s.termsUrl, privacyUrl: s.privacyUrl, refundUrl: s.refundUrl,
    operatedBy: name ? `operated by ${name}` : "run by its operator",
    sentence: name ? `This server is run by ${name}.` : UNNAMED_OPERATOR_SENTENCE,
  });
}

/** The display name for the receiving wallet: WALLET_ENS when set; the hosted
 *  service's own Base name on the hosted service; nothing anywhere else, where
 *  the hosted name would label someone else's address. */
export function walletDisplayName(baseUrl = process.env.BASE_URL, env = process.env) {
  const set = clean(env.WALLET_ENS, 255);
  if (set) return set;
  return isHostedService(baseUrl, env) ? HOSTED_WALLET_NAME : "";
}

/** Where a message tells a reader to write: the operator's contact address,
 *  or the words "this server's operator" when a non-hosted server names none. */
export function operatorContactText(baseUrl = process.env.BASE_URL, env = process.env) {
  const who = operatorIdentity(baseUrl, env);
  return who.contactEmail || "this server's operator";
}

/** The page an outbound request's User-Agent links, which says who is
 *  fetching: the hosted service's /crawler page on the hosted service, this
 *  server's own /crawler page on a server with a public origin, and the
 *  software's repository on one with none (a local run). */
export function fetcherInfoUrl(env = process.env) {
  if (isHostedService(env.BASE_URL, env)) return `${HOSTED_ORIGIN}/crawler`;
  const o = originOf(env.BASE_URL);
  if (o && !/^https?:\/\/(localhost|127\.|\[::1\]|0\.0\.0\.0)/.test(o)) return `${o}/crawler`;
  return REPO_URL;
}

/** Whether this server may show the hosted company's own pages (its legal
 *  agreements, company and press pages, release notes and blog) and its
 *  hosted-only claims (the outside heartbeat, the pre-deploy test run, the
 *  listings it holds). */
export const servesHostedCompanyPages = (baseUrl = process.env.BASE_URL) => isHostedService(baseUrl);

// The hosted company's own publications: release notes, blog, disclosures.
const COMPANY_PUBLICATION = /^\/(?:changelog(?:\.xml|\/archive)?|blog(?:\.xml|\/[a-z0-9-]{1,120})?|transparency)\/?$/i;
/** On a server that is not the hosted service, these pages are not its own:
 *  the menu, footer and sitemap leave them out, and an old link is sent to
 *  the page on the hosted service. Reads only the path, so no query of the
 *  visitor's is passed on. */
export function companyPublicationRedirect(baseUrl = process.env.BASE_URL) {
  return (req, res, next) => {
    if ((req.method !== "GET" && req.method !== "HEAD") || servesHostedCompanyPages(baseUrl) || !COMPANY_PUBLICATION.test(req.path)) return next();
    res.set("Cache-Control", "no-store").set("Referrer-Policy", "no-referrer");
    return res.redirect(302, `${HOSTED_ORIGIN}${req.path.toLowerCase().replace(/\/$/, "")}`);
  };
}

/** Boot warnings for a paid server that is not the hosted service and names
 *  no operator. Free mode sells nothing, so it is not warned. */
export function operatorIdentityWarnings({ baseUrl = process.env.BASE_URL, env = process.env, freeMode = false } = {}) {
  if (isHostedService(baseUrl, env)) return [];
  const s = operatorSettings(env);
  const out = s.problems.map((p) => `WARNING: ${p}`);
  if (freeMode) return out;
  const missing = [];
  if (!s.name && !s.legalEntity) missing.push("OPERATOR_NAME (who runs this server)");
  if (!s.siteName) missing.push("OPERATOR_SITE_NAME (what your site calls itself; unset, pages and mails show its host name)");
  if (!s.contactEmail) missing.push("OPERATOR_CONTACT_EMAIL (where a buyer reaches you)");
  if (!s.security && !s.contactEmail) missing.push("SECURITY_CONTACT_EMAIL (where a vulnerability report goes; without it /.well-known/security.txt is not served)");
  if (!s.termsUrl) missing.push("OPERATOR_TERMS_URL (your own terms; /terms says they are set by you and links nothing)");
  if (!s.privacyUrl) missing.push("OPERATOR_PRIVACY_URL (your own privacy notice)");
  if (!s.refundUrl) missing.push("OPERATOR_REFUND_URL (your own refund policy)");
  const unnamed = !s.name && !s.legalEntity;
  if (missing.length) out.push(`WARNING: ${unnamed ? `this paid server names no operator on its public pages. Buyers see "${UNNAMED_OPERATOR_SENTENCE}"` : "this paid server's operator details are incomplete."} Set: ${missing.join("; ")}. See wiki/Self-Hosting.md, "Say who runs your server".`);
  return out;
}
