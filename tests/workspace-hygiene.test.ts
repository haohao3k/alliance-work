import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type TestContext, test } from "node:test";
import type { PaseoApi } from "@getpaseo/client";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import contribute from "../index.server";
import { prepareProfiles } from "../scripts/profiles.mjs";
import {
  type GateMember,
  type GateRuntime,
  memberCreationRefusal,
  scratchCwdRefusal,
} from "../server/role-gate";
import { AllianceRuntime } from "../server/runtime";
import { setStoreMarker } from "../server/store-compat.mjs";
import { archiveEmptyEphemeralWorkspace, isEphemeralWorkspace } from "../server/workspace-hygiene";
import { paseoToolPolicy, rolePaseoTools } from "../shared/role-tools.mjs";
import { temporary } from "./temp";

const executables = { codex: "/usr/bin/false", claude: "/usr/bin/false", pi: "/usr/bin/false" };

type MockWorkspace = {
  id: string;
  title?: string | null;
  projectDisplayName?: string;
  workspaceKind?: string;
  isolation?: string;
  workspaceDirectory?: string;
  archivingAt?: string | null;
  gitRuntime?: { isPaseoOwnedWorktree?: boolean } | null;
};

type MockAgent = {
  id: string;
  provider?: string;
  cwd?: string;
  workspaceId?: string | null;
  status?: string;
  archivedAt?: string | null;
  pendingPermissions?: unknown[];
};

function makeMockPaseo(options: {
  workspaces: Record<string, MockWorkspace>;
  agents: Record<string, MockAgent>;
  omitRefreshDetails?: boolean;
  failArchive?: boolean;
  omitArchiveApi?: boolean;
}) {
  const archivedWorkspaces: string[] = [];
  const workspacesOpened: string[] = [];
  const api = {
    agents: {
      list: async () => ({
        entries: Object.values(options.agents).map((agent) => ({ agent })),
      }),
      ref: (id: string) => ({
        refresh: async () => (options.agents[id] ? { agent: options.agents[id] } : null),
        timeline: { refetch: async () => ({ entries: [], hasOlder: false }) },
      }),
    },
    workspaces: {
      list: async () => ({
        entries: Object.values(options.workspaces),
        pageInfo: { nextCursor: null },
      }),
      open: async (cwd: string) => {
        workspacesOpened.push(cwd);
        const id = `ws-open-${workspacesOpened.length}`;
        const ws: MockWorkspace = {
          id,
          title: null,
          projectDisplayName: "opened",
          workspaceKind: "directory",
          workspaceDirectory: cwd,
        };
        options.workspaces[id] = ws;
        return {
          id,
          refresh: async () => ws,
          setTitle: async () => ({ title: ws.title ?? null }),
        };
      },
      ref: (id: string) => ({
        id,
        refresh: async () => {
          const ws = options.workspaces[id];
          if (!ws) return null;
          return options.omitRefreshDetails
            ? { id: ws.id, title: ws.title ?? "Room", projectDisplayName: ws.projectDisplayName ?? "demo" }
            : ws;
        },
        setTitle: async () => ({ title: options.workspaces[id]?.title ?? null }),
        agents: { create: async () => {} },
      }),
      ...(options.omitArchiveApi
        ? {}
        : {
            archive: async (workspaceId: string) => {
              if (options.failArchive) throw new Error("daemon archive failure");
              archivedWorkspaces.push(workspaceId);
              if (options.workspaces[workspaceId]) {
                options.workspaces[workspaceId].archivingAt = new Date().toISOString();
              }
              return { requestId: "req", workspaceId, archivedAt: new Date().toISOString(), error: null };
            },
          }),
    },
    providers: {
      listModels: async () => ({
        models: [
          {
            id: "gpt-6.1-sol",
            label: "GPT-6.1 Sol",
            isDefault: true,
            thinkingOptions: [{ id: "high" }],
          },
        ],
      }),
    },
  } as unknown as PaseoApi;
  return { api, archivedWorkspaces, workspacesOpened };
}

async function makeRuntime(t: TestContext) {
  const dir = await temporary("alliance-ws-hygiene-");
  const home = join(dir, "home");
  const isolatedRoot = join(dir, "profiles");
  await prepareProfiles({ home, isolatedRoot, executables });
  const runtime = await new AllianceRuntime(home).ready();
  t.after(() => runtime.close());
  return { dir, home, runtime };
}

function seedRoomAndMember(
  runtime: AllianceRuntime,
  room: { id: string; cwd: string; workspaceId: string },
  member: {
    id: string;
    role: "director" | "lead" | "peer" | "lens" | "supervisor";
    cwd: string;
    workspaceId?: string | null;
    parentId?: string | null;
    archivedAt?: string;
  },
) {
  if (!runtime.store.rooms().some((existing) => existing.id === room.id)) {
    runtime.store.addRoom({
      id: room.id,
      title: "Project",
      cwd: room.cwd,
      workspaceId: room.workspaceId,
      mission: "Deliver cleanly",
      artifacts: join(runtime.home, "rooms", room.id),
      createdAt: new Date(0).toISOString(),
    });
  }
  runtime.store.saveMember({
    id: member.id,
    roomId: room.id,
    role: member.role,
    provider: `alliance-codex-${member.role}`,
    parentId: member.parentId ?? null,
    assignment: join(runtime.home, "rooms", room.id, "assignments", `${member.id}.md`),
    cwd: member.cwd,
    workspaceId: member.workspaceId ?? null,
    lastOutcome: "completed",
    resultPath: null,
    decision: "open",
    decisionEvidence: null,
    handbackPhase: member.archivedAt ? "archived" : "active",
    archivedAt: member.archivedAt,
    launchKey: null,
    launchHash: null,
  });
}

test("auto-archives empty worktree and /var/tmp scratch workspaces when their last agent archives, and stays idempotent on failures", async (t) => {
  const { runtime } = await makeRuntime(t);
  const projectCwd = "/Users/demo/src/myrepo";
  const worktreeCwd = join(homedir(), ".paseo", "worktrees", "myrepo", "feat-hygiene");
  const scratchCwd = "/var/tmp/alliance-501/deadbeef0000/room-1/peer-scratch";

  const workspaces: Record<string, MockWorkspace> = {
    "ws-main": {
      id: "ws-main",
      workspaceKind: "local_checkout",
      isolation: "local",
      workspaceDirectory: projectCwd,
    },
    "ws-wt": {
      id: "ws-wt",
      workspaceKind: "worktree",
      isolation: "worktree",
      workspaceDirectory: worktreeCwd,
      gitRuntime: { isPaseoOwnedWorktree: true },
    },
    "ws-wt-list-only": {
      id: "ws-wt-list-only",
      isolation: "worktree",
      workspaceDirectory: "/Users/demo/worktree-custom",
    },
    "ws-scratch": {
      id: "ws-scratch",
      workspaceKind: "directory",
      isolation: "local",
      workspaceDirectory: scratchCwd,
    },
  };
  const agents: Record<string, MockAgent> = {
    "peer-wt": { id: "peer-wt", workspaceId: "ws-wt", cwd: worktreeCwd, status: "idle", archivedAt: null },
    "peer-wt-2": {
      id: "peer-wt-2",
      workspaceId: "ws-wt-list-only",
      cwd: "/Users/demo/worktree-custom",
      status: "idle",
      archivedAt: null,
    },
    "peer-scratch": {
      id: "peer-scratch",
      workspaceId: "ws-scratch",
      cwd: scratchCwd,
      status: "idle",
      archivedAt: null,
    },
  };
  seedRoomAndMember(
    runtime,
    { id: "r-main", cwd: projectCwd, workspaceId: "ws-main" },
    { id: "peer-wt", role: "peer", cwd: worktreeCwd, workspaceId: "ws-wt" },
  );
  seedRoomAndMember(
    runtime,
    { id: "r-main", cwd: projectCwd, workspaceId: "ws-main" },
    { id: "peer-wt-2", role: "peer", cwd: "/Users/demo/worktree-custom", workspaceId: "ws-wt-list-only" },
  );
  seedRoomAndMember(
    runtime,
    { id: "r-scratch", cwd: scratchCwd, workspaceId: "ws-scratch" },
    { id: "peer-scratch", role: "peer", cwd: scratchCwd, workspaceId: "ws-scratch" },
  );

  // 1) Empty worktree workspace auto-archives when its last agent archives.
  const first = makeMockPaseo({ workspaces, agents });
  agents["peer-wt"].archivedAt = new Date().toISOString();
  await runtime.archived("peer-wt", { workspaceId: "ws-wt", cwd: worktreeCwd, paseo: first.api });
  assert.deepEqual(first.archivedWorkspaces, ["ws-wt"]);

  // Idempotent: re-running after workspace is already marked archiving does not re-archive.
  await runtime.archived("peer-wt", { workspaceId: "ws-wt", cwd: worktreeCwd, paseo: first.api });
  assert.deepEqual(first.archivedWorkspaces, ["ws-wt"]);

  // 2) Falls back to workspaces.list() when ref().refresh() omits workspaceKind/isolation/directory.
  const listFallback = makeMockPaseo({ workspaces, agents, omitRefreshDetails: true });
  agents["peer-wt-2"].archivedAt = new Date().toISOString();
  await runtime.archived("peer-wt-2", { workspaceId: "ws-wt-list-only", paseo: listFallback.api });
  assert.deepEqual(listFallback.archivedWorkspaces, ["ws-wt-list-only"]);

  // 3) Empty /var/tmp scratch workspace auto-archives when its last agent archives.
  agents["peer-scratch"].archivedAt = new Date().toISOString();
  await runtime.archived("peer-scratch", { workspaceId: "ws-scratch", cwd: scratchCwd, paseo: first.api });
  assert.deepEqual(first.archivedWorkspaces, ["ws-wt", "ws-scratch"]);

  // 4) Disposition close does NOT archive while agent is still unarchived, and DOES archive once archived.
  const wtDispCwd = join(homedir(), ".paseo", "worktrees", "myrepo", "feat-disp");
  workspaces["ws-disp"] = { id: "ws-disp", workspaceKind: "worktree", workspaceDirectory: wtDispCwd };
  agents["peer-disp"] = {
    id: "peer-disp",
    workspaceId: "ws-disp",
    cwd: wtDispCwd,
    status: "idle",
    archivedAt: null,
  };
  seedRoomAndMember(
    runtime,
    { id: "r-main", cwd: projectCwd, workspaceId: "ws-main" },
    { id: "peer-disp", role: "peer", cwd: wtDispCwd, workspaceId: "ws-disp" },
  );
  const dispMock = makeMockPaseo({ workspaces, agents });
  await runtime.disposition("peer-disp", "closed", "none", "superseded", undefined, null, dispMock.api);
  assert.deepEqual(
    dispMock.archivedWorkspaces,
    [],
    "must not archive workspace while disposed agent is still live",
  );

  // If member is already archived in both store and Paseo before close, disposition cleans up empty ephemeral workspace.
  const wtDisp2Cwd = join(homedir(), ".paseo", "worktrees", "myrepo", "feat-disp-2");
  workspaces["ws-disp-2"] = { id: "ws-disp-2", workspaceKind: "worktree", workspaceDirectory: wtDisp2Cwd };
  agents["peer-disp-2"] = {
    id: "peer-disp-2",
    workspaceId: "ws-disp-2",
    cwd: wtDisp2Cwd,
    status: "idle",
    archivedAt: new Date().toISOString(),
  };
  seedRoomAndMember(
    runtime,
    { id: "r-main", cwd: projectCwd, workspaceId: "ws-main" },
    {
      id: "peer-disp-2",
      role: "peer",
      cwd: wtDisp2Cwd,
      workspaceId: "ws-disp-2",
      archivedAt: new Date().toISOString(),
    },
  );
  await runtime.disposition(
    "peer-disp-2",
    "closed",
    "none",
    "already archived before closeout",
    undefined,
    null,
    dispMock.api,
  );
  assert.deepEqual(dispMock.archivedWorkspaces, ["ws-disp-2"]);

  // 5) Best-effort: failing or unsupported archive API never breaks agent archival.
  const wtFailCwd = join(homedir(), ".paseo", "worktrees", "myrepo", "feat-fail");
  workspaces["ws-fail"] = { id: "ws-fail", workspaceKind: "worktree", workspaceDirectory: wtFailCwd };
  agents["peer-fail"] = {
    id: "peer-fail",
    workspaceId: "ws-fail",
    cwd: wtFailCwd,
    status: "idle",
    archivedAt: new Date().toISOString(),
  };
  seedRoomAndMember(
    runtime,
    { id: "r-main", cwd: projectCwd, workspaceId: "ws-main" },
    { id: "peer-fail", role: "peer", cwd: wtFailCwd, workspaceId: "ws-fail" },
  );
  const failing = makeMockPaseo({ workspaces, agents, failArchive: true });
  await runtime.archived("peer-fail", { workspaceId: "ws-fail", cwd: wtFailCwd, paseo: failing.api });
  assert.ok(
    runtime.store.member("peer-fail")?.archivedAt,
    "store archival succeeds even if Paseo archive fails",
  );

  const unsupported = makeMockPaseo({ workspaces, agents, omitArchiveApi: true });
  await runtime.archived("peer-fail", { workspaceId: "ws-fail", cwd: wtFailCwd, paseo: unsupported.api });
});

test("does NOT auto-archive while another unarchived agent remains in store OR live Paseo agents", async (t) => {
  const { runtime } = await makeRuntime(t);
  const projectCwd = "/Users/demo/src/myrepo";
  const wtCwd = join(homedir(), ".paseo", "worktrees", "myrepo", "shared-wt");
  const workspaces: Record<string, MockWorkspace> = {
    "ws-shared": { id: "ws-shared", workspaceKind: "worktree", workspaceDirectory: wtCwd },
  };
  const agents: Record<string, MockAgent> = {
    "peer-1": { id: "peer-1", workspaceId: "ws-shared", cwd: wtCwd, status: "idle", archivedAt: null },
    "peer-2": { id: "peer-2", workspaceId: "ws-shared", cwd: wtCwd, status: "running", archivedAt: null },
    "native-human": {
      id: "native-human",
      provider: "claude",
      workspaceId: "ws-shared",
      cwd: wtCwd,
      status: "error",
      archivedAt: null,
    },
  };
  seedRoomAndMember(
    runtime,
    { id: "r-main", cwd: projectCwd, workspaceId: "ws-main" },
    { id: "peer-1", role: "peer", cwd: wtCwd, workspaceId: "ws-shared" },
  );
  seedRoomAndMember(
    runtime,
    { id: "r-main", cwd: projectCwd, workspaceId: "ws-main" },
    { id: "peer-2", role: "peer", cwd: wtCwd, workspaceId: "ws-shared" },
  );
  const { api, archivedWorkspaces } = makeMockPaseo({ workspaces, agents });

  // Archiving peer-1: peer-2 (store + live) and native-human (live) are still unarchived.
  agents["peer-1"].archivedAt = new Date().toISOString();
  await runtime.archived("peer-1", { workspaceId: "ws-shared", cwd: wtCwd, paseo: api });
  assert.deepEqual(archivedWorkspaces, []);

  // Archiving peer-2: native-human (live non-Alliance agent in error state) is STILL unarchived in Paseo!
  agents["peer-2"].archivedAt = new Date().toISOString();
  await runtime.archived("peer-2", { workspaceId: "ws-shared", cwd: wtCwd, paseo: api });
  assert.deepEqual(archivedWorkspaces, [], "unarchived live Paseo agent must block workspace archival");

  // Now archive native-human in Paseo, but test the opposite: a store member still unarchived blocks archival too.
  agents["native-human"].archivedAt = new Date().toISOString();
  seedRoomAndMember(
    runtime,
    { id: "r-main", cwd: projectCwd, workspaceId: "ws-main" },
    { id: "peer-3-store-only", role: "peer", cwd: wtCwd, workspaceId: "ws-shared" },
  );
  await runtime.archived("peer-2", { workspaceId: "ws-shared", cwd: wtCwd, paseo: api });
  assert.deepEqual(archivedWorkspaces, [], "unarchived store member must block workspace archival");

  // Once the final member archives and zero live agents remain, the worktree workspace auto-archives.
  await runtime.archived("peer-3-store-only", { workspaceId: "ws-shared", cwd: wtCwd, paseo: api });
  assert.deepEqual(archivedWorkspaces, ["ws-shared"]);
});

test("CRITICAL SAFETY: never auto-archives persistent local projects, respects store.readOnly, and keeps archive_workspace denied to LLM roles", async (t) => {
  const { home, runtime } = await makeRuntime(t);
  const persistentTargets = [
    { id: "ws-repo", cwd: "/Users/demo/src/myrepo", kind: "local_checkout" },
    { id: "ws-hq", cwd: "/Users/demo/alliance-workspace", kind: "directory" },
    { id: "ws-home", cwd: home, kind: "directory" },
  ];
  const workspaces: Record<string, MockWorkspace> = {};
  const agents: Record<string, MockAgent> = {};
  for (const target of persistentTargets) {
    workspaces[target.id] = {
      id: target.id,
      workspaceKind: target.kind,
      isolation: "local",
      workspaceDirectory: target.cwd,
    };
    const agentId = `agent-${target.id}`;
    agents[agentId] = {
      id: agentId,
      workspaceId: target.id,
      cwd: target.cwd,
      status: "idle",
      archivedAt: new Date().toISOString(),
    };
    seedRoomAndMember(
      runtime,
      { id: `room-${target.id}`, cwd: target.cwd, workspaceId: target.id },
      { id: agentId, role: "lead", cwd: target.cwd, workspaceId: target.id },
    );
  }
  const { api, archivedWorkspaces } = makeMockPaseo({ workspaces, agents });
  for (const target of persistentTargets) {
    await runtime.archived(`agent-${target.id}`, {
      workspaceId: target.id,
      cwd: target.cwd,
      paseo: api,
    });
  }
  assert.deepEqual(archivedWorkspaces, [], "persistent local project workspaces must NEVER auto-archive");

  // store.readOnly: raise write_level on a separate runtime and confirm zero mutation to store OR Paseo.
  const roDir = await temporary("alliance-ws-readonly-");
  const roHome = join(roDir, "home");
  await prepareProfiles({ home: roHome, isolatedRoot: join(roDir, "profiles"), executables });
  const seedRuntime = await new AllianceRuntime(roHome).ready();
  const wtCwd = join(homedir(), ".paseo", "worktrees", "myrepo", "ro-wt");
  seedRoomAndMember(
    seedRuntime,
    { id: "r-ro", cwd: "/Users/demo/src/myrepo", workspaceId: "ws-ro-main" },
    { id: "peer-ro", role: "peer", cwd: wtCwd, workspaceId: "ws-ro-wt" },
  );
  await seedRuntime.close();

  const db = new DatabaseSync(join(roHome, "rooms.sqlite"));
  setStoreMarker(db, { writeLevel: 99, readLevel: 1, by: "9.9.9" });
  db.close();

  const roRuntime = await new AllianceRuntime(roHome).ready();
  t.after(() => roRuntime.close());
  assert.ok(roRuntime.store.readOnly, "store must open read-only when write_level > supported");
  const roMock = makeMockPaseo({
    workspaces: { "ws-ro-wt": { id: "ws-ro-wt", workspaceKind: "worktree", workspaceDirectory: wtCwd } },
    agents: {
      "peer-ro": { id: "peer-ro", workspaceId: "ws-ro-wt", cwd: wtCwd, archivedAt: new Date().toISOString() },
    },
  });
  await roRuntime.archived("peer-ro", { workspaceId: "ws-ro-wt", cwd: wtCwd, paseo: roMock.api });
  assert.deepEqual(roMock.archivedWorkspaces, [], "read-only store must never archive Paseo workspaces");
  assert.equal(
    roRuntime.store.member("peer-ro")?.archivedAt,
    undefined,
    "read-only store must not mutate members",
  );

  // archive_workspace remains denied to every LLM role in shared/role-tools.mjs.
  for (const role of Object.keys(rolePaseoTools) as Array<keyof typeof rolePaseoTools>) {
    assert.equal(
      (rolePaseoTools[role] as readonly string[]).includes("archive_workspace"),
      false,
      `${role} must not allow archive_workspace`,
    );
    const policy = paseoToolPolicy(role);
    if (policy.enabled) {
      assert.equal(
        policy.disabledTools?.includes("archive_workspace"),
        true,
        `${role} Paseo tool policy must explicitly deny archive_workspace`,
      );
    }
  }
});

test("refuses spawning child agents in /tmp, /var/tmp, os.tmpdir(), or $ALLIANCE_SCRATCH from persistent projects; allows temp parents and Paseo worktrees", async (t) => {
  const dir = await temporary("alliance-scratch-gate-");
  const home = join(dir, "home");
  const tempPaseoHome = join(dir, "paseo");
  await mkdir(home, { recursive: true });
  await writeFile(join(home, "installation.json"), JSON.stringify({ home, paseoHome: tempPaseoHome }));

  const persistentRepo = "/Users/demo/src/myrepo";
  const tempParentRepo = join(dir, "temp-project");
  await mkdir(tempParentRepo, { recursive: true });

  const liveAgents: Record<
    string,
    { id: string; provider: string; cwd: string; status: string; archivedAt: null }
  > = {
    "dir-persist": {
      id: "dir-persist",
      provider: "alliance-claude-director",
      cwd: "/Users/demo/alliance-workspace",
      status: "idle",
      archivedAt: null,
    },
    "lead-persist": {
      id: "lead-persist",
      provider: "alliance-claude-lead",
      cwd: persistentRepo,
      status: "idle",
      archivedAt: null,
    },
    "lead-temp": {
      id: "lead-temp",
      provider: "alliance-claude-lead",
      cwd: tempParentRepo,
      status: "idle",
      archivedAt: null,
    },
  };
  const paseo = {
    agents: {
      list: async () => ({ entries: Object.values(liveAgents).map((agent) => ({ agent })) }),
      ref: (id: string) => ({
        refresh: async () => (liveAgents[id] ? { agent: liveAgents[id] } : null),
      }),
    },
  } as unknown as PaseoApi;

  const storedMembers: GateMember[] = [
    { id: "dir-persist", role: "director", roomId: "r-hq", cwd: "/Users/demo/alliance-workspace" },
    { id: "lead-persist", role: "lead", roomId: "r-persist", cwd: persistentRepo },
    { id: "lead-temp", role: "lead", roomId: "r-temp", cwd: tempParentRepo },
  ];
  const rooms = [
    { id: "r-hq", cwd: "/Users/demo/alliance-workspace" },
    { id: "r-persist", cwd: persistentRepo },
    { id: "r-temp", cwd: tempParentRepo },
  ];
  const gate: GateRuntime = {
    home,
    peekRoom: async (cwd) => rooms.find((r) => r.cwd === cwd) ?? null,
    store: {
      members: () => storedMembers,
      room: (id) => {
        const found = rooms.find((r) => r.id === id);
        if (!found) throw new Error(`Unknown room ${id}`);
        return found;
      },
      rooms: () => rooms,
    },
  };

  // 1) Persistent parent refused when targeting raw /tmp, /var/tmp, /private/var/tmp, os.tmpdir(), or $ALLIANCE_SCRATCH.
  const customScratch = "/data/custom-scratch-dir";
  const badCwds = [
    "/tmp/junk-child",
    "/var/tmp/junk-child",
    "/private/var/tmp/junk-child",
    "/var/tmp/alliance-501/abc123def456/r-persist/peer-1",
    join(tmpdir(), "junk-os-tmp"),
    customScratch,
  ];
  for (const role of ["lead", "peer", "lens", "supervisor"] as const) {
    for (const badCwd of badCwds) {
      const refusal = await memberCreationRefusal(
        {
          agentId: `new-${role}`,
          reason: "create",
          provider: `alliance-codex-${role}`,
          cwd: badCwd,
          labels: { "paseo.parent-agent-id": role === "lead" ? "dir-persist" : "lead-persist" },
          env: { ALLIANCE_SCRATCH: customScratch },
        },
        paseo,
        async () => gate,
      );
      assert.ok(refusal, `expected refusal for ${role} in ${badCwd}`);
      assert.match(refusal, /create_workspace/i);
      assert.match(refusal, /isolation:\s*"worktree"/i);
      assert.match(refusal, /\$ALLIANCE_SCRATCH/);
    }
  }

  // 2) Real Paseo worktrees under ~/.paseo/worktrees, ~/.paseo-alliance-work/worktrees, AND <paseoHome>/worktrees (even in tmp) are ALLOWED.
  for (const worktreeCwd of [
    join(homedir(), ".paseo", "worktrees", "myrepo", "feat-1"),
    join(homedir(), ".paseo-alliance-work", "worktrees", "myrepo", "feat-2"),
    join(tempPaseoHome, "worktrees", "myrepo", "feat-3"),
  ]) {
    assert.equal(
      await memberCreationRefusal(
        {
          agentId: "peer-wt",
          reason: "create",
          provider: "alliance-codex-peer",
          cwd: worktreeCwd,
          labels: { "paseo.parent-agent-id": "lead-persist" },
        },
        paseo,
        async () => gate,
      ),
      null,
      `real Paseo worktree ${worktreeCwd} must be allowed`,
    );
  }

  // 3) Parent living in a temp test directory is NOT false-positive refused when spawning into a temp dir.
  assert.equal(
    await memberCreationRefusal(
      {
        agentId: "peer-temp",
        reason: "create",
        provider: "alliance-codex-peer",
        cwd: join(dir, "temp-project-child"),
        labels: { "paseo.parent-agent-id": "lead-temp" },
      },
      paseo,
      async () => gate,
    ),
    null,
    "temp parent must not trigger false-positive scratch cwd refusal",
  );

  // 4) AllianceRuntime.launch enforces scratchCwdRefusal when a persistent room exists.
  const { runtime } = await makeRuntime(t);
  const scratchRoomCwd = "/var/tmp/alliance-launch-scratch";
  seedRoomAndMember(
    runtime,
    { id: "r-real", cwd: persistentRepo, workspaceId: "ws-real" },
    { id: "dir-real", role: "director", cwd: persistentRepo, workspaceId: "ws-real" },
  );
  runtime.store.addRoom({
    id: "r-junk",
    title: "Junk",
    cwd: scratchRoomCwd,
    workspaceId: "ws-junk",
    mission: "",
    artifacts: join(runtime.home, "rooms", "r-junk"),
    createdAt: new Date(0).toISOString(),
  });
  const launchMock = makeMockPaseo({
    workspaces: {
      "ws-real": { id: "ws-real", workspaceKind: "local_checkout", workspaceDirectory: persistentRepo },
      "ws-junk": { id: "ws-junk", workspaceKind: "directory", workspaceDirectory: scratchRoomCwd },
    },
    agents: {
      "dir-real": {
        id: "dir-real",
        provider: "alliance-codex-director",
        cwd: persistentRepo,
        workspaceId: "ws-real",
        status: "idle",
        archivedAt: null,
      },
    },
  });
  await assert.rejects(
    runtime.launch(
      { roomId: "r-junk", key: "k-scratch", role: "peer", harness: "codex", prompt: "do work" },
      launchMock.api,
    ),
    /create_workspace.*worktree/i,
  );
  assert.equal(
    await scratchCwdRefusal(
      { provider: "alliance-codex-director", cwd: "/var/tmp/ok-dir" },
      launchMock.api,
      runtime,
    ),
    null,
    "root Director role is not blocked by non-root scratch cwd guard",
  );
});

test("index.server.ts hooks: agent.create.before blocks scratch cwd before ensureRoom and agent.archive.after auto-archives empty worktree", async (t) => {
  const dir = await temporary("alliance-hooks-hygiene-");
  const home = join(dir, "home");
  await prepareProfiles({ home, isolatedRoot: join(dir, "profiles"), executables });

  const projectCwd = "/Users/demo/src/myrepo";
  const worktreeCwd = join(homedir(), ".paseo", "worktrees", "myrepo", "hook-wt");
  const workspaces: Record<string, MockWorkspace> = {
    "ws-main": { id: "ws-main", workspaceKind: "local_checkout", workspaceDirectory: projectCwd },
    "ws-wt": { id: "ws-wt", workspaceKind: "worktree", workspaceDirectory: worktreeCwd },
  };
  const agents: Record<string, MockAgent> = {
    "lead-1": {
      id: "lead-1",
      provider: "alliance-codex-lead",
      cwd: projectCwd,
      workspaceId: "ws-main",
      status: "idle",
      archivedAt: null,
    },
    "peer-wt": {
      id: "peer-wt",
      provider: "alliance-codex-peer",
      cwd: worktreeCwd,
      workspaceId: "ws-wt",
      status: "idle",
      archivedAt: null,
    },
  };
  // Seed room + members before plugin starts so runtime loads them.
  const seed = await new AllianceRuntime(home).ready();
  seedRoomAndMember(
    seed,
    { id: "r-main", cwd: projectCwd, workspaceId: "ws-main" },
    { id: "lead-1", role: "lead", cwd: projectCwd, workspaceId: "ws-main" },
  );
  seedRoomAndMember(
    seed,
    { id: "r-main", cwd: projectCwd, workspaceId: "ws-main" },
    { id: "peer-wt", role: "peer", cwd: worktreeCwd, workspaceId: "ws-wt", parentId: "lead-1" },
  );
  await seed.close();

  const hooks = new Map<string, (payload: any, ctx: any) => Promise<any>>();
  const server = {
    registerUsageSource: () => {},
    registerSettings: () => ({
      read: async () => ({ status: "ready", values: { home } }),
      subscribe: () => () => {},
    }),
    handle: () => {},
    addHook: (name: string, fn: (payload: any, ctx: any) => Promise<any>) => {
      hooks.set(name, fn);
      return () => {};
    },
  } as unknown as PluginServerContext;
  const dispose = contribute(server);
  t.after(async () => {
    await dispose();
  });

  const { api, archivedWorkspaces, workspacesOpened } = makeMockPaseo({ workspaces, agents });
  const createBefore = hooks.get("agent.create.before");
  const archiveAfter = hooks.get("agent.archive.after");
  assert.ok(createBefore && archiveAfter);

  // agent.create.before refuses raw /var/tmp cwd BEFORE ensureRoom can open a junk Paseo workspace.
  await assert.rejects(
    createBefore(
      {
        request: {
          config: { provider: "alliance-codex-peer", cwd: "/var/tmp/junk-project" },
          env: {},
        },
      },
      { paseo: api },
    ),
    /create_workspace.*worktree/i,
  );
  assert.deepEqual(workspacesOpened, [], "must refuse before ensureRoom opens a junk workspace");

  // agent.archive.after passes ctx.paseo + agent.workspaceId and auto-archives the now-empty worktree workspace.
  agents["peer-wt"].archivedAt = new Date().toISOString();
  await archiveAfter(
    {
      agent: {
        id: "peer-wt",
        workspaceId: "ws-wt",
        parentAgentId: "lead-1",
        provider: "alliance-codex-peer",
        cwd: worktreeCwd,
        title: "Peer",
        background: false,
        metadata: {},
      },
      archivedAt: new Date().toISOString(),
    },
    { paseo: api },
  );
  assert.deepEqual(archivedWorkspaces, ["ws-wt"]);
});

test("safety hardening: persistent alliance-<digits> repos, ALLIANCE_SCRATCH_ROOT siblings, allianceHome subdirs, truncated pagination, and archive errors", async (t) => {
  const { home, runtime } = await makeRuntime(t);
  const allianceHome = "/Users/demo/.alliance-work";

  // 1) Persistent project named `alliance-2026` must NEVER be treated as ephemeral or refused as scratch cwd.
  const numberedRepo = "/Users/demo/src/alliance-2026";
  assert.equal(
    await isEphemeralWorkspace(
      { workspaceKind: "local_checkout", isolation: "local", workspaceDirectory: numberedRepo },
      numberedRepo,
      { allianceHome },
    ),
    false,
    "persistent repo named alliance-<digits> must not be classified as ephemeral",
  );
  const gate: GateRuntime = {
    home,
    peekRoom: async (cwd) => (cwd === numberedRepo ? { id: "r-2026", cwd: numberedRepo } : null),
    store: {
      members: () => [
        { id: "dir-1", role: "director", roomId: "r-hq", cwd: "/Users/demo/alliance-workspace" },
      ],
      rooms: () => [
        { id: "r-hq", cwd: "/Users/demo/alliance-workspace" },
        { id: "r-2026", cwd: numberedRepo },
      ],
    },
  };
  const mockPaseo = {
    agents: {
      list: async () => ({ entries: [] }),
      ref: () => ({
        refresh: async () => ({
          agent: { id: "dir-1", provider: "alliance-claude-director", cwd: "/Users/demo/alliance-workspace" },
        }),
      }),
    },
  } as unknown as PaseoApi;
  assert.equal(
    await memberCreationRefusal(
      {
        agentId: "lead-2026",
        reason: "create",
        provider: "alliance-codex-lead",
        cwd: numberedRepo,
        labels: { "paseo.parent-agent-id": "dir-1" },
      },
      mockPaseo,
      async () => gate,
    ),
    null,
    "spawning a Lead in /Users/demo/src/alliance-2026 must be allowed",
  );

  // 2) Custom ALLIANCE_SCRATCH_ROOT: unrelated sibling `/data/scratch/myrepo` is persistent, while `/data/scratch/alliance-1000/...` IS ephemeral.
  const customEnv = { ...process.env, ALLIANCE_SCRATCH_ROOT: "/data/scratch" };
  assert.equal(
    await isEphemeralWorkspace(
      { workspaceKind: "local_checkout", isolation: "local", workspaceDirectory: "/data/scratch/myrepo" },
      "/data/scratch/myrepo",
      { allianceHome, env: customEnv },
    ),
    false,
    "unrelated sibling under ALLIANCE_SCRATCH_ROOT must not be classified as ephemeral",
  );
  assert.equal(
    await isEphemeralWorkspace(
      {
        workspaceKind: "directory",
        isolation: "local",
        workspaceDirectory: "/data/scratch/alliance-1000/deadbeef0000/room-1/peer-1",
      },
      "/data/scratch/alliance-1000/deadbeef0000/room-1/peer-1",
      { allianceHome, env: customEnv },
    ),
    true,
    "alliance-<uid> directly under ALLIANCE_SCRATCH_ROOT must be classified as ephemeral",
  );

  // 3) Subdirectories inside allianceHome are never auto-archived.
  assert.equal(
    await isEphemeralWorkspace(
      { workspaceKind: "directory", isolation: "local", workspaceDirectory: join(home, "reports") },
      join(home, "reports"),
      { allianceHome: home },
    ),
    false,
    "subdirectories inside allianceHome must never be classified as ephemeral",
  );

  // 4) Truncated live-agent pagination (repeated cursor OR page-cap exhaustion) conservatively skips archival.
  const wtCwd = join(homedir(), ".paseo", "worktrees", "myrepo", "paginated-wt");
  for (const mode of ["repeated-cursor", "page-cap"] as const) {
    let pageCalls = 0;
    const archived: string[] = [];
    const paginatedPaseo = {
      agents: {
        list: async () => {
          pageCalls += 1;
          return {
            entries: [],
            pageInfo: { nextCursor: mode === "repeated-cursor" ? "same-cursor" : `cursor-${pageCalls}` },
          };
        },
        ref: () => ({ refresh: async () => null }),
      },
      workspaces: {
        ref: (id: string) => ({
          id,
          refresh: async () => ({ id, workspaceKind: "worktree", workspaceDirectory: wtCwd }),
        }),
        archive: async (id: string) => {
          archived.push(id);
          return { requestId: "r", workspaceId: id, archivedAt: new Date().toISOString(), error: null };
        },
      },
    } as unknown as PaseoApi;
    const result = await archiveEmptyEphemeralWorkspace({
      allianceHome: home,
      readOnly: false,
      store: runtime.store,
      paseo: paginatedPaseo,
      agentId: "peer-1",
      excludeAgentId: "peer-1",
      workspaceId: "ws-paginated",
      cwd: wtCwd,
    });
    assert.equal(result.archived, false, `${mode} must conservatively skip archival`);
    assert.equal(result.reason, "live-agents-unavailable");
    assert.deepEqual(archived, []);
  }

  // 5) Non-null error in PaseoWorkspaceArchiveResult returns archived: false with that error reason.
  const errorResultPaseo = {
    agents: {
      list: async () => ({ entries: [], pageInfo: { nextCursor: null } }),
      ref: () => ({ refresh: async () => null }),
    },
    workspaces: {
      ref: (id: string) => ({
        id,
        refresh: async () => ({ id, workspaceKind: "worktree", workspaceDirectory: wtCwd }),
      }),
      archive: async (id: string) => ({
        requestId: "r",
        workspaceId: id,
        archivedAt: null,
        error: "workspace has active terminal",
      }),
    },
  } as unknown as PaseoApi;
  const errRes = await archiveEmptyEphemeralWorkspace({
    allianceHome: home,
    readOnly: false,
    store: runtime.store,
    paseo: errorResultPaseo,
    agentId: "peer-err",
    excludeAgentId: "peer-err",
    workspaceId: "ws-err",
    cwd: wtCwd,
  });
  assert.deepEqual(errRes, {
    archived: false,
    workspaceId: "ws-err",
    reason: "workspace has active terminal",
  });
});
