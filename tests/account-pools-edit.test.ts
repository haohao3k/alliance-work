import assert from "node:assert/strict";
import { test } from "node:test";
import type { Account, Binding, Pool, PoolsConfig } from "../shared/account-pools";
import {
  accountRule,
  bindingsHolding,
  cleanPatterns,
  coverage,
  newPool,
  removePool,
  setBinding,
} from "../shared/account-pools-edit";

const account = (harness: Account["harness"], id: string, label = id): Account => ({
  harness,
  id,
  label,
  plan: null,
  source: { kind: "host-login" },
  loggedIn: true,
});
const pool = (id: string, models: string[], accounts: string[], overflowTo: string[] = []): Pool => ({
  harness: "codex",
  id,
  label: id,
  models,
  accounts,
  overflowTo,
});
const config = (bindings: Binding[], pools: Pool[]): PoolsConfig => ({
  accounts: [
    account("codex", "acc1"),
    account("codex", "acc2"),
    account("claude", "5x", "Claude 5x (company)"),
  ],
  pools,
  bindings,
});

test("a new binding does not spill, and editing its accounts keeps the spill choice", () => {
  const room = { kind: "room", id: "r1" } as const;
  const first = setBinding([], "claude", room, ["5x"]);
  assert.equal(first[0].spill, false);
  const spilling = setBinding(first, "claude", room, ["5x"], true);
  assert.equal(setBinding(spilling, "claude", room, ["5x", "20x"])[0].spill, true);
});

test("clearing a binding removes it, but a pin from the old registries becomes an explicit unbind", () => {
  const room = { kind: "room", id: "r1" } as const;
  const own: Binding[] = [{ scope: room, harness: "codex", accounts: ["acc1"], spill: false }];
  assert.deepEqual(setBinding(own, "codex", room, []), []);
  const pin: Binding[] = [
    { scope: room, harness: "codex", accounts: ["acc1"], spill: false, origin: "legacy-pin" },
  ];
  const unbound = setBinding(pin, "codex", room, []);
  assert.equal(unbound.length, 1);
  assert.deepEqual(unbound[0].accounts, []);
});

test("the account rule names the binding, whether it spills, and refuses by default", () => {
  const rooms = config(
    [
      { scope: { kind: "room", id: "company" }, harness: "claude", accounts: ["5x"], spill: false },
      { scope: { kind: "role", role: "peer" }, harness: "codex", accounts: ["acc1", "acc2"], spill: true },
    ],
    [pool("ultra", ["*"], ["acc1", "acc2"])],
  );
  assert.equal(
    accountRule(rooms, "claude", { roomId: "company", role: "lead" }),
    "bound to Claude 5x (company) (room company) only; refuses when spent",
  );
  assert.match(
    accountRule(rooms, "codex", { roomId: "x", role: "peer" }),
    /role peer\); spills to pool ultra/,
  );
  assert.equal(accountRule(rooms, "codex", { roomId: "x", role: "lead" }), "pool ultra; refuses when spent");
  assert.equal(
    accountRule(rooms, "claude", { roomId: "company" }, () => "Acme"),
    "bound to Claude 5x (company) (room Acme) only; refuses when spent",
  );
  assert.equal(accountRule(rooms, "claude", {}), "host login");
});

test("room binding wins over role over host", () => {
  const bound = (scope: Binding["scope"], id: string): Binding => ({
    scope,
    harness: "codex",
    accounts: [id],
    spill: false,
  });
  const rooms = config(
    [
      bound({ kind: "host" }, "acc2"),
      bound({ kind: "role", role: "peer" }, "acc1"),
      bound({ kind: "room", id: "r" }, "acc2"),
    ],
    [],
  );
  assert.match(accountRule(rooms, "codex", { roomId: "r", role: "peer" }), /room r/);
  assert.match(accountRule(rooms, "codex", { roomId: "other", role: "peer" }), /role peer/);
  assert.match(accountRule(rooms, "codex", { roomId: "other", role: "lead" }), /host default/);
});

test("removing a pool also removes it as an overflow target", () => {
  const pools = [pool("pro", ["gpt-6.2-astra*"], ["acc1"], ["ultra"]), pool("ultra", ["*"], ["acc2"])];
  const next = removePool(pools, "codex", "ultra");
  assert.deepEqual(
    next.map((p) => [p.id, p.overflowTo]),
    [["pro", []]],
  );
});

test("a pool's coverage of the live model catalog shows which models go where and which go nowhere", () => {
  const pools = [pool("pro", ["gpt-6.2-astra*"], ["acc1"]), pool("ultra", ["gpt-6.1-sol*"], ["acc2"])];
  const catalog = ["gpt-6.2-astra-high", "gpt-6.1-sol-high", "claude-sonnet-5-5"];
  assert.deepEqual(coverage(pools, "codex", pools[0], catalog).served, ["gpt-6.2-astra-high"]);
  assert.deepEqual(coverage(pools, "codex", pools[0], catalog).unserved, ["claude-sonnet-5-5"]);
});

test("patterns are trimmed and a pool never ends up with none; bindings holding an account are named", () => {
  assert.deepEqual(cleanPatterns([" a* ", "a*", ""]), ["a*"]);
  assert.deepEqual(cleanPatterns(["", " "]), ["*"]);
  assert.equal(newPool("codex", [pool("pool-1", ["*"], [])]).id, "pool-2");
  const b: Binding[] = [
    { scope: { kind: "role", role: "peer" }, harness: "codex", accounts: ["acc1"], spill: false },
  ];
  assert.deepEqual(bindingsHolding(b, "codex", "acc1"), ["role peer"]);
  assert.deepEqual(bindingsHolding(b, "codex", "acc2"), []);
});

test("a usage card shows used percent and reset per window, and unknown usage is never shown as full or empty", async () => {
  const { usageLines } = await import("../shared/account-pools-edit");
  const at = (value: number | string | null) => `@${value}`;
  const lines = usageLines(
    {
      limitedUntil: 1000,
      error: null,
      snapshot: {
        harness: "codex",
        account: "acc1",
        plan: "ultra",
        fetchedAt: "2026-11-17T12:00:00Z",
        groups: [
          {
            id: "codex",
            label: "Codex",
            models: ["gpt-*"],
            windows: [
              { kind: "5h", windowMinutes: 300, usedPct: 42.4, resetsAt: "2026-11-17T15:00:00Z" },
              { kind: "weekly", windowMinutes: 10080, usedPct: 99.6, resetsAt: null },
            ],
          },
        ],
      },
    },
    at,
  );
  assert.deepEqual(
    lines.map((l) => l.text),
    [
      "Limited until @1000",
      "5-hour: 42% used · resets @2026-11-17T15:00:00Z",
      "Weekly: 100% used · resets unknown",
      "Read @2026-11-17T12:00:00Z",
    ],
  );
  assert.equal(lines[2].level, "bad");
  const unknown = usageLines({ snapshot: null, limitedUntil: null, error: "Quota could not be read." }, at);
  assert.deepEqual(unknown, [{ text: "Usage unknown · Quota could not be read.", level: "muted" }]);
});
