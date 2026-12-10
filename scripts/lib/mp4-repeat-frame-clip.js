// A hostile MP4 for the video-join suite: N samples that all point at ONE
// large sample (a filler NAL of `nalBytes` plus the source's first IDR frame),
// so the file is small but a stream copy writes N times the sample. Built from
// a real H.264 MP4 (its stsd box), the way a crafted clip on a seller's host
// would be. Pure: bytes in, bytes out.
const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32BE(n >>> 0); return b; };
const u16 = (n) => { const b = Buffer.alloc(2); b.writeUInt16BE(n); return b; };
const box = (type, ...parts) => { const payload = Buffer.concat(parts); return Buffer.concat([u32(8 + payload.length), Buffer.from(type, "latin1"), payload]); };
const full = (type, v, f, ...parts) => box(type, u32((v << 24) | f), ...parts);
function* boxes(b, off, end) {
  while (off + 8 <= end) { const size = b.readUInt32BE(off); const type = b.toString("latin1", off + 4, off + 8); yield { type, off, size }; if (size < 8) return; off += size; }
}
function find(b, path, off = 0, end = b.length) {
  for (const x of boxes(b, off, end)) {
    if (x.type !== path[0]) continue;
    if (path.length === 1) return x;
    return find(b, path.slice(1), x.off + 8 + (x.type === "stsd" ? 8 : 0), x.off + x.size);
  }
  return null;
}
const STBL = ["moov", "trak", "mdia", "minf", "stbl"];
const matrix = Buffer.concat([0x10000, 0, 0, 0, 0x10000, 0, 0, 0, 0x40000000].map(u32));

/** The crafted clip: `samples` samples, each `nalBytes` of filler plus an IDR frame. */
export function repeatFrameClip(src, { samples = 170, nalBytes = 11_000_000 } = {}) {
  const sect = (name) => { const x = find(src, [...STBL, name]); return src.subarray(x.off, x.off + x.size); };
  const stsd = sect("stsd"), sz = sect("stsz"), co = sect("stco");
  const fixed = sz.readUInt32BE(12);
  const firstSize = fixed === 0 ? sz.readUInt32BE(20) : fixed;
  const firstOff = co.readUInt32BE(16);
  const idr = src.subarray(firstOff, firstOff + firstSize);
  const sample = Buffer.concat([u32(nalBytes), Buffer.from([0x0c]), Buffer.alloc(nalBytes - 1, 0xff), idr]);
  const ftyp = box("ftyp", Buffer.from("isom"), u32(512), Buffer.from("isomiso2avc1mp41"));
  const mdat = box("mdat", sample);
  const dataOff = ftyp.length + 8;
  const TS = 1000, dur = samples;
  const mvhd = full("mvhd", 0, 0, u32(0), u32(0), u32(TS), u32(dur), u32(0x00010000), u16(0x0100), Buffer.alloc(10), matrix, Buffer.alloc(24), u32(2));
  const tkhd = full("tkhd", 0, 3, u32(0), u32(0), u32(1), u32(0), u32(dur), Buffer.alloc(8), Buffer.alloc(8), matrix, u32(320 << 16), u32(180 << 16));
  const mdhd = full("mdhd", 0, 0, u32(0), u32(0), u32(TS), u32(dur), u16(0x55c4), u16(0));
  const hdlr = full("hdlr", 0, 0, u32(0), Buffer.from("vide"), Buffer.alloc(12), Buffer.from("v\0"));
  const vmhd = full("vmhd", 0, 1, Buffer.alloc(8));
  const dinf = box("dinf", full("dref", 0, 0, u32(1), full("url ", 0, 1)));
  const stts = full("stts", 0, 0, u32(1), u32(samples), u32(1));
  const stsc = full("stsc", 0, 0, u32(1), u32(1), u32(1), u32(1));
  const stsz = full("stsz", 0, 0, u32(0), u32(samples), ...Array.from({ length: samples }, () => u32(sample.length)));
  const stco = full("stco", 0, 0, u32(samples), ...Array.from({ length: samples }, () => u32(dataOff)));
  const moov = box("moov", mvhd, box("trak", tkhd, box("mdia", mdhd, hdlr, box("minf", vmhd, dinf, box("stbl", stsd, stts, stsc, stsz, stco)))));
  return Buffer.concat([ftyp, mdat, moov]);
}
