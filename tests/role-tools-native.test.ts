import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { createPaseoApi } from "@getpaseo/client";
import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { isOlderThanMinimum, parseVersion } from "../scripts/executables.mjs";
import { activate } from "../scripts/maintenance.mjs";
import { paseo } from "../scripts/paseo.mjs";
import { roles as allRoles, projectRoot } from "../scripts/profiles.mjs";
import {
  CODEX_MIN_VERSION,
  claudeBuiltinTools,
  paseoCatalog,
  rolePaseoTools,
} from "../shared/role-tools.mjs";
import { type AnthropicRequest, anthropicModel, responsesModel, toolHistory } from "./scripted-model";

const enabled = process.env.ALLIANCE_NATIVE_PASEO_TESTS === "1";
const roles = allRoles as Role[];
// The fleet-derived sizes: Supervisor has 15 read-only observability tools (zero steer/create), Peer only sends, Lens has none, Director/HQ and Lead create, retire, answer, and place workspaces.
const toolCount: Record<Role, number> = {
  director: 11,
  hq: 11,
  supervisor: 15,
  lead: 11,
  peer: 1,
  lens: 0,
};
type Role = keyof typeof rolePaseoTools;
const peerModel = "claude-sonnet-5-5";
const claudeModel = (role: Role) => (role === "lens" ? "claude-opus-5-5" : peerModel);
const codexModel = (role: Role) => (role === "lens" ? "gpt-6-astra" : "gpt-6.1-sol");
const roleOf = (text: string) => {
  const found = /(?:\n|\\n)# (Director|HQ|Supervisor|Lead|Peer|Lens)(?=\s|\\n|$)/.exec(text)?.[1];
  assert(found, "model request carries its role instructions");
  return found.toLowerCase() as Role;
};
const names = (text: string, prefix: string) =>
  [...new Set(text.match(new RegExp(`${prefix}[a-z_]+`, "g")) ?? [])]
    .map((name) => name.slice(prefix.length))
    .sort();
const endsWithToolResult = (request: AnthropicRequest) => {
  const last = request.messages.at(-1)?.content;
  return typeof last !== "string" && (last ?? []).some((block) => block.type === "tool_result");
};
const firstText = (request: AnthropicRequest) => {
  const first = request.messages[0]?.content;
  return typeof first === "string" ? first : (first ?? []).map((block) => block.text ?? "").join("\n");
};

const cli = (home: string) => `${process.execPath} ${join(projectRoot, "scripts/cli.mjs")} --home ${home}`;
async function until<T>(label: string, probe: () => Promise<T | null | false | undefined>, ms = 240000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const value = await probe();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`Timed out: ${label}`);
}

type Env = Awaited<ReturnType<typeof start>>;
let env: Env | undefined;
// Registered as resources start so a failed setup still stops the daemon it began.
const cleanups: (() => Promise<void>)[] = [];
async function start() {
  // Not tests/temp: its hook would delete the tree before this suite stops the daemon inside it.
  const dir = await mkdtemp(join(await realpath(tmpdir()), "alliance-role-tools-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const home = join(dir, "home"),
    paseoHome = join(dir, "paseo"),
    cwd = join(dir, "project");
  await mkdir(cwd);
  execFileSync("git", ["init", "-q", cwd]);
  const listener = createServer();
  await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
  const address = listener.address();
  assert(address && typeof address !== "string");
  const port = address.port;
  await new Promise<void>((resolve) => listener.close(() => resolve()));

  const completed: string[] = [];
  const claude = await anthropicModel((request) => {
    const marker = firstText(request);
    const uses = toolHistory(request.messages);
    if (marker.includes("E2E-PEER")) {
      if (uses.some((use) => use.name === "Bash")) return { text: "Handed back." };
      return {
        tool: "Bash",
        input: {
          command: `cd ${cwd} && printf done > peer-result.txt && ${cli(home)} handback --phase review --reason 'peer-result ready for owner'`,
          description: "Write result and hand back",
        },
      };
    }
    if (marker.includes("E2E-LEAD")) {
      const created = uses.find((use) => use.name === "mcp__paseo__create_agent");
      if (!created)
        return {
          tool: "mcp__paseo__create_agent",
          input: {
            title: "E2E peer",
            provider: `alliance-claude-peer/${peerModel}`,
            settings: { modeId: "bypassPermissions", thinkingOptionId: "high" },
            initialPrompt: `E2E-PEER write peer-result.txt in ${cwd}, then hand back through the Alliance CLI.`,
          },
        };
      const peer = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/.exec(
        created.result ?? "",
      )?.[0];
      assert(peer, `create_agent returned its agent: ${created.result}`);
      const verified = uses.find(
        (use) => use.name === "Bash" && JSON.stringify(use.input).includes(" verify "),
      );
      const accepted = uses.find(
        (use) => use.name === "Bash" && JSON.stringify(use.input).includes(" accept "),
      );
      if (!verified) {
        // The first turn ends right after delegation; Alliance wakes the lead when the peer hands back.
        if (endsWithToolResult(request)) return { text: "Delegated; waiting for the peer's handback." };
        return {
          tool: "Bash",
          input: {
            command: `cd ${cwd} && ${cli(home)} verify --scenario peer-result --kind test --output ${join(cwd, "..", "lead-proof")} -- ${process.execPath} -e "require('assert').match(require('fs').readFileSync('peer-result.txt','utf8'),/done/)"`,
            description: "Verify the peer's candidate",
          },
        };
      }
      if (!accepted) {
        const report = /\/\S+\.json/.exec(verified.result ?? "")?.[0];
        assert(report, `verify printed its report: ${verified.result}`);
        return {
          tool: "Bash",
          input: {
            command: `cd ${cwd} && ${cli(home)} accept --agent ${peer} --report ${report}`,
            description: "Accept the peer",
          },
        };
      }
      completed.push(peer);
      return { text: "Accepted." };
    }
    return { text: "OK" };
  });
  cleanups.push(() => claude.close());
  const codex = await responsesModel((request) => {
    if (request.outputs.length) return { text: "OK" };
    return { exec: "text(JSON.stringify(ALL_TOOLS.map((tool) => tool.name)))" };
  });

  cleanups.push(() => codex.close());
  cleanups.push(async () => {
    paseo(["daemon", "stop"], paseoHome);
  });
  await activate({
    home,
    paseoHome,
    port,
    binDir: join(dir, "bin"),
    isolatedRoot: join(dir, "roles"),
    authFrom: undefined,
  });
  for (const role of roles) {
    await writeFile(
      join(dir, "roles/claude", role, "credentials.env.json"),
      JSON.stringify({
        ANTHROPIC_API_KEY: "synthetic-loopback-only",
        ANTHROPIC_BASE_URL: `http://127.0.0.1:${claude.port}`,
      }),
      { mode: 0o600 },
    );
    await writeFile(
      join(dir, "roles/codex", role, "auth.json"),
      JSON.stringify({ auth_mode: "apikey", OPENAI_API_KEY: "synthetic-loopback-only" }),
      { mode: 0o600 },
    );
    // Pi offers a model catalog only with a provider key; no Pi turn is run.
    await writeFile(
      join(dir, "roles/pi", role, "credentials.env.json"),
      JSON.stringify({ GEMINI_API_KEY: "synthetic-loopback-only" }),
      { mode: 0o600 },
    );
  }
  // Codex 0.167 reads its endpoint only from config; the disposable provider command carries it.
  const configPath = join(paseoHome, "config.json");
  const config = JSON.parse(await readFile(configPath, "utf8"));
  for (const [id, provider] of Object.entries<{ command: string[] }>(config.agents.providers))
    if (id.startsWith("alliance-codex-"))
      provider.command.push("-c", `openai_base_url="http://127.0.0.1:${codex.port}/v1"`);
  await writeFile(configPath, JSON.stringify(config, null, 2));
  paseo(["daemon", "reload"], paseoHome);

  const client = new DaemonClient({
    url: `ws://127.0.0.1:${port}/ws`,
    clientId: "role-tools-native",
    connectTimeoutMs: 10000,
  });
  const api = createPaseoApi(client);
  await client.connect();
  const workspace = await api.workspaces.open(cwd);
  const rpc = <T>(method: string, input: object = {}) =>
    client.invokePluginRpc("alliance-work", method, input) as Promise<T>;
  return {
    home,
    paseoHome,
    cwd,
    port,
    claude,
    codex,
    client,
    api,
    workspace,
    rpc,
    completed,
  };
}

before(async () => {
  if (enabled) env = await start();
});
after(async () => {
  const failures: unknown[] = [];
  if (env) {
    const { rpc, api, client } = env;
    const members = await rpc<{ members: { id: string; archived: boolean }[] }>("rooms.list").catch(
      () => null,
    );
    for (const member of members?.members.filter((m) => !m.archived) ?? []) {
      await rpc("members.handback", {
        agentId: member.id,
        phase: "waiting",
        reason: "Test cleanup",
        actorId: null,
      }).catch(() => {});
      await api.agents
        .ref(member.id)
        .detach()
        .catch(() => {});
      await api.agents
        .ref(member.id)
        .archive()
        .catch(() => {});
    }
    await api.dispose().catch((error) => failures.push(error));
    await client.close().catch((error) => failures.push(error));
  }
  for (const cleanup of cleanups.reverse()) await cleanup().catch((error) => failures.push(error));
  if (failures.length) throw failures[0];
});

async function paseoToolsFor(agentId: string, tools?: { call?: string }) {
  assert(env);
  const mcp = new Client({ name: "role-tools-native", version: "1" });
  await mcp.connect(
    new StreamableHTTPClientTransport(
      new URL(`http://127.0.0.1:${env.port}/mcp/agents?callerAgentId=${agentId}`),
    ),
  );
  try {
    // A role with no Paseo tools gets no tool capability at all: listing is "method not found", not an empty list.
    const listed = await mcp.listTools().then(
      (result) => result.tools.map((tool) => tool.name).sort(),
      (error) => {
        if (error?.code !== -32601) throw error;
        return [] as string[];
      },
    );
    const called = tools?.call
      ? await mcp.callTool({ name: tools.call, arguments: {} }).then(
          (result) => result,
          (error) => ({ isError: true, content: [{ type: "text", text: String(error.message) }] }),
        )
      : undefined;
    return { listed, called };
  } finally {
    await mcp.close();
  }
}

test("Paseo lists each role only its tools, for every harness, and a denied call does nothing", {
  skip: !enabled,
  timeout: 600000,
}, async () => {
  assert(env);
  // A newer Paseo registering an unclassified tool would reach every role: it must fail here first.
  const daemon = new Client({ name: "role-tools-catalog", version: "1" });
  await daemon.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${env.port}/mcp/agents`)));
  const registered = (await daemon.listTools()).tools.map((tool) => tool.name);
  await daemon.close();
  for (const role of roles) assert.equal(rolePaseoTools[role].length, toolCount[role], role);
  assert(registered.length > 30, "the daemon lists its full catalog without a caller policy");
  assert.deepEqual(
    registered.filter((name) => !paseoCatalog.includes(name)),
    [],
    "every tool this Paseo registers is classified",
  );

  const providers = {
    claude: (role: Role) => `alliance-claude-${role}/${claudeModel(role)}`,
    codex: (role: Role) => `alliance-codex-${role}/${codexModel(role)}`,
    // Pi peers/lens only run approved routes; the owners exercise the same provider-keyed policy.
    pi: (role: Role) => `alliance-pi-${role}/google/gemini-2.5-flash`,
  };
  for (const [harness, provider] of Object.entries(providers))
    for (const role of roles) {
      if (harness === "pi" && (role === "peer" || role === "lens")) continue;
      const agent = await env.workspace.agents.create({
        title: `${harness} ${role} tools`,
        config: { provider: provider(role) },
      });
      const { listed, called } = await paseoToolsFor(agent.id, { call: "create_schedule" });
      assert.deepEqual(listed, [...rolePaseoTools[role]].sort(), `${harness} ${role}`);
      assert.equal(called?.isError, true, `${harness} ${role} cannot create a native schedule`);
      // Archive probe sessions so singleton Director/Lead guards allow testing every harness cleanly.
      await env.api.agents.ref(agent.id).archive();
    }
});

test("Claude roles are offered only their Paseo tools and no harness-local subagent, wakeup or question tools", {
  skip: !enabled,
  timeout: 600000,
}, async () => {
  assert(env);
  const before = env.claude.requests.length;
  for (const role of roles) {
    const agent = await env.workspace.agents.create({
      title: `claude ${role} surface`,
      config: { provider: `alliance-claude-${role}/${claudeModel(role)}`, modeId: "bypassPermissions" },
    });
    await agent.run("Reply OK.", { timeoutMs: 120000 });
    await env.api.agents.ref(agent.id).archive();
  }
  const seen = env.claude.requests.slice(before);
  assert.equal(seen.length, roles.length);
  for (const request of seen) {
    const role = roleOf(request.system);
    assert.deepEqual(
      names(request.raw, "mcp__paseo__"),
      [...rolePaseoTools[role]].sort(),
      `${role} Paseo tools`,
    );
    for (const tool of [
      "Agent",
      "Task",
      "ListAgents",
      "SendMessage",
      "ScheduleWakeup",
      "CronCreate",
      "EnterWorktree",
      "RemoteTrigger",
      "PushNotification",
      "Workflow",
    ])
      assert(!request.tools.includes(tool), `${role} is not offered ${tool}`);
    assert(!request.tools.includes("AskUserQuestion"), `${role} question tool`);
    for (const tool of ["Bash", "Read", "Edit", "Write", "ToolSearch"])
      assert(request.tools.includes(tool), `${role} keeps ${tool}`);
    assert(
      request.tools.every(
        (tool) => claudeBuiltinTools(role).includes(tool) || tool === "DeferredToolPlaceholder",
      ),
      `${role} offers nothing beyond its allowlist: ${request.tools}`,
    );
  }
});

// Older Codex builds lack the code-mode `exec` surface this model script drives.
const codexVersion = enabled
  ? parseVersion(spawnSync("codex", ["--version"], { encoding: "utf8" }).stdout)
  : null;
const codexCurrent = !!codexVersion && !isOlderThanMinimum(codexVersion);

test("Codex roles reach only their Paseo tools and no goal loop", {
  skip: !enabled ? true : !codexCurrent && `needs Codex ${CODEX_MIN_VERSION} or newer on PATH`,
  timeout: 600000,
}, async () => {
  assert(env);
  const before = env.codex.requests.length;
  for (const role of ["hq", "peer", "lens"] as const) {
    const agent = await env.workspace.agents.create({
      title: `codex ${role} surface`,
      config: { provider: `alliance-codex-${role}/${codexModel(role)}`, modeId: "full-access" },
    });
    await agent.run("Reply OK.", { timeoutMs: 120000 });
    await env.api.agents.ref(agent.id).archive();
  }
  const outputs = env.codex.requests
    .slice(before)
    .filter((request) => request.outputs.length)
    .map((request) => ({
      role: roleOf(request.system),
      tools: JSON.parse(request.outputs.at(-1) ?? "[]") as string[],
    }));
  assert.deepEqual(outputs.map((entry) => entry.role).sort(), ["hq", "lens", "peer"]);
  for (const { role, tools } of outputs) {
    assert.deepEqual(
      names(tools.join(" "), "mcp__paseo__"),
      [...rolePaseoTools[role]].sort(),
      `${role} Paseo tools`,
    );
    for (const tool of ["create_goal", "get_goal", "update_goal"])
      assert(!tools.includes(tool), `${role} has no ${tool}`);
    assert(tools.includes("exec_command"), `${role} keeps its shell`);
  }
});

test("a lead creates a peer, the peer hands back through the Alliance CLI and the lead accepts it", {
  skip: !enabled,
  timeout: 600000,
}, async () => {
  assert(env);
  const lead = await env.workspace.agents.create({
    title: "Role tools E2E lead",
    config: {
      provider: `alliance-claude-lead/${peerModel}`,
      modeId: "bypassPermissions",
      thinkingOptionId: "medium",
    },
  });
  await lead.run("E2E-LEAD: delegate the bounded task to one peer, then end your turn.", {
    timeoutMs: 120000,
  });
  const state = async () => {
    const members =
      (
        await env?.rpc<{
          members: {
            id: string;
            role: string;
            decision?: string;
            decisionBy?: string;
            handbackPhase?: string;
            archived: boolean;
          }[];
        }>("rooms.list")
      )?.members ?? [];
    return members.find((member) => member.role === "peer" && member.decision === "accepted");
  };
  const peer = await until("lead accepted the peer it created", state);
  assert.equal(peer.decisionBy, lead.id, "the accepting agent is the lead");
  assert.equal(peer.handbackPhase, "review", "peer recorded its handback via alliance-work handback");
  assert.equal((await readFile(join(env.cwd, "peer-result.txt"), "utf8")).trim(), "done");
  assert.deepEqual(env.completed, [peer.id]);
});
