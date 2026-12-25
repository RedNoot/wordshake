import { readFileSync } from "fs";
import path from "path";
import { fileURLToPath } from "url";

// The word lists in server/data, read from disk (Node). The Cloudflare build uses worker/data.js instead
// (package.json "imports": "#data"), which has them bundled in.
const DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "data");
export const readData = name => readFileSync(path.join(DIR, name), "utf8");
