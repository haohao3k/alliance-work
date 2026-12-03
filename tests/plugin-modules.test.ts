import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import test from "node:test";

const root = resolve(import.meta.dirname, "..");
const allowed = ["client", "server", "shared"].map((name) => join(root, name) + sep);

function files(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return entry.name === "node_modules" ? [] : files(path);
    return /\.(ts|tsx|mjs)$/.test(entry.name) ? [path] : [];
  });
}

// Paseo's plugin build rejects a module that reaches outside client/, server/ or shared/
// ("Plugin modules belong in client/, server/, or shared/"). A script under scripts/ may import server/,
// but nothing the plugin loads may import a script.
test("every module the plugin loads imports only from client/, server/ or shared/", () => {
  const entries = [join(root, "index.server.ts"), join(root, "index.client.tsx")];
  const modules = [...allowed.flatMap((directory) => files(directory)), ...entries];
  const escapes: string[] = [];
  for (const file of modules) {
    const text = readFileSync(file, "utf8");
    for (const match of text.matchAll(/(?:from|import\()\s*["'](\.{1,2}\/[^"']+)["']/g)) {
      const target = resolve(dirname(file), match[1]);
      const inside =
        allowed.some((prefix) => target.startsWith(prefix)) ||
        entries.some((entry) => entry.startsWith(target));
      if (!inside) escapes.push(`${relative(root, file)} imports ${match[1]}`);
    }
  }
  assert.deepEqual(escapes, []);
});
