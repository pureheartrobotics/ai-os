/**
 * Route-level checks that every handler actually loads and resolves its imports.
 *
 * A deep relative path is easy to get wrong and no logic test notices: the file
 * simply fails to import, which in production is a 500 on that one route. These
 * tests import each handler the same way the host does.
 */
import assert from "node:assert/strict";
import { readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const apiDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "api");

async function handlerFiles(dir) {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await handlerFiles(full)));
    else if (entry.name.endsWith(".js")) out.push(full);
  }
  return out;
}

test("every api handler loads without a broken import", async () => {
  const files = await handlerFiles(apiDir);
  assert.ok(files.length >= 15, `expected the full route set, found ${files.length}`);

  const broken = [];
  for (const file of files) {
    try {
      const mod = await import(file);
      if (typeof mod.default !== "function") {
        broken.push(`${path.relative(apiDir, file)}: no default export function`);
      }
    } catch (e) {
      broken.push(`${path.relative(apiDir, file)}: ${e.message}`);
    }
  }
  assert.deepEqual(broken, [], "each route must import cleanly");
});
