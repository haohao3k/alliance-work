import { readFile, realpath } from "node:fs/promises";
import { join } from "node:path";
import type { PaseoApi } from "@getpaseo/client";
import { roleChildren } from "../shared/role-tools.mjs";
import { parentProvider, SUPERVISOR_CREATES_NOTHING } from "./native-gate";
import { allianceProvider } from "./runtime";

export type GateRoom = { id: string; cwd: string };
export type GateMember = {
  id: string;
  role: string;
  parentId?: string | null;
  cwd?: string;
  archivedAt?: string;
  decision?: string;
};
export type GateRuntime = {
  home: string;
  /** The room an Alliance session in this directory belongs to, null when none exists yet. */
  peekRoom(cwd: string): Promise<GateRoom | null>;
  /** Optional member store used to refuse concurrent writable sessions in the same checkout. */
  store?: { members(roomId?: string): readonly GateMember[] };
};

/** Roles that write code in a checkout and must not collide in the same directory. */
export const WRITABLE_ROLES = new Set(["lead", "peer"]);

/** The directories the Human reserves for HQ alone: `<home>/hq-workspaces.json`. */
export const HQ_SETTINGS = "hq-workspaces.json";
async function settings(home: string): Promise<{ hq: string[]; exempt: string[] }> {
  try {
    const value = JSON.parse(await readFile(join(home, HQ_SETTINGS), "utf8"));
    const paths = (list: unknown) =>
      Array.isArray(list) ? list.filter((item): item is string => typeof item === "string") : [];
    return { hq: paths(value?.hq), exempt: paths(value?.exempt) };
  } catch {
    // Missing or unreadable: nothing is reserved; a bad file never blocks a launch.
    return { hq: [], exempt: [] };
  }
}
const resolved = (path: string) => realpath(path).catch(() => path);

/**
 * Whether sessions created for this directory land in an HQ workspace: only when the Human listed it (or
 * its room's directory) under `hq`; `exempt` wins. Nothing is derived from who is in the room: a new room
 * always starts with HQ alone, so deriving it from membership (0.2.0) refused every project's first Lead.
 */
export async function hqWorkspace(cwd: string, runtime: GateRuntime): Promise<{ cwd: string } | null> {
  const room = await runtime.peekRoom(cwd).catch(() => null);
  const places = new Set([await resolved(cwd), ...(room ? [room.cwd] : [])]);
  const { hq, exempt } = await settings(runtime.home);
  const listed = async (paths: string[]) => {
    for (const path of paths) if (places.has(await resolved(path))) return true;
    return false;
  };
  if (await listed(exempt)) return null;
  return (await listed(hq)) ? { cwd: room?.cwd ?? [...places][0] } : null;
}

/**
 * Refuses spawning a second live writable member (`lead` or `peer`) into a checkout already occupied
 * by another active (non-archived, non-stopped, unconcluded) writable member. A Lead owns coordination
 * of its checkout and may delegate to one Peer inside that same checkout; a second concurrent Peer or
 * any sibling Lead/Peer collision still requires an isolated worktree. Read-only roles (`lens`,
 * `supervisor`) and `hq` are never blocked and never block a writer.
 */
async function concurrentWriterRefusal(
  request: { agentId?: string; cwd: string },
  childRole: string,
  parent: { id: string; role: string },
  gate: GateRuntime,
  paseo: PaseoApi,
): Promise<string | null> {
  if (!WRITABLE_ROLES.has(childRole) || !gate.store) return null;
  const room = await gate.peekRoom(request.cwd).catch(() => null);
  const targetCwd = await resolved(request.cwd);
  const candidates = gate.store.members(room?.id);
  for (const member of candidates) {
    if (request.agentId && member.id === request.agentId) continue;
    if (!WRITABLE_ROLES.has(member.role)) continue;
    if (member.id === parent.id && member.role === "lead" && childRole === "peer") continue;
    if (
      request.agentId &&
      member.parentId === request.agentId &&
      childRole === "lead" &&
      member.role === "peer"
    )
      continue;
    if (member.archivedAt) continue;
    if (member.decision === "accepted" || member.decision === "closed") continue;
    const memberCwd = member.cwd ?? room?.cwd;
    if (!memberCwd || (await resolved(memberCwd)) !== targetCwd) continue;
    const live = await paseo.agents
      .ref(member.id)
      .refresh()
      .catch(() => null);
    const status: string | undefined = live?.agent?.status;
    if (!live?.agent || live.agent.archivedAt != null || status === "stopped") continue;
    const activelyRunning = Boolean(status && ["running", "starting", "initializing"].includes(status));
    // `accepted` and `closed` are already skipped above; any remaining delegated child (`open` or `rejected`
    // awaiting rework) still owns its checkout even while idle between turns or held on quota.
    const unconcludedDelegatedChild = Boolean(member.parentId);
    if (!activelyRunning && !unconcludedDelegatedChild) continue;
    return `Cannot create writable ${childRole} in ${targetCwd}: another active writable ${member.role} (${member.id}) already occupies this checkout (concurrent writer collision). Create an isolated worktree first via create_workspace (or \`paseo agent run --new-workspace local\`), then pass its workspaceId to create_agent. Read-only roles (lens, supervisor) may share this checkout.`;
  }
  return null;
}

/**
 * Why an Alliance member may not create this Alliance session, or null. Applies to a session a member
 * creates (MCP create_agent, `paseo agent run` with PASEO_AGENT_ID, a WebSocket callerAgentId): the
 * Human's own sessions have no parent and stay unrestricted, and only creation is gated (resume,
 * refresh and import are not), so a running member is never touched.
 */
export async function memberCreationRefusal(
  request: {
    agentId?: string;
    reason: string;
    provider: string;
    cwd: string;
    labels: Readonly<Record<string, string>>;
  },
  paseo: PaseoApi,
  runtime: () => Promise<GateRuntime>,
): Promise<string | null> {
  const child = allianceProvider(request.provider);
  if (request.reason !== "create" || !child) return null;
  const found = await parentProvider(request.labels, paseo);
  if (!found) return null;
  if ("error" in found)
    return `${request.provider} refused: cannot read parent ${found.id} to check the role rules (${found.error})`;
  const parent = found.provider ? allianceProvider(found.provider) : null;
  if (!parent) return null;
  const allowed = roleChildren[parent.role];
  if (allowed && !allowed.includes(child.role)) return SUPERVISOR_CREATES_NOTHING;
  if (child.role === "hq") return null;
  const gate = await runtime();
  const hq = await hqWorkspace(request.cwd, gate);
  if (hq)
    return `A ${child.role} cannot be created in the HQ workspace ${hq.cwd}: the Human reserved that directory for HQ. Create it in the project's repo: call create_workspace (isolation: "local", path: "<repo>") and pass its workspaceId to create_agent, or use an existing repo workspace's workspaceId, or \`paseo agent run --workspace ID\`. The reservation is the "hq" list in ${join(gate.home, HQ_SETTINGS)}.`;
  return concurrentWriterRefusal(request, child.role, { id: found.id, role: parent.role }, gate, paseo);
}
