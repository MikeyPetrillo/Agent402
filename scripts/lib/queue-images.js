// Whole images for the post queue's suites: a PNG padded to any size with one
// private chunk, and a JPEG from the repository's fixtures.
import { readFileSync } from "node:fs";
import { crc32 } from "node:zlib";
import { examplePngBase64 } from "../../src/tools/image-size.js";

export const PNG = Buffer.from(examplePngBase64(), "base64");
export const JPEG = readFileSync(new URL("../../assets/fixtures/sample-photo.jpg", import.meta.url));
/** The PNG with `n` more bytes of data in a chunk no decoder reads. */
export function paddedPng(n) {
  const chunk = Buffer.alloc(n + 12, 5);
  chunk.writeUInt32BE(n, 0);
  chunk.write("paDd", 4, "latin1");
  chunk.writeUInt32BE(crc32(chunk.subarray(4, n + 8)), n + 8);
  return Buffer.concat([PNG.subarray(0, PNG.length - 12), chunk, PNG.subarray(PNG.length - 12)]);
}
