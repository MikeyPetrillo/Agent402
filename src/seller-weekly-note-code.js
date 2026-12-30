// The keyed code the weekly seller note (src/seller-weekly-note.js) keeps in
// place of a mailbox: for "Don't email me again", and to count the confirm
// emails one mailbox is sent. Keyed with the newsletter's link secret, so the
// code cannot be walked back to an address. Apart from the store so that
// scripts/erase-subject.js can make the same code and delete it.
import { createHmac } from "node:crypto";
import { mailboxKey } from "./mailbox-key.js";

/** The code for `email`'s mailbox: spellings one inbox receives (src/mailbox-key.js) give one code. */
export const weeklyNoteMailboxCode = (secret, email) => createHmac("sha256", String(secret)).update(`seller-weekly-note-mailbox:${mailboxKey(email)}`).digest("base64url").slice(0, 32);
/** A short id of the secret, stored with each code made with it. A keyed hash: it says which secret, never what it is. */
export const weeklyNoteKeyId = (secret) => createHmac("sha256", String(secret)).update("seller-weekly-note-key-id").digest("base64url").slice(0, 8);
