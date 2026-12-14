// Worker thread for the listing screen (./listing-screen-offload.js): runs one
// named screen function over a list of texts and answers the list of results,
// the same call the serving thread makes inline. The screen is
// dependency-free and synchronous, so the thread holds nothing between jobs
// but the module itself.
import { parentPort } from "node:worker_threads";
import * as listingScreen from "./listing-screen.js";
import { servedFieldsReadAsInstruction, rowTextsInstruct, rowFieldsInstruct, rowFieldsVerdict } from "./listing-text.js";
import { screenMppSellerText } from "./mpp-seller-screen.js";

const screen = { ...listingScreen, servedFieldsReadAsInstruction, rowTextsInstruct, rowFieldsInstruct, rowFieldsVerdict, mppSellerScreen: screenMppSellerText };
const NAMES = new Set(["looksLikeListingInjection", "matchesInjectionPhrase", "listingInjectionFinding", "servedFieldsReadAsInstruction", "rowTextsInstruct", "rowFieldsInstruct", "rowFieldsVerdict", "readsAsRoutingDirective", "mppSellerScreen"]);

parentPort.on("message", (job) => {
  let reply;
  try {
    if (!NAMES.has(job.fn)) throw new Error(`unknown screen function ${job.fn}`);
    reply = { id: job.id, results: job.texts.map((t) => screen[job.fn](t)) };
  } catch (e) { reply = { id: job.id, error: String(e?.message || e) }; }
  parentPort.postMessage(reply);
});
