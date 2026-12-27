// Runs one documentation snippet (a .mjs file) and prints how it ended as one
// JSON line on stdout: { ok } or { ok: false, name, code, reason, status,
// message }. The suite (scripts/test-skill-snippets.js) classifies the end.
import { pathToFileURL } from "node:url";

const MARK = "__SNIPPET_RESULT__";
try {
  await import(pathToFileURL(process.argv[2]).href);
  console.log(`${MARK}${JSON.stringify({ ok: true })}`);
} catch (e) {
  console.log(`${MARK}${JSON.stringify({ ok: false, name: e?.name ?? null, code: e?.code ?? null, reason: e?.reason ?? null, status: e?.status ?? null, message: String(e?.message ?? e).slice(0, 600) })}`);
}
// A snippet may leave a client's sockets open: the result is printed, end here.
process.exit(0);
