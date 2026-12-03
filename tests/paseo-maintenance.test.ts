import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { cp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join, relative } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { createPaseoApi } from "@getpaseo/client";
import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { activate, installation, pauseScheduler, resumeScheduler } from "../scripts/maintenance.mjs";
import { instanceState, paseo, requireIdle, schedulerPausedAt, verifyRuntime } from "../scripts/paseo.mjs";
import { loadManifest, projectRoot } from "../scripts/profiles.mjs";
import { runVerification } from "../server/evidence.mjs";
import { temporary } from "./temp";

test("native Paseo switches release roots and restores the previous plugin after failed activation", {
  skip: process.env.ALLIANCE_NATIVE_PASEO_TESTS !== "1",
  // About 150 s on an idle host; four activations each typecheck and one waits out Paseo's 30 s
  // initialize deadline, so a loaded host takes far longer.
  timeout: 600000,
}, async (t) => {
  const dir = await temporary("alliance-paseo-maintenance-");
  const home = join(dir, "home"),
    paseoHome = join(dir, "paseo");
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert(address && typeof address !== "string");
  const port = address.port;
  await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  t.after(async () => {
    const state = await instanceState(paseoHome);
    if (state?.localDaemon === "running") {
      requireIdle(paseoHome);
      paseo(["daemon", "stop"], paseoHome);
    }
    await rm(dir, { recursive: true, force: true });
  });
  const options = {
    home,
    paseoHome,
    port,
    binDir: join(dir, "bin"),
    isolatedRoot: join(dir, "roles"),
    authFrom: undefined,
  };
  if (process.env.ALLIANCE_TEST_DAEMON_CLI) {
    await mkdir(paseoHome, { recursive: true });
    await writeFile(
      join(paseoHome, "config.json"),
      JSON.stringify({
        version: 1,
        daemon: { listen: `127.0.0.1:${port}`, relay: { enabled: false } },
        features: { webUi: { enabled: true } },
      }),
    );
    await writeFile(
      join(paseoHome, "alliance-instance.json"),
      JSON.stringify({ allianceHome: home, root: projectRoot }),
    );
    execFileSync(
      process.execPath,
      [process.env.ALLIANCE_TEST_DAEMON_CLI, "daemon", "start", "--home", paseoHome],
      { timeout: 30000 },
    );
  }
  await activate(options);
  // Exercise native hooks, not just the runtime class: opening an Alliance profile is enough.
  const client = new DaemonClient({
    url: `ws://127.0.0.1:${port}/ws`,
    clientId: "alliance-room-test",
    connectTimeoutMs: 10000,
  });
  const api = createPaseoApi(client);
  let createdId = "";
  try {
    await client.connect();
    if (!process.env.ALLIANCE_TEST_DAEMON_CLI) {
      const features = client.getLastServerInfoMessage()?.features as { idleAccountSwitch?: boolean };
      assert.equal(features.idleAccountSwitch, true, "fresh native daemon advertises guarded retirement");
      const native = client as unknown as {
        retireIdleAgentRuntime(id: string, at: string): Promise<{ runtimeRetired?: boolean }>;
      };
      assert.equal(
        (await native.retireIdleAgentRuntime("missing-agent", new Date().toISOString())).runtimeRetired,
        false,
        "an unknown session is not created, unarchived or reloaded",
      );
    }
    const cwd = join(dir, "auto-room");
    await mkdir(cwd);
    execFileSync("git", ["init", "-q", cwd]);
    await writeFile(join(cwd, "result.txt"), "candidate");
    const skillDir = join(cwd, ".agents/skills/design-review");
    await mkdir(skillDir, { recursive: true });
    await writeFile(
      join(skillDir, "SKILL.md"),
      "---\nname: design-review\ndescription: Review interface usability.\n---\nInspect the interface.\n",
    );
    const skillBefore = (await client.invokePluginRpc("alliance-work", "skills.read", { cwd })) as {
      revision: string;
      available: { name: string }[];
    };
    assert.equal(skillBefore.available[0].name, "design-review");
    const skillSaved = (await client.invokePluginRpc("alliance-work", "skills.save", {
      cwd,
      revision: skillBefore.revision,
      selected: [".agents/skills/design-review"],
    })) as { revision: string; selected: string[] };
    assert.deepEqual(skillSaved.selected, [".agents/skills/design-review"]);
    await assert.rejects(
      client.invokePluginRpc("alliance-work", "skills.save", {
        cwd,
        revision: skillBefore.revision,
        selected: [],
      }),
      /changed/,
    );
    await client.invokePluginRpc("alliance-work", "skills.save", {
      cwd,
      revision: skillSaved.revision,
      selected: [],
    });
    assert.match(await readFile(join(skillDir, "SKILL.md"), "utf8"), /Inspect the interface/);
    const before = (await client.invokePluginRpc("alliance-work", "rooms.list", {})) as {
      rooms: { id: string; cwd: string }[];
    };
    const workspace = await api.workspaces.open(cwd);
    // Native create_agent takes any model and effort the role's live catalog offers.
    const flexibleLead = await workspace.agents.create({
      title: "Docs review",
      config: { provider: "alliance-codex-lead/gpt-6.1-sol", thinkingOptionId: "xhigh" },
    });
    const flexibleSnapshot = (await flexibleLead.refresh())?.agent;
    assert.match(flexibleSnapshot?.title ?? "", /^\[lead\] \[[^\]]+\] Docs review$/u);
    const namedLead = await workspace.agents.create({
      title: "[hq] [ExampleApp] C20 docs",
      config: { provider: "alliance-codex-lead/gpt-6-astra", thinkingOptionId: "medium" },
    });
    assert.equal((await namedLead.refresh())?.agent.title, "[lead] [ExampleApp] C20 docs");
    await namedLead.archive();

    assert.equal(flexibleSnapshot?.model, "gpt-6.1-sol");
    assert.equal(flexibleSnapshot?.thinkingOptionId, "xhigh");
    await flexibleLead.detach();
    await flexibleLead.archive();
    const premiumPeer = await workspace.agents.create({
      config: { provider: "alliance-codex-peer/gpt-6-astra", thinkingOptionId: "xhigh" },
    });
    const premiumSnapshot = (await premiumPeer.refresh())?.agent;
    assert.equal(premiumSnapshot?.model, "gpt-6-astra");
    assert.equal(premiumSnapshot?.thinkingOptionId, "xhigh");
    await premiumPeer.detach();
    await premiumPeer.archive();
    const policyRooms = (await client.invokePluginRpc("alliance-work", "rooms.list", {})) as {
      rooms: { id: string; cwd: string }[];
    };
    const policyRoomId = policyRooms.rooms.find((room) => room.cwd === cwd)?.id;
    assert(policyRoomId);
    const created = await workspace.agents.create({
      title: "Room lifecycle test",
      config: { provider: "alliance-codex-hq/gpt-6.1-sol" },
    });
    createdId = created.id;
    await created.detach();
    assert.equal(requireIdle(paseoHome).agents, 1, "Idle readback must include detached native sessions");
    const after = (await client.invokePluginRpc("alliance-work", "rooms.list", {})) as {
      rooms: { id: string; cwd: string; artifacts: string }[];
      members: { id: string; assignment: string }[];
    };
    assert.equal(after.rooms.length, before.rooms.length + 1);
    assert(after.members.some((member) => member.id === created.id));
    // A finished watcher round names the daemon it connected to (agents are told how sends
    // behave on it) and no failed sweep.
    const daemonVersion = (await instanceState(paseoHome))?.daemonVersion;
    type Health = { checkedAt: string | null; error: string | null; daemon?: unknown };
    let health: Health | undefined;
    for (let i = 0; i < 40; i++) {
      health = (
        (await client.invokePluginRpc("alliance-work", "rooms.list", {})) as { watcherHealth: Health }
      ).watcherHealth;
      if (health.daemon && Date.now() - Date.parse(health.checkedAt ?? "") > 5000) break;
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    assert.deepEqual(health && { error: health.error, daemon: health.daemon }, {
      error: null,
      daemon: { version: daemonVersion, agentMessageProvenance: !String(daemonVersion).startsWith("0.11.") },
    });
    // A waiting update pauses scheduled prompts for an activation attempt, then waits for a round
    // that began after the pause; that round reports the pause.
    const since = await pauseScheduler(home);
    try {
      assert.equal(await schedulerPausedAt(paseoHome, since), true);
      for (let i = 0; i < 10 && !health?.error; i++)
        health = (
          (await client.invokePluginRpc("alliance-work", "rooms.list", {})) as { watcherHealth: Health }
        ).watcherHealth;
      assert.match(health?.error ?? "", /Maintenance lock held/);
    } finally {
      await resumeScheduler(home);
    }
    // Ownership must cross the real plugin RPC without starting a model turn.
    const handoff = join(dir, "handoff.md");
    await writeFile(handoff, "Fixture: Human retains responsibility for acceptance.");
    await client.invokePluginRpc("alliance-work", "members.owner", {
      agentId: created.id,
      ownerId: null,
      revision: 0,
      evidence: handoff,
    });
    const adopted = (await client.invokePluginRpc("alliance-work", "rooms.list", {})) as {
      members: { id: string; ownerRevision: number; ownerId: string | null }[];
    };
    const adoptedMember = adopted.members.find((m) => m.id === created.id);
    assert(adoptedMember);
    assert.equal(adoptedMember.ownerRevision, 1);
    assert.equal(adoptedMember.ownerId, null);
    assert.equal((await created.refresh())?.agent.status, "idle");

    await client.invokePluginRpc("alliance-work", "obligations.add", {
      key: "native-obligation",
      roomId: policyRoomId,
      ownerId: created.id,
      assignment: handoff,
      authority: "Fixture permits metadata only",
      nextAction: "Read activated policy",
      closeWhen: "Scope verified",
      conditions: [{ id: "loaded", requires: "Activation readback" }],
    });
    const recovered = (await client.invokePluginRpc("alliance-work", "obligations.list", {
      ownerId: created.id,
    })) as { key: string; blockedOn: string[] }[];
    assert.equal(recovered[0].key, "native-obligation");
    assert.equal(recovered[0].blockedOn.length, 1);
    await client.invokePluginRpc("alliance-work", "obligations.action", {
      key: "native-obligation",
      ownerId: created.id,
      revision: 1,
      action: "handoff",
      nextOwnerId: null,
      evidence: handoff,
    });
    const history = (await client.invokePluginRpc("alliance-work", "obligations.history", {
      key: "native-obligation",
    })) as { ownerId: string | null }[];
    assert.equal(history.length, 2);
    assert.equal(history[1].ownerId, null);
    assert.equal((await created.refresh())?.agent.status, "idle");

    // Inside an agent session the CLI uses the session's Paseo identity for lean v0.3 coordination.
    const asAgent = (...args: string[]) =>
      spawnSync(process.execPath, [join(projectRoot, "scripts/cli.mjs"), ...args, "--home", home], {
        encoding: "utf8",
        timeout: 30000,
        env: { ...process.env, PASEO_AGENT_ID: created.id, ALLIANCE_BOUND_ROOM: policyRoomId },
      });
    const handedBack = asAgent("handback", "--phase", "review", "--reason", "Native fixture ready");
    assert.equal(handedBack.status, 0, handedBack.stderr);
    const hbOn = asAgent("heartbeat", "--every", "10", "--max-ticks", "2");
    assert.equal(hbOn.status, 0, hbOn.stderr);
    const leanState = (await client.invokePluginRpc("alliance-work", "rooms.list", {})) as {
      members: { id: string; handbackPhase?: string; handbackReason?: string }[];
      heartbeats: { agentId: string; everyMinutes: number; maxTicks: number }[];
    };
    const leanMember = leanState.members.find((m) => m.id === created.id);
    assert.equal(leanMember?.handbackPhase, "review");
    assert.equal(leanMember?.handbackReason, "Native fixture ready");
    const leanHb = leanState.heartbeats.find((h) => h.agentId === created.id);
    assert.deepEqual(leanHb && [leanHb.everyMinutes, leanHb.maxTicks], [10, 2]);
    const hbOff = asAgent("heartbeat", "off");
    assert.equal(hbOff.status, 0, hbOff.stderr);
    const afterHbOff = (await client.invokePluginRpc("alliance-work", "rooms.list", {})) as {
      heartbeats: { agentId: string }[];
    };
    assert.equal(
      afterHbOff.heartbeats.some((h) => h.agentId === created.id),
      false,
    );
    for (const removed of [
      ["autonomy", "checkpoint"],
      ["jobs", "track"],
      ["wait", "--minutes", "5"],
    ]) {
      const rejected = asAgent(...removed);
      assert.notEqual(rejected.status, 0, `removed command ${removed[0]} must exit non-zero`);
    }
    const nativeAssignment = after.members.find((member) => member.id === created.id)?.assignment;
    assert(nativeAssignment);
    assert((await readFile(nativeAssignment, "utf8")).includes(created.id));
    await writeFile(
      join(cwd, "verify.mjs"),
      "import assert from 'node:assert/strict';\nimport {readFile} from 'node:fs/promises';\nassert.equal(await readFile('result.txt','utf8'),'candidate');\n",
    );
    const proof = JSON.parse(
      execFileSync(
        process.execPath,
        [
          join(projectRoot, "scripts/cli.mjs"),
          "verify",
          "--project",
          cwd,
          "--output",
          join(dir, "native-proof"),
          "--scenario",
          "readback",
          "--",
          process.execPath,
          "verify.mjs",
        ],
        { encoding: "utf8", timeout: 30000 },
      ),
    );
    assert.equal(proof.verdict, "PASS");
    const disposition = {
      agentId: created.id,
      decision: "accepted",
      candidate: proof.candidate,
      evidence: proof.report,
      actorId: null,
    };
    // A pre-0.1.16 CLI sends no actor. The plugin answers with the current command, not a schema error.
    const { actorId: _human, ...legacy } = disposition;
    await assert.rejects(
      client.invokePluginRpc("alliance-work", "members.disposition", legacy),
      /older than 0\.1\.16.*Run the same command with/s,
    );
    assert.deepEqual(
      JSON.parse(
        execFileSync(
          process.execPath,
          [
            join(projectRoot, "scripts/cli.mjs"),
            "accept",
            "--home",
            home,
            "--agent",
            created.id,
            "--report",
            proof.report,
          ],
          { encoding: "utf8", timeout: 30000 },
        ),
      ),
      {
        saved: true,
        decisionActor: { kind: "human", role: null, harness: null, model: null },
        decidedBy: null,
        decisionActorLabel: "Human",
      },
    );
    const analysisRoot = join(after.rooms.find((room) => room.cwd === cwd)!.artifacts, "analysis-fixture");
    await mkdir(analysisRoot, { recursive: true });
    await writeFile(join(analysisRoot, "finding.txt"), "bounded analysis evidence\n");
    const analysisProof = await runVerification({
      cwd: analysisRoot,
      output: join(dir, "analysis-proof"),
      kind: "analysis",
      inputs: ["finding.txt"],
      scenario: "native analysis acceptance",
      command: [process.execPath, "-e", "require('fs').readFileSync('finding.txt')"],
    });
    const analysisAccepted = spawnSync(
      process.execPath,
      [
        join(projectRoot, "scripts/cli.mjs"),
        "accept",
        "--home",
        home,
        "--agent",
        created.id,
        "--report",
        analysisProof.path,
        "--analysis-root",
        analysisRoot,
      ],
      { encoding: "utf8", timeout: 30000 },
    );
    assert.equal(analysisAccepted.status, 0, analysisAccepted.stderr);
    assert.deepEqual(JSON.parse(analysisAccepted.stdout), {
      saved: true,
      decisionActor: { kind: "human", role: null, harness: null, model: null },
      decidedBy: null,
      decisionActorLabel: "Human",
    });
    await writeFile(join(cwd, "result.txt"), "changed candidate");
    await assert.rejects(
      client.invokePluginRpc("alliance-work", "members.disposition", disposition),
      /changed|stale/,
    );
    const again = (await client.invokePluginRpc("alliance-work", "rooms.create", { cwd })) as { id: string };
    assert.equal(again.id, after.rooms.find((room) => room.cwd === cwd)?.id);
    const final = (await client.invokePluginRpc("alliance-work", "rooms.list", {})) as { rooms: unknown[] };
    assert.equal(final.rooms.length, after.rooms.length);
    // Exercise integrated acceptance through Paseo's compiled plugin, including its synchronous
    // final guard. This is native protocol evidence; the file driver does not claim a model journey.
    const childCwd = join(dir, "contribution");
    await mkdir(childCwd);
    execFileSync("git", ["init", "-q", childCwd]);
    execFileSync(
      "git",
      [
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.invalid",
        "commit",
        "--allow-empty",
        "-qm",
        "base",
      ],
      { cwd: childCwd },
    );
    await writeFile(join(childCwd, "result.txt"), "candidate");
    const childWorkspace = await api.workspaces.open(childCwd);
    const child = await childWorkspace.agents.create({
      config: { provider: "alliance-codex-peer/gpt-6.1-sol", thinkingOptionId: "high" },
    });
    await child.detach();
    await client.invokePluginRpc("alliance-work", "members.owner", {
      agentId: child.id,
      ownerId: created.id,
      revision: 0,
      evidence: handoff,
    });
    const command = [
      process.execPath,
      "-e",
      "require('assert/strict').equal(require('fs').readFileSync('result.txt','utf8'),'candidate')",
    ];
    const childProof = await runVerification({
      cwd: childCwd,
      output: join(dir, "contribution-proof"),
      base: "HEAD",
      scenario: "Native contribution file readback",
      command,
    });
    await client.invokePluginRpc("alliance-work", "members.disposition", {
      agentId: child.id,
      actorId: null,
      decision: "accepted",
      evidence: childProof.path,
      candidate: childProof.report.candidate.digest,
    });
    await child.archive();
    await writeFile(join(cwd, "result.txt"), "candidate");
    const integrated = await runVerification({
      cwd,
      output: join(dir, "integrated-proof"),
      kind: "runtime",
      scenario: "Native integrated file readback",
      command,
    });
    const productDecision = {
      agentId: created.id,
      actorId: null,
      decision: "accepted",
      evidence: integrated.path,
      candidate: integrated.report.candidate.digest,
      product: {
        outcome: "Integrated file is readable",
        journey: "Read copied child output through the filesystem",
        reviewer: "Native test driver",
        remaining: ["No model or UI journey claimed"],
      },
    };
    await assert.rejects(
      client.invokePluginRpc("alliance-work", "members.disposition", productDecision),
      /files mapping/,
    );
    assert.deepEqual(
      await client.invokePluginRpc("alliance-work", "members.disposition", {
        ...productDecision,
        integration: {
          version: 1,
          children: [
            {
              agentId: child.id,
              candidate: childProof.report.candidate.digest,
              method: "files",
              reason: "Fixture copies the reviewed output",
              paths: [{ source: "result.txt", target: "result.txt" }],
            },
          ],
        },
      }),
      {
        saved: true,
        decisionActor: { kind: "human", role: null, harness: null, model: null },
        decidedBy: null,
      },
    );
    const integratedState = (await client.invokePluginRpc("alliance-work", "rooms.list", {})) as {
      members: { id: string; decisionScope: string; decisionEvidence: string }[];
    };
    const accepted = integratedState.members.find((member) => member.id === created.id);
    assert.equal(accepted?.decisionScope, "product");
    assert(accepted?.decisionEvidence);
    const recorded = JSON.parse(await readFile(accepted.decisionEvidence, "utf8"));
    assert.equal(recorded.integration.contributors[0].agentId, child.id);
    assert.equal(recorded.verification.candidate.digest, integrated.report.candidate.digest);
    await created.archive();
    const allowedLead = await workspace.agents.create({
      config: { provider: "alliance-codex-lead/gpt-6-astra", thinkingOptionId: "high" },
    });
    assert.equal((await allowedLead.refresh())?.agent.thinkingOptionId, "high");
    await allowedLead.detach();
    await allowedLead.archive();
    // The Human's CLI shows the guidance and any list an older release saved, which nothing reads.
    const models = (env: Record<string, string>, ...args: string[]) =>
      execFileSync(
        process.execPath,
        [join(projectRoot, "scripts/cli.mjs"), "models", ...args, "--home", home],
        {
          encoding: "utf8",
          timeout: 30000,
          env: { ...process.env, PASEO_AGENT_ID: "", ALLIANCE_ROLE: "", ALLIANCE_BOUND_ROOM: "", ...env },
        },
      );
    assert.match(models({}, "show"), /# Model routing[\s\S]*No model list saved by an older release/);
    const saved = new DatabaseSync(join(home, "rooms.sqlite"));
    saved
      .prepare("INSERT INTO room_model_policies(roomId,revision,data) VALUES(?,?,?)")
      .run(policyRoomId, 3, JSON.stringify({ leadEffort: "high", routes: [] }));
    saved.close();
    assert.match(models({}, "show"), new RegExp(`ignored: ${policyRoomId} \\(revision 3\\)`));
    // `models reset` is gone: it says so and leaves the saved list for a rollback.
    assert.throws(() => models({}, "reset", "--all"), /removed in 0\.2\.0/);
    assert.match(models({}, "show"), new RegExp(`ignored: ${policyRoomId} \\(revision 3\\)`));
  } finally {
    await api.dispose();
    await client.close();
  }
  const candidate = join(dir, "release candidate");
  await cp(projectRoot, candidate, {
    recursive: true,
    filter: (path) => ![".git", "node_modules", "dist"].includes(relative(projectRoot, path).split("/")[0]),
  });
  await symlink(join(projectRoot, "node_modules"), join(candidate, "node_modules"), "dir");
  const room = join(home, "rooms/preserved/assignment.md");
  await mkdir(join(home, "rooms/preserved"), { recursive: true });
  await writeFile(room, "Keep this assignment through release switches.");
  const auth = join((await loadManifest(home)).profiles["codex-lead"].home, "auth.json");
  await writeFile(auth, "private fixture", { mode: 0o600 });
  await activate({ ...options, root: candidate });
  const current = await installation(home);
  assert.equal(current.root, candidate);
  assert.equal(current.previous.root, projectRoot);
  await verifyRuntime(paseoHome, candidate);
  const status = execFileSync(
    process.execPath,
    [join(candidate, "scripts/cli.mjs"), "status", "--home", home],
    {
      encoding: "utf8",
      timeout: 30000,
    },
  );
  const statusJson = JSON.parse(status.slice(status.indexOf("{"))) as {
    obligations: { key: string; ownerId: string | null; state: string }[];
    members: { id: string; decision: string; decisionScope: string | null }[];
  };
  // Recorded obligations and product decisions survive the release switch intact.
  const retainedObligation = statusJson.obligations.find((o) => o.key === "native-obligation");
  assert.equal(retainedObligation?.state, "open");
  assert.equal(retainedObligation?.ownerId, null);
  const retainedMember = statusJson.members.find((m) => m.id === createdId);
  assert.equal(retainedMember?.decision, "accepted");
  assert.equal(retainedMember?.decisionScope, "product");

  const broken = join(dir, "broken release");
  await cp(candidate, broken, {
    recursive: true,
    filter: (path) => relative(candidate, path) !== "node_modules",
  });
  await symlink(join(projectRoot, "node_modules"), join(broken, "node_modules"), "dir");
  await writeFile(
    join(broken, "index.server.ts"),
    'throw new Error("activation fixture");\n' + (await readFile(join(broken, "index.server.ts"), "utf8")),
  );
  await assert.rejects(activate({ ...options, root: broken }), /Managed files restored/);
  assert.equal((await installation(home)).root, candidate);
  await verifyRuntime(paseoHome, candidate);
  assert.equal(await readFile(auth, "utf8"), "private fixture");
  assert.equal(await readFile(room, "utf8"), "Keep this assignment through release switches.");

  // The candidate's own install, which an older CLI's update runs, collects the releases nothing
  // needs: the superseded ones go, the current, previous and one a process is still using stay.
  const releases = join(home, "releases");
  const stale = join(releases, "v0.0.1-stale");
  const busy = join(releases, "v0.0.2-busy");
  for (const root of [stale, busy]) {
    await mkdir(root, { recursive: true });
    await writeFile(join(root, "package.json"), JSON.stringify({ name: "alliance-work", version: "0.0.0" }));
  }
  const hold = spawn("sleep", ["120"], { cwd: busy, stdio: "ignore" });
  try {
    const printed = execFileSync(
      process.execPath,
      [
        join(candidate, "scripts/cli.mjs"),
        "install",
        "--home",
        home,
        "--paseo-home",
        paseoHome,
        "--port",
        String(port),
        "--bin-dir",
        options.binDir,
        "--isolated-root",
        options.isolatedRoot,
        "--min-age-minutes",
        "0",
      ],
      { encoding: "utf8", timeout: 240000 },
    );
    // The typecheck output precedes the JSON result.
    const installed = JSON.parse(printed.slice(printed.lastIndexOf("\n{\n") + 1));
    assert.deepEqual(installed.releasesRemoved.removed, ["v0.0.1-stale"]);
    assert.equal(existsSync(stale), false);
    assert.equal(existsSync(busy), true);
    assert.equal((await installation(home)).root, `${candidate}/`);
    await verifyRuntime(paseoHome, candidate);
  } finally {
    hold.kill();
  }

  // On a loaded host the plugin child can miss Paseo's 30 s initialize deadline once and load on
  // the next reload (host-alpha, 0.1.53). This release stalls its first load past the deadline.
  const slow = join(dir, "slow release");
  await cp(candidate, slow, {
    recursive: true,
    filter: (path) => relative(candidate, path) !== "node_modules",
  });
  await symlink(join(projectRoot, "node_modules"), join(slow, "node_modules"), "dir");
  const firstLoad = join(dir, "slow-release-loaded");
  await writeFile(
    join(slow, "index.server.ts"),
    `import { existsSync as stalled, writeFileSync as markLoaded } from "node:fs";
if (!stalled(${JSON.stringify(firstLoad)})) {
  markLoaded(${JSON.stringify(firstLoad)}, "");
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 35000);
}
` + (await readFile(join(slow, "index.server.ts"), "utf8")),
  );
  await activate({ ...options, root: slow });
  assert.equal(existsSync(firstLoad), true, "the first load stalled");
  assert.equal((await installation(home)).root, slow);
  await verifyRuntime(paseoHome, slow);
});
