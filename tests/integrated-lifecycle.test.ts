import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { type TestContext, test } from "node:test";
import type { PaseoApi } from "@getpaseo/client";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import contribute from "../index.server";
import { prepareProfiles, projectRoot } from "../scripts/profiles.mjs";
import { runVerification } from "../server/evidence.mjs";
import { AllianceRuntime } from "../server/runtime";
import { newTurn } from "../server/store";
import { temporary } from "./temp";

const journey = {
  outcome: "The combined result can be read",
  journey: "Read the delivered file and assert its content",
  reviewer: "Human",
  remaining: [],
};

async function fixture(t: TestContext) {
  const root = await temporary("alliance-integrated-lifecycle-");
  const home = join(root, "home");
  const parent = join(root, "parent");
  const child = join(root, "child");
  for (const cwd of [parent, child]) {
    await mkdir(cwd);
    await writeFile(join(cwd, "result.txt"), "delivered");
  }
  await prepareProfiles({
    home,
    isolatedRoot: join(root, "profiles"),
    executables: {
      codex: "/usr/bin/false",
      claude: "/usr/bin/false",
      pi: "/usr/bin/false",
    },
  });
  const runtime = await new AllianceRuntime(home).ready();
  t.after(() => runtime.close());
  const archived: string[] = [];
  let onRefresh: (id: string) => void | Promise<void> = () => {};
  let onList = () => {};
  let status = "idle";
  const api = {
    workspaces: {
      ref: () => ({ refresh: async () => null }),
      open: async () => ({
        id: "workspace",
        refresh: async () => ({ title: null }),
        setTitle: async () => ({}),
      }),
    },
    agents: {
      list: async () => {
        onList();
        return { entries: [] };
      },
      ref: (id: string) => ({
        refresh: async () => {
          await onRefresh(id);
          return {
            agent: {
              status,
              archivedAt: runtime.store.member(id)?.archivedAt ?? null,
              pendingPermissions: [],
            },
          };
        },
        archive: async () => {
          archived.push(id);
        },
      }),
    },
  } as unknown as PaseoApi;
  const room = await runtime.createRoom(
    { cwd: parent, title: "Integration", mission: "Deliver both parts" },
    api,
  );
  for (const [id, cwd, role, parentId] of [
    ["parent", parent, "lead", null],
    ["child", child, "peer", "parent"],
  ] as const)
    runtime.store.saveMember({
      id,
      cwd,
      role,
      parentId,
      roomId: room.id,
      provider: `alliance-codex-${role}`,
      assignment: join(root, `${id}-assignment.md`),
      lastOutcome: "completed",
      lastTurnId: `${id}-turn`,
      resultPath: null,
      decision: "open",
      decisionEvidence: null,
      launchKey: null,
      launchHash: null,
    });
  let run = 0;
  const verify = (cwd: string, kind: "runtime" | "test") =>
    runVerification({
      cwd,
      output: join(root, `proof-${++run}`),
      inputs: ["result.txt"],
      kind,
      scenario: "Read delivered result",
      command: [
        process.execPath,
        "-e",
        "require('assert/strict').equal(require('fs').readFileSync('result.txt','utf8'),'delivered')",
      ],
    });
  const childProof = await verify(child, "test");
  const acceptChild = () =>
    runtime.disposition(
      "child",
      "accepted",
      childProof.report.candidate.digest,
      childProof.path,
      undefined,
      null,
    );
  await acceptChild();
  runtime.store.updateMember("child", { archivedAt: new Date().toISOString() });
  const parentProof = await verify(parent, "runtime");
  const plan = {
    version: 1,
    children: [
      {
        agentId: "child",
        candidate: childProof.report.candidate.digest,
        method: "files",
        reason: "Reviewed delivery from the child checkout",
        paths: [{ source: "result.txt", target: "result.txt" }],
      },
    ],
  };
  const acceptParent = (integration: unknown = plan) =>
    runtime.disposition(
      "parent",
      "accepted",
      parentProof.report.candidate.digest,
      parentProof.path,
      journey,
      null,
      api,
      integration,
    );
  return {
    runtime,
    parent,
    child,
    api,
    archived,
    acceptChild,
    acceptParent,
    plan,
    parentProof,
    onList: (callback: () => void) => {
      onList = callback;
    },
    status: (value: string) => {
      status = value;
    },
    onRefresh: (callback: (id: string) => void | Promise<void>) => {
      onRefresh = callback;
    },
  };
}

test("product disposition records archived child contributions and clears its dependency proof on new work", async (t) => {
  const f = await fixture(t);
  await f.acceptParent();
  const parent = f.runtime.store.member("parent");
  assert(parent?.decisionEvidence && parent.decisionIntegration);
  const disposition = JSON.parse(await readFile(parent.decisionEvidence, "utf8"));
  assert.equal(disposition.integration.contributors[0].agentId, "child");
  assert.equal(disposition.verification.candidate.digest, f.parentProof.report.candidate.digest);
  f.runtime.store.updateMember("parent", newTurn("rework"));
  assert.equal(f.runtime.store.member("parent")?.decisionIntegration, undefined);
});

test("product acceptance refuses an omitted child while technical acceptance remains available", async (t) => {
  const f = await fixture(t);
  await assert.rejects(f.acceptParent({ version: 1, children: [] }), /merge|mapping|contribution|non-Git/i);
  await f.runtime.disposition(
    "parent",
    "accepted",
    f.parentProof.report.candidate.digest,
    f.parentProof.path,
    undefined,
    null,
    f.api,
  );
  assert.equal(f.runtime.store.member("parent")?.decisionScope, "technical");
  assert.equal(f.runtime.store.member("parent")?.decisionIntegration, undefined);
});

test("a child decision changing during parent acceptance prevents committing the stale product proof", async (t) => {
  const f = await fixture(t);
  let reads = 0;
  f.onRefresh((id) => {
    if (id === "parent" && ++reads === 2) {
      const child = f.runtime.store.member("child");
      assert(child);
      f.runtime.store.updateMember("child", { decisionEvidence: `${child.decisionEvidence}.replacement` });
    }
  });
  await assert.rejects(f.acceptParent(), /contribut|integration|changed/i);
  assert.equal(f.runtime.store.member("parent")?.decision, "open");
});

test("candidate or evidence mutation during final native readback cannot record a product acceptance", async (t) => {
  for (const change of ["candidate", "evidence"] as const)
    await t.test(change, async (t) => {
      const f = await fixture(t);
      const childDecision = f.runtime.store.member("child")?.decisionEvidence;
      assert(childDecision);
      let reads = 0;
      f.onRefresh(async (id) => {
        if (id === "parent" && ++reads === 2)
          await writeFile(
            change === "candidate" ? join(f.parent, "result.txt") : childDecision,
            "regression",
          );
      });
      await assert.rejects(f.acceptParent(), /changed|candidate|stale|artifact/i);
      assert.equal(f.runtime.store.member("parent")?.decision, "open");
      const decisions = await Promise.all(
        (await readdir(dirname(childDecision)))
          .filter((name) => name.endsWith(".json"))
          .map((name) => readFile(join(dirname(childDecision), name), "utf8")),
      );
      assert.ok(
        !decisions.some((text) => text.includes('"agentId": "parent"')),
        "failed review must not be shown as a historical acceptance",
      );
    });
});

test("Commit 2: accept --dry-run and real accept share one multi-blocker collector, report actionable fixes, and leave store/files untouched on dry-run", async (t) => {
  const f = await fixture(t);
  const room = f.runtime.store.rooms()[0];
  assert(room);

  // Add a second accepted Git child with no --base contribution scope so multiple child blockers coexist.
  const gitRepo = join(f.parent, "..", "git-child");
  await mkdir(gitRepo);
  const { execFileSync } = await import("node:child_process");
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: gitRepo });
  git("init", "-q");
  await writeFile(join(gitRepo, "part2.txt"), "v1\n");
  git("add", ".");
  git("commit", "-qm", "init");
  const scopelessProof = await runVerification({
    cwd: gitRepo,
    output: join(f.parent, "..", "proof-scopeless"),
    kind: "test",
    scenario: "scopeless-git-child",
    command: [process.execPath, "-e", "process.exit(0)"],
  });
  f.runtime.store.saveMember({
    id: "child-scopeless",
    cwd: gitRepo,
    role: "peer",
    parentId: "parent",
    roomId: room.id,
    provider: "alliance-codex-peer",
    assignment: join(f.parent, "..", "child-scopeless-assignment.md"),
    lastOutcome: "completed",
    lastTurnId: "sc-turn-1",
    resultPath: null,
    decision: "open",
    decisionEvidence: null,
    launchKey: null,
    launchHash: null,
  });
  await f.runtime.disposition(
    "child-scopeless",
    "accepted",
    scopelessProof.report.candidate.digest,
    scopelessProof.path,
    undefined,
    null,
  );

  // Mutate parent's result.txt AFTER parentProof was captured:
  // This simultaneously triggers:
  //  (1) parent candidate stale (result.txt digest mismatch + rerun verify command),
  //  (2) child-scopeless missing contribution scope (rerun verify --base), AND
  //  (3) child integrated output result.txt changed from accepted bytes (with actionable supersession/restore guidance).
  await writeFile(join(f.parent, "result.txt"), "mutated-after-verify");

  const dispositionsDir = join(room.artifacts, "dispositions");
  const beforeFiles = (await readdir(dispositionsDir).catch(() => [])).sort();
  const beforeParent = structuredClone(f.runtime.store.member("parent"));

  const dryFailed = await f.runtime.disposition(
    "parent",
    "accepted",
    f.parentProof.report.candidate.digest,
    f.parentProof.path,
    journey,
    null,
    f.api,
    f.plan,
    undefined,
    { dryRun: true },
  );
  assert.equal(dryFailed.saved, false);
  assert.equal(dryFailed.dryRun, true);
  assert.equal(dryFailed.ok, false);
  assert(Array.isArray(dryFailed.blockers));
  assert.ok(
    dryFailed.blockers.length >= 3,
    `expected >=3 simultaneous blockers, got ${dryFailed.blockers.length}: ${JSON.stringify(dryFailed.blockers)}`,
  );
  assert.ok(
    dryFailed.blockers.some(
      (b: string) => /Candidate changed or evidence is stale/.test(b) && b.includes("result.txt"),
    ),
  );
  assert.ok(dryFailed.blockers.some((b: string) => b.includes("child-scopeless") && /verify --base/.test(b)));
  assert.ok(
    dryFailed.blockers.some(
      (b: string) =>
        /Integrated output result\.txt changed or is missing from accepted child child/.test(b) &&
        /supersession|--integration|close/.test(b),
    ),
  );

  // Store and dispositions directory MUST be 100% untouched after failed dry-run.
  assert.deepEqual(f.runtime.store.member("parent"), beforeParent);
  assert.deepEqual((await readdir(dispositionsDir).catch(() => [])).sort(), beforeFiles);

  // Real accept MUST fail with the EXACT same blocker list from the shared collector.
  await assert.rejects(f.acceptParent(), (err: unknown) => {
    assert(err instanceof Error);
    for (const blocker of dryFailed.blockers as string[]) {
      assert.ok(
        err.message.includes(blocker),
        `real accept missing blocker "${blocker}" in:\n${err.message}`,
      );
    }
    return true;
  });

  // Resolve all blockers (restore result.txt and close out child-scopeless? Close refuses accepted, so re-verify & re-accept with --base + files mapping, or test clean state on fresh fixture).
  await writeFile(join(f.parent, "result.txt"), "delivered");
  await writeFile(join(gitRepo, "part2.txt"), "v2\n");
  git("add", ".");
  git("commit", "-qm", "v2");
  const baseSha = execFileSync("git", ["rev-parse", "HEAD~1"], { cwd: gitRepo, encoding: "utf8" }).trim();
  const scopedProof = await runVerification({
    cwd: gitRepo,
    output: join(f.parent, "..", "proof-scoped"),
    kind: "test",
    base: baseSha,
    scenario: "scoped-git-child",
    command: [process.execPath, "-e", "process.exit(0)"],
  });
  await writeFile(join(f.parent, "part2.txt"), "v2\n");
  const freshParentProof = await runVerification({
    cwd: f.parent,
    output: join(f.parent, "..", "proof-parent-clean"),
    inputs: ["result.txt", "part2.txt"],
    kind: "runtime",
    scenario: "Read combined delivery",
    command: [process.execPath, "-e", "process.exit(0)"],
  });
  await f.runtime.disposition(
    "child-scopeless",
    "accepted",
    scopedProof.report.candidate.digest,
    scopedProof.path,
    undefined,
    null,
  );
  const fullPlan = {
    version: 1,
    children: [
      ...f.plan.children,
      {
        agentId: "child-scopeless",
        candidate: scopedProof.report.candidate.digest,
        method: "files",
        reason: "Copied part2.txt into non-git parent",
        paths: [{ source: "part2.txt", target: "part2.txt" }],
      },
    ],
  };
  const beforeCleanDryFiles = (await readdir(dispositionsDir).catch(() => [])).sort();
  const dryOk = await f.runtime.disposition(
    "parent",
    "accepted",
    freshParentProof.report.candidate.digest,
    freshParentProof.path,
    journey,
    null,
    f.api,
    fullPlan,
    undefined,
    { dryRun: true },
  );
  assert.deepEqual(dryOk, { saved: false, dryRun: true, ok: true, blockers: [] });
  assert.equal(f.runtime.store.member("parent")?.decision, "open", "passing dry-run must not mutate store");
  assert.deepEqual(
    (await readdir(dispositionsDir).catch(() => [])).sort(),
    beforeCleanDryFiles,
    "passing dry-run must not write disposition files",
  );

  // Real accept with the exact same arguments now succeeds.
  const realOk = await f.runtime.disposition(
    "parent",
    "accepted",
    freshParentProof.report.candidate.digest,
    freshParentProof.path,
    journey,
    null,
    f.api,
    fullPlan,
  );
  assert.equal(realOk.saved, true);
  assert.equal(f.runtime.store.member("parent")?.decision, "accepted");
});

test("Commit 2b: CLI accept --dry-run uses dedicated members.accept_check RPC so older daemons fail closed instead of recording a real acceptance", async (t) => {
  const f = await fixture(t);
  const home = f.runtime.home;
  const rootDir = dirname(f.parent);

  // 1. Plugin server registers members.accept_check and routes it to the dry-run blocker collector without mutating.
  type RpcHandler = (input: unknown, ctx: { paseo?: PaseoApi }) => Promise<unknown>;
  const rpcHandlers = new Map<string, RpcHandler>();
  const dispose = contribute({
    registerProvider() {},
    registerUsageSource() {},
    registerSettings: () => ({
      read: async () => ({ status: "ready", values: { home } }),
      subscribe: () => () => {},
    }),
    handle: (def: { name: string }, handler: RpcHandler) => rpcHandlers.set(def.name, handler),
    addHook() {},
  } as unknown as PluginServerContext);
  t.after(() => dispose());

  const dispositionsDir = join(f.runtime.store.rooms()[0]!.artifacts, "dispositions");
  const beforeDispositions = await readdir(dispositionsDir).catch(() => []);
  const acceptCheckHandler = rpcHandlers.get("members.accept_check");
  assert.ok(acceptCheckHandler, "plugin must register members.accept_check");
  const checkBlocked = (await acceptCheckHandler(
    {
      agentId: "parent",
      candidate: f.parentProof.report.candidate.digest,
      evidence: f.parentProof.path,
      product: journey,
      actorId: null,
    },
    { paseo: f.api },
  )) as { saved: boolean; dryRun: boolean; ok: boolean; blockers: string[] };
  assert.equal(checkBlocked.saved, false);
  assert.equal(checkBlocked.dryRun, true);
  assert.equal(checkBlocked.ok, false);
  assert.ok(checkBlocked.blockers.length >= 1, "members.accept_check returns collected blockers");

  const checkClean = (await acceptCheckHandler(
    {
      agentId: "parent",
      candidate: f.parentProof.report.candidate.digest,
      evidence: f.parentProof.path,
      product: journey,
      integration: f.plan,
      actorId: null,
    },
    { paseo: f.api },
  )) as { saved: boolean; dryRun: boolean; ok: boolean; blockers: string[] };
  assert.deepEqual(checkClean, { saved: false, dryRun: true, ok: true, blockers: [] });
  const afterDispositions = await readdir(dispositionsDir).catch(() => []);
  assert.deepEqual(
    afterDispositions,
    beforeDispositions,
    "members.accept_check must write zero dispositions",
  );
  const verifyStore = await new AllianceRuntime(home).ready();
  t.after(() => verifyStore.close());
  assert.equal(verifyStore.store.member("parent")?.decision, "open", "members.accept_check must not mutate");

  // 2. Spawn real scripts/cli.mjs `accept ... --dry-run` against a simulated older 0.2.8 daemon that ONLY
  //    knows `members.disposition` (would silently strip `dryRun` and mutate if called!).
  const paseoHome = join(rootDir, "paseo-home");
  await mkdir(paseoHome, { recursive: true });
  await writeFile(join(home, "installation.json"), JSON.stringify({ version: "0.2.8", paseoHome }));
  await writeFile(join(paseoHome, "config.json"), JSON.stringify({ daemon: { listen: "127.0.0.1:9" } }));
  const callsPath = join(rootDir, "rpc-calls.jsonl");
  const loader = join(rootDir, "loader.mjs");
  await writeFile(
    loader,
    `export async function resolve(specifier, context, next) {
      if (specifier === './command-client.mjs') return { url: new URL('./client.mjs', import.meta.url).href, shortCircuit: true };
      return next(specifier, context);
    }`,
  );
  await writeFile(
    join(rootDir, "client.mjs"),
    `import { appendFileSync } from 'node:fs';
    export function commandClient() {
      return {
        connect: async () => {},
        close: async () => {},
        invokePluginRpc: async (_plugin, method, input) => {
          appendFileSync(${JSON.stringify(callsPath)}, JSON.stringify({ method, input }) + '\\n');
          if (method === 'members.disposition') {
            return { saved: true, decidedBy: input.actorId ?? null };
          }
          throw new Error('Unknown plugin RPC method: ' + method);
        },
      };
    }`,
  );
  const journeyFile = join(rootDir, "journey.json");
  await writeFile(journeyFile, JSON.stringify(journey));

  const legacyRes = spawnSync(
    process.execPath,
    [
      "--loader",
      loader,
      join(projectRoot, "scripts/cli.mjs"),
      "accept",
      "--agent",
      "parent",
      "--report",
      f.parentProof.path,
      "--product",
      journeyFile,
      "--dry-run",
    ],
    {
      cwd: projectRoot,
      encoding: "utf8",
      env: { ...process.env, ALLIANCE_WORK_HOME: home },
    },
  );
  assert.notEqual(legacyRes.status, 0, "dry-run against pre-accept_check daemon must fail closed");
  const recordedCalls = (await readFile(callsPath, "utf8"))
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { method: string });
  assert.deepEqual(
    recordedCalls.map((c) => c.method),
    ["members.accept_check"],
    "CLI --dry-run must NEVER invoke members.disposition",
  );
});
