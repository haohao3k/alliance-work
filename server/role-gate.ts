import { execFile } from "node:child_process";
import { readFile, realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import type { PaseoApi } from "@getpaseo/client";
import { isDirectorRole } from "../shared/contracts";
import { roleChildren } from "../shared/role-tools.mjs";
import { parentProvider, SUPERVISOR_CREATES_NOTHING } from "./native-gate";
import { allianceProvider } from "./runtime";
import {
  isPaseoWorktreePath,
  isScratchOrTempPath,
  readPaseoWorktreeRoots,
  sameCanonicalPath,
} from "./workspace-hygiene";

const exec = promisify(execFile);

export type GateRoom = { id: string; cwd: string };
export type GateMember = {
  id: string;
  role: string;
  roomId?: string;
  parentId?: string | null;
  cwd?: string;
  archivedAt?: string;
  handbackPhase?: string;
  decision?: string;
};
export type GateRuntime = {
  home: string;
  /** The room an Alliance session in this directory belongs to, null when none exists yet. */
  peekRoom(cwd: string): Promise<GateRoom | null>;
  /** Optional member store used to enforce singleton guards, workspace hygiene, and refuse concurrent writers. */
  store?: {
    members(roomId?: string): readonly GateMember[];
    room?(id: string): GateRoom;
    rooms?(): readonly GateRoom[];
  };
};

/** Roles that write code in a checkout and must not collide in the same directory. */
export const WRITABLE_ROLES = new Set(["lead", "peer"]);

/** The directories the Human reserves for Director/HQ alone: `<home>/hq-workspaces.json`. */
export const HQ_SETTINGS = "hq-workspaces.json";
async function settings(home: string): Promise<{ hq: string[]; exempt: string[] }> {
  try {
    const value = JSON.parse(await readFile(join(home, HQ_SETTINGS), "utf8"));
    const paths = (list: unknown) =>
      Array.isArray(list) ? list.filter((item): item is string => typeof item === "string") : [];
    return { hq: [...paths(value?.director), ...paths(value?.hq)], exempt: paths(value?.exempt) };
  } catch {
    // Missing or unreadable: nothing is reserved; a bad file never blocks a launch.
    return { hq: [], exempt: [] };
  }
}
const resolved = (path: string) => realpath(path).catch(() => path);

async function gitCommonDir(cwd: string): Promise<string | null> {
  try {
    const out = await exec("git", ["rev-parse", "--git-common-dir"], { cwd, timeout: 4000 });
    return await realpath(resolve(cwd, out.stdout.trim())).catch(() => null);
  } catch {
    return null;
  }
}

/**
 * Whether sessions created for this directory land in a Director/HQ workspace: only when the Human
 * listed it (or its room's directory) under `director` or `hq`; `exempt` wins.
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

async function isMemberLiveUnarchived(id: string, paseo: PaseoApi): Promise<boolean> {
  if (typeof paseo?.agents?.ref !== "function") return true;
  try {
    const live = await paseo.agents.ref(id).refresh();
    if (!live?.agent) return false;
    return live.agent.archivedAt == null;
  } catch {
    // Transient daemon read error: keep unarchived store record live rather than silently bypassing singleton guards.
    return true;
  }
}

async function liveAgentsFromPaseo(paseo: PaseoApi) {
  if (typeof paseo?.agents?.list !== "function") return [];
  try {
    const listed = await paseo.agents.list();
    return listed?.entries?.map((entry) => entry.agent) ?? [];
  } catch {
    return [];
  }
}

function storeRoomCwd(gate: GateRuntime, roomId: string | undefined): string | undefined {
  if (!roomId || !gate.store?.room) return undefined;
  try {
    return gate.store.room(roomId)?.cwd;
  } catch {
    return undefined;
  }
}

/**
 * Enforce v0.3.2 topology singletons for newly created Alliance sessions:
 * 1. Global singleton Director (covers canonical `director` and legacy `hq` together).
 * 2. Per-repository singleton Lead (covers main checkout, git worktrees, and subdirectories of the same repo).
 */
export async function singletonCreationRefusal(
  request: { agentId?: string; provider: string; cwd: string },
  paseo: PaseoApi,
  gate: GateRuntime,
): Promise<string | null> {
  const child = allianceProvider(request.provider);
  if (!child) return null;

  if (isDirectorRole(child.role)) {
    const checked = new Set<string>();
    for (const member of gate.store?.members() ?? []) {
      if (request.agentId && member.id === request.agentId) continue;
      if (!isDirectorRole(member.role)) continue;
      checked.add(member.id);
      if (member.archivedAt || member.handbackPhase === "archived") continue;
      if (await isMemberLiveUnarchived(member.id, paseo)) {
        return `Cannot create ${child.role}: another live Director (${member.id}, role=${member.role}) is already active globally. Only one live Director may exist; reuse ${member.id} or archive it first.`;
      }
    }
    for (const agent of await liveAgentsFromPaseo(paseo)) {
      if (!agent?.id || checked.has(agent.id)) continue;
      if (request.agentId && agent.id === request.agentId) continue;
      if (agent.archivedAt != null) continue;
      const identity = agent.provider ? allianceProvider(agent.provider) : null;
      if (identity && isDirectorRole(identity.role)) {
        return `Cannot create ${child.role}: another live Director (${agent.id}, role=${identity.role}) is already active globally. Only one live Director may exist; reuse ${agent.id} or archive it first.`;
      }
    }
    return null;
  }

  if (child.role === "lead") {
    const targetResolved = await resolved(request.cwd);
    const targetRoom = await gate.peekRoom(request.cwd).catch(() => null);
    const targetRoomResolved = targetRoom ? await resolved(targetRoom.cwd) : null;
    const targetGitRoot =
      (await gitCommonDir(targetResolved)) ??
      (targetRoomResolved ? await gitCommonDir(targetRoomResolved) : null);
    const repoLabel = targetRoom?.cwd ?? targetResolved;

    const sameRepo = async (candCwd: string | undefined, candRoomId: string | undefined) => {
      const effectiveCwd = candCwd ?? storeRoomCwd(gate, candRoomId);
      const candResolved = effectiveCwd ? await resolved(effectiveCwd) : null;
      const candRoom =
        candRoomId && effectiveCwd
          ? { id: candRoomId, cwd: effectiveCwd }
          : candResolved
            ? await gate.peekRoom(candResolved).catch(() => null)
            : null;
      const candRoomResolved = candRoom?.cwd ? await resolved(candRoom.cwd) : null;
      const candGitRoot =
        (candResolved ? await gitCommonDir(candResolved) : null) ??
        (candRoomResolved ? await gitCommonDir(candRoomResolved) : null);
      if (targetGitRoot && candGitRoot) return targetGitRoot === candGitRoot;
      if (targetGitRoot || candGitRoot) return false;
      if (targetRoom?.id && candRoom?.id && targetRoom.id === candRoom.id) return true;
      if (candResolved && (candResolved === targetResolved || candResolved === targetRoomResolved))
        return true;
      return Boolean(
        candRoomResolved && (candRoomResolved === targetResolved || candRoomResolved === targetRoomResolved),
      );
    };

    const checked = new Set<string>();
    for (const member of gate.store?.members() ?? []) {
      if (request.agentId && member.id === request.agentId) continue;
      if (member.role !== "lead") continue;
      checked.add(member.id);
      if (member.archivedAt || member.handbackPhase === "archived") continue;
      if (!(await sameRepo(member.cwd, member.roomId))) continue;
      if (await isMemberLiveUnarchived(member.id, paseo)) {
        return `Cannot create lead for ${repoLabel}: another live Lead (${member.id}) is already active for this repository. At most one live Lead may exist per repository; reuse ${member.id} or archive it first.`;
      }
    }
    for (const agent of await liveAgentsFromPaseo(paseo)) {
      if (!agent?.id || checked.has(agent.id)) continue;
      if (request.agentId && agent.id === request.agentId) continue;
      if (agent.archivedAt != null) continue;
      const identity = agent.provider ? allianceProvider(agent.provider) : null;
      if (identity?.role !== "lead") continue;
      if (!(await sameRepo(agent.cwd, undefined))) continue;
      return `Cannot create lead for ${repoLabel}: another live Lead (${agent.id}) is already active for this repository. At most one live Lead may exist per repository; reuse ${agent.id} or archive it first.`;
    }
  }

  return null;
}

/**
 * Refuses spawning a second live writable member (`lead` or `peer`) into a checkout already occupied
 * by another active (non-archived, non-stopped, unconcluded) writable member. A Lead owns coordination
 * of its checkout and may delegate to one Peer inside that same checkout; a second concurrent Peer or
 * any sibling Lead/Peer collision still requires an isolated worktree. Read-only roles (`lens`,
 * `supervisor`) and `director`/`hq` are never blocked and never block a writer.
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

const OWNER_ROLES = new Set(["director", "hq", "lead"]);

/**
 * Refuses creating a non-root Alliance member (`lead`, `peer`, `lens`, `supervisor`) with a raw
 * scratch/temp `cwd` (`/tmp`, `/var/tmp`, `/private/tmp`, `/private/var/tmp`, `os.tmpdir()`, or
 * `$ALLIANCE_SCRATCH` / `alliance-<uid>`) whenever its parent/owner or room lives in a persistent
 * (non-scratch) directory.
 *
 * Never refuses real Paseo worktree checkouts under `<paseoHome>/worktrees/`, and never
 * false-positives when the parent/root room itself lives in a temp directory (e.g. unit/maintenance tests).
 */
export async function scratchCwdRefusal(
  request: {
    provider: string;
    cwd: string;
    env?: Readonly<Record<string, string>>;
    parentId?: string | null;
    parentCwd?: string | null;
    roomId?: string | null;
  },
  paseo: PaseoApi,
  gate: GateRuntime,
): Promise<string | null> {
  const child = allianceProvider(request.provider);
  if (!child || isDirectorRole(child.role)) return null;

  const { paseoHome, worktreesRoot } = await readPaseoWorktreeRoots(gate.home);
  if (await isPaseoWorktreePath(request.cwd, { paseoHome, worktreesRoot })) return null;

  const env: NodeJS.ProcessEnv = request.env ? { ...process.env, ...request.env } : process.env;
  const pathOptions = { allianceHome: gate.home, env, includeOsTmpdir: true };
  if (!(await isScratchOrTempPath(request.cwd, pathOptions))) return null;

  const isPersistent = async (candidate: string | null | undefined): Promise<boolean> => {
    if (!candidate?.trim()) return false;
    return !(await isScratchOrTempPath(candidate, pathOptions));
  };

  const refusal = `Cannot create ${child.role} with scratch/temp cwd ${request.cwd}: spawning child agents in raw temp or scratch directories creates junk Paseo projects. Keep cwd on the project repository or open an isolated Paseo worktree via create_workspace (isolation: "worktree"), and store scratch files in $ALLIANCE_SCRATCH / $TMPDIR without changing agent cwd.`;

  // When the parent/owner is known (agent.open.before), anchor directly to that parent and its room.
  if (request.parentId || request.parentCwd) {
    const parentMember = request.parentId
      ? gate.store?.members().find((member) => member.id === request.parentId)
      : undefined;
    const parentOwnCwd = request.parentCwd ?? parentMember?.cwd;
    const parentRoomCwd =
      storeRoomCwd(gate, parentMember?.roomId) ??
      (parentOwnCwd ? (await gate.peekRoom(parentOwnCwd).catch(() => null))?.cwd : undefined);
    const targetRoomCwd =
      (request.roomId ? storeRoomCwd(gate, request.roomId) : undefined) ??
      (await gate.peekRoom(request.cwd).catch(() => null))?.cwd;
    for (const anchor of [parentOwnCwd, parentRoomCwd, targetRoomCwd]) {
      if (await isPersistent(anchor)) return refusal;
    }
    return null;
  }

  // Without parentId (agent.create.before / AllianceRuntime.launch), check the target room first.
  const targetRoomCwd =
    (request.roomId ? storeRoomCwd(gate, request.roomId) : undefined) ??
    (await gate.peekRoom(request.cwd).catch(() => null))?.cwd;
  if (await isPersistent(targetRoomCwd)) return refusal;

  // If an unarchived owner already lives directly in this temp cwd, allow (agent.open.before still checks exact parent).
  const storeMembers = gate.store?.members() ?? [];
  for (const member of storeMembers) {
    if (!OWNER_ROLES.has(member.role) || member.archivedAt || member.handbackPhase === "archived") continue;
    const cwd = member.cwd ?? storeRoomCwd(gate, member.roomId);
    if (cwd && (await sameCanonicalPath(cwd, request.cwd))) return null;
  }

  const liveAgents = await liveAgentsFromPaseo(paseo);
  for (const agent of liveAgents) {
    if (!agent || agent.archivedAt != null) continue;
    const identity = agent.provider ? allianceProvider(agent.provider) : null;
    if (!identity || !OWNER_ROLES.has(identity.role)) continue;
    if (agent.cwd && (await sameCanonicalPath(agent.cwd, request.cwd))) return null;
  }

  // Refuse when any room or active owner in this installation lives in a persistent directory.
  for (const room of gate.store?.rooms?.() ?? []) {
    if (await isPersistent(room.cwd)) return refusal;
  }
  for (const member of storeMembers) {
    if (!OWNER_ROLES.has(member.role) || member.archivedAt || member.handbackPhase === "archived") continue;
    const cwd = member.cwd ?? storeRoomCwd(gate, member.roomId);
    if (await isPersistent(cwd)) return refusal;
  }
  for (const agent of liveAgents) {
    if (!agent || agent.archivedAt != null) continue;
    const identity = agent.provider ? allianceProvider(agent.provider) : null;
    if (!identity || !OWNER_ROLES.has(identity.role)) continue;
    if (await isPersistent(agent.cwd)) return refusal;
  }
  return null;
}

/**
 * Why an Alliance session may not be created, or null. Singleton Director and per-repo Lead guards
 * apply to every creation (Human and member alike); workspace reservation, scratch-cwd hygiene,
 * and concurrent-writer rules apply to member-created children. Only creation is gated (resume,
 * refresh and import are not), so a running member is never touched.
 */
export async function memberCreationRefusal(
  request: {
    agentId?: string;
    reason: string;
    provider: string;
    cwd: string;
    labels: Readonly<Record<string, string>>;
    env?: Readonly<Record<string, string>>;
  },
  paseo: PaseoApi,
  runtime: () => Promise<GateRuntime>,
): Promise<string | null> {
  const child = allianceProvider(request.provider);
  if (request.reason !== "create" || !child) return null;
  const found = await parentProvider(request.labels, paseo);
  if (found && "error" in found)
    return `${request.provider} refused: cannot read parent ${found.id} to check the role rules (${found.error})`;
  const parent = found?.provider ? allianceProvider(found.provider) : null;
  if (parent) {
    const allowed = roleChildren[parent.role];
    if (allowed && !allowed.includes(child.role)) return SUPERVISOR_CREATES_NOTHING;
  }
  const gate = await runtime();
  const singleton = await singletonCreationRefusal(request, paseo, gate);
  if (singleton) return singleton;
  if (!found || !parent) return null;
  if (isDirectorRole(child.role)) return null;
  const scratch = await scratchCwdRefusal(
    {
      provider: request.provider,
      cwd: request.cwd,
      env: request.env,
      parentId: found.id,
      parentCwd: found.cwd,
    },
    paseo,
    gate,
  );
  if (scratch) return scratch;
  const hq = await hqWorkspace(request.cwd, gate);
  if (hq)
    return `A ${child.role} cannot be created in the HQ workspace ${hq.cwd}: the Human reserved that directory for Director/HQ. Create it in the project's repo: call create_workspace (isolation: "local", path: "<repo>") and pass its workspaceId to create_agent, or use an existing repo workspace's workspaceId, or \`paseo agent run --workspace ID\`. The reservation is the "director" or "hq" list in ${join(gate.home, HQ_SETTINGS)}.`;
  return concurrentWriterRefusal(request, child.role, { id: found.id, role: parent.role }, gate, paseo);
}
