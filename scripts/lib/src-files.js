// The modules of src/ and src/server/ (where code moved out of src/server.js
// lives), as paths under src/. A guard that lists src/ alone skips the second.
import { readdirSync } from "node:fs";

const SRC = new URL("../../src/", import.meta.url);
export const srcFiles = () => ["", "server/"].flatMap((dir) => readdirSync(new URL(dir || ".", SRC)).map((f) => dir + f));
