import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { lstat, mkdir, mkdtemp, readFile, readlink, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { PaseoApi } from "@getpaseo/client";
import { AGY_TOKEN, linkAgyAuth, setAgyAuthSource } from "../scripts/agy-auth.mjs";
import { launchPlan } from "../scripts/launch.mjs";
import { findExecutable } from "../scripts/maintenance.mjs";
import { prepareProfiles } from "../scripts/profiles.mjs";
import { nativeChildRefusal } from "../server/native-gate";
import { AllianceRuntime } from "../server/runtime";
import { AGY_KEYCHAIN_DENY, agyCommand, agyEnv } from "../shared/agy-sandbox.mjs";
import { temporary } from "./temp";

test("prepareProfiles builds isolated AGY role homes and native ACP providers", async () => {
  const root = await temporary("alliance-agy-profiles-");
  const home = join(root, "home");
  const manifest = await prepareProfiles({
    home,
    isolatedRoot: join(root, "roles"),
    executables: {
      codex: process.execPath,
      claude: process.execPath,
      pi: process.execPath,
      agy: process.execPath,
    },
  });
  for (const role of ["hq", "supervisor", "lead", "peer", "lens"]) {
    assert.ok(manifest.profiles[`agy-${role}`], `missing agy-${role}`);
  }
  const providers = JSON.parse(await readFile(join(home, "providers.json"), "utf8"));
  assert.equal(providers["alliance-agy-peer"].extends, "acp");
  assert.equal(providers["alliance-agy-peer"].label, "Alliance · agy · peer");
  assert.equal(providers["alliance-agy-peer"].command.at(-1), "acp");
  assert.deepEqual(providers["alliance-agy-peer"].options, {
    clientCapabilities: { terminal: false },
  });
  assert.equal(providers["alliance-agy-lens"].paseoTools.enabled, false);
});

test("AGY sandbox denies macOS Keychain migration, uses SSH_CONNECTION on Linux, and links shared auth without copying", async () => {
  const mac = agyCommand("/usr/local/bin/agy", ["acp", "--stdio"], "darwin");
  assert.equal(mac.executable, "/usr/bin/sandbox-exec");
  assert.deepEqual(mac.args, ["-p", AGY_KEYCHAIN_DENY, "/usr/local/bin/agy", "acp", "--stdio"]);

  const linux = agyCommand("/usr/local/bin/agy", ["acp", "--stdio"], "linux");
  assert.equal(linux.executable, "/usr/local/bin/agy");
  assert.deepEqual(linux.args, ["acp", "--stdio"]);
  assert.ok(agyEnv({}, "linux").SSH_CONNECTION);
  assert.deepEqual(agyEnv({}, "darwin"), {});

  const root = await temporary("alliance-agy-auth-");
  const home = join(root, "home");
  const token = join(root, "shared-token");
  await mkdir(home, { recursive: true });
  await writeFile(token, "synthetic-fixture-not-a-secret\n", { mode: 0o600 });
  await setAgyAuthSource(home, token);

  const profile = { osHome: join(root, "role-os-home") };
  assert.equal(await linkAgyAuth(home, profile), true);
  const dest = join(profile.osHome, AGY_TOKEN);
  assert.equal((await lstat(dest)).isSymbolicLink(), true);
  assert.equal(await readlink(dest), token);

  // Separate existing credentials are never overwritten by the shared login.
  const separateProfile = { osHome: join(root, "separate-os-home") };
  const separateDest = join(separateProfile.osHome, AGY_TOKEN);
  await mkdir(join(separateProfile.osHome, ".gemini/antigravity-cli"), { recursive: true, mode: 0o700 });
  await writeFile(separateDest, "separate-fixture\n", { mode: 0o600 });
  await assert.rejects(linkAgyAuth(home, separateProfile), /separate credentials/);
});

test("native AGY ACP launch materializes isolated agent.md with selected skills only and validates context path", async () => {
  const root = await temporary("alliance-agy-launch-");
  const home = join(root, "home");
  const cwd = join(root, "repo");
  for (const name of ["selected-skill", "unselected-skill"]) {
    const dir = join(cwd, ".agents/skills", name);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: Test\n---\nBody.\n`);
  }
  await mkdir(join(cwd, ".alliance"), { recursive: true });
  await writeFile(
    join(cwd, ".alliance/skills.json"),
    JSON.stringify({ version: 1, skills: [".agents/skills/selected-skill"] }),
  );
  const manifest = await prepareProfiles({
    home,
    isolatedRoot: join(root, "roles"),
    executables: {
      codex: process.execPath,
      claude: process.execPath,
      pi: process.execPath,
      agy: process.execPath,
    },
  });
  const peer = manifest.profiles["agy-peer"];

  // Context path under <home>/agy-context/ is appended into agent.md.
  const contextDir = join(home, "agy-context");
  await mkdir(contextDir, { recursive: true, mode: 0o700 });
  const contextFile = join(contextDir, "agent-1.md");
  await writeFile(contextFile, "# Room binding\nMission: Ship native ACP.\n", { mode: 0o600 });

  const plan = await launchPlan(
    home,
    "agy-peer",
    ["acp"],
    {
      PATH: process.env.PATH,
      PASEO_AGENT_ID: "agent-1",
      ALLIANCE_BOUND_ROOM: "room-1",
      ALLIANCE_WORKSPACE_CWD: cwd,
      ALLIANCE_AGY_CONTEXT: contextFile,
    },
    cwd,
  );
  assert.ok(plan.args.includes("acp"));
  assert.ok(plan.args.includes("--stdio"));
  assert.ok(plan.args.includes("--dangerously-skip-permissions"));
  assert.ok(plan.args.includes("--include-default-customizations=false"));
  const addDirIndex = plan.args.indexOf("--add-dir");
  assert.ok(addDirIndex >= 0);
  const agentRoot = plan.args[addDirIndex + 1];
  assert.ok(agentRoot.startsWith(join(peer.home, "agy-agents")));
  assert.equal(plan.args[plan.args.indexOf("--agent") + 1], "alliance-peer");

  const agentMd = await readFile(join(agentRoot, ".agents/agents/alliance-peer/agent.md"), "utf8");
  const match = /^---\n([\s\S]+?)\n---\n\n([\s\S]+)$/.exec(agentMd);
  assert.ok(match, "expected frontmatter + instructions body");
  const frontmatter = JSON.parse(match[1]);
  assert.equal(frontmatter.name, "alliance-peer");
  assert.equal(frontmatter.inheritCustomizations, false);
  assert.equal(frontmatter.commandExecutionPolicy, "eager");
  assert.deepEqual(frontmatter.tools, [
    "read_file",
    "edit_file",
    "write_file",
    "run_command",
    "manage_task",
    "search_web",
  ]);
  assert.ok(frontmatter.skills.some((s: string) => s.endsWith("/selected-skill")));
  assert.ok(!frontmatter.skills.some((s: string) => s.endsWith("/unselected-skill")));
  assert.match(match[2], /Mission: Ship native ACP\./);
  assert.ok(match[2].includes((await readFile(join(peer.home, "root-instructions.md"), "utf8")).trim()));

  // Context path outside <home>/agy-context/ is rejected.
  const outsideFile = join(root, "outside.md");
  await writeFile(outsideFile, "untrusted");
  await assert.rejects(
    launchPlan(
      home,
      "agy-peer",
      ["acp"],
      {
        PATH: process.env.PATH,
        PASEO_AGENT_ID: "agent-1",
        ALLIANCE_BOUND_ROOM: "room-1",
        ALLIANCE_WORKSPACE_CWD: cwd,
        ALLIANCE_AGY_CONTEXT: outsideFile,
      },
      cwd,
    ),
    /outside the Alliance home/,
  );

  // Interactive ACP login passes through without --agent/--add-dir while preserving Keychain isolation.
  const loginPlan = await launchPlan(home, "agy-peer", ["acp", "--login"], { PATH: process.env.PATH }, cwd);
  assert.ok(loginPlan.args.includes("--login"));
  assert.ok(!loginPlan.args.includes("--agent"));
  assert.ok(!loginPlan.args.includes("--add-dir"));
});

test("runtime filters AGY catalog to Gemini-only models and nativeChildRefusal blocks raw antigravity", async () => {
  const root = await temporary("alliance-agy-runtime-");
  const home = join(root, "home");
  const cwd = join(root, "repo");
  await mkdir(cwd, { recursive: true });
  await prepareProfiles({
    home,
    isolatedRoot: join(root, "roles"),
    executables: {
      codex: process.execPath,
      claude: process.execPath,
      pi: process.execPath,
      agy: process.execPath,
    },
  });

  const runtime = await new AllianceRuntime(home).ready();
  try {
    const fakePaseo = {
      workspaces: {
        open: async () => ({
          id: "ws-1",
          refresh: async () => ({ id: "ws-1", title: "Demo", projectDisplayName: "Demo" }),
          setTitle: async () => undefined,
        }),
        ref: () => ({
          id: "ws-1",
          refresh: async () => ({ id: "ws-1", title: "Demo", projectDisplayName: "Demo" }),
          setTitle: async () => undefined,
        }),
      },
      providers: {
        listModels: async () => ({
          models: [
            { id: "claude-opus-5-5-high", label: "Claude Opus" },
            { id: "gpt-oss-120b", label: "GPT OSS" },
            { id: "gemini-4-neon-xhigh", label: "Gemini 4 Neon" },
            { id: "gemini-4-hydrogen-medium", label: "Gemini 4 Hydrogen" },
          ],
        }),
      },
      agents: {
        ref: () => ({
          refresh: async () => ({ agent: { id: "lead-1", provider: "alliance-codex-lead" } }),
        }),
      },
    } as unknown as PaseoApi;

    const room = await runtime.ensureRoom(cwd, fakePaseo);
    const models = await runtime.modelCatalog(room.id, "agy", "peer", fakePaseo);
    assert.deepEqual(
      models.map((m) => m.id),
      ["gemini-4-neon-xhigh", "gemini-4-hydrogen-medium"],
    );

    const refusal = await nativeChildRefusal(
      { reason: "create", provider: "antigravity", labels: { "paseo.parent-agent-id": "lead-1" } },
      fakePaseo,
    );
    assert.ok(refusal);
    assert.match(refusal, /alliance-agy-peer\/<model>/);
  } finally {
    await runtime.close();
  }
});

test("native AGY ACP server initializes cleanly through isolated launchPlan", {
  skip: process.env.ALLIANCE_NATIVE_TESTS !== "1",
}, async (t) => {
  const binary = process.env.ALLIANCE_TEST_AGY ?? (await findExecutable("agy").catch(() => null));
  if (!binary) return t.skip("Set ALLIANCE_TEST_AGY or put agy on PATH to exercise native AGY ACP handshake");
  const root = await realpath(await mkdtemp(join(tmpdir(), "alliance-agy-native-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const cwd = join(root, "workspace");
  await mkdir(cwd, { recursive: true });
  await prepareProfiles({
    home,
    isolatedRoot: join(root, "roles"),
    executables: {
      codex: process.execPath,
      claude: process.execPath,
      pi: process.execPath,
      agy: binary,
    },
  });
  const plan = await launchPlan(
    home,
    "agy-peer",
    ["acp"],
    {
      PATH: process.env.PATH,
      PASEO_AGENT_ID: "native-probe",
      ALLIANCE_BOUND_ROOM: "room-native",
      ALLIANCE_WORKSPACE_CWD: cwd,
    },
    cwd,
  );

  const init = await new Promise<{
    agentInfo?: { name?: string };
    agentCapabilities?: { loadSession?: boolean };
    authMethods?: { id?: string }[];
  }>((resolveInit, rejectInit) => {
    const child = spawn(plan.executable, plan.args, {
      env: plan.env,
      cwd: plan.cwd,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let buf = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      rejectInit(new Error(`Timed out waiting for AGY ACP initialize. stderr: ${stderr.slice(0, 400)}`));
    }, 15_000);
    child.stdout.on("data", (chunk) => {
      buf += chunk.toString();
      const lines = buf.split("\n");
      buf = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const msg = JSON.parse(line);
          if (msg.id === 1 && msg.result) {
            clearTimeout(timer);
            child.kill("SIGTERM");
            resolveInit(msg.result);
          }
        } catch {
          // Ignore non-JSON lines if any.
        }
      }
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      rejectInit(err);
    });
    child.stdin.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: 1, clientCapabilities: {} },
      })}\n`,
    );
  });

  assert.equal(init.agentInfo?.name, "Antigravity ACP Server");
  assert.equal(init.agentCapabilities?.loadSession, true);
  assert.ok(init.authMethods?.some((m) => m.id === "oauth-personal"));
});
