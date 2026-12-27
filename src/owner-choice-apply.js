// Applying an owner's listing choice (src/owner-listing-choice.js): read the
// origin's choice file once and do what its word says. The route
// (POST /api/index/owner-choice, src/server.js) validates the origin and
// bounds the callers; this is the decision, with the file read passed in so a
// test drives it with no network.
//
//   remove     recorded in the index's removal list, marked as the owner's own
//   list-only  the seller joins the owner's list-only sellers (a removal this file
//              made earlier is lifted first)
//   listed     lifts either
//
// An operator's removal is never lifted here. Returns { status, body }.
import { OWNER_CHOICE_PATH, OWNER_CHOICE_WORDS, OWNER_CHOICE_MEANING, parseOwnerChoice, setOwnerListOnly } from "./owner-listing-choice.js";
import { isRemovedOrigin, removalMadeBy, removeOrigin, restoreOrigin } from "./x402-index.js";

/**
 * @param {string} key  the exact https origin (already validated)
 * @param {{ baseUrl: string, operatorMailbox: string, read: (origin: string, path: string, opts: { text: true, noAnswer: () => void }) => Promise<string|null> }} ctx
 */
export async function applyOwnerChoice(key, { baseUrl, operatorMailbox, read }) {
  const fileHelp = { file: OWNER_CHOICE_PATH, words: OWNER_CHOICE_MEANING, example: "list-only" };
  const fileUrl = `${key}${OWNER_CHOICE_PATH}`;
  let unreached = false;
  let text = null;
  try { text = await read(key, OWNER_CHOICE_PATH, { text: true, noAnswer: () => { unreached = true; } }); } catch { unreached = true; }
  if (typeof text !== "string") {
    return { status: unreached ? 502 : 404, body: { ok: false, origin: key, changed: false, error: unreached
      ? `${fileUrl} could not be read (the origin did not answer, or refused the read); nothing was changed`
      : `no listing choice file was found at ${fileUrl}; nothing was changed. The file is plain text holding one word.`, ...fileHelp } };
  }
  const choice = parseOwnerChoice(text);
  if (!choice) return { status: 422, body: { ok: false, origin: key, changed: false, error: `${fileUrl} was read, and its first line is not one of: ${OWNER_CHOICE_WORDS.join(", ")}; nothing was changed`, ...fileHelp } };
  const madeBy = removalMadeBy(key);
  const status = `${baseUrl}/api/index?seller=${encodeURIComponent(key)}`;
  if (choice === "remove") {
    if (madeBy) return { status: 200, body: { ok: true, origin: key, applied: "remove", changed: false, note: "this origin is already removed; it is not read or listed", status } };
    const r = removeOrigin(key, { note: "owner listing choice file", byOwner: true });
    if (r.error) return { status: 503, retryAfterSeconds: 60, body: { ok: false, origin: key, changed: false, error: `the removal could not be recorded (${r.error}); nothing was changed, retry shortly`, retryAfterSeconds: 60 } };
    await setOwnerListOnly(key, false);
    return { status: 200, body: { ok: true, origin: key, applied: "remove", changed: true, note: `removed: this origin is not read or listed again. To come back, change the file to "listed", call this again, then register the origin.`, status } };
  }
  // `list-only` and `listed` both lift a removal this file made, and no other.
  if (madeBy === "operator") return { status: 409, body: { ok: false, origin: key, changed: false, error: `this origin was removed by the operator, which this file does not lift; write to ${operatorMailbox}` } };
  let restored = false;
  if (madeBy === "owner") restored = restoreOrigin(key).restored === true;
  const set = await setOwnerListOnly(key, choice === "list-only");
  if (!set.ok) return { status: 503, retryAfterSeconds: 60, body: { ok: false, origin: key, changed: restored, error: set.full ? `the list-only list is full; write to ${operatorMailbox}` : "the choice could not be stored; retry shortly", retryAfterSeconds: 60 } };
  const back = restored ? " The removal this file made is lifted: register the origin to list it again." : "";
  return { status: 200, body: {
    ok: true, origin: key, applied: choice, changed: set.changed || restored,
    note: choice === "list-only"
      ? `list-only: this origin stays listed and buyers pay it directly; the router does not buy from it.${back} To undo, change the file to "listed" and call this again.`
      : set.covered || isRemovedOrigin(key)
        ? `listed: this file's own choice is lifted, and a choice made for the whole host still holds. Only a file at the root of the host, or ${operatorMailbox}, lifts that one.${back}`
        : `listed: no choice from this file is in force.${back}`,
    status,
  } };
}
