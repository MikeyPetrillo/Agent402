// A setting the operator has to fix before the server can start: a missing
// facilitator, a price override that names a tool the catalog does not have.
// Thrown where the problem is found; the boot path prints the message alone
// and exits 1 (exitOnConfigError), since a stack trace under a message that
// already says what to set only buries it. Every other error keeps its trace.
export class ConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = "ConfigError";
    this.expectedConfig = true;
  }
}

/** Await `promise`; on a ConfigError print its message and exit 1. */
export async function exitOnConfigError(promise, { exit = (c) => process.exit(c), log = (m) => console.error(m) } = {}) {
  try { return await promise; } catch (e) {
    if (e && e.expectedConfig === true) { log(`ERROR: ${e.message}`); return exit(1); }
    throw e;
  }
}
