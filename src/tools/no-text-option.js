// The "no text" option of the image and video generation tools: one optional
// boolean, `noText`, that asks the model for a picture or a clip with no
// words on screen. Set, a fixed instruction is appended to the prompt the
// provider receives (none of the providers these tools call takes a negative
// prompt field); unset or false, the prompt goes upstream exactly as before.
// The price never changes with it.

export const NO_TEXT_INSTRUCTION = "Render no text of any kind: no words, letters, numbers, captions, subtitles, signs, signage, labels, logos or lettering anywhere in the frame.";

/** The 402 listing has no room for it on the image and video routes, so it
 *  rides beside their other omitted options (src/payments.js
 *  listingOmitsInputs); every other surface lists it. */
export const NO_TEXT_LISTING_OMIT = "noText";

/** `noText` of a request body: true or false; unset is false. A value that is
 *  not a boolean (or the strings "true" and "false") is the caller's 400, so a
 *  typo never silently draws text. */
export function readNoText(input) {
  const v = input && typeof input === "object" ? input.noText : undefined;
  if (v === undefined || v === null) return false;
  if (v === true || v === "true") return true;
  if (v === false || v === "false") return false;
  throw Object.assign(new Error('"noText" must be true or false'), { statusCode: 400 });
}

/** The prompt the provider receives: the caller's own, with the instruction
 *  after it only when noText is set. */
export function withNoText(prompt, noText) {
  return noText ? `${prompt}\n\n${NO_TEXT_INSTRUCTION}` : prompt;
}

/** The input schema entry, one copy for every tool that takes it. */
export function noTextProperty(what = "picture") {
  return {
    noText: { type: "boolean", description: `Optional - true asks the model for a ${what} with no text, captions, signage or lettering (an instruction added to the prompt); same price. Default false` },
  };
}
