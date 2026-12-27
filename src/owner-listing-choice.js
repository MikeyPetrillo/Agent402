// The owner's listing choice: a seller removes its own listing, or stays
// listed while the router does not buy from it, with no email and no account.
//
// The owner serves a plain text file at OWNER_CHOICE_PATH on the origin (the
// proof of control: only whoever runs the host can serve it) holding one word:
//
//   remove      the origin leaves the index and is not read or listed again
//   list-only   the origin stays listed and payable directly; the router does
//               not buy from it
//   listed      lifts a choice this file made earlier
//
// Then one free call, POST OWNER_CHOICE_API {"origin": "https://<host>"},
// reads that file once (through the index's guarded marker reader: served by
// the origin itself, at most 4 KB, no redirect off the origin) and applies the
// word. Nothing changes until the call is made, and a file that is absent
// changes nothing. The email path stays for a seller who cannot serve a file.
//
// A choice belongs to the exact seller whose file was read: its origin, and its
// path prefix when it has one, because several sellers can share a host. A
// path seller's file speaks for its own prefix and nothing beside it; a file at
// the root of the host speaks for every path on it.
//
// `list-only` sellers are one state document (src/json-document.js): the state
// database when one is configured, a file otherwise (`OWNER_LIST_ONLY_FILE`).
// The router reads them from memory (ownerListedOnly: a
// proof served on one host says nothing about another under the same
// domain); each process loads the document at boot (startOwnerListOnly) and
// again on a timer. A removal is kept in the index's removal list, marked as the
// owner's own, so `listed` lifts it and never lifts an operator's removal.
//
// Records are `https://host[/prefix]`. One stored before the prefix was kept
// is a bare host name, and still means what it did: the whole host, any port
// and path. Only a file at the root of that host lifts it.
import { join } from "node:path";
import { dataRoot } from "./data-root.js";
import { createJsonDocument } from "./json-document.js";

export const OWNER_CHOICE_PATH = "/.well-known/agent402-removal.txt";
export const OWNER_CHOICE_API = "/api/index/owner-choice";
export const OWNER_CHOICE_WORDS = Object.freeze(["remove", "list-only", "listed"]);
export const OWNER_LIST_ONLY_DOC = "owner-list-only";
/** Sellers kept at most. */
export const OWNER_LIST_ONLY_MAX = 20_000;
const REFRESH_MS = 5 * 60_000;
/** The wait before a read that failed is tried again while nothing has been read yet. */
const FIRST_READ_RETRY_MS = 5_000;

/** What the file says, in one sentence each (the pages and the API read these). */
export const OWNER_CHOICE_MEANING = Object.freeze({
  remove: "the origin leaves the index and is not read or listed again",
  "list-only": "the origin stays listed and buyers pay it directly; the router does not buy from it",
  listed: "lifts a choice this file made earlier",
});

/** The word a served file holds: its first line that is not blank and not a
 *  `#` comment, lowercased, when it is one of the three; else null. */
export function parseOwnerChoice(text) {
  if (typeof text !== "string") return null;
  for (const raw of text.slice(0, 4000).split(/\r?\n/)) {
    const line = raw.trim().toLowerCase();
    if (!line || line.startsWith("#")) continue;
    return OWNER_CHOICE_WORDS.includes(line) ? line : null;
  }
  return null;
}

/** The lowercased hostname of an origin or host; "" when none can be read. */
export function choiceHostOf(ref) {
  const s = String(ref ?? "").trim();
  if (!s) return "";
  try { return new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(s) ? s : `https://${s}`).hostname.toLowerCase().replace(/(?<!\.)\.+$/, ""); } catch { return ""; }
}

/** A path with every letter, digit, dash, dot, underscore and tilde written
 *  plainly: `/%61lice` and `/alice` are one path (RFC 3986, 6.2.2.2). */
const plainPath = (p) => p.replace(/%([0-9a-f]{2})/gi, (e, h) => { const c = String.fromCharCode(parseInt(h, 16)); return /[A-Za-z0-9._~-]/.test(c) ? c : e.toUpperCase(); });
/** The seller key a choice is kept under: https://host[:port][/prefix]; "" when
 *  none can be read. An http address is the same seller as its https one. */
export function choiceKeyOf(ref) {
  const s = String(ref ?? "").trim(), host = choiceHostOf(s);
  if (!host) return "";
  const u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(s) ? s : `https://${s}`);
  return `https://${host}${u.port ? `:${u.port}` : ""}${plainPath(u.pathname).replace(/(?<!\/)\/+$/, "")}`;
}
const rootOf = (key) => { const at = key.indexOf("/", 8); return at < 0 ? key : key.slice(0, at); };
/** The records that cover a key: an older whole-host one, the root's, and each
 *  prefix down to the key itself (a route's URL sits under its seller's). */
function coveredBy(key) {
  if (hosts.has(choiceHostOf(key))) return true;
  const root = rootOf(key);
  for (let end = key.length; end >= root.length; end = end === root.length ? 0 : Math.max(key.lastIndexOf("/", end - 1), root.length)) if (hosts.has(key.slice(0, end))) return true;
  return false;
}

let doc = null;
const docOf = () => (doc ||= createJsonDocument({ name: OWNER_LIST_ONLY_DOC, file: process.env.OWNER_LIST_ONLY_FILE || join(dataRoot(), "owner-list-only.json"), log: () => {} }));
const hostsOf = (b) => (b && typeof b === "object" && b.hosts && typeof b.hosts === "object" && !Array.isArray(b.hosts) ? b.hosts : {});

let hosts = new Set();
let loadedAt = 0, loading = null, timer = null, retry = null;

/** Read the stored hosts into memory. Never throws; a failed read keeps what is held. */
export function loadOwnerListOnly() {
  if (loading) return loading;
  loading = (async () => {
    try {
      const r = await docOf().read({ quiet: true });
      if (r?.ok) { hosts = new Set(Object.keys(hostsOf(r.exists ? r.body : null)).filter((h) => typeof h === "string" && h)); loadedAt = Date.now(); }
    } catch { /* what is held stands */ } finally { loading = null; }
    return hosts.size;
  })();
  return loading;
}
function ensureLoaded() {
  if (!timer) {
    timer = setInterval(() => { loadOwnerListOnly().catch(() => {}); }, REFRESH_MS);
    timer.unref?.();
    firstRead();
  }
}
// Until one read has landed the router knows no choice, so a failed first
// read is not left to the refresh timer. One read at a time.
function firstRead() {
  loadOwnerListOnly().catch(() => {}).then(() => {
    if (loadedAt || !timer) return;
    clearTimeout(retry);
    retry = setTimeout(firstRead, FIRST_READ_RETRY_MS);
    retry.unref?.();
  });
}
/** Start the read at boot, so the router holds the choices before its first
 *  purchase. Returns at once and never throws: no boot step waits on it. */
export function startOwnerListOnly() { ensureLoaded(); }

/** True when the owner of this seller (a key, or a URL under it) chose
 *  `list-only`. Reads memory only. */
export function ownerListedOnly(ref) {
  ensureLoaded();
  if (!hosts.size) return false;
  const key = choiceKeyOf(ref);
  return key ? coveredBy(key) : false;
}

/** Set or lift `list-only` for one seller. Returns { ok, changed, covered }:
 *  `covered` when a choice made for the whole host, or a prefix above this
 *  one, still holds after this seller's own was lifted. */
export async function setOwnerListOnly(ref, on, { now = Date.now() } = {}) {
  const key = choiceKeyOf(ref);
  if (!key) return { ok: false, changed: false };
  await loadOwnerListOnly();
  // An older whole-host record is the root seller's own, and no one else's.
  const older = key === `https://${choiceHostOf(key)}` ? choiceHostOf(key) : null;
  const had = hosts.has(key) || (older !== null && hosts.has(older));
  const done = (changed) => ({ ok: true, changed, ...(!on && coveredBy(key) ? { covered: true } : {}) });
  if (had === Boolean(on)) return done(false);
  if (on && hosts.size >= OWNER_LIST_ONLY_MAX) return { ok: false, changed: false, full: true };
  try {
    const r = await docOf().update((b) => {
      const next = { ...hostsOf(b) };
      if (on) next[key] = { at: now }; else { delete next[key]; if (older) delete next[older]; }
      return { hosts: next };
    }, { fallback: null });
    if (!r?.ok) return { ok: false, changed: false };
  } catch { return { ok: false, changed: false }; }
  if (on) hosts.add(key); else { hosts.delete(key); if (older) hosts.delete(older); }
  return done(true);
}

/** How many sellers chose `list-only` (the operator's figure). */
export function ownerListOnlyCount() { ensureLoaded(); return { hosts: hosts.size, loadedAt: loadedAt ? new Date(loadedAt).toISOString() : null }; }

/** Test seam: forget what is held and the open document. */
export function __resetOwnerListOnlyForTests() { hosts = new Set(); loadedAt = 0; loading = null; doc = null; clearTimeout(retry); if (timer) { clearInterval(timer); timer = null; } }
