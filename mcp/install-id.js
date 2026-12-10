// An anonymous install id: 32 random lowercase hex characters, made once and
// kept in the package's config folder (install-id, mode 0600). It names no
// person, wallet or machine. pay.fetch sends it only to the Agent402 service
// it is configured for, and only when that is the default service
// (https://agent402.tools, matched by exact origin), as X-Agent402-Install on
// the seller lookups it makes, so the service can count active installs.
// AGENT402_TELEMETRY=off: no id is made, read or sent.
import { readFileSync, writeFileSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { ensureConfigDir } from "./config-dir.js";

export const INSTALL_ID_FILE = "install-id";
export const INSTALL_HEADER = "X-Agent402-Install";
const SHAPE = /^[0-9a-f]{32}$/;

export const telemetryOff = (env = process.env) => String(env.AGENT402_TELEMETRY || "").trim().toLowerCase() === "off";

/** The id, made on first use; null when telemetry is off or the folder cannot be written. */
export function installId({ dir, env = process.env } = {}) {
  if (telemetryOff(env)) return null;
  const file = join(dir, INSTALL_ID_FILE);
  try { const v = readFileSync(file, "utf8").trim(); if (SHAPE.test(v)) return v; } catch { /* made below */ }
  try {
    ensureConfigDir(dir);
    const id = randomBytes(16).toString("hex");
    writeFileSync(file, id + "\n", { mode: 0o600 });
    if (process.platform !== "win32") { try { chmodSync(file, 0o600); } catch { /* umask applied */ } }
    return id;
  } catch { return null; }
}
