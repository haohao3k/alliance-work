import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import type { ChooseAccount } from "../server/account-open";
import { type OpenRequest, openAccount } from "../server/open-accounts";
import { RoomStore } from "../server/store";
import type { Harness, Selection } from "../shared/account-pools";
import { temporary } from "./temp";

async function fixture(provider: string, member: Record<string, unknown> = {}) {
  const home = await temporary("alliance-open-accounts-");
  const store = new RoomStore(home);
  store.addRoom({
    id: "room",
    cwd: home,
    title: "t",
    workspaceId: "w",
    mission: "m",
    artifacts: join(home, "artifacts"),
    createdAt: "now",
  });
  store.saveMember({
    id: "worker",
    roomId: "room",
    role: "peer",
    provider,
    parentId: null,
    assignment: "brief.md",
    decision: "open",
    decisionEvidence: null,
    lastOutcome: null,
    resultPath: null,
    lastTurnId: "t1",
    launchKey: null,
    launchHash: null,
    ...member,
  } as never);
  const calls: Parameters<ChooseAccount>[0][] = [];
  let answer: (current: string | undefined) => Selection = () => {
    throw new Error("no answer");
  };
  const choose: ChooseAccount = async (input) => {
    calls.push(input);
    return answer(input.current);
  };
  const pick = (harness: Harness, account: string, current?: string): Selection => ({
    account,
    harness,
    via: { kind: "pool", pool: "main" },
    reason: `pool main, ${account} has the most quota left`,
    switched: current && current !== account ? { from: current, to: account } : undefined,
    ranked: [],
  });
  const deps = (extra: Record<string, unknown> = {}) => ({
    home,
    store,
    choose,
    eligible: async () => ["acc1", "acc2"],
    configured: async () => true,
    explicitBinding: async () => null,
    ...extra,
  });
  return { home, store, calls, deps, pick, answer: (fn: typeof answer) => (answer = fn) };
}
const request = (harness: Harness, extra: Partial<OpenRequest> = {}): OpenRequest => ({
  agentId: "worker",
  harness,
  role: "peer",
  roomId: "room",
  model: "m",
  reason: "resume",
  purpose: "interactive",
  ...extra,
});

for (const harness of ["claude", "codex"] as const) {
  test(`${harness}: an open names the chosen account to the launch and a switch names both accounts`, async () => {
    const f = await fixture(
      `alliance-${harness}-peer`,
      harness === "claude" ? { claudeAccount: "20x" } : { codexAccount: "plus" },
    );
    const [from, to] = harness === "claude" ? ["20x", "5x"] : ["plus", "pro"];
    f.answer((current) => f.pick(harness, to, current));
    const opened = await openAccount(f.deps(), request(harness));
    assert.equal(
      f.calls[0].current,
      from,
      "the session's account is offered as current so it is kept while eligible",
    );
    assert.equal(opened.env[harness === "claude" ? "ALLIANCE_CLAUDE_ACCOUNT" : "ALLIANCE_CODEX_ACCOUNT"], to);
    assert.equal(opened.switched?.from, from);
    assert.equal(opened.switched?.to, to);
    assert.match(opened.switched?.text ?? "", new RegExp(`${from} → ${to}.*pool main`));
    assert.equal(
      f.store.member("worker")?.[harness === "claude" ? "claudeAccount" : "codexAccount"],
      from,
      "nothing is recorded until the open is applied",
    );
    opened.commit();
    assert.equal(f.store.member("worker")?.[harness === "claude" ? "claudeAccount" : "codexAccount"], to);
  });

  test(`${harness}: reading the history of a session never chooses, switches or refuses`, async () => {
    const f = await fixture(
      `alliance-${harness}-peer`,
      harness === "claude" ? { claudeAccount: "20x" } : { codexAccount: "plus" },
    );
    f.answer(() => {
      throw new Error("must not be asked");
    });
    const opened = await openAccount(f.deps(), request(harness, { purpose: "history" }));
    assert.equal(f.calls.length, 0);
    assert.equal(opened.account, harness === "claude" ? "20x" : "plus");
    assert.equal(opened.switched, undefined);
  });

  test(`${harness}: a spent pool refuses the open with the reset and starts nothing`, async () => {
    const f = await fixture(`alliance-${harness}-peer`);
    f.answer(() => ({
      account: null,
      harness,
      ranked: [],
      refusal: {
        code: "spent",
        reason: "Pool main (binding: room) is spent: acc1 weekly 0% left",
        earliestReset: Date.parse("2026-11-21T03:00:00Z"),
      },
    }));
    await assert.rejects(openAccount(f.deps(), request(harness)), (error: Error) => {
      assert.match(error.message, /Pool main \(binding: room\) is spent/);
      assert.match(error.message, /2026-11-21T03:00:00.000Z/);
      assert.match(error.message, /no other account was used/);
      return true;
    });
  });
}

for (const harness of ["claude", "codex"] as const)
  test(`${harness}: a host that configured nothing opens on its role's own login; a configured pool that serves nothing refuses`, async () => {
    const f = await fixture(`alliance-${harness}-peer`);
    f.answer(() => ({
      account: null,
      harness,
      ranked: [],
      refusal: { code: "no-pool", reason: "No account: no pool or binding serves it.", earliestReset: null },
    }));
    const unrouted = await openAccount(f.deps({ configured: async () => false }), request(harness));
    assert.deepEqual([unrouted.account, unrouted.env, unrouted.switched], ["", {}, undefined]);
    unrouted.commit();
    assert.equal(
      f.store.member("worker")?.[harness === "claude" ? "claudeAccount" : "codexAccount"],
      undefined,
    );
    await assert.rejects(
      openAccount(f.deps({ configured: async () => true }), request(harness)),
      /no pool or binding serves it/,
    );
  });
