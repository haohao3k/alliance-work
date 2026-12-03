import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { AccountSweep } from "../server/account-sweep";
import { quotaReset } from "../server/claude-limit";
import { RoomStore } from "../server/store";
import { temporary } from "./temp";

const NOW = Date.parse("2026-11-17T10:00:00Z");

async function fixture() {
  const home = await temporary("alliance-failover-");
  const store = new RoomStore(home);
  store.addRoom({
    id: "room",
    cwd: home,
    title: "t",
    workspaceId: "w",
    mission: "m",
    artifacts: join(home, "a"),
    createdAt: "now",
  });
  const add = (id: string, provider: string, extra: Record<string, unknown> = {}) =>
    store.saveMember({
      id,
      roomId: "room",
      role: "peer",
      provider,
      parentId: null,
      assignment: "brief.md",
      decision: "open",
      decisionEvidence: null,
      lastOutcome: "failed",
      resultPath: null,
      lastTurnId: "t1",
      launchKey: null,
      launchHash: null,
      ...extra,
    } as never);
  return { home, store, add };
}
const limit = (account?: string, until = NOW + 3600_000) => ({ until, messageId: null, account });

test("a limit on one account holds a member only while every account its rule allows is limited", async () => {
  const f = await fixture();
  f.add("a", "alliance-claude-peer", {
    claudeAccount: "20x",
    eligibleAccounts: ["20x", "5x"],
    limited: limit("20x"),
  });
  assert.equal(f.store.heldUntil("a", NOW), null, "the 5x account can run it");
  f.add("b", "alliance-claude-peer", { claudeAccount: "5x", limited: limit("5x", NOW + 7200_000) });
  assert.equal(f.store.heldUntil("a", NOW), NOW + 3600_000, "both limited: held until the earlier reset");
  // Only that member's own rule counts: one bound to 20x alone stays held by the 20x limit.
  f.add("c", "alliance-claude-peer", { claudeAccount: "20x", eligibleAccounts: ["20x"] });
  assert.equal(f.store.heldUntil("c", NOW), NOW + 3600_000);
});

test("a limit with no known account still holds every member of the harness, pools or not", async () => {
  const f = await fixture();
  f.add("a", "alliance-codex-peer", { codexAccount: "plus", eligibleAccounts: ["plus", "pro"] });
  f.add("b", "alliance-codex-peer", { limited: limit(undefined) });
  assert.equal(f.store.heldUntil("a", NOW), NOW + 3600_000);
});

test("a Codex limit is a fact about the account it ran on, so the other account is free", async () => {
  const f = await fixture();
  f.add("a", "alliance-codex-peer", {
    codexAccount: "plus",
    eligibleAccounts: ["plus", "pro"],
    limited: limit("plus"),
  });
  assert.equal(f.store.heldUntil("a", NOW), null);
});

function sweepOf(
  f: Awaited<ReturnType<typeof fixture>>,
  answer: (current: string) => string | null,
  opts: { status?: string; activeTurn?: boolean } = {},
) {
  const retired: string[] = [];
  const failovers: [string, string][] = [];
  const paseo = {
    agents: {
      ref: () => ({
        refresh: async () => ({
          agent: {
            status: opts.status ?? "idle",
            archivedAt: null,
            activeTurn: opts.activeTurn ? { turnId: "x" } : null,
            pendingPermissions: [],
            updatedAt: NOW,
          },
        }),
      }),
    },
  } as never;
  const sweep = new AccountSweep(
    f.home,
    f.store,
    async (input) => {
      const to = answer(input.current ?? "");
      return to === null
        ? {
            account: null,
            harness: input.harness,
            ranked: [],
            refusal: { code: "spent", reason: "spent", earliestReset: NOW + 1 },
          }
        : { account: to, harness: input.harness, via: { kind: "pool", pool: "p" }, reason: "r", ranked: [] };
    },
    async () => ["20x", "5x", "plus", "pro"],
    (id, prompt) => {
      failovers.push([id, prompt]);
      return true;
    },
    () => NOW,
  );
  const run = () =>
    sweep.sweep(paseo, async (id) => {
      retired.push(id);
      return true;
    });
  return { run, retired, failovers };
}

for (const [harness, field, from, to] of [["codex", "codexAccount", "plus", "pro"]] as const)
  test(`${harness}: an idle session whose account is limited is retired and its retry is due now on the other account`, async () => {
    const f = await fixture();
    f.add("w", `alliance-${harness}-peer`, { [field]: from, limited: limit(from) });
    const s = sweepOf(f, () => to);
    await s.run();
    assert.deepEqual(s.retired, ["w"]);
    assert.equal(s.failovers.length, 1);
    assert.match(s.failovers[0][1], new RegExp(`account ${from} hit its usage limit.*account ${to}`));
    assert.match(s.failovers[0][1], /unanswered/);
  });

test("a session mid-turn is never retired or moved", async () => {
  const f = await fixture();
  f.add("w", "alliance-codex-peer", { codexAccount: "plus", limited: limit("plus") });
  const s = sweepOf(f, () => "pro", { activeTurn: true, status: "running" });
  await s.run();
  assert.deepEqual(s.retired, []);
  assert.deepEqual(s.failovers, []);
});

test("when no other account can run it, nothing is retired and the member keeps waiting for its limit", async () => {
  const f = await fixture();
  f.add("w", "alliance-codex-peer", { codexAccount: "plus", limited: limit("plus") });
  const s = sweepOf(f, () => null);
  await s.run();
  assert.deepEqual([s.retired, s.failovers], [[], []]);
});

test("Claude's runtime is retired by ClaudeSwitch; the sweep only continues the work once it is closed", async () => {
  const f = await fixture();
  f.add("w", "alliance-claude-peer", { claudeAccount: "20x", limited: limit("20x") });
  const running = sweepOf(f, () => "5x");
  await running.run();
  assert.deepEqual([running.retired, running.failovers], [[], []]);
  const closed = sweepOf(f, () => "5x", { status: "closed" });
  await closed.run();
  assert.equal(closed.failovers.length, 1);
});

test("a structured Codex limit code is a limit even when its message names no time; a plain rate limit is not", () => {
  assert.ok((quotaReset("Something went wrong (codexErrorInfo: usageLimitExceeded)", NOW) ?? 0) > NOW);
  assert.ok((quotaReset("Budget (codexErrorInfo: sessionBudgetExceeded)", NOW) ?? 0) > NOW);
  assert.equal(quotaReset("Something went wrong (codexErrorInfo: other)", NOW), null);
});
