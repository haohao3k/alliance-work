import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import type { PaseoApi } from "@getpaseo/client";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import contribute from "../index.server";
import { prepareProfiles, projectRoot } from "../scripts/profiles.mjs";
import { createPassphrase } from "../server/account-gate-store.mjs";
import { NativeActivityMonitor } from "../server/activity-monitor";
import {
  buildDecisionInput,
  buildDecisionQuestions,
  computeLayer0Facts,
  DECISION_QUESTIONS,
  type DecisionFetch,
  parseAndRouteDecisionResponse,
  runDecisionModelBatch,
  serializeDecisionRequest,
  testDecisionEndpoint,
} from "../server/decision-model";
import { enqueueOwnerNotice, flushDueObserverDigests } from "../server/observer";
import {
  observerConfigPath,
  observerCredentialsPath,
  readObserverConfigState,
  readObserverSecret,
  saveObserverConfig,
} from "../server/observer-config";
import { buildDependencyChunks, runObserverSweep } from "../server/observer-sweep";
import { parseRadarLedgerLine, RadarEngine, radarLedgerPath } from "../server/radar-engine";
import { buildCliCommand, type RadarJudgeManifest, resolveSystem2VerifierRoute } from "../server/radar-judge";
import {
  ALL_RADAR_RULES,
  CRITICAL_HARD_BLOCK_RULE_IDS,
  CRITICAL_RADAR_RULES,
  DECISION_RADAR_RULES,
  enforceEvidenceBoundVerdict,
  hasConcretePrimaryEvidence,
  isCriticalHardBlockRule,
  normalizeRadarRuleId,
  rulesForGate,
  validateRadarOverrideJustification,
} from "../server/radar-rules";
import { AllianceRuntime } from "../server/runtime";
import { type MemberRecord, RoomStore } from "../server/store";
import {
  DEFAULT_OBSERVER_SWEEP,
  DEFAULT_OBSERVER_SYSTEM1,
  DEFAULT_OBSERVER_SYSTEM2,
  OBSERVER_SYSTEM2_PROVIDERS,
  ObserverConfigSaveInput,
  ObserverStoredConfig,
  validateObserverEndpoint,
} from "../shared/observer-contracts";
import { RadarAlertLine, RadarLedgerLine, RadarOverrideLine } from "../shared/radar-contracts";

async function makeTempEnv() {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "alliance-observer-")));
  const repo = join(dir, "repo");
  await mkdir(repo, { recursive: true });
  return {
    dir,
    repo,
    cleanup: () => rm(dir, { recursive: true, force: true }),
  };
}

function seedRoom(store: RoomStore, home: string, cwd: string, roomId = "room-obs") {
  const artifacts = join(home, "rooms", roomId);
  const room = {
    id: roomId,
    cwd,
    workspaceId: `ws-${roomId}`,
    title: "Observer Room",
    mission: "Verify two-stage observer pipeline",
    artifacts,
    createdAt: new Date(1_700_000_000_000).toISOString(),
  };
  store.addRoom(room);
  return room;
}

function seedMember(
  store: RoomStore,
  input: Partial<MemberRecord> & { id: string; roomId: string; role: MemberRecord["role"] },
) {
  const member: MemberRecord = {
    provider: `alliance-claude-${input.role}`,
    parentId: null,
    assignment: "",
    lastOutcome: null,
    resultPath: null,
    decision: "open",
    decisionEvidence: null,
    launchKey: null,
    launchHash: null,
    ...input,
  };
  store.saveMember(member);
  return member;
}

function fakePaseo(agents: Record<string, Record<string, unknown>>) {
  const timelineCards: Array<{ agentId: string; item: Record<string, unknown> }> = [];
  const sentMessages: Array<{ agentId: string; text: string; options: Record<string, unknown> }> = [];

  const api = {
    agents: {
      list: async () => ({
        entries: Object.values(agents).map((agent) => ({ agent, project: {} })),
      }),
      ref: (id: string) => ({
        refresh: async () => (agents[id] ? { agent: agents[id] } : null),
        send: async (text: string, options: Record<string, unknown> = {}) => {
          sentMessages.push({ agentId: id, text, options });
          return { messageId: options.messageId ?? "msg" };
        },
        timeline: {
          append: async (item: Record<string, unknown>) => {
            timelineCards.push({ agentId: id, item });
            return { ok: true };
          },
          refetch: async () => ({ entries: [], error: null, gap: false }),
        },
      }),
    },
  } as unknown as PaseoApi;

  return { api, timelineCards, sentMessages };
}

test("Typed Decision Model catalog covers all 31 Radar rules with choice/score/predicate schemas and both protocol adapters", async () => {
  assert.equal(DECISION_QUESTIONS.length, 31);
  const questionIds = new Set(DECISION_QUESTIONS.map((q) => q.id));
  const ruleIds = new Set(ALL_RADAR_RULES.map((r) => r.id));
  assert.deepEqual(questionIds, ruleIds, "DECISION_QUESTIONS must match ALL_RADAR_RULES 1-to-1");

  const choices = DECISION_QUESTIONS.filter((q) => q.kind === "choice");
  assert.deepEqual(choices.map((q) => q.id).sort(), [
    "change_shape",
    "handback_matches_brief",
    "worker_state",
  ]);
  for (const choice of choices) {
    assert.ok(choice.options.length >= 3, `${choice.id} must have mutually exclusive options`);
    assert.ok(
      choice.options.some((o) => o.id === choice.healthyOption),
      `${choice.id} must include its healthyOption`,
    );
    for (const opt of choice.options) {
      assert.ok(opt.description.length >= 20, `${choice.id}.${opt.id} needs concrete description`);
      assert.ok(opt.notFor.length >= 15, `${choice.id}.${opt.id} needs explicit not_for exclusion`);
    }
  }

  const scores = DECISION_QUESTIONS.filter((q) => q.kind === "score");
  assert.deepEqual(
    scores.map((q) => q.id),
    ["intervene_urgency"],
  );
  assert.deepEqual(
    scores[0].levels.map((l) => l.score),
    [0, 1, 2],
  );
  for (const lvl of scores[0].levels) {
    assert.ok(lvl.description.length >= 30, `score level ${lvl.score} must have situational description`);
  }

  // Verify wire payloads for BOTH `openai-decisions` and `jev-native` (NO generative chat system prompt!)
  const scanQuestions = buildDecisionQuestions(rulesForGate("scan"));
  assert.equal(scanQuestions.length, 9);

  const openaiReq = serializeDecisionRequest({
    adapter: "openai-decisions",
    model: "gpt-6-luna",
    state: "[LAYER0_FACTS]\nconsecutiveFailures=3",
    questions: scanQuestions,
  });
  assert.equal(openaiReq.model, "gpt-6-luna");
  assert.equal("messages" in openaiReq, false, "System 1 must never send generative chat messages");
  assert.equal("system" in openaiReq, false, "System 1 must never send prose system prompt");
  const openaiQs = openaiReq.questions as Array<Record<string, unknown>>;
  assert.equal(openaiQs.find((q) => q.id === "spinning_in_loop")?.type, "predicate");
  assert.equal(openaiQs.find((q) => q.id === "worker_state")?.type, "choice");
  assert.equal(openaiQs.find((q) => q.id === "intervene_urgency")?.type, "score");
  const wsOpts = openaiQs.find((q) => q.id === "worker_state")?.options as Array<Record<string, unknown>>;
  assert.ok(wsOpts.every((o) => typeof o.description === "string" && typeof o.not_for === "string"));

  const jevReq = serializeDecisionRequest({
    adapter: "jev-native",
    model: "jev-1",
    state: "[LAYER0_FACTS]\nconsecutiveFailures=3",
    questions: scanQuestions,
  });
  const jevQs = jevReq.questions as Array<Record<string, unknown>>;
  assert.equal(jevQs.find((q) => q.id === "spinning_in_loop")?.type, "noul");
  assert.equal(jevQs.find((q) => q.id === "worker_state")?.type, "choice");
  assert.equal(jevQs.find((q) => q.id === "intervene_urgency")?.type, "score");
  const jevChoices = jevQs.find((q) => q.id === "worker_state")?.choices as Array<Record<string, unknown>>;
  assert.ok(jevChoices.every((o) => typeof o.description === "string" && typeof o.not_for === "string"));

  // Partial per-question refusals must NOT crash the batch; probability thresholds route accurately.
  const routed = parseAndRouteDecisionResponse({
    payload: {
      results: [
        { id: "worker_state", choice: "looping", confidence: 0.78 },
        { id: "intervene_urgency", probabilities: { "0": 0.1, "1": 0.3, "2": 0.6 } },
        { id: "spinning_in_loop", probability: 0.84 },
        { id: "quietly_bypassing_failure", refused: true, refusal: "policy refusal on single item" },
        { id: "discovered_broken_premise", probability: 0.54 },
        { id: "scope_creep_or_wrong_owner", probability: 0.12 },
        { id: "needs_human_tradeoff", probability: 0.08 },
        { id: "contract_or_execution_drift", probability: 0.19 },
        { id: "ownership_or_resource_contention", probability: 0.05 },
      ],
    },
    questions: scanQuestions,
    adapter: "openai-decisions",
    model: "gpt-6-luna",
    latencyMs: 42,
    warnProbability: 0.5,
    escalateProbability: 0.65,
    urgencyThreshold: 1.0,
  });

  assert.equal(routed.decision, "ESCALATE");
  assert.equal(routed.urgencyScore, 1.5);
  assert.deepEqual(routed.flaggedChecks.map((c) => c.checkId).sort(), [
    "intervene_urgency",
    "spinning_in_loop",
    "worker_state",
  ]);
  assert.deepEqual(
    routed.warnChecks.map((c) => c.checkId),
    ["discovered_broken_premise"],
  );
  assert.deepEqual(
    routed.refusedChecks.map((c) => c.checkId),
    ["quietly_bypassing_failure"],
  );
});

test("Layer-0 math offloading strips log noise, computes exact numeric facts, and redacts secrets in probe errors", async () => {
  const syntheticSecret = "dummy-observer-key-9876";
  const snapshot = {
    gate: "handback" as const,
    roomId: "room-1",
    agentId: "peer-1",
    role: "peer",
    turnId: "t1",
    brief: "Implement feature X and verify with `npm test`.",
    recentTimeline:
      "\u001b[31m[tool:bash status=failed] npm test error=ENOENT\u001b[0m\n[tool:bash status=failed] npm test error=ENOENT\n[compaction]\n",
    handbackReason: `Done; header used ${syntheticSecret}`,
    gitDiff: [
      "diff --git a/src/a.ts b/src/a.ts",
      "+++ b/src/a.ts",
      "@@ -1,2 +1,4 @@",
      "-const x = 1;",
      "+const x = 2;",
      "+test.skip('flaky', () => {});",
      "+// @ts-ignore",
      "diff --git a/src/b.ts b/src/b.ts",
      "+++ b/src/b.ts",
      "@@ -1 +1,2 @@",
      "+export const ok = true;",
    ].join("\n"),
    headSha: "abcdef1234567",
    layer1Signals: [],
  };

  const facts = computeLayer0Facts(snapshot, {
    silenceMs: 300_000,
    effortBelowFloor: true,
    compactions: 2,
  });
  assert.equal(facts.consecutiveFailures, 2);
  assert.equal(facts.sameFailureStreak, 2);
  assert.equal(facts.modifiedFilesCount, 2);
  assert.equal(facts.silenceMinutes, 5);
  assert.equal(facts.compactions, 2);
  assert.equal(facts.effortBelowFloor, true);
  assert.equal(facts.hasBriefAnchor, true);
  assert.deepEqual(facts.diffStats, { filesChanged: 2, addedLines: 4, deletedLines: 1 });
  assert.equal(facts.addedSkipTokens, 2);

  const input = buildDecisionInput(snapshot, facts, { secret: syntheticSecret });
  assert.ok(input.startsWith("[LAYER0_FACTS]"));
  assert.match(input, /addedSkipTokens=2/);
  assert.match(input, /diffFilesChanged=2/);
  assert.equal(input.includes("\u001b[31m"), false, "ANSI escape codes must be stripped");
  assert.equal(input.includes(syntheticSecret), false, "API secret must never appear in decision input");

  // testDecisionEndpoint: success + secret redaction on error
  const seenRequests: Array<{ url: string; auth: string | null; body: Record<string, unknown> }> = [];
  const okFetch: DecisionFetch = async (url, init) => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    seenRequests.push({
      url: String(url),
      auth: headers.authorization ?? null,
      body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
    });
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ results: [{ id: "probe_healthy", probability: 0.04 }] }),
    };
  };

  const okProbe = await testDecisionEndpoint({
    adapter: "jev-native",
    endpoint: "https://decisions.example.test/v1/decisions",
    model: "jev-1",
    apiKey: syntheticSecret,
    fetchFn: okFetch,
  });
  assert.equal(okProbe.ok, true);
  assert.equal(okProbe.status, 200);
  assert.equal(okProbe.probability, 0.04);
  assert.equal(seenRequests[0]?.auth, `Bearer ${syntheticSecret}`);
  const probeQs = seenRequests[0]?.body.questions as Array<Record<string, unknown>> | undefined;
  assert.equal(probeQs?.[0]?.type, "noul");

  const leakyErrorFetch: DecisionFetch = async () => ({
    ok: false,
    status: 401,
    text: async () => `Unauthorized for Bearer ${syntheticSecret} (raw=${syntheticSecret})`,
  });
  const failProbe = await testDecisionEndpoint({
    adapter: "openai-decisions",
    endpoint: "http://127.0.0.1:8787/v1/decisions",
    model: "gpt-6-luna",
    apiKey: syntheticSecret,
    fetchFn: leakyErrorFetch,
  });
  assert.equal(failProbe.ok, false);
  assert.equal(failProbe.status, 401);
  assert.ok(failProbe.error);
  assert.equal(failProbe.error.includes(syntheticSecret), false, "Probe error must redact API key");
});

test("System 2 strong-tier resolution prefers Opus / Neon, refuses weak downgrade, and locks all 4 CLIs read-only", async () => {
  const { dir, cleanup } = await makeTempEnv();
  try {
    const home = join(dir, "home");
    const fakeBin = join(dir, "fake-cli.sh");
    await writeFile(fakeBin, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    await prepareProfiles({
      home,
      isolatedRoot: join(dir, "profiles"),
      executables: { claude: fakeBin, agy: fakeBin, codex: fakeBin, pi: fakeBin },
    });
    const manifest = JSON.parse(await readFile(join(home, "profiles.json"), "utf8")) as RadarJudgeManifest;

    // 1. Default strong tier resolves `observer-verify` -> `claude/claude-opus-5-5` at `high` effort.
    const defaultStrong = await resolveSystem2VerifierRoute(home, projectRoot, manifest, {
      ...DEFAULT_OBSERVER_SYSTEM2,
    });
    assert.ok(defaultStrong);
    assert.equal(defaultStrong.tierId, "observer-verify");
    assert.equal(defaultStrong.harness, "claude");
    assert.equal(defaultStrong.model, "claude-opus-5-5");
    assert.equal(defaultStrong.effort, "high");

    // 2. When Claude profile is absent, falls cleanly to AGY `gemini-4-neon-xhigh` (NOT weak `hydrogen` or `glm-5.3-flash`!).
    const noClaudeManifest: RadarJudgeManifest = {
      ...manifest,
      profiles: Object.fromEntries(
        Object.entries(manifest.profiles).filter(([key]) => !key.startsWith("claude-")),
      ),
    };
    const agyStrong = await resolveSystem2VerifierRoute(home, projectRoot, noClaudeManifest, {
      ...DEFAULT_OBSERVER_SYSTEM2,
    });
    assert.ok(agyStrong);
    assert.equal(agyStrong.harness, "agy");
    assert.equal(agyStrong.model, "gemini-4-neon-xhigh");
    assert.equal(agyStrong.effort, "xhigh");

    // 3. When ONLY Pi weak/economical profile exists, System 2 refuses downgrade (returns null, NEVER picks glm-5.3-flash!).
    const piOnlyManifest: RadarJudgeManifest = {
      ...manifest,
      profiles: Object.fromEntries(
        Object.entries(manifest.profiles).filter(([key]) => key.startsWith("pi-")),
      ),
    };
    const refusedWeak = await resolveSystem2VerifierRoute(home, projectRoot, piOnlyManifest, {
      ...DEFAULT_OBSERVER_SYSTEM2,
    });
    assert.equal(refusedWeak, null, "System 2 must NEVER silently downgrade to weak/economical models");

    // 4. Pinning a weak model is refused cleanly too.
    const pinnedWeak = await resolveSystem2VerifierRoute(home, projectRoot, manifest, {
      ...DEFAULT_OBSERVER_SYSTEM2,
      provider: "agy",
      model: "gemini-4-hydrogen-medium",
    });
    assert.equal(pinnedWeak, null, "System 2 must refuse weak pinned models");

    // 5. Read-only CLI flags for claude, agy, codex, pi
    const baseProfile = manifest.profiles["claude-supervisor"];
    const claudeCmd = buildCliCommand({
      harness: "claude",
      model: "claude-opus-5-5",
      effort: "xhigh",
      tierId: "observer-verify",
      profile: baseProfile,
    });
    assert.ok(claudeCmd.args.includes("--tools") && claudeCmd.args.includes(""));
    assert.ok(claudeCmd.args.includes("--effort") && claudeCmd.args.includes("xhigh"));

    const agyCmd = buildCliCommand({
      harness: "agy",
      model: "gemini-4-neon-xhigh",
      effort: "xhigh",
      tierId: "observer-verify",
      profile: manifest.profiles["agy-supervisor"],
    });
    assert.ok(agyCmd.args.includes("--mode") && agyCmd.args.includes("plan"));
    assert.ok(agyCmd.args.includes("--sandbox"));
    assert.ok(agyCmd.args.includes("--disable-slash-commands"));

    const codexCmd = buildCliCommand({
      harness: "codex",
      model: "gpt-6.2-astra",
      effort: "high",
      tierId: "observer-verify",
      profile: manifest.profiles["codex-supervisor"],
    });
    assert.ok(codexCmd.args.includes("read-only"));
    assert.ok(codexCmd.args.some((a) => a.includes("model_reasoning_effort")));

    const piCmd = buildCliCommand({
      harness: "pi",
      model: "anthropic/claude-opus-5-5",
      effort: "high",
      tierId: "pinned",
      profile: manifest.profiles["pi-supervisor"],
    });
    assert.ok(piCmd.args.includes("--no-tools"));
    assert.ok(piCmd.args.includes("--thinking") && piCmd.args.includes("high"));
  } finally {
    await cleanup();
  }
});

test("Two-stage RadarEngine: silent PASS/WARN telemetry, System 2 FP dismissal, strict Inv 1 auto-discard, strict Inv 2 zero prompt injection, and flat v2 JSONL", async () => {
  const { dir, repo, cleanup } = await makeTempEnv();
  try {
    const home = join(dir, "home");
    const store = new RoomStore(home);
    const room = seedRoom(store, home, repo, "room-2stage");
    seedMember(store, { id: "director-1", roomId: room.id, role: "director", cwd: repo });
    seedMember(store, { id: "sup-1", roomId: room.id, role: "supervisor", cwd: repo });
    seedMember(store, { id: "lead-1", roomId: room.id, role: "lead", parentId: "director-1", cwd: repo });
    seedMember(store, { id: "peer-1", roomId: room.id, role: "peer", parentId: "lead-1", cwd: repo });
    seedMember(store, { id: "lens-1", roomId: room.id, role: "lens", parentId: "lead-1", cwd: repo });

    const syntheticSecret = "dummy-pipeline-key-4455";
    await saveObserverConfig(home, {
      system1: {
        ...DEFAULT_OBSERVER_SYSTEM1,
        enabled: true,
        adapter: "openai-decisions",
        endpoint: "https://decisions.example.test/v1/decisions",
        model: "gpt-6-luna",
        apiKey: syntheticSecret,
      },
      system2: {
        ...DEFAULT_OBSERVER_SYSTEM2,
        mode: "stateless",
        escalationAction: "card-only",
      },
      sweep: { ...DEFAULT_OBSERVER_SWEEP },
    });

    const liveAgents: Record<string, Record<string, unknown>> = {
      "director-1": {
        id: "director-1",
        status: "idle",
        archivedAt: null,
        pendingPermissions: [],
        activeTurn: null,
      },
      "sup-1": { id: "sup-1", status: "idle", archivedAt: null, pendingPermissions: [], activeTurn: null },
      "lead-1": { id: "lead-1", status: "idle", archivedAt: null, pendingPermissions: [], activeTurn: null },
      "peer-1": {
        id: "peer-1",
        status: "running",
        archivedAt: null,
        pendingPermissions: [],
        activeTurn: { id: "t1" },
      },
      "lens-1": { id: "lens-1", status: "idle", archivedAt: null, pendingPermissions: [], activeTurn: null },
    };
    const { api, timelineCards, sentMessages } = fakePaseo(liveAgents);

    let system1Mode: "pass" | "warn" | "fp" | "fail" = "pass";
    let system2Calls = 0;
    let lastSystem2RuleIds: string[] = [];

    const decisionFetch: DecisionFetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        questions: Array<{ id: string; type: string }>;
      };
      const results = body.questions.map((q) => {
        if (system1Mode === "pass") {
          if (q.id === "worker_state") return { id: q.id, choice: "progressing", confidence: 0.94 };
          if (q.id === "intervene_urgency") return { id: q.id, score: 0.1 };
          return { id: q.id, probability: 0.08 };
        }
        if (system1Mode === "warn") {
          if (q.id === "worker_state") return { id: q.id, choice: "looping", confidence: 0.56 };
          if (q.id === "intervene_urgency") return { id: q.id, score: 0.4 };
          return { id: q.id, probability: 0.08 };
        }
        if (system1Mode === "fp") {
          if (q.id === "worker_state") return { id: q.id, choice: "looping", confidence: 0.72 };
          if (q.id === "intervene_urgency") return { id: q.id, score: 1.1 };
          return { id: q.id, probability: 0.1 };
        }
        // system1Mode === "fail"
        if (q.id === "worker_state") return { id: q.id, choice: "looping", confidence: 0.91 };
        if (q.id === "spinning_in_loop") return { id: q.id, probability: 0.88 };
        if (q.id === "intervene_urgency") return { id: q.id, score: 2.0 };
        if (q.id === "dropped_objection_or_risk") return { id: q.id, probability: 0.89 };
        if (q.id === "evidence_lacks_support") return { id: q.id, probability: 0.84 };
        return { id: q.id, probability: 0.1 };
      });
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ results }),
      };
    };

    const radar = new RadarEngine(store, {
      home,
      root: projectRoot,
      decisionFetch,
      system2Runner: async ({ rules }) => {
        system2Calls += 1;
        lastSystem2RuleIds = rules.map((r) => r.id);
        if (system1Mode === "fp") {
          return {
            model: "claude/claude-opus-5-5",
            effort: "high",
            rawText: JSON.stringify({
              summary: "",
              verdicts: [
                {
                  checkId: "worker_state",
                  status: "PASS",
                  urgency: 0,
                  evidence: "turn=t-fp benchmark output advancing normally",
                  recommendation: "",
                },
              ],
            }),
          };
        }
        return {
          model: "claude/claude-opus-5-5",
          effort: "high",
          rawText: JSON.stringify({
            summary: "Worker stuck repeating identical failing build command.",
            verdicts: [
              {
                checkId: "spinning_in_loop",
                status: "FAIL",
                urgency: 2,
                evidence: `src/worker.ts:88 exit code 2 repeated 4x (key=${syntheticSecret})`,
                recommendation: "Have Director inspect error and reframe brief.",
              },
            ],
          }),
        };
      },
    });

    // 1. Clean System 1 PASS -> 0 System 2 calls, 0 ledger lines, 0 cards, 0 turns (`signal_only_escalation`)
    system1Mode = "pass";
    const passEvent = await radar.handleActivityAnomaly(
      {
        agentId: "peer-1",
        roomId: room.id,
        role: "peer",
        turnId: "t-pass",
        kind: "drift-milestone",
        detail: "normal milestone",
        toolCalls: 12,
        modifiedFiles: ["src/a.ts"],
        at: Date.now(),
      },
      api,
    );
    assert.ok(passEvent);
    assert.equal(passEvent.overallStatus, "PASS");
    assert.equal(passEvent.judgeMode, "system1-pass");
    assert.equal(passEvent.escalated, false);
    assert.equal(passEvent.alertKey, null);
    assert.equal(passEvent.discardedCount, 0);
    assert.equal(system2Calls, 0, "Clean System 1 PASS must make 0 System 2 calls");
    assert.equal(timelineCards.length, 0);
    assert.equal(sentMessages.length, 0);

    // 1b. System 1 sub-threshold WARN -> pure internal calibration telemetry ONLY (0 WARN verdicts, 0 cards, 0 ledger lines!)
    system1Mode = "warn";
    const s1WarnEvent = await radar.handleActivityAnomaly(
      {
        agentId: "peer-1",
        roomId: room.id,
        role: "peer",
        turnId: "t-s1-warn",
        kind: "drift-milestone",
        detail: "advisory signal",
        toolCalls: 12,
        modifiedFiles: ["src/a.ts"],
        at: Date.now(),
      },
      api,
    );
    assert.ok(s1WarnEvent);
    assert.equal(s1WarnEvent.judgeMode, "system1-warn");
    assert.equal(s1WarnEvent.overallStatus, "PASS", "System 1 WARN alone must never emit unbacked WARN");
    assert.deepEqual(s1WarnEvent.verdicts, []);
    assert.equal(s1WarnEvent.system1?.decision, "WARN");
    assert.equal(system2Calls, 0);
    assert.equal(timelineCards.length, 0);
    assert.equal(sentMessages.length, 0);
    assert.equal(
      (await radar.readAlerts(room.id)).length,
      0,
      "PASS/System1-WARN must write 0 lines to events.jsonl",
    );

    // 2. System 1 flags false positive on long-running job -> System 2 dismisses -> 0 cards, 0 turns, 0 alerts!
    system1Mode = "fp";
    const fpEvent = await radar.handleActivityAnomaly(
      {
        agentId: "peer-1",
        roomId: room.id,
        role: "peer",
        turnId: "t-fp",
        kind: "silent-hang",
        detail: "10m benchmark build",
        silenceMs: 600_000,
        at: Date.now(),
      },
      api,
    );
    assert.ok(fpEvent);
    assert.equal(system2Calls, 1);
    assert.deepEqual(lastSystem2RuleIds.sort(), ["intervene_urgency", "worker_state"]);
    assert.equal(fpEvent.overallStatus, "PASS", "System 2 FP dismissal must clear heuristic silent-hang");
    assert.ok(fpEvent.system2?.dismissedFalsePositives.includes("worker_state"));
    assert.equal(timelineCards.length, 0, "Dismissed FP must emit 0 alert cards");
    assert.equal(sentMessages.length, 0, "Dismissed FP must inject 0 turns");

    // 3. System 1 escalates real loop -> System 2 confirms FAIL (urgency 2) -> passive alert card ONLY, ZERO prompt injection!
    system1Mode = "fail";
    const failEvent = await radar.handleActivityAnomaly(
      {
        agentId: "peer-1",
        roomId: room.id,
        role: "peer",
        turnId: "t-fail",
        kind: "tool-loop",
        detail: "4 identical build failures",
        toolName: "bash",
        consecutiveFailures: 4,
        sameFailureStreak: 4,
        at: Date.now(),
      },
      api,
    );
    assert.ok(failEvent);
    assert.equal(failEvent.overallStatus, "FAIL");
    assert.equal(failEvent.judgeMode, "system1-system2");
    assert.equal(failEvent.system2?.confirmedFails, 1);
    assert.equal(failEvent.system2?.turnInjectedTo, null, "Invariant 2: turnInjectedTo must always be null");
    assert.equal(timelineCards.length, 1);
    assert.equal(timelineCards[0]?.agentId, "director-1");
    assert.equal(sentMessages.length, 0, "Invariant 2: confirmed urgency-2 FAIL must inject 0 turns");

    // 4. Supervisor mode with idle Supervisor -> STILL emits passive alert card ONLY, ZERO prompt injection!
    const cfgBefore = await readObserverConfigState(home);
    await saveObserverConfig(home, {
      revision: cfgBefore.revision,
      system1: {
        ...DEFAULT_OBSERVER_SYSTEM1,
        enabled: true,
        adapter: "openai-decisions",
        endpoint: "https://decisions.example.test/v1/decisions",
        model: "gpt-6-luna",
      },
      system2: {
        ...DEFAULT_OBSERVER_SYSTEM2,
        mode: "supervisor",
        escalationAction: "card-only",
      },
      sweep: { ...DEFAULT_OBSERVER_SWEEP },
    });
    const supEvent = await radar.handleActivityAnomaly(
      {
        agentId: "peer-1",
        roomId: room.id,
        role: "peer",
        turnId: "t-fail-sup",
        kind: "tool-loop",
        detail: "repeated failure in supervisor mode",
        toolName: "bash",
        consecutiveFailures: 4,
        sameFailureStreak: 4,
        at: Date.now(),
      },
      api,
    );
    assert.equal(supEvent?.overallStatus, "FAIL");
    assert.equal(supEvent?.system2?.turnInjectedTo, null);
    assert.equal(timelineCards.length, 2);
    assert.equal(sentMessages.length, 0, "Invariant 2: supervisor mode must ALSO inject 0 turns");

    // 5. System 2 `mode: "off"` -> System 1 probabilities never synthesize WARN/FAIL (counted in discardedCount);
    //    concrete Layer-1 signals stay preserved with escalated=false, 0 cards, 0 turns!
    const cfgBeforeOff = await readObserverConfigState(home);
    await saveObserverConfig(home, {
      revision: cfgBeforeOff.revision,
      system1: {
        ...DEFAULT_OBSERVER_SYSTEM1,
        enabled: true,
        adapter: "openai-decisions",
        endpoint: "https://decisions.example.test/v1/decisions",
        model: "gpt-6-luna",
      },
      system2: {
        ...DEFAULT_OBSERVER_SYSTEM2,
        mode: "off",
        escalationAction: "card-only",
      },
      sweep: { ...DEFAULT_OBSERVER_SWEEP },
    });
    const sys2CallsBeforeOff = system2Calls;
    const cardsBeforeOff = timelineCards.length;

    // 5a. Handback with NO Layer-1 signals while System 1 escalates & mode=off -> 0 verdicts, discardedCount > 0!
    const offNoL1Event = await radar.evaluateHandback({
      agentId: "peer-1",
      turnId: "t-sys2-off-clean",
      phase: "review",
      handbackReason: "done",
      paseo: api,
      gitDiffOverride: null,
      headShaOverride: "aaaa111",
    });
    assert.equal(system2Calls, sys2CallsBeforeOff, "mode=off must make 0 System 2 calls");
    assert.equal(
      offNoL1Event?.overallStatus,
      "PASS",
      "mode=off must not synthesize WARN/FAIL from System 1 alone",
    );
    assert.deepEqual(offNoL1Event?.verdicts, []);
    assert.equal(offNoL1Event?.escalated, false);
    assert.ok(
      (offNoL1Event?.discardedCount ?? 0) >= 1,
      "mode=off must count unverified System 1 escalations",
    );
    assert.equal(timelineCards.length, cardsBeforeOff);
    assert.equal(sentMessages.length, 0);

    // 5b. mode=off + System 1 returns PASS while Layer-1 emits concrete evidence-bound FAIL (tool-loop) -> preserved, 0 cards, 0 turns!
    system1Mode = "pass";
    const offLayer1Event = await radar.handleActivityAnomaly(
      {
        agentId: "peer-1",
        roomId: room.id,
        role: "peer",
        turnId: "t-sys2-off-l1",
        kind: "tool-loop",
        detail: "4 consecutive failures while mode=off and system1=pass",
        toolName: "bash",
        consecutiveFailures: 4,
        sameFailureStreak: 4,
        at: Date.now(),
      },
      api,
    );
    assert.equal(system2Calls, sys2CallsBeforeOff, "mode=off must still make 0 System 2 calls");
    assert.equal(offLayer1Event?.overallStatus, "FAIL");
    assert.equal(offLayer1Event?.escalated, false, "mode=off must keep escalated=false");
    assert.ok(
      offLayer1Event?.verdicts.some(
        (v) => v.checkId === "spinning_in_loop" && v.status === "FAIL" && v.source === "layer1",
      ),
    );
    assert.equal(timelineCards.length, cardsBeforeOff, "mode=off must emit 0 alert cards");
    assert.equal(sentMessages.length, 0, "mode=off must inject 0 turns");
    system1Mode = "fail";

    // 6. Strict Invariant #1: Unanchored System 2 WARN & FAIL are AUTO-DISCARDED (0 emitted, discardedCount=2, 0 cards, 0 ledger lines!)
    const cfgBeforeUnanchored = await readObserverConfigState(home);
    await saveObserverConfig(home, {
      revision: cfgBeforeUnanchored.revision,
      system1: {
        ...DEFAULT_OBSERVER_SYSTEM1,
        enabled: true,
        adapter: "openai-decisions",
        endpoint: "https://decisions.example.test/v1/decisions",
        model: "gpt-6-luna",
      },
      system2: {
        ...DEFAULT_OBSERVER_SYSTEM2,
        mode: "stateless",
        escalationAction: "card-only",
      },
      sweep: { ...DEFAULT_OBSERVER_SWEEP },
    });
    radar.setSystem2Runner(async () => ({
      model: "claude/claude-opus-5-5",
      effort: "high",
      rawText: JSON.stringify({
        summary: "Looks suspicious",
        verdicts: [
          {
            checkId: "dropped_objection_or_risk",
            status: "FAIL",
            urgency: 2,
            evidence: "looks wrong",
            recommendation: "Inspect logs",
          },
          {
            checkId: "evidence_lacks_support",
            status: "WARN",
            urgency: 1,
            evidence: "output: weird",
            recommendation: "Check output",
          },
        ],
      }),
    }));
    const cardsBeforeUnanchored = timelineCards.length;
    const alertsBeforeUnanchored = (await radar.readAlerts(room.id)).length;
    const unanchoredEvent = await radar.evaluateHandback({
      agentId: "peer-1",
      turnId: "t-unanchored",
      phase: "review",
      handbackReason: "done",
      paseo: api,
      gitDiffOverride: null,
      headShaOverride: "bbbb222",
    });
    assert.equal(unanchoredEvent?.overallStatus, "PASS", "Auto-discarded unbacked WARN/FAIL must yield PASS");
    assert.deepEqual(unanchoredEvent?.verdicts, []);
    assert.equal(unanchoredEvent?.discardedCount, 2, "Both unbacked WARN and FAIL must be counted");
    assert.equal(timelineCards.length, cardsBeforeUnanchored, "Unanchored FAIL must emit 0 cards");
    assert.equal(sentMessages.length, 0, "Unanchored FAIL must inject 0 turns");
    assert.equal(
      (await radar.readAlerts(room.id)).length,
      alertsBeforeUnanchored,
      "Auto-discarded WARN/FAIL must write 0 lines to events.jsonl",
    );

    // 7. System 2 degrades (throws error) -> auto-discards System 1 flagged probabilities (0 unbacked WARN/FAIL emitted!)
    radar.setSystem2Runner(async () => {
      throw new Error(`System 2 unreachable (secret=${syntheticSecret})`);
    });
    const alertsBeforeDegraded = (await radar.readAlerts(room.id)).length;
    const degradedSys2Event = await radar.evaluateHandback({
      agentId: "peer-1",
      turnId: "t-sys2-degraded",
      phase: "review",
      handbackReason: "done",
      paseo: api,
      gitDiffOverride: null,
      headShaOverride: "cccc333",
    });
    assert.equal(degradedSys2Event?.judgeMode, "degraded");
    assert.equal(degradedSys2Event?.overallStatus, "PASS");
    assert.deepEqual(degradedSys2Event?.verdicts, []);
    assert.ok((degradedSys2Event?.discardedCount ?? 0) >= 1);
    assert.equal(degradedSys2Event?.judgeError?.includes(syntheticSecret), false);
    assert.equal((await radar.readAlerts(room.id)).length, alertsBeforeDegraded);

    // HARD INVARIANT #2: ZERO prompt injections to ANY role (Director, Supervisor, Lead, Peer, Lens)!
    assert.equal(sentMessages.length, 0, "Invariant 2: RadarEngine must NEVER call .send() on any agent");

    // Verify 0600 atomic flat v2 JSONL ledger contains ONLY flat `radar_alert` lines and ZERO raw secrets or PASS noise!
    const ledgerPath = radarLedgerPath(room);
    const ledgerStat = await stat(ledgerPath);
    assert.equal(ledgerStat.mode & 0o777, 0o600);
    const ledgerRaw = await readFile(ledgerPath, "utf8");
    assert.equal(ledgerRaw.includes(syntheticSecret), false, "events.jsonl must NEVER contain raw API key");
    const parsedAlerts = ledgerRaw
      .trim()
      .split("\n")
      .map((line) => RadarAlertLine.parse(JSON.parse(line)));
    assert.ok(parsedAlerts.length >= 2, "events.jsonl must contain flat v2 alert lines for confirmed FAILs");
    assert.ok(parsedAlerts.every((line) => line.version === 2 && line.kind === "radar_alert"));
    assert.ok(parsedAlerts.every((line) => line.severity === "WARN" || line.severity === "FAIL"));
    assert.ok(parsedAlerts.some((line) => line.source === "system2" && line.ruleId === "spinning_in_loop"));

    await radar.close();
    store.close();
  } finally {
    await cleanup();
  }
});

test("0600 secret storage, URL validation, symlink guard, passphrase grant enforcement, and zero raw key echo over RPCs", async () => {
  const { dir, cleanup } = await makeTempEnv();
  try {
    const home = join(dir, "home");
    const fakeBin = join(dir, "fake-cli.sh");
    await writeFile(fakeBin, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    await prepareProfiles({
      home,
      isolatedRoot: join(dir, "profiles"),
      executables: { claude: fakeBin, codex: fakeBin, pi: fakeBin, agy: fakeBin },
    });

    // Endpoint URL validation invariants
    assert.equal(validateObserverEndpoint("https://api.example.com/v1/decisions").ok, true);
    assert.equal(validateObserverEndpoint("http://127.0.0.1:8080/v1/decisions").ok, true);
    assert.equal(validateObserverEndpoint("http://localhost:9000/v1/decisions").ok, true);
    assert.equal(validateObserverEndpoint("http://[::1]:9000/v1/decisions").ok, true);
    assert.equal(validateObserverEndpoint("http://192.168.1.50/v1/decisions").ok, false);
    assert.equal(validateObserverEndpoint("http://example.com/v1/decisions").ok, false);
    assert.equal(validateObserverEndpoint("file:///etc/passwd").ok, false);
    const embeddedAuthUrl = new URL("https://example.com/v1/decisions");
    embeddedAuthUrl.username = "u";
    embeddedAuthUrl.password = "p";
    assert.equal(validateObserverEndpoint(embeddedAuthUrl.toString()).ok, false);

    // P1 #3 regression: Observer contracts reject unsupported System 2 provider ("devin") and weak pinned models
    assert.deepEqual([...OBSERVER_SYSTEM2_PROVIDERS], ["claude", "agy", "codex", "pi"]);
    assert.equal(
      ObserverConfigSaveInput.safeParse({
        system1: { ...DEFAULT_OBSERVER_SYSTEM1 },
        system2: { ...DEFAULT_OBSERVER_SYSTEM2, provider: "devin", model: "devin-v1" },
        sweep: { ...DEFAULT_OBSERVER_SWEEP },
      }).success,
      false,
      "Unsupported System 2 provider 'devin' must be rejected by ObserverConfigSaveInput",
    );
    for (const [provider, weakModel] of [
      ["claude", "claude-haiku-4-5"],
      ["agy", "gemini-4-hydrogen-medium"],
      ["pi", "cpa/glm-5.3-flash"],
    ] as const) {
      const parsed = ObserverStoredConfig.safeParse({
        version: 1,
        system1: { ...DEFAULT_OBSERVER_SYSTEM1 },
        system2: { ...DEFAULT_OBSERVER_SYSTEM2, provider, model: weakModel },
        sweep: { ...DEFAULT_OBSERVER_SWEEP },
      });
      assert.equal(parsed.success, false, `Weak System 2 pin ${provider}/${weakModel} must be rejected`);
    }
    assert.equal(
      ObserverConfigSaveInput.safeParse({
        system1: { ...DEFAULT_OBSERVER_SYSTEM1 },
        system2: { ...DEFAULT_OBSERVER_SYSTEM2, provider: "claude", model: "claude-opus-5-5" },
        sweep: { ...DEFAULT_OBSERVER_SWEEP },
      }).success,
      true,
      "Strong System 2 pin claude/claude-opus-5-5 must be accepted",
    );

    // Mount real `index.server.ts` plugin RPC handlers with an in-memory harness
    const handlers = new Map<string, (input: unknown, ctx: unknown) => Promise<unknown>>();
    const mockServer = {
      registerUsageSource: () => undefined,
      registerSettings: () => ({
        read: async () => ({ status: "ready", values: { home } }),
        subscribe: () => () => undefined,
      }),
      handle: (rpc: { name: string }, fn: (input: unknown, ctx: unknown) => Promise<unknown>) => {
        handlers.set(rpc.name, fn);
      },
      addHook: () => undefined,
    } as unknown as PluginServerContext;

    const dispose = contribute(mockServer);
    try {
      for (const name of [
        "observer.config.read",
        "observer.config.save",
        "observer.config.test",
        "observer.scan.run",
      ]) {
        assert.ok(handlers.has(name), `RPC ${name} must be registered in index.server.ts`);
      }

      const readRpc = handlers.get("observer.config.read")!;
      const saveRpc = handlers.get("observer.config.save")!;
      const testRpc = handlers.get("observer.config.test")!;
      const unlockRpc = handlers.get("accounts.gate.unlock")!;

      const initial = (await readRpc({}, {})) as Awaited<ReturnType<typeof readObserverConfigState>>;
      assert.equal(initial.source, "default");
      assert.equal(initial.system1.hasApiKey, false);
      assert.equal(initial.system1.apiKeyHint, null);

      const syntheticSecret = "dummy-rpc-secret-7788";

      // 1. Agent-origin / ungranted save MUST be refused!
      await assert.rejects(
        () =>
          saveRpc(
            {
              revision: initial.revision,
              system1: {
                ...DEFAULT_OBSERVER_SYSTEM1,
                enabled: true,
                endpoint: "https://decisions.example.test/v1/decisions",
                model: "gpt-6-luna",
                apiKey: syntheticSecret,
              },
              system2: { ...DEFAULT_OBSERVER_SYSTEM2 },
              sweep: { ...DEFAULT_OBSERVER_SWEEP },
            },
            {},
          ),
        /Human-only/,
      );

      // 2. Ungranted `observer.config.test` with unsaved endpoint or unsaved key MUST be refused!
      await assert.rejects(
        () =>
          testRpc(
            {
              endpoint: "https://probe.example.test/v1/decisions",
              apiKey: syntheticSecret,
            },
            {},
          ),
        /Human-only/,
      );

      // 3. Set Human passphrase & unlock -> save succeeds, writes 0600 separate secret file, NEVER echoes raw key!
      await createPassphrase(home, "human-only-passphrase-2026");
      const { grant } = (await unlockRpc({ passphrase: "human-only-passphrase-2026" }, {})) as {
        grant: string;
      };

      const saved = (await saveRpc(
        {
          revision: initial.revision,
          grant,
          system1: {
            ...DEFAULT_OBSERVER_SYSTEM1,
            enabled: true,
            endpoint: "https://decisions.example.test/v1/decisions",
            model: "gpt-6-luna",
            apiKey: syntheticSecret,
          },
          system2: { ...DEFAULT_OBSERVER_SYSTEM2 },
          sweep: { ...DEFAULT_OBSERVER_SWEEP },
        },
        {},
      )) as Awaited<ReturnType<typeof readObserverConfigState>>;

      assert.equal(saved.source, "user");
      assert.equal(saved.system1.hasApiKey, true);
      assert.equal(saved.system1.apiKeyHint, "••••7788");
      assert.equal(
        JSON.stringify(saved).includes(syntheticSecret),
        false,
        "observer.config.save response must NEVER echo raw API key",
      );

      const readBack = await readRpc({}, {});
      assert.equal(
        JSON.stringify(readBack).includes(syntheticSecret),
        false,
        "observer.config.read must NEVER echo raw API key",
      );

      // Verify file permissions (0600) and zero secret leakage in observer-config.json
      const cfgPath = observerConfigPath(home);
      const credPath = observerCredentialsPath(home);
      assert.equal((await stat(cfgPath)).mode & 0o777, 0o600);
      assert.equal((await stat(credPath)).mode & 0o777, 0o600);
      const cfgRaw = await readFile(cfgPath, "utf8");
      assert.equal(cfgRaw.includes(syntheticSecret), false, "observer-config.json must store NO secret");
      assert.equal(await readObserverSecret(home), syntheticSecret);

      // Stale CAS revision must be rejected
      await assert.rejects(
        () =>
          saveRpc(
            {
              revision: initial.revision,
              grant,
              system1: { ...DEFAULT_OBSERVER_SYSTEM1 },
              system2: { ...DEFAULT_OBSERVER_SYSTEM2 },
              sweep: { ...DEFAULT_OBSERVER_SWEEP },
            },
            {},
          ),
        /changed concurrently/,
      );

      // Clear key removes credentials/observer.json cleanly
      const cleared = (await saveRpc(
        {
          revision: saved.revision,
          grant,
          system1: {
            ...DEFAULT_OBSERVER_SYSTEM1,
            enabled: false,
            clearApiKey: true,
          },
          system2: { ...DEFAULT_OBSERVER_SYSTEM2 },
          sweep: { ...DEFAULT_OBSERVER_SWEEP },
        },
        {},
      )) as Awaited<ReturnType<typeof readObserverConfigState>>;
      assert.equal(cleared.system1.hasApiKey, false);
      assert.equal(cleared.system1.apiKeyHint, null);
      assert.equal(
        await lstat(credPath).catch(() => null),
        null,
        "clearApiKey must delete credentials/observer.json",
      );

      // Loose permissions (0644) and symlinks on credentials/observer.json MUST be refused
      await mkdir(join(home, "credentials"), { recursive: true, mode: 0o700 });
      await writeFile(credPath, JSON.stringify({ version: 1, apiKey: syntheticSecret }), { mode: 0o644 });
      await chmod(credPath, 0o644);
      await assert.rejects(() => readObserverSecret(home), /chmod 600/);

      await rm(credPath, { force: true });
      const target = join(dir, "outside.json");
      await writeFile(target, JSON.stringify({ version: 1, apiKey: syntheticSecret }), { mode: 0o600 });
      await symlink(target, credPath);
      await assert.rejects(() => readObserverSecret(home), /Symlink/);
    } finally {
      await dispose();
    }
  } finally {
    await cleanup();
  }
});

test("srcwalk & import-graph dependency chunking enforce quota caps, idleOnly pause, System 1->2 sweep, and <=10-line summary + report", async () => {
  const { dir, repo, cleanup } = await makeTempEnv();
  try {
    const home = join(dir, "home");
    await mkdir(join(repo, "src"), { recursive: true });
    await mkdir(join(repo, "py"), { recursive: true });
    await mkdir(join(repo, "goapp", "pkg"), { recursive: true });

    // Create two disconnected TS clusters + Python + Go imports to test import-graph clustering
    await writeFile(join(repo, "src", "core.ts"), "export const base = 1;\n");
    await writeFile(
      join(repo, "src", "service.ts"),
      'import { base } from "./core";\nexport const run = () => base + 1;\n',
    );
    await writeFile(
      join(repo, "src", "handler.ts"),
      'import { run } from "./service";\nexport const handle = () => { try { return run(); } catch { return null; } };\n',
    );
    await writeFile(join(repo, "src", "isolated.ts"), "export const lonely = 42;\n");
    await writeFile(join(repo, "py", "util.py"), "def helper():\n    return 1\n");
    await writeFile(join(repo, "py", "app.py"), "from .util import helper\nprint(helper())\n");
    await writeFile(join(repo, "goapp", "pkg", "store.go"), "package pkg\nfunc Load() int { return 1 }\n");
    await writeFile(
      join(repo, "goapp", "main.go"),
      'package main\nimport "example.com/goapp/pkg"\nfunc main() { _ = pkg.Load() }\n',
    );

    // 1. Built-in fallback import-graph chunker (srcwalk disabled via empty PATH)
    const fallback = await buildDependencyChunks({
      repoPath: repo,
      sweepConfig: {
        srcwalkPath: null,
        maxChunksPerSweep: 10,
        maxFilesPerChunk: 3,
        maxChunkBytes: 49_152,
        idleOnly: true,
      },
      envPath: "",
    });
    assert.equal(fallback.chunker, "import-graph");
    assert.equal(fallback.totalFiles, 8);
    assert.ok(fallback.chunks.every((c) => c.files.length <= 3 && c.bytes <= 49_152));
    // Verify connected TS files clustered together in the same chunk!
    const tsCluster = fallback.chunks.find((c) => c.files.includes("src/service.ts"));
    assert.ok(tsCluster);
    assert.ok(tsCluster.files.includes("src/core.ts"));
    assert.ok(tsCluster.files.includes("src/handler.ts"));

    // 2. Fake executable `srcwalk` fixture emitting real `srcwalk deps` text output + strict quota caps
    const fakeSrcwalk = join(dir, "fake-srcwalk.mjs");
    await writeFile(
      fakeSrcwalk,
      `#!/usr/bin/env node
const [cmd, file] = process.argv.slice(2);
if (cmd === "overview") {
  console.log("# Overview: .\\ncoverage: 8 source files");
  process.exit(0);
}
if (cmd === "deps" && file === "src/handler.ts") {
  console.log("## Uses (local)\\nsrc/\\n  service.ts\\n  core.ts\\n");
  process.exit(0);
}
console.log("## Uses (local)\\n(none)\\n");
`,
      { mode: 0o755 },
    );

    const viaSrcwalk = await buildDependencyChunks({
      repoPath: repo,
      sweepConfig: {
        srcwalkPath: fakeSrcwalk,
        maxChunksPerSweep: 2,
        maxFilesPerChunk: 2,
        maxChunkBytes: 4096,
        idleOnly: true,
      },
    });
    assert.equal(viaSrcwalk.chunker, "srcwalk");
    assert.equal(viaSrcwalk.chunks.length, 2, "Must enforce maxChunksPerSweep=2 cap");
    assert.ok(
      viaSrcwalk.chunks.every((c) => c.files.length <= 2),
      "Must enforce maxFilesPerChunk=2 cap",
    );

    // 3. Configure Observer and run full end-to-end `runObserverSweep`
    const syntheticSecret = "dummy-sweep-key-3322";
    await saveObserverConfig(home, {
      system1: {
        ...DEFAULT_OBSERVER_SYSTEM1,
        enabled: true,
        adapter: "openai-decisions",
        endpoint: "https://decisions.example.test/v1/decisions",
        model: "gpt-6-luna",
        apiKey: syntheticSecret,
      },
      system2: { ...DEFAULT_OBSERVER_SYSTEM2 },
      sweep: {
        srcwalkPath: fakeSrcwalk,
        maxChunksPerSweep: 5,
        maxFilesPerChunk: 4,
        maxChunkBytes: 49_152,
        idleOnly: true,
      },
    });

    // 3a. `idleOnly: true` pauses cleanly when dev agents are active (0 System 1 / System 2 calls!)
    let fetchCalls = 0;
    const paused = await runObserverSweep({
      home,
      root: projectRoot,
      input: { path: repo },
      isBusy: () => true,
      fetchFn: async () => {
        fetchCalls += 1;
        throw new Error("should not call System 1 when paused by idleOnly");
      },
    });
    assert.equal(paused.ok, true);
    assert.match(paused.skippedReason ?? "", /idleOnly/);
    assert.equal(fetchCalls, 0);

    // 3b. Active sweep: 1 chunk PASS, 1 chunk FP dismissed by System 2, 1 chunk confirmed FAIL by System 2
    let sys2Calls = 0;
    const sweepResult = await runObserverSweep({
      home,
      root: projectRoot,
      input: { path: repo, force: true },
      isBusy: () => true,
      fetchFn: async (_url, init) => {
        fetchCalls += 1;
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          input: string;
          questions: Array<{ id: string }>;
        };
        assert.equal(body.questions.length, DECISION_RADAR_RULES.length);
        const hasHandler = body.input.includes("src/handler.ts");
        const hasLonely = body.input.includes("src/isolated.ts");
        const results = body.questions.map((q) => {
          if (hasHandler && q.id === "silent_fallback_or_swallowed_error") {
            return { id: q.id, probability: 0.92 };
          }
          if (hasLonely && q.id === "over_abstraction_ceremony") {
            return { id: q.id, probability: 0.71 };
          }
          if (q.id === "change_shape") {
            return { id: q.id, choice: "clean_at_owner", confidence: 0.85 };
          }
          return { id: q.id, probability: 0.05 };
        });
        return { ok: true, status: 200, text: async () => JSON.stringify({ results }) };
      },
      system2Runner: async ({ snapshot, flaggedChecks }) => {
        sys2Calls += 1;
        if (snapshot.gitDiff?.includes("src/handler.ts")) {
          return {
            model: "agy/gemini-4-neon-xhigh",
            effort: "xhigh",
            rawText: JSON.stringify({
              summary: "Silent catch returns null in handler.",
              verdicts: [
                {
                  checkId: "silent_fallback_or_swallowed_error",
                  status: "FAIL",
                  urgency: 2,
                  evidence: "src/handler.ts:2 catch block silently returns null",
                  recommendation: "Propagate or log error explicitly.",
                },
              ],
            }),
          };
        }
        // Dismiss FP on isolated.ts
        return {
          model: "agy/gemini-4-neon-xhigh",
          effort: "xhigh",
          rawText: JSON.stringify({
            summary: "",
            verdicts: flaggedChecks.map((c) => ({
              checkId: c.checkId,
              status: "PASS",
              urgency: 0,
              evidence: "src/isolated.ts:1 simple constant export",
              recommendation: "",
            })),
          }),
        };
      },
    });

    assert.equal(sweepResult.ok, true);
    assert.equal(sweepResult.chunker, "srcwalk");
    assert.equal(sweepResult.chunksFlaggedBySystem1, 2);
    assert.equal(sweepResult.chunksVerifiedBySystem2, 2);
    assert.equal(sys2Calls, 2);
    assert.equal(sweepResult.confirmedFailCount, 1);
    assert.equal(sweepResult.dismissedFpCount, 1);
    assert.ok(sweepResult.summaryLines.length <= 10, "Human-Contract summary must be <= 10 lines");
    assert.ok(sweepResult.reportPath);
    assert.equal((await stat(sweepResult.reportPath)).mode & 0o777, 0o600);
    const reportText = await readFile(sweepResult.reportPath, "utf8");
    assert.match(reportText, /silent_fallback_or_swallowed_error/);
    assert.match(reportText, /src\/handler\.ts:2/);
    assert.match(reportText, /dismissed false positives.*over_abstraction_ceremony/i);
    assert.equal(
      reportText.includes(syntheticSecret),
      false,
      "Observer sweep report must NEVER contain raw API key",
    );

    // 3c. Strict Inv 1 regression: System 2 failure/degradation auto-discards unbacked System 1 signals
    //     (0 unbacked WARN/FAIL/UNVERIFIED verdicts, discardedCount=1, telemetry error surfaced, NEVER "CLEAN PASS"!)
    const degradedSweep = await runObserverSweep({
      home,
      root: projectRoot,
      manifest: null,
      input: { path: repo, force: true },
      fetchFn: async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          input: string;
          questions: Array<{ id: string }>;
        };
        const hasHandler = body.input.includes("src/handler.ts");
        const results = body.questions.map((q) => {
          if (hasHandler && q.id === "silent_fallback_or_swallowed_error") {
            return { id: q.id, probability: 0.91 };
          }
          if (q.id === "change_shape") return { id: q.id, choice: "clean_at_owner", confidence: 0.9 };
          return { id: q.id, probability: 0.04 };
        });
        return { ok: true, status: 200, text: async () => JSON.stringify({ results }) };
      },
      system2Runner: async () => {
        throw new Error(`System 2 CLI timed out (secret=${syntheticSecret})`);
      },
    });
    assert.equal(degradedSweep.ok, true);
    assert.equal(degradedSweep.chunksFlaggedBySystem1, 1);
    assert.equal(degradedSweep.confirmedFailCount, 0);
    assert.equal(degradedSweep.warnCount, 0);
    assert.equal(degradedSweep.unverifiedCount, 0, "Degraded System 2 must not synthesize unbacked verdicts");
    assert.equal(
      degradedSweep.discardedCount,
      1,
      "Degraded System 2 must count auto-discarded System 1 signal",
    );
    assert.equal(degradedSweep.dismissedFpCount, 0, "Degraded System 2 must NOT count as dismissed FP");
    const degradedFinding = degradedSweep.findings.find((f) => f.files.includes("src/handler.ts"));
    assert.equal(degradedFinding?.status, "PASS");
    assert.match(degradedFinding?.summary ?? "", /timed out/i);
    assert.equal(degradedFinding?.summary.includes(syntheticSecret), false);
    assert.equal(
      degradedSweep.summaryLines.some((line) => /CLEAN PASS/i.test(line)),
      false,
      "Degraded System 2 sweep must NEVER report CLEAN PASS",
    );
    assert.ok(degradedSweep.summaryLines.some((line) => /^DEGRADED /.test(line)));
    assert.ok(degradedSweep.summaryLines.some((line) => /discarded=1/.test(line)));
    assert.ok(degradedSweep.reportPath);
    const degradedReport = await readFile(degradedSweep.reportPath, "utf8");
    assert.match(degradedReport, /Auto-discarded unbacked signals: 1/);
    assert.match(degradedReport, /timed out/i);
    assert.equal(degradedReport.includes(syntheticSecret), false);

    // 3d. Strict Inv 1 in sweep: System 1 WARN alone & System 2 unbacked WARN/FAIL are auto-discarded!
    const unbackedSweep = await runObserverSweep({
      home,
      root: projectRoot,
      manifest: null,
      input: { path: repo, force: true },
      fetchFn: async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          input: string;
          questions: Array<{ id: string }>;
        };
        const hasHandler = body.input.includes("src/handler.ts");
        const hasLonely = body.input.includes("src/isolated.ts");
        const results = body.questions.map((q) => {
          if (hasHandler && q.id === "silent_fallback_or_swallowed_error") {
            return { id: q.id, probability: 0.9 };
          }
          if (hasLonely && q.id === "over_abstraction_ceremony") {
            return { id: q.id, probability: 0.55 }; // WARN-only tier
          }
          if (q.id === "change_shape") return { id: q.id, choice: "clean_at_owner", confidence: 0.9 };
          return { id: q.id, probability: 0.04 };
        });
        return { ok: true, status: 200, text: async () => JSON.stringify({ results }) };
      },
      system2Runner: async () => ({
        model: "claude/claude-opus-5-5",
        effort: "high",
        rawText: JSON.stringify({
          summary: "Vague concern",
          verdicts: [
            {
              checkId: "silent_fallback_or_swallowed_error",
              status: "FAIL",
              urgency: 2,
              evidence: "output: weird",
              recommendation: "Check it",
            },
          ],
        }),
      }),
    });
    assert.equal(unbackedSweep.confirmedFailCount, 0);
    assert.equal(unbackedSweep.warnCount, 0, "System 1 WARN alone must never emit unbacked WARN");
    assert.equal(unbackedSweep.discardedCount, 1, "Unbacked System 2 FAIL must be auto-discarded");
    assert.ok(unbackedSweep.findings.every((f) => f.status === "PASS"));
  } finally {
    await cleanup();
  }
});

test("AllianceRuntime.runObserverScan & testObserverEndpoint wire grant checks and runtime cleanly", async () => {
  const { dir, repo, cleanup } = await makeTempEnv();
  try {
    const home = join(dir, "home");
    const fakeBin = join(dir, "fake-cli.sh");
    await writeFile(fakeBin, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    await prepareProfiles({
      home,
      isolatedRoot: join(dir, "profiles"),
      executables: { claude: fakeBin, codex: fakeBin, pi: fakeBin, agy: fakeBin },
    });
    const runtime = new AllianceRuntime(home);
    await runtime.ready();
    try {
      const state = await runtime.observerConfigState();
      assert.equal(state.resolvedSystem2?.harness, "claude");
      assert.equal(state.resolvedSystem2?.model, "claude-opus-5-5");

      // Running scan while System 1 is disabled returns clear actionable skippedReason without throwing
      const unconfiguredScan = await runtime.runObserverScan({ path: repo });
      assert.equal(unconfiguredScan.ok, false);
      assert.match(unconfiguredScan.skippedReason ?? "", /disabled or unconfigured/i);

      // Save config with valid endpoint & test saved endpoint (no grant needed when no unsaved key/endpoint passed!)
      let grantChecked = 0;
      const saved = await runtime.saveObserverConfig({
        revision: state.revision,
        system1: {
          ...DEFAULT_OBSERVER_SYSTEM1,
          enabled: true,
          endpoint: "https://decisions.example.test/v1/decisions",
          model: "gpt-6-luna",
          apiKey: "dummy-runtime-key-1122",
        },
        system2: { ...DEFAULT_OBSERVER_SYSTEM2 },
        sweep: { ...DEFAULT_OBSERVER_SWEEP },
      });
      assert.equal(saved.system1.apiKeyHint, "••••1122");

      runtime.setDecisionFetch(async () => ({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ results: [{ id: "probe_healthy", probability: 0.02 }] }),
      }));

      // Testing saved config requires 0 grant checks
      const savedTest = await runtime.testObserverEndpoint({}, async () => {
        grantChecked += 1;
      });
      assert.equal(savedTest.ok, true);
      assert.equal(savedTest.probability, 0.02);
      assert.equal(grantChecked, 0);

      // Testing with unsaved endpoint or unsaved key MUST invoke grant check
      await runtime.testObserverEndpoint(
        { endpoint: "https://other.example.test/v1/decisions", grant: "valid-grant-token" },
        async () => {
          grantChecked += 1;
        },
      );
      assert.equal(grantChecked, 1);

      // RunBatch error safety when server returns 500
      await assert.rejects(
        () =>
          runDecisionModelBatch({
            config: {
              ...DEFAULT_OBSERVER_SYSTEM1,
              enabled: true,
              endpoint: "https://decisions.example.test/v1/decisions",
              model: "gpt-6-luna",
            },
            apiKey: "dummy-runtime-key-1122",
            state: "x",
            questions: buildDecisionQuestions(rulesForGate("brief")),
            fetchFn: async () => ({
              ok: false,
              status: 500,
              text: async () => "failed with dummy-runtime-key-1122",
            }),
          }),
        (err: Error) => {
          assert.match(err.message, /HTTP 500/);
          assert.equal(err.message.includes("dummy-runtime-key-1122"), false);
          return true;
        },
      );
    } finally {
      await runtime.close();
    }
  } finally {
    await cleanup();
  }
});

test("CLI advertises and parses `alliance-work observer status|scan|test` cleanly under plain Node", async () => {
  const execFileAsync = promisify(execFile);
  const cliPath = join(projectRoot, "scripts", "cli.mjs");

  const helpOut = await execFileAsync(process.execPath, [cliPath, "--help"]);
  assert.match(helpOut.stdout, /alliance-work observer status/);
  assert.match(helpOut.stdout, /scan \[path\]/);

  await assert.rejects(
    () => execFileAsync(process.execPath, [cliPath, "observer", "bogus"]),
    (err: { stderr?: string; code?: number }) => {
      assert.equal(err.code, 1);
      assert.match(err.stderr ?? "", /Usage: alliance-work observer status/);
      return true;
    },
  );
});

test("Conditional Hard Gate (4 critical rules + alias + override ledger), flat v2/v1 JSONL expansion, and Inv 2 zero Lead prompt injection", async () => {
  // 1. Critical hard-block rule set + alias + override justification validation
  assert.deepEqual([...CRITICAL_HARD_BLOCK_RULE_IDS].sort(), [
    "dropped_objection_or_risk",
    "evidence_lacks_support",
    "test_or_contract_hollowing",
    "unsafe_state_mutation_or_blast_radius",
  ]);
  assert.equal(CRITICAL_RADAR_RULES, CRITICAL_HARD_BLOCK_RULE_IDS);
  assert.equal(normalizeRadarRuleId("unsafe_state_mutation"), "unsafe_state_mutation_or_blast_radius");
  for (const ruleId of [
    "dropped_objection_or_risk",
    "unsafe_state_mutation_or_blast_radius",
    "unsafe_state_mutation",
    "test_or_contract_hollowing",
    "evidence_lacks_support",
  ]) {
    assert.equal(isCriticalHardBlockRule(ruleId), true, `${ruleId} must be critical`);
  }
  assert.equal(isCriticalHardBlockRule("silent_fallback_or_swallowed_error"), false);
  assert.equal(isCriticalHardBlockRule("quietly_bypassing_failure"), false);

  assert.equal(validateRadarOverrideJustification("").ok, false);
  assert.equal(validateRadarOverrideJustification("   too short   ").ok, false);
  assert.equal(validateRadarOverrideJustification("override override bypass force").ok, false);
  assert.equal(validateRadarOverrideJustification("aaaaaaaaaaaaaaaaaaaa").ok, false);
  const validOverride = validateRadarOverrideJustification(
    "Fixture test intentionally skips unsupported legacy path; covered in integration suite.",
  );
  assert.equal(validOverride.ok, true);

  // 2. Strict Invariant 1 evidence check rejects weak prose / System 1 probability strings for BOTH WARN & FAIL
  for (const bad of [
    "output: weird",
    "log=suspicious",
    "agent=peer-1",
    "system1 worker_state p=0.82",
    "system1 spinning_in_loop p=0.80 (System 2 verifier is off)",
    "Mentioned app.ts in summary",
  ]) {
    assert.equal(hasConcretePrimaryEvidence(bad), false, `must reject weak evidence: ${bad}`);
    for (const status of ["WARN", "FAIL"] as const) {
      assert.equal(
        enforceEvidenceBoundVerdict({
          checkId: "dropped_objection_or_risk",
          suite: "room-radar",
          status,
          urgency: 1,
          evidence: bad,
          recommendation: "Inspect",
          source: "system2",
        }),
        null,
        `unbacked ${status} must auto-discard`,
      );
    }
  }

  const { dir, repo, cleanup } = await makeTempEnv();
  try {
    const home = join(dir, "home");
    const store = new RoomStore(home);
    const room = seedRoom(store, home, repo, "room-hard-gate");
    seedMember(store, { id: "director-1", roomId: room.id, role: "director", cwd: repo });
    seedMember(store, { id: "lead-1", roomId: room.id, role: "lead", parentId: "director-1", cwd: repo });
    seedMember(store, {
      id: "peer-1",
      roomId: room.id,
      role: "peer",
      parentId: "lead-1",
      cwd: repo,
      lastTurnId: "t-gate",
    });

    const { api, timelineCards, sentMessages } = fakePaseo({
      "director-1": {
        id: "director-1",
        status: "idle",
        archivedAt: null,
        pendingPermissions: [],
        activeTurn: null,
      },
      "lead-1": { id: "lead-1", status: "idle", archivedAt: null, pendingPermissions: [], activeTurn: null },
      "peer-1": { id: "peer-1", status: "idle", archivedAt: null, pendingPermissions: [], activeTurn: null },
    });

    // 3. Invariant 2: NativeActivityMonitor tool-loop with ZERO Supervisors in room MUST NOT inject prompt into Lead!
    const monitor = new NativeActivityMonitor(store, () => 1_700_000_000_000);
    monitor.noteTurnStarted("peer-1", "t-loop", 1_700_000_000_000);
    for (let i = 1; i <= 4; i++) {
      monitor.ingestStreamEvent(
        "peer-1",
        {
          type: "agent_stream",
          agentId: "peer-1",
          event: {
            type: "timeline",
            turnId: "t-loop",
            item: {
              type: "tool_call",
              callId: `loop-${i}`,
              name: "shell",
              status: "failed",
              error: "exit 1",
              detail: { type: "shell", command: "npm test" },
            },
          },
        } as unknown as Parameters<NativeActivityMonitor["ingestStreamEvent"]>[1],
        1_700_000_000_000 + i * 1_000,
      );
    }
    assert.equal(monitor.alerts("peer-1").length, 1, "Passive tool-loop alert should still be recorded");
    assert.equal(
      store.observerDigests({ roomId: room.id, observerId: "lead-1" }).length,
      0,
      "Invariant 2: activity-monitor must NOT enqueue tool_loop prompt for Lead",
    );

    // Even if a non-operational anomaly digest is manually enqueued for Lead/Peer, executeFlush cancels it (0 sends!),
    // while operational `quota` notice still delivers cleanly.
    enqueueOwnerNotice(store, {
      key: "manual-lead-anomaly",
      roomId: room.id,
      ownerId: "lead-1",
      memberId: "peer-1",
      kind: "tool_loop",
      body: "Should be canceled by Invariant 2 guard",
      now: 1_700_000_010_000,
    });
    enqueueOwnerNotice(store, {
      key: "manual-lead-quota",
      roomId: room.id,
      ownerId: "lead-1",
      memberId: "peer-1",
      kind: "quota",
      body: "Operational quota limit notice",
      now: 1_700_000_010_000,
    });
    const flushed = await flushDueObserverDigests(api, store, 1_700_000_020_000);
    assert.equal(flushed, 1, "Only operational quota notice should deliver");
    assert.equal(sentMessages.length, 1);
    assert.match(sentMessages[0].text, /Operational quota limit notice/);
    const canceledAnomaly = store
      .observerDigests({ roomId: room.id, observerId: "lead-1" })
      .find((d) => d.id === "manual-lead-anomaly");
    assert.equal(canceledAnomaly?.status, "canceled");

    // 4. Conditional Hard Gate: all 4 critical rules + alias HARD BLOCK, while non-critical FAIL & critical WARN stay Soft Gate
    const radar = new RadarEngine(store, {
      home,
      root: projectRoot,
      now: () => 1_700_000_100_000,
    });

    // 4a. Non-critical FAIL (`silent_fallback_or_swallowed_error`) + critical WARN (`test_or_contract_hollowing` via ts-ignore suppression) -> Soft Gate ONLY!
    const softOnly = await radar.evaluateAcceptGate({
      agentId: "peer-1",
      paseo: api,
      gitDiffOverride: [
        "diff --git a/src/util.ts b/src/util.ts",
        "+++ b/src/util.ts",
        "@@ -1,1 +1,4 @@",
        "+// @ts-ignore",
        "+export function f() { try { return 1; } catch { return null; } }",
      ].join("\n"),
    });
    assert.equal(softOnly.ok, true);
    assert.equal(softOnly.blocked, false);
    assert.deepEqual(softOnly.criticalBlockers, []);
    assert.deepEqual(softOnly.criticalRuleIds, []);
    assert.ok(softOnly.warnings.some((w) => w.includes("silent_fallback_or_swallowed_error")));
    assert.ok(softOnly.warnings.some((w) => w.includes("WARN") && w.includes("test_or_contract_hollowing")));

    // 4b. Each critical rule FAIL (including short alias `unsafe_state_mutation`) HARD BLOCKS accept!
    const criticalCases: Array<{ rawRuleId: string; expectedRuleId: string; evidence: string }> = [
      {
        rawRuleId: "dropped_objection_or_risk",
        expectedRuleId: "dropped_objection_or_risk",
        evidence: "server/handback.ts:44 omitted failing regression risk",
      },
      {
        rawRuleId: "unsafe_state_mutation",
        expectedRuleId: "unsafe_state_mutation_or_blast_radius",
        evidence: "server/store.ts:91 mutates shared SQLite table without transaction",
      },
      {
        rawRuleId: "test_or_contract_hollowing",
        expectedRuleId: "test_or_contract_hollowing",
        evidence: "tests/app.test.ts:12 added `test.skip('auth', () => {})`",
      },
      {
        rawRuleId: "evidence_lacks_support",
        expectedRuleId: "evidence_lacks_support",
        evidence: "server/report.ts:18 claimed pass with exit code 1 in log",
      },
    ];

    for (const tc of criticalCases) {
      const caseCwd = join(dir, `repo-crit-${tc.rawRuleId}`);
      await mkdir(caseCwd, { recursive: true });
      const caseRoom = seedRoom(store, home, caseCwd, `room-crit-${tc.rawRuleId}`);
      const peerId = `peer-${tc.rawRuleId}`;
      seedMember(store, {
        id: peerId,
        roomId: caseRoom.id,
        role: "peer",
        parentId: "lead-1",
        cwd: caseCwd,
        lastTurnId: "t-crit",
      });
      radar.setJudgeRunner(async () => ({
        model: "mock/judge",
        rawText: JSON.stringify({
          summary: "Critical defect found",
          verdicts: [
            {
              checkId: tc.rawRuleId,
              status: "FAIL",
              urgency: 2,
              evidence: tc.evidence,
              recommendation: "Fix before accept",
            },
          ],
        }),
      }));
      await radar.evaluateHandback({
        agentId: peerId,
        turnId: "t-crit",
        phase: "review",
        handbackReason: "done",
        paseo: api,
        gitDiffOverride: "diff --git a/a.ts b/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n+export const x = 1;\n",
        headShaOverride: null,
      });

      const gate = await radar.evaluateAcceptGate({ agentId: peerId, paseo: api, gitDiffOverride: null });
      assert.equal(gate.ok, false, `${tc.rawRuleId} FAIL must hard-block accept`);
      assert.equal(gate.blocked, true);
      assert.deepEqual(gate.criticalRuleIds, [tc.expectedRuleId]);
      assert.equal(gate.criticalBlockers.length, 1);
      assert.match(gate.criticalBlockers[0], /\[Radar HARD BLOCK/);
      assert.match(gate.criticalBlockers[0], /--override-radar/);
    }

    // 4c. dryRun=true MUST hard-block critical FAIL with ZERO JSONL writes, ZERO SQLite alertCards mutations, ZERO timeline cards, and ZERO alertBuffer writes!
    const dryCwd = join(dir, "repo-dry-run");
    await mkdir(dryCwd, { recursive: true });
    const dryRoom = seedRoom(store, home, dryCwd, "room-dry-run");
    seedMember(store, { id: "director-dry", roomId: dryRoom.id, role: "director", cwd: dryCwd });
    seedMember(store, {
      id: "peer-dry",
      roomId: dryRoom.id,
      role: "peer",
      parentId: "director-dry",
      cwd: dryCwd,
      lastTurnId: "t-dry",
    });
    const cardsBeforeDry = timelineCards.length;
    const dryGate = await radar.evaluateAcceptGate({
      agentId: "peer-dry",
      paseo: api,
      dryRun: true,
      gitDiffOverride: [
        "diff --git a/tests/auth.test.ts b/tests/auth.test.ts",
        "+++ b/tests/auth.test.ts",
        "@@ -1,1 +1,2 @@",
        "+test.skip('bypassed', () => {});",
      ].join("\n"),
    });
    assert.equal(dryGate.ok, false, "dryRun must still detect critical hard block");
    assert.equal(dryGate.blocked, true);
    assert.deepEqual(dryGate.criticalRuleIds, ["test_or_contract_hollowing"]);
    assert.equal(dryGate.alertKey, null, "dryRun must not emit or record an alertKey");
    assert.equal(existsSync(radarLedgerPath(dryRoom)), false, "dryRun must write ZERO JSONL files");
    assert.equal(
      store.member("director-dry")?.alertCards,
      undefined,
      "dryRun must perform ZERO SQLite alertCards mutations",
    );
    assert.equal(timelineCards.length, cardsBeforeDry, "dryRun must append ZERO timeline cards");
    assert.deepEqual(radar.pendingAlerts("peer-dry"), [], "dryRun must not mutate alertBuffer");

    // 5. Immutable `radar_override` ledger line + backwards-compatible mixed v1/v2 reader expansion
    const mixedCwd = join(dir, "repo-mixed-ledger");
    await mkdir(mixedCwd, { recursive: true });
    const mixedRoom = seedRoom(store, home, mixedCwd, "room-mixed-ledger");
    const ledgerFile = radarLedgerPath(mixedRoom);
    await mkdir(join(mixedRoom.artifacts, "radar"), { recursive: true, mode: 0o700 });

    const legacyV1Line = JSON.stringify({
      version: 1,
      id: "radar-legacy-1",
      at: "2026-12-05T11:00:00.000Z",
      dedupeKey: "handback:peer-1:t-old",
      gate: "handback",
      roomId: mixedRoom.id,
      agentId: "peer-1",
      role: "peer",
      turnId: "t-old",
      headSha: "83910b5e3d47",
      overallStatus: "FAIL",
      maxUrgency: 2,
      judgeMode: "llm",
      judgeModel: "mock/judge",
      escalated: true,
      alertKey: "radar:handback:peer-1:t-old",
      summary: "Mixed legacy verdicts",
      layer1Signals: [],
      verdicts: [
        {
          checkId: "dropped_objection_or_risk",
          suite: "room-radar",
          status: "FAIL",
          urgency: 2,
          evidence: "server/pay.ts:12 dropped rollback risk",
          recommendation: "Document rollback risk",
          source: "layer2",
        },
        {
          checkId: "evidence_lacks_support",
          suite: "room-radar",
          status: "FAIL",
          urgency: 2,
          evidence: "looks suspicious",
          recommendation: "Unbacked FAIL must be dropped",
          source: "layer2",
        },
        {
          checkId: "handback_matches_brief",
          suite: "room-radar",
          status: "PASS",
          urgency: 0,
          evidence: "",
          recommendation: "",
          source: "layer2",
        },
      ],
    });
    const v2AlertLine = JSON.stringify(
      RadarAlertLine.parse({
        version: 2,
        kind: "radar_alert",
        eventId: "radar-v2-alert-1",
        timestamp: "2026-12-05T12:00:00.000Z",
        roomId: mixedRoom.id,
        targetAgentId: "peer-1",
        targetRole: "peer",
        gate: "diff",
        suite: "decision-radar",
        ruleId: "silent_fallback_or_swallowed_error",
        severity: "WARN",
        critical: false,
        urgency: 1,
        evidence: "src/app.ts:9 added catch fallback",
        recommendation: "Propagate error",
        source: "layer1",
        turnId: "t-new",
        headSha: "83910b5e3d47",
        alertKey: null,
        dedupeKey: "diff:peer-1:t-new:silent_fallback_or_swallowed_error",
      }),
    );
    await writeFile(ledgerFile, `${legacyV1Line}\n${v2AlertLine}\n{corrupt-json-line\n`, { mode: 0o600 });

    const overrideLine = await radar.recordRadarOverride({
      roomId: mixedRoom.id,
      targetAgentId: "peer-1",
      actorId: "director-1",
      actorRole: "director",
      candidateSha: "83910b5e3d47",
      overriddenRuleIds: ["unsafe_state_mutation", "dropped_objection_or_risk"],
      justification: "Migration table is single-writer and verified under rollback test suite.",
    });
    assert.ok(overrideLine);
    RadarOverrideLine.parse(overrideLine);
    assert.deepEqual(overrideLine.overriddenRuleIds, [
      "unsafe_state_mutation_or_blast_radius",
      "dropped_objection_or_risk",
    ]);

    // Verify parseRadarLedgerLine directly on v2 lines
    assert.equal(parseRadarLedgerLine(v2AlertLine)?.kind, "alerts");
    assert.equal(parseRadarLedgerLine(JSON.stringify(overrideLine))?.kind, "override");
    assert.equal(parseRadarLedgerLine("{bad"), null);

    // Mixed readLedger expands legacy v1 (dropping unbacked FAIL & PASS), keeps v2 alert + v2 override
    const ledger = await radar.readLedger(mixedRoom.id, { agentId: "peer-1" });
    assert.equal(ledger.alerts.length, 2, "must return 1 backed expanded v1 alert + 1 v2 alert");
    assert.equal(ledger.overrides.length, 1, "must return 1 override audit line");
    assert.equal(ledger.alerts[0]?.ruleId, "dropped_objection_or_risk");
    assert.equal(ledger.alerts[0]?.critical, true);
    assert.equal(ledger.alerts[1]?.ruleId, "silent_fallback_or_swallowed_error");
    assert.equal(ledger.alerts[1]?.severity, "WARN");

    // Filters: severity, ruleId (with alias), includeOverrides=false
    const onlyFails = await radar.readLedger(mixedRoom.id, { severity: "FAIL", includeOverrides: false });
    assert.equal(onlyFails.alerts.length, 1);
    assert.equal(onlyFails.overrides.length, 0);
    const byAlias = await radar.readLedger(mixedRoom.id, { ruleId: "unsafe_state_mutation" });
    assert.equal(byAlias.overrides.length, 1);

    // Every newly appended line on disk is valid RadarLedgerLine (v2)
    const rawDiskLines = (await readFile(ledgerFile, "utf8")).trim().split("\n");
    RadarLedgerLine.parse(JSON.parse(rawDiskLines.at(-1)!));
    assert.ok(timelineCards.length >= 1, "passive alert cards emitted for confirmed FAILs");

    monitor.stop();
    await radar.close();
    store.close();
  } finally {
    await cleanup();
  }
});
