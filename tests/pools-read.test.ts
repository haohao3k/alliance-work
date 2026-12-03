import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { addCodexAccount, poolsState } from "../server/account-pools";
import { createQuotaReader } from "../server/quota-readers";
import { PoolsState } from "../shared/account-pools";
import { temporary } from "./temp";

const fixture = (name: string) => readFileSync(`${import.meta.dirname}/fixtures/quota/${name}`, "utf8");
const NOW = Date.parse("2026-11-17T10:30:00Z");

test("pools.read over the recorded Claude and Codex outputs: every account has a usage card, in the contract's shape", async () => {
  const root = await temporary("alliance-pools-read-");
  const home = join(root, "home");
  await mkdir(home, { mode: 0o700 });
  const json = (path: string, value: unknown) => writeFile(path, JSON.stringify(value), { mode: 0o600 });
  // Claude: 5x and 20x provisioned; Paseo's profile registry names their config dirs.
  await json(join(home, "claude-accounts.json"), {
    version: 1,
    accounts: ["5x", "20x"],
    defaultAccount: "legacy",
    roles: {},
  });
  const claudeRegistry = join(root, "paseo-claude.json");
  await json(claudeRegistry, {
    version: 1,
    accounts: [
      { id: "5x", label: "Company", configDir: "/cfg/5x" },
      { id: "20x", label: "Personal", configDir: "/cfg/20x" },
    ],
  });
  // Codex: the shared Pro login, plus a Plus account added later.
  const codexAuth = async (name: string) => {
    const path = join(root, "codex", `${name}.json`);
    await mkdir(join(root, "codex"), { recursive: true });
    await writeFile(path, "synthetic", { mode: 0o600 });
    return path;
  };
  const pro = await codexAuth("pro");
  const plus = await codexAuth("plus");
  await json(join(home, "auth-source.json"), { codex: { path: pro } });
  await addCodexAccount(home, "plus", plus, "ChatGPT Plus");

  const rateLimitsByPath: Record<string, string> = {
    [pro]: "codex-rate-limits-pro.json",
    [plus]: "codex-rate-limits-plus.json",
  };
  const claudeByDir: Record<string, string> = {
    "/cfg/5x": "claude-usage-5x.txt",
    "/cfg/20x": "claude-usage-20x.txt",
  };
  const quotaOf = createQuotaReader(home, {
    now: () => NOW,
    claudeRegistry,
    executables: { claude: "/stand-in/claude" },
    run: async (_exe, _args, { env }) =>
      JSON.stringify({
        type: "result",
        is_error: false,
        result: fixture(claudeByDir[env.CLAUDE_CONFIG_DIR]),
      }),
    codexFresh: async () => ({ state: "fresh" as const }),
    codexRateLimits: async (path) => JSON.parse(fixture(rateLimitsByPath[path])),
  });
  const limitedUntil = NOW + 3_600_000;
  const state = PoolsState.parse(
    await poolsState(home, {
      quotaOf,
      now: NOW,
      limits: [{ harness: "claude", account: "20x", until: limitedUntil }],
    }),
  );

  assert.deepEqual(
    state.pools.map((p) => [p.harness, p.id, p.accounts]),
    [
      ["claude", "claude", ["20x", "5x"]],
      ["codex", "codex", ["legacy", "plus"]],
    ],
  );
  const card = (harness: string, account: string) =>
    state.usage.find((u) => u.harness === harness && u.account === account);
  const shape = (harness: string, account: string) =>
    card(harness, account)?.snapshot?.groups.map((g) => [
      g.id,
      g.windows.map((w) => [w.kind, Math.round(w.usedPct)]),
    ]);
  assert.deepEqual(shape("claude", "20x"), [
    [
      "claude",
      [
        ["weekly", 39],
        ["weekly", 19],
      ],
    ],
  ]);
  assert.deepEqual(shape("claude", "5x"), [
    [
      "claude",
      [
        ["5h", 33],
        ["weekly", 12],
        ["weekly", 1],
      ],
    ],
  ]);
  assert.equal(card("claude", "20x")?.limitedUntil, limitedUntil);
  assert.equal(card("claude", "5x")?.limitedUntil, null);
  assert.deepEqual(shape("codex", "legacy"), [["codex", [["weekly", 92]]]]);
  assert.deepEqual(shape("codex", "plus"), [
    [
      "codex",
      [
        ["5h", 1],
        ["weekly", 63],
      ],
    ],
  ]);
  assert.equal(card("codex", "plus")?.snapshot?.plan, "plus");
  // An account with no readable login or profile shows an error, never a full bar.
  assert.equal(card("claude", "legacy")?.snapshot, null);
  assert.equal(card("claude", "legacy")?.error, "Quota could not be read.");
  assert.equal(state.accounts.find((a) => a.id === "plus")?.label, "ChatGPT Plus");
  assert.equal(state.usage.length, state.accounts.length);
});
