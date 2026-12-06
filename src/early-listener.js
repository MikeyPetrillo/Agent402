// A boot asked to listen on port 0 (the port the kernel picks) with no
// BASE_URL does not know its own address until it listens, and the server
// builds its URLs, its payment realm and its canonical host long before that:
// such a boot printed http://127.0.0.1:0 on every surface. For that boot only,
// the listener is bound first, here, so the port is known from the start and
// is never given up; the app is attached to the same listener once it is
// built (adoptEarlyListener). Until then a request is answered 503 with
// Retry-After, with the headers every answer carries.
//
// A boot with a BASE_URL or a fixed PORT never comes here: it listens once
// everything is mounted, as before.
//
// Every PORT=0 boot (this one, and one with a BASE_URL) listens on the IPv4
// loopback, the address its own URL and every boot helper name. A wildcard
// listener there is dual-stack, and on macOS the kernel can hand it a port
// another process already holds on 127.0.0.1 alone: requests to
// 127.0.0.1:<port> then reach that process, never this server. On the
// loopback address itself the kernel only picks a port free there.
import { createServer } from "node:http";
import { ALWAYS_HEADERS, answerClientError } from "./security-headers.js";

/** The address a PORT=0 boot listens on. */
export const PORT_ZERO_HOST = "127.0.0.1";

/** True for a boot that asks the kernel for its port. */
export function isPortZero(port) {
  return String(port ?? "").trim() === "0";
}

/** True for the boot this module serves: PORT is 0 and BASE_URL is unset. */
export function wantsEarlyListener(env = process.env) {
  return !String(env.BASE_URL || "").trim() && isPortZero(env.PORT);
}

function notReady(req, res) {
  for (const [name, value] of ALWAYS_HEADERS) res.setHeader(name, value);
  res.writeHead(503, { "Content-Type": "application/json", "Retry-After": "1", "Cache-Control": "no-store", Connection: "close" });
  res.end(JSON.stringify({ error: "starting", retryAfter: 1 }));
  req.resume();
}

/** Bind port 0 now. Resolves the listening server. */
export function bindEarlyListener() {
  return new Promise((resolve, reject) => {
    const server = createServer(notReady);
    server.on("clientError", answerClientError);
    server.once("error", reject);
    server.listen(0, PORT_ZERO_HOST, () => { server.removeListener("error", reject); resolve(server); });
  });
}

/**
 * Hand the bound listener to the app: every request from here on is the
 * app's. `onListening` runs on a later turn, as app.listen()'s callback does,
 * so the caller's own reference to the server is assigned by then.
 */
export function adoptEarlyListener(server, app, onListening) {
  server.removeAllListeners("request");
  server.removeAllListeners("clientError");
  server.on("request", app);
  setImmediate(onListening);
  return server;
}
