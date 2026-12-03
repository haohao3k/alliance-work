import assert from "node:assert/strict";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { bootstrapHqWorkspace, hqWorkspacePath } from "../scripts/hq-workspace.mjs";
import { temporary } from "./temp";

test("the HQ workspace sits beside the Alliance home and has a fixed layout", async () => {
  const parent = await temporary("alliance-hq-workspace-");
  const directory = hqWorkspacePath(join(parent, ".alliance-work"));
  assert.equal(directory, join(parent, "alliance-workspace"));
  await bootstrapHqWorkspace(directory);
  assert.deepEqual((await readdir(directory)).sort(), [
    "AGENTS.md",
    "CLAUDE.md",
    "PROJECTS.md",
    "notes",
    "reports",
  ]);
});

test("a later install rewrites the rules and keeps the Human's project table and notes", async () => {
  const directory = join(await temporary("alliance-hq-workspace-"), "alliance-workspace");
  await bootstrapHqWorkspace(directory);
  const rules = await readFile(join(directory, "AGENTS.md"), "utf8");
  await writeFile(join(directory, "AGENTS.md"), "edited");
  await writeFile(join(directory, "PROJECTS.md"), "mine");
  await writeFile(join(directory, "notes/alpha.md"), "kept");
  await bootstrapHqWorkspace(directory);
  assert.equal(await readFile(join(directory, "AGENTS.md"), "utf8"), rules);
  assert.equal(await readFile(join(directory, "PROJECTS.md"), "utf8"), "mine");
  assert.equal(await readFile(join(directory, "notes/alpha.md"), "utf8"), "kept");
});
