// Reading an NDJSON object line by line (the restore scripts).

/** The lines of an NDJSON object, one at a time. Bytes are cut at each line
 *  feed (no UTF-8 sequence holds one) and only that line becomes a string: a
 *  whole table can be longer than the longest string the runtime makes. */
export function* linesOf(source) {
  const b = Buffer.isBuffer(source) ? source : Buffer.from(String(source), "utf8");
  for (let from = 0; from < b.length;) {
    const at = b.indexOf(10, from), end = at < 0 ? b.length : at;
    yield b.toString("utf8", from, end);
    from = end + 1;
  }
}
