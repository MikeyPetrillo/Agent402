// Parses filer-written EDGAR documents for edgar-offthread.js: a long-lived
// worker that answers one job at a time. A job carries the document as a
// transferred byte buffer (decoded here as Response.text() decodes: UTF-8, a
// leading byte-order mark dropped) or as a string, and names its op:
//   infoTable   13F information table rows, posted ROWS_PER_MESSAGE at a time
//               so no single message costs the serving thread a long decode
//   filingText  dossier-kit's readable text of a primary document
//   docToText   filing-watch-kit's readable text of a primary document
// Every answer carries the job id; a failure posts `error`.
import { parentPort } from "node:worker_threads";
import { parse13fInformationTable } from "./edgar-xml.js";
import { filingText, docToText } from "./edgar-doc-text.js";

const UTF8 = new TextDecoder("utf-8");
export const ROWS_PER_MESSAGE = 2_000;

function textOf(msg) {
  if (msg.ab instanceof ArrayBuffer) return UTF8.decode(new Uint8Array(msg.ab));
  return typeof msg.text === "string" ? msg.text : "";
}

parentPort.on("message", (msg) => {
  const id = msg?.id;
  try {
    const text = textOf(msg || {});
    if (msg.op === "infoTable") {
      const rows = parse13fInformationTable(text, msg.reportDate, { maxRows: Number(msg.maxRows) || Infinity });
      for (let i = 0; i < rows.length; i += ROWS_PER_MESSAGE) parentPort.postMessage({ id, rows: rows.slice(i, i + ROWS_PER_MESSAGE) });
      parentPort.postMessage({ id, done: true, count: rows.length });
    } else if (msg.op === "filingText") {
      parentPort.postMessage({ id, done: true, text: filingText(text) });
    } else if (msg.op === "docToText") {
      parentPort.postMessage({ id, done: true, text: docToText(text) });
    } else {
      parentPort.postMessage({ id, error: "unknown op" });
    }
  } catch (e) {
    parentPort.postMessage({ id, error: String(e?.message || e).slice(0, 200) });
  }
});
