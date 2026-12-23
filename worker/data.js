// The word lists in server/data, bundled into the Worker as text (wrangler.toml [[rules]] type = "Text").
// Node reads the same files from disk (server/lib/data-node.js); package.json "imports" picks one.
import enable1 from "../server/data/enable1.txt";
import phonicsTable from "../server/data/phonics-table.txt";
import commonWords from "../server/data/common-words.txt";

const FILES = { "enable1.txt": enable1, "phonics-table.txt": phonicsTable, "common-words.txt": commonWords };
export const readData = name => {
  if (!(name in FILES)) throw new Error(`no bundled data file ${name}`);
  return FILES[name];
};
