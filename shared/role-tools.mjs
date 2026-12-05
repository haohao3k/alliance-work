// Per-role tool surface. Alliance coordinates through the `alliance-work` CLI and a few native Paseo
// calls; everything else a harness or Paseo offers is either unused or bypasses room policy
// (native schedules instead of Alliance wakeups, answering or switching a child's permissions,
// harness-local subagents/wakeups outside the room model policy).

/** Every tool Paseo 0.16.2 can register on /mcp/agents; a drift test compares it with the daemon. */
export const paseoCatalog = [
  "archive_agent",
  "archive_workspace",
  "cancel_agent",
  "capture_terminal",
  "create_agent",
  "create_heartbeat",
  "create_schedule",
  "create_terminal",
  "create_workspace",
  "delete_heartbeat",
  "delete_schedule",
  "get_agent_activity",
  "get_agent_status",
  "inspect_provider",
  "inspect_schedule",
  "kill_agent",
  "kill_terminal",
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
  "pause_schedule",
  "rename_workspace",
  "respond_to_permission",
  "resume_schedule",
  "run_schedule_once",
  "schedule_logs",
  "send_agent_prompt",
  "send_terminal_keys",
  "set_agent_mode",
  "speak",
  "start_workspace_script",
  "stop_workspace_script",
  "update_agent",
  "update_schedule",
  // Registered only when the daemon enables its browser tools.
  ...[
    "back",
    "click",
    "close_tab",
    "drag",
    "evaluate",
    "fill",
    "forward",
    "hover",
    "keypress",
    "list_tabs",
    "logs",
    "navigate",
    "new_tab",
    "reload",
    "resize",
    "screenshot",
    "scroll",
    "select",
    "snapshot",
    "type",
    "upload",
    "wait",
  ].map((name) => `browser_${name}`),
];

// Owners (Director/legacy HQ and Lead) create, steer, retire and cancel the children they own, and
// answer a child's permission request, as Paseo's own notice asks (auto-deny still applies at 5
// minutes). list_providers omits model IDs and efforts in Paseo 0.16.2, so choosing a child's model
// also needs list_models. Titles are set on create_agent, so there is no update_agent. Director and
// Lead open a child's worktree through create_workspace: a worktree opened any other way becomes a
// separate Paseo project.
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
// The Supervisor is strictly read-only observability (+ reporting up to Director via `alliance-work tell`);
// it never creates, cancels, archives, places workspaces, answers permissions, or steers Lead/Peer/Lens.
const supervisor = [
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

/**
 * Exact Paseo MCP allowlist per role. A Peer is a leaf that only reaches its owner; a Lens has no Paseo
 * tools at all (its independence is the point), so it gets no Paseo endpoint. Legacy `hq` mirrors `director`.
 */
export const rolePaseoTools = {
  director: owner,
  hq: owner,
  supervisor,
  lead: owner,
  peer: ["send_agent_prompt"],
  lens: [],
};

/** Claude built-ins every role keeps; MCP tools are unaffected by `--tools`. */
const claudeCommon = [
  "Bash",
  "Edit",
  "Glob",
  "Grep",
  "Monitor",
  "NotebookEdit",
  "Read",
  "Skill",
  "TaskOutput",
  "TaskStop",
  "ToolSearch",
  "WebFetch",
  "WebSearch",
  "Write",
];

/** Paseo's per-provider policy: deny every cataloged tool the role does not use; no tools, no endpoint. */
export function paseoToolPolicy(role) {
  const allowed = rolePaseoTools[role];
  if (!allowed) throw new Error(`Unknown role: ${role}`);
  if (!allowed.length) return { enabled: false };
  return { enabled: true, disabledTools: paseoCatalog.filter((name) => !allowed.includes(name)) };
}

/** Allowlist for Claude's `--tools`: a built-in not named here (or added later) is not offered. */
export function claudeBuiltinTools(role) {
  if (!rolePaseoTools[role]) throw new Error(`Unknown role: ${role}`);
  return [...claudeCommon];
}

/** Oldest Codex the tool surface supports: code mode (the `exec` tool) arrived in 0.167. */
export const CODEX_MIN_VERSION = "0.167.0";

/**
 * The child roles a member of that role may create where the Human's design restricts it: the Supervisor
 * creates nothing. No other role is restricted by role: HQ judges whether a request needs a Lead and a
 * Supervisor or one Peer or Lens (0.2.0 refused HQ's Peers and Lenses, which blocked "call me a lens").
 * The Alliance gate refuses a creation outside this table.
 */
/** @type {Partial<Record<string, string[]>>} */
export const roleChildren = { supervisor: [] };

/** The roles a member of that role is expected to create, for the message that names the alternative. */
/** @param {string} role */
export const childRoles = (role) =>
  roleChildren[role] ??
  (role === "director" || role === "hq" ? ["lead", "supervisor", "peer", "lens"] : ["peer", "lens"]);

/**
 * The harness mode that asks for no approval. Nobody is there to approve a member's commands (a request is
 * denied after 5 minutes), so a member created in an asking mode only stalls: every role but Director/HQ,
 * whose mode the Human picks, runs in this one whatever its creator asked for. Pi has no modes.
 */
const fullAccessMode = {
  claude: "bypassPermissions",
  codex: "full-access",
  devin: "bypass",
  agy: "auto",
};
/** @param {string} harness @param {string} role @param {string | null | undefined} requested */
export const memberMode = (harness, role, requested) =>
  role === "director" || role === "hq" ? requested : (fullAccessMode[harness] ?? requested);
