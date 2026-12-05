import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { lstat, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { promisify } from "node:util";
import type { PaseoApi } from "@getpaseo/client";
import { ensureReportsDir, reportsDirPath } from "../scripts/hq-workspace.mjs";
import { launchPlan } from "../scripts/launch.mjs";
import { prepareProfiles, projectRoot } from "../scripts/profiles.mjs";
import { authorizeDecision, authorizeHandback } from "../server/authority";
import { selectedClaudeAccount } from "../server/claude-accounts.mjs";
import { quotaContacts } from "../server/claude-limit";
import { DIRECTOR_LESSONS_WORDS, lessonsContext } from "../server/lessons";
import { chooseModel } from "../server/model-choice";
import { profileEnvironment } from "../server/profile-environment.mjs";
import { AllianceRuntime, allianceProvider } from "../server/runtime";
import { type MemberRecord, RoomStore } from "../server/store";
import { setStoreMarker } from "../server/store-compat.mjs";
import { AllianceWatcher, APPROVAL_TIMEOUT_MS, STALL_TIMEOUT_MS } from "../server/watcher";
import { bindingFor } from "../shared/account-select";
import { DecisionActor, Member, parsePokeReply, Role } from "../shared/contracts";
import { decisionActorLabel } from "../shared/disposition-display.mjs";
import { isBelowEffortFloor } from "../shared/model-rules.mjs";
import { agentTitle, namingInstruction } from "../shared/naming";
import { temporary } from "./temp";

const exec = promisify(execFile);

const executables = { codex: "/usr/bin/false", claude: "/usr/bin/false", pi: "/usr/bin/false" };

function fakePaseo(agents: Record<string, any> = {}) {
  const sent: Array<{ id: string; text: string; options: any }> = [];
  const denied: Array<{ id: string; requestId: string }> = [];
  const timelineCards: Array<{ id: string; item: any }> = [];
  const created: any[] = [];
  const api = {
    agents: {
      list: async () => ({ entries: Object.values(agents).map((agent) => ({ agent })) }),
      ref: (id: string) => ({
        refresh: async () => (agents[id] ? { agent: agents[id] } : null),
        send: async (text: string, options: any) => {
          sent.push({ id, text, options });
        },
        respondToPermission: async ({ requestId }: any) => {
          denied.push({ id, requestId });
        },
        timeline: {
          refetch: async () => ({ entries: [], hasOlder: false }),
          append: async (item: any) => {
            timelineCards.push({ id, item });
          },
        },
      }),
    },
    workspaces: {
      open: async () => ({
        id: "ws-1",
        refresh: async () => ({ title: "Workspace", projectDisplayName: "demo" }),
        setTitle: async () => {},
        agents: {
          create: async (req: any) => {
            created.push(req);
          },
        },
      }),
      ref: (id: string) => ({
        id,
        refresh: async () => ({ title: "Workspace", projectDisplayName: "demo" }),
        setTitle: async () => {},
        agents: {
          create: async (req: any) => {
            created.push(req);
          },
        },
      }),
    },
    providers: {
      listModels: async () => ({
        models: [
          {
            id: "claude-opus-5-5",
            label: "Claude Opus 5.5",
            isDefault: true,
            thinkingOptions: [{ id: "medium" }, { id: "high" }],
          },
        ],
      }),
    },
  } as unknown as PaseoApi;
  return { api, sent, denied, timelineCards, created };
}

test("legacy hq records, providers, profiles, Claude pins, and account pool bindings stay compatible with director", async (t) => {
  assert.deepEqual(allianceProvider("alliance-claude-director/claude-opus-5-5"), {
    harness: "claude",
    role: "director",
    id: "claude-director",
  });
  assert.deepEqual(allianceProvider("alliance-codex-hq/gpt-6.2-sol"), {
    harness: "codex",
    role: "hq",
    id: "codex-hq",
  });
  assert.equal(Role.safeParse("director").success, true);
  assert.equal(Role.safeParse("hq").success, true);
  assert.equal(
    DecisionActor.safeParse({ kind: "ai", role: "director", harness: "claude", model: "claude-opus-5-5" })
      .success,
    true,
  );
  assert.equal(
    DecisionActor.safeParse({ kind: "ai", role: "hq", harness: "claude", model: "claude-opus-5-5" }).success,
    true,
  );
  assert.equal(
    decisionActorLabel({
      decisionActor: { kind: "ai", role: "director", harness: "claude", model: "claude-opus-5-5" },
    }),
    "AI · DIRECTOR · claude · claude-opus-5-5",
  );
  assert.equal(
    decisionActorLabel({
      decisionActor: { kind: "ai", role: "hq", harness: "claude", model: "claude-opus-5-5" },
    }),
    "AI · HQ · claude · claude-opus-5-5",
  );

  // Legacy Claude role pin for "hq" seamlessly applies to "director", and explicit "director" wins.
  assert.equal(
    selectedClaudeAccount(
      { version: 1, accounts: ["20x", "5x"], defaultAccount: "5x", roles: { hq: "20x" }, projects: {} },
      "director",
    ),
    "20x",
  );
  assert.equal(
    selectedClaudeAccount(
      {
        version: 1,
        accounts: ["20x", "5x"],
        defaultAccount: "legacy",
        roles: { hq: "5x", director: "20x" },
        projects: {},
      },
      "director",
    ),
    "20x",
  );

  // Legacy account pool role binding for "hq" seamlessly applies to "director".
  const poolBinding = bindingFor(
    {
      accounts: [],
      pools: [],
      bindings: [{ scope: { kind: "role", role: "hq" }, harness: "claude", accounts: ["20x"], spill: false }],
    },
    "claude",
    undefined,
    "director",
  );
  assert.deepEqual(poolBinding?.accounts, ["20x"]);

  // Legacy manifest containing only claude-hq resolves alliance-claude-director in both runtime.profile and launchPlan.
  const dir = await temporary("alliance-director-compat-");
  const home = join(dir, "home");
  const repo = join(dir, "repo");
  await mkdir(repo, { recursive: true });
  const manifest = await prepareProfiles({ home, isolatedRoot: join(dir, "profiles"), executables });
  assert.ok(manifest.profiles["claude-director"]);
  assert.ok(manifest.profiles["claude-hq"]);

  // Drop claude-director from profiles.json to simulate a pre-v0.3.2 manifest.
  const legacyProfiles = { ...manifest.profiles };
  delete legacyProfiles["claude-director"];
  await writeFile(
    join(home, "profiles.json"),
    `${JSON.stringify({ ...manifest, profiles: legacyProfiles }, null, 2)}\n`,
  );

  const runtime = await new AllianceRuntime(home).ready();
  t.after(() => runtime.close());
  const resolved = await runtime.profile("alliance-claude-director");
  assert.equal(resolved.role, "hq");

  const plan = await launchPlan(home, "claude-director", ["--version"], {}, repo);
  assert.equal(plan.env.ALLIANCE_REPORTS_DIR, join(home, "reports"));
  assert.equal(plan.env.CLAUDE_CONFIG_DIR, legacyProfiles["claude-hq"].home);
});

test("AllianceRuntime.launch enforces global Director singleton and per-repo Lead singleton before persisting", async (t) => {
  const dir = await temporary("alliance-launch-singletons-");
  const home = join(dir, "home");
  const repoA = join(dir, "repo-a");
  const repoB = join(dir, "repo-b");
  await mkdir(repoA, { recursive: true });
  await mkdir(repoB, { recursive: true });
  await prepareProfiles({ home, isolatedRoot: join(dir, "profiles"), executables });
  const runtime = await new AllianceRuntime(home).ready();
  t.after(() => runtime.close());

  const agents: Record<string, any> = {
    "dir-1": { id: "dir-1", provider: "alliance-claude-director", status: "idle", archivedAt: null },
    "lead-a": {
      id: "lead-a",
      provider: "alliance-claude-lead",
      status: "idle",
      cwd: repoA,
      archivedAt: null,
    },
  };
  const { api, created } = fakePaseo(agents);
  const roomA = await runtime.createRoom({ cwd: repoA, title: "Repo A", mission: "m" }, api);
  const roomB = await runtime.createRoom({ cwd: repoB, title: "Repo B", mission: "m" }, api);

  await runtime.bind({
    id: "dir-1",
    workspaceId: roomA.workspaceId,
    parentAgentId: null,
    provider: "alliance-claude-director",
    cwd: repoA,
    title: "Director",
  });
  await runtime.bind({
    id: "lead-a",
    workspaceId: roomA.workspaceId,
    parentAgentId: "dir-1",
    provider: "alliance-claude-lead",
    cwd: repoA,
    title: "Lead A",
  });

  await assert.rejects(
    runtime.launch(
      { roomId: roomB.id, key: "dir-dup", role: "director", harness: "claude", prompt: "Duplicate director" },
      api,
    ),
    /another live Director \(dir-1/,
  );
  await assert.rejects(
    runtime.launch(
      { roomId: roomA.id, key: "hq-dup", role: "hq", harness: "claude", prompt: "Duplicate legacy hq" },
      api,
    ),
    /another live Director \(dir-1/,
  );
  await assert.rejects(
    runtime.launch(
      { roomId: roomA.id, key: "lead-dup", role: "lead", harness: "claude", prompt: "Duplicate lead" },
      api,
    ),
    /another live Lead \(lead-a\)/,
  );
  assert.equal(created.length, 0, "refused launches must not create Paseo sessions");
  assert.equal(runtime.store.byLaunch(roomA.id, "lead-dup"), null, "refused launch leaves no store record");

  // Launching a Lead for repoB succeeds.
  const launched = await runtime.launch(
    { roomId: roomB.id, key: "lead-b", role: "lead", harness: "claude", prompt: "Lead for repo B" },
    api,
  );
  assert.ok(launched.agentId);
  assert.equal(created.length, 1);
});

test("portfolio topology routes cross-room authority, alerts, and quota contacts to global Director, and locks Supervisor tell to Director/HQ only", async (t) => {
  const dir = await temporary("alliance-portfolio-");
  const home = join(dir, "home");
  const repo = join(dir, "repo");
  await mkdir(repo, { recursive: true });
  await prepareProfiles({ home, isolatedRoot: join(dir, "profiles"), executables });
  const runtime = await new AllianceRuntime(home).ready();
  t.after(() => runtime.close());

  let clock = 10_000_000;
  const watcher = new AllianceWatcher(runtime.store, () => clock);

  const agents: Record<string, any> = {
    "dir-1": {
      id: "dir-1",
      provider: "alliance-claude-director",
      status: "idle",
      archivedAt: null,
      pendingPermissions: [{ id: "p-dir", name: "bash", input: { command: "ls" } }],
      activeTurn: null,
    },
    "hq-legacy": {
      id: "hq-legacy",
      provider: "alliance-codex-hq",
      status: "idle",
      archivedAt: "2026-11-01T00:00:00Z",
      pendingPermissions: [],
      activeTurn: null,
    },
    "lead-1": { id: "lead-1", provider: "alliance-codex-lead", status: "idle", archivedAt: null },
    "peer-1": {
      id: "peer-1",
      provider: "alliance-codex-peer",
      status: "running",
      archivedAt: null,
      pendingPermissions: [],
      activeTurn: { turnId: "t-stall", startedAt: new Date(clock).toISOString() },
    },
    "sup-1": { id: "sup-1", provider: "alliance-codex-supervisor", status: "idle", archivedAt: null },
  };
  const { api, sent, denied, timelineCards } = fakePaseo(agents);

  const portfolioRoom = await runtime.createRoom({ cwd: home, title: "Portfolio", mission: "m" }, api);
  const repoRoom = await runtime.createRoom({ cwd: repo, title: "Repo", mission: "m" }, api);

  const save = (m: Partial<MemberRecord> & { id: string; roomId: string; role: MemberRecord["role"] }) =>
    runtime.store.saveMember({
      provider: `alliance-codex-${m.role}`,
      parentId: null,
      assignment: join(dir, `${m.id}.md`),
      cwd: m.roomId === portfolioRoom.id ? home : repo,
      lastOutcome: null,
      resultPath: null,
      decision: "open",
      decisionEvidence: null,
      handbackPhase: "active",
      launchKey: null,
      launchHash: null,
      ...m,
    });

  save({ id: "dir-1", roomId: portfolioRoom.id, role: "director", provider: "alliance-claude-director" });
  save({ id: "lead-1", roomId: repoRoom.id, role: "lead", parentId: "dir-1" });
  save({
    id: "peer-1",
    roomId: repoRoom.id,
    role: "peer",
    parentId: "lead-1",
    lastTurnId: "t-stall",
    turnStartedAt: clock,
    activeTurnStartedAt: clock,
  });
  save({ id: "sup-1", roomId: repoRoom.id, role: "supervisor", parentId: "dir-1" });

  // Global Director can decide and record handback on members in repo rooms.
  authorizeDecision(runtime.store, "peer-1", "dir-1");
  authorizeHandback(runtime.store, "peer-1", "dir-1");
  assert.throws(() => authorizeDecision(runtime.store, "peer-1", "sup-1"), /cannot decide/);

  // Quota contacts for a repo member reach global Director even across rooms.
  assert.ok(quotaContacts(runtime.store, runtime.store.member("lead-1")!).includes("dir-1"));

  // Watcher routes repo room stall alerts to global Director and never auto-denies Director's own permissions.
  watcher.requestedPermission("dir-1", "p-dir");
  clock += Math.max(APPROVAL_TIMEOUT_MS, STALL_TIMEOUT_MS) + 1_000;
  await watcher.sweep(api, api);
  assert.equal(denied.length, 0, "Director permissions are answered by Human, never auto-denied");
  assert.ok(
    timelineCards.some((c) => c.id === "dir-1" && c.item.data.key === "stall:peer-1:t-stall"),
    "Global Director receives repo-room alliance-alert cards",
  );

  // Clear Director's pending permission (Human answered it), then test Supervisor zero-steer enforcement:
  // tell allows Supervisor -> Director (and legacy HQ), refuses Supervisor -> Lead/Peer.
  agents["dir-1"].pendingPermissions = [];
  const okTell = await runtime.tell("dir-1", "Radar ledger report for Director", { actorId: "sup-1" }, api);
  assert.equal(okTell.sent, true);
  assert.equal(sent.at(-1)?.id, "dir-1");

  // Legacy HQ is also accepted as a Supervisor report target.
  agents["hq-legacy"].archivedAt = null;
  save({ id: "hq-legacy", roomId: repoRoom.id, role: "hq", provider: "alliance-codex-hq" });
  const okLegacyTell = await runtime.tell(
    "hq-legacy",
    "Radar ledger report for legacy HQ",
    { actorId: "sup-1" },
    api,
  );
  assert.equal(okLegacyTell.sent, true);
  assert.equal(sent.at(-1)?.id, "hq-legacy");

  await assert.rejects(
    runtime.tell("lead-1", "Stop doing that", { actorId: "sup-1" }, api),
    /Supervisor sup-1 is read-only and may only report to the Director/,
  );
  await assert.rejects(
    runtime.tell("peer-1", "Fix your code", { actorId: "sup-1" }, api),
    /Supervisor sup-1 is read-only and may only report to the Director/,
  );
  // Lead steering its Peer continues working normally.
  const leadTell = await runtime.tell("peer-1", "Adjust test", { actorId: "lead-1" }, api);
  assert.equal(leadTell.sent, true);
  await watcher.stop();
});

test(".alliance-work/reports/ is provisioned owner-only, refuses symlinks, respects read-only stores, and reaches Director runtime", async (t) => {
  const dir = await temporary("alliance-reports-");
  const home = join(dir, "home");
  const repo = join(dir, "repo");
  await mkdir(repo, { recursive: true });

  const manifest = await prepareProfiles({ home, isolatedRoot: join(dir, "profiles"), executables });
  const reports = reportsDirPath(home);
  assert.equal(reports, join(home, "reports"));
  const info = await lstat(reports);
  assert.equal(info.isDirectory(), true);
  assert.equal(info.mode & 0o077, 0, "reports directory is owner-only (0700)");

  // Profile environment carries ALLIANCE_REPORTS_DIR.
  const env = profileEnvironment(manifest.profiles["codex-director"], home, {});
  assert.equal(env.ALLIANCE_REPORTS_DIR, reports);

  // Director room instructions expose the reports directory and high effort floor (with director.md -> hq.md fallback).
  const runtime = await new AllianceRuntime(home).ready();
  t.after(() => runtime.close());
  const { api } = fakePaseo();
  await runtime.createRoom({ cwd: repo, title: "Portfolio", mission: "m" }, api);
  const inst = await runtime.instruction("alliance-codex-director", repo, api);
  assert.match(inst, new RegExp(reports.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.match(inst, /Owner roles \(director and lead\) have a "high" effort floor/);

  // Symlinked reports directory is refused.
  const linkedHome = join(dir, "linked-home");
  const outside = join(dir, "outside");
  await mkdir(linkedHome, { recursive: true });
  await mkdir(outside, { recursive: true });
  await symlink(outside, join(linkedHome, "reports"));
  await assert.rejects(() => ensureReportsDir(linkedHome), /symlink/i);

  // Read-only store must not create reports/ on ready().
  const roHome = join(dir, "ro-home");
  await mkdir(roHome, { recursive: true });
  await writeFile(
    join(roHome, "profiles.json"),
    JSON.stringify({ home: roHome, root: projectRoot, profiles: {} }),
  );
  const seed = new RoomStore(roHome);
  seed.close();
  const db = new DatabaseSync(join(roHome, "rooms.sqlite"));
  setStoreMarker(db, { writeLevel: 2, by: "0.9.0" });
  db.close();
  await rm(join(roHome, "reports"), { recursive: true, force: true });
  const roRuntime = await new AllianceRuntime(roHome).ready();
  t.after(() => roRuntime.close());
  assert.equal(existsSync(join(roHome, "reports")), false, "read-only store never mutates disk");
});

test("director naming, effort floor, model choice, and lessons cap match owner-coordinator invariants", async () => {
  assert.equal(agentTitle("Portfolio", "director", "Sync repos"), "[director] [Portfolio] Sync repos");
  assert.equal(agentTitle("Shared", "peer", "[director] [App] Task"), "[peer] [App] Task");
  assert.notEqual(namingInstruction("director"), "");
  assert.equal(isBelowEffortFloor("director", "medium"), true);
  assert.equal(isBelowEffortFloor("director", "high"), false);

  const chosen = chooseModel("director", "claude", [
    {
      provider: "claude",
      id: "claude-sonnet-5-5",
      label: "Sonnet",
      isDefault: true,
      thinkingOptions: [
        { id: "medium", label: "Medium", isDefault: true },
        { id: "high", label: "High" },
      ],
    },
  ]);
  assert.equal(chosen.thinkingOptionId, "high");

  const repo = await temporary("alliance-director-lessons-");
  await mkdir(join(repo, ".alliance"), { recursive: true });
  await writeFile(
    join(repo, ".alliance/lessons.md"),
    Array.from({ length: 20 }, (_, i) => `## 2026-12-01 trap ${i}\n${"word ".repeat(30)}`).join("\n"),
  );
  const text = await lessonsContext(repo, "director");
  assert.match(text, new RegExp(`at most ${DIRECTOR_LESSONS_WORDS} words`));

  // Verify Member schema accepts director role cleanly.
  assert.equal(Member.shape.role.safeParse("director").success, true);
  assert.equal(Member.shape.role.safeParse("hq").success, true);
});

test("Poke MCP caller contract wraps Director/HQ tells, refuses non-Director targets, validates parsePokeReply(), and exposes CLI flags", async (t) => {
  const dir = await temporary("alliance-poke-contract-");
  const home = join(dir, "home");
  const repo = join(dir, "repo");
  await mkdir(repo, { recursive: true });
  await prepareProfiles({ home, isolatedRoot: join(dir, "profiles"), executables });
  const runtime = await new AllianceRuntime(home).ready();
  t.after(() => runtime.close());

  const agents: Record<string, any> = {
    "dir-1": { id: "dir-1", status: "idle", archivedAt: null, pendingPermissions: [] },
    "hq-1": { id: "hq-1", status: "idle", archivedAt: null, pendingPermissions: [] },
    "lead-1": { id: "lead-1", status: "idle", archivedAt: null, pendingPermissions: [] },
    "peer-1": { id: "peer-1", status: "idle", archivedAt: null, pendingPermissions: [] },
  };
  const { api, sent } = fakePaseo(agents);
  const room = await runtime.createRoom({ cwd: repo, title: "Poke Repo", mission: "m" }, api);

  const seed = (id: string, role: MemberRecord["role"], parentId: string | null = null) =>
    runtime.store.saveMember({
      id,
      roomId: room.id,
      role,
      provider: `alliance-codex-${role}`,
      parentId,
      assignment: join(dir, `${id}.md`),
      cwd: repo,
      lastOutcome: null,
      resultPath: null,
      decision: "open",
      decisionEvidence: null,
      handbackPhase: "active",
      launchKey: null,
      launchHash: null,
    });

  seed("dir-1", "director");
  seed("hq-1", "hq");
  seed("lead-1", "lead", "dir-1");
  seed("peer-1", "peer", "lead-1");

  // 1. Poke caller wraps prompt for Director & legacy HQ
  const dirRes = await runtime.tell("dir-1", "status check", { caller: "poke" }, api);
  assert.equal(dirRes.sent, true);
  assert.match(sent.at(-1)?.text ?? "", /\[Caller: poke — Paseo MCP Gateway\]/);
  assert.match(sent.at(-1)?.text ?? "", /"human_tradeoff_required": false/);
  assert.match(sent.at(-1)?.text ?? "", /\nstatus check$/);

  const hqRes = await runtime.tell("hq-1", "legacy status check", { caller: "POKE" }, api);
  assert.equal(hqRes.sent, true);
  assert.match(sent.at(-1)?.text ?? "", /\[Caller: poke — Paseo MCP Gateway\]/);

  // 2. Poke caller refuses non-Director/HQ targets (lead & peer)
  await assert.rejects(
    runtime.tell("lead-1", "status check", { caller: "poke" }, api),
    /Caller "poke" may only message the singleton Director\/HQ, not lead lead-1/,
  );
  await assert.rejects(
    runtime.tell("peer-1", "status check", { caller: "poke" }, api),
    /Caller "poke" may only message the singleton Director\/HQ, not peer peer-1/,
  );

  // Non-poke callers continue targeting leads normally without Poke wrapper
  await runtime.tell("lead-1", "normal message", { caller: "cli" }, api);
  assert.equal(sent.at(-1)?.text, "normal message");

  // 3. parsePokeReply() validation matrix
  const okNoTradeoff = parsePokeReply(
    '{"status": "In Progress", "p0_repo": "alliance-work", "active_lead": "lead-1", "human_tradeoff_required": false}',
  );
  assert.equal(okNoTradeoff.ok, true);
  assert.equal(okNoTradeoff.block?.status, "In Progress");
  assert.equal(okNoTradeoff.question, null);

  const okFencedTradeoff = parsePokeReply(
    [
      "```json",
      '{"status": "Blocked", "p0_repo": "alliance-work", "active_lead": "lead-1", "human_tradeoff_required": true}',
      "```",
      "Should we ship v0.4.0 without optional Devin checks?",
    ].join("\n"),
  );
  assert.equal(okFencedTradeoff.ok, true);
  assert.equal(okFencedTradeoff.block?.human_tradeoff_required, true);
  assert.equal(okFencedTradeoff.question, "Should we ship v0.4.0 without optional Devin checks?");

  const missingJson = parsePokeReply("Everything is fine, no JSON here.");
  assert.equal(missingJson.ok, false);
  assert.match(missingJson.error ?? "", /Missing Poke JSON/);

  const malformedJson = parsePokeReply('```json\n{"status": "Done", bad}\n```');
  assert.equal(malformedJson.ok, false);
  assert.match(malformedJson.error ?? "", /Malformed Poke JSON/);

  const missingQuestion = parsePokeReply(
    '{"status": "Blocked", "p0_repo": "alliance-work", "active_lead": "lead-1", "human_tradeoff_required": true}',
  );
  assert.equal(missingQuestion.ok, false);
  assert.match(missingQuestion.error ?? "", /exactly one short question/);

  const multiParagraphChatter = parsePokeReply(
    [
      '{"status": "Blocked", "p0_repo": "alliance-work", "active_lead": "lead-1", "human_tradeoff_required": true}',
      "First line of verbose explanation.",
      "Second paragraph of chatter.",
    ].join("\n"),
  );
  assert.equal(multiParagraphChatter.ok, false);

  const tooLongQuestion = parsePokeReply(
    `{"status": "Blocked", "p0_repo": "alliance-work", "active_lead": "lead-1", "human_tradeoff_required": true}\n${"q".repeat(301)}`,
  );
  assert.equal(tooLongQuestion.ok, false);

  // 4. recoveryContext() & rooms.list expose active P0/milestone obligations only (exclude backlog)
  await runtime.obligations.add(
    {
      key: "p0-item",
      roomId: room.id,
      ownerId: "dir-1",
      assignment: join(dir, "dir-1.md"),
      authority: "Director",
      nextAction: "Check release",
      closeWhen: "Verified",
      scope: "p0",
      priority: "p0",
    },
    api,
  );
  await runtime.obligations.add(
    {
      key: "backlog-item",
      roomId: room.id,
      ownerId: "dir-1",
      assignment: join(dir, "dir-1.md"),
      authority: "Director",
      nextAction: "Later",
      closeWhen: "Done later",
      scope: "backlog",
      priority: "p2",
    },
    api,
  );
  const recovery = await runtime.recoveryContext("dir-1");
  assert.match(recovery, /Active P0\/milestone obligations: p0-item\[p0\]/);
  assert.doesNotMatch(recovery, /backlog-item/);

  const listed = await runtime.list(api, { readOnly: true });
  assert.deepEqual(
    listed.obligations.map((o) => o.key),
    ["p0-item"],
  );

  // 5. CLI help advertises --caller, --override-radar, and obligations scope/milestone flags
  const cliPath = join(projectRoot, "scripts", "cli.mjs");
  const [{ stdout: tellHelp }, { stdout: acceptHelp }, { stdout: obsHelp }] = await Promise.all([
    exec(process.execPath, [cliPath, "tell", "--help"]),
    exec(process.execPath, [cliPath, "accept", "--help"]),
    exec(process.execPath, [cliPath, "obligations", "--help"]),
  ]);
  assert.match(tellHelp, /--caller NAME/);
  assert.match(acceptHelp, /--override-radar/);
  assert.match(obsHelp, /--scope p0\|milestone\|backlog/);
  assert.match(obsHelp, /obligations milestone/);
  assert.match(obsHelp, /--include-dormant/);
  assert.match(obsHelp, /--all/);
});
