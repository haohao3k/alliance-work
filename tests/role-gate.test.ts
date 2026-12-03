import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import type { PaseoApi } from "@getpaseo/client";
import { type GateMember, type GateRuntime, memberCreationRefusal } from "../server/role-gate";
import { memberMode } from "../shared/role-tools.mjs";
import { temporary } from "./temp";

const providers: Record<string, string> = {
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
  for (const role of ["lead", "peer", "lens", "supervisor", "hq"])
    assert.match((await create(role, "sup", repo)) ?? "", /Supervisor never creates agents; ask the Lead/);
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

test("every member but HQ runs in the harness mode that asks for no approval", () => {
  for (const role of ["supervisor", "lead", "peer", "lens"]) {
    assert.equal(memberMode("claude", role, "auto"), "bypassPermissions");
    assert.equal(memberMode("claude", role, undefined), "bypassPermissions");
    assert.equal(memberMode("codex", role, "auto"), "full-access");
    assert.equal(memberMode("pi", role, undefined), undefined, "Pi has no modes");
  }
  assert.equal(memberMode("claude", "hq", "auto"), "auto", "the Human picks HQ's mode");
  assert.equal(memberMode("codex", "hq", undefined), undefined);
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
  assert.match((await attempt("lead", "hq", repo, "lead2")) ?? "", /concurrent writer/i);

  // SLP workflow: lead1 itself MAY delegate to a single Peer inside lead1's own checkout,
  // while a second concurrent Peer in that same checkout is refused.
  assert.equal(await attempt("peer", "lead1", repo, "peer1"), null, "Lead opens one Peer in its checkout");
  stored = [...stored, { id: "peer1", role: "peer", parentId: "lead1", cwd: repo, decision: "open" }];
  const secondPeerRefusal = await attempt("peer", "lead1", repo, "peer3");
  assert.match(secondPeerRefusal ?? "", /concurrent writer/i);
  assert.match(secondPeerRefusal ?? "", /peer1/);

  // Read-only roles, HQ itself, self-open, and isolated worktree checkouts remain allowed.
  assert.equal(await attempt("lens", "lead1", repo, "lens2"), null);
  assert.equal(await attempt("supervisor", "hq", repo, "sup1"), null);
  assert.equal(await attempt("hq", "lead1", repo, "hq2"), null);
  assert.equal(await attempt("lead", "hq", repo, "lead1"), null, "self does not collide with self");
  assert.equal(await attempt("peer", "lead1", worktree, "peer-wt"), null, "isolated worktree allowed");
  assert.equal(await attempt("peer", undefined, repo, "human-peer"), null, "Human-owned session allowed");
});
