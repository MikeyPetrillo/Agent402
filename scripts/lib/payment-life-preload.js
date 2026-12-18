// A server under test whose payments age fast, loaded with --import
// (scripts/test-settle-first-routes.js):
//   TEST_SVM_LIFE_SECONDS  the Solana transaction life src/rail-validity.js
//                          counts, in place of its 45 s, so a run can outlast
//                          it in seconds (the source line must match, or the
//                          load fails);
//   SIGUSR2                moves this process's clock ten minutes ahead, past
//                          the expiry of an authorization signed before it.
import { registerHooks } from "node:module";

const life = Number(process.env.TEST_SVM_LIFE_SECONDS);
if (life > 0) {
  const LINE = "export const SVM_BLOCKHASH_LIFE_SECONDS = 45;";
  registerHooks({
    load(url, context, next) {
      const out = next(url, context);
      if (!url.endsWith("/src/rail-validity.js")) return out;
      const text = String(out.source);
      if (!text.includes(LINE)) throw new Error("payment-life-preload: SVM_BLOCKHASH_LIFE_SECONDS is not the line this preload rewrites");
      return { ...out, source: text.replace(LINE, `export const SVM_BLOCKHASH_LIFE_SECONDS = ${life};`) };
    },
  });
}

const realNow = Date.now.bind(Date);
let ahead = 0;
Date.now = () => realNow() + ahead;
process.on("SIGUSR2", () => { ahead += 600_000; console.log("[payment-life-preload] clock moved"); });
