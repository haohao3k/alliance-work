import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import type { PaseoApi } from "@getpaseo/client";
import { projectRoot } from "../scripts/profiles.mjs";
import { Obligations } from "../server/obligations";
import { RoomStore } from "../server/store";
import { ObligationAction, ObligationInput } from "../shared/obligations";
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
