import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { prepareProfiles, projectRoot } from "../scripts/profiles.mjs";
import { modelRouting } from "../server/model-routing.mjs";
import { temporary } from "./temp";

const executables = { codex: "/usr/bin/false", claude: "/usr/bin/false", pi: "/usr/bin/false" };

test("install seeds the routing table once, an update never overwrites the Human's edit", async () => {
  const root = await temporary("alliance-routing-");
  const options = { home: join(root, "home"), isolatedRoot: join(root, "profiles"), executables };
  await prepareProfiles(options);
  const file = join(options.home, "model-routing.md");
  assert.equal(
    await readFile(file, "utf8"),
    await readFile(join(projectRoot, "room/model-routing.md"), "utf8"),
  );
  await writeFile(file, "| Work | Model |\n|---|---|\n| Everything | claude-opus-5-5 |\n");
  await prepareProfiles(options);
  assert.match(await readFile(file, "utf8"), /Everything/);
});

test("the Human's table is read at each launch; without one the shipped default applies", async () => {
  const root = await temporary("alliance-routing-read-");
  const home = join(root, "home");
  await mkdir(home);
  assert.equal(
    await modelRouting(home, projectRoot),
    (await readFile(join(projectRoot, "room/model-routing.md"), "utf8")).trim(),
  );
  await writeFile(join(home, "model-routing.md"), "Use gpt-6-astra.\n");
  assert.equal(await modelRouting(home, projectRoot), "Use gpt-6-astra.");
  await writeFile(join(home, "model-routing.md"), "");
  assert.equal(await modelRouting(home, projectRoot), "", "an empty file switches the guidance off");
});
