import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { copyFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { snapshot } from "../scripts/scratch-cli.mjs";
import { RoomStore } from "../server/store";
import { temporary } from "./temp";

// A real production store (0.1.63, named by ALLIANCE_STORE_SNAPSHOT) carrying the records of features this release stopped
// writing: keepwarm, model policies, policy acknowledgements, settled jobs. The original is opened read-only.
const evidence = process.env.ALLIANCE_STORE_SNAPSHOT ?? "";

const tables = (db: DatabaseSync) =>
  db
    .prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
    .all()
    .map((row) => String(row.name));

test("records written by removed features stay readable and their tables survive opening the store", {
  skip: !existsSync(evidence) && "no store snapshot named",
}, async () => {
  const original = new DatabaseSync(evidence, { readOnly: true });
  const before = tables(original);
  original.close();
  assert(before.includes("room_keepwarm"));

  const home = await temporary("alliance-legacy-records-");
  await mkdir(home, { recursive: true });
  await copyFile(evidence, join(home, "rooms.sqlite"));
  const store = new RoomStore(home);
  try {
    assert(store.rooms().length > 0);
    assert(store.members().length > 0);
    assert(store.members().some((member) => member.id && member.role));
    const seen = snapshot(home);
    assert.equal(seen.members.length, store.members().length);
  } finally {
    store.close();
  }
  const check = new DatabaseSync(join(home, "rooms.sqlite"), { readOnly: true });
  const after = tables(check);
  check.close();
  assert.deepEqual(
    before.filter((name) => !after.includes(name)),
    [],
    "no table of the old release is dropped",
  );
});
