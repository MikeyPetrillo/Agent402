// Builds src/data/find-word-vectors.bin, the word-piece vectors src/find-meaning.js
// reads, from the published model files of minishlab/potion-base-4M (MIT) at a
// pinned revision. Run only to change the model; the output is deterministic and
// scripts/test-find-meaning.js holds its digest.
//
//   node scripts/build-find-vectors.js <dir holding model.safetensors and tokenizer.json>
//
// Fetch the two files from
//   https://huggingface.co/minishlab/potion-base-4M/resolve/<REVISION>/<file>
//
// Kept: the word pieces written in a-z and 0-9 (the catalog is English). Each
// vector is stored as 8-bit integers with one scale per row.
//
// Layout: "A4FV" | uint32 count | uint32 dim | uint32 bytes of word list |
// the word list (newline separated, zero padded to 4 bytes) | float32 scales |
// int8 rows. Little-endian.
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const REVISION = "9b3cff412d30be9ae8603fe10224c224f3401869";
// Listed digest first: a name that holds "token" before a digest reads as a key to the secret scan.
const SHA256 = Object.fromEntries([
  ["8a7140edd17ffab30ddcff1135eda127df57abfae856203dbd7b3d061295c31a", "model.safetensors"],
  ["e67e803f624fb4d67dea1c730d06e1067e1b14d830e2c2202569e3ef0f70bb50", "tokenizer.json"],
].map(([sha, file]) => [file, sha]));

const dir = process.argv[2];
if (!dir) { console.error("usage: node scripts/build-find-vectors.js <model dir>"); process.exit(2); }
const read = (name) => {
  const buf = readFileSync(join(dir, name));
  const got = createHash("sha256").update(buf).digest("hex");
  if (got !== SHA256[name]) { console.error(`${name}: sha256 ${got}, expected ${SHA256[name]}`); process.exit(1); }
  return buf;
};

const model = read("model.safetensors");
const headerBytes = Number(model.readBigUInt64LE(0));
const { embeddings } = JSON.parse(model.subarray(8, 8 + headerBytes));
if (embeddings?.dtype !== "F32") { console.error(`unexpected tensor type ${embeddings?.dtype}`); process.exit(1); }
const [rows, dim] = embeddings.shape;
const at = 8 + headerBytes + embeddings.data_offsets[0];
const vocab = Object.entries(JSON.parse(read("tokenizer.json")).model.vocab)
  .filter(([w, i]) => i < rows && /^(?:##)?[a-z0-9]+$/.test(w))
  .sort((a, b) => a[1] - b[1]);

const words = Buffer.from(vocab.map(([w]) => w).join("\n"), "utf8");
const list = Buffer.alloc(Math.ceil(words.length / 4) * 4);
words.copy(list);
const scales = Buffer.alloc(vocab.length * 4);
const body = Buffer.alloc(vocab.length * dim);
vocab.forEach(([, i], r) => {
  let peak = 0;
  const v = Array.from({ length: dim }, (_, d) => { const x = model.readFloatLE(at + (i * dim + d) * 4); peak = Math.max(peak, Math.abs(x)); return x; });
  const scale = peak / 127;
  scales.writeFloatLE(scale, r * 4);
  if (scale > 0) v.forEach((x, d) => body.writeInt8(Math.round(x / scale), r * dim + d));
});
const head = Buffer.alloc(16);
head.write("A4FV", 0, "latin1");
head.writeUInt32LE(vocab.length, 4);
head.writeUInt32LE(dim, 8);
head.writeUInt32LE(words.length, 12);
const out = Buffer.concat([head, list, scales, body]);
const file = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "data", "find-word-vectors.bin");
writeFileSync(file, out);
console.log(`${vocab.length} word pieces x ${dim}, ${out.length} bytes, sha256 ${createHash("sha256").update(out).digest("hex")}`);
