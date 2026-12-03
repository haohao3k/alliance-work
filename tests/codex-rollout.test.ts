import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  failedItemId,
  findRollout,
  findRolloutByItem,
  invalidEncryptedContent,
  stripReasoning,
  stripRolloutFile,
} from "../server/codex-rollout";

const line = (value: unknown) => JSON.stringify(value);
const rollout = [
  line({ type: "session_meta", payload: { id: "t" } }),
  line({ type: "response_item", payload: { type: "message", role: "user", content: "hi" } }),
  line({ type: "response_item", payload: { type: "reasoning", encrypted_content: "AAA", summary: [] } }),
  line({ type: "response_item", payload: { type: "function_call", name: "x", encrypted_content: "BBB" } }),
  line({
    type: "compacted",
    payload: {
      message: "m",
      replacement_history: [
        { type: "message", role: "user", encrypted_content: "CCC" },
        { type: "reasoning", encrypted_content: "DDD" },
        { type: "compaction", encrypted_content: "KEEP" },
      ],
    },
  }),
  line({ type: "event_msg", payload: { type: "task_complete" } }),
].join("\n");

test("stripping drops reasoning, keeps every compaction item and only unkeys the other encrypted items", () => {
  const { text, dropped } = stripReasoning(rollout);
  const records = text.split("\n").map((l) => JSON.parse(l));
  assert.equal(dropped, 4);
  assert.equal(records.length, 5);
  assert.deepEqual(records[2].payload, { type: "function_call", name: "x" });
  const history = records[3].payload.replacement_history;
  assert.deepEqual(history, [
    { type: "message", role: "user" },
    { type: "compaction", encrypted_content: "KEEP" },
  ]);
  assert.ok(!text.includes("AAA") && !text.includes("BBB") && !text.includes("CCC") && !text.includes("DDD"));
});

test("a rollout with nothing to strip is returned byte for byte", () => {
  const clean = rollout
    .split("\n")
    .filter((l) => !l.includes("encrypted_content"))
    .join("\n");
  assert.deepEqual(stripReasoning(clean), { text: clean, dropped: 0 });
});

test("the file is replaced atomically, the original is kept once as .orig and a second strip leaves it alone", async () => {
  const dir = await mkdtemp(join(tmpdir(), "rollout-"));
  try {
    const day = join(dir, "sessions/2026/11/17");
    await mkdir(day, { recursive: true });
    const path = join(day, "rollout-2026-11-17T10-00-00-01a1e8f9-3d2a-7702-95d0-cdb8e564a64e.jsonl");
    await writeFile(path, rollout, { mode: 0o600 });
    assert.equal(await findRollout(dir, "01a1e8f9-3d2a-7702-95d0-cdb8e564a64e"), path);
    assert.equal(await findRollout(dir, "ffffffff-3d2a-7702-95d0-cdb8e564a64e"), null);
    assert.equal(await stripRolloutFile(path), 4);
    assert.equal(await readFile(`${path}.orig`, "utf8"), rollout);
    assert.ok(!(await readFile(path, "utf8")).includes('encrypted_content":"AAA'));
    assert.equal((await stat(path)).mode & 0o777, 0o600);
    assert.equal(await stripRolloutFile(path), 0);
    assert.equal(await readFile(`${path}.orig`, "utf8"), rollout);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("only Codex's invalid_encrypted_content failure is repaired this way", () => {
  assert.ok(
    invalidEncryptedContent(
      '{"type":"error","error":{"message":"The encrypted content for item rs_09 could not be verified.","code":"invalid_encrypted_content"},"status":400}',
    ),
  );
  assert.ok(!invalidEncryptedContent("unexpected status 401 Unauthorized"));
  assert.ok(!invalidEncryptedContent(undefined));
});

test("the rollout of a failing turn is found from the item its error names, among a role home's threads", async () => {
  const dir = await mkdtemp(join(tmpdir(), "rollout-"));
  try {
    const day = join(dir, "sessions/2026/11/17");
    await mkdir(day, { recursive: true });
    await writeFile(
      join(day, "rollout-2026-11-17T10-00-00-aaaaaaaa-0000-0000-0000-000000000001.jsonl"),
      rollout,
    );
    await writeFile(
      join(day, "rollout-2026-11-17T11-00-00-bbbbbbbb-0000-0000-0000-000000000002.jsonl"),
      line({
        type: "response_item",
        payload: { type: "reasoning", id: "rs_09a0ba673f8749a7016afc274535b087" },
      }),
    );
    const error =
      '{"type":"error","error":{"message":"The encrypted content for item rs_09a0ba673f8749a7016afc274535b087 could not be verified.","code":"invalid_encrypted_content"},"status":400}';
    assert.equal(failedItemId(error), "rs_09a0ba673f8749a7016afc274535b087");
    assert.match((await findRolloutByItem(dir, "rs_09a0ba673f8749a7016afc274535b087")) ?? "", /bbbbbbbb/);
    assert.equal(await findRolloutByItem(dir, "rs_doesnotexistanywhere000"), null);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
