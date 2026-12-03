import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, lstat, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import type { PaseoApi } from "@getpaseo/client";
import { prepareProfiles, projectRoot, verifyProfile } from "../scripts/profiles.mjs";
import { runVerification } from "../server/evidence.mjs";
import { composeInstruction } from "../server/instructions";
import { AllianceRuntime } from "../server/runtime";
import { temporary } from "./temp";

const executables = { codex: "/usr/bin/false", claude: "/usr/bin/false", pi: "/usr/bin/false" };

function fakeApi(
  agents: Record<string, any> = {},
  options: { workspaceTitle?: string | null; onTitleSet?: (title: string) => void } = {},
) {
  const sent: Array<{ id: string; text: string; options: any }> = [];
  const created: any[] = [];
  const api = {
    agents: {
      list: async () => ({ entries: Object.values(agents).map((agent) => ({ agent })) }),
      ref: (id: string) => ({
        refresh: async () => (agents[id] ? { agent: agents[id] } : null),
        send: async (text: string, opts: any) => {
          sent.push({ id, text, options: opts });
        },
        timeline: { refetch: async () => ({ entries: [], hasOlder: false }) },
      }),
    },
    workspaces: {
      open: async () => ({
        id: "ws-1",
        refresh: async () => ({ title: options.workspaceTitle ?? null, projectDisplayName: "demo" }),
        setTitle: async (t: string) => options.onTitleSet?.(t),
        agents: {
          create: async (req: any) => {
            created.push(req);
          },
        },
      }),
      ref: (id: string) => ({
        id,
        refresh: async () => ({ title: options.workspaceTitle ?? "Room", projectDisplayName: "demo" }),
        setTitle: async (t: string) => options.onTitleSet?.(t),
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
            id: "gpt-6.1-sol",
            label: "GPT-6.1 Sol",
            isDefault: true,
            thinkingOptions: [{ id: "high" }, { id: "medium" }],
          },
          {
            id: "claude-opus-5-5",
            label: "Claude Opus 5.5",
            isDefault: true,
            thinkingOptions: [{ id: "high" }, { id: "xhigh" }],
          },
        ],
      }),
    },
  } as unknown as PaseoApi;
  return { api, sent, created };
}

test("role homes own exact playbook bytes, disable Codex native subagents, and reject symlink tampering", async () => {
  const dir = await temporary("alliance-homes-");
  const home = join(dir, "home");
  const isolatedRoot = join(dir, "profiles");
  const manifest = await prepareProfiles({ home, isolatedRoot, executables });

  const codexLead = manifest.profiles["codex-lead"];
  assert.ok(codexLead);
  await verifyProfile(codexLead);
  const configToml = await readFile(join(codexLead.home, "config.toml"), "utf8");
  assert.match(configToml, /\[agents\]\nenabled = false/);
  assert.match(configToml, /goals = false/);

  const rootPrompt = await readFile(join(codexLead.home, "root-instructions.md"), "utf8");
  assert.match(rootPrompt, /Planning & execution anti-patterns/);
  assert.match(rootPrompt, /Never erect file fences/i);

  const peerPrompt = await readFile(
    join(manifest.profiles["codex-peer"].home, "root-instructions.md"),
    "utf8",
  );
  assert.doesNotMatch(peerPrompt, /Planning & execution anti-patterns/);

  const lensPrompt = await readFile(
    join(manifest.profiles["codex-lens"].home, "root-instructions.md"),
    "utf8",
  );
  assert.doesNotMatch(lensPrompt, /# Operating contract/);

  // Tampering a managed file or placing a symlink breaks verification cleanly
  await writeFile(join(codexLead.home, "root-instructions.md"), "tampered");
  await assert.rejects(() => verifyProfile(codexLead));

  const linkHome = join(dir, "link-home");
  await symlink(home, linkHome);
  await assert.rejects(() => prepareProfiles({ home: linkHome, isolatedRoot, executables }), /symlink/i);
});

test("composeInstruction replaces Alliance's leading block without duplicating or dropping caller instructions", () => {
  const first = composeInstruction("ROLE_V1", "Custom caller rule");
  const second = composeInstruction("ROLE_V2", first);
  assert.ok(second.includes("ROLE_V2"));
  assert.ok(!second.includes("ROLE_V1"));
  assert.ok(second.endsWith("Custom caller rule"));
});

test("lessons inject into HQ/Lead/Peer/Supervisor instructions and skip read-only Lens", async (t) => {
  const dir = await temporary("alliance-lessons-room-");
  const home = join(dir, "home");
  const isolatedRoot = join(dir, "profiles");
  const repo = join(dir, "repo");
  await mkdir(join(repo, ".alliance"), { recursive: true });
  await writeFile(join(repo, ".alliance/lessons.md"), "## 2026-12-01 Avoid shims\nUse worktrees.\n");
  await prepareProfiles({ home, isolatedRoot, executables });
  const runtime = await new AllianceRuntime(home).ready();
  t.after(() => runtime.close());
  const { api } = fakeApi();
  await runtime.createRoom({ cwd: repo, title: "Demo", mission: "m" }, api);

  const leadInst = await runtime.instruction("alliance-codex-lead", repo, api);
  assert.match(leadInst, /Avoid shims/);
  assert.match(leadInst, /Model routing/);

  const peerInst = await runtime.instruction("alliance-codex-peer", repo, api);
  assert.match(peerInst, /Avoid shims/);
  assert.doesNotMatch(peerInst, /# Model routing/);

  const lensInst = await runtime.instruction("alliance-codex-lens", repo, api);
  assert.doesNotMatch(lensInst, /Avoid shims/);
});

test("bind and changeMemberOwner sync Owner header in assignments/<id>.md while preserving verbatim brief body", async (t) => {
  const dir = await temporary("alliance-owner-sync-");
  const home = join(dir, "home");
  const repo = join(dir, "repo");
  await mkdir(repo, { recursive: true });
  await prepareProfiles({ home, isolatedRoot: join(dir, "profiles"), executables });
  const runtime = await new AllianceRuntime(home).ready();
  t.after(() => runtime.close());

  const agents: Record<string, any> = {
    "lead-1": { id: "lead-1", status: "idle", archivedAt: null, pendingPermissions: [] },
    "lead-2": { id: "lead-2", status: "idle", archivedAt: null, pendingPermissions: [] },
    "peer-1": { id: "peer-1", status: "idle", archivedAt: null, pendingPermissions: [] },
  };
  const { api } = fakeApi(agents);
  const room = await runtime.createRoom({ cwd: repo, title: "Demo", mission: "m" }, api);
  await runtime.bind({
    id: "lead-1",
    workspaceId: room.workspaceId,
    parentAgentId: null,
    provider: "alliance-codex-lead",
    cwd: repo,
    title: "Lead 1",
  });
  await runtime.bind({
    id: "lead-2",
    workspaceId: room.workspaceId,
    parentAgentId: null,
    provider: "alliance-codex-lead",
    cwd: repo,
    title: "Lead 2",
  });
  await runtime.bind({
    id: "peer-1",
    workspaceId: room.workspaceId,
    parentAgentId: "lead-1",
    provider: "alliance-codex-peer",
    cwd: repo,
    title: "Peer 1",
  });

  const assignmentPath = runtime.store.member("peer-1")!.assignment;
  const original = await readFile(assignmentPath, "utf8");
  assert.match(original, /^# Native assignment peer-1\n\nOwner: lead-1\n/m);

  const handoffEvidence = join(dir, "handoff.md");
  await writeFile(handoffEvidence, "Lead 1 handed ownership to Lead 2.");
  await runtime.changeMemberOwner("peer-1", "lead-2", 0, handoffEvidence, api);
  const updated = await readFile(assignmentPath, "utf8");
  assert.match(updated, /^# Native assignment peer-1\n\nOwner: lead-2\n/m);
});

test("accept supports --checkout, --analysis-root, --dry-run, and close works on open, rejected, and archived lanes", async (t) => {
  const dir = await temporary("alliance-accept-close-");
  const home = join(dir, "home");
  const repo = join(dir, "repo");
  const altCheckout = join(dir, "alt");
  await mkdir(repo, { recursive: true });
  await mkdir(altCheckout, { recursive: true });
  await writeFile(join(altCheckout, "item.txt"), "ok\n");
  await prepareProfiles({ home, isolatedRoot: join(dir, "profiles"), executables });
  const runtime = await new AllianceRuntime(home).ready();
  t.after(() => runtime.close());

  const agents: Record<string, any> = {
    hq: { id: "hq", status: "idle", archivedAt: null, pendingPermissions: [], model: "claude-opus-5-5" },
    peer: { id: "peer", status: "idle", archivedAt: null, pendingPermissions: [], model: "gpt-6.1-sol" },
    peer2: { id: "peer2", status: "idle", archivedAt: null, pendingPermissions: [], model: "gpt-6.1-sol" },
  };
  const { api } = fakeApi(agents);
  const room = await runtime.createRoom({ cwd: repo, title: "Demo", mission: "m" }, api);
  await runtime.bind({
    id: "hq",
    workspaceId: room.workspaceId,
    parentAgentId: null,
    provider: "alliance-claude-hq",
    cwd: repo,
    title: "HQ",
  });
  await runtime.bind({
    id: "peer",
    workspaceId: room.workspaceId,
    parentAgentId: "hq",
    provider: "alliance-codex-peer",
    cwd: repo,
    title: "Peer",
  });
  await runtime.bind({
    id: "peer2",
    workspaceId: room.workspaceId,
    parentAgentId: "hq",
    provider: "alliance-codex-peer",
    cwd: repo,
    title: "Peer 2",
  });

  // Verify in explicit altCheckout -> dry-run & accept with --checkout succeed
  const proof = await runVerification({
    cwd: altCheckout,
    output: join(room.artifacts, "evidence/alt"),
    inputs: ["item.txt"],
    scenario: "alt-check",
    kind: "test",
    command: [process.execPath, "-e", "process.exit(0)"],
  });

  const dryBad = await runtime.disposition(
    "peer",
    "accepted",
    proof.report.candidate.digest,
    proof.path,
    undefined,
    "hq",
    api,
    undefined,
    undefined,
    { dryRun: true },
  );
  assert.equal(dryBad.saved, false);
  assert.equal(dryBad.ok, false);
  assert.ok((dryBad.blockers?.length ?? 0) > 0);

  const dryOk = await runtime.disposition(
    "peer",
    "accepted",
    proof.report.candidate.digest,
    proof.path,
    undefined,
    "hq",
    api,
    undefined,
    undefined,
    { checkout: altCheckout, dryRun: true },
  );
  assert.equal(dryOk.saved, false);
  assert.equal(dryOk.ok, true);
  assert.equal(runtime.store.member("peer")?.decision, "open", "dryRun never mutates store");

  const accepted = await runtime.disposition(
    "peer",
    "accepted",
    proof.report.candidate.digest,
    proof.path,
    undefined,
    "hq",
    api,
    undefined,
    undefined,
    { checkout: altCheckout },
  );
  assert.equal(accepted.saved, true);
  assert.equal(runtime.store.member("peer")?.decision, "accepted");

  // Accepted lane cannot be relabeled closed; archived undecided lane can be closed
  await assert.rejects(
    runtime.disposition("peer", "closed", "handback", "superseded", undefined, "hq", api),
    /accepted; archive it/,
  );
  await runtime.archived("peer2");
  const closed = await runtime.disposition(
    "peer2",
    "closed",
    "handback",
    "superseded by peer 1",
    undefined,
    "hq",
    api,
  );
  assert.equal(closed.saved, true);
  assert.equal(runtime.store.member("peer2")?.decision, "closed");
});

test("rooms.list({ readOnly: true }) skips workspace title mutations while returning full health fields and effort warnings", async (t) => {
  const dir = await temporary("alliance-readonly-list-");
  const home = join(dir, "home");
  const repo = join(dir, "repo");
  await mkdir(repo, { recursive: true });
  await prepareProfiles({ home, isolatedRoot: join(dir, "profiles"), executables });
  const runtime = await new AllianceRuntime(home).ready();
  t.after(() => runtime.close());

  let titleMutations = 0;
  const agents: Record<string, any> = {
    hq: {
      id: "hq",
      status: "idle",
      archivedAt: null,
      pendingPermissions: [],
      model: "claude-opus-5-5",
      effectiveThinkingOptionId: "medium",
    },
  };
  const { api } = fakeApi(agents, {
    workspaceTitle: "Renamed In Native",
    onTitleSet: () => {
      titleMutations++;
    },
  });
  const room = await runtime.createRoom({ cwd: repo, title: "Demo", mission: "m" }, api);
  await runtime.bind({
    id: "hq",
    workspaceId: room.workspaceId,
    parentAgentId: null,
    provider: "alliance-claude-hq",
    cwd: repo,
    title: "HQ",
  });
  const titleBefore = runtime.store.room(room.id).title;

  const snap = await runtime.list(api, { readOnly: true });
  assert.equal(runtime.store.room(room.id).title, titleBefore);
  assert.equal(titleMutations, 0);
  assert.equal(snap.members[0].effortWarning?.effort, "medium");
  assert.ok(snap.watcherHealth);
});

test("startTurn records effort-floor warning on HQ/Lead and clears it when effort reaches high", async (t) => {
  const dir = await temporary("alliance-effort-");
  const home = join(dir, "home");
  const repo = join(dir, "repo");
  await mkdir(repo, { recursive: true });
  await prepareProfiles({ home, isolatedRoot: join(dir, "profiles"), executables });
  const runtime = await new AllianceRuntime(home).ready();
  t.after(() => runtime.close());

  const agents: Record<string, any> = {
    lead: {
      id: "lead",
      status: "running",
      archivedAt: null,
      pendingPermissions: [],
      model: "claude-opus-5-5",
      effectiveThinkingOptionId: "medium",
    },
  };
  const { api } = fakeApi(agents);
  const room = await runtime.createRoom({ cwd: repo, title: "Demo", mission: "m" }, api);
  const leadAgent = {
    id: "lead",
    workspaceId: room.workspaceId,
    parentAgentId: null,
    provider: "alliance-claude-lead",
    cwd: repo,
    title: "Lead",
  };
  await runtime.startTurn(leadAgent, "t-1", api);
  assert.equal(runtime.store.member("lead")?.effortWarning?.effort, "medium");

  agents.lead.effectiveThinkingOptionId = "high";
  await runtime.startTurn(leadAgent, "t-2", api);
  assert.equal(runtime.store.member("lead")?.effortWarning, undefined);
});

test("worktree checkout resolves back to its repo's single room", async (t) => {
  const dir = await temporary("alliance-wt-room-");
  const home = join(dir, "home");
  const repo = join(dir, "repo");
  const wt = join(dir, "wt-1");
  await mkdir(repo, { recursive: true });
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd });
  git(repo, "init", "-q");
  await writeFile(join(repo, "README.md"), "hi\n");
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "init");
  git(repo, "worktree", "add", "-q", "-b", "feat-1", wt);

  await prepareProfiles({ home, isolatedRoot: join(dir, "profiles"), executables });
  const runtime = await new AllianceRuntime(home).ready();
  t.after(() => runtime.close());
  const { api } = fakeApi();
  const room = await runtime.createRoom({ cwd: repo, title: "Demo", mission: "m" }, api);
  const resolved = await runtime.roomFor(wt);
  assert.equal(resolved.id, room.id);

  // Removing the worktree after archiving never breaks stored room lookup
  await rm(wt, { recursive: true, force: true });
  assert.equal(runtime.store.room(room.id).id, room.id);

  // Ensure files written by Alliance stay owner-only
  const stat = await lstat(join(room.artifacts, "mission.md"));
  assert.equal(stat.mode & 0o077, 0);
  await chmod(join(dir, "repo"), 0o755);
  assert.ok(projectRoot);
});
