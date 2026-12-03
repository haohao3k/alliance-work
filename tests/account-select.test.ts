import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import type { Account, Binding, Harness, Pool, QuotaSnapshot } from "../shared/account-pools";
import { selectAccount } from "../shared/account-select";
import { codexSnapshot, parseClaudeUsage } from "../shared/quota-normalize";

const fixture = (name: string) => readFileSync(`${import.meta.dirname}/fixtures/quota/${name}`, "utf8");
const now = Date.parse("2026-11-17T10:30:00Z");
const iso = (ms: number) => new Date(ms).toISOString();

const account = (harness: Harness, id: string, loggedIn = true): Account => ({
  harness,
  id,
  label: id,
  plan: null,
  source: { kind: "host-login" },
  loggedIn,
});
const pool = (
  harness: Harness,
  id: string,
  models: string[],
  accounts: string[],
  overflowTo: string[] = [],
): Pool => ({
  harness,
  id,
  label: id,
  models,
  accounts,
  overflowTo,
});
/** A one-group snapshot with a 5h and a weekly window, `used` percent each. */
const snap = (
  harness: Harness,
  id: string,
  windows: { five?: number; weekly?: number; fableWeekly?: number },
  at = now,
  reset = { five: iso(now + 3 * 3600e3), weekly: iso(now + 5 * 86400e3) },
): QuotaSnapshot => ({
  harness,
  account: id,
  plan: null,
  fetchedAt: iso(at),
  groups: [
    {
      id: "all",
      models: ["*"],
      windows: [
        ...(windows.five === undefined
          ? []
          : [{ kind: "5h" as const, windowMinutes: 300, usedPct: windows.five, resetsAt: reset.five }]),
        ...(windows.weekly === undefined
          ? []
          : [
              {
                kind: "weekly" as const,
                windowMinutes: 10080,
                usedPct: windows.weekly,
                resetsAt: reset.weekly,
              },
            ]),
        ...(windows.fableWeekly === undefined
          ? []
          : [
              {
                kind: "weekly" as const,
                windowMinutes: 10080,
                usedPct: windows.fableWeekly,
                resetsAt: reset.weekly,
                appliesTo: ["*fable*"],
              },
            ]),
      ],
    },
  ],
});
const base = {
  harness: "claude" as Harness,
  limits: [],
  quotas: {},
  now,
};
const cfg = (accounts: Account[], pools: Pool[], bindings: Binding[] = []) => ({ accounts, pools, bindings });
const claude = cfg(
  [account("claude", "20x"), account("claude", "5x")],
  [pool("claude", "claude", ["*"], ["20x", "5x"])],
);

test("the pool picks the account with the most remaining quota, the smallest window deciding", () => {
  const choice = selectAccount({
    ...base,
    config: claude,
    model: "claude-sonnet-5-5",
    quotas: {
      "20x": snap("claude", "20x", { five: 10, weekly: 90 }),
      "5x": snap("claude", "5x", { five: 50, weekly: 50 }),
    },
  });
  assert.equal(choice.account, "5x");
});

test("a spent window excludes the account; a quota that could not be read ranks after known quota but is still tried", () => {
  const spent = snap("claude", "20x", { five: 100, weekly: 10 });
  assert.equal(
    selectAccount({
      ...base,
      config: claude,
      quotas: { "20x": spent, "5x": snap("claude", "5x", { five: 95, weekly: 95 }) },
    }).account,
    "5x",
  );
  assert.equal(
    selectAccount({
      ...base,
      config: claude,
      quotas: { "20x": snap("claude", "20x", { five: 40 }), "5x": null },
    }).account,
    "20x",
  );
  assert.equal(
    selectAccount({ ...base, config: claude, quotas: { "20x": spent, "5x": null } }).account,
    "5x",
  );
});

test("a binding wins over the pool even when the pool has more quota; a bound spent account refuses with its reset, no spill", () => {
  const bound = cfg(claude.accounts, claude.pools, [
    { scope: { kind: "room", id: "acme" }, harness: "claude", accounts: ["5x"], spill: false },
  ]);
  const quotas = {
    "20x": snap("claude", "20x", { five: 0, weekly: 0 }),
    "5x": snap("claude", "5x", { five: 20, weekly: 20 }),
  };
  const choice = selectAccount({ ...base, config: bound, roomId: "acme", quotas });
  assert.equal(choice.account, "5x");
  assert.equal(choice.account && choice.via.kind, "binding");
  const empty = { ...quotas, "5x": snap("claude", "5x", { five: 100, weekly: 40 }) };
  const refused = selectAccount({ ...base, config: bound, roomId: "acme", quotas: empty });
  assert.equal(refused.account, null);
  assert.equal(refused.account === null && refused.refusal.earliestReset, now + 3 * 3600e3);
  assert.equal(selectAccount({ ...base, config: bound, roomId: "other", quotas: empty }).account, "20x");
});

test("spill on a binding lets a spent room use the pool, and says so", () => {
  const bound = cfg(claude.accounts, claude.pools, [
    { scope: { kind: "room", id: "acme" }, harness: "claude", accounts: ["5x"], spill: true },
  ]);
  const choice = selectAccount({
    ...base,
    config: bound,
    roomId: "acme",
    quotas: { "5x": snap("claude", "5x", { five: 100 }), "20x": snap("claude", "20x", { five: 10 }) },
  });
  assert.equal(choice.account, "20x");
  assert.ok(choice.account && choice.via.kind === "binding" && choice.via.spilled);
});

test("room beats role beats host binding", () => {
  const config = cfg(
    [account("claude", "20x"), account("claude", "5x"), account("claude", "legacy")],
    claude.pools,
    [
      { scope: { kind: "host" }, harness: "claude", accounts: ["legacy"], spill: false },
      { scope: { kind: "role", role: "peer" }, harness: "claude", accounts: ["20x"], spill: false },
      { scope: { kind: "room", id: "r1" }, harness: "claude", accounts: ["5x"], spill: false },
    ],
  );
  assert.equal(selectAccount({ ...base, config, roomId: "r1", role: "peer" }).account, "5x");
  assert.equal(selectAccount({ ...base, config, roomId: "r2", role: "peer" }).account, "20x");
  assert.equal(selectAccount({ ...base, config, roomId: "r2", role: "lead" }).account, "legacy");
});

test("an unbind (empty binding) hands the scope back to the pool", () => {
  const config = cfg(claude.accounts, claude.pools, [
    { scope: { kind: "host" }, harness: "claude", accounts: [], spill: false },
  ]);
  assert.equal(selectAccount({ ...base, config }).account, "20x");
});

test("a spent pool refuses with the earliest reset of its logged-in accounts and never spills", () => {
  const config = cfg(
    [account("claude", "20x"), account("claude", "5x"), account("claude", "old", false)],
    [pool("claude", "claude", ["*"], ["20x", "5x", "old"])],
  );
  const refused = selectAccount({
    ...base,
    config,
    quotas: {
      "20x": snap("claude", "20x", { weekly: 100 }, now, { five: "", weekly: iso(now + 4 * 3600e3) }),
      "5x": snap("claude", "5x", { five: 100 }),
    },
  });
  assert.equal(refused.account, null);
  assert.ok(refused.account === null);
  assert.equal(refused.refusal.code, "spent");
  assert.equal(refused.refusal.earliestReset, now + 3 * 3600e3);
  assert.match(refused.refusal.reason, /old: not logged in/);
});

test("a recorded limit holds exactly its account until its time, per harness", () => {
  const first = selectAccount({
    ...base,
    config: claude,
    limits: [{ harness: "claude", account: "20x", until: now + 600e3 }],
  });
  assert.equal(first.account, "5x");
  const other = selectAccount({
    ...base,
    config: claude,
    limits: [{ harness: "codex", account: "20x", until: now + 600e3 }],
  });
  assert.equal(other.account, "20x");
  const past = selectAccount({
    ...base,
    config: claude,
    limits: [{ harness: "claude", account: "20x", until: now - 1 }],
  });
  assert.equal(past.account, "20x");
});

const routed = cfg(
  [account("claude", "20x"), account("claude", "5x"), account("claude", "max1")],
  [pool("claude", "fable", ["claude-fable*"], ["max1"]), pool("claude", "claude", ["*"], ["20x", "5x"])],
);

test("the most specific model pattern picks the pool: fable to its own pool, anything else to the main one", () => {
  const fable = selectAccount({ ...base, config: routed, model: "claude-fable-5-2" });
  assert.equal(fable.account, "max1");
  assert.ok(fable.account && fable.via.kind === "pool" && fable.via.pool === "fable");
  assert.equal(selectAccount({ ...base, config: routed, model: "claude-opus-5-5" }).account, "20x");
});

test("a spent pool refuses unless it opted into overflow; overflow goes only to a pool that serves the model", () => {
  const quotas = { max1: snap("claude", "max1", { five: 100 }) };
  const refused = selectAccount({ ...base, config: routed, model: "claude-fable-5-2", quotas });
  assert.equal(refused.account, null);
  const open = cfg(routed.accounts, [
    pool("claude", "fable", ["claude-fable*"], ["max1"], ["claude"]),
    pool("claude", "claude", ["*"], ["20x", "5x"]),
  ]);
  const overflowed = selectAccount({ ...base, config: open, model: "claude-fable-5-2", quotas });
  assert.equal(overflowed.account, "20x");
  assert.ok(overflowed.account && overflowed.via.kind === "pool" && overflowed.via.overflowFrom === "fable");
  const narrow = cfg(routed.accounts, [
    pool("claude", "fable", ["claude-fable*"], ["max1"], ["claude"]),
    pool("claude", "claude", ["claude-opus*"], ["20x", "5x"]),
  ]);
  assert.equal(selectAccount({ ...base, config: narrow, model: "claude-fable-5-2", quotas }).account, null);
});

test("an account stays under its agent while it has quota; a switch names both accounts", () => {
  const quotas = { "20x": snap("claude", "20x", { five: 60 }), "5x": snap("claude", "5x", { five: 5 }) };
  const kept = selectAccount({ ...base, config: claude, current: "5x", quotas });
  assert.equal(kept.account, "5x");
  assert.equal(kept.account && kept.switched, undefined);
  const moved = selectAccount({
    ...base,
    config: claude,
    current: "5x",
    quotas: { ...quotas, "5x": snap("claude", "5x", { five: 100 }) },
  });
  assert.equal(moved.account, "20x");
  assert.deepEqual(moved.account && moved.switched, { from: "5x", to: "20x" });
});

test("a pinned account is a binding of one account: spent refuses, unregistered refuses", () => {
  const spent = selectAccount({
    ...base,
    config: claude,
    pinnedAccount: "5x",
    quotas: { "5x": snap("claude", "5x", { five: 100 }) },
  });
  assert.equal(spent.account, null);
  const ghost = selectAccount({ ...base, config: claude, pinnedAccount: "nope" });
  assert.ok(ghost.account === null);
  assert.equal(ghost.refusal.code, "unregistered");
});

test("old or already-reset snapshots are never trusted as full or as spent", () => {
  const old = snap("claude", "20x", { five: 100 }, now - 10 * 60e3);
  assert.equal(selectAccount({ ...base, config: claude, quotas: { "20x": old } }).account, "20x");
  const reset = snap("claude", "20x", { five: 100 }, now - 30e3, {
    five: iso(now - 1000),
    weekly: iso(now + 86400e3),
  });
  const choice = selectAccount({ ...base, config: claude, quotas: { "20x": reset } });
  assert.equal(choice.account, "20x");
});

test("weekly Fable only limits Fable models", () => {
  const quotas = {
    "20x": snap("claude", "20x", { weekly: 20, fableWeekly: 100 }),
    "5x": snap("claude", "5x", { weekly: 50 }),
  };
  assert.equal(selectAccount({ ...base, config: claude, model: "claude-fable-5-2", quotas }).account, "5x");
  assert.equal(selectAccount({ ...base, config: claude, model: "claude-opus-5-5", quotas }).account, "20x");
});

/* Quota parsing from the real raw outputs saved by the quota spike (2026-11-17). */
test("Claude /usage: 20x has no 5h window (unknown, not spent); weekly Fable is scoped; resets carry their zone", () => {
  const at = iso(now);
  const twenty = parseClaudeUsage(fixture("claude-usage-20x.txt"), "20x", at);
  const windows = twenty.groups[0].windows;
  assert.deepEqual(
    windows.map((w) => [w.kind, w.usedPct, w.appliesTo]),
    [
      ["weekly", 39, undefined],
      ["weekly", 19, ["*fable*"]],
    ],
  );
  assert.equal(windows[0].resetsAt, "2026-11-22T17:59:00.000Z"); // Nov 23 12:59am Asia/Saigon (UTC+7)
  const five = parseClaudeUsage(fixture("claude-usage-5x.txt"), "5x", at);
  assert.deepEqual(
    five.groups[0].windows.map((w) => [w.kind, w.usedPct]),
    [
      ["5h", 33],
      ["weekly", 12],
      ["weekly", 1],
    ],
  );
  assert.equal(five.groups[0].windows[0].resetsAt, "2026-11-17T13:39:00.000Z"); // 8:39pm Asia/Saigon
  assert.equal(
    selectAccount({ ...base, config: claude, quotas: { "20x": twenty, "5x": five } }).account,
    "5x",
  );
  assert.throws(() => parseClaudeUsage("Login required.", "20x", at));
});

test("Codex rate limits: windows are read by duration, never assumed primary=5h; the reached signal spends the account", () => {
  const read = (name: string) => JSON.parse(fixture(name));
  const pro = codexSnapshot("pro", read("codex-rate-limits-pro.json"), iso(now));
  assert.deepEqual(
    pro.groups[0].windows.map((w) => [w.kind, w.windowMinutes, w.usedPct]),
    [["weekly", 10080, 92]],
  );
  assert.equal(pro.plan, "pro");
  const plus = codexSnapshot("plus", read("codex-rate-limits-plus.json"), iso(now));
  assert.deepEqual(
    plus.groups[0].windows.map((w) => [w.kind, w.windowMinutes]),
    [
      ["5h", 300],
      ["weekly", 10080],
    ],
  );
  const body = read("codex-rate-limits-plus.json");
  body.rateLimits.rateLimitReachedType = "workspace_member_usage_limit_reached";
  const reached = codexSnapshot("plus", body, iso(now));
  const config = cfg(
    [account("codex", "pro"), account("codex", "plus")],
    [pool("codex", "codex", ["*"], ["plus", "pro"])],
  );
  const choice = selectAccount({ ...base, harness: "codex", config, quotas: { plus: reached, pro: pro } });
  assert.equal(choice.account, "pro");
});
