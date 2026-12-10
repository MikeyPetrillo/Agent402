// Card payments for pay.fetch (./pay-any.js) through the user's own Link
// session: OFF unless the user turns it on with AGENT402_LINK_PAY=on.
//
// What it does: for a seller whose 402 offers an MPP stripe/charge, it asks the
// user's own Link CLI (Stripe's link-cli, installed and signed in by the user)
// for a one-time spend request for that amount and that seller's Stripe
// profile. The user approves it in Link's own app; then, on a second pay.fetch
// call, the Link CLI pays the seller with the one-time token Link issues
// (`mpp pay ... --spend-request-id`). This package never sees a card number,
// never reads a Link token or credential file, and never asks the CLI for card
// details: it runs only `spend-request create`, `spend-request retrieve` and
// `mpp pay`, with arguments it builds.
//
//   AGENT402_LINK_PAY   "on" turns card payments on (any other value: off)
//   AGENT402_LINK_CLI   the Link CLI to run (default `link-cli` on PATH); a
//                       path ending .js or .mjs runs under this Node. Never
//                       installed or fetched by this package.
//
// The CLI runs with no shell and a minimal environment: the paths that locate
// its own session (HOME, XDG_CONFIG_HOME, LINK_AUTH_FILE) and PATH, never a key
// or token this package holds.
import { execFile } from "node:child_process";

export const LINK_ENV = Object.freeze({ on: "AGENT402_LINK_PAY", cli: "AGENT402_LINK_CLI" });
export const linkPayEnabled = (env = process.env) => String(env[LINK_ENV.on] || "").trim().toLowerCase() === "on";

const SPEND_REQUEST_ID = /^lsrq_[A-Za-z0-9_]{1,120}$/;
const STATUS_WORD = /^[a-z_]{1,40}$/;
const APPROVAL_HOSTS = new Set(["app.link.com", "link.com"]);

/** The CLI's environment: where its own session lives, and nothing else. */
export function linkCliEnv(env = process.env) {
  const out = { PATH: env.PATH || "", NO_COLOR: "1", NO_UPDATE_NOTIFIER: "1" };
  for (const k of ["HOME", "USERPROFILE", "APPDATA", "TMPDIR", "XDG_CONFIG_HOME", "LINK_AUTH_FILE", "SystemRoot"]) if (env[k]) out[k] = env[k];
  return out;
}

/** The CLI's JSON answer: the whole of stdout, else its last line that parses. */
export function parseCliJson(stdout) {
  const t = String(stdout || "").trim();
  if (!t) return null;
  try { return JSON.parse(t); } catch { /* line by line */ }
  const lines = t.split("\n").map((l) => l.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) { try { return JSON.parse(lines[i]); } catch { /* not this one */ } }
  return null;
}

/** The one result inside the shapes the CLI writes (an array, an { ok, data }
 *  envelope, a { spend_request } wrapper, or the object itself). */
export function cliResult(json, depth = 0) {
  if (json == null || depth > 4) return null;
  if (Array.isArray(json)) return cliResult(json.find((x) => x && typeof x === "object") ?? null, depth + 1);
  if (typeof json !== "object") return null;
  if (json.ok === false) return null;
  if ("0" in json) return cliResult(json["0"], depth + 1);
  if (json.spend_request) return cliResult(json.spend_request, depth + 1);
  if ("data" in json && (json.ok === true || json.status === undefined)) return cliResult(json.data, depth + 1);
  return json;
}

/** An approval URL from Link, kept only when it is https on Link's own host. */
export function linkApprovalUrl(v) {
  try {
    const u = new URL(String(v || ""));
    return u.protocol === "https:" && APPROVAL_HOSTS.has(u.hostname) && !u.username && !u.password ? u.href : null;
  } catch { return null; }
}

/**
 * The adapter. `run(args)` is injectable for tests; by default it runs the
 * user's Link CLI.
 * @returns {{ create: Function, retrieve: Function, pay: Function }}
 */
export function createLinkPayer({ env = process.env, run = null, timeoutMs = 120_000 } = {}) {
  const cli = String(env[LINK_ENV.cli] || "").trim() || "link-cli";
  const runCli = run || ((args, ms) => new Promise((resolve) => {
    const viaNode = /\.(m?js|cjs)$/i.test(cli);
    const file = viaNode ? process.execPath : cli;
    const argv = viaNode ? [cli, ...args] : args;
    execFile(file, argv, { env: linkCliEnv(env), timeout: ms, maxBuffer: 4 * 1024 * 1024, windowsHide: true, shell: false }, (err, stdout) => {
      resolve({ code: err ? (typeof err.code === "number" ? err.code : -1) : 0, missing: Boolean(err && err.code === "ENOENT"), json: parseCliJson(stdout) });
    });
  }));

  async function create({ profile, cents, context }) {
    const r = await runCli(["spend-request", "create", "--credential-type", "shared_payment_token", "--network-id", profile, "--amount", String(cents), "--currency", "usd", "--context", context, "--request-approval", "--format", "json"], timeoutMs);
    if (r.missing) return { error: "no-cli" };
    const obj = cliResult(r.json);
    const id = typeof obj?.id === "string" && SPEND_REQUEST_ID.test(obj.id) ? obj.id : null;
    if (!id) return { error: "not-created" };
    const status = typeof obj.status === "string" && STATUS_WORD.test(obj.status) ? obj.status : "unknown";
    return { id, status, approvalUrl: linkApprovalUrl(obj.approval_url || obj.approvalUrl) };
  }

  async function retrieve(id) {
    if (!SPEND_REQUEST_ID.test(String(id))) return { error: "bad-id" };
    const r = await runCli(["spend-request", "retrieve", String(id), "--format", "json"], timeoutMs);
    if (r.missing) return { error: "no-cli" };
    const obj = cliResult(r.json);
    const status = typeof obj?.status === "string" && STATUS_WORD.test(obj.status) ? obj.status : null;
    return status ? { status } : { error: "unreadable" };
  }

  async function pay({ url, id, method, body, headers = {} }) {
    const args = ["mpp", "pay", url, "--spend-request-id", String(id), "--method", method];
    if (body != null) args.push("--data", body);
    for (const [k, v] of Object.entries(headers)) if (k !== "content-type" && k !== "user-agent") args.push("-H", `${k}: ${v}`);
    args.push("--format", "json");
    const r = await runCli(args, Math.max(timeoutMs, 180_000));
    if (r.missing) return { error: "no-cli" };
    const obj = cliResult(r.json);
    const response = obj?.response && typeof obj.response === "object" ? obj.response : obj;
    const status = Number(response?.status ?? obj?.status);
    const hdrs = response?.headers && typeof response.headers === "object" ? response.headers : {};
    const receipt = typeof (obj?.receipt ?? hdrs["payment-receipt"]) === "string" ? (obj?.receipt ?? hdrs["payment-receipt"]) : null;
    let text = response?.body ?? obj?.body ?? null;
    if (text != null && typeof text !== "string") text = JSON.stringify(text);
    return { code: r.code, status: Number.isInteger(status) ? status : null, receipt, body: text, contentType: typeof hdrs["content-type"] === "string" ? hdrs["content-type"] : "" };
  }

  return { create, retrieve, pay };
}
