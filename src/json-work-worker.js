// The thread side of src/json-work.js: long JSON work off the event loop.
// Loads only what it runs, so it starts in a few tens of milliseconds.
import { parentPort } from "node:worker_threads";
import { cleanPgText } from "./pg-text.js";

const OPS = {
  /** A finished run's result as the text its record stores: its size as the
   *  caller sees it, and (within `cap`) the bytes Postgres takes. */
  result({ result, cap }) {
    const text = JSON.stringify(result);
    const bytes = Buffer.byteLength(text);
    if (bytes > cap) return { bytes, data: null };
    const clean = cleanPgText(text);
    const data = Buffer.allocUnsafeSlow(clean === text ? bytes : Buffer.byteLength(clean));
    data.write(clean);
    return { bytes, data };
  },
  /** A certificate list: how many rows it holds, and the rows up to `limit`
   *  different certificates (told apart as src/tools/network-kit2.js mapCrtSh does). */
  certs({ bytes, limit }) {
    let rows;
    try { rows = JSON.parse(new TextDecoder().decode(bytes)); } catch { return { notJson: true }; }
    if (!Array.isArray(rows)) return { notList: true };
    const seen = new Set();
    let n = 0;
    while (n < rows.length && seen.size < limit) { const r = rows[n++]; seen.add(r?.serial_number || `${r?.issuer_ca_id}-${r?.id}`); }
    return { total: rows.length, rows: rows.slice(0, n) };
  },
};

parentPort.on("message", ({ id, op, input }) => {
  try {
    const out = OPS[op](input);
    parentPort.postMessage({ id, out }, out.data ? [out.data.buffer] : []);
  } catch (e) { parentPort.postMessage({ id, error: String(e?.message || e) }); }
});
