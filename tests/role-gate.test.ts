import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import type { PaseoApi } from "@getpaseo/client";
import {
  type GateMember,
  type GateRuntime,
  memberCreationRefusal,
  singletonCreationRefusal,
} from "../server/role-gate";
import { memberMode } from "../shared/role-tools.mjs";
import { temporary } from "./temp";

const providers: Record<string, string> = {
  director: "alliance-claude-director",
  hq: "alliance-claude-hq",
  lead: "alliance-claude-lead",
  peer: "alliance-codex-peer",
  lens: "alliance-claude-lens",
  sup: "alliance-claude-supervisor",
  human: "claude",
};
const paseo = {
  agents: {
    ref: (id: string) => ({
      refresh: async () => {
        if (id === "unreadable") throw new Error("daemon unavailable");
        return providers[id] ? { agent: { provider: providers[id] } } : null;
      },
    }),
  },
} as unknown as PaseoApi;

async function world(reserved = true) {
  const home = await temporary("alliance-role-gate-");
  const hq = join(home, "alliance-workspace");
  const repo = join(home, "repo");
  await mkdir(hq);
  await mkdir(repo);
  const settings = join(home, "hq-workspaces.json");
  if (reserved) await writeFile(settings, JSON.stringify({ hq: [hq] }));
  const rooms = [
    { id: "hq-room", cwd: hq },
    { id: "repo-room", cwd: repo },
  ];
  const runtime: GateRuntime = {
    home,
    peekRoom: async (cwd) => rooms.find((room) => room.cwd === cwd) ?? null,
  };
  const create = (role: string, parent: string | undefined, cwd: string, harness = "claude") =>
    memberCreationRefusal(
      {
        reason: "create",
        provider: `alliance-${harness}-${role}`,
        cwd,
        labels: parent ? { "paseo.parent-agent-id": parent } : {},
      },
      paseo,
      async () => runtime,
    );
  return { home, hq, repo, settings, create };
}

test("HQ creates a Lead, a Supervisor, a Peer or a Lens; Lead and Peer delegation is unchanged", async () => {
  const { repo, create } = await world();
  for (const role of ["lead", "supervisor", "peer", "lens"])
    assert.equal(await create(role, "hq", repo), null);
  for (const role of ["peer", "lens", "supervisor"]) assert.equal(await create(role, "lead", repo), null);
  for (const role of ["peer", "lens"]) assert.equal(await create(role, "peer", repo), null);
  assert.equal(await create("peer", "lens", repo), null);
});

test("an HQ that lives in the project repo opens that repo's first members", async () => {
  // 0.2.0 derived "HQ workspace" from a room holding HQ alone, which every new room is.
  const { hq, create } = await world(false);
  for (const role of ["lead", "supervisor", "peer", "lens"]) assert.equal(await create(role, "hq", hq), null);
  assert.equal(await create("peer", "lead", hq), null);
});

test("a Supervisor creates no member at all", async () => {
  const { repo, create } = await world();
  for (const role of ["lead", "peer", "lens", "supervisor", "director", "hq"])
    assert.match(
      (await create(role, "sup", repo)) ?? "",
      /Supervisor never creates agents; ask the Director or Lead/,
    );
});

test("a member cannot create a Lead, Supervisor, Peer or Lens in a directory the Human reserved for HQ", async () => {
  const { hq, repo, create } = await world();
  for (const parent of ["hq", "lead", "peer"])
    for (const role of ["lead", "supervisor", "peer", "lens"]) {
      const refusal = await create(role, parent, hq);
      assert.match(refusal ?? "", new RegExp(`A ${role} cannot be created in the HQ workspace ${hq}`), role);
      assert.match(refusal ?? "", /workspaceId/);
      assert.match(refusal ?? "", /hq-workspaces\.json/);
    }
  assert.equal(await create("lead", "hq", repo), null);
  assert.equal(await create("peer", "lead", repo), null);
});

test("the Human's own sessions, HQ itself, resume and refresh are not restricted in an HQ workspace", async () => {
  const { hq, create } = await world();
  for (const role of ["lead", "supervisor", "peer", "lens"])
    assert.equal(await create(role, undefined, hq), null);
  assert.equal(await create("hq", "lead", hq), null);
  assert.equal(await create("lead", "human", hq), null);
  const resume = await memberCreationRefusal(
    {
      reason: "resume",
      provider: "alliance-claude-lead",
      cwd: hq,
      labels: { "paseo.parent-agent-id": "lead" },
    },
    paseo,
    async () => assert.fail("not consulted"),
  );
  assert.equal(resume, null);
});

test("an unreadable parent is refused rather than assumed to be the Human's", async () => {
  const { repo, create } = await world();
  assert.match((await create("peer", "unreadable", repo)) ?? "", /cannot read parent unreadable/);
});

test("only the home settings reserve a directory; exempt wins and a broken file reserves nothing", async () => {
  const { hq, repo, settings, create } = await world();
  await writeFile(settings, JSON.stringify({ hq: [repo] }));
  assert.match((await create("peer", "lead", repo)) ?? "", /cannot be created in the HQ workspace/);
  assert.equal(await create("peer", "lead", hq), null, "no longer listed");
  await writeFile(settings, JSON.stringify({ exempt: [repo], hq: [repo] }));
  assert.equal(await create("peer", "lead", repo), null, "exempt wins over listed");
  await writeFile(settings, "{ not json");
  assert.equal(await create("peer", "lead", repo), null);
});

test("every member but Director/HQ runs in the harness mode that asks for no approval", () => {
  for (const role of ["supervisor", "lead", "peer", "lens"]) {
    assert.equal(memberMode("claude", role, "auto"), "bypassPermissions");
    assert.equal(memberMode("claude", role, undefined), "bypassPermissions");
    assert.equal(memberMode("codex", role, "auto"), "full-access");
    assert.equal(memberMode("pi", role, undefined), undefined, "Pi has no modes");
  }
  for (const role of ["director", "hq"]) {
    assert.equal(memberMode("claude", role, "auto"), "auto", `the Human picks ${role}'s mode`);
    assert.equal(memberMode("codex", role, undefined), undefined);
  }
});

test("concurrent writable lead/peer in the same checkout is refused; read-only roles, hq, archived/stopped/concluded writers and worktrees are allowed", async () => {
  const home = await temporary("alliance-role-gate-writers-");
  const repo = join(home, "repo");
  const worktree = join(home, "repo-wt");
  await mkdir(repo);
  await mkdir(worktree);
  const liveAgents: Record<string, { provider: string; status?: string; archivedAt?: string | null }> = {
    hq: { provider: "alliance-claude-hq", status: "idle" },
    lead1: { provider: "alliance-claude-lead", status: "running" },
    peer1: { provider: "alliance-codex-peer", status: "running" },
    peerArchived: { provider: "alliance-codex-peer", status: "idle", archivedAt: "2026-11-20T00:00:00Z" },
    peerStopped: { provider: "alliance-codex-peer", status: "stopped" },
    peerAccepted: { provider: "alliance-codex-peer", status: "idle" },
    lens1: { provider: "alliance-claude-lens", status: "running" },
  };
  const livePaseo = {
    agents: {
      ref: (id: string) => ({
        refresh: async () => (liveAgents[id] ? { agent: liveAgents[id] } : null),
      }),
    },
  } as unknown as PaseoApi;
  let stored: GateMember[] = [
    { id: "hq", role: "hq", cwd: repo, decision: "open" },
    { id: "lens1", role: "lens", cwd: repo, decision: "open" },
    { id: "peerArchived", role: "peer", cwd: repo, decision: "open" },
    { id: "peerStopped", role: "peer", cwd: repo, decision: "open" },
    { id: "peerAccepted", role: "peer", cwd: repo, decision: "accepted" },
  ];
  const runtime: GateRuntime = {
    home,
    peekRoom: async (cwd) => (cwd === repo || cwd === worktree ? { id: "r1", cwd: repo } : null),
    store: { members: () => stored },
  };
  const attempt = (role: string, parent: string | undefined, cwd: string, agentId = "new-child") =>
    memberCreationRefusal(
      {
        agentId,
        reason: "create",
        provider: `alliance-codex-${role}`,
        cwd,
        labels: parent ? { "paseo.parent-agent-id": parent } : {},
      },
      livePaseo,
      async () => runtime,
    );

  // HQ, Lens, archived, stopped, and accepted members do not block the first live writer.
  assert.equal(await attempt("lead", "hq", repo, "lead1"), null);
  // Once lead1 is active in repo, HQ cannot drop a sibling Peer or second Lead into the same checkout.
  stored = [...stored, { id: "lead1", role: "lead", cwd: repo, decision: "open" }];
  const peerRefusal = await attempt("peer", "hq", repo, "peer2");
  assert.match(peerRefusal ?? "", /concurrent writer/i);
  assert.match(peerRefusal ?? "", /create_workspace/);
  assert.match(peerRefusal ?? "", /--new-workspace local/);
  assert.match(peerRefusal ?? "", /lead1/);
  const secondLeadRefusal = await attempt("lead", "hq", repo, "lead2");
  assert.match(secondLeadRefusal ?? "", /another live Lead \(lead1\)/);

  // SLP workflow: lead1 itself MAY delegate to a single Peer inside lead1's own checkout,
  // while a second concurrent Peer in that same checkout is refused.
  assert.equal(await attempt("peer", "lead1", repo, "peer1"), null, "Lead opens one Peer in its checkout");
  stored = [...stored, { id: "peer1", role: "peer", parentId: "lead1", cwd: repo, decision: "open" }];
  const secondPeerRefusal = await attempt("peer", "lead1", repo, "peer3");
  assert.match(secondPeerRefusal ?? "", /concurrent writer/i);
  assert.match(secondPeerRefusal ?? "", /peer1/);

  // Read-only roles, self-open, and isolated worktree checkouts remain allowed; a 2nd Director/HQ is refused.
  assert.equal(await attempt("lens", "lead1", repo, "lens2"), null);
  assert.equal(await attempt("supervisor", "hq", repo, "sup1"), null);
  assert.match((await attempt("hq", "lead1", repo, "hq2")) ?? "", /another live Director \(hq/);
  assert.match((await attempt("director", undefined, repo, "dir2")) ?? "", /another live Director \(hq/);
  assert.equal(await attempt("hq", "lead1", repo, "hq"), null, "self does not collide with self");
  assert.equal(await attempt("lead", "hq", repo, "lead1"), null, "self does not collide with self");
  assert.equal(await attempt("peer", "lead1", worktree, "peer-wt"), null, "isolated worktree allowed");
  assert.equal(await attempt("peer", undefined, repo, "human-peer"), null, "Human-owned session allowed");
});

test("singleton Director guard allows only one live director/hq globally and names the active ID", async () => {
  const home = await temporary("alliance-singleton-director-");
  const portfolio = join(home, "portfolio");
  const repo = join(home, "repo");
  await mkdir(portfolio);
  await mkdir(repo);

  const liveAgents: Record<
    string,
    { id: string; provider: string; status: string; archivedAt?: string | null }
  > = {
    "dir-live": { id: "dir-live", provider: "alliance-claude-director", status: "idle", archivedAt: null },
  };
  const livePaseo = {
    agents: {
      list: async () => ({ entries: Object.values(liveAgents).map((agent) => ({ agent })) }),
      ref: (id: string) => ({
        refresh: async () => (liveAgents[id] ? { agent: liveAgents[id] } : null),
      }),
    },
  } as unknown as PaseoApi;
  let stored: GateMember[] = [{ id: "dir-live", role: "director", roomId: "r-port", cwd: portfolio }];
  const runtime: GateRuntime = {
    home,
    peekRoom: async (cwd) =>
      cwd === portfolio ? { id: "r-port", cwd: portfolio } : { id: "r-repo", cwd: repo },
    store: { members: () => stored },
  };

  // Second director or legacy hq (even in another room or created directly by Human) is refused naming dir-live.
  for (const role of ["director", "hq"]) {
    const refusal = await memberCreationRefusal(
      { agentId: "dir-new", reason: "create", provider: `alliance-codex-${role}`, cwd: repo, labels: {} },
      livePaseo,
      async () => runtime,
    );
    assert.match(refusal ?? "", /another live Director \(dir-live/);
    assert.match(refusal ?? "", /reuse dir-live or archive it/i);
  }
  // Self-open and resume are never refused.
  assert.equal(
    await singletonCreationRefusal(
      { agentId: "dir-live", provider: "alliance-claude-director", cwd: portfolio },
      livePaseo,
      runtime,
    ),
    null,
  );
  assert.equal(
    await memberCreationRefusal(
      {
        agentId: "dir-new",
        reason: "resume",
        provider: "alliance-claude-director",
        cwd: portfolio,
        labels: {},
      },
      livePaseo,
      async () => runtime,
    ),
    null,
  );

  // Once archived in Paseo (or store), creating a replacement director succeeds.
  liveAgents["dir-live"].archivedAt = "2026-12-01T00:00:00Z";
  assert.equal(
    await memberCreationRefusal(
      {
        agentId: "dir-next",
        reason: "create",
        provider: "alliance-codex-director",
        cwd: portfolio,
        labels: {},
      },
      livePaseo,
      async () => runtime,
    ),
    null,
  );

  // Symmetric compat: a live legacy hq blocks spawning a new director too.
  stored = [{ id: "hq-legacy", role: "hq", roomId: "r-port", cwd: portfolio }];
  liveAgents["hq-legacy"] = {
    id: "hq-legacy",
    provider: "alliance-claude-hq",
    status: "closed",
    archivedAt: null,
  };
  const legacyRefusal = await memberCreationRefusal(
    { agentId: "dir-after", reason: "create", provider: "alliance-claude-director", cwd: repo, labels: {} },
    livePaseo,
    async () => runtime,
  );
  assert.match(legacyRefusal ?? "", /another live Director \(hq-legacy/);
});

test("singleton per-repo Lead guard blocks duplicate Leads across git worktrees and subdirs while allowing other repos", async () => {
  const home = await temporary("alliance-singleton-lead-");
  const repoA = join(home, "repo-a");
  const repoASub = join(repoA, "packages", "core");
  const repoAWt = join(home, "repo-a-wt");
  const repoB = join(home, "repo-b");
  await mkdir(repoASub, { recursive: true });
  await mkdir(repoB, { recursive: true });

  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd });
  for (const r of [repoA, repoB]) {
    git(r, "init", "-q");
    await writeFile(join(r, "README.md"), "hi\n");
    git(r, "add", ".");
    git(r, "commit", "-qm", "init");
  }
  git(repoA, "worktree", "add", "-q", "-b", "wt-branch", repoAWt);

  const liveAgents: Record<
    string,
    { id: string; provider: string; status: string; cwd: string; archivedAt?: string | null }
  > = {
    "dir-1": {
      id: "dir-1",
      provider: "alliance-claude-director",
      status: "idle",
      cwd: home,
      archivedAt: null,
    },
    "lead-a": { id: "lead-a", provider: "alliance-codex-lead", status: "idle", cwd: repoA, archivedAt: null },
  };
  const livePaseo = {
    agents: {
      list: async () => ({ entries: Object.values(liveAgents).map((agent) => ({ agent })) }),
      ref: (id: string) => ({
        refresh: async () => (liveAgents[id] ? { agent: liveAgents[id] } : null),
      }),
    },
  } as unknown as PaseoApi;
  const stored: GateMember[] = [
    { id: "dir-1", role: "director", roomId: "r-home", cwd: home },
    { id: "lead-a", role: "lead", roomId: "r-a", cwd: repoA },
  ];
  const runtime: GateRuntime = {
    home,
    peekRoom: async (cwd) => (cwd.startsWith(repoB) ? { id: "r-b", cwd: repoB } : { id: "r-a", cwd: repoA }),
    store: { members: () => stored },
  };

  // Second lead in repoA root, subdirectory, OR git worktree is refused and names lead-a.
  for (const target of [repoA, repoASub, repoAWt]) {
    const refusal = await memberCreationRefusal(
      {
        agentId: "lead-dup",
        reason: "create",
        provider: "alliance-claude-lead",
        cwd: target,
        labels: { "paseo.parent-agent-id": "dir-1" },
      },
      livePaseo,
      async () => runtime,
    );
    assert.match(refusal ?? "", /another live Lead \(lead-a\)/, target);
    assert.match(refusal ?? "", /reuse lead-a or archive it/i, target);
  }

  // Different repository repoB IS allowed its own Lead, and repoA's worktree still allows a Peer.
  assert.equal(
    await memberCreationRefusal(
      {
        agentId: "lead-b",
        reason: "create",
        provider: "alliance-claude-lead",
        cwd: repoB,
        labels: { "paseo.parent-agent-id": "dir-1" },
      },
      livePaseo,
      async () => runtime,
    ),
    null,
  );
  assert.equal(
    await memberCreationRefusal(
      {
        agentId: "peer-wt",
        reason: "create",
        provider: "alliance-codex-peer",
        cwd: repoAWt,
        labels: { "paseo.parent-agent-id": "lead-a" },
      },
      livePaseo,
      async () => runtime,
    ),
    null,
  );

  // Archiving lead-a allows spawning a replacement Lead in repoA.
  liveAgents["lead-a"].archivedAt = "2026-12-01T00:00:00Z";
  assert.equal(
    await memberCreationRefusal(
      {
        agentId: "lead-a2",
        reason: "create",
        provider: "alliance-claude-lead",
        cwd: repoA,
        labels: { "paseo.parent-agent-id": "dir-1" },
      },
      livePaseo,
      async () => runtime,
    ),
    null,
  );
});
