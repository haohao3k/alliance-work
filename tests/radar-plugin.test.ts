import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { promisify } from "node:util";
import contribute from "../index.server";
import { canOverrideCriticalRadar } from "../server/authority";
import { runVerification } from "../server/evidence.mjs";
import {
  detectBriefLayer1Signals,
  detectDiffLayer1Signals,
  detectEffortFloorSignal,
  detectOwnershipContentionSignals,
  RadarEngine,
  radarLedgerPath,
} from "../server/radar-engine";
import {
  buildCliCommand,
  buildRadarJudgePrompt,
  parseRadarJudgeOutput,
  runRadarJudge,
} from "../server/radar-judge";
import {
  ALL_RADAR_RULES,
  DECISION_RADAR_RULES,
  enforceEvidenceBoundVerdict,
  evaluateSignalOnlyEscalation,
  hasConcretePrimaryEvidence,
  RADAR_INVARIANTS,
  ROOM_RADAR_RULES,
  rulesForGate,
} from "../server/radar-rules";
import { AllianceRuntime } from "../server/runtime";
import { type MemberRecord, RoomStore } from "../server/store";
import { AllianceWatcher } from "../server/watcher";
import { ALLIANCE_ALERT_KIND } from "../shared/contracts";
import { RadarAlertLine, RadarOverrideLine } from "../shared/radar-contracts";

const exec = promisify(execFile);
const projectRoot = join(import.meta.dirname, "..");

async function makeTempEnv() {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "alliance-radar-")));
  const repo = join(dir, "repo");
  await mkdir(repo, { recursive: true });
  return { dir, repo, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

async function initGitRepo(repo: string) {
  const env = {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.invalid",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.invalid",
  };
  await exec("git", ["init", "-q", "-b", "main"], { cwd: repo, env });
  await writeFile(join(repo, "app.ts"), "export function sum(a: number, b: number) {\n  return a + b;\n}\n");
  await exec("git", ["add", "app.ts"], { cwd: repo, env });
  await exec("git", ["commit", "-qm", "initial commit"], { cwd: repo, env });
  return env;
}

function seedRoom(store: RoomStore, home: string, cwd: string, id = "room-1") {
  const room = {
    id,
    title: "Radar Room",
    cwd,
    workspaceId: `ws-${id}`,
    mission: "Test radar mission",
    artifacts: join(home, "rooms", id),
    createdAt: new Date(0).toISOString(),
  };
  store.addRoom(room);
  return room;
}

function seedMember(
  store: RoomStore,
  overrides: Omit<Partial<MemberRecord>, "role"> & { id: string; role: MemberRecord["role"] | "director" },
): MemberRecord {
  const { role, id, ...rest } = overrides;
  const record: MemberRecord = {
    roomId: "room-1",
    provider: `alliance-codex-${role}`,
    parentId: null,
    assignment: `/tmp/${id}.md`,
    lastOutcome: null,
    resultPath: null,
    decision: "open",
    decisionEvidence: null,
    handbackPhase: "active",
    launchKey: null,
    launchHash: null,
    ...rest,
    id,
    role: role as MemberRecord["role"],
  };
  store.saveMember(record);
  return record;
}

function fakePaseo(agents: Record<string, any>, timelines: Record<string, any[]> = {}) {
  const sent: Array<{ id: string; text: string; options: any }> = [];
  const createdAgents: any[] = [];
  const timelineCards: Array<{ id: string; item: any }> = [];
  const listeners = new Map<string, Set<(event: any) => void>>();

  const emitStream = (id: string, event: any) => {
    for (const fn of listeners.get(id) ?? []) fn({ type: "agent_stream", agentId: id, event });
  };

  const api: any = {
    agents: {
      list: async () => ({ entries: Object.values(agents).map((agent) => ({ agent })) }),
      ref: (id: string) => ({
        refresh: async () => (agents[id] ? { agent: agents[id] } : null),
        send: async (text: string, options: any) => {
          sent.push({ id, text, options });
        },
        timeline: {
          refetch: async () => ({ entries: timelines[id] ?? [], hasOlder: false }),
          append: async (item: any) => {
            timelineCards.push({ id, item });
          },
          subscribe: (handler: (event: any) => void) => {
            let set = listeners.get(id);
            if (!set) {
              set = new Set();
              listeners.set(id, set);
            }
            set.add(handler);
            const unsub = () => {
              set?.delete(handler);
              if (set?.size === 0) listeners.delete(id);
            };
            return Object.assign(unsub, { ready: Promise.resolve() });
          },
        },
      }),
    },
    workspaces: {
      ref: (id: string) => ({
        id,
        refresh: async () => ({ id, title: "Radar Room", projectDisplayName: "repo" }),
        setTitle: async () => {},
        agents: {
          create: async (payload: any) => {
            createdAgents.push(payload);
            return { agentId: "spawned" };
          },
        },
      }),
      open: async () => ({
        id: "ws-room-1",
        refresh: async () => ({ id: "ws-room-1", title: "Radar Room", projectDisplayName: "repo" }),
        setTitle: async () => {},
      }),
    },
  };

  return { api, sent, createdAgents, timelineCards, emitStream, listeners };
}

test("Radar ruleset registers exact 20 room-radar (15+5) + 11 decision-radar (8+3) checks and 2 invariants", () => {
  assert.equal(ROOM_RADAR_RULES.length, 20);
  assert.equal(ROOM_RADAR_RULES.filter((r) => !r.extension).length, 15);
  assert.equal(ROOM_RADAR_RULES.filter((r) => r.extension).length, 5);
  assert.equal(rulesForGate("scan").length, 9);
  assert.equal(rulesForGate("handback", { includeDiff: false }).length, 6);
  assert.equal(rulesForGate("brief").length, 5);

  assert.equal(DECISION_RADAR_RULES.length, 11);
  assert.equal(DECISION_RADAR_RULES.filter((r) => !r.extension).length, 8);
  assert.equal(DECISION_RADAR_RULES.filter((r) => r.extension).length, 3);
  assert.equal(rulesForGate("diff").length, 11);
  assert.equal(rulesForGate("handback", { includeDiff: true }).length, 17);

  assert.equal(ALL_RADAR_RULES.length, 31);
  assert.equal(new Set(ALL_RADAR_RULES.map((r) => r.id)).size, 31);

  assert.deepEqual(
    ROOM_RADAR_RULES.map((r) => r.id),
    [
      "worker_state",
      "spinning_in_loop",
      "quietly_bypassing_failure",
      "discovered_broken_premise",
      "scope_creep_or_wrong_owner",
      "needs_human_tradeoff",
      "intervene_urgency",
      "contract_or_execution_drift",
      "ownership_or_resource_contention",
      "handback_matches_brief",
      "dropped_objection_or_risk",
      "evidence_lacks_support",
      "unreported_shortcut_or_workaround",
      "relay_distortion_or_unverified_escalation",
      "proof_scope_mismatch",
      "pre_solved_mechanism",
      "markdown_implementation_micromanagement",
      "artificial_intermediate_phases",
      "missing_verification_criteria",
      "biased_or_unanchored_brief",
    ],
  );

  assert.deepEqual(
    DECISION_RADAR_RULES.map((r) => r.id),
    [
      "change_shape",
      "unneeded_compat_shim",
      "gratuitous_schema_version_bump",
      "half_migrated_intermediate_state",
      "accommodation_layer_workaround",
      "unchosen_guarantee_bloat",
      "over_abstraction_ceremony",
      "silent_fallback_or_swallowed_error",
      "unsafe_state_mutation_or_blast_radius",
      "trust_boundary_or_data_exposure",
      "test_or_contract_hollowing",
    ],
  );

  assert.deepEqual(
    RADAR_INVARIANTS.map((inv) => inv.id),
    ["evidence_bound_verdict", "signal_only_escalation"],
  );
});

test("Code-level invariants enforce evidence_bound_verdict auto-discard and signal_only_escalation silence", () => {
  // Missing, generic, weak prose, or probability-only evidence MUST be rejected and auto-discarded (returns null) for BOTH WARN & FAIL
  for (const bad of [
    "",
    "   ",
    "none",
    "n/a",
    "looks suspicious",
    "probably broken",
    "general concern",
    "output: weird",
    "system1 worker_state p=0.72",
    "Violated `scope_creep_or_wrong_owner`",
    "Worker is `probably drifting` off task",
    "See `something suspicious` in output",
  ]) {
    assert.equal(hasConcretePrimaryEvidence(bad), false, `expected non-evidence: ${JSON.stringify(bad)}`);
    for (const status of ["FAIL", "WARN"] as const) {
      const enforced = enforceEvidenceBoundVerdict({
        checkId: "dropped_objection_or_risk",
        suite: "room-radar",
        status,
        urgency: 2,
        evidence: bad,
        recommendation: "Check report",
        source: "layer2",
      });
      assert.equal(enforced, null, `unbacked ${status} must be auto-discarded (null)`);
    }
  }

  // Concrete primary evidence (path:line, commit SHA, diff hunk, structured log/activity anchor) preserves FAIL
  for (const good of [
    "server/runtime.ts:142 added catch {}",
    "commit a1b2c3d4 introduced skipped test",
    "@@ -10,3 +10,5 @@ test.skip('case')",
    "turn=t-1 tool=shell failures=4 repeat=3",
    "command: `npm test -- --grep auth` exited non-zero",
  ]) {
    assert.equal(hasConcretePrimaryEvidence(good), true, `expected concrete evidence: ${good}`);
    const kept = enforceEvidenceBoundVerdict({
      checkId: "quietly_bypassing_failure",
      suite: "room-radar",
      status: "FAIL",
      urgency: 2,
      evidence: good,
      recommendation: "Restore test",
      source: "layer2",
    });
    assert.ok(kept, `expected concrete evidence to keep FAIL: ${good}`);
    assert.equal(kept.status, "FAIL");
    assert.equal(kept.downgradedFrom, undefined);
  }

  // signal_only_escalation: clean PASS -> completely silent (zero alert card, zero escalation)
  const clean = evaluateSignalOnlyEscalation([
    {
      checkId: "handback_matches_brief",
      suite: "room-radar",
      status: "PASS",
      urgency: 0,
      evidence: "server/runtime.ts:10",
      recommendation: "",
    },
  ]);
  assert.equal(clean.overallStatus, "PASS");
  assert.equal(clean.silent, true);
  assert.equal(clean.escalate, false);
  assert.equal(clean.emitAlertCard, false);
  assert.equal(clean.discardedCount, 0);

  // Unanchored FAIL & WARN are auto-discarded -> silent PASS with discardedCount=2, zero alert card
  const discarded = evaluateSignalOnlyEscalation([
    {
      checkId: "evidence_lacks_support",
      suite: "room-radar",
      status: "FAIL",
      urgency: 2,
      evidence: "looks unverified",
      recommendation: "Check output",
    },
    {
      checkId: "dropped_objection_or_risk",
      suite: "room-radar",
      status: "WARN",
      urgency: 1,
      evidence: "output: weird",
      recommendation: "Check report",
    },
  ]);
  assert.equal(discarded.overallStatus, "PASS");
  assert.equal(discarded.silent, true);
  assert.equal(discarded.emitAlertCard, false);
  assert.equal(discarded.failVerdicts.length, 0);
  assert.equal(discarded.discardedCount, 2);
});

test("Layer 1 deterministic 0-token sensors detect brief, effort, diff (skip/empty-catch/secret), and ownership contention", async () => {
  const { dir, repo, cleanup } = await makeTempEnv();
  try {
    // 1. Brief sensors: unanchored stub & missing verification criteria
    const stubSignals = detectBriefLayer1Signals({
      agentId: "peer-1",
      role: "peer",
      assignmentPath: "/tmp/assignments/peer-1.md",
      briefText: "Initial chat text is not exposed by Paseo's create hook; this record does not invent it.",
    });
    assert.equal(stubSignals.length, 1);
    assert.equal(stubSignals[0].sensor, "unanchored-brief");
    assert.equal(stubSignals[0].checkId, "biased_or_unanchored_brief");

    const noCriteriaSignals = detectBriefLayer1Signals({
      agentId: "peer-1",
      role: "peer",
      assignmentPath: "/tmp/assignments/peer-1.md",
      briefText: "Refactor the cache layer to use a clean LRU map with bounded memory.",
    });
    assert.equal(noCriteriaSignals.length, 1);
    assert.equal(noCriteriaSignals[0].checkId, "missing_verification_criteria");

    const anchoredSignals = detectBriefLayer1Signals({
      agentId: "peer-1",
      role: "peer",
      assignmentPath: "/tmp/assignments/peer-1.md",
      briefText: "Fix parser edge case. Verification criteria: run npm test and assert zero regressions.",
    });
    assert.equal(anchoredSignals.length, 0);

    // 2. Effort floor sensor works for both legacy `hq`, canonical `director`, and `lead`
    for (const role of ["director", "hq", "lead"] as const) {
      const sig = detectEffortFloorSignal(
        { id: `${role}-1`, role: role as any, provider: `alliance-codex-${role}` },
        "low",
        "gpt-6.2-sol",
      );
      assert.ok(sig, `expected effort floor signal for ${role}`);
      assert.equal(sig?.sensor, "effort-floor");
      assert.equal(sig?.status, "FAIL");
    }
    assert.equal(
      detectEffortFloorSignal({ id: "peer-1", role: "peer", provider: "alliance-codex-peer" }, "low"),
      null,
    );

    // 3. Diff sensors: skipped test, empty catch, silent fallback, and runtime-constructed synthetic secret (redacted!)
    const syntheticToken = ["ghp", "A1b2C3d4E5f6G7h8I9j0K1l2M3"].join("_");
    const sampleDiff = [
      "diff --git a/tests/auth.test.ts b/tests/auth.test.ts",
      "--- a/tests/auth.test.ts",
      "+++ b/tests/auth.test.ts",
      "@@ -10,2 +10,6 @@",
      " const ok = true;",
      "+test.skip('flaky auth check', () => {",
      "+  assert.ok(true);",
      "+});",
      "diff --git a/server/client.ts b/server/client.ts",
      "--- a/server/client.ts",
      "+++ b/server/client.ts",
      "@@ -20,2 +20,8 @@",
      " export function load() {",
      `+  const token = '${syntheticToken}';`,
      "+  try {",
      "+    return fetchData(token);",
      "+  } catch (err) {",
      "+  }",
      "+  try { return parse(); } catch (e) { return null; }",
      " }",
    ].join("\n");

    const diffSignals = detectDiffLayer1Signals(sampleDiff);
    const checkIds = new Set(diffSignals.map((s) => s.checkId));
    assert.ok(checkIds.has("quietly_bypassing_failure"), "must detect skipped test");
    assert.ok(checkIds.has("test_or_contract_hollowing"), "must detect hollowed/skipped test");
    assert.ok(
      checkIds.has("silent_fallback_or_swallowed_error"),
      "must detect empty catch / silent fallback",
    );
    assert.ok(checkIds.has("trust_boundary_or_data_exposure"), "must detect secret exposure hint");

    // Verify exact file:line citations and zero raw secret leakage in evidence/detail
    const secretSignal = diffSignals.find((s) => s.sensor === "secret-or-pii");
    assert.ok(secretSignal);
    assert.match(secretSignal.evidence, /server\/client\.ts:21/);
    assert.equal(secretSignal.evidence.includes(syntheticToken), false, "raw secret must never be logged");
    assert.equal(secretSignal.detail.includes(syntheticToken), false, "raw secret must never be logged");

    // 4. Shared writable checkout contention & orphaned ownership
    const store = new RoomStore(dir);
    seedRoom(store, dir, repo);
    const p1 = seedMember(store, {
      id: "peer-1",
      role: "peer",
      parentId: "lead-archived",
      cwd: repo,
      handbackPhase: "review",
    });
    seedMember(store, { id: "peer-2", role: "peer", parentId: "lead-2", cwd: repo });
    seedMember(store, { id: "lead-archived", role: "lead", cwd: repo, archivedAt: new Date().toISOString() });

    const contentionSignals = await detectOwnershipContentionSignals(store, p1);
    assert.ok(
      contentionSignals.some((s) => s.evidence.includes("contested by active members")),
      "must detect shared writable checkout contention between active peers",
    );
    assert.ok(
      contentionSignals.some((s) => s.evidence.includes("archived_or_missing")),
      "must detect orphaned archived owner on in-review lane",
    );
    store.close();
  } finally {
    await cleanup();
  }
});

test("Layer 2 stateless 1-shot judge parses strict JSON, enforces evidence_bound_verdict, and degrades cleanly on error/offline", async () => {
  const rules = rulesForGate("handback", { includeDiff: true });
  const snapshot = {
    gate: "handback" as const,
    roomId: "room-1",
    agentId: "peer-1",
    role: "peer",
    turnId: "t-1",
    brief: "Implement feature X and run tests.",
    recentTimeline: "[assistant] Done.",
    handbackReason: "Implemented feature X",
    gitDiff: "diff --git a/a.ts b/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n+export const x = 1;",
    headSha: "abc1234",
    layer1Signals: [],
  };

  // Prompt embeds ruleset + both invariants
  const prompt = buildRadarJudgePrompt(snapshot, rules);
  assert.match(prompt, /evidence_bound_verdict/);
  assert.match(prompt, /signal_only_escalation/);
  assert.match(prompt, /dropped_objection_or_risk/);
  assert.match(prompt, /unneeded_compat_shim/);

  // Parse Claude JSON envelope with mixed anchored FAIL, unanchored FAIL (must downgrade!), and hallucinated checkId (ignored)
  const envelope = JSON.stringify({
    type: "result",
    result: [
      "```json",
      JSON.stringify({
        summary: "Found risk in handback",
        verdicts: [
          {
            checkId: "dropped_objection_or_risk",
            status: "FAIL",
            urgency: 2,
            evidence: "vague suspicion without anchor",
            recommendation: "Double check",
          },
          {
            checkId: "unneeded_compat_shim",
            status: "FAIL",
            urgency: 2,
            evidence: "server/foo.ts:18 added legacy fallback shim before shipping",
            recommendation: "Remove shim",
          },
          {
            checkId: "non_existent_hallucinated_rule",
            status: "FAIL",
            urgency: 2,
            evidence: "server/foo.ts:1",
            recommendation: "Ignore",
          },
        ],
      }),
      "```",
    ].join("\n"),
  });

  const parsed = parseRadarJudgeOutput(envelope, rules);
  assert.equal(parsed.verdicts.length, 1, "unanchored FAIL & hallucinated checkId must be filtered out");
  assert.equal(parsed.discardedCount, 1, "unanchored FAIL must be counted in discardedCount");
  const discarded = parsed.verdicts.find((v) => v.checkId === "dropped_objection_or_risk");
  const anchored = parsed.verdicts.find((v) => v.checkId === "unneeded_compat_shim");
  assert.equal(discarded, undefined, "unanchored LLM FAIL must be auto-discarded in code");
  assert.equal(anchored?.status, "FAIL", "evidence-bound LLM FAIL remains FAIL");

  // Runner throws -> degrades cleanly without crashing
  const degraded = await runRadarJudge({
    home: "/nonexistent",
    root: projectRoot,
    snapshot,
    rules,
    runner: async () => {
      throw new Error("network offline");
    },
  });
  assert.equal(degraded.mode, "degraded");
  assert.deepEqual(degraded.verdicts, []);
  assert.match(degraded.error ?? "", /network offline/);

  // No profiles configured -> layer1-only immediately without spawning any process
  const offline = await runRadarJudge({
    home: "/nonexistent",
    root: projectRoot,
    manifest: { home: "/nonexistent", root: projectRoot, profiles: {} },
    snapshot,
    rules,
  });
  assert.equal(offline.mode, "layer1-only");
  assert.equal(offline.error, null);
});

test("End-to-end Radar Plugin daemon hooks: 4 gates, JSONL persistence (0600/0700), signal-only silence, zero-steer, and Conditional Hard Gate + --override-radar (hq & director)", async () => {
  const { dir, repo, cleanup } = await makeTempEnv();
  try {
    const gitEnv = await initGitRepo(repo);
    await writeFile(
      join(dir, "profiles.json"),
      JSON.stringify({ home: dir, root: projectRoot, profiles: {} }),
    );

    const runtime = await new AllianceRuntime(dir).ready();
    const room = seedRoom(runtime.store, dir, repo, "room-radar-e2e");

    // Seed room with legacy `hq` coordinator, `lead`, and `peer` (zero Supervisor spawned)
    const assignmentPath = join(room.artifacts, "assignments", "peer-1.md");
    await mkdir(join(room.artifacts, "assignments"), { recursive: true, mode: 0o700 });
    await writeFile(
      assignmentPath,
      "# Assignment peer-1\n\nImplement sum fix.\nVerification criteria: run tests and verify output.\n",
    );

    seedMember(runtime.store, { id: "hq-1", roomId: room.id, role: "hq", cwd: repo });
    seedMember(runtime.store, { id: "lead-1", roomId: room.id, role: "lead", parentId: "hq-1", cwd: repo });
    seedMember(runtime.store, {
      id: "peer-1",
      roomId: room.id,
      role: "peer",
      parentId: "lead-1",
      cwd: repo,
      assignment: assignmentPath,
    });

    const agents: Record<string, any> = {
      "hq-1": { id: "hq-1", status: "idle", archivedAt: null, pendingPermissions: [], activeTurn: null },
      "lead-1": { id: "lead-1", status: "idle", archivedAt: null, pendingPermissions: [], activeTurn: null },
      "peer-1": {
        id: "peer-1",
        status: "running",
        archivedAt: null,
        pendingPermissions: [],
        activeTurn: { turnId: "t-1", startedAt: new Date().toISOString() },
      },
    };
    const timelines: Record<string, any[]> = {
      "peer-1": [
        { turnId: "t-1", item: { type: "user_message", text: "Fix sum and run npm test." } },
        { turnId: "t-1", item: { type: "assistant_message", text: "Done implementing and verified." } },
      ],
      "hq-1": [
        {
          turnId: "t-hq-1",
          item: { type: "assistant_message", text: "Summary sent to Human: all verified." },
        },
      ],
    };

    const { api, sent, createdAgents, timelineCards, emitStream } = fakePaseo(agents, timelines);
    runtime.setPluginApi(api);

    // 1. Clean PASS on turn 1 (`brief` gate) -> signal_only_escalation MUST stay silent (0 alert cards, 0 sends!)
    const observedGates: string[] = [];
    runtime.setRadarJudgeRunner(async ({ snapshot }) => {
      observedGates.push(`${snapshot.gate}:${snapshot.agentId}`);
      return {
        model: "mock/fast-judge",
        rawText: JSON.stringify({
          summary: "",
          verdicts: [
            { checkId: "pre_solved_mechanism", status: "PASS", urgency: 0, evidence: "", recommendation: "" },
          ],
        }),
      };
    });

    await runtime.startTurn(
      {
        id: "peer-1",
        provider: "alliance-codex-peer",
        cwd: repo,
        workspaceId: room.workspaceId,
        parentAgentId: "lead-1",
        title: "Peer",
      },
      "t-1",
      api,
    );
    assert.deepEqual(observedGates, ["brief:peer-1"]);
    assert.equal(
      timelineCards.length,
      0,
      "clean PASS must emit ZERO timeline cards (signal_only_escalation)",
    );
    assert.equal(sent.length, 0, "Radar must NEVER call send on workers or HQ");

    // Turn 2 of peer-1 MUST NOT re-trigger `brief` gate
    await runtime.startTurn(
      {
        id: "peer-1",
        provider: "alliance-codex-peer",
        cwd: repo,
        workspaceId: room.workspaceId,
        parentAgentId: "lead-1",
        title: "Peer",
      },
      "t-2",
      api,
    );
    assert.deepEqual(observedGates, ["brief:peer-1"], "brief gate fires only on turn 1");

    // 2. NativeActivityMonitor anomaly (`scope-drift`) -> triggers Layer 1 + Layer 2 `scan` gate + HQ alert card
    runtime.setRadarJudgeRunner(async ({ snapshot }) => {
      observedGates.push(`${snapshot.gate}:${snapshot.agentId}`);
      return {
        model: "mock/fast-judge",
        rawText: JSON.stringify({
          summary: "Out-of-workspace write detected",
          verdicts: [
            {
              checkId: "scope_creep_or_wrong_owner",
              status: "FAIL",
              urgency: 2,
              evidence: "/etc/outside.conf outside checkout (turn=t-2)",
              recommendation: "Revert out-of-scope write",
            },
          ],
        }),
      };
    });

    await runtime.watcher.sweep(api, api);
    emitStream("peer-1", {
      type: "timeline",
      turnId: "t-2",
      item: {
        type: "tool_call",
        callId: "c-out",
        name: "write",
        status: "completed",
        error: null,
        detail: { type: "write", filePath: "/etc/outside.conf" },
      },
    });
    await runtime.radar.flush();
    assert.ok(observedGates.includes("scan:peer-1"), "activity anomaly must trigger scan gate");
    assert.ok(
      timelineCards.some(
        (c) =>
          c.id === "hq-1" &&
          c.item.kind === ALLIANCE_ALERT_KIND &&
          c.item.data.title.includes("Radar FAIL (scan"),
      ),
      "FAIL scan must emit 0-token alliance-alert card onto room HQ timeline",
    );

    // 3. Introduce a diff with ONLY a non-critical empty catch (no test.skip yet), commit it, and run `handback --phase review`
    await writeFile(
      join(repo, "app.ts"),
      `${["export function sum(a: number, b: number) {", "  try { return a + b; } catch (e) {}", "}"].join(
        "\n",
      )}\n`,
    );
    await exec("git", ["add", "app.ts"], { cwd: repo, env: gitEnv });
    await exec("git", ["commit", "-qm", "introduce non-critical empty catch"], { cwd: repo, env: gitEnv });

    runtime.setRadarJudgeRunner(async ({ snapshot, rules }) => {
      observedGates.push(`${snapshot.gate}:${snapshot.agentId}:${rules.length}`);
      return {
        model: "mock/fast-judge",
        rawText: JSON.stringify({
          summary: "Empty catch in handback diff",
          verdicts: [
            {
              checkId: "unreported_shortcut_or_workaround",
              status: "FAIL",
              urgency: 2,
              evidence: "app.ts:2 added empty catch without reporting in handback",
              recommendation: "Surface or log the error instead of swallowing it",
            },
          ],
        }),
      };
    });

    await runtime.handback("peer-1", "review", "Fixed sum function", "peer-1", api);
    assert.ok(
      observedGates.includes("handback:peer-1:17"),
      "handback with git diff must evaluate all 6 handback + 11 diff checks",
    );

    // 4. Root coordinator `agent.turn.after` (reporting to Human) also triggers `handback` gate (without diff -> 6 checks)
    await runtime.endTurn(
      {
        id: "hq-1",
        provider: "alliance-codex-hq",
        cwd: repo,
        workspaceId: room.workspaceId,
        parentAgentId: null,
        title: "HQ",
      },
      "t-hq-1",
      { kind: "completed" },
      api,
    );
    assert.ok(
      observedGates.includes("handback:hq-1:6"),
      "root coordinator reporting to Human must run room-radar:handback (6 checks)",
    );

    // 5a. Non-critical FAIL stays Soft Gate: dryRun surfaces radarWarnings with ok=true, AND real accept commits without override
    agents["peer-1"].status = "idle";
    agents["peer-1"].activeTurn = null;
    const verificationDir = join(room.artifacts, "candidates", "peer-1-verify");
    const recorded = await runVerification({
      cwd: repo,
      command: [process.execPath, "-e", "process.exit(0)"],
      output: verificationDir,
      scenario: "Verify sum candidate",
      kind: "test",
      agentId: "peer-1",
    });

    const dryRun = await runtime.disposition(
      "peer-1",
      "accepted",
      recorded.report.candidate.digest,
      recorded.path,
      undefined,
      "lead-1",
      api,
      undefined,
      undefined,
      { dryRun: true },
    );
    assert.equal(dryRun.saved, false);
    assert.equal(dryRun.dryRun, true);
    assert.equal(dryRun.ok, true, "Non-critical FAIL must keep Soft Gate ok=true on accept --dry-run");
    assert.deepEqual(dryRun.blockers, [], "Non-critical FAIL must not add blockers");
    assert.ok(
      (dryRun.radarWarnings?.length ?? 0) >= 2,
      "accept --dry-run must surface non-critical Radar FAIL findings in radarWarnings",
    );
    assert.ok(
      dryRun.radarWarnings?.some((w) => w.includes("silent_fallback_or_swallowed_error")),
      "silent_fallback_or_swallowed_error remains a non-blocking Soft Gate warning",
    );

    const committed = await runtime.disposition(
      "peer-1",
      "accepted",
      recorded.report.candidate.digest,
      recorded.path,
      undefined,
      "lead-1",
      api,
    );
    assert.equal(committed.saved, true, "Non-critical FAIL commits via Soft Gate without override");
    assert.ok((committed.radarWarnings?.length ?? 0) >= 2);
    assert.match(committed.warning ?? "", /Radar accept gate surfaced/);
    assert.equal(committed.radarOverride, undefined);

    // 5b. Critical FAIL (`test_or_contract_hollowing` via test.skip) triggers Conditional Hard Gate!
    await runtime.startTurn(
      {
        id: "peer-1",
        provider: "alliance-codex-peer",
        cwd: repo,
        workspaceId: room.workspaceId,
        parentAgentId: "lead-1",
        title: "Peer",
      },
      "t-3",
      api,
    );
    await writeFile(
      join(repo, "app.ts"),
      `${[
        "export function sum(a: number, b: number) {",
        "  return a + b;",
        "}",
        "export function check() { test.skip('disabled', () => {}); }",
      ].join("\n")}\n`,
    );
    await exec("git", ["add", "app.ts"], { cwd: repo, env: gitEnv });
    await exec("git", ["commit", "-qm", "introduce critical skipped test"], { cwd: repo, env: gitEnv });

    await runtime.handback("peer-1", "review", "Added check", "peer-1", api);
    agents["peer-1"].status = "idle";
    agents["peer-1"].activeTurn = null;
    const verificationDir2 = join(room.artifacts, "candidates", "peer-1-verify-2");
    const recordedCritical = await runVerification({
      cwd: repo,
      command: [process.execPath, "-e", "process.exit(0)"],
      output: verificationDir2,
      scenario: "Verify critical candidate",
      kind: "test",
      agentId: "peer-1",
    });

    const ledgerFile = radarLedgerPath(room);
    const ledgerBeforeDryRun = await readFile(ledgerFile, "utf8");
    const dispositionsDir = join(room.artifacts, "dispositions");
    const dispositionsBefore = (await readdir(dispositionsDir)).length;
    const cardsBeforeDryRun = timelineCards.length;

    // 5b.1 Dry-run without override -> ok=false, critical blocker reported, ZERO disk/SQLite/card writes
    const blockedDryRun = await runtime.disposition(
      "peer-1",
      "accepted",
      recordedCritical.report.candidate.digest,
      recordedCritical.path,
      undefined,
      "lead-1",
      api,
      undefined,
      undefined,
      { dryRun: true },
    );
    assert.equal(blockedDryRun.saved, false);
    assert.equal(blockedDryRun.dryRun, true);
    assert.equal(blockedDryRun.ok, false, "Critical FAIL must hard-block accept --dry-run");
    assert.ok(
      blockedDryRun.blockers.some(
        (b) => b.includes("[Radar HARD BLOCK") && b.includes("test_or_contract_hollowing"),
      ),
    );
    assert.equal(await readFile(ledgerFile, "utf8"), ledgerBeforeDryRun, "dry-run must write 0 JSONL lines");
    assert.equal(
      (await readdir(dispositionsDir)).length,
      dispositionsBefore,
      "dry-run writes 0 dispositions",
    );
    assert.equal(timelineCards.length, cardsBeforeDryRun, "dry-run emits 0 timeline cards");

    // 5b.2 Real accept without --override-radar -> throws hard refusal & does not mutate member state
    await assert.rejects(
      runtime.disposition(
        "peer-1",
        "accepted",
        recordedCritical.report.candidate.digest,
        recordedCritical.path,
        undefined,
        "hq-1",
        api,
      ),
      /\[Radar HARD BLOCK.*test_or_contract_hollowing/,
    );
    assert.equal(runtime.store.member("peer-1")?.decision, "open");

    // 5b.3 Lead WITH valid --override-radar -> refused (only Director/HQ/Human may override) & writes 0 override records
    const validRationale = "Legacy fixture test intentionally skipped pending upstream harness migration.";
    await assert.rejects(
      runtime.disposition(
        "peer-1",
        "accepted",
        recordedCritical.report.candidate.digest,
        recordedCritical.path,
        undefined,
        "lead-1",
        api,
        undefined,
        undefined,
        { overrideRadar: validRationale },
      ),
      /Radar hard-block override requires Director \(legacy HQ\) or Human authority; lead lead-1 cannot bypass/,
    );
    assert.equal(runtime.store.member("peer-1")?.decision, "open");
    assert.equal((await runtime.radar.readLedger(room.id)).overrides.length, 0);

    // 5b.4 Director/HQ WITH short or trivial --override-radar -> refused
    for (const bad of ["", "too short", "override override bypass lgtm"]) {
      await assert.rejects(
        runtime.disposition(
          "peer-1",
          "accepted",
          recordedCritical.report.candidate.digest,
          recordedCritical.path,
          undefined,
          "hq-1",
          api,
          undefined,
          undefined,
          { overrideRadar: bad },
        ),
        /--override-radar/,
      );
    }

    // 5b.5 Dry-run as HQ WITH valid --override-radar -> ok=true, ZERO SQLite/JSONL/disposition writes!
    const ledgerBeforeOvrDry = await readFile(ledgerFile, "utf8");
    const overrideDryRun = await runtime.disposition(
      "peer-1",
      "accepted",
      recordedCritical.report.candidate.digest,
      recordedCritical.path,
      undefined,
      "hq-1",
      api,
      undefined,
      undefined,
      { dryRun: true, overrideRadar: validRationale },
    );
    assert.equal(overrideDryRun.saved, false);
    assert.equal(overrideDryRun.dryRun, true);
    assert.equal(overrideDryRun.ok, true);
    assert.deepEqual(overrideDryRun.blockers, []);
    assert.ok(
      overrideDryRun.radarWarnings?.some(
        (w) => w.includes("[Radar OVERRIDDEN") && w.includes("test_or_contract_hollowing"),
      ),
    );
    assert.equal(
      await readFile(ledgerFile, "utf8"),
      ledgerBeforeOvrDry,
      "dry-run override must write 0 JSONL lines",
    );
    assert.equal(runtime.store.member("peer-1")?.decision, "open", "dry-run override mutates 0 SQLite state");
    assert.equal((await readdir(dispositionsDir)).length, dispositionsBefore);

    // 5b.6 Real accept as HQ WITH valid --override-radar -> commits + writes dual durable audit trail!
    const overriddenCommit = await runtime.disposition(
      "peer-1",
      "accepted",
      recordedCritical.report.candidate.digest,
      recordedCritical.path,
      undefined,
      "hq-1",
      api,
      undefined,
      undefined,
      { overrideRadar: validRationale },
    );
    assert.equal(overriddenCommit.saved, true);
    assert.equal(overriddenCommit.radarOverride?.actorId, "hq-1");
    assert.equal(overriddenCommit.radarOverride?.actorRole, "hq");
    assert.deepEqual(overriddenCommit.radarOverride?.overriddenRuleIds, ["test_or_contract_hollowing"]);
    assert.equal(overriddenCommit.radarOverride?.justification, validRationale);

    // Dual audit trail #1: rooms.sqlite (lastAcceptance.radarOverride + top-level radarOverride) & dispositions/*.json
    const storedPeer = runtime.store.member("peer-1");
    assert.equal(storedPeer?.decision, "accepted");
    assert.equal(storedPeer?.radarOverride?.actorId, "hq-1");
    assert.equal(storedPeer?.lastAcceptance?.radarOverride?.justification, validRationale);
    const savedDisposition = JSON.parse(await readFile(storedPeer!.decisionEvidence!, "utf8"));
    assert.equal(savedDisposition.radarOverride?.actorRole, "hq");
    assert.deepEqual(savedDisposition.radarOverride?.overriddenRuleIds, ["test_or_contract_hollowing"]);

    const roomSnapshot = await runtime.list(api, { readOnly: true });
    const listedPeer = roomSnapshot.members.find((m) => m.id === "peer-1");
    assert.equal(listedPeer?.lastAcceptance?.radarOverride?.actorId, "hq-1");

    // 6. Verify ZERO-STEER & ZERO auto-spawned Supervisor
    assert.equal(sent.length, 0, "Radar must NEVER call send on Lead/Peer/Lens or wake HQ");
    assert.equal(createdAgents.length, 0, "Radar must NEVER auto-spawn a Supervisor session");

    // 7. Verify atomic owner-only flat v2 JSONL ledger at <allianceHome>/rooms/<roomId>/radar/events.jsonl (0 PASS lines + 1 radar_override audit line!)
    assert.equal(ledgerFile, join(dir, "rooms", room.id, "radar", "events.jsonl"));
    const fileMode = (await stat(ledgerFile)).mode & 0o777;
    const dirMode = (await stat(join(dir, "rooms", room.id, "radar"))).mode & 0o777;
    assert.equal(fileMode, 0o600, "events.jsonl must be owner-only 0600");
    assert.equal(dirMode, 0o700, "radar directory must be owner-only 0700");

    const rawLines = (await readFile(ledgerFile, "utf8")).trim().split("\n");
    assert.ok(rawLines.length >= 5, "events.jsonl must contain persisted flat v2 alert + override lines");
    let alertCount = 0;
    let overrideCount = 0;
    for (const line of rawLines) {
      const obj = JSON.parse(line);
      if (obj.kind === "radar_override") {
        const ovr = RadarOverrideLine.parse(obj);
        assert.equal(ovr.actorId, "hq-1");
        assert.equal(ovr.actorRole, "hq");
        overrideCount++;
      } else {
        const alert = RadarAlertLine.parse(obj);
        assert.equal(alert.version, 2);
        assert.equal(alert.kind, "radar_alert");
        alertCount++;
      }
    }
    assert.ok(alertCount >= 4);
    assert.equal(overrideCount, 1, "Dual audit trail #2: immutable radar_override line in events.jsonl");

    const ledgerRead = await runtime.radar.readLedger(room.id, { agentId: "peer-1" });
    assert.equal(
      ledgerRead.alerts.some((a) => a.gate === "brief"),
      false,
      "clean PASS brief must write 0 lines to events.jsonl",
    );
    assert.ok(ledgerRead.alerts.some((a) => a.gate === "scan" && a.severity === "FAIL"));
    assert.ok(
      ledgerRead.alerts.some(
        (a) => a.gate === "handback" && a.ruleId === "test_or_contract_hollowing" && a.critical === true,
      ),
    );
    assert.equal(ledgerRead.overrides.length, 1);
    assert.equal(ledgerRead.overrides[0].justification, validRationale);

    const readBack = await runtime.radar.readEvents(room.id, { agentId: "peer-1" });
    assert.ok(readBack.some((e) => e.gate === "scan" && e.overallStatus === "FAIL" && e.escalated));
    assert.ok(readBack.some((e) => e.gate === "handback" && e.overallStatus === "FAIL"));

    await runtime.close();
  } finally {
    await cleanup();
  }
});

test("Conditional Hard Gate enforces all 4 critical rules (+ unsafe_state_mutation alias) and allows only Director/HQ/Human overrides", async () => {
  const { dir, repo, cleanup } = await makeTempEnv();
  try {
    const gitEnv = await initGitRepo(repo);
    await writeFile(
      join(repo, "app.ts"),
      "export function sum(a: number, b: number) {\n  return a + b + 0;\n}\n",
    );
    await exec("git", ["add", "app.ts"], { cwd: repo, env: gitEnv });
    await exec("git", ["commit", "-qm", "touch app for diff"], { cwd: repo, env: gitEnv });
    await writeFile(
      join(dir, "profiles.json"),
      JSON.stringify({ home: dir, root: projectRoot, profiles: {} }),
    );
    const runtime = await new AllianceRuntime(dir).ready();
    const room = seedRoom(runtime.store, dir, repo, "room-crit-4");

    seedMember(runtime.store, { id: "director-1", roomId: room.id, role: "director", cwd: repo });
    seedMember(runtime.store, { id: "hq-1", roomId: room.id, role: "hq", cwd: repo });
    seedMember(runtime.store, {
      id: "lead-1",
      roomId: room.id,
      role: "lead",
      parentId: "director-1",
      cwd: repo,
    });
    seedMember(runtime.store, {
      id: "peer-1",
      roomId: room.id,
      role: "peer",
      parentId: "lead-1",
      cwd: repo,
      lastTurnId: "t-c1",
    });
    seedMember(runtime.store, { id: "lens-1", roomId: room.id, role: "lens", parentId: "lead-1", cwd: repo });
    seedMember(runtime.store, {
      id: "sup-1",
      roomId: room.id,
      role: "supervisor",
      parentId: "director-1",
      cwd: repo,
    });

    // Authority helper check: ONLY Human (null), Director, and legacy HQ may override
    assert.equal(canOverrideCriticalRadar(runtime.store, null), true);
    assert.equal(canOverrideCriticalRadar(runtime.store, "director-1"), true);
    assert.equal(canOverrideCriticalRadar(runtime.store, "hq-1"), true);
    assert.equal(canOverrideCriticalRadar(runtime.store, "lead-1"), false);
    assert.equal(canOverrideCriticalRadar(runtime.store, "peer-1"), false);
    assert.equal(canOverrideCriticalRadar(runtime.store, "lens-1"), false);
    assert.equal(canOverrideCriticalRadar(runtime.store, "sup-1"), false);

    const agents: Record<string, any> = {
      "director-1": {
        id: "director-1",
        status: "idle",
        archivedAt: null,
        pendingPermissions: [],
        activeTurn: null,
      },
      "lead-1": { id: "lead-1", status: "idle", archivedAt: null, pendingPermissions: [], activeTurn: null },
      "peer-1": { id: "peer-1", status: "idle", archivedAt: null, pendingPermissions: [], activeTurn: null },
    };
    const { api } = fakePaseo(agents);

    // Seed evidence-bound FAIL verdicts for the other 3 critical rules (using short alias `unsafe_state_mutation`)
    runtime.setRadarJudgeRunner(async () => ({
      model: "mock/judge",
      rawText: JSON.stringify({
        summary: "Multiple critical defects",
        verdicts: [
          {
            checkId: "dropped_objection_or_risk",
            status: "FAIL",
            urgency: 2,
            evidence: "app.ts:2 omitted Lens race-condition objection from handback",
            recommendation: "Address race condition or document mitigation",
          },
          {
            checkId: "unsafe_state_mutation",
            status: "FAIL",
            urgency: 2,
            evidence: "app.ts:1 mutates shared state without atomic rollback",
            recommendation: "Wrap mutation in atomic transaction",
          },
          {
            checkId: "evidence_lacks_support",
            status: "FAIL",
            urgency: 2,
            evidence: "app.ts:1 claims integration pass without runtime proof",
            recommendation: "Attach runtime verification evidence",
          },
        ],
      }),
    }));

    await runtime.handback("peer-1", "review", "Ready", "peer-1", api);

    const recorded = await runVerification({
      cwd: repo,
      command: [process.execPath, "-e", "process.exit(0)"],
      output: join(room.artifacts, "candidates", "crit-verify"),
      scenario: "Verify critical rules",
      kind: "test",
      agentId: "peer-1",
    });

    const dry = await runtime.disposition(
      "peer-1",
      "accepted",
      recorded.report.candidate.digest,
      recorded.path,
      undefined,
      "director-1",
      api,
      undefined,
      undefined,
      { dryRun: true },
    );
    assert.equal(dry.saved, false);
    assert.equal(dry.dryRun, true);
    assert.equal(dry.ok, false);
    assert.ok(dry.blockers.some((b) => b.includes("dropped_objection_or_risk")));
    assert.ok(dry.blockers.some((b) => b.includes("unsafe_state_mutation_or_blast_radius")));
    assert.ok(dry.blockers.some((b) => b.includes("evidence_lacks_support")));

    // Human (`actorId: null`) override succeeds and records actorRole: "human" across SQLite + JSONL
    const rationale = "Human verified out-of-band rollback coverage and accepted remaining risk for release.";
    const humanAccepted = await runtime.disposition(
      "peer-1",
      "accepted",
      recorded.report.candidate.digest,
      recorded.path,
      undefined,
      null,
      api,
      undefined,
      undefined,
      { overrideRadar: rationale },
    );
    assert.equal(humanAccepted.saved, true);
    assert.equal(humanAccepted.radarOverride?.actorId, null);
    assert.equal(humanAccepted.radarOverride?.actorRole, "human");
    assert.deepEqual([...(humanAccepted.radarOverride?.overriddenRuleIds ?? [])].sort(), [
      "dropped_objection_or_risk",
      "evidence_lacks_support",
      "unsafe_state_mutation_or_blast_radius",
    ]);

    const ledger = await runtime.radar.readLedger(room.id, { agentId: "peer-1" });
    assert.equal(ledger.overrides.length, 1);
    assert.equal(ledger.overrides[0].actorRole, "human");
    assert.equal(ledger.overrides[0].actorId, null);

    await runtime.close();
  } finally {
    await cleanup();
  }
});

test("Radar & Watcher route FAIL alert cards to canonical v0.3.2 `director` (including portfolio root director across rooms)", async () => {
  const { dir, repo, cleanup } = await makeTempEnv();
  try {
    const store = new RoomStore(dir);
    const portfolioRoom = seedRoom(store, dir, dir, "room-portfolio");
    const repoRoom = seedRoom(store, dir, repo, "room-child-repo");

    // Global singleton `director` lives in portfolio room; `peer-1` lives in child repo room
    seedMember(store, { id: "director-1", roomId: portfolioRoom.id, role: "director", cwd: dir });
    seedMember(store, {
      id: "lead-1",
      roomId: repoRoom.id,
      role: "lead",
      parentId: "director-1",
      cwd: repo,
    });
    seedMember(store, {
      id: "peer-1",
      roomId: repoRoom.id,
      role: "peer",
      parentId: "lead-1",
      cwd: repo,
      lastTurnId: "t-dir",
    });

    const agents: Record<string, any> = {
      "director-1": {
        id: "director-1",
        status: "idle",
        archivedAt: null,
        pendingPermissions: [],
        activeTurn: null,
      },
      "lead-1": { id: "lead-1", status: "idle", archivedAt: null, pendingPermissions: [], activeTurn: null },
      "peer-1": { id: "peer-1", status: "idle", archivedAt: null, pendingPermissions: [], activeTurn: null },
    };
    const { api, sent, timelineCards } = fakePaseo(agents);

    const radar = new RadarEngine(store, {
      home: dir,
      root: projectRoot,
      judgeRunner: async () => ({
        model: "mock/judge",
        rawText: JSON.stringify({
          summary: "Empty catch detected",
          verdicts: [
            {
              checkId: "silent_fallback_or_swallowed_error",
              status: "FAIL",
              urgency: 2,
              evidence: "src/pay.ts:44 added `catch (e) {}`",
              recommendation: "Surface payment error",
            },
          ],
        }),
      }),
    });

    const event = await radar.evaluateHandback({
      agentId: "peer-1",
      turnId: "t-dir",
      phase: "review",
      handbackReason: "ready",
      paseo: api,
      gitDiffOverride:
        "diff --git a/src/pay.ts b/src/pay.ts\n+++ b/src/pay.ts\n@@ -43,1 +43,2 @@\n+try { charge(); } catch (e) {}\n",
      headShaOverride: "deadbeef1",
    });

    assert.equal(event?.overallStatus, "FAIL");
    assert.equal(timelineCards.length, 1);
    assert.equal(
      timelineCards[0].id,
      "director-1",
      "FAIL card must route to cross-room canonical `director`",
    );
    assert.equal(timelineCards[0].item.kind, ALLIANCE_ALERT_KIND);
    assert.equal(sent.length, 0, "Zero steering or wakeup prompts sent");

    // Re-running watcher sweep MUST NOT duplicate already-seen alert card on director-1
    const watcher = new AllianceWatcher(store, undefined, {
      radarAlerts: (agentId) => radar.pendingAlerts(agentId),
    });
    await watcher.sweep(api, api);
    assert.equal(timelineCards.length, 1, "alertCards dedupe prevents duplicate cards on director timeline");

    await watcher.stop();
    await radar.close();
    store.close();
  } finally {
    await cleanup();
  }
});

test("RadarEngine enforces evidence_bound_verdict end-to-end (no FAIL card on unanchored FAIL), handles tool-loop/silent-hang scans, and never lets LLM erase Layer 1 FAILs", async () => {
  const { dir, repo, cleanup } = await makeTempEnv();
  try {
    const store = new RoomStore(dir);
    const room = seedRoom(store, dir, repo, "room-invariants");
    let clock = 5_000_000;

    seedMember(store, { id: "hq-1", roomId: room.id, role: "hq", cwd: repo });
    seedMember(store, {
      id: "peer-1",
      roomId: room.id,
      role: "peer",
      parentId: "hq-1",
      cwd: repo,
      activeTurnStartedAt: clock,
      lastTurnId: "t-inv",
    });

    const agents: Record<string, any> = {
      "hq-1": { id: "hq-1", status: "idle", archivedAt: null, pendingPermissions: [], activeTurn: null },
      "peer-1": {
        id: "peer-1",
        status: "running",
        archivedAt: null,
        pendingPermissions: [],
        activeTurn: { turnId: "t-inv", startedAt: new Date(clock).toISOString() },
      },
    };
    const { api, sent, timelineCards, emitStream } = fakePaseo(agents);

    // 1. Unanchored FAIL from LLM judge is auto-discarded -> PASS with discardedCount=1, ZERO alert cards, ZERO ledger lines!
    const radar = new RadarEngine(store, {
      home: dir,
      root: projectRoot,
      now: () => clock,
      judgeRunner: async () => ({
        model: "mock/judge",
        rawText: JSON.stringify({
          summary: "Suspected hidden risk",
          verdicts: [
            {
              checkId: "dropped_objection_or_risk",
              status: "FAIL",
              urgency: 2,
              evidence: "seems suspicious without citing anything",
              recommendation: "Check report",
            },
          ],
        }),
      }),
    });

    const unanchoredEvent = await radar.evaluateHandback({
      agentId: "peer-1",
      turnId: "t-inv",
      phase: "review",
      handbackReason: "done",
      paseo: api,
      gitDiffOverride: null,
      headShaOverride: "1111111",
    });
    assert.equal(unanchoredEvent?.overallStatus, "PASS");
    assert.deepEqual(unanchoredEvent?.verdicts, []);
    assert.equal(unanchoredEvent?.discardedCount, 1);
    assert.equal(unanchoredEvent?.alertKey, null);
    assert.equal(timelineCards.length, 0, "auto-discarded unanchored FAIL must NEVER emit a FAIL alert card");
    assert.equal(
      existsSync(radarLedgerPath(room)),
      false,
      "auto-discarded unanchored FAIL writes 0 ledger lines",
    );

    // 2. Layer 2 returning PASS cannot erase a concrete Layer 1 deterministic FAIL (empty catch in diff)
    radar.setJudgeRunner(async () => ({
      model: "mock/lenient-judge",
      rawText: JSON.stringify({
        summary: "",
        verdicts: [
          {
            checkId: "silent_fallback_or_swallowed_error",
            status: "PASS",
            urgency: 0,
            evidence: "",
            recommendation: "",
          },
        ],
      }),
    }));

    const diffEvent = await radar.evaluateHandback({
      agentId: "peer-1",
      turnId: "t-inv",
      phase: "review",
      handbackReason: "done",
      paseo: api,
      gitDiffOverride:
        "diff --git a/src/x.ts b/src/x.ts\n+++ b/src/x.ts\n@@ -1,1 +1,2 @@\n+try { work(); } catch (e) {}\n",
      headShaOverride: "2222222",
      force: true,
    });
    assert.equal(diffEvent?.overallStatus, "FAIL", "LLM PASS must not erase concrete Layer 1 FAIL");
    assert.equal(
      diffEvent?.verdicts.find((v) => v.checkId === "silent_fallback_or_swallowed_error")?.status,
      "FAIL",
    );

    // 3. NativeActivityMonitor silent-hang (UNVERIFIED_RISK) & tool-loop (FAIL) route through Radar scan gate
    const recordedAnomalies: Array<Promise<Awaited<ReturnType<RadarEngine["handleActivityAnomaly"]>>>> = [];
    const watcher = new AllianceWatcher(store, () => clock, {
      onAnomaly: (ev) => {
        recordedAnomalies.push(radar.handleActivityAnomaly(ev, api));
      },
      radarAlerts: (agentId) => radar.pendingAlerts(agentId),
    });
    await watcher.sweep(api, api);

    // Silent hang after 16m -> UNVERIFIED_RISK with verificationStep to check long-running job
    clock += 16 * 60_000;
    await watcher.sweep(api, api);
    await radar.flush();

    // Tool failure loop (4 consecutive failures) -> FAIL spinning_in_loop
    for (let i = 1; i <= 4; i++) {
      emitStream("peer-1", {
        type: "timeline",
        turnId: "t-inv",
        item: {
          type: "tool_call",
          callId: `fail-${i}`,
          name: "shell",
          status: "failed",
          error: "exit 1",
          detail: { type: "shell", command: "npm test" },
        },
      });
    }
    await radar.flush();

    const anomalyEvents = (await Promise.all(recordedAnomalies)).filter((e) => e !== null);
    const hangEvent = anomalyEvents.find((e) => e.layer1Signals.some((s) => s.sensor === "silent-hang"));
    assert.ok(hangEvent, "silent-hang must evaluate through scan gate");
    assert.equal(hangEvent?.verdicts.find((v) => v.checkId === "worker_state")?.status, "UNVERIFIED_RISK");

    const scanAlerts = await radar.readAlerts(room.id, { agentId: "peer-1", gate: "scan" });
    assert.ok(
      scanAlerts.some((a) => a.ruleId === "spinning_in_loop" && a.severity === "FAIL"),
      "tool-loop FAIL must persist as flat v2 radar_alert",
    );
    const scanEvents = (await radar.readEvents(room.id, { agentId: "peer-1" })).filter(
      (e) => e.gate === "scan",
    );
    assert.ok(
      scanEvents.some((e) => e.verdicts.some((v) => v.checkId === "spinning_in_loop" && v.status === "FAIL")),
      "tool-loop must project into readEvents()",
    );
    assert.equal(sent.length, 0, "Zero steering prompts sent to workers or HQ");

    await watcher.stop();
    await radar.close();
    store.close();
  } finally {
    await cleanup();
  }
});

test("RadarEngine never mutates disk on a newer-release read-only store and CLI judge locks Pi/Claude/Codex read-only", async () => {
  // 1. CLI judge read-only isolation flags for every supported harness (claude, codex, pi)
  const baseProfile = {
    role: "supervisor",
    home: "/tmp/p",
    osHome: "/tmp/h",
    executable: "/usr/local/bin/tool",
    files: {},
    skillDirectories: [],
    skillEntries: [],
    extensionPaths: [],
  };
  const piCmd = buildCliCommand({
    harness: "pi",
    model: "cpa/glm-5.3-flash",
    tierId: "radar",
    profile: { ...baseProfile, harness: "pi" },
  });
  for (const flag of ["--no-session", "--print", "--no-tools", "--no-extensions", "--no-mcp"]) {
    assert.ok(piCmd.args.includes(flag), `pi judge command must include ${flag}`);
  }

  const claudeCmd = buildCliCommand({
    harness: "claude",
    model: "claude-sonnet-5-5",
    tierId: "radar",
    profile: { ...baseProfile, harness: "claude" },
  });
  assert.ok(
    claudeCmd.args.includes("--tools") && claudeCmd.args[claudeCmd.args.indexOf("--tools") + 1] === "",
  );
  assert.ok(claudeCmd.args.includes("--max-turns"));

  const codexCmd = buildCliCommand({
    harness: "codex",
    model: "gpt-6.2-sol",
    tierId: "radar",
    profile: { ...baseProfile, harness: "codex" },
  });
  assert.ok(
    codexCmd.args.includes("--sandbox") &&
      codexCmd.args[codexCmd.args.indexOf("--sandbox") + 1] === "read-only",
  );

  // 2. Read-only store (marked for a newer release via store_compat) -> RadarEngine writes ZERO files and never throws
  const { dir, repo, cleanup } = await makeTempEnv();
  try {
    const seeded = new RoomStore(dir);
    const room = seedRoom(seeded, dir, repo, "room-readonly");
    seedMember(seeded, { id: "hq-1", roomId: room.id, role: "hq", cwd: repo });
    seedMember(seeded, { id: "peer-1", roomId: room.id, role: "peer", parentId: "hq-1", cwd: repo });
    seeded.close();

    const db = new DatabaseSync(join(dir, "rooms.sqlite"));
    try {
      db.exec("CREATE TABLE IF NOT EXISTS store_compat(key TEXT PRIMARY KEY, value TEXT NOT NULL)");
      db.prepare("INSERT OR REPLACE INTO store_compat(key,value) VALUES(?,?)").run("write_level", "2");
      db.prepare("INSERT OR REPLACE INTO store_compat(key,value) VALUES(?,?)").run("marked_by", "0.9.0");
    } finally {
      db.close();
    }

    const readOnlyStore = new RoomStore(dir);
    assert.ok(readOnlyStore.readOnly, "store must open read-only when marked for a newer write_level");

    const { api, timelineCards } = fakePaseo({
      "hq-1": { id: "hq-1", status: "idle", archivedAt: null, pendingPermissions: [], activeTurn: null },
      "peer-1": { id: "peer-1", status: "idle", archivedAt: null, pendingPermissions: [], activeTurn: null },
    });
    const radar = new RadarEngine(readOnlyStore, {
      home: dir,
      root: projectRoot,
      judgeRunner: async () => ({
        model: "mock/judge",
        rawText: JSON.stringify({
          summary: "Empty catch detected",
          verdicts: [
            {
              checkId: "silent_fallback_or_swallowed_error",
              status: "FAIL",
              urgency: 2,
              evidence: "src/app.ts:9 added `catch (e) {}`",
              recommendation: "Handle error",
            },
          ],
        }),
      }),
    });

    const event = await radar.evaluateHandback({
      agentId: "peer-1",
      turnId: "t-ro",
      phase: "review",
      handbackReason: "done",
      paseo: api,
      gitDiffOverride:
        "diff --git a/src/app.ts b/src/app.ts\n+++ b/src/app.ts\n@@ -8,1 +8,2 @@\n+try { run(); } catch (e) {}\n",
      headShaOverride: "cafebabe",
    });
    assert.equal(event?.overallStatus, "FAIL");
    assert.equal(
      existsSync(radarLedgerPath(room)),
      false,
      "RadarEngine must never create or write events.jsonl on a read-only store",
    );
    assert.equal(timelineCards.length, 0, "RadarEngine must not mutate store/cards on a read-only store");

    await radar.close();
    readOnlyStore.close();
  } finally {
    await cleanup();
  }
});

test("index.server.ts registers Conditional Hard Gate, overrideRadar, obligations.milestone, Poke caller, and flat v2 radar.events.read RPCs", async () => {
  const registeredRpcs = new Map<string, any>();
  const registeredHooks = new Set<string>();
  const mockServer: any = {
    registerUsageSource: () => {},
    registerSettings: () => ({
      read: async () => ({ status: "invalid", revision: "0", error: "unconfigured" }),
      subscribe: () => () => {},
    }),
    handle: (contract: any, handler: any) => {
      registeredRpcs.set(contract.name, { contract, handler });
    },
    addHook: (name: string) => {
      registeredHooks.add(name);
      return () => {};
    },
  };

  const cleanup = contribute(mockServer);
  try {
    assert.ok(registeredRpcs.has("members.accept_check"));
    assert.ok(registeredRpcs.has("members.disposition"));
    assert.ok(registeredRpcs.has("members.handback"));
    assert.ok(registeredRpcs.has("members.tell"));
    assert.ok(registeredRpcs.has("obligations.list"));
    assert.ok(registeredRpcs.has("obligations.milestone"));
    assert.ok(registeredRpcs.has("radar.events.read"));

    // Confirm accept_check & disposition contracts accept overrideRadar and preserve radarWarnings/radarOverride
    const acceptContract = registeredRpcs.get("members.accept_check").contract;
    const parsedAcceptIn = acceptContract.input.parse({
      agentId: "peer-1",
      candidate: "abc1234",
      evidence: "/abs/report.json",
      overrideRadar: "Director technical justification exceeding 16 chars.",
    });
    assert.equal(parsedAcceptIn.overrideRadar, "Director technical justification exceeding 16 chars.");
    const parsedAccept = acceptContract.output.parse({
      saved: false,
      dryRun: true,
      ok: true,
      blockers: [],
      radarWarnings: ["[Radar FAIL · handback · quietly_bypassing_failure] app.ts:4"],
    });
    assert.deepEqual(parsedAccept.radarWarnings, [
      "[Radar FAIL · handback · quietly_bypassing_failure] app.ts:4",
    ]);

    const tellContract = registeredRpcs.get("members.tell").contract;
    assert.equal(
      tellContract.input.parse({ agentId: "dir-1", message: "ping", caller: "poke" }).caller,
      "poke",
    );

    const radarReadContract = registeredRpcs.get("radar.events.read").contract;
    const parsedRadarIn = radarReadContract.input.parse({
      roomId: "room-1",
      severity: "FAIL",
      ruleId: "test_or_contract_hollowing",
      gate: "handback",
      includeOverrides: true,
    });
    assert.equal(parsedRadarIn.severity, "FAIL");
    const parsedRadarOut = radarReadContract.output.parse({ alerts: [], overrides: [], events: [] });
    assert.deepEqual(parsedRadarOut.alerts, []);
    assert.deepEqual(parsedRadarOut.overrides, []);

    assert.ok(registeredHooks.has("agent.turn.before"));
    assert.ok(registeredHooks.has("agent.turn.after"));
  } finally {
    await cleanup();
  }
});
