// Media answers as files. A tool answer that is bytes (an image, audio, video
// or PDF body), or a JSON answer that carries a large base64 media field, is
// written to a file in the output folder and the tool result names the
// absolute path, the size and the content type instead of carrying the bytes
// inline, where they would fill the model's context.
//
//   AGENT402_OUTPUT_DIR    the folder, used as set (default agent402 in the
//                          user's Downloads folder when it exists and that
//                          folder is this user's, else agent402 in the OS temp folder when it
//                          is a private folder of this user, else a new
//                          private agent402-<random> folder made there)
//   AGENT402_MEDIA_INLINE  "1" (or true/on) returns media inline as before
//   AGENT402_MEDIA_INLINE_MAX_BYTES
//                          an image answer up to this size (default 1 MB; 0 = none)
//                          is also returned inline as an image block, so the model
//                          still sees it, beside the file
//
// File names are made here from a fixed alphabet (the tool's slug, the field
// name, a time stamp and random characters, with an extension from a fixed
// table), bounded in length, and checked to land inside the folder, so
// nothing a seller sends can choose where a file is written.
import { homedir, tmpdir } from "node:os";
import { join, resolve, sep, dirname, isAbsolute } from "node:path";
import { mkdirSync, mkdtempSync, accessSync, existsSync, writeFileSync, lstatSync, statSync, constants } from "node:fs";
import { readPlainFile } from "./staged-write.js";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";

export const OUTPUT_DIR_ENV = "AGENT402_OUTPUT_DIR";
export const MEDIA_INLINE_ENV = "AGENT402_MEDIA_INLINE";
/** A base64 string field at least this long (characters) is a candidate. */
export const LARGE_BASE64_CHARS = 8 * 1024;
const MAX_WALK_DEPTH = 12;
const MAX_FILES_PER_ANSWER = 32;

export const MEDIA_INLINE_MAX_ENV = "AGENT402_MEDIA_INLINE_MAX_BYTES";
export const DEFAULT_INLINE_IMAGE_MAX_BYTES = 1024 * 1024;
/** The largest image returned inline beside its file: a whole number of bytes, the default otherwise. */
export function inlineImageMaxBytes(env = process.env) {
  const raw = String(env[MEDIA_INLINE_MAX_ENV] ?? "").trim();
  const n = raw === "" ? NaN : Number(raw);
  return Number.isInteger(n) && n >= 0 ? n : DEFAULT_INLINE_IMAGE_MAX_BYTES;
}
export const mediaInline = (env = process.env) => /^(1|true|on|yes)$/i.test(String(env[MEDIA_INLINE_ENV] || "").trim());

const EXT = {
  "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp", "image/svg+xml": "svg",
  "image/avif": "avif", "image/bmp": "bmp", "image/tiff": "tiff", "image/x-icon": "ico", "image/vnd.microsoft.icon": "ico",
  "audio/mpeg": "mp3", "audio/mp3": "mp3", "audio/wav": "wav", "audio/x-wav": "wav", "audio/wave": "wav", "audio/ogg": "ogg",
  "audio/opus": "opus", "audio/flac": "flac", "audio/x-flac": "flac", "audio/aac": "aac", "audio/mp4": "m4a", "audio/webm": "weba",
  "video/mp4": "mp4", "video/webm": "webm", "video/quicktime": "mov", "video/ogg": "ogv",
  "application/pdf": "pdf", "application/zip": "zip", "application/gzip": "gz", "application/octet-stream": "bin",
};
// A `format` field's value, mapped to its content type.
const FORMAT_TYPES = { mp3: "audio/mpeg", wav: "audio/wav", ogg: "audio/ogg", opus: "audio/opus", flac: "audio/flac", aac: "audio/aac", m4a: "audio/mp4",
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", mp4: "video/mp4", webm: "video/webm", pdf: "application/pdf" };

/** The bare media type of a Content-Type value, lowercased ("" when none). */
export const bareType = (ct) => String(ct || "").split(";")[0].trim().toLowerCase();

/** True for a type this module writes to a file: image, audio, video, PDF, or other bytes. */
export function isMediaType(ct) {
  const t = bareType(ct);
  return /^(image|audio|video)\/[a-z0-9.+-]+$/.test(t) || t === "application/pdf";
}
/** True for a response body that is bytes, not text or JSON. */
export function isBinaryBody(ct) {
  const t = bareType(ct);
  if (!t) return false;
  if (t.startsWith("text/") || t.includes("json") || t.endsWith("+xml") && !t.startsWith("image/") || t === "application/xml" || t === "application/javascript" || t === "application/x-www-form-urlencoded") return false;
  return true;
}

/** The media type the first bytes name, or null. */
export function sniffType(buf) {
  if (!buf || buf.length < 4) return null;
  const at = (i, ...b) => b.every((x, j) => buf[i + j] === x);
  const ascii = (i, s) => buf.length >= i + s.length && buf.subarray(i, i + s.length).toString("latin1") === s;
  if (at(0, 0x89, 0x50, 0x4e, 0x47)) return "image/png";
  if (at(0, 0xff, 0xd8, 0xff)) return "image/jpeg";
  if (ascii(0, "GIF8")) return "image/gif";
  if (ascii(0, "RIFF") && ascii(8, "WEBP")) return "image/webp";
  if (ascii(0, "RIFF") && ascii(8, "WAVE")) return "audio/wav";
  if (ascii(0, "%PDF")) return "application/pdf";
  if (ascii(0, "ID3") || (buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0)) return "audio/mpeg";
  if (ascii(0, "OggS")) return "audio/ogg";
  if (ascii(0, "fLaC")) return "audio/flac";
  if (ascii(4, "ftyp")) return ascii(8, "M4A") ? "audio/mp4" : "video/mp4";
  if (at(0, 0x1a, 0x45, 0xdf, 0xa3)) return "video/webm";
  return null;
}

// The user's Downloads folder is not always <home>/Downloads: Windows keeps
// its place as a known folder (FOLDERID_Downloads), which the user or a sync
// client can move to another drive or a synced folder, and on Linux the XDG
// user dirs name it (often in the desktop's language).
export const WINDOWS_DOWNLOADS_KNOWN_FOLDER = "{374DE290-123F-4565-9164-39C4925E467B}";
const USER_SHELL_FOLDERS = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\User Shell Folders";
let knownFolderRead;
/** The Downloads known folder's registry value as stored (it may hold
 *  %VARIABLES%), or null. Read once per process with the system's own reg.exe. */
export function readWindowsDownloadsValue(env = process.env) {
  if (knownFolderRead !== undefined) return knownFolderRead;
  knownFolderRead = null;
  try {
    const reg = join(String(env.SystemRoot || env.windir || "C:\\Windows"), "System32", "reg.exe");
    const out = execFileSync(reg, ["query", USER_SHELL_FOLDERS, "/v", WINDOWS_DOWNLOADS_KNOWN_FOLDER], { encoding: "utf8", timeout: 3000, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
    const line = out.split(/\r?\n/).find((l) => l.includes(WINDOWS_DOWNLOADS_KNOWN_FOLDER));
    const m = line && /\sREG_(?:EXPAND_)?SZ\s+(.+?)\s*$/.exec(line);
    if (m) knownFolderRead = m[1];
  } catch { /* no reg.exe or no value: the home folder's Downloads */ }
  return knownFolderRead;
}
/** `value` with each %NAME% replaced from `env` (names read without regard to case), or null when one is unset. */
function expandWindowsVars(value, env) {
  const names = new Map(Object.keys(env).map((k) => [k.toUpperCase(), k]));
  let missing = false;
  const out = String(value).replace(/%([^%]+)%/g, (_, n) => { const k = names.get(n.toUpperCase()); if (k == null || env[k] == null) { missing = true; return ""; } return env[k]; });
  return missing ? null : out;
}
/** XDG_DOWNLOAD_DIR from <config>/user-dirs.dirs, or null. */
function xdgDownloadsDir(env, home) {
  const cfg = String(env.XDG_CONFIG_HOME || "").trim() || join(home, ".config");
  let text;
  try { text = readPlainFile(join(cfg, "user-dirs.dirs"), { encoding: "utf8", maxBytes: 64 * 1024 }); } catch { return null; }
  const m = /^\s*XDG_DOWNLOAD_DIR\s*=\s*"([^"]*)"\s*$/m.exec(text);
  if (!m) return null;
  const v = m[1].replace(/^\$HOME(?=\/|$)/, home);
  return isAbsolute(v) && resolve(v) !== resolve(home) ? v : null;
}
/**
 * The user's Downloads folder and how it was found: { dir, how }. On Windows
 * the Downloads known folder (moved or not), on Linux XDG_DOWNLOAD_DIR, when
 * either names an absolute folder that exists; otherwise <home>/Downloads.
 * `knownFolder` reads the Windows registry value (injected by tests).
 */
export function downloadsFolder({ env = process.env, home = homedir(), platform = process.platform, knownFolder = readWindowsDownloadsValue } = {}) {
  if (platform === "win32") {
    const raw = knownFolder(env);
    const dir = raw ? expandWindowsVars(raw, env) : null;
    if (dir && isAbsolute(dir) && existsSync(dir)) return { dir, how: "the Windows Downloads known folder" };
  } else if (platform !== "darwin") {
    const dir = xdgDownloadsDir(env, home);
    if (dir && existsSync(dir)) return { dir, how: "XDG_DOWNLOAD_DIR" };
  }
  return { dir: join(home, "Downloads"), how: "the home folder" };
}

/** Candidate folders, in order. */
export function outputDirCandidates({ env = process.env, home = homedir(), tmp = tmpdir(), platform, knownFolder } = {}) {
  const own = String(env[OUTPUT_DIR_ENV] || "").trim();
  const out = [];
  const downloads = downloadsFolder({ env, home, ...(platform ? { platform } : {}), ...(knownFolder ? { knownFolder } : {}) }).dir;
  if (own) out.push(resolve(own));
  else if (existsSync(downloads)) out.push(join(downloads, "agent402"));
  out.push(join(tmp, "agent402"));
  return out;
}

const IS_WINDOWS = process.platform === "win32";
const ownUid = () => (typeof process.getuid === "function" ? process.getuid() : null);

/**
 * Why `dir` is not a folder this user alone controls, or null when it is.
 * Both readings require a folder owned by this user (where the platform has
 * user ids). `strict` (a folder in the shared temp folder, where another user
 * may have made it first) reads the entry itself, so a symbolic link is
 * refused, and refuses a group or other write bit; otherwise (a folder in the
 * user's own home) the link is followed and only a write bit for every user
 * is refused. Windows has neither user ids nor mode bits here, so there only
 * "a folder" is required. "missing" when nothing is there.
 */
export function folderProblem(dir, { strict = false } = {}) {
  let st;
  try { st = strict ? lstatSync(dir) : statSync(dir); } catch (e) { return e?.code === "ENOENT" ? "missing" : `it could not be read (${e?.code || e?.message})`; }
  if (st.isSymbolicLink()) return "it is a symbolic link";
  if (!st.isDirectory()) return "it is not a folder";
  const uid = ownUid();
  if (uid != null && st.uid !== uid) return "it belongs to another user";
  if (!IS_WINDOWS && (st.mode & (strict ? 0o022 : 0o002))) return strict ? "other users can write to it" : "every user can write to it";
  return null;
}

const writable = (dir) => { try { accessSync(dir, constants.W_OK); return true; } catch { return false; } };
/** True when `dir` could be made: its nearest existing parent can be written. */
function makeable(dir) {
  for (let at = dirname(dir), prev = dir; at !== prev; prev = at, at = dirname(at)) {
    if (existsSync(at)) return statSync(at).isDirectory() && writable(at);
  }
  return false;
}
/**
 * Whether `dir` serves as the folder: { ok } or { why }. With `create` the
 * folder is made (mode 0700) when missing and judged after; without it
 * nothing is written, and a missing folder serves when it could be made.
 * `check` is folderProblem's reading, or null for none (a folder the user
 * named in AGENT402_OUTPUT_DIR is used as set).
 */
function judgeFolder(dir, { create, check }) {
  let problem = check ? folderProblem(dir, check) : (existsSync(dir) ? null : "missing");
  if (problem === "missing") {
    if (!create) return makeable(dir) ? { ok: true } : { why: `${dir} could not be written` };
    try { mkdirSync(dir, { recursive: true, mode: 0o700 }); } catch { return { why: `${dir} could not be written` }; }
    problem = check ? folderProblem(dir, check) : null;
  }
  if (problem) return { why: `${dir} is not a private folder of this user (${problem})`, shared: true };
  if (!statSync(dir).isDirectory() || !writable(dir)) return { why: `${dir} could not be written` };
  return { ok: true };
}

/** The first candidate folder that can be made and written and that this
 *  user controls (folderProblem, the home reading), or null. */
export function writableOutputDir(candidates) {
  for (const dir of candidates) if (judgeFolder(dir, { create: true, check: {} }).ok) return dir;
  return null;
}

function outputDirChoice({ env, home, tmp, create, platform, knownFolder }) {
  const own = String(env[OUTPUT_DIR_ENV] || "").trim();
  const found = downloadsFolder({ env, home, ...(platform ? { platform } : {}), ...(knownFolder ? { knownFolder } : {}) });
  const downloads = found.dir;
  const named = found.how === "the home folder" ? "the Downloads folder" : `the Downloads folder (${found.how})`;
  const temp = join(tmp, "agent402");
  const first = own ? { dir: resolve(own), source: OUTPUT_DIR_ENV, reason: `${OUTPUT_DIR_ENV} is set`, check: null }
    : existsSync(downloads) ? { dir: join(downloads, "agent402"), source: "downloads", reason: `${named} ${downloads} exists`, check: {} }
    : null;
  let why = first ? null : `no Downloads folder was found at ${downloads}`;
  if (first) {
    const j = judgeFolder(first.dir, { create, check: first.check });
    if (j.ok) return { dir: first.dir, source: first.source, reason: first.reason, check: first.check };
    why = j.why;
  }
  const t = judgeFolder(temp, { create, check: { strict: true } });
  if (t.ok) return { dir: temp, source: "temp", reason: `the OS temp folder, because ${why}`, check: { strict: true } };
  if (t.shared) {
    // Another user's folder (or one others can write) is never used: a new
    // private folder is made beside it, with a random name, mode 0700.
    const because = `the OS temp folder, because ${why}, and ${t.why}`;
    if (!create) return makeable(join(tmp, "agent402-x")) ? { dir: null, source: "temp", reason: `${because}, so a new private folder (agent402-...) will be made in ${tmp} for the first media answer` }
      : { dir: null, source: "none", reason: `no folder could be written (${because}, and ${tmp} could not be written either), so media is returned inline` };
    try {
      const made = mkdtempSync(join(tmp, "agent402-"));
      if (!folderProblem(made, { strict: true }) && writable(made)) return { dir: made, source: "temp", reason: `${because}, so a new private folder was made`, check: { strict: true } };
    } catch { /* below */ }
    return { dir: null, source: "none", reason: `no folder could be written (${because}, and no private folder could be made in ${tmp}), so media is returned inline` };
  }
  return { dir: null, source: "none", reason: `no folder could be written (${why}, and ${temp} could not be written either), so media is returned inline` };
}

/**
 * The folder media answers are written to, and why it was chosen, made when
 * missing: AGENT402_OUTPUT_DIR as set, else agent402 in the user's
 * Downloads folder (downloadsFolder) when it exists and the folder is this user's, else agent402 in the OS
 * temp folder when it is a private folder of this user, else a new private
 * folder made there (agent402-<random>). `source` is "AGENT402_OUTPUT_DIR",
 * "downloads", "temp" or "none" (no folder could be written, so media is
 * returned inline); `reason` says it in words. `check` is the folderProblem
 * reading the folder was judged by (null for AGENT402_OUTPUT_DIR, used as
 * set), which saveMedia judges it by again before each write.
 */
export function chooseOutputDir({ env = process.env, home = homedir(), tmp = tmpdir(), platform, knownFolder } = {}) {
  return outputDirChoice({ env, home, tmp, create: true, platform, knownFolder });
}
/**
 * The same choice read without writing anything (for a read-only report):
 * which folder would be used and why. `dir` is null with source "temp" when a
 * new private folder would be made, since its name is chosen when it is.
 */
export function plannedOutputDir({ env = process.env, home = homedir(), tmp = tmpdir(), platform, knownFolder } = {}) {
  return outputDirChoice({ env, home, tmp, create: false, platform, knownFolder });
}

const part = (s, max) => String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, max);

/** A file name made only from [a-z0-9-.], at most 100 characters. */
export function mediaFileName({ slug, field, contentType, now = new Date() }) {
  const stamp = now.toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);
  const ext = EXT[bareType(contentType)] || "bin";
  const base = [part(slug, 40) || "result", part(field, 24), stamp, randomBytes(4).toString("hex")].filter(Boolean).join("-");
  return `${base}.${ext}`;
}

/** True when `path` names an entry inside the folder `root` (both resolved).
 *  A filesystem root ("/", "D:\\") already ends with the separator. */
export function landsInside(root, path, separator = sep) {
  const prefix = root.endsWith(separator) ? root : root + separator;
  return path.length > prefix.length && path.startsWith(prefix);
}

/** Thrown by saveMedia when the folder no longer passes the reading it was
 *  chosen by: the caller chooses again. */
export const FOLDER_CHANGED = "AGENT402_FOLDER_CHANGED";

/** Write `buf` into `dir` under a made name; returns { path, bytes, contentType }.
 *  With `check` (the folderProblem reading the folder was chosen by), the
 *  folder is judged again right before the write: a folder in the shared
 *  temp folder that was removed and replaced (a symbolic link, another
 *  user's folder, one others can write) is never written to. */
export function saveMedia(buf, { dir, slug, field = "", contentType, check = null }) {
  const type = bareType(contentType) || sniffType(buf) || "application/octet-stream";
  const root = resolve(dir);
  if (check) {
    const problem = folderProblem(root, check);
    if (problem) throw Object.assign(new Error(`the output folder ${root} is no longer a private folder of this user (${problem})`), { code: FOLDER_CHANGED });
  }
  const path = resolve(root, mediaFileName({ slug, field, contentType: type }));
  if (!landsInside(root, path)) throw new Error("refused a media file name outside the output folder");
  writeFileSync(path, buf, { mode: 0o600, flag: "wx" });
  return { path, bytes: buf.length, contentType: type };
}

const B64 = /^[A-Za-z0-9+/]+={0,2}$/;
const B64URL = /^[A-Za-z0-9_-]+={0,2}$/;
const DATA_URI = /^data:([a-z]+\/[a-z0-9.+-]+)(?:;[a-z0-9=._-]+)*;base64,/i;
const TYPE_KEYS = ["contentType", "content_type", "mimeType", "mime_type", "mediaType", "media_type"];

/** The media a string field holds, as { buf, contentType }, or null. A field
 *  counts when it is long, is base64 (or a base64 data: URI), and its type is
 *  media: named by the data: URI, by its own first bytes, or (for a field
 *  whose name reads as media) by a sibling content-type or format field. */
export function mediaOfField(value, siblings = {}, { minChars = LARGE_BASE64_CHARS, field = "" } = {}) {
  if (typeof value !== "string" || value.length < minChars) return null;
  let body = value, declared = null;
  const m = DATA_URI.exec(value.slice(0, 200));
  if (m) { declared = m[1].toLowerCase(); body = value.slice(m[0].length); }
  if (!(B64.test(body) || B64URL.test(body))) return null;
  const buf = Buffer.from(body, B64.test(body) ? "base64" : "base64url");
  if (!buf.length) return null;
  const sniffed = sniffType(buf);
  // A sibling field describes the object, not each field in it, so it names
  // this field's type only when the field's own name reads as media and its
  // first bytes do not say otherwise.
  if (!declared && MEDIA_FIELD.test(field) && !sniffed) {
    for (const k of TYPE_KEYS) if (typeof siblings[k] === "string" && isMediaType(siblings[k])) { declared = bareType(siblings[k]); break; }
    if (!declared && typeof siblings.format === "string") declared = FORMAT_TYPES[siblings.format.trim().toLowerCase()] || null;
  }
  const type = declared && isMediaType(declared) ? declared : sniffed;
  return type && isMediaType(type) ? { buf, contentType: type } : null;
}
const MEDIA_FIELD = /audio|image|img|video|picture|photo|png|jpe?g|webp|mp3|mp4|wav|pdf|^data$|b64|base64|bytes/i;

/** A copy of `doc` in which each large base64 media field is replaced by
 *  { savedTo, bytes, contentType }, with the list of files written.
 *  `save(buf, { field, contentType })` writes one and returns { path, bytes, contentType }. */
export function extractMediaFields(doc, save, opts = {}) {
  const files = [];
  const walk = (v, key, depth) => {
    if (depth > MAX_WALK_DEPTH || v == null || typeof v !== "object") return v;
    if (Array.isArray(v)) return v.map((x) => walk(x, key, depth + 1));
    const out = {};
    for (const [k, x] of Object.entries(v)) {
      const media = files.length < MAX_FILES_PER_ANSWER ? mediaOfField(x, v, { ...opts, field: k }) : null;
      if (media) {
        const f = save(media.buf, { field: k, contentType: media.contentType });
        files.push({ field: k, ...f });
        out[k] = { savedTo: f.path, bytes: f.bytes, contentType: f.contentType };
      } else out[k] = walk(x, k, depth + 1);
    }
    return out;
  };
  return { value: walk(doc, "", 0), files };
}

/** The line a tool result carries for one saved file. */
export const savedLine = (f) => `Saved ${f.contentType} (${f.bytes.toLocaleString("en-US")} bytes) to ${f.path}`;
