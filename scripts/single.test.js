import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { buildSingle } from "./single.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

test("perimeter.html matches the guides and loads nothing from outside", async () => {
  const committed = (await readFile(join(root, "perimeter.html"), "utf8")).replaceAll("\r\n", "\n");
  const built = /Built (\d{4}-\d{2}-\d{2}) from/.exec(committed);
  assert(built, "perimeter.html carries its build date");
  assert.equal(committed, buildSingle(built[1]), "perimeter.html is out of date: run npm run single");
  // every src is embedded, and every link is in the file or a full web address
  assert(![...committed.matchAll(/\ssrc="([^"]*)"/g)].some(([, src]) => !src.startsWith("data:")), "every image is embedded");
  assert(![...committed.matchAll(/\shref="([^"]*)"/g)].some(([, href]) => !/^(#|https:\/\/)/.test(href)), "no relative links");
  const index = await readFile(join(root, "index.html"), "utf8");
  assert(index.includes('href="perimeter.html" download'), "the site links to the download");
});
