import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import type { PaseoApi } from "@getpaseo/client";
import { projectRoot } from "../scripts/profiles.mjs";
import { runVerification } from "../server/evidence.mjs";
import { AllianceRuntime } from "../server/runtime";
import { newTurn } from "../server/store";
import { temporary } from "./temp";

async function fixture() {
  const home = await temporary("alliance-decision-hygiene-");
  const repo = join(home, "repo");
  await mkdir(repo, { recursive: true });
  await writeFile(join(repo, "app.txt"), "v1\n");
  await writeFile(join(home, "profiles.json"), JSON.stringify({ home, root: projectRoot, profiles: {} }));
  const runtime = await new AllianceRuntime(home).ready();
  const sent: Array<{ id: string; text: string }> = [];
  const agents: Record<string, any> = {
    hq: {
      id: "hq",
      provider: "alliance-claude-hq",
      status: "idle",
      archivedAt: null,
      model: "claude-opus-5-5",
      runtimeInfo: { provider: "claude", model: "claude-opus-5-5" },
      pendingPermissions: [],
    },
    peer: {
      id: "peer",
      provider: "alliance-codex-peer",
      status: "idle",
      archivedAt: null,
      model: "gpt-6.1-sol",
      runtimeInfo: { provider: "codex", model: "gpt-6.1-sol" },
      pendingPermissions: [],
    },
  };
  const api = {
    agents: {
      list: async () => ({ entries: Object.values(agents).map((agent) => ({ agent })) }),
      ref: (id: string) => ({
        refresh: async () => (agents[id] ? { agent: agents[id] } : null),
        send: async (text: string) => {
          sent.push({ id, text });
        },
        timeline: { refetch: async () => ({ entries: [], hasOlder: false }) },
      }),
    },
    workspaces: {
      open: async () => ({ id: "ws-1", refresh: async () => ({ title: "Room" }), setTitle: async () => {} }),
      ref: () => ({ id: "ws-1", refresh: async () => ({ title: "Room" }), setTitle: async () => {} }),
    },
  } as unknown as PaseoApi;

  const room = await runtime.createRoom({ cwd: repo, title: "Room", mission: "m" }, api);
  runtime.store.saveMember({
    id: "hq",
    roomId: room.id,
    role: "hq",
    provider: "alliance-claude-hq",
    parentId: null,
    assignment: join(room.artifacts, "assignments/hq.md"),
    cwd: repo,
    lastOutcome: null,
    resultPath: null,
    decision: "open",
    decisionEvidence: null,
    launchKey: null,
    launchHash: null,
  });
  runtime.store.saveMember({
    id: "peer",
    roomId: room.id,
    role: "peer",
    provider: "alliance-codex-peer",
    parentId: "hq",
    assignment: join(room.artifacts, "assignments/peer.md"),
    cwd: repo,
    lastOutcome: "completed",
    lastTurnId: "t-1",
    turnStartedAt: 1000,
    resultPath: null,
    decision: "open",
    decisionEvidence: null,
    launchKey: null,
    launchHash: null,
  });

  const proof = await runVerification({
    cwd: repo,
    output: join(room.artifacts, "evidence/run1"),
    inputs: ["app.txt"],
    scenario: "check",
    kind: "test",
    command: [process.execPath, "-e", "process.exit(0)"],
  });
  return { home, repo, room, runtime, api, agents, sent, proof };
}

test("decision provenance freezes actual HQ runtime model and identifies terminal Human decisions", async (t) => {
  const f = await fixture();
  t.after(() => f.runtime.close());

  const resAi = await f.runtime.disposition(
    "peer",
    "accepted",
    f.proof.report.candidate.digest,
    f.proof.path,
    undefined,
    "hq",
    f.api,
  );
  assert.equal(resAi.saved, true);
  assert.deepEqual(resAi.decisionActor, {
    kind: "ai",
    role: "hq",
    harness: "claude",
    model: "claude-opus-5-5",
  });
  const savedEvidence = f.runtime.store.member("peer")?.decisionEvidence;
  assert.ok(savedEvidence);
  const record = JSON.parse(await readFile(savedEvidence, "utf8"));
  assert.equal(record.decisionActor.model, "claude-opus-5-5");

  // New turn resets decision, and terminal Human caller records kind=human
  f.runtime.store.updateMember("peer", newTurn("t-2", 2000));
  const resHuman = await f.runtime.disposition(
    "peer",
    "accepted",
    f.proof.report.candidate.digest,
    f.proof.path,
    undefined,
    null,
    f.api,
  );
  assert.equal(resHuman.saved, true);
  assert.equal(resHuman.decisionActor?.kind, "human");
});

test("reject with --rework delivers rework via tell in one step; reject without --rework warns; rework is refused on accept", async (t) => {
  const f = await fixture();
  t.after(() => f.runtime.close());

  await assert.rejects(
    f.runtime.disposition(
      "peer",
      "accepted",
      f.proof.report.candidate.digest,
      f.proof.path,
      undefined,
      "hq",
      f.api,
      undefined,
      undefined,
      { rework: "not allowed on accept" },
    ),
    /reject --rework/,
  );

  const withoutRework = await f.runtime.disposition(
    "peer",
    "rejected",
    "handback",
    "Missing edge case",
    undefined,
    "hq",
    f.api,
  );
  assert.equal(withoutRework.saved, true);
  assert.equal(f.sent.length, 0);
  assert.match(withoutRework.warning ?? "", /NOT woken/);

  const withRework = await f.runtime.disposition(
    "peer",
    "rejected",
    "handback",
    "Missing edge case",
    undefined,
    "hq",
    f.api,
    undefined,
    undefined,
    { rework: "Add empty-input test" },
  );
  assert.equal(withRework.saved, true);
  assert.equal(withRework.rework?.sent, true);
  assert.equal(f.sent.length, 1);
  assert.match(f.sent[0].text, /Add empty-input test/);
  assert.equal(f.runtime.store.member("peer")?.reworkCount, 2);

  // 3rd rejection enqueues Observer rework anomaly when a Supervisor exists
  f.runtime.store.saveMember({
    id: "sup",
    roomId: f.room.id,
    role: "supervisor",
    provider: "alliance-codex-supervisor",
    parentId: "hq",
    assignment: "a",
    lastOutcome: null,
    resultPath: null,
    decision: "open",
    decisionEvidence: null,
    launchKey: null,
    launchHash: null,
  });
  await f.runtime.disposition(
    "peer",
    "rejected",
    "handback",
    "Still broken",
    undefined,
    "hq",
    f.api,
    undefined,
    undefined,
    { park: true },
  );
  assert.equal(f.runtime.store.member("peer")?.reworkCount, 3);
  assert.equal(f.runtime.store.observerDigests({ observerId: "sup" }).length, 1);
});

test("mid-turn generation change prevents publishing stale decision", async (t) => {
  const f = await fixture();
  t.after(() => f.runtime.close());
  f.agents.peer.status = "running";
  await assert.rejects(
    f.runtime.disposition(
      "peer",
      "accepted",
      f.proof.report.candidate.digest,
      f.proof.path,
      undefined,
      "hq",
      f.api,
    ),
    /mid-turn/,
  );
});
