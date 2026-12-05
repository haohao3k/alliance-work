import { readFile, realpath } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import type { PaseoApi } from "@getpaseo/client";
import { installationScratch, scratchRoot, userScratchBase } from "./scratch.mjs";
import type { MemberRecord } from "./store";

const RAW_TEMP_ROOTS = ["/tmp", "/var/tmp", "/private/tmp", "/private/var/tmp"] as const;
const PASEO_WORKTREE_SEGMENT = /(?:^|\/)\.paseo(?:-[^/]+)?\/worktrees(?:\/|$)/;
const ALLIANCE_UID_DIR = /^alliance-\d+$/;
const MAX_LIST_PAGES = 20;

export type WorkspaceLike = {
  id?: string;
  workspaceId?: string;
  workspaceKind?: string;
  isolation?: string;
  workspaceDirectory?: string | null;
  cwd?: string | null;
  archivingAt?: string | null;
  archivedAt?: string | null;
  gitRuntime?: { isPaseoOwnedWorktree?: boolean | null } | null;
};

export type HygienePathOptions = {
  allianceHome?: string;
  paseoHome?: string | null;
  worktreesRoot?: string | null;
  env?: NodeJS.ProcessEnv;
  includeOsTmpdir?: boolean;
};

type AgentLike = {
  id?: string;
  workspaceId?: string | null;
  cwd?: string | null;
  archivedAt?: string | null;
};

function expandTilde(value: string): string {
  if (value === "~") return homedir();
  if (value.startsWith("~/")) return join(homedir(), value.slice(2));
  return value;
}

/**
 * Resolves symlinks on the longest existing ancestor so macOS `/var/tmp` and `/private/var/tmp`
 * compare identically even when the leaf directory does not exist on disk.
 */
export async function canonicalPath(target: string): Promise<string> {
  const normalized = resolve(target);
  const direct = await realpath(normalized).catch(() => null);
  if (direct) return direct;
  const suffix: string[] = [];
  let current = normalized;
  while (true) {
    const parent = dirname(current);
    if (parent === current) return normalized;
    suffix.unshift(current.slice(parent.length + (parent.endsWith(sep) ? 0 : 1)));
    current = parent;
    const ancestor = await realpath(current).catch(() => null);
    if (ancestor) return join(ancestor, ...suffix);
  }
}

export function isSameOrInside(candidate: string, root: string): boolean {
  const a = resolve(candidate);
  const b = resolve(root);
  if (a === b) return true;
  const prefix = b.endsWith(sep) ? b : `${b}${sep}`;
  return a.startsWith(prefix);
}

export async function sameCanonicalPath(a: string, b: string): Promise<boolean> {
  if (resolve(a) === resolve(b)) return true;
  const [ca, cb] = await Promise.all([canonicalPath(a), canonicalPath(b)]);
  return ca === cb;
}

async function isInsideAny(target: string, roots: readonly string[]): Promise<boolean> {
  if (!roots.length) return false;
  const resolvedTarget = resolve(target);
  const canonicalTarget = await canonicalPath(resolvedTarget);
  for (const root of roots) {
    if (!root) continue;
    const resolvedRoot = resolve(root);
    if (isSameOrInside(resolvedTarget, resolvedRoot) || isSameOrInside(canonicalTarget, resolvedRoot)) {
      return true;
    }
    const canonicalRoot = await canonicalPath(resolvedRoot);
    if (isSameOrInside(canonicalTarget, canonicalRoot)) return true;
  }
  return false;
}

/** Reads `<allianceHome>/installation.json` and `<paseoHome>/config.json` (best-effort) for worktree roots. */
export async function readPaseoWorktreeRoots(
  allianceHome: string,
): Promise<{ paseoHome: string | null; worktreesRoot: string | null }> {
  let paseoHome: string | null = null;
  let worktreesRoot: string | null = null;
  try {
    const installed = JSON.parse(await readFile(join(allianceHome, "installation.json"), "utf8")) as {
      paseoHome?: unknown;
    };
    if (typeof installed?.paseoHome === "string" && installed.paseoHome.trim()) {
      paseoHome = resolve(expandTilde(installed.paseoHome.trim()));
    }
  } catch {
    /* Optional outside installed hosts (e.g. unit tests). */
  }
  if (paseoHome) {
    try {
      const config = JSON.parse(await readFile(join(paseoHome, "config.json"), "utf8")) as {
        worktrees?: { root?: unknown };
      };
      const configured = typeof config?.worktrees?.root === "string" ? config.worktrees.root.trim() : "";
      if (configured) {
        const expanded = expandTilde(configured);
        worktreesRoot = isAbsolute(expanded) ? resolve(expanded) : resolve(paseoHome, expanded);
      }
    } catch {
      /* Missing or unreadable Paseo config falls back to `<paseoHome>/worktrees`. */
    }
  }
  return { paseoHome, worktreesRoot };
}

/** True when `target` lies inside a Paseo-managed worktrees root (`<paseoHome>/worktrees` or `~/.paseo/worktrees`). */
export async function isPaseoWorktreePath(
  target: string,
  options: Pick<HygienePathOptions, "paseoHome" | "worktreesRoot"> = {},
): Promise<boolean> {
  if (!target?.trim()) return false;
  const resolvedTarget = resolve(target);
  const canonicalTarget = await canonicalPath(resolvedTarget);
  if (PASEO_WORKTREE_SEGMENT.test(resolvedTarget) || PASEO_WORKTREE_SEGMENT.test(canonicalTarget)) {
    return true;
  }
  const roots = [
    join(homedir(), ".paseo", "worktrees"),
    join(homedir(), ".paseo-alliance-work", "worktrees"),
  ];
  if (options.paseoHome) roots.push(join(resolve(options.paseoHome), "worktrees"));
  if (options.worktreesRoot) roots.push(resolve(options.worktreesRoot));
  return isInsideAny(resolvedTarget, roots);
}

function isAllianceUidDirUnder(candidate: string, parentRoot: string): boolean {
  const a = resolve(candidate);
  const b = resolve(parentRoot);
  const prefix = b.endsWith(sep) ? b : `${b}${sep}`;
  if (!a.startsWith(prefix)) return false;
  const firstSegment = a.slice(prefix.length).split(sep, 1)[0];
  return ALLIANCE_UID_DIR.test(firstSegment);
}

/** True when `target` lies inside Alliance's per-session scratch namespace (`$ALLIANCE_SCRATCH`, `<scratchRoot>/alliance-<uid>`, etc.). */
export async function isAllianceScratchPath(
  target: string,
  options: Pick<HygienePathOptions, "allianceHome" | "env"> = {},
): Promise<boolean> {
  if (!target?.trim()) return false;
  const resolvedTarget = resolve(target);
  const canonicalTarget = await canonicalPath(resolvedTarget);
  const env = options.env ?? process.env;
  const roots: string[] = [];
  const declaredScratch = env.ALLIANCE_SCRATCH?.trim();
  if (declaredScratch && isAbsolute(declaredScratch)) roots.push(resolve(declaredScratch));
  let configuredScratchBase: string | null = null;
  try {
    configuredScratchBase = scratchRoot(env);
    roots.push(userScratchBase({ env }));
    if (options.allianceHome) roots.push(installationScratch(options.allianceHome, { env }));
  } catch {
    /* Ignore invalid ALLIANCE_SCRATCH_ROOT values during classification. */
  }
  if (await isInsideAny(resolvedTarget, roots)) return true;

  // Match `alliance-<uid>` only directly beneath a temp or configured scratch root—never arbitrary persistent repos like `~/src/alliance-2026`.
  const uidParents = [...RAW_TEMP_ROOTS, tmpdir(), ...(configuredScratchBase ? [configuredScratchBase] : [])];
  for (const parent of uidParents) {
    const resolvedParent = resolve(parent);
    if (isAllianceUidDirUnder(resolvedTarget, resolvedParent)) return true;
    const canonicalParent = await canonicalPath(resolvedParent);
    if (isAllianceUidDirUnder(canonicalTarget, canonicalParent)) return true;
  }
  return false;
}

/**
 * True when `target` lies inside a raw scratch or temp directory (`/tmp`, `/var/tmp`, `/private/tmp`,
 * `/private/var/tmp`, Alliance scratch namespaces, and optionally `os.tmpdir()`).
 */
export async function isScratchOrTempPath(
  target: string,
  options: HygienePathOptions = {},
): Promise<boolean> {
  if (!target?.trim()) return false;
  if (await isAllianceScratchPath(target, options)) return true;
  const roots: string[] = [...RAW_TEMP_ROOTS];
  if (options.includeOsTmpdir) {
    roots.push(tmpdir());
  }
  return isInsideAny(target, roots);
}

async function isDisposableTestFixtureSibling(
  workspaceDir: string,
  allianceHome: string,
  options: HygienePathOptions,
): Promise<boolean> {
  if (!(await isScratchOrTempPath(allianceHome, { ...options, includeOsTmpdir: false }))) return false;
  const container = await canonicalPath(dirname(resolve(allianceHome)));
  const tempRoots = await Promise.all([...RAW_TEMP_ROOTS, tmpdir()].map((root) => canonicalPath(root)));
  // Only treat a dedicated per-test subdirectory (strictly deeper than `/tmp` or `/var/tmp`) as a fixture container.
  if (tempRoots.includes(container)) return false;
  const canonicalWs = await canonicalPath(workspaceDir);
  return isSameOrInside(canonicalWs, container);
}

/**
 * Identifies ephemeral Paseo workspaces eligible for automatic archival once empty:
 * - Git worktree workspaces (`workspaceKind === "worktree"`, `isolation === "worktree"`,
 *   `gitRuntime.isPaseoOwnedWorktree`, or directory under `<paseoHome>/worktrees` / `~/.paseo/worktrees`).
 * - Raw scratch/temp workspaces (`/tmp`, `/var/tmp`, `/private/tmp`, `/private/var/tmp`,
 *   `<allianceScratchRoot>`, or `alliance-<uid>`).
 *
 * Persistent user project directories (e.g. `~/src/mbb`, `~/alliance-workspace`, `~/.alliance-work`)
 * MUST always return `false`.
 */
export async function isEphemeralWorkspace(
  workspace: WorkspaceLike | null,
  workspaceDir: string | null,
  options: {
    allianceHome: string;
    paseoHome?: string | null;
    worktreesRoot?: string | null;
    env?: NodeJS.ProcessEnv;
  },
): Promise<boolean> {
  const isWorktree =
    workspace?.workspaceKind === "worktree" ||
    workspace?.isolation === "worktree" ||
    workspace?.gitRuntime?.isPaseoOwnedWorktree === true ||
    Boolean(workspaceDir && (await isPaseoWorktreePath(workspaceDir, options)));
  if (isWorktree) return true;

  if (!workspaceDir) return false;
  // Never archive Alliance's own home directory or anything inside it (e.g. `~/.alliance-work`).
  const [canonicalWs, canonicalHome] = await Promise.all([
    canonicalPath(workspaceDir),
    canonicalPath(options.allianceHome),
  ]);
  if (isSameOrInside(canonicalWs, canonicalHome)) return false;
  // Per-session Alliance scratch directories are always ephemeral.
  if (await isAllianceScratchPath(workspaceDir, options)) return true;
  if (!(await isScratchOrTempPath(workspaceDir, { ...options, includeOsTmpdir: false }))) return false;
  // Preserve local fixture repos sitting beside a disposable temp test home (e.g. Linux `/tmp/alliance-maint-*/auto-room`).
  if (await isDisposableTestFixtureSibling(workspaceDir, options.allianceHome, options)) return false;
  return true;
}

function workspaceIdOf(entry: WorkspaceLike | null | undefined): string | null {
  const id = entry?.id ?? entry?.workspaceId;
  return typeof id === "string" && id.trim() ? id : null;
}

function workspaceDirectoryOf(entry: WorkspaceLike | null | undefined): string | null {
  const dir = entry?.workspaceDirectory ?? entry?.cwd;
  return typeof dir === "string" && dir.trim() ? dir : null;
}

async function listAllWorkspaces(paseo: PaseoApi): Promise<WorkspaceLike[]> {
  if (typeof paseo.workspaces?.list !== "function") return [];
  const entries: WorkspaceLike[] = [];
  const seenCursors = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < MAX_LIST_PAGES; page++) {
    const result = cursor
      ? await paseo.workspaces.list({ page: { limit: 200, cursor } })
      : await paseo.workspaces.list();
    if (Array.isArray(result?.entries)) {
      entries.push(...(result.entries as WorkspaceLike[]));
    }
    const nextCursor = result?.pageInfo?.nextCursor ?? undefined;
    if (!nextCursor || seenCursors.has(nextCursor)) break;
    seenCursors.add(nextCursor);
    cursor = nextCursor;
  }
  return entries;
}

async function listAllLiveAgents(paseo: PaseoApi): Promise<AgentLike[] | null> {
  if (typeof paseo.agents?.list !== "function") return null;
  const agents: AgentLike[] = [];
  const seenCursors = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < MAX_LIST_PAGES; page++) {
    const result = cursor
      ? await paseo.agents.list({ page: { limit: 200, cursor } })
      : await paseo.agents.list();
    if (!result || !Array.isArray(result.entries)) return null;
    for (const raw of result.entries) {
      const agent = raw && typeof raw === "object" && "agent" in raw ? raw.agent : raw;
      if (agent && typeof agent === "object") agents.push(agent as AgentLike);
    }
    const nextCursor = result?.pageInfo?.nextCursor ?? undefined;
    if (!nextCursor) return agents;
    if (seenCursors.has(nextCursor)) return null;
    seenCursors.add(nextCursor);
    cursor = nextCursor;
  }
  return null;
}

async function resolveWorkspaceTarget(
  paseo: PaseoApi,
  input: {
    agentId: string;
    workspaceId?: string | null;
    cwd?: string | null;
    roomWorkspaceId?: string | null;
    roomCwd?: string | null;
  },
): Promise<{ workspaceId: string; descriptor: WorkspaceLike; directory: string | null } | null> {
  let workspaceId = input.workspaceId?.trim() || null;
  let effectiveCwd = input.cwd?.trim() || null;

  if (!workspaceId && typeof paseo.agents?.ref === "function") {
    const live = await paseo.agents
      .ref(input.agentId)
      .refresh()
      .catch(() => null);
    if (live?.agent?.workspaceId) workspaceId = live.agent.workspaceId;
    if (!effectiveCwd && live?.agent?.cwd) effectiveCwd = live.agent.cwd;
  }

  let descriptor: WorkspaceLike | null = null;
  if (workspaceId && typeof paseo.workspaces?.ref === "function") {
    descriptor = (await paseo.workspaces
      .ref(workspaceId)
      .refresh()
      .catch(() => null)) as WorkspaceLike | null;
  }

  const needsListLookup =
    !workspaceId ||
    !descriptor ||
    (descriptor.workspaceKind == null &&
      descriptor.isolation == null &&
      descriptor.gitRuntime?.isPaseoOwnedWorktree == null &&
      !workspaceDirectoryOf(descriptor));

  if (needsListLookup) {
    const listed = await listAllWorkspaces(paseo).catch(() => []);
    if (workspaceId) {
      const match = listed.find((entry) => workspaceIdOf(entry) === workspaceId);
      if (match) descriptor = descriptor ? { ...descriptor, ...match } : match;
    } else if (effectiveCwd) {
      for (const entry of listed) {
        const dir = workspaceDirectoryOf(entry);
        if (dir && (await sameCanonicalPath(dir, effectiveCwd))) {
          descriptor = entry;
          workspaceId = workspaceIdOf(entry);
          break;
        }
      }
    }
  }

  // Only fall back to the room's workspace when the member actually ran in the room's own directory
  // (never when the member ran in a separate worktree or scratch checkout).
  if (!workspaceId && input.roomWorkspaceId) {
    const sameAsRoom =
      !effectiveCwd || !input.roomCwd || (await sameCanonicalPath(effectiveCwd, input.roomCwd));
    if (sameAsRoom) {
      workspaceId = input.roomWorkspaceId;
      if (typeof paseo.workspaces?.ref === "function") {
        descriptor = (await paseo.workspaces
          .ref(workspaceId)
          .refresh()
          .catch(() => null)) as WorkspaceLike | null;
      }
      if (!descriptor) {
        const listed = await listAllWorkspaces(paseo).catch(() => []);
        descriptor = listed.find((entry) => workspaceIdOf(entry) === workspaceId) ?? null;
      }
    }
  }

  if (!workspaceId || !descriptor) return null;
  const directory = workspaceDirectoryOf(descriptor) ?? effectiveCwd;
  return { workspaceId, descriptor, directory };
}

export type EphemeralArchiveResult = {
  archived: boolean;
  workspaceId?: string;
  reason: string;
};

/**
 * Best-effort, idempotent cleanup that archives an empty ephemeral Paseo workspace once its last
 * agent has been archived. Respects `readOnly`, verifies emptiness against BOTH `store.members()`
 * and live `paseo.agents.list()`, and never throws or archives persistent user projects.
 */
export async function archiveEmptyEphemeralWorkspace(input: {
  allianceHome: string;
  readOnly: boolean;
  store: {
    members(): readonly MemberRecord[];
    room(id: string): { cwd: string; workspaceId: string };
  };
  paseo: PaseoApi;
  agentId: string;
  excludeAgentId?: string | null;
  workspaceId?: string | null;
  cwd?: string | null;
  roomId?: string | null;
  inFlight?: Set<string>;
  env?: NodeJS.ProcessEnv;
}): Promise<EphemeralArchiveResult> {
  if (input.readOnly) return { archived: false, reason: "read-only" };
  const hasArchiveApi =
    typeof input.paseo?.workspaces?.archive === "function" ||
    typeof input.paseo?.workspaces?.ref === "function";
  if (!hasArchiveApi) return { archived: false, reason: "unsupported-api" };

  let roomWorkspaceId: string | null = null;
  let roomCwd: string | null = null;
  if (input.roomId) {
    try {
      const room = input.store.room(input.roomId);
      roomWorkspaceId = room.workspaceId;
      roomCwd = room.cwd;
    } catch {
      /* Room lookup is optional. */
    }
  }

  try {
    const target = await resolveWorkspaceTarget(input.paseo, {
      agentId: input.agentId,
      workspaceId: input.workspaceId,
      cwd: input.cwd,
      roomWorkspaceId,
      roomCwd,
    });
    if (!target) return { archived: false, reason: "workspace-not-found" };

    const { workspaceId, descriptor, directory } = target;
    if (descriptor.archivingAt != null || descriptor.archivedAt != null) {
      return { archived: false, workspaceId, reason: "already-archived" };
    }

    const { paseoHome, worktreesRoot } = await readPaseoWorktreeRoots(input.allianceHome);
    const ephemeral = await isEphemeralWorkspace(descriptor, directory, {
      allianceHome: input.allianceHome,
      paseoHome,
      worktreesRoot,
      env: input.env,
    });
    if (!ephemeral) return { archived: false, workspaceId, reason: "persistent-workspace" };

    // 1. Verify ZERO unarchived store members remain bound to this workspace.
    for (const member of input.store.members()) {
      if (input.excludeAgentId && member.id === input.excludeAgentId) continue;
      if (member.archivedAt || member.handbackPhase === "archived") continue;
      if (member.workspaceId) {
        if (member.workspaceId === workspaceId) {
          return { archived: false, workspaceId, reason: "store-member-active" };
        }
        continue;
      }
      if (member.cwd && directory) {
        if (await sameCanonicalPath(member.cwd, directory)) {
          return { archived: false, workspaceId, reason: "store-member-active" };
        }
        continue;
      }
      if (!member.cwd) {
        try {
          if (input.store.room(member.roomId).workspaceId === workspaceId) {
            return { archived: false, workspaceId, reason: "store-member-active" };
          }
        } catch {
          /* Ignore orphaned member roomId. */
        }
      }
    }

    // 2. Verify ZERO unarchived live agents in Paseo remain bound to this workspace.
    const liveAgents = await listAllLiveAgents(input.paseo);
    if (!liveAgents) return { archived: false, workspaceId, reason: "live-agents-unavailable" };
    for (const agent of liveAgents) {
      if (input.excludeAgentId && agent.id === input.excludeAgentId) continue;
      if (agent.archivedAt != null) continue;
      if (agent.workspaceId === workspaceId) {
        return { archived: false, workspaceId, reason: "live-agent-active" };
      }
      if (!agent.workspaceId && agent.cwd && directory && (await sameCanonicalPath(agent.cwd, directory))) {
        return { archived: false, workspaceId, reason: "live-agent-active" };
      }
    }

    if (input.inFlight?.has(workspaceId)) {
      return { archived: false, workspaceId, reason: "in-flight" };
    }
    input.inFlight?.add(workspaceId);
    try {
      if (typeof input.paseo.workspaces?.archive === "function") {
        const result = await input.paseo.workspaces.archive(workspaceId);
        if (result?.error) return { archived: false, workspaceId, reason: result.error };
        return { archived: true, workspaceId, reason: "archived" };
      }
      const handle = input.paseo.workspaces?.ref?.(workspaceId);
      if (typeof handle?.archive === "function") {
        const result = await handle.archive();
        if (result?.error) return { archived: false, workspaceId, reason: result.error };
        return { archived: true, workspaceId, reason: "archived" };
      }
      return { archived: false, workspaceId, reason: "unsupported-api" };
    } finally {
      input.inFlight?.delete(workspaceId);
    }
  } catch {
    /* Best-effort, idempotent: never break agent archival if Paseo archive fails or is unsupported. */
    return { archived: false, reason: "error" };
  }
}
