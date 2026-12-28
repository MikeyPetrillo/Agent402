// Whether a JSON answer holds a file: its bytes as base64 or a data: address in
// one of its fields (a Word document, a picture, speech). A run started from
// one of our pages keeps such an answer as long as any other file, KEPT_FILE_MS,
// and not as long as an answer in words (what /privacy says of both).

/** How long a page run's file is kept, wherever it is kept. */
export const KEPT_FILE_MS = 3 * 60_000;

const DATA_RE = /^data:[a-z]+\/[a-z0-9.+-]+;base64,/i;
const BASE64_RE = /^[A-Za-z0-9+/_-]+={0,2}$/;
// PNG, JPEG, GIF, PDF, and a zip (Word, Excel and PowerPoint files are zips).
const MAGIC = ["iVBORw0KGgo", "/9j/", "R0lGOD", "JVBERi0", "UEsDB"];
const NAMED = ["contentType", "mimeType", "filename", "fileName", "mediaType"];
const MIN_CHARS = 60, UNNAMED_CHARS = 2000, MAX_DEPTH = 12, MAX_NODES = 100_000;

function fileText(s, named) {
  if (s.length < MIN_CHARS) return false;
  if (DATA_RE.test(s.slice(0, 200))) return true;
  if (!named && s.length < UNNAMED_CHARS && !MAGIC.some((m) => s.startsWith(m))) return false;
  return BASE64_RE.test(/[\r\n]/.test(s) ? s.replace(/[\r\n]+/g, "") : s);
}

/** True when `value` (a JSON answer) carries a file's bytes. */
export function holdsFile(value) {
  let nodes = 0;
  const walk = (v, depth, named) => {
    if (typeof v === "string") return fileText(v, named);
    if (v === null || typeof v !== "object" || depth > MAX_DEPTH || ++nodes > MAX_NODES) return false;
    if (Array.isArray(v)) return v.some((x) => walk(x, depth + 1, named));
    const own = NAMED.some((k) => typeof v[k] === "string");
    return Object.keys(v).some((k) => walk(v[k], depth + 1, own));
  };
  return walk(value, 0, false);
}
