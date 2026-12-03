import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { claudeQuota } from "../server/claude-usage";
import { parseClaudeUsage } from "../shared/quota-normalize";
import { temporary } from "./temp";

const usage = (account: string) =>
  parseClaudeUsage(
    "Current session: 33% used · resets Nov 17 at 8:39pm (Asia/Saigon)\nCurrent week (all models): 12% used · resets Nov 24 at 10:59am (Asia/Saigon)\nCurrent week (Fable): 1% used · resets Nov 24 at 10:59am (Asia/Saigon)",
    account,
    "2026-11-17T10:00:00Z",
  );

test("two profile quotas are read through their own config directories, and one unreadable profile stays an error, not an empty window", async () => {
  const dir = await temporary("alliance-quota-");
  const registry = join(dir, "accounts.json");
  const accounts = ["5x", "20x"].map((id) => ({ id, label: `Claude ${id}`, configDir: join(dir, id) }));
  for (const account of accounts) await mkdir(account.configDir);
  await writeFile(registry, JSON.stringify({ version: 1, accounts }), { mode: 0o600 });
  const asked: (string | null)[] = [];
  const result = await claudeQuota({
    registry,
    read: async (input) => {
      asked.push(input.configDir);
      // The profile's login answers for itself: no credential is passed in.
      assert.equal(input.token, undefined);
      if (input.account === "20x") throw new Error("login required");
      return usage(input.account);
    },
  });
  assert.deepEqual(asked.sort(), accounts.map((a) => a.configDir).sort());
  assert.deepEqual(
    result.accounts[0].windows.map((w) => [w.label, w.usedPct]),
    [
      ["Session (5h)", 33],
      ["Weekly", 12],
      ["Weekly · Fable", 1],
    ],
  );
  assert.equal(result.accounts[0].error, null);
  assert.equal(result.accounts[1].windows.length, 0);
  assert.match(result.accounts[1].error ?? "", /unavailable/);
});
