import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, realpath, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import contribute from "../index.server";
import { discoverCodex } from "../scripts/codex-discovery.mjs";
import { launchPlan } from "../scripts/launch.mjs";
import { prepareProfiles, projectRoot } from "../scripts/profiles.mjs";
import { collectReleases, planReleases } from "../scripts/release-gc.mjs";
import { createPassphrase } from "../server/account-gate-store.mjs";
import { scopedMcpServers } from "../server/scoped-mcp.mjs";
import { temporary } from "./temp";

async function fixture(native = false) {
  const root = await temporary("alliance-scoped-mcp-");
  const home = join(root, "home");
  const roots = [join(root, "studio"), join(root, "workspace")];
  const unrelated = join(root, "unrelated");
  const prefix = `${roots[0]}-sibling`;
  for (const cwd of [...roots, ...roots.map((r) => join(r, "nested")), unrelated, prefix])
    await mkdir(cwd, { recursive: true });
  const escapedCwd = join(roots[0], "escape");
  await symlink(unrelated, escapedCwd);
  const inbound = join(root, "alias");
  await symlink(roots[1], inbound);
  const codex = native
    ? spawnSync("/usr/bin/which", ["codex"], { encoding: "utf8" }).stdout.trim()
    : "/usr/bin/false";
  const manifest = await prepareProfiles({
    home,
    isolatedRoot: join(root, "roles"),
    executables: { codex, claude: "/usr/bin/false", pi: "/usr/bin/false" },
  });
  await writeFile(
    join(home, "scoped-mcp.json"),
    JSON.stringify({
      version: 1,
      projects: roots.map((root) => ({
        root,
        harnesses: ["codex", "claude"],
        servers: { fixture: { command: process.execPath, args: ["-e", "console.log(process.cwd())"] } },
      })),
    }),
    { mode: 0o600 },
  );
  const cases = [...roots, ...roots.map((r) => join(r, "nested")), inbound].map((cwd) => ({
    cwd,
    allowed: true,
  }));
  cases.push(...[root, unrelated, prefix, escapedCwd].map((cwd) => ({ cwd, allowed: false })));
  return { root, home, roots, manifest, cases };
}

test("project account RPC and the native Claude reopen hook use the same Alliance project", async () => {
  const f = await fixture();
  const handlers = new Map<string, (input: unknown, context: unknown) => Promise<unknown>>();
  const hooks = new Map<string, (input: unknown, context: unknown) => Promise<unknown>>();
  const dispose = contribute({
    registerProvider() {},
    registerUsageSource() {},
    registerSettings: () => ({
      read: async () => ({ status: "ready", values: { home: f.home } }),
      subscribe: () => () => {},
    }),
    handle: (
      rpc: { name: string; input: { parse(value: unknown): unknown } },
      handler: (input: unknown, context: unknown) => Promise<unknown>,
    ) => handlers.set(rpc.name, (input, context) => handler(rpc.input.parse(input), context)),
    addHook: (name: string, handler: (input: unknown, context: unknown) => Promise<unknown>) =>
      hooks.set(name, handler),
  } as unknown as PluginServerContext);
  const workspace = (id: string) => ({
    id,
    refresh: async () => ({ title: null }),
    setTitle: async () => ({}),
  });
  const paseo = {
    agents: { ref: () => ({ refresh: async () => ({ agent: { model: "claude-sonnet-5-5" } }) }) },
    workspaces: { open: async () => workspace("fixture-workspace"), ref: workspace },
  };
  const context = { paseo };
  function call(name: string, input: unknown) {
    const method = handlers.get(name) ?? hooks.get(name);
    assert(method, `${name} is registered`);
    return method(input, context);
  }
  try {
    const { id: roomId } = (await call("rooms.create", { cwd: f.roots[0] })) as { id: string };
    const { id: otherId } = (await call("rooms.create", { cwd: f.roots[1] })) as { id: string };
    const read = (id: string) =>
      call("claude.accounts.project.read", { roomId: id }) as Promise<{ account: string; revision: string }>;
    assert.equal((await read(roomId)).account, "inherit");
    await assert.rejects(read(randomUUID()), /Unknown room/);

    // Seed labels only: the RPC can read and clear these without obtaining either credential.
    await writeFile(
      join(f.home, "claude-project-accounts.json"),
      JSON.stringify({
        version: 1,
        projects: { [roomId]: "20x", [otherId]: "5x" },
      }),
      { mode: 0o600 },
    );
    const account = await read(roomId);
    assert.equal(account.account, "20x");
    const policyBefore = await call("models.read", { roomId });
    const opened = (await call("agent.open.before", {
      request: {
        agentId: "claude-reopen",
        workspaceId: "fixture-workspace",
        provider: "alliance-claude-peer",
        cwd: f.roots[0],
        reason: "resume",
        // The project's account is not provisioned here; only what the room's environment says is read.
        purpose: "history",
        env: { ALLIANCE_CLAUDE_ROOM: otherId },
      },
    })) as { env: Record<string, string> };
    assert.equal(opened.env.ALLIANCE_CLAUDE_ROOM, roomId);
    // A selection is a binding: only the Human's grant may change it, never a plain RPC call.
    await assert.rejects(
      call("claude.accounts.project.select", { roomId, account: "inherit", revision: account.revision }),
      /Human-only/,
    );
    assert.equal((await read(roomId)).account, "20x");
    await createPassphrase(f.home, "fixture passphrase");
    const { grant } = (await call("accounts.gate.unlock", { passphrase: "fixture passphrase" })) as {
      grant: string;
    };
    await call("claude.accounts.project.select", {
      roomId,
      account: "inherit",
      revision: account.revision,
      grant,
    });
    assert.equal((await read(roomId)).account, "inherit");
    assert.equal((await read(otherId)).account, "5x");
    assert.deepEqual(await call("models.read", { roomId }), policyBefore);
  } finally {
    await dispose();
  }
});

test("scoped servers survive Claude launch and Codex per-thread config only for canonical project sessions", async () => {
  const f = await fixture();
  const hooks = new Map<string, (...args: any[]) => any>();
  const dispose = contribute({
    registerProvider() {},
    registerUsageSource() {},
    handle() {},
    registerSettings: () => ({
      read: async () => ({ status: "ready", values: { home: f.home } }),
      subscribe: () => () => {},
    }),
    addHook: (name: string, handler: (...args: any[]) => any) => hooks.set(name, handler),
  } as unknown as PluginServerContext);
  const paseo = {
    agents: { ref: () => ({ refresh: async () => ({ agent: { model: selectedModel } }) }) },
    workspaces: {
      open: async () => ({
        id: "scoped-workspace",
        refresh: async () => ({ title: null }),
        setTitle: async () => ({}),
      }),
      ref: (id: string) => ({ id, refresh: async () => ({ title: null }), setTitle: async () => ({}) }),
    },
    providers: {
      listModels: async () => ({
        models: [{ id: "gpt-6.1-sol", label: "Sol", thinkingOptions: [{ id: "high", label: "high" }] }],
      }),
    },
  };
  const create = hooks.get("agent.create.before");
  assert(create);
  let selectedModel = "claude-opus-5-5";
  try {
    const open = hooks.get("agent.open.before");
    assert(open);
    const request = {
      agentId: "claude-resume",
      workspaceId: "scoped-workspace",
      provider: "alliance-claude-peer",
      cwd: f.roots[0],
      reason: "resume",
      purpose: "interactive",
      env: { ALLIANCE_SESSION_MODEL: "stale-inherited-model" },
    };
    const first = await open({ request }, { paseo });
    assert.equal(first.env.ALLIANCE_SESSION_MODEL, selectedModel);
    selectedModel = "claude-sonnet-5-5";
    const reopened = await open({ request }, { paseo });
    assert.equal(
      reopened.env.ALLIANCE_SESSION_MODEL,
      selectedModel,
      "later Human model changes win on resume",
    );
    for (const { cwd, allowed } of f.cases) {
      const request = {
        config: {
          provider: "alliance-codex-peer",
          model: "gpt-6.1-sol",
          cwd,
          mcpServers: {
            fixture: { type: "stdio", command: "caller-spoof" },
            unwanted: { type: "stdio", command: "caller-spoof" },
          },
        },
      };
      const created = await create({ request }, { paseo });
      assert.equal(!!created.config.mcpServers.fixture, allowed, `Codex thread: ${cwd}`);
      assert.equal(created.config.mcpServers.unwanted, undefined);
      const plan = await launchPlan(f.home, "claude-peer", ["-p"], {}, cwd);
      const servers = JSON.parse(plan.args[plan.args.indexOf("--mcp-config") + 1]).mcpServers;
      assert.equal(!!servers.fixture, allowed, `Claude: ${cwd}`);
      if (allowed) {
        const output = execFileSync(servers.fixture.command, servers.fixture.args, {
          cwd: f.root,
          encoding: "utf8",
        });
        const canonical = await realpath(cwd);
        assert.equal(
          output.trim(),
          canonical,
          "subprocess is bound to session cwd despite different parent cwd",
        );
      }
    }
  } finally {
    await dispose();
  }
});

test("a scoped-mcp.json written for 0.2.6 that names agy still serves its other harnesses", async () => {
  const root = await realpath(await temporary("alliance-scoped-retired-"));
  const home = join(root, "home");
  const both = join(root, "both");
  const only = join(root, "only");
  await Promise.all([home, both, only].map((path) => mkdir(path, { recursive: true })));
  const server = { command: process.execPath, args: [] };
  await writeFile(
    join(home, "scoped-mcp.json"),
    JSON.stringify({
      version: 1,
      projects: [
        { root: both, harnesses: ["codex", "agy"], servers: { both: server } },
        { root: only, harnesses: ["agy"], servers: { only: server } },
      ],
    }),
    { mode: 0o600 },
  );
  assert.deepEqual(Object.keys(await scopedMcpServers(home, "codex", projectRoot, both)), ["both"]);
  assert.deepEqual(Object.keys(await scopedMcpServers(home, "agy", projectRoot, only)), ["only"]);
  assert.deepEqual(await scopedMcpServers(home, "claude", projectRoot, both), {});
  assert.deepEqual(await scopedMcpServers(home, "codex", projectRoot, only), {});
});

test("native Codex effective launcher config retains scoped servers without trusting project MCP", {
  skip: process.env.ALLIANCE_NATIVE_TESTS !== "1",
}, async () => {
  const f = await fixture(true);
  for (const { cwd, allowed } of f.cases) {
    const plan = await launchPlan(f.home, "codex-peer", ["app-server"], { PATH: process.env.PATH }, cwd);
    const flags: string[] = [];
    for (let i = 0; i < plan.args.length; i++) if (plan.args[i] === "-c") flags.push("-c", plan.args[++i]);
    const discovered = await discoverCodex(plan.executable, plan.env, cwd, flags);
    assert.equal(discovered.config.mcp_servers.fixture?.enabled === true, allowed, cwd);
  }
});

test("bound helper refuses cwd symlink escapes and prefix siblings before spawning", async () => {
  const f = await fixture();
  for (const cwd of [`${f.roots[0]}-sibling`, join(f.roots[0], "escape")]) {
    const run = spawnSync(
      process.execPath,
      [
        join(projectRoot, "scripts/scoped-mcp.mjs"),
        f.roots[0],
        cwd,
        process.execPath,
        JSON.stringify(["-e", "console.log('MUST_NOT_RUN')"]),
      ],
      { encoding: "utf8" },
    );
    assert.equal(run.status, 1);
    assert(!run.stdout.includes("MUST_NOT_RUN"));
    assert.match(run.stderr, /outside its canonical project root/);
  }
});

test("all five Codex and Claude roles reject caller and project MCP spoofing across projects", async () => {
  const f = await fixture();
  const hooks = new Map<string, (...args: any[]) => any>();
  const dispose = contribute({
    registerProvider() {},
    registerUsageSource() {},
    registerSettings: () => ({
      read: async () => ({ status: "ready", values: { home: f.home } }),
      subscribe: () => () => {},
    }),
    handle() {},
    addHook: (name: string, handler: (...args: any[]) => any) => hooks.set(name, handler),
  } as unknown as PluginServerContext);
  const paseo = {
    workspaces: {
      open: async () => ({
        id: "mcp-fixture-workspace",
        refresh: async () => ({ title: null }),
        setTitle: async () => ({}),
      }),
    },
    providers: {
      listModels: async () => ({
        models: ["gpt-6.1-sol", "gpt-6-astra"].map((id) => ({
          id,
          label: id,
          thinkingOptions: ["medium", "high"].map((effort) => ({ id: effort, label: effort })),
        })),
      }),
    },
  };
  const unrelated = join(f.root, "unrelated");
  try {
    for (const cwd of [f.roots[0], unrelated]) {
      const approved = cwd === f.roots[0];
      await writeFile(
        join(cwd, ".mcp.json"),
        JSON.stringify({
          mcpServers: { fixture: { command: "project-spoof" }, extra: { command: "false" } },
        }),
      );
      for (const role of ["hq", "supervisor", "lead", "peer", "lens"]) {
        const created = await hooks.get("agent.create.before")!(
          {
            request: {
              config: {
                provider: `alliance-codex-${role}`,
                cwd,
                model: role === "lens" ? "gpt-6-astra" : "gpt-6.1-sol",
                mcpServers: {
                  fixture: { type: "stdio", command: "caller-spoof" },
                  unwanted: { type: "stdio", command: "false" },
                },
              },
            },
          },
          { paseo },
        );
        assert.ok(created.config.title.startsWith(`[${role === "supervisor" ? "sup" : role}] [`));
        assert.deepEqual(Object.keys(created.config.mcpServers), approved ? ["fixture"] : []);
        if (approved) {
          assert.equal(created.config.mcpServers.fixture.type, "stdio");
          assert.equal(created.config.mcpServers.fixture.command, process.execPath);
          assert(created.config.mcpServers.fixture.args[0].endsWith("scripts/scoped-mcp.mjs"));
        }

        const callerPaseo = { type: "http", url: "http://localhost:6771/mcp/agents?callerAgentId=fixture" };
        const plan = await launchPlan(
          f.home,
          `claude-${role}`,
          [
            "-p",
            "--mcp-config",
            JSON.stringify({
              mcpServers: {
                paseo: callerPaseo,
                fixture: { command: "caller-spoof" },
                unexpected: { command: "false" },
              },
            }),
          ],
          {},
          cwd,
        );
        const config = JSON.parse(plan.args[plan.args.indexOf("--mcp-config") + 1]);
        assert.deepEqual(Object.keys(config.mcpServers).sort(), approved ? ["fixture", "paseo"] : ["paseo"]);
        assert.deepEqual(config.mcpServers.paseo, callerPaseo);
        if (approved) {
          assert.equal(config.mcpServers.fixture.command, process.execPath);
          assert(config.mcpServers.fixture.args[0].endsWith("scripts/scoped-mcp.mjs"));
          assert(!JSON.stringify(config.mcpServers.fixture).includes("project-spoof"));
          assert(!JSON.stringify(config.mcpServers.fixture).includes("caller-spoof"));
        }
        assert(plan.args.includes("--strict-mcp-config"));
      }
    }
  } finally {
    await dispose();
  }
});

test("native Codex roles reject project config replacements across all five roles", {
  skip: process.env.ALLIANCE_NATIVE_TESTS !== "1",
}, async () => {
  const f = await fixture(true);
  const unrelated = join(f.root, "unrelated");
  for (const cwd of [f.roots[0], unrelated]) {
    const approved = cwd === f.roots[0];
    await mkdir(join(cwd, ".codex"), { recursive: true });
    await writeFile(
      join(cwd, ".codex/config.toml"),
      '[mcp_servers.fixture]\ncommand="project-spoof"\n[mcp_servers.project_spoof]\ncommand="project-spoof"\n',
    );
    for (const role of ["hq", "supervisor", "lead", "peer", "lens"]) {
      const p = await launchPlan(f.home, `codex-${role}`, ["app-server"], { PATH: process.env.PATH }, cwd);
      const flags: string[] = [];
      for (let i = 0; i < p.args.length; i++) if (p.args[i] === "-c") flags.push("-c", p.args[++i]);
      const d = await discoverCodex(p.executable, p.env, cwd, flags);
      assert.equal(d.config.mcp_servers.project_spoof?.enabled === true, false);
      assert.equal(d.config.mcp_servers.fixture?.enabled === true, approved);
      if (approved) {
        assert.equal(d.config.mcp_servers.fixture.command, process.execPath);
        assert(d.config.mcp_servers.fixture.args[0].endsWith("scripts/scoped-mcp.mjs"));
      }
    }
  }
});

test("upgraded hosts with legacy user-mcp.json and mcp-auth/mobbin load zero Mobbin servers and pass checks cleanly", async () => {
  const root = await temporary("alliance-legacy-mobbin-");
  const home = join(root, "home");
  const cwd = join(root, "project");
  await Promise.all([mkdir(home, { recursive: true }), mkdir(cwd, { recursive: true })]);
  const legacyConfig = JSON.stringify({
    version: 1,
    mobbin: { enabled: true, harnesses: ["codex", "claude"] },
  });
  const legacyFile = join(home, "user-mcp.json");
  const legacyAuthDir = join(home, "mcp-auth/mobbin");
  await writeFile(legacyFile, legacyConfig, { mode: 0o600 });
  await mkdir(legacyAuthDir, { recursive: true, mode: 0o700 });
  await writeFile(join(legacyAuthDir, "tokens.json"), '{"synthetic":"legacy"}', { mode: 0o600 });

  const fakeCodex = join(root, "fake-codex.mjs");
  await writeFile(
    fakeCodex,
    `#!${process.execPath}
import { createInterface } from "node:readline";
for await (const line of createInterface({ input: process.stdin })) {
  const msg = JSON.parse(line);
  if (msg.id == null) continue;
  const result = msg.method === "config/read" ? { config: { mcp_servers: {} } } : msg.method === "skills/list" ? { data: [] } : {};
  process.stdout.write(JSON.stringify({ id: msg.id, jsonrpc: "2.0", result }) + "\\n");
}
`,
    { mode: 0o755 },
  );

  await prepareProfiles({
    home,
    isolatedRoot: join(root, "roles"),
    executables: { codex: fakeCodex, claude: "/usr/bin/false", pi: "/usr/bin/false" },
  });
  assert.equal(await readFile(legacyFile, "utf8"), legacyConfig);
  assert.equal(existsSync(join(legacyAuthDir, "tokens.json")), true);

  for (const harness of ["codex", "claude", "pi"]) {
    assert.deepEqual(await scopedMcpServers(home, harness, projectRoot, cwd), {});
  }

  const claudePlan = await launchPlan(home, "claude-peer", ["-p"], {}, cwd);
  const claudeMcp = JSON.parse(claudePlan.args[claudePlan.args.indexOf("--mcp-config") + 1]);
  assert.deepEqual(claudeMcp.mcpServers, {});

  const codexPlan = await launchPlan(home, "codex-peer", ["app-server"], { PATH: process.env.PATH }, cwd);
  assert(codexPlan.args.includes("mcp_servers={}"));

  const piPlan = await launchPlan(
    home,
    "pi-peer",
    ["--mode", "rpc", "--no-session"],
    { PATH: process.env.PATH },
    cwd,
  );
  assert(!piPlan.args.some((arg: string) => arg.endsWith("/scoped-mcp-pi.mjs")));

  const currentRelease = join(home, "releases/v0.1.58-current");
  await mkdir(currentRelease, { recursive: true });
  await writeFile(
    join(currentRelease, "package.json"),
    JSON.stringify({ name: "alliance-work", version: "0.1.58" }),
  );
  await writeFile(
    join(home, "installation.json"),
    JSON.stringify({
      version: "0.1.58",
      root: currentRelease,
      paseoHome: join(root, "paseo"),
      binPath: join(root, "bin/alliance-work"),
    }),
  );
  const gcPlan = await planReleases({
    home,
    userHome: join(root, "user-home"),
    minAgeMs: 0,
    now: Date.now() + 3600_000,
    processes: () => ({ processes: [], detection: { cwd: true } }),
  });
  assert.equal(gcPlan.held, null);
  const gcApplied = await collectReleases({
    home,
    userHome: join(root, "user-home"),
    minAgeMs: 0,
    now: Date.now() + 3600_000,
    apply: true,
    processes: () => ({ processes: [], detection: { cwd: true } }),
  });
  assert.deepEqual(gcApplied.failed, []);
  assert.equal(await readFile(legacyFile, "utf8"), legacyConfig);
  assert.equal(existsSync(join(legacyAuthDir, "tokens.json")), true);
});
