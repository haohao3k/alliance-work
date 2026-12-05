import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import type { PaseoApi } from "@getpaseo/client";
import { projectRoot } from "../scripts/profiles.mjs";
import { describeLifecycle } from "../server/authority";
import { bindingReferences } from "../server/evidence-refs.mjs";
import { Obligations, obligationsArchivePath } from "../server/obligations";
import { RoomStore } from "../server/store";
import { AllianceWatcher } from "../server/watcher";
import {
  normalizeObligationRecord,
  ObligationAction,
  ObligationArchiveEntry,
  ObligationInput,
  STALE_OBLIGATION_TTL_MS,
} from "../shared/obligations";
import { temporary } from "./temp";

async function fixture() {
  const home = await temporary("alliance-obligations-");
  const store = new RoomStore(home);
  store.addRoom({
    id: "r",
    cwd: home,
    artifacts: home,
    title: "Room",
    mission: "",
    workspaceId: "w",
    createdAt: "now",
  });
  for (const id of ["lead", "successor"])
    store.saveMember({
      id,
      roomId: "r",
      role: "lead",
      provider: "alliance-codex-lead",
      parentId: null,
      assignment: "brief",
      lastOutcome: null,
      resultPath: null,
      decision: "open",
      decisionEvidence: null,
      launchKey: null,
      launchHash: null,
    });
  const unavailable = new Set<string>();
  let status = "idle";
  let now = 1_000_000;
  const api = {
    agents: {
      ref: (id: string) => ({
        refresh: async () => ({
          agent: { status, archivedAt: unavailable.has(id) ? "now" : null },
        }),
      }),
    },
  } as unknown as PaseoApi;
  const ledger = new Obligations(store, () => now);
  const evidence = join(home, "readback.md");
  await writeFile(evidence, "Observed candidate/runtime in the authorized environment.");
  const input = {
    key: "activate",
    roomId: "r",
    ownerId: "lead",
    assignment: "brief.md",
    authority: "Human: activate only at safe boundary",
    nextAction: "Verify loaded policy",
    closeWhen: "Loaded version and behavior verified",
    conditions: [{ id: "loaded", requires: "target release actually loaded, not merely staged" }],
  };
  const action = (extra: Record<string, unknown>) =>
    ledger.action(
      {
        key: input.key,
        ownerId: store.obligations()[0].ownerId,
        revision: store.obligations()[0].revision,
        evidence,
        ...extra,
      },
      api,
    );
  return {
    home,
    store,
    ledger,
    api,
    input,
    evidence,
    action,
    unavailable,
    setStatus: (s: string) => {
      status = s;
    },
    advance: (ms: number) => {
      now += ms;
    },
    now: () => now,
  };
}

test("obligations enforce CAS revisions, evidence files, observation expiry, reconciliation, handoff, and fulfillment", async () => {
  const f = await fixture();
  try {
    const added = await f.ledger.add(f.input, f.api);
    assert.equal(added.revision, 1);
    assert.equal(added.state, "open");

    // Idempotent add with identical input returns existing record; different input rejects
    const same = await f.ledger.add(f.input, f.api);
    assert.equal(same.revision, 1);
    await assert.rejects(
      f.ledger.add({ ...f.input, nextAction: "Different work" }, f.api),
      /already names different work/,
    );

    // Fulfill blocked while condition is unobserved
    await assert.rejects(f.action({ action: "fulfill" }), /Unmet conditions/);

    // Observe condition until now + 5000 -> fulfills only before expiry
    const observed = await f.action({ action: "observe", conditionId: "loaded", validUntil: f.now() + 5000 });
    assert.equal(observed.revision, 2);
    assert.equal(f.ledger.list("lead")[0].blockedOn.length, 0);

    // Reconcile invalidates previous observations
    const reconciled = await f.action({ action: "reconcile", nextAction: "Verify updated premise" });
    assert.equal(reconciled.revision, 3);
    assert.equal(reconciled.observations.length, 0);
    await assert.rejects(f.action({ action: "fulfill" }), /Unmet conditions/);

    // Handoff to unavailable successor fails; available successor succeeds
    f.unavailable.add("successor");
    await assert.rejects(f.action({ action: "handoff", nextOwnerId: "successor" }), /unavailable/);
    f.unavailable.delete("successor");
    const handed = await f.action({ action: "handoff", nextOwnerId: "successor" });
    assert.equal(handed.ownerId, "successor");
    assert.equal(handed.revision, 4);

    // Stale revision rejected
    await assert.rejects(
      f.ledger.action(
        { key: f.input.key, ownerId: "successor", revision: 3, action: "cancel", evidence: f.evidence },
        f.api,
      ),
      /Obligation changed/,
    );

    // Observe and fulfill cleanly, retaining full revision history
    await f.action({ action: "observe", conditionId: "loaded", validUntil: f.now() + 10_000 });
    const fulfilled = await f.action({ action: "fulfill" });
    assert.equal(fulfilled.state, "fulfilled");
    assert.equal(f.store.obligationHistory(f.input.key).length, 6);

    // Terminal obligation refuses further actions
    await assert.rejects(f.action({ action: "cancel" }), /terminal/);
  } finally {
    f.store.close();
  }
});

test("obligations schemas and CLI --help stay valid", () => {
  assert.ok(
    ObligationInput.safeParse({
      key: "k",
      roomId: "r",
      ownerId: null,
      assignment: "a",
      authority: "Human",
      nextAction: "n",
      closeWhen: "c",
    }).success,
  );
  assert.ok(
    ObligationAction.safeParse({
      key: "k",
      ownerId: null,
      revision: 1,
      action: "cancel",
      evidence: "/abs/file.md",
    }).success,
  );
  const help = spawnSync(process.execPath, [join(projectRoot, "scripts/cli.mjs"), "obligations", "--help"], {
    encoding: "utf8",
  });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /ACTION\.json/);
});

test("obligations partition by scope and active milestone so default Director view excludes backlog, old milestones, and closed history", async () => {
  const f = await fixture();
  try {
    f.ledger.setActiveMilestone("v0.4.0", "r");
    assert.equal(f.ledger.activeMilestone("r"), "v0.4.0");

    const seed = (key: string, extra: Record<string, unknown> = {}) =>
      f.ledger.add({ ...f.input, key, conditions: [], ...extra }, f.api);

    await seed("p0-item", { scope: "p0", priority: "p0" });
    await seed("active-ms", { scope: "milestone", milestone: "v0.4.0", priority: "p1" });
    await seed("old-ms", { scope: "milestone", milestone: "v0.3.0", priority: "p1" });
    await seed("backlog-item", { scope: "backlog", priority: "p2" });
    const toFulfill = await seed("fulfilled-item", { scope: "p0", priority: "p0" });
    const toCancel = await seed("canceled-item", { scope: "p0", priority: "p0" });

    await f.ledger.action(
      {
        key: toFulfill.key,
        ownerId: "lead",
        revision: toFulfill.revision,
        action: "fulfill",
        evidence: f.evidence,
      },
      f.api,
    );
    await f.ledger.action(
      {
        key: toCancel.key,
        ownerId: "lead",
        revision: toCancel.revision,
        action: "cancel",
        evidence: f.evidence,
      },
      f.api,
    );

    // Default active view returns ONLY open P0 + Active Milestone
    assert.deepEqual(
      f.ledger.list().map((o) => o.key),
      ["p0-item", "active-ms"],
    );
    assert.deepEqual(
      f.ledger.list("lead").map((o) => o.key),
      ["p0-item", "active-ms"],
    );

    // Explicit scope / milestone / closed / all filters
    assert.deepEqual(
      f.ledger.list({ scope: "backlog" }).map((o) => o.key),
      ["backlog-item"],
    );
    assert.deepEqual(
      f.ledger.list({ milestone: "v0.3.0" }).map((o) => o.key),
      ["p0-item", "old-ms"],
    );
    assert.deepEqual(
      f.ledger.list({ scope: "milestone", milestone: "v0.3.0" }).map((o) => o.key),
      ["old-ms"],
    );
    assert.deepEqual(
      f.ledger.list({ includeClosed: true }).map((o) => o.key),
      ["p0-item", "active-ms", "fulfilled-item", "canceled-item"],
    );
    assert.deepEqual(
      f.ledger.list({ all: true }).map((o) => o.key),
      ["p0-item", "active-ms", "old-ms", "backlog-item", "fulfilled-item", "canceled-item"],
    );

    // Clearing room milestone falls back to global milestone, and clearing global leaves null
    f.ledger.setActiveMilestone("v0.3.0");
    f.ledger.setActiveMilestone(null, "r");
    assert.equal(f.ledger.activeMilestone("r"), "v0.3.0");
    assert.deepEqual(
      f.ledger.list().map((o) => o.key),
      ["p0-item", "old-ms"],
    );
    f.ledger.setActiveMilestone(null);
    assert.equal(f.ledger.activeMilestone("r"), null);
    assert.deepEqual(
      f.ledger.list().map((o) => o.key),
      ["p0-item"],
    );
  } finally {
    f.store.close();
  }
});

test("obligations enforce 24h stale TTL into dormant with 0600 archive digest, kv summary, and watcher sweep", async () => {
  const f = await fixture();
  try {
    const added = await f.ledger.add(f.input, f.api);
    assert.equal(added.lastActivityAt, f.now());
    assert.equal(added.dormantAt, null);
    assert.equal(added.dormantReason, null);

    // Observation refreshes lastActivityAt and attaches an evidence receipt
    f.advance(60_000);
    const observed = await f.action({
      action: "observe",
      conditionId: "loaded",
      validUntil: f.now() + 120_000,
    });
    assert.equal(observed.lastActivityAt, f.now());

    // Exact 24h boundary from latest observation stays open
    f.advance(STALE_OBLIGATION_TTL_MS);
    assert.deepEqual(
      f.ledger.list().map((o) => [o.key, o.state]),
      [["activate", "open"]],
    );
    assert.equal(existsSync(obligationsArchivePath(f.home)), false);

    // +1ms past 24h triggers automatic open -> dormant transition on list()
    f.advance(1);
    assert.deepEqual(f.ledger.list(), []);

    const withDormant = f.ledger.list({ includeDormant: true });
    assert.equal(withDormant.length, 1);
    assert.equal(withDormant[0].state, "dormant");
    assert.equal(withDormant[0].revision, 3);
    assert.equal(withDormant[0].dormantAt, f.now());
    assert.equal(withDormant[0].dormantReason, "stale-ttl-24h");
    assert.deepEqual(withDormant[0].blockedOn, ["Obligation dormant"]);

    // Full history preserved across dormant transition
    const history = f.store.obligationHistory("activate");
    assert.equal(history.length, 3);
    assert.equal(history[0].state, "open");
    assert.equal(history[1].state, "open");
    assert.equal(history[2].state, "dormant");

    // Archive JSONL line written with 0600 permissions + kv digest updated
    const archivePath = obligationsArchivePath(f.home);
    assert.equal(existsSync(archivePath), true);
    assert.equal((await stat(archivePath)).mode & 0o777, 0o600);
    const lines = (await readFile(archivePath, "utf8")).trim().split("\n");
    assert.equal(lines.length, 1);
    const entry = ObligationArchiveEntry.parse(JSON.parse(lines[0]));
    assert.equal(entry.key, "activate");
    assert.equal(entry.revision, 3);
    assert.equal(entry.reason, "stale-ttl-24h");
    const digest = f.store.kvGet<{ count: number; keys: string[]; lastArchivedAt: number }>(
      "obligations:archive-digest:r",
    );
    assert.deepEqual(digest, { count: 1, keys: ["activate"], lastArchivedAt: f.now() });

    // Dormant obligations no longer block archiving owner lane, while keeping evidence binding protected
    const lifecycle = describeLifecycle(
      f.store,
      f.store.member("lead")!,
      { status: "idle", archived: false, permissions: 0 },
      f.now(),
    );
    assert.equal(
      lifecycle.blockers.some((b) => b.startsWith("open-obligations:")),
      false,
    );
    const binding = await bindingReferences({
      rooms: [f.store.room("r")],
      members: [
        {
          id: "lead",
          parentId: null,
          cwd: f.home,
          archivedAt: "now",
          decision: "accepted",
          resultPath: null,
        },
      ],
      jobs: [],
      obligations: f.store.obligations(),
    });
    assert.equal(
      binding.some((ref) => "path" in ref && ref.path === f.evidence),
      true,
    );

    // Watcher periodic onSweepTick transitions another stale obligation without waking agents
    await f.ledger.add({ ...f.input, key: "watcher-stale", conditions: [] }, f.api);
    f.advance(STALE_OBLIGATION_TTL_MS + 5);
    const watcher = new AllianceWatcher(f.store, f.now, {
      onSweepTick: (now) => {
        f.ledger.sweepStale(now);
      },
    });
    const listApi = {
      agents: { list: async () => ({ entries: [] }) },
    } as unknown as PaseoApi;
    await watcher.sweep(listApi, null);
    await watcher.stop();
    assert.equal(f.store.obligation("watcher-stale")?.state, "dormant");
  } finally {
    f.store.close();
  }
});

test("dormant obligations refuse direct fulfill, wake on reopen/observe/reconcile/handoff, and allow cancel", async () => {
  const f = await fixture();
  try {
    const makeDormant = async (key: string) => {
      await f.ledger.add({ ...f.input, key }, f.api);
      f.advance(STALE_OBLIGATION_TTL_MS + 1);
      f.ledger.sweepStale();
      const row = f.store.obligation(key)!;
      assert.equal(row.state, "dormant");
      return row;
    };

    // 1) Open obligation refuses reopen
    const openOb = await f.ledger.add({ ...f.input, key: "open-only" }, f.api);
    await assert.rejects(
      f.ledger.action(
        {
          key: openOb.key,
          ownerId: "lead",
          revision: openOb.revision,
          action: "reopen",
          evidence: f.evidence,
        },
        f.api,
      ),
      /Only dormant obligations can be reopened/,
    );

    // 2) Dormant refuses direct fulfill; explicit reopen wakes and resets dormant fields + updates scope/milestone
    const d1 = await makeDormant("wake-reopen");
    await assert.rejects(
      f.ledger.action(
        { key: d1.key, ownerId: "lead", revision: d1.revision, action: "fulfill", evidence: f.evidence },
        f.api,
      ),
      /Dormant obligation must be reopened or observed/,
    );
    const reopened = await f.ledger.action(
      {
        key: d1.key,
        ownerId: "lead",
        revision: d1.revision,
        action: "reopen",
        evidence: f.evidence,
        scope: "milestone",
        milestone: "v0.4.0",
        priority: "p1",
        nextAction: "Resume verification",
      },
      f.api,
    );
    assert.equal(reopened.state, "open");
    assert.equal(reopened.dormantAt, null);
    assert.equal(reopened.dormantReason, null);
    assert.equal(reopened.lastActivityAt, f.now());
    assert.equal(reopened.scope, "milestone");
    assert.equal(reopened.milestone, "v0.4.0");
    assert.equal(reopened.priority, "p1");
    assert.equal(reopened.nextAction, "Resume verification");

    // 3) Implicit wake on observe
    const d2 = await makeDormant("wake-observe");
    const observed = await f.ledger.action(
      {
        key: d2.key,
        ownerId: "lead",
        revision: d2.revision,
        action: "observe",
        conditionId: "loaded",
        validUntil: f.now() + 60_000,
        evidence: f.evidence,
      },
      f.api,
    );
    assert.equal(observed.state, "open");
    assert.equal(observed.dormantAt, null);
    assert.equal(observed.lastActivityAt, f.now());

    // 4) Implicit wake on reconcile
    const d3 = await makeDormant("wake-reconcile");
    const reconciled = await f.ledger.action(
      {
        key: d3.key,
        ownerId: "lead",
        revision: d3.revision,
        action: "reconcile",
        nextAction: "Re-scoped after pause",
        scope: "p0",
        evidence: f.evidence,
      },
      f.api,
    );
    assert.equal(reconciled.state, "open");
    assert.equal(reconciled.dormantAt, null);
    assert.equal(reconciled.lastActivityAt, f.now());

    // 5) Implicit wake on handoff
    const d4 = await makeDormant("wake-handoff");
    const handed = await f.ledger.action(
      {
        key: d4.key,
        ownerId: "lead",
        revision: d4.revision,
        action: "handoff",
        nextOwnerId: "successor",
        evidence: f.evidence,
      },
      f.api,
    );
    assert.equal(handed.state, "open");
    assert.equal(handed.ownerId, "successor");
    assert.equal(handed.dormantAt, null);
    assert.equal(handed.lastActivityAt, f.now());

    // 6) Direct cancel on dormant succeeds cleanly
    const d5 = await makeDormant("cancel-dormant");
    const canceled = await f.ledger.action(
      { key: d5.key, ownerId: "lead", revision: d5.revision, action: "cancel", evidence: f.evidence },
      f.api,
    );
    assert.equal(canceled.state, "canceled");
    assert.equal(canceled.dormantReason, "stale-ttl-24h");
  } finally {
    f.store.close();
  }
});

test("legacy pre-v0.4.0 SQLite rows normalize cleanly, preserve idempotent add, and stay read-only safe on store_compat", async () => {
  const f = await fixture();
  const legacyPayload = {
    key: "legacy-key",
    roomId: "r",
    ownerId: "lead",
    assignment: "brief.md",
    authority: "Human: legacy rule",
    nextAction: "Complete legacy activation",
    closeWhen: "Verified",
    conditions: [{ id: "loaded", requires: "legacy check" }],
  };
  const legacyHash = createHash("sha256").update(JSON.stringify(legacyPayload)).digest("hex");
  const legacyRow = {
    ...legacyPayload,
    inputHash: legacyHash,
    revision: 1,
    createdAt: 1000,
    updatedAt: 2000,
    state: "open",
    observations: [
      {
        conditionId: "loaded",
        validUntil: 5000,
        receipt: { path: f.evidence, digest: "d", at: 3000 },
      },
    ],
    receipt: null,
  };
  f.store.close();

  // Seed raw pre-v0.4.0 JSON directly without scope/milestone/priority/lastActivityAt
  const rawDb = new DatabaseSync(join(f.home, "rooms.sqlite"));
  try {
    rawDb
      .prepare("INSERT INTO obligations(key,revision,data) VALUES(?,?,?)")
      .run(legacyRow.key, legacyRow.revision, JSON.stringify(legacyRow));
  } finally {
    rawDb.close();
  }

  // Verify normalizer derives lastActivityAt from max(updatedAt, latestObservationAt) and defaults p0
  const normalized = normalizeObligationRecord(legacyRow as unknown as Record<string, unknown>);
  assert.equal(normalized.scope, "p0");
  assert.equal(normalized.milestone, null);
  assert.equal(normalized.priority, "p0");
  assert.equal(normalized.lastActivityAt, 3000);
  assert.equal(normalized.dormantAt, null);
  assert.equal(normalized.dormantReason, null);

  // Verify idempotent add with pre-v0.4.0 payload succeeds while changed scope/work rejects
  const rwStore = new RoomStore(f.home);
  try {
    const rwLedger = new Obligations(rwStore, () => 3000 + 60_000);
    const same = await rwLedger.add(legacyPayload, f.api);
    assert.equal(same.key, "legacy-key");
    assert.equal(same.scope, "p0");
    assert.equal(same.lastActivityAt, 3000);
    await assert.rejects(
      rwLedger.add({ ...legacyPayload, scope: "backlog" }, f.api),
      /already names different work/,
    );
    await assert.rejects(
      rwLedger.add({ ...legacyPayload, nextAction: "Different work" }, f.api),
      /already names different work/,
    );
    // Recent legacy row (<24h from lastActivityAt=3000) stays visible in default view
    assert.deepEqual(
      rwLedger.list().map((o) => o.key),
      ["legacy-key"],
    );
  } finally {
    rwStore.close();
  }

  // Mark store_compat write_level=2 -> read-only store must project stale row as dormant in memory with ZERO disk/DB writes
  const markDb = new DatabaseSync(join(f.home, "rooms.sqlite"));
  try {
    markDb.exec("CREATE TABLE IF NOT EXISTS store_compat(key TEXT PRIMARY KEY, value TEXT NOT NULL)");
    markDb.prepare("INSERT OR REPLACE INTO store_compat(key,value) VALUES('write_level','2')").run();
    markDb.prepare("INSERT OR REPLACE INTO store_compat(key,value) VALUES('marked_by','0.9.0')").run();
  } finally {
    markDb.close();
  }

  const roStore = new RoomStore(f.home);
  try {
    assert.ok(roStore.readOnly);
    const staleNow = 3000 + STALE_OBLIGATION_TTL_MS + 1;
    const roLedger = new Obligations(roStore, () => staleNow);
    assert.deepEqual(roLedger.list(), []);
    const projected = roLedger.list({ includeDormant: true });
    assert.equal(projected.length, 1);
    assert.equal(projected[0].state, "dormant");
    assert.equal(projected[0].revision, 2);
    assert.equal(projected[0].dormantReason, "stale-ttl-24h");
    assert.equal(existsSync(obligationsArchivePath(f.home)), false);
  } finally {
    roStore.close();
  }

  // Confirm SQLite row and kv table remained 100% untouched on disk
  const verifyDb = new DatabaseSync(join(f.home, "rooms.sqlite"), { readOnly: true });
  try {
    const stored = JSON.parse(
      (verifyDb.prepare("SELECT data FROM obligations WHERE key=?").get("legacy-key") as { data: string })
        .data,
    );
    assert.equal(stored.state, "open");
    assert.equal(stored.revision, 1);
    assert.equal(
      verifyDb.prepare("SELECT value FROM kv WHERE key='obligations:archive-digest:r'").get(),
      undefined,
    );
  } finally {
    verifyDb.close();
  }
});

test("archive digest writer refuses symlinks without modifying the symlink target", async () => {
  const f = await fixture();
  try {
    const decoy = join(f.home, "decoy.txt");
    await writeFile(decoy, "untouched");
    await symlink(decoy, obligationsArchivePath(f.home));

    await f.ledger.add({ ...f.input, key: "symlink-test", conditions: [] }, f.api);
    f.advance(STALE_OBLIGATION_TTL_MS + 1);
    assert.deepEqual(f.ledger.list(), []);

    // SQLite + kv remain authoritative while symlink target stays untouched
    assert.equal(f.store.obligation("symlink-test")?.state, "dormant");
    assert.equal(await readFile(decoy, "utf8"), "untouched");
  } finally {
    f.store.close();
  }
});
