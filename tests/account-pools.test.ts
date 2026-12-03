import assert from "node:assert/strict";
import { chmod, lstat, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import {
  accountSourcePath,
  addCodexAccount,
  chooseAccount,
  eligibleAccounts,
  limitsFromMembers,
  readPools,
  removeAccount,
  renameAccount,
  writePools,
} from "../server/account-pools";
import { selectedClaudeAccount } from "../server/claude-accounts.mjs";
import type { Harness, QuotaSnapshot } from "../shared/account-pools";
import { temporary } from "./temp";

const NOW = Date.parse("2026-11-16T12:30:00Z");
const iso = (ms: number) => new Date(ms).toISOString();
const noMembers = { members: () => [] };
/** One all-models group whose 5h window is `usedPct` spent, resetting at `resetsAt`. */
const used = (
  harness: Harness,
  account: string,
  usedPct: number,
  resetsAt = NOW + 3600e3,
): QuotaSnapshot => ({
  harness,
  account,
  plan: null,
  fetchedAt: iso(NOW),
  groups: [
    {
      id: harness,
      models: ["*"],
      fallback: true,
      windows: [{ kind: "5h", windowMinutes: 300, usedPct, resetsAt: iso(resetsAt) }],
    },
  ],
});

async function host() {
  const root = await temporary("alliance-pools-");
  const home = join(root, "home");
  await mkdir(home, { mode: 0o700 });
  const json = (name: string, value: unknown) =>
    writeFile(join(home, name), JSON.stringify(value), { mode: 0o600 });
  const claude = (accounts: string[], extra: Record<string, unknown> = {}) =>
    json("claude-accounts.json", { version: 1, accounts, defaultAccount: "legacy", roles: {}, ...extra });
  const claudeProjects = (projects: Record<string, string>) =>
    json("claude-project-accounts.json", { version: 1, projects });
  const codexAuth = async (name: string) => {
    const path = join(root, "codex", name, "auth.json");
    await mkdir(join(root, "codex", name), { recursive: true });
    await writeFile(path, `{"tokens":{"access_token":"SECRET-${name}"}}`, { mode: 0o600 });
    return path;
  };
  /** The shared ChatGPT login plus named accounts registered by path, as `accounts add` leaves them. */
  const codex = async (accounts: string[]) => {
    await json("auth-source.json", { codex: { path: await codexAuth("legacy") } });
    for (const id of accounts) await addCodexAccount(home, id, await codexAuth(id));
  };
  return { root, home, json, claude, claudeProjects, codexAuth, codex };
}

/* ---------- migration: default configuration selects exactly what runs today ---------- */

test("Claude: an untouched legacy default with accounts provisioned runs the [20x, 5x] pool; no accounts keeps legacy", async () => {
  const h = await host();
  await h.claude([]);
  const bare = await chooseAccount({
    home: h.home,
    harness: "claude",
    store: noMembers,
    now: NOW,
    quotaOf: async () => null,
  });
  assert.equal(bare.account, "legacy");
  await h.claude(["5x", "20x"]);
  const state = await readPools(h.home);
  assert.deepEqual(
    state.pools.map((p) => [p.id, p.accounts]),
    [["claude", ["20x", "5x"]]],
  );
  const used = (account: string, five: number): QuotaSnapshot => ({
    harness: "claude",
    account,
    plan: null,
    fetchedAt: iso(NOW),
    groups: [
      {
        id: "claude",
        models: ["*"],
        fallback: true,
        windows: [{ kind: "5h", windowMinutes: 300, usedPct: five, resetsAt: iso(NOW + 3600e3) }],
      },
    ],
  });
  const quotas: Record<string, QuotaSnapshot> = { "20x": used("20x", 90), "5x": used("5x", 10) };
  const choice = await chooseAccount({
    home: h.home,
    harness: "claude",
    store: noMembers,
    now: NOW,
    quotaOf: async (_h, id) => quotas[id],
  });
  assert.equal(choice.account, "5x", "auto by remaining quota");
  const tie = await chooseAccount({
    home: h.home,
    harness: "claude",
    store: noMembers,
    now: NOW,
    quotaOf: async () => null,
  });
  assert.equal(tie.account, "20x", "unknown quota: personal 20x first");
});

test("Claude pins keep selecting what selectedClaudeAccount selects today", async () => {
  const h = await host();
  const room = "33333333-3333-4333-8333-333333333333";
  const other = "44444444-4444-4444-8444-444444444444";
  const settings = { roles: { lead: "legacy", peer: "20x" } };
  await h.claude(["5x", "20x"], { defaultAccount: "5x", ...settings });
  await h.claudeProjects({ [room]: "20x" });
  const config = {
    accounts: ["5x", "20x"],
    defaultAccount: "5x",
    roles: settings.roles,
    projects: { [room]: "20x" },
  };
  for (const [roomId, role] of [
    [room, "peer"],
    [other, "peer"],
    [other, "lead"],
    [other, "hq"],
  ] as const) {
    const today = selectedClaudeAccount(config as never, role, roomId);
    const choice = await chooseAccount({
      home: h.home,
      harness: "claude",
      roomId,
      role,
      store: noMembers,
      now: NOW,
      quotaOf: async () => null,
    });
    assert.equal(choice.account, today, `${role} in ${roomId}`);
  }
});

test("Codex: the one ChatGPT login is a pool of one; a second account joins the pool; sources are paths only", async () => {
  const h = await host();
  const legacy = await h.codexAuth("legacy");
  await h.json("auth-source.json", { codex: { path: legacy } });
  const state = await readPools(h.home);
  assert.deepEqual(
    state.pools.map((p) => [p.harness, p.id, p.accounts]),
    [["codex", "codex", ["legacy"]]],
  );
  assert.deepEqual(await accountSourcePath(h.home, "codex", "legacy"), { kind: "host-login", path: legacy });
  const second = await h.codexAuth("plus");
  await addCodexAccount(h.home, "plus", second, "Plus");
  assert.deepEqual(await accountSourcePath(h.home, "codex", "plus"), {
    kind: "codex-auth-source",
    path: second,
  });
  assert.equal(await accountSourcePath(h.home, "codex", "ghost"), null);
  assert.deepEqual((await readPools(h.home)).pools[0].accounts, ["legacy", "plus"]);
  await chmod(second, 0o644);
  assert.equal((await readPools(h.home)).accounts.find((a) => a.id === "plus")?.loggedIn, false);
  await assert.rejects(addCodexAccount(h.home, "bad", join(h.root, "nope.json")), /owner-only file/);
});

test("no state the registry shows or stores contains a credential", async () => {
  const h = await host();
  await h.codex(["plus"]);
  const state = await readPools(h.home);
  await writePools(h.home, { revision: state.revision, pools: state.pools, bindings: state.bindings });
  const everything =
    JSON.stringify(await readPools(h.home)) + (await readFile(join(h.home, "account-pools.json"), "utf8"));
  assert.doesNotMatch(everything, /SECRET/);
});

/* ---------- writes ---------- */

test("pools.write: owner-only atomic file, stale revision refused, unknown account refused", async () => {
  const h = await host();
  await h.codex(["plus", "pro"]);
  const first = await readPools(h.home);
  const pools = [
    {
      harness: "codex" as const,
      id: "pro",
      label: "Pro",
      models: ["gpt-6.2-astra*"],
      accounts: ["pro"],
      overflowTo: ["main"],
    },
    {
      harness: "codex" as const,
      id: "main",
      label: "Main",
      models: ["*"],
      accounts: ["legacy", "plus"],
      overflowTo: [],
    },
  ];
  const written = await writePools(h.home, { revision: first.revision, pools });
  assert.equal((await lstat(join(h.home, "account-pools.json"))).mode & 0o777, 0o600);
  assert.deepEqual(
    (await readdir(h.home)).filter((f) => f.endsWith(".tmp") || f.includes("lock")),
    [],
  );
  assert.deepEqual(
    written.pools.map((p) => p.id),
    ["pro", "main"],
  );
  assert.notEqual(written.revision, first.revision);
  await assert.rejects(writePools(h.home, { revision: first.revision, pools }), /changed; reload/);
  await assert.rejects(
    writePools(h.home, { revision: written.revision, pools: [{ ...pools[0], accounts: ["ghost"] }] }),
    /not registered/,
  );
  await assert.rejects(
    writePools(h.home, {
      revision: written.revision,
      pools: [{ ...pools[0], overflowTo: ["other-harness-pool"] }],
    }),
    /not another codex pool/,
  );
  // The Claude registry it wraps changing underneath also invalidates a stale save.
  await h.claude(["5x"], { defaultAccount: "5x" });
  await assert.rejects(writePools(h.home, { revision: written.revision, pools }), /changed; reload/);
});

test("a model routes to the pool with the most specific pattern; overflow only where the pool opted in", async () => {
  const h = await host();
  await h.codex(["plus", "pro"]);
  const state = await readPools(h.home);
  const pool = (id: string, models: string[], accounts: string[], overflowTo: string[] = []) => ({
    harness: "codex" as const,
    id,
    label: id,
    models,
    accounts,
    overflowTo,
  });
  await writePools(h.home, {
    revision: state.revision,
    pools: [pool("pro", ["gpt-6.2-astra*"], ["pro"]), pool("main", ["*"], ["plus", "legacy"])],
  });
  const reset = NOW + 2400e3;
  const spentPro = async (_h: Harness, id: string) =>
    used("codex", id, { pro: 100, plus: 10 }[id] ?? 30, reset);
  const ask = (model: string) =>
    chooseAccount({
      home: h.home,
      harness: "codex",
      model,
      store: noMembers,
      now: NOW,
      quotaOf: spentPro,
      // The test logins hold no real token to refresh.
      codexFresh: async () => ({ state: "fresh" }) as never,
    });
  assert.equal((await ask("gpt-6.1-sol")).account, "plus");
  const refused = await ask("gpt-6.2-astra");
  assert.equal(refused.account, null);
  assert.equal(refused.account === null && refused.refusal.earliestReset, reset);
  assert.deepEqual(await eligibleAccounts({ home: h.home, harness: "codex", model: "gpt-6.2-astra" }), [
    "pro",
  ]);
  const now = await readPools(h.home);
  await writePools(h.home, {
    revision: now.revision,
    pools: now.pools.map((p) => (p.id === "pro" ? { ...p, overflowTo: ["main"] } : p)),
  });
  assert.equal((await ask("gpt-6.2-astra")).account, "plus");
  assert.deepEqual(await eligibleAccounts({ home: h.home, harness: "codex", model: "gpt-6.2-astra" }), [
    "pro",
    "plus",
    "legacy",
  ]);
});

test("a room binding: only its accounts, refusal with reset when spent, spill is opt-in", async () => {
  const h = await host();
  const room = "55555555-5555-4555-8555-555555555555";
  await h.claude(["5x", "20x"]);
  const state = await readPools(h.home);
  const spent5x: QuotaSnapshot = {
    harness: "claude",
    account: "5x",
    plan: null,
    fetchedAt: iso(NOW),
    groups: [
      {
        id: "c",
        models: ["*"],
        fallback: true,
        windows: [{ kind: "5h", windowMinutes: 300, usedPct: 100, resetsAt: iso(NOW + 7200e3) }],
      },
    ],
  };
  const quotaOf = async (_h: Harness, id: string) => (id === "5x" ? spent5x : null);
  const bind = async (spill: boolean) => {
    const current = await readPools(h.home);
    await writePools(h.home, {
      revision: current.revision,
      bindings: [{ scope: { kind: "room", id: room }, harness: "claude", accounts: ["5x"], spill }],
    });
  };
  await bind(false);
  const refused = await chooseAccount({
    home: h.home,
    harness: "claude",
    roomId: room,
    store: noMembers,
    now: NOW,
    quotaOf,
  });
  assert.equal(refused.account, null);
  assert.equal(refused.account === null && refused.refusal.earliestReset, NOW + 7200e3);
  assert.equal(
    (
      await chooseAccount({
        home: h.home,
        harness: "claude",
        roomId: "elsewhere",
        store: noMembers,
        now: NOW,
        quotaOf,
      })
    ).account,
    "20x",
  );
  await bind(true);
  const spilled = await chooseAccount({
    home: h.home,
    harness: "claude",
    roomId: room,
    store: noMembers,
    now: NOW,
    quotaOf,
  });
  assert.equal(spilled.account, "20x");
  assert.ok(state.revision);
});

test("an unbind cancels a carried-over pin without touching the old registry; a binding equal to a pin is not duplicated", async () => {
  const h = await host();
  await h.claude(["5x", "20x"], { defaultAccount: "5x" });
  const before = await readFile(join(h.home, "claude-accounts.json"), "utf8");
  const state = await readPools(h.home);
  const claudePins = (s: typeof state) => s.bindings.filter((b) => b.harness === "claude");
  assert.equal(claudePins(state).length, 1);
  const same = await writePools(h.home, { revision: state.revision, bindings: state.bindings });
  assert.equal(JSON.parse(await readFile(join(h.home, "account-pools.json"), "utf8")).bindings.length, 0);
  assert.equal(claudePins(same)[0].origin, "legacy-pin");
  const cancelled = await writePools(h.home, { revision: same.revision, bindings: [] });
  assert.deepEqual(
    claudePins(cancelled).map((b) => [b.origin, b.accounts]),
    [["registry", []]],
  );
  assert.equal(await readFile(join(h.home, "claude-accounts.json"), "utf8"), before);
  const choice = await chooseAccount({
    home: h.home,
    harness: "claude",
    store: noMembers,
    now: NOW,
    quotaOf: async () => null,
  });
  assert.equal(choice.account, "20x", "pin cancelled: the pool decides");
});

test("remove: refused while bound, otherwise dropped from its pools; the host login stays; rename keeps ids", async () => {
  const h = await host();
  await h.codex(["plus", "pro"]);
  let state = await readPools(h.home);
  state = await writePools(h.home, {
    revision: state.revision,
    bindings: [{ scope: { kind: "role", role: "peer" }, harness: "codex", accounts: ["pro"], spill: false }],
  });
  await assert.rejects(
    removeAccount(h.home, { harness: "codex", id: "pro", revision: state.revision }),
    /bound by role peer/,
  );
  await assert.rejects(
    removeAccount(h.home, { harness: "codex", id: "legacy", revision: state.revision }),
    /cannot be removed/,
  );
  state = await renameAccount(h.home, {
    harness: "codex",
    id: "plus",
    label: "Personal Plus",
    revision: state.revision,
  });
  assert.equal(state.accounts.find((a) => a.id === "plus")?.label, "Personal Plus");
  state = await writePools(h.home, { revision: state.revision, pools: state.pools });
  state = await removeAccount(h.home, { harness: "codex", id: "plus", revision: state.revision });
  assert.deepEqual(
    state.accounts.filter((a) => a.harness === "codex").map((a) => a.id),
    ["legacy", "pro"],
  );
  assert.deepEqual(state.pools.find((p) => p.id === "codex")?.accounts, ["legacy", "pro"]);
  // The login's files stay (only the registration is removed).
  assert.ok((await lstat(join(h.root, "codex", "plus", "auth.json"))).isFile());
});

test("claude remove deletes the stored credential, then the registration", async () => {
  const h = await host();
  await h.claude(["5x", "20x"]);
  const removed: string[] = [];
  let state = await readPools(h.home);
  state = await removeAccount(
    h.home,
    { harness: "claude", id: "5x", revision: state.revision },
    async (id: string) => void removed.push(id),
  );
  assert.deepEqual(removed, ["5x"]);
  assert.deepEqual(
    state.accounts.filter((a) => a.harness === "claude" && a.id !== "legacy").map((a) => a.id),
    ["20x"],
  );
  await assert.rejects(
    removeAccount(h.home, { harness: "claude", id: "20x", revision: state.revision }, async () => {
      throw new Error("keychain locked");
    }),
    /keychain locked/,
  );
  assert.ok(
    (await readPools(h.home)).accounts.some((a) => a.id === "20x"),
    "credential not deleted: account stays listed",
  );
});

test("an account-pools file from 0.2.6 with agy accounts, pools and bindings reads without them; a save drops them", async () => {
  const h = await host();
  await h.claude(["5x", "20x"]);
  // As writePools and renameAccount wrote it while agy was a harness; the agy registry beside it stays.
  await h.json("agy-accounts.json", {
    version: 1,
    accounts: { acc1: { home: join(h.root, "logins", "acc1") } },
    defaultAccount: "auto",
    roles: {},
    projects: {},
  });
  await h.json("account-pools.json", {
    version: 1,
    configured: ["claude", "codex", "agy"],
    pools: [
      {
        harness: "claude",
        id: "claude",
        label: "Claude",
        models: ["*"],
        accounts: ["20x", "5x"],
        overflowTo: [],
      },
      {
        harness: "agy",
        id: "pro",
        label: "Pro",
        models: ["gemini-4-hydrogen*"],
        accounts: ["acc1"],
        overflowTo: ["ultra"],
      },
      { harness: "agy", id: "ultra", label: "Ultra", models: ["*"], accounts: ["acc1"], overflowTo: [] },
    ],
    bindings: [
      { scope: { kind: "role", role: "peer" }, harness: "agy", accounts: ["acc1"], spill: false },
      { scope: { kind: "role", role: "lead" }, harness: "claude", accounts: ["5x"], spill: false },
    ],
    labels: { "agy:acc1": "Personal Ultra", "claude:5x": "Company" },
    codex: {},
  });
  const state = await readPools(h.home);
  assert.deepEqual(
    [state.accounts, state.pools, state.bindings]
      .flat()
      .filter((entry) => !["claude", "codex"].includes(entry.harness)),
    [],
  );
  assert.deepEqual(
    state.pools.map((p) => [p.harness, p.id]),
    [["claude", "claude"]],
  );
  assert.equal(state.accounts.find((a) => a.id === "5x")?.label, "Company");
  const lead = await chooseAccount({
    home: h.home,
    harness: "claude",
    role: "lead",
    store: noMembers,
    now: NOW,
    quotaOf: async () => null,
  });
  assert.equal(lead.account, "5x");
  await writePools(h.home, { revision: state.revision, pools: state.pools, bindings: state.bindings });
  const saved = await readFile(join(h.home, "account-pools.json"), "utf8");
  assert.doesNotMatch(saved, /agy/);
  assert.deepEqual(JSON.parse(saved).labels, { "claude:5x": "Company" });
  // The Human's AGY logins are not the registry's to remove.
  assert.ok((await lstat(join(h.home, "agy-accounts.json"))).isFile());
});

/* ---------- limits and the spent re-read ---------- */

test("limits are per account for every harness, and a recorded limit holds only that account", async () => {
  const h = await host();
  await h.claude(["5x", "20x"]);
  const members = [
    { provider: "alliance-claude-peer", limited: { until: NOW + 600e3, messageId: null, account: "20x" } },
    { provider: "alliance-codex-peer", limited: { until: NOW + 900e3, messageId: null, account: "plus" } },
    { provider: "alliance-claude-lead", limited: { until: NOW + 900e3, messageId: null } },
    // A member of a harness Alliance no longer runs (0.2.6 and older) holds no account of any harness.
    { provider: "alliance-agy-peer", limited: { until: NOW + 900e3, messageId: null, account: "acc1" } },
  ];
  assert.deepEqual(limitsFromMembers(members as never, NOW), [
    { harness: "claude", account: "20x", until: NOW + 600e3 },
    { harness: "codex", account: "plus", until: NOW + 900e3 },
  ]);
  const choice = await chooseAccount({
    home: h.home,
    harness: "claude",
    store: { members: () => members as never },
    now: NOW,
    quotaOf: async () => null,
  });
  assert.equal(choice.account, "5x");
});

test("a spent reading is re-read before refusing: rolling windows may have recovered", async () => {
  const h = await host();
  await h.claude(["5x"]);
  const spent = used("claude", "5x", 100);
  const fresh = used("claude", "5x", 20);
  const reads: boolean[] = [];
  const choice = await chooseAccount({
    home: h.home,
    harness: "claude",
    store: noMembers,
    now: NOW,
    quotaOf: async (_h, _id, options) => {
      reads.push(!!options?.force);
      return options?.force ? fresh : spent;
    },
  });
  assert.equal(choice.account, "5x");
  assert.deepEqual(reads, [false, true]);
  const stillSpent = await chooseAccount({
    home: h.home,
    harness: "claude",
    store: noMembers,
    now: NOW,
    quotaOf: async () => spent,
  });
  assert.equal(stillSpent.account, null);
});
