// A zip of the members given ({ name, text, stored, claimSize }), as the
// Federal Reserve Board serves a release's XML file: deflated (or stored)
// members, sizes in the central directory (`claimSize` overrides the
// uncompressed size it lists).
import zlib from "node:zlib";

function crc32(buf) {
  let crc = 0xffffffff;
  for (const b of buf) { crc ^= b; for (let k = 0; k < 8; k++) crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1; }
  return (crc ^ 0xffffffff) >>> 0;
}

export function buildZip(members) {
  const locals = [], centrals = [];
  let offset = 0;
  for (const m of members) {
    const name = Buffer.from(m.name), raw = Buffer.isBuffer(m.text) ? m.text : Buffer.from(m.text), method = m.stored ? 0 : 8;
    const data = m.stored ? raw : zlib.deflateRawSync(raw);
    const loc = Buffer.alloc(30);
    loc.writeUInt32LE(0x04034b50, 0); loc.writeUInt16LE(20, 4); loc.writeUInt16LE(method, 8); loc.writeUInt32LE(crc32(raw), 14);
    loc.writeUInt32LE(data.length, 18); loc.writeUInt32LE(raw.length, 22); loc.writeUInt16LE(name.length, 26);
    const cen = Buffer.alloc(46);
    cen.writeUInt32LE(0x02014b50, 0); cen.writeUInt16LE(20, 4); cen.writeUInt16LE(20, 6); cen.writeUInt16LE(method, 10); cen.writeUInt32LE(crc32(raw), 16);
    cen.writeUInt32LE(data.length, 20); cen.writeUInt32LE(m.claimSize ?? raw.length, 24); cen.writeUInt16LE(name.length, 28); cen.writeUInt32LE(offset, 42);
    locals.push(Buffer.concat([loc, name, data])); centrals.push(Buffer.concat([cen, name]));
    offset += locals.at(-1).length;
  }
  const cd = Buffer.concat(centrals), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(members.length, 8); end.writeUInt16LE(members.length, 10); end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}
