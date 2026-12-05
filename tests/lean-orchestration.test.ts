import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pauseScheduler, resumeScheduler } from "../scripts/maintenance.mjs";
import { DRIFT_EDIT_FILES_THRESHOLD, SILENT_HANG_MS, TOOL_LOOP_FAILURES } from "../server/activity-monitor";
import {
  acceptedContributors,
  authorizeDecision,
  authorizeHandback,
  decisionChain,
  describeLifecycle,
} from "../server/authority";
import { enqueueObserverAnomaly, flushDueObserverDigests, selectObservers } from "../server/observer";
import { AllianceRuntime } from "../server/runtime";
import { type MemberRecord, RoomStore } from "../server/store";
import {
  AllianceWatcher,
  APPROVAL_TIMEOUT_MS,
  QUIESCENT_DEADLOCK_MS,
  QUIESCENT_MAX_ALERTS,
  STALL_TIMEOUT_MS,
} from "../server/watcher";
import { assembleRolePrompt, countWords, ROLE_WORD_BUDGETS } from "../shared/slp.mjs";

const projectRoot = join(import.meta.dirname, "..");

async function makeTempHome() {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "alliance-lean-")));
  const repo = join(dir, "repo");
  await mkdir(repo, { recursive: true });
  return { dir, repo, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

function seedMember(
  store: RoomStore,
  overrides: Partial<MemberRecord> & { id: string; role: MemberRecord["role"] },
): MemberRecord {
  const record: MemberRecord = {
    roomId: "room-1",
    provider: `alliance-codex-${overrides.role}`,
    parentId: null,
    assignment: `/tmp/${overrides.id}.md`,
    lastOutcome: null,
    resultPath: null,
    decision: "open",
    decisionEvidence: null,
    handbackPhase: "active",
    launchKey: null,
    launchHash: null,
    ...overrides,
  };
  store.saveMember(record);
  return record;
}

function seedRoom(store: RoomStore, cwd = "/tmp/repo") {
  store.addRoom({
    id: "room-1",
    title: "Test Room",
    cwd,
    workspaceId: "ws-1",
    mission: "Test mission",
    artifacts: join(cwd, ".artifacts"),
    createdAt: new Date(0).toISOString(),
  });
}

function fakePaseo(agents: Record<string, any>) {
  const sent: Array<{ id: string; text: string; options: any }> = [];
  const denied: Array<{ id: string; requestId: string; response: any }> = [];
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
        respondToPermission: async ({ requestId, response }: any) => {
          denied.push({ id, requestId, response });
          if (agents[id]) {
            agents[id].pendingPermissions = (agents[id].pendingPermissions ?? []).filter(
              (p: any) => p.id !== requestId,
            );
          }
        },
        timeline: {
          refetch: async () => ({ entries: [], hasOlder: false }),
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
        refresh: async () => ({ id, title: "Test Room", projectDisplayName: "repo" }),
        setTitle: async () => {},
      }),
      open: async () => ({
        id: "ws-1",
        refresh: async () => ({ id: "ws-1", title: "Test Room", projectDisplayName: "repo" }),
        setTitle: async () => {},
      }),
    },
  };
  return { api, sent, denied, timelineCards, emitStream, listeners };
}

test("SLP 3-layer prompts fit budgets, persist anti-patterns & workflow-safety rules without leaking to Peer/Lens", async () => {
  const read = (rel: string) => readFile(join(projectRoot, rel), "utf8");
  const [ownership, laws, operating, ownerDuties, routing, friction] = await Promise.all([
    read("room/policies/agent-ownership.md"),
    read("room/policies/engineering-laws.md"),
    read("room/policies/operating-contract.md"),
    read("room/policies/owner-duties.md"),
    read("room/model-routing.md"),
    read("room/skills/alliance-friction/SKILL.md"),
  ]);

  for (const role of ["director", "hq", "lead", "supervisor", "peer", "lens"] as const) {
    const roleText = await read(`room/roles/${role}.md`);
    const prompt = assembleRolePrompt(role, { ownership, laws, operating, ownerDuties, roleText });
    const withRouting =
      role === "director" || role === "hq" || role === "lead" ? `${prompt}\n${routing}` : prompt;
    const words = countWords(withRouting);
    assert.ok(
      words <= ROLE_WORD_BUDGETS[role],
      `${role} prompt (${words} words) exceeds budget ${ROLE_WORD_BUDGETS[role]}`,
    );

    if (role === "director" || role === "hq" || role === "lead" || role === "supervisor") {
      assert.match(prompt, /Planning & execution anti-patterns/);
      assert.match(prompt, /Never erect file fences/i);
      assert.match(prompt, /without authority quotes or model names/i);
      assert.match(prompt, /passing tests alone never prove user benefit/i);
    } else {
      assert.doesNotMatch(prompt, /Planning & execution anti-patterns/);
      for (const ownerVerb of ["create_agent", "create_workspace", "members owner"]) {
        assert.equal(
          prompt.includes(ownerVerb),
          false,
          `${role} prompt must not carry owner verb ${ownerVerb}`,
        );
      }
    }
    if (role === "lens") {
      assert.doesNotMatch(prompt, /# Operating contract/);
    }
  }

  // Workflow safety #2: Safe Workflow Maintainer Supervisor (0% product code, green-sprint audit, isolated PRs)
  const supervisor = await read("room/roles/supervisor.md");
  assert.match(supervisor, /0% product business logic/i);
  assert.match(supervisor, /green-sprint audits/i);
  assert.match(supervisor, /isolated branch\/worktree/i);

  // Workflow safety #1 + Retrospective pruning in alliance-friction
  assert.doesNotMatch(friction, /one write owner per checkout\/files/i);
  assert.match(friction, /isolated git worktrees may legitimately edit overlapping files/i);
  assert.match(friction, /keep.*simplify.*remove/i);
});

test("Paseo-native zero-token activity monitor: detects silent-hang, tool-loop, scope-drift, and routes Supervisor drift checkpoints with 0 HQ wakeups", async () => {
  const { dir, repo, cleanup } = await makeTempHome();
  try {
    const store = new RoomStore(dir);
    seedRoom(store, repo);
    let clock = 5_000_000;
    const watcher = new AllianceWatcher(store, () => clock);

    seedMember(store, { id: "hq-1", role: "hq", cwd: repo });
    seedMember(store, { id: "sup-1", role: "supervisor", parentId: "hq-1", cwd: repo });
    seedMember(store, { id: "lead-1", role: "lead", parentId: "hq-1", cwd: repo });
    seedMember(store, {
      id: "peer-1",
      role: "peer",
      parentId: "lead-1",
      cwd: repo,
      activeTurnStartedAt: clock,
      lastTurnId: "t-live",
    });

    const agents: Record<string, any> = {
      "hq-1": { id: "hq-1", status: "idle", archivedAt: null, pendingPermissions: [], activeTurn: null },
      "sup-1": { id: "sup-1", status: "idle", archivedAt: null, pendingPermissions: [], activeTurn: null },
      "lead-1": { id: "lead-1", status: "idle", archivedAt: null, pendingPermissions: [], activeTurn: null },
      "peer-1": {
        id: "peer-1",
        status: "running",
        archivedAt: null,
        pendingPermissions: [],
        activeTurn: { turnId: "t-live", startedAt: new Date(clock).toISOString() },
      },
    };
    const { api, sent, timelineCards, emitStream, listeners } = fakePaseo(agents);

    // 1) Sweep attaches native timeline subscription ONLY for active monitored member (peer-1), 0 LLM prompts sent
    await watcher.sweep(api);
    assert.equal(watcher.activity.subscriptionCount(), 1);
    assert.equal(listeners.has("peer-1"), true);
    assert.equal(listeners.has("hq-1"), false);
    assert.equal(sent.length, 0);

    // 2) Healthy stream activity keeps silent-hang away (0 tokens, 0 alerts)
    clock += 10 * 60_000;
    emitStream("peer-1", {
      type: "timeline",
      turnId: "t-live",
      item: {
        type: "tool_call",
        callId: "c-ok",
        name: "edit",
        status: "completed",
        error: null,
        detail: { type: "edit", filePath: join(repo, "src/app.ts") },
      },
    });
    await watcher.sweep(api);
    assert.equal(watcher.liveActivity("peer-1")?.toolCalls, 1);
    assert.equal(watcher.liveActivity("peer-1")?.anomaly, null);
    assert.equal(sent.length, 0);
    assert.equal(timelineCards.length, 0);

    // 3) Silent hang after SILENT_HANG_MS with no stream activity -> 0-token HQ alert card + Supervisor digest (HQ never woken!)
    clock += SILENT_HANG_MS + 1_000;
    await watcher.sweep(api);
    assert.equal(watcher.liveActivity("peer-1")?.anomaly, "silent-hang");
    assert.equal(
      timelineCards.some((c) => c.id === "hq-1" && c.item.data.title === "Silent hang (peer)"),
      true,
    );
    assert.equal(sent.filter((m) => m.id === "hq-1").length, 0, "HQ must never be woken on a timer or hang");
    assert.equal(sent.filter((m) => m.id === "sup-1").length, 1);
    assert.match(sent[0].text, /silent_hang/);

    // 4) Tool failure loop (TOOL_LOOP_FAILURES consecutive failures, deduped by callId) -> immediate tool-loop anomaly
    clock += 11 * 60_000;
    for (let i = 1; i <= TOOL_LOOP_FAILURES; i++) {
      emitStream("peer-1", {
        type: "timeline",
        turnId: "t-live",
        item: {
          type: "tool_call",
          callId: `c-fail-${i}`,
          name: "shell",
          status: "failed",
          error: `exit ${i}`,
          detail: { type: "shell", command: `npm test -- case-${i}` },
        },
      });
    }
    await watcher.sweep(api);
    assert.equal(watcher.liveActivity("peer-1")?.anomaly, "tool-loop");
    assert.equal(
      timelineCards.some((c) => c.id === "hq-1" && c.item.data.title === "Tool failure loop (peer)"),
      true,
    );
    assert.equal(sent.filter((m) => m.id === "hq-1").length, 0);
    assert.equal(
      sent.some((m) => m.id === "sup-1" && m.text.includes("tool_loop")),
      true,
    );

    // 5) Out-of-scope edit outside workspace/artifacts/tmp -> immediate scope-drift signal
    clock += 11 * 60_000;
    emitStream("peer-1", {
      type: "timeline",
      turnId: "t-live",
      item: {
        type: "tool_call",
        callId: "c-escape",
        name: "write",
        status: "completed",
        error: null,
        detail: { type: "write", filePath: "/etc/outside-workspace.conf" },
      },
    });
    await watcher.sweep(api);
    assert.equal(watcher.liveActivity("peer-1")?.anomaly, "scope-drift");
    assert.equal(
      timelineCards.some((c) => c.id === "hq-1" && c.item.data.title === "Out-of-scope edit (peer)"),
      true,
    );
    assert.equal(
      sent.some((m) => m.id === "sup-1" && m.text.includes("scope_drift")),
      true,
    );

    // 6) High-edit milestone -> semantic-drift checkpoint routed to idle Supervisor (never HQ)
    clock += 11 * 60_000;
    for (let i = 1; i <= DRIFT_EDIT_FILES_THRESHOLD; i++) {
      emitStream("peer-1", {
        type: "timeline",
        turnId: "t-live",
        item: {
          type: "tool_call",
          callId: `c-edit-${i}`,
          name: "edit",
          status: "completed",
          error: null,
          detail: { type: "edit", filePath: join(repo, `src/file-${i}.ts`) },
        },
      });
    }
    await watcher.sweep(api);
    assert.equal(
      sent.some((m) => m.id === "sup-1" && m.text.includes("drift_check")),
      true,
    );
    assert.equal(sent.filter((m) => m.id === "hq-1").length, 0);

    // 7) When member becomes idle, subscription auto-detaches (no leaked listeners)
    agents["peer-1"].status = "idle";
    agents["peer-1"].activeTurn = null;
    await watcher.sweep(api);
    assert.equal(watcher.activity.subscriptionCount(), 0);
    assert.equal(listeners.size, 0);

    await watcher.stop();
    store.close();
  } finally {
    await cleanup();
  }
});

test("Deterministic watcher: 5m auto-deny, 45m stall alert card, and bounded 3x deadlock -> needsHuman with 0 further prompts", async () => {
  const { dir, cleanup } = await makeTempHome();
  try {
    const store = new RoomStore(dir);
    seedRoom(store, dir);
    let clock = 10_000_000;
    const watcher = new AllianceWatcher(store, () => clock);

    seedMember(store, { id: "hq-1", role: "hq" });
    seedMember(store, { id: "lead-1", role: "lead", parentId: "hq-1" });
    seedMember(store, {
      id: "peer-1",
      role: "peer",
      parentId: "lead-1",
      lastTurnId: "t-1",
      lastOutcome: "completed",
      lastTurnEndedAt: clock,
      handbackPhase: "review",
      handbackAt: clock,
    });
    seedMember(store, {
      id: "peer-2",
      role: "peer",
      parentId: "lead-1",
      lastTurnId: "t-2",
      turnStartedAt: clock,
      activeTurnStartedAt: clock,
    });
    seedMember(store, { id: "sup-1", role: "supervisor", parentId: "hq-1" });

    const agents: Record<string, any> = {
      "hq-1": { id: "hq-1", status: "idle", archivedAt: null, pendingPermissions: [], activeTurn: null },
      "lead-1": { id: "lead-1", status: "idle", archivedAt: null, pendingPermissions: [], activeTurn: null },
      "peer-1": { id: "peer-1", status: "idle", archivedAt: null, pendingPermissions: [], activeTurn: null },
      "peer-2": {
        id: "peer-2",
        status: "running",
        archivedAt: null,
        pendingPermissions: [{ id: "p-1", name: "bash", input: { command: "rm -rf *" } }],
        activeTurn: { turnId: "t-2", startedAt: new Date(clock).toISOString() },
      },
      "sup-1": { id: "sup-1", status: "idle", archivedAt: null, pendingPermissions: [], activeTurn: null },
    };
    const { api, sent, denied, timelineCards } = fakePaseo(agents);

    // 1) Pending approval recorded at t0, auto-denied after 5m
    watcher.requestedPermission("peer-2", "p-1");
    await watcher.sweep(api, api);
    assert.equal(denied.length, 0);

    clock += APPROVAL_TIMEOUT_MS + 1000;
    await watcher.sweep(api, api);
    assert.equal(denied.length, 1);
    assert.equal(denied[0].requestId, "p-1");
    assert.equal(store.member("peer-2")?.denied?.requestId, "p-1");

    // 2) Quiescent deadlock reminders bounded to 3x, then needsHuman with 0 further prompts
    // Advance peer-2 to idle so lane is quiet (peer-1 already had 10m pass after we advance)
    agents["peer-2"].status = "idle";
    agents["peer-2"].activeTurn = null;
    clock += QUIESCENT_DEADLOCK_MS;
    for (let i = 1; i <= QUIESCENT_MAX_ALERTS; i++) {
      await watcher.sweep(api, api);
      clock += QUIESCENT_DEADLOCK_MS + 1000;
    }
    const deadlockPromptsBeforeEscalation = sent.filter(
      (s) => s.id === "lead-1" && s.text.includes("Alliance deadlock reminder"),
    );
    assert.equal(deadlockPromptsBeforeEscalation.length, QUIESCENT_MAX_ALERTS);

    // Next sweep escalates to humanEscalation + emits HQ alert card + sends ZERO further prompts
    await watcher.sweep(api, api);
    assert.ok(store.member("peer-1")?.humanEscalation, "peer-1 should escalate to needsHuman");
    assert.ok(
      timelineCards.some((c) => c.id === "hq-1" && c.item.data.memberId === "peer-1"),
      "HQ should receive deduplicated alliance-alert card without starting a turn",
    );
    const countBeforeExtraSweeps = sent.length;
    clock += QUIESCENT_DEADLOCK_MS * 5;
    await watcher.sweep(api, api);
    await watcher.sweep(api, api);
    assert.equal(sent.length, countBeforeExtraSweeps, "0 further prompts after needsHuman (AFK-safe)");

    // 3) 45m stall on running turn emits stall record + HQ alert card once
    agents["peer-2"].status = "running";
    agents["peer-2"].activeTurn = { turnId: "t-stall", startedAt: new Date(clock).toISOString() };
    clock += STALL_TIMEOUT_MS + 1000;
    await watcher.sweep(api, api);
    assert.equal(store.member("peer-2")?.stall?.turnId, "t-stall");
    assert.ok(timelineCards.some((c) => c.id === "hq-1" && c.item.data.key === "stall:peer-2:t-stall"));

    // Verify lifecycle projection reflects needsHuman accurately
    const lc = describeLifecycle(
      store,
      store.member("peer-1")!,
      { status: "idle", archived: false, permissions: 0 },
      clock,
    );
    assert.ok(lc.needsHuman);
    store.close();
  } finally {
    await cleanup();
  }
});

test("Observer selects healthy Supervisors outside decisionChain, deduplicates, and flushes only when idle", async () => {
  const { dir, cleanup } = await makeTempHome();
  try {
    const store = new RoomStore(dir);
    seedRoom(store, dir);
    seedMember(store, { id: "hq-1", role: "hq" });
    seedMember(store, { id: "lead-1", role: "lead", parentId: "hq-1" });
    const peer = seedMember(store, { id: "peer-1", role: "peer", parentId: "lead-1" });
    seedMember(store, { id: "sup-ok", role: "supervisor", parentId: "hq-1" });
    seedMember(store, { id: "sup-bad", role: "supervisor", parentId: "hq-1", emptyStreak: 3 });

    const observers = selectObservers(store, peer, 1000);
    assert.deepEqual(
      observers.map((o) => o.id),
      ["sup-ok"],
    );

    const d1 = enqueueObserverAnomaly(
      store,
      peer,
      { kind: "rework", topic: "rework:peer-1:3", what: "3 rejection rounds" },
      1000,
    );
    assert.equal(d1.length, 1);
    // Duplicate topic within window is suppressed
    const d2 = enqueueObserverAnomaly(
      store,
      peer,
      { kind: "rework", topic: "rework:peer-1:3", what: "3 rejection rounds" },
      2000,
    );
    assert.equal(d2.length, 0);

    const agents: Record<string, any> = {
      "sup-ok": { id: "sup-ok", status: "running", archivedAt: null, pendingPermissions: [], activeTurn: {} },
    };
    const { api, sent } = fakePaseo(agents);
    // Busy supervisor is NOT interrupted
    assert.equal(await flushDueObserverDigests(api, store, 2000), 0);
    assert.equal(sent.length, 0);

    // Once idle, digest delivers exactly once
    agents["sup-ok"].status = "idle";
    agents["sup-ok"].activeTurn = null;
    assert.equal(await flushDueObserverDigests(api, store, 2000), 1);
    assert.equal(sent.length, 1);
    assert.equal(await flushDueObserverDigests(api, store, 3000), 0);
    store.close();
  } finally {
    await cleanup();
  }
});

test("Authority, tell, and handback enforce anti-self-accept, stdin '-' trap, and owner-chain rules", async () => {
  const { dir, repo, cleanup } = await makeTempHome();
  try {
    await writeFile(
      join(dir, "profiles.json"),
      JSON.stringify({ home: dir, root: projectRoot, profiles: {} }),
    );
    const runtime = await new AllianceRuntime(dir).ready();
    seedRoom(runtime.store, repo);
    seedMember(runtime.store, { id: "hq-1", role: "hq", cwd: repo });
    seedMember(runtime.store, { id: "lead-1", role: "lead", parentId: "hq-1", cwd: repo });
    seedMember(runtime.store, { id: "peer-1", role: "peer", parentId: "lead-1", cwd: repo });
    seedMember(runtime.store, { id: "peer-2", role: "peer", parentId: "lead-1", cwd: repo });

    assert.deepEqual(decisionChain(runtime.store, "peer-1"), ["lead-1", "hq-1"]);
    assert.throws(() => authorizeDecision(runtime.store, "peer-1", "peer-1"), /Self-acceptance/);
    assert.throws(() => authorizeDecision(runtime.store, "peer-1", "peer-2"), /cannot decide/);
    authorizeDecision(runtime.store, "peer-1", "lead-1");
    authorizeDecision(runtime.store, "peer-1", "hq-1");
    authorizeDecision(runtime.store, "peer-1", null);

    // Handback authority
    assert.throws(() => authorizeHandback(runtime.store, "peer-1", "peer-2"), /cannot change handback/);
    const hb = await runtime.handback("peer-1", "review", "verified candidate ready", "peer-1");
    assert.equal(hb.phase, "review");
    assert.equal(runtime.store.member("peer-1")?.handbackPhase, "review");

    // Tell guards: bare '-', blank, archived, and default non-interrupting steer vs --interrupt
    const agents: Record<string, any> = {
      "peer-1": { id: "peer-1", status: "idle", archivedAt: null, pendingPermissions: [], activeTurn: null },
    };
    const { api, sent } = fakePaseo(agents);
    await assert.rejects(() => runtime.tell("peer-1", "-", {}, api), /Refusing bare "-"/);
    await assert.rejects(() => runtime.tell("peer-1", "   ", {}, api), /cannot be empty/);

    const r1 = await runtime.tell("peer-1", "Please check the diff", {}, api);
    assert.equal(r1.mode, "steer");
    assert.equal(sent[0].options.activeTurnBehavior, "steer");

    const r2 = await runtime.tell("peer-1", "Stop loop immediately", { interrupt: true }, api);
    assert.equal(r2.mode, "interrupt");
    assert.equal(sent[1].options.activeTurnBehavior, "interrupt");

    await runtime.archived("peer-1");
    await assert.rejects(() => runtime.tell("peer-1", "hello", {}, api), /archived/);

    // Cross-room accepted children remain visible to acceptedContributors for product integration proofs
    runtime.store.addRoom({
      id: "room-2",
      title: "Child Repo",
      cwd: join(dir, "repo-2"),
      workspaceId: "ws-2",
      mission: "Sub-repo",
      artifacts: join(dir, "repo-2/.artifacts"),
      createdAt: new Date(0).toISOString(),
    });
    seedMember(runtime.store, {
      id: "cross-child",
      roomId: "room-2",
      role: "peer",
      parentId: null,
      ownership: { ownerId: "hq-1", revision: 1, evidence: "/tmp/h.md", at: "now" },
      decision: "accepted",
      decisionEvidence: "/tmp/ev.json",
    });
    assert.deepEqual(
      acceptedContributors(runtime.store, "hq-1").map((c) => c.agentId),
      ["cross-child"],
    );
    await runtime.close();
  } finally {
    await cleanup();
  }
});

test("startWatcher pauses sweeps while maintenance lock is held without connecting to daemon", async () => {
  const { dir, cleanup } = await makeTempHome();
  try {
    await writeFile(
      join(dir, "profiles.json"),
      JSON.stringify({ home: dir, root: projectRoot, profiles: {} }),
    );
    let connects = 0;
    const runtime = await new AllianceRuntime(dir, async () => {
      connects++;
      throw new Error("must not connect while paused");
    }).ready();
    await pauseScheduler(dir);
    try {
      await runtime.startWatcher(60_000);
      assert.equal(connects, 0);
      assert.match(runtime.watcherHealth.error ?? "", /Maintenance lock held/);
    } finally {
      await resumeScheduler(dir);
      await runtime.close();
    }
  } finally {
    await cleanup();
  }
});
