// Local image files as tool input. A tool field whose published inputSchema
// takes an image inline (its description says base64 or a data: URL and names
// an image) also takes a local file here: `file:///abs/path.png`, or a plain
// absolute path. The package reads the file and sends it as a data: URL, before
// the call is priced, signed or paid.
//
// Only files inside the allowed folders are read:
//   - the media folder (AGENT402_OUTPUT_DIR, or the folder ./media-output.js
//     chose), so an image one tool wrote can be sent to the next;
//   - the process's working folder, unless it is the filesystem root or the
//     home folder itself (a desktop app starts its servers in "/");
//   - each absolute folder in AGENT402_INPUT_DIRS (separated by the platform's
//     path list separator, ":" or ";"); the filesystem root is never one.
// A file is read only when its real path (every symbolic link resolved) lies
// inside the real path of an allowed folder, it is a regular file, it holds a
// PNG, JPEG, WebP or GIF image by its first bytes, and it fits the size cap.
// A path with a ".." segment is refused as written. A refusal names its reason
// and never another path; file contents are never logged.
import { resolve, isAbsolute, sep, delimiter, parse as parsePath, win32 } from "node:path";
import { realpathSync, lstatSync, openSync, fstatSync, readSync, closeSync, constants } from "node:fs";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { landsInside } from "./media-output.js";

export const INPUT_DIRS_ENV = "AGENT402_INPUT_DIRS";
/** Read cap when the server publishes no body limit for the route (decoded bytes). */
export const DEFAULT_MAX_FILE_BYTES = 8 * 1024 * 1024;
/** Never read more than this, whatever a server publishes. */
export const HARD_MAX_FILE_BYTES = 32 * 1024 * 1024;
/** The longest value read as a plain path (PATH_MAX on Linux). */
const MAX_PATH_CHARS = 4096;
export const LOCAL_IMAGE_TYPES = ["image/png", "image/jpeg", "image/webp", "image/gif"];

const IMAGE_WORD = /(image|picture|photo|png|jpe?g|webp|gif)/i;
const INLINE_WORD = /(base64|data:\s*url|data url|data uri)/i;
const isStringSchema = (s) => s && typeof s === "object" && (s.type === "string" || (Array.isArray(s.type) && s.type.includes("string")));
const stringish = (s) => isStringSchema(s) || (s?.type === "array" && isStringSchema(s.items))
  || (Array.isArray(s?.oneOf) && s.oneOf.length > 0 && s.oneOf.every(stringish))
  || (Array.isArray(s?.anyOf) && s.anyOf.length > 0 && s.anyOf.every(stringish));

/** True when a property schema takes an image inline: a string (or a list of
 *  strings) its description says may be base64 or a data: URL, of an image. */
export function isImageInputSchema(name, schema) {
  if (!schema || typeof schema !== "object" || !stringish(schema)) return false;
  const d = String(schema.description || "");
  return INLINE_WORD.test(d) && (IMAGE_WORD.test(d) || IMAGE_WORD.test(String(name)));
}

/** The names of `tool`'s fields that take an image: each property its
 *  inputSchema marks so (isImageInputSchema), and the other names the service
 *  accepts for one (`inputAliases`). Empty for a GET: a file never rides a query. */
export function imageFieldsOf(tool) {
  const out = new Set();
  if (!tool || tool.method === "GET") return out;
  const props = tool.inputSchema?.properties;
  if (!props || typeof props !== "object") return out;
  for (const [k, s] of Object.entries(props)) {
    if (!isImageInputSchema(k, s)) continue;
    out.add(k);
    for (const alt of tool.inputAliases?.[k] ?? []) if (typeof alt === "string" && alt) out.add(alt);
  }
  return out;
}

const fsRoot = (p) => parsePath(p).root === p;
function realDir(p) {
  try { const r = realpathSync(p); return lstatSync(r).isDirectory() ? r : null; } catch { return null; }
}

/**
 * The folders local files are read from: [{ folder, real, source }], and the
 * ones set but not used, [{ folder, source, why }]. `mediaDir` is the media
 * folder (null when none is chosen yet or media is inline).
 */
export function inputRoots({ env = process.env, cwd = process.cwd(), home = homedir(), mediaDir = null } = {}) {
  const roots = [], ignored = [];
  const homeReal = realDir(home);
  const add = (folder, source, { allowHome = true } = {}) => {
    if (!folder) return;
    if (!isAbsolute(folder)) { ignored.push({ folder, source, why: "not an absolute path" }); return; }
    const abs = resolve(folder);
    const real = realDir(abs);
    if (!real) { ignored.push({ folder: abs, source, why: "not an existing folder" }); return; }
    if (fsRoot(real)) { ignored.push({ folder: abs, source, why: "the filesystem root is never an allowed folder" }); return; }
    if (!allowHome && homeReal && real === homeReal) { ignored.push({ folder: abs, source, why: "the home folder itself is allowed only when named in AGENT402_INPUT_DIRS" }); return; }
    if (roots.some((r) => r.real === real)) return;
    roots.push({ folder: abs, real, source });
  };
  add(mediaDir, "media folder");
  add(cwd, "working folder", { allowHome: false });
  for (const d of String(env[INPUT_DIRS_ENV] || "").split(delimiter).map((x) => x.trim()).filter(Boolean)) add(d, INPUT_DIRS_ENV);
  return { roots, ignored };
}

/** A refusal: a reason that names no path but the caller's own field. */
export class LocalFileRefusal extends Error {}
const refuse = (why) => { throw new LocalFileRefusal(why); };

const DOT_DOT = /(^|[\\/])\.\.([\\/]|$)/;
const WINDOWS_PATH = /^(?:[a-zA-Z]:[\\/]|\\\\)/;
const B64 = /^[A-Za-z0-9+/]+={0,2}$/;

/** Whether a string is inline image base64 (bare JPEG base64 begins with "/9j/"). */
function isImageBase64(s) {
  if (s.length < 8 || !B64.test(s)) return false;
  return sniffImage(Buffer.from(s.slice(0, 64), "base64")) !== null;
}

/**
 * What a field value names: null (not a local file: an https URL, a data: URL,
 * base64, anything else, sent as given), or the absolute path it names. A
 * value that is a file reference this package will not read throws a
 * LocalFileRefusal.
 */
export function localFileRef(value, { platform = process.platform } = {}) {
  if (typeof value !== "string") return null;
  const v = value.trim();
  if (/^file:/i.test(v)) {
    if (v.includes("\0")) refuse("the file URL holds a NUL character");
    if (DOT_DOT.test(v.replace(/%2e/gi, ".").replace(/%2f/gi, "/").replace(/%5c/gi, "\\"))) refuse("the file URL has a \"..\" segment; name the file by its full path");
    let url;
    try { url = new URL(v); } catch { refuse("the file URL could not be read"); }
    // The URL parser reads file://localhost/ as no host.
    if (url.hostname) refuse("the file URL names another host; only a file on this computer is read");
    if (url.search || url.hash) refuse("the file URL carries a query or fragment");
    if (platform !== "win32" && /^\/[a-zA-Z]:\//.test(url.pathname)) refuse(`the file URL names a Windows path, and this server runs on ${platform}; give the file's path on this computer`);
    let p;
    try { p = fileURLToPath(url, { windows: platform === "win32" }); } catch { refuse("the file URL is not an absolute path on this computer"); }
    return checkedPath(p, platform);
  }
  if (platform === "win32") {
    if (!win32.isAbsolute(v) || !/^(?:[a-zA-Z]:[\\/]|\\\\)/.test(v)) return null;
    return checkedPath(v, platform);
  }
  if (WINDOWS_PATH.test(v)) refuse(`the value is a Windows path, and this server runs on ${platform}; give the file's path on this computer`);
  if (!v.startsWith("/") || v.length > MAX_PATH_CHARS || isImageBase64(v)) return null;
  return checkedPath(v, platform);
}
function checkedPath(p, platform) {
  if (p.includes("\0")) refuse("the path holds a NUL character");
  if (DOT_DOT.test(p)) refuse("the path has a \"..\" segment; name the file by its full path");
  return platform === "win32" ? win32.resolve(p) : resolve(p);
}

/** The image type the first bytes name (PNG, JPEG, WebP, GIF), or null. */
export function sniffImage(buf) {
  if (!buf || buf.length < 4) return null;
  const at = (i, ...b) => b.every((x, j) => buf[i + j] === x);
  const ascii = (i, s) => buf.length >= i + s.length && buf.subarray(i, i + s.length).toString("latin1") === s;
  if (at(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return "image/png";
  if (at(0, 0xff, 0xd8, 0xff)) return "image/jpeg";
  if (ascii(0, "GIF87a") || ascii(0, "GIF89a")) return "image/gif";
  if (ascii(0, "RIFF") && ascii(8, "WEBP")) return "image/webp";
  return null;
}

const OUTSIDE = "the file is not inside a folder this server may read (server.describe lists them under localFiles)";
const within = (roots, p, key) => roots.some((r) => landsInside(r[key], p, sep));

/**
 * Read the image at absolute path `p` when it lies inside `roots`: returns
 * { dataUrl, bytes, contentType }. Throws a LocalFileRefusal otherwise.
 * `afterRead` (tests only) runs after the bytes are read, before the path is
 * judged again; `beforeOpen` (tests only) runs after the path is judged and
 * before the file is opened.
 */
export function readLocalImage(p, roots, { maxBytes = DEFAULT_MAX_FILE_BYTES, overText = null, afterRead = null, beforeOpen = null } = {}) {
  if (!roots.length) refuse("no folder is allowed for local files (server.describe says why under localFiles)");
  // Judged as written first, so a path outside every folder is refused before
  // anything is read from the disk (not even whether it exists).
  if (!within(roots, p, "folder") && !within(roots, p, "real")) refuse(OUTSIDE);
  let real;
  try { real = realpathSync(p); } catch (e) { refuse(e?.code === "ENOENT" || e?.code === "ENOTDIR" ? "no such file" : "the file could not be read"); }
  if (!within(roots, real, "real")) refuse(OUTSIDE);
  let st;
  try { st = lstatSync(real); } catch { refuse("the file could not be read"); }
  if (!st.isFile()) refuse("it is not a regular file");
  const cap = Math.min(maxBytes, HARD_MAX_FILE_BYTES);
  const over = (size) => `the file is ${size.toLocaleString("en-US")} bytes, ${overText ? overText(cap) : `over the ${cap.toLocaleString("en-US")} bytes a file may be here`}`;
  if (st.size > cap) refuse(over(st.size));
  let fd;
  // O_NOFOLLOW: a last part swapped for a link since realpath is not opened.
  // O_NONBLOCK: a special file swapped in is never waited on.
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
  // A test's hook: what changes on the disk between the checks above and the open.
  if (beforeOpen) beforeOpen();
  try { fd = openSync(real, flags); } catch { refuse("the file could not be read"); }
  try {
    const f = fstatSync(fd);
    if (!f.isFile() || f.ino !== st.ino || f.dev !== st.dev) refuse("the file changed while it was read");
    if (f.size > cap) refuse(over(f.size));
    const buf = Buffer.alloc(Math.min(f.size, cap) + 1);
    let n = 0;
    for (;;) {
      let got;
      try { got = readSync(fd, buf, n, buf.length - n, null); } catch { refuse("the file could not be read"); }
      if (got === 0) break;
      n += got;
      if (n > cap) refuse(over(n));
      if (n === buf.length) break;
    }
    // A test's hook: what changes on the disk between the read and the check below.
    if (afterRead) afterRead();
    // Judged again after the read: the path still resolves inside a folder,
    // to the file that was read (a folder on the way swapped for a link
    // while it was read is refused).
    let again, now;
    try { again = realpathSync(p); now = lstatSync(again); } catch { refuse("the file changed while it was read"); }
    if (!within(roots, again, "real") || now.ino !== f.ino || now.dev !== f.dev) refuse("the file changed while it was read");
    const data = buf.subarray(0, n);
    const contentType = sniffImage(data);
    if (!contentType) refuse("the file is not a PNG, JPEG, WebP or GIF image (judged by its first bytes)");
    return { dataUrl: `data:${contentType};base64,${data.toString("base64")}`, bytes: n, contentType };
  } finally { closeSync(fd); }
}

/**
 * `args` with each local file named in an image field replaced by its data:
 * URL: { args, files: [{ field, bytes, contentType }] }, or { refusal } with
 * the reason. Fields wrapped in a plain-object `params`, `input` or `args`
 * member are read too (the service reads them there). The whole JSON body
 * must fit `maxBodyBytes` (the route's published limit) when a file was read.
 */
export function resolveLocalFiles(tool, args, { roots, maxBodyBytes = null, platform = process.platform } = {}) {
  const fields = imageFieldsOf(tool);
  if (!fields.size || !args || typeof args !== "object" || Array.isArray(args)) return { args, files: [] };
  const files = [];
  const limited = Number.isInteger(maxBodyBytes) && maxBodyBytes > 0;
  // A file's base64 is 4/3 its size, so a route's body limit holds files of
  // at most 3/4 of it, all together: each file read is held to what is left.
  let leftBytes = limited ? Math.floor(maxBodyBytes * 3 / 4) : Infinity;
  const one = (field, v) => {
    let p;
    try { p = localFileRef(v, { platform }); } catch (e) { if (e instanceof LocalFileRefusal) throw Object.assign(e, { field }); throw e; }
    if (p === null) return v;
    try {
      const body = limited ? maxBodyBytes.toLocaleString("en-US") : "";
      const overText = !limited ? null : files.length
        ? () => `and with the files before it the request is over the ${body} bytes this route takes`
        : (cap) => `over the ${cap.toLocaleString("en-US")} bytes a file may be on this route (it takes a ${body}-byte request, and base64 adds a third)`;
      if (limited && leftBytes <= 0) refuse(`with the files before it the request is over the ${body} bytes this route takes`);
      const f = readLocalImage(p, roots, { maxBytes: limited ? leftBytes : DEFAULT_MAX_FILE_BYTES, overText });
      leftBytes -= f.bytes;
      files.push({ field, bytes: f.bytes, contentType: f.contentType });
      return f.dataUrl;
    } catch (e) { if (e instanceof LocalFileRefusal) throw Object.assign(e, { field }); throw e; }
  };
  const swap = (obj) => {
    let out = obj;
    for (const k of fields) {
      if (!Object.prototype.hasOwnProperty.call(obj, k)) continue;
      const v = obj[k];
      const next = Array.isArray(v) ? v.map((x) => one(k, x)) : one(k, v);
      if (next !== v && !(Array.isArray(v) && next.every((x, i) => x === v[i]))) { if (out === obj) out = { ...obj }; out[k] = next; }
    }
    return out;
  };
  let next;
  try {
    next = swap(args);
    for (const wrap of ["params", "input", "args"]) {
      const inner = next[wrap];
      if (inner && typeof inner === "object" && !Array.isArray(inner)) {
        const swapped = swap(inner);
        if (swapped !== inner) next = { ...next, [wrap]: swapped };
      }
    }
  } catch (e) {
    if (e instanceof LocalFileRefusal) return { refusal: `field "${e.field}": ${e.message}` };
    throw e;
  }
  if (files.length && Number.isInteger(maxBodyBytes) && maxBodyBytes > 0) {
    const size = Buffer.byteLength(JSON.stringify(next));
    if (size > maxBodyBytes) return { refusal: `the request with the file${files.length > 1 ? "s" : ""} read in is ${size.toLocaleString("en-US")} bytes, over the ${maxBodyBytes.toLocaleString("en-US")} bytes this route takes` };
  }
  return { args: next, files };
}

/** What server.describe and payment.info say about local files. */
export function localFilesReport(rootsInfo, { platform = process.platform } = {}) {
  return {
    folders: rootsInfo.roots.map((r) => ({ folder: r.folder, source: r.source })),
    ...(rootsInfo.ignored.length ? { notUsed: rootsInfo.ignored } : {}),
    types: LOCAL_IMAGE_TYPES,
    how: `A tool field that takes an image (base64 or a data: URL) also takes a local file: a file:// URL or an absolute path${platform === "win32" ? "" : " on this computer"}. The file is read and sent as a data: URL before the call is priced or paid, only from these folders (symbolic links resolved), only a regular PNG, JPEG, WebP or GIF file that fits the route's body limit. Add folders with ${INPUT_DIRS_ENV} (absolute paths separated by "${delimiter}").`,
  };
}
