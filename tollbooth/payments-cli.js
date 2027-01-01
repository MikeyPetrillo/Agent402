// `agent402-tollbooth payments`: the record of payments from a terminal, and
// the owner's own word on one whose outcome is not known.
//
//   npx agent402-tollbooth payments --config tollbooth.env --unknown
//   npx agent402-tollbooth payments mark 3fa94c0d12be settled --config tollbooth.env
//   npx agent402-tollbooth payments mark 3fa94c0d12be not-taken --config tollbooth.env
//
// A running gate holds the record, so it is asked, with TOLLBOOTH_ADMIN_TOKEN
// in a header. When none answers there and TOLLBOOTH_STATS_FILE is set, the
// file is read and written in its place. Nothing is ever sent to a payment
// service, and no money moves.
import { existsSync } from "node:fs";
import { explorerLink } from "./payments.js";
import { argumentProblem, shownValue } from "./settings.js";

export const PAYMENTS_PATH = "/__tollbooth/payments";
export const PAYMENTS_USAGE = `Usage: agent402-tollbooth payments [--unknown] [--config <file>] [--url <http://localhost:4021>]
       agent402-tollbooth payments mark <id> <settled|not-taken|undo> [--config <file>] [--url <...>]

Lists the payments this gate took (--unknown: only those whose outcome is not
known), each with a link to look it up. Look for a transfer of that amount from
the paying wallet to yours, then mark it:
  settled    the money arrived: the client gets its page when it sends the same
             payment again
  not-taken  it did not: the payment may be tried again
  undo       take your mark back, as long as it has not bought a page since

It asks the running gate, with TOLLBOOTH_ADMIN_TOKEN. With the gate stopped it
reads and writes TOLLBOOTH_STATS_FILE.`;
const fail = (message, code = 1) => Object.assign(new Error(message), { code });

/** The arguments after "payments", read. Throws with what is wrong. */
export function parsePaymentsArgs(argv) {
  const out = { mark: null, unknown: false, url: "", config: "" };
  const words = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--unknown") out.unknown = true;
    else if (a === "--url" || a === "--config") {
      const v = argv[++i];
      if (!v || v.startsWith("--")) throw fail(`${a} needs a value`, 2);
      out[a.slice(2)] = v;
    } else if (a.startsWith("-")) throw fail(`${argumentProblem(a, ["--unknown", "--url", "--config"])}\n${PAYMENTS_USAGE}`, 2);
    else words.push(a);
  }
  if (words[0] === "mark") {
    const outcome = { settled: "settled", "not-taken": "not taken", undo: "unknown" }[words[2]];
    if (words.length !== 3 || !outcome) throw fail(`payments mark takes an id and settled, not-taken or undo\n${PAYMENTS_USAGE}`, 2);
    out.mark = { id: words[1], outcome };
  } else if (words.length) throw fail(`${argumentProblem(words[0], [], ["mark"])}\n${PAYMENTS_USAGE}`, 2);
  return out;
}

/** One payment as lines of text. */
export function paymentLines(p, payTo = "") {
  const when = String(p.at || "").replace("T", " ").slice(0, 16);
  const lines = [`${p.id || "(no id)"}  ${when} UTC  ${p.outcome === "unknown" ? (p.unproven ? "NOT PROVEN" : "OUTCOME NOT KNOWN") : p.outcome}  ${p.amount || ""}  ${p.path || ""}  ${p.agent || ""}`.trimEnd()];
  if (p.note) lines.push(`    ${p.note}`);
  const link = explorerLink(p);
  if (p.outcome === "unknown") {
    lines.push(`    look for: a transfer from ${p.payer || "the paying wallet (it named none)"} to ${payTo || "your wallet"}${p.network ? ` on ${p.network}` : ""}`);
    if (link) lines.push(`    here: ${link}`);
    if (p.id) lines.push(`    then: agent402-tollbooth payments mark ${p.id} settled   (or not-taken)`);
  } else if (link && p.transaction) lines.push(`    ${link}`);
  return lines;
}

/** Run it. `openFile(path)` gives a gate on the stats file, for a gate that is stopped. */
export async function runPayments(args, { env = process.env, fetchImpl = globalThis.fetch, openFile } = {}) {
  const base = (args.url || `http://127.0.0.1:${String(env.PORT || "").trim() || 4021}`).replace(/\/+$/, "");
  if (!/^https?:\/\/[^/]+/i.test(base)) throw fail(`--url: ${shownValue(base)} is not an address. Use the gate's own, for example http://localhost:4021`, 2);
  const token = String(env.TOLLBOOTH_ADMIN_TOKEN || "");
  const file = String(env.TOLLBOOTH_STATS_FILE || "").trim();
  const said = [];
  let payments, marked = null;
  let res = null, down = "";
  try {
    res = await fetchImpl(base + PAYMENTS_PATH, {
      method: args.mark ? "POST" : "GET", redirect: "error", signal: AbortSignal.timeout(15_000),
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(args.mark ? { "content-type": "application/json" } : {}) },
      ...(args.mark ? { body: JSON.stringify(args.mark) } : {}),
    });
  } catch (e) {
    const code = e?.cause?.code || e?.cause?.errors?.[0]?.code || e?.name || "";
    if (code !== "ECONNREFUSED") throw fail(`the gate at ${base} gave no answer (${code || e?.message}). Nothing was changed as far as this command knows: list the payments to see.`);
    down = code;
  }
  if (res) {
    const body = await res.json().catch(() => null);
    if (res.status === 401 || res.status === 403) throw fail(token ? `the gate at ${base} does not take this TOLLBOOTH_ADMIN_TOKEN` : `the gate at ${base} needs its TOLLBOOTH_ADMIN_TOKEN: pass --config <its config file>, or set the variable. A gate with no token set does not offer this`);
    if (!res.ok || !body) throw fail(body?.error || `what answers at ${base} (status ${res.status}) is not a gate that has this command. Name the gate's address with --url`);
    payments = body.payments; marked = body.marked;
  } else {
    if (args.url || !file) throw fail(`no gate answers at ${base} (${down}). ${file ? "" : "Start it, or name its address with --url. With TOLLBOOTH_STATS_FILE set, the record can be read while it is stopped."}`.trim());
    if (!existsSync(file)) throw fail(`no gate answers at ${base}, and there is no stats file at ${file}`);
    said.push(`No gate answers at ${base}, so this is the stats file ${file}. If the gate runs at another address, use --url: it would write over a change made here.`);
    const gate = await openFile(file);
    if (gate.stats().notices.some((n) => n.startsWith("The stats file"))) throw fail(gate.stats().notices.find((n) => n.startsWith("The stats file")));
    if (args.mark) { try { marked = gate.markPayment(args.mark.id, args.mark.outcome); } catch (e) { throw fail(e.message); } await gate.flush(); }
    payments = gate.payments(5000);
  }
  if (marked) return [...said, `marked: ${paymentLines(marked, env.TOLLBOOTH_PAYTO)[0]}`, marked.outcome === "unknown" ? "Your mark is taken back: the outcome is not known again." : marked.outcome === "settled" ? "The client gets its page when it sends the same payment again." : "The payment may be tried again."];
  const list = (Array.isArray(payments) ? payments : []).filter((p) => p && (!args.unknown || p.outcome === "unknown"));
  const open = list.filter((p) => p.outcome === "unknown").length;
  return [...said, ...list.flatMap((p) => paymentLines(p, env.TOLLBOOTH_PAYTO)), `${list.length} payment${list.length === 1 ? "" : "s"}${args.unknown ? " whose outcome is not known" : open ? `, ${open} of them with an outcome that is not known` : ""}.`];
}
