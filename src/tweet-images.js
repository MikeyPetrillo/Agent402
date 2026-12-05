// The images the post queue attaches (src/tweet-queue.js), in the shared state
// store: one index document, and one document per image holding its bytes.
// Without a state database both are private files beside the queue's state
// file. An operator route stores them; nothing public reads them.
//
// An image is stored in three steps, so a crash at any point leaves an index
// entry that can be stored again or expires: its place in the index is taken
// (the limit of MAX_IMAGES is decided there, in one conditional write), the
// bytes are written, and the entry is marked ready. Only a ready entry whose
// bytes match its hash is ever posted.
import { createHash } from "node:crypto";
import { unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { sniffImageFormat } from "./inline-image.js";
import { SKIP_UPDATE, createJsonDocument } from "./json-document.js";
import { privateReadText, privateWriteAtomic } from "./private-file.js";
import { documents, stateDbEnabled } from "./state-db.js";
import { isWholeImage } from "./tools/image-headers.js";

export const MAX_IMAGE_BYTES = 5_000_000; // X's limit for an image
export const MAX_IMAGES = 40;
export const IMAGE_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
export const INDEX_DOC_NAME = "tweet-images.json";
const TYPES = { png: "image/png", jpeg: "image/jpeg" };
const REFRESH_MS = 5_000;
const sha256 = (b) => createHash("sha256").update(b).digest("hex");
const blobName = (id) => `tweet-image-${id}.json`;
const refuse = (status, error) => ({ ok: false, status, error });

/** @param {object} o
 *  @param {string|null} o.storePath  the queue's state file: the images sit beside it when there is no database */
export function createTweetImages({ storePath = null, now = () => Date.now(), log = console.log } = {}) {
  const usePg = stateDbEnabled();
  if (!usePg && !storePath) return null;
  const dir = storePath ? dirname(storePath) : null;
  const doc = createJsonDocument({ name: INDEX_DOC_NAME, file: usePg ? null : join(dir, INDEX_DOC_NAME), importFromFile: false, writeThroughFiles: false, log });
  const blobs = usePg ? {
    read: async (id) => (await documents.get(blobName(id)))?.body?.data ?? null,
    write: (id, data) => documents.put(blobName(id), { data }),
    del: (id) => documents.del(blobName(id)),
  } : {
    read: async (id) => privateReadText(join(dir, blobName(id))),
    write: async (id, data) => privateWriteAtomic(join(dir, blobName(id)), data),
    del: async (id) => { try { unlinkSync(join(dir, blobName(id))); } catch (e) { if (e?.code !== "ENOENT") throw e; } },
  };
  // The last index read or written here, for the synchronous status reads.
  let mirror = { images: null, failed: false, at: 0 };
  let refreshing = null;
  const take = (r) => {
    const body = r.ok ? r.body ?? { images: {} } : null;
    const images = body && body.images && typeof body.images === "object" ? body.images : null;
    mirror = { images, failed: !images, at: Date.now() };
    return images;
  };
  const readIndex = async () => take(await doc.read({ quiet: true }));
  async function change(fn) {
    const r = await doc.update((b) => fn(b.images), { fallback: { images: {} } });
    if (!r.ok) return false;
    take(r);
    return true;
  }
  // One store or sweep at a time in this process.
  let chain = Promise.resolve();
  const serial = (fn) => { const run = chain.then(fn); chain = run.catch(() => {}); return run; };
  const stateOf = (e) => (!e || !e.ready ? "missing" : e.refused ? "refused" : "stored");

  return {
    /** Read the index again (at most every few seconds unless forced). */
    refresh(force = false) {
      if (!force && Date.now() - mirror.at < REFRESH_MS) return Promise.resolve();
      refreshing ??= readIndex().catch(() => { mirror = { images: null, failed: true, at: Date.now() }; }).finally(() => { refreshing = null; });
      return refreshing;
    },
    /** "stored" | "missing" | "refused" | "unreadable" | "unknown" (not read yet), from the last read. */
    state(id) {
      if (mirror.failed) return "unreadable";
      return mirror.images ? stateOf(Object.hasOwn(mirror.images, id) ? mirror.images[id] : null) : "unknown";
    },
    /** The image to post: { state: "stored", bytes, type, sha256 }, or only the state that keeps it from being posted. */
    async get(id) {
      try {
        const images = await readIndex();
        if (!images) return { state: "unreadable" };
        const e = Object.hasOwn(images, id) ? images[id] : null;
        if (stateOf(e) !== "stored") return { state: stateOf(e) };
        const data = await blobs.read(id);
        const bytes = Buffer.from(String(data ?? ""), "base64");
        return sha256(bytes) === e.sha256 ? { state: "stored", bytes, type: e.type, sha256: e.sha256 } : { state: "missing" };
      } catch { return { state: "unreadable" }; }
    },
    /** Store (or replace) an image. `expired(id, entry)` names the ones to remove first. */
    put: (id, bytes, expired) => serial(async () => {
      if (!IMAGE_ID_RE.test(String(id))) return refuse(400, "the image id is 1 to 64 lowercase letters, digits and dashes");
      if (!Buffer.isBuffer(bytes) || !bytes.length) return refuse(400, "send the image's bytes as the request body");
      if (bytes.length > MAX_IMAGE_BYTES) return refuse(413, `an image is at most ${MAX_IMAGE_BYTES} bytes`);
      const format = sniffImageFormat(bytes);
      const type = TYPES[format];
      if (!type) return refuse(415, "the image must be a PNG or a JPEG");
      if (!await isWholeImage(bytes, format)) return refuse(415, "the image is cut short, damaged, or followed by other data; export it again");
      const entry = { type, bytes: bytes.length, sha256: sha256(bytes), at: now() };
      const unavailable = refuse(503, "the image could not be stored; send it again");
      let full = false;
      try {
        await sweep(expired);
        if (!await change((images) => {
          full = !Object.hasOwn(images, id) && Object.keys(images).length >= MAX_IMAGES;
          if (full) return SKIP_UPDATE;
          images[id] = { ...entry, ready: false };
        })) return unavailable;
        if (full) return refuse(409, `${MAX_IMAGES} images are stored already`);
        await blobs.write(id, bytes.toString("base64"));
        if (!await change((images) => { images[id] = { ...entry, ready: true }; })) return unavailable;
      } catch { return unavailable; }
      return { ok: true, status: 200, id, type, bytes: entry.bytes, sha256: entry.sha256 };
    }),
    /** X refused these bytes: they are not sent again until the image is stored again. */
    markRefused: (id, sha) => change((images) => { if (images[id]?.sha256 === sha) images[id].refused = true; else return SKIP_UPDATE; }),
    sweep: (expired) => serial(() => sweep(expired)),
  };

  // The bytes go first: a crash between the two leaves an entry the next sweep takes.
  async function sweep(expired) {
    const images = expired ? await readIndex() : null;
    const gone = Object.keys(images || {}).filter((id) => expired(id, images[id]));
    for (const id of gone) await blobs.del(id);
    if (gone.length) await change((now_) => { for (const id of gone) if (now_[id]?.at === images[id].at) delete now_[id]; });
    return gone.length;
  }
}
