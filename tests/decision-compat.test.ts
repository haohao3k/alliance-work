import assert from "node:assert/strict";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { revertClosedDecisions } from "../scripts/rollback-compat.mjs";
import { describeLifecycle } from "../server/authority";
import { type MemberRecord, RoomStore } from "../server/store";
import { Member } from "../shared/contracts";
import { temporary } from "./temp";

const NOW = Date.parse("2026-11-17T00:00:00Z");
const idle = { status: "idle", archived: false, permissions: 0 };

/**
 * Every combination of decision, scope and bookkeeping a production store held on 2026-11-17 (one
 * member each, from a snapshot of 1,209 members), and what each meant then.
 */
const snapshot: {
  name: string;
  has: Partial<MemberRecord>;
  archived: boolean;
  state: "rejected" | "awaiting-decision" | "archived" | "archivable";
}[] = [
  {
    name: "accepted technical, archived",
    has: { decision: "accepted", decisionScope: "technical", decisionBy: "owner", decisionTurnId: "t" },
    archived: true,
    state: "archived",
  },
  {
    name: "accepted technical, at rest",
    has: { decision: "accepted", decisionScope: "technical", decisionBy: "owner", decisionTurnId: "t" },
    archived: false,
    state: "archivable",
  },
  {
    name: "accepted product, archived",
    has: { decision: "accepted", decisionScope: "product", decisionBy: "owner", decisionTurnId: "t" },
    archived: true,
    state: "archived",
  },
  {
    name: "accepted, no scope or actor recorded, archived",
    has: { decision: "accepted" },
    archived: true,
    state: "archived",
  },
  {
    name: "rejected, still open",
    has: { decision: "rejected", decisionBy: "owner", decisionTurnId: "t" },
    archived: false,
    state: "rejected",
  },
  {
    name: "rejected, archived",
    has: { decision: "rejected", decisionBy: "owner", decisionTurnId: "t" },
    archived: true,
    state: "archived",
  },
  { name: "open, archived", has: { decision: "open" }, archived: true, state: "archived" },
  { name: "open", has: { decision: "open" }, archived: false, state: "awaiting-decision" },
];

test("every decision shape a production store held keeps its meaning and still reads", async () => {
  const home = await temporary("alliance-decision-shapes-");
  const store = new RoomStore(home);
  store.addRoom({
    id: "room",
    cwd: home,
    title: "t",
    workspaceId: "w",
    mission: "m",
    artifacts: home,
    createdAt: new Date(NOW).toISOString(),
  });
  try {
    for (const [index, shape] of snapshot.entries()) {
      const id = `member-${index}`;
      store.saveMember({
        id,
        roomId: "room",
        role: "peer",
        provider: "alliance-codex-peer",
        parentId: null,
        assignment: "a",
        lastOutcome: "completed",
        resultPath: null,
        lastTurnId: "t",
        lastTurnEndedAt: NOW - 3600000,
        decisionEvidence: shape.has.decision === "open" ? null : join(home, `${id}.json`),
        launchKey: null,
        launchHash: null,
        decision: "open",
        ...shape.has,
        ...(shape.has.decision !== "open" && shape.has.decisionBy !== undefined
          ? { decisionAt: new Date(NOW - 1800000).toISOString() }
          : {}),
        ...(shape.archived ? { archivedAt: new Date(NOW - 60000).toISOString() } : {}),
      });
      const stored = store.member(id) as MemberRecord;
      assert.equal(Member.shape.decision.safeParse(stored.decision).success, true, shape.name);
      const view = describeLifecycle(store, stored, { ...idle, archived: shape.archived }, NOW);
      assert.equal(view.state, shape.state, shape.name);
    }
  } finally {
    store.close();
  }
});

test("rolling back to a release that does not know closed turns each close-out into the rejection it was", async () => {
  const home = await temporary("alliance-closed-rollback-");
  const store = new RoomStore(home);
  store.addRoom({
    id: "room",
    cwd: home,
    title: "t",
    workspaceId: "w",
    mission: "m",
    artifacts: home,
    createdAt: new Date(NOW).toISOString(),
  });
  for (const [id, decision] of [
    ["closed-lane", "closed"],
    ["accepted-lane", "accepted"],
    ["rejected-lane", "rejected"],
  ] as const)
    store.saveMember({
      id,
      roomId: "room",
      role: "peer",
      provider: "alliance-codex-peer",
      parentId: null,
      assignment: "a",
      lastOutcome: "completed",
      resultPath: null,
      decision,
      decisionEvidence: null,
      launchKey: null,
      launchHash: null,
    });
  store.close();
  assert.equal(revertClosedDecisions(home), 1);
  const db = new DatabaseSync(join(home, "rooms.sqlite"), { readOnly: true });
  const decisions = Object.fromEntries(
    db
      .prepare("SELECT id, json_extract(data,'$.decision') AS decision FROM members")
      .all()
      .map((row) => [row.id, row.decision]),
  );
  db.close();
  assert.deepEqual(decisions, {
    "closed-lane": "rejected",
    "accepted-lane": "accepted",
    "rejected-lane": "rejected",
  });
  assert.equal(revertClosedDecisions(home), 0);
});
