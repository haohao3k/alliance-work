import assert from "node:assert/strict";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { launchPlan } from "../scripts/launch.mjs";
import { prepareProfiles, roles } from "../scripts/profiles.mjs";
import { paseoCatalog } from "../shared/role-tools.mjs";
import { temporary } from "./temp";

async function fixture() {
  const root = await temporary("alliance-role-tools-");
  const home = join(root, "home");
  const cwd = join(root, "repo");
  await mkdir(cwd);
  await prepareProfiles({
    home,
    isolatedRoot: join(root, "profiles"),
    executables: {
      codex: "/usr/bin/false",
      claude: "/usr/bin/false",
      pi: "/usr/bin/false",
    },
  });
  return { home, cwd };
}

const owner = [
  "archive_agent",
  "cancel_agent",
  "create_agent",
  "create_workspace",
  "get_agent_activity",
  "get_agent_status",
  "list_agents",
  "list_models",
  "list_providers",
  "respond_to_permission",
  "send_agent_prompt",
];
// Human decision 2026-11-18: a Peer only reaches its owner, a Lens has no Paseo tools, nobody renames.
// 2026-11-19: Director/HQ opens worktrees too, because a hand-made worktree becomes a separate Paseo project.
// v0.3.2: Supervisor is strictly read-only observability (15 read-only Paseo tools, zero send/create/mutate).
const supervisorReadOnly = [
  "capture_terminal",
  "get_agent_activity",
  "get_agent_status",
  "inspect_schedule",
  "list_agents",
  "list_hosts",
  "list_models",
  "list_pending_permissions",
  "list_profiles",
  "list_providers",
  "list_schedules",
  "list_terminals",
  "list_workspace_scripts",
  "list_workspaces",
  "schedule_logs",
];
const locked: Record<string, string[]> = {
  director: owner,
  hq: owner,
  supervisor: supervisorReadOnly,
  lead: owner,
  peer: ["send_agent_prompt"],
  lens: [],
};

const owners = ["director", "hq", "lead"];

const bypass = [
  "create_schedule",
  "create_heartbeat",
  "run_schedule_once",
  "set_agent_mode",
  "kill_agent",
  "create_terminal",
  "send_terminal_keys",
  "start_workspace_script",
  "archive_workspace",
  "browser_evaluate",
];

test("every harness's roles keep the Paseo endpoint but get only the tools their flows use", async () => {
  const { home } = await fixture();
  const providers = JSON.parse(await readFile(join(home, "providers.json"), "utf8"));
  const allowed = (harness: string, role: string) => {
    const policy = providers[`alliance-${harness}-${role}`].paseoTools;
    // A role with no tools gets no Paseo endpoint at all (every harness).
    assert.equal(policy.enabled, locked[role].length > 0, `${harness} ${role}`);
    return policy.enabled ? paseoCatalog.filter((tool) => !policy.disabledTools.includes(tool)) : [];
  };
  for (const harness of ["claude", "codex", "pi"]) {
    for (const role of roles) {
      const tools = allowed(harness, role);
      assert.deepEqual(tools, allowed("claude", role), `${harness} ${role} matches the other harnesses`);
      assert.deepEqual(
        tools.filter((tool) => bypass.includes(tool)),
        [],
        `${harness} ${role}`,
      );
      assert.deepEqual([...tools].sort(), [...locked[role]].sort(), `${harness} ${role}`);
      // Only an owner answers a child's permission request.
      assert.equal(tools.includes("respond_to_permission"), owners.includes(role), `${harness} ${role}`);
    }
  }
});

test("Claude is offered built-ins only from the role allowlist, whatever Paseo asks for", async () => {
  const { home, cwd } = await fixture();
  const offered = async (role: string) => {
    const plan = await launchPlan(home, `claude-${role}`, ["--tools", "default"], {}, cwd);
    const tools = plan.args[plan.args.indexOf("--tools") + 1].split(",");
    assert.equal(plan.args.filter((arg: string) => arg === "--tools").length, 1);
    return tools;
  };
  for (const role of roles) {
    const tools = await offered(role);
    for (const tool of ["Bash", "Read", "Edit", "Write", "ToolSearch"])
      assert(tools.includes(tool), `${role} ${tool}`);
    for (const tool of [
      "Agent",
      "Task",
      "ScheduleWakeup",
      "CronCreate",
      "SendMessage",
      "Workflow",
      "default",
    ])
      assert(!tools.includes(tool), `${role} ${tool}`);
    assert(!tools.includes("AskUserQuestion"), `${role} AskUserQuestion`);
  }
});
