import { randomUUID } from "node:crypto";
import type { PaseoApi } from "@getpaseo/client";
import { type HeartbeatEntry, HeartbeatRecord, HeartbeatRole } from "../shared/contracts";
import { responsibleOwner } from "../shared/operations";
import { type RoomStore, signInHeld } from "./store";

export const HEARTBEAT_MIN_EVERY_MINUTES = 5;
export const HEARTBEAT_DEFAULT_HOURS = 2;
export const HEARTBEAT_MAX_HOURS = 8;
export const HEARTBEAT_DEFAULT_MAX_TICKS = 4;
export const HEARTBEAT_MAX_TICKS_LIMIT = 12;

export const HEARTBEAT_PROMPTS: Readonly<Record<"hq" | "lead", string>> = {
  lead: "[Alliance heartbeat] Check recent activity (`get_agent_activity`) of active Peers for drift against the outcome contract and budget. Redirect early with `alliance-work tell --interrupt` only on real drift; otherwise end quietly without replying. Run `alliance-work heartbeat off` once Peers finish.",
  hq: "[Alliance heartbeat] Check recent progress of active Leads and Peers against the requirement table and mandatory constraints. Intervene only on real drift, repeated failures, or blocked lanes; otherwise end quietly without replying. Run `alliance-work heartbeat off` once active lanes settle.",
};

type LiveAgent = Awaited<ReturnType<PaseoApi["agents"]["list"]>>["entries"][number]["agent"];

export function setHeartbeat(
  store: RoomStore,
  opts: {
    agentId: string;
    everyMinutes: number;
    hours?: number;
    maxTicks?: number;
    now?: number;
  },
): HeartbeatEntry {
  const member = store.member(opts.agentId);
  if (!member || member.archivedAt) {
    throw new Error(`Unknown or archived Alliance member: ${opts.agentId}`);
  }
  const roleParsed = HeartbeatRole.safeParse(member.role);
  if (!roleParsed.success) {
    throw new Error(
      `Role ${member.role} does not run a heartbeat; only HQ or Lead members may enable heartbeat.`,
    );
  }
  if (opts.everyMinutes < HEARTBEAT_MIN_EVERY_MINUTES) {
    throw new Error(
      `--every must be at least ${HEARTBEAT_MIN_EVERY_MINUTES} minutes to avoid excessive wakeups.`,
    );
  }
  const now = opts.now ?? Date.now();
  const hours = opts.hours ?? HEARTBEAT_DEFAULT_HOURS;
  const maxTicks = opts.maxTicks ?? HEARTBEAT_DEFAULT_MAX_TICKS;
  const entry = HeartbeatRecord.parse({
    agentId: opts.agentId,
    role: roleParsed.data,
    everyMinutes: opts.everyMinutes,
    nextAt: now + opts.everyMinutes * 60_000,
    until: now + hours * 3_600_000,
    maxTicks,
    ticksSent: 0,
    createdAt: now,
  });
  store.saveHeartbeat(entry);
  return entry;
}

export function stopHeartbeat(store: RoomStore, agentId: string): boolean {
  return store.deleteHeartbeat(agentId);
}

export function listHeartbeats(store: RoomStore): HeartbeatEntry[] {
  return store.heartbeats().sort((a, b) => a.nextAt - b.nextAt);
}

function isOwnerWaitingOnHuman(store: RoomStore, agentId: string, now: number): boolean {
  const member = store.member(agentId);
  if (!member) return true;
  return Boolean(
    member.archivedAt ||
      member.humanEscalation ||
      member.approvals?.length ||
      signInHeld(member, now) ||
      store.heldUntil(agentId, now) !== null ||
      member.handbackPhase === "waiting" ||
      member.handbackPhase === "blocked" ||
      member.handbackPhase === "archived",
  );
}

function hasActiveWorkingDescendant(
  store: RoomStore,
  ownerId: string,
  liveAgents: ReadonlyMap<string, LiveAgent>,
): boolean {
  const descendants = new Set<string>();
  const queue: string[] = [ownerId];
  const allMembers = store.members();

  while (queue.length > 0) {
    const current = queue.shift() as string;
    for (const member of allMembers) {
      if (member.archivedAt || descendants.has(member.id)) continue;
      if (member.parentId === current || responsibleOwner(member) === current) {
        descendants.add(member.id);
        queue.push(member.id);
      }
    }
  }

  for (const id of descendants) {
    const member = store.member(id);
    if (member) {
      if (member.archivedAt || member.humanEscalation || member.approvals?.length) continue;
    }
    const live = liveAgents.get(id);
    if (live) {
      if (live.archivedAt || live.pendingPermissions?.length) continue;
      if (live.status === "running" || live.status === "initializing") {
        return true;
      }
      continue;
    }
    if (member?.activeTurnStartedAt) return true;
  }
  return false;
}

export interface HeartbeatTickResult {
  checked: number;
  sent: number;
  removed: number;
}

/**
 * AFK-proof heartbeat sweep:
 * - Auto-deletes when owner is archived, waiting/blocked/needsHuman, expired, or reached maxTicks.
 * - Auto-deletes when 0 active non-blocked working descendants exist (0 wasted AFK tokens).
 * - Never stacks ticks while owner is already busy; stops immediately after sending the final tick.
 */
export async function runHeartbeatTick(
  api: PaseoApi,
  store: RoomStore,
  now: number = Date.now(),
  liveMap?: ReadonlyMap<string, LiveAgent>,
): Promise<HeartbeatTickResult> {
  const entries = store.heartbeats();
  let checked = 0;
  let sent = 0;
  let removed = 0;
  if (entries.length === 0) return { checked, sent, removed };

  let liveAgents = liveMap;
  if (!liveAgents) {
    const map = new Map<string, LiveAgent>();
    try {
      const listed = await api.agents.list();
      for (const item of listed.entries) map.set(item.agent.id, item.agent);
    } catch {
      map.clear();
    }
    liveAgents = map;
  }

  for (const row of entries) {
    checked += 1;
    const live =
      liveAgents.get(row.agentId) ??
      (await api.agents
        .ref(row.agentId)
        .refresh()
        .then((r) => r?.agent)
        .catch(() => undefined));

    if (
      !live ||
      live.archivedAt ||
      live.pendingPermissions?.length ||
      isOwnerWaitingOnHuman(store, row.agentId, now) ||
      row.ticksSent >= row.maxTicks ||
      now >= row.until
    ) {
      store.deleteHeartbeat(row.agentId);
      removed += 1;
      continue;
    }
    if (now < row.nextAt) continue;

    if (!hasActiveWorkingDescendant(store, row.agentId, liveAgents)) {
      store.deleteHeartbeat(row.agentId);
      removed += 1;
      continue;
    }

    if (live.status !== "idle" || live.activeTurn) {
      store.saveHeartbeat({ ...row, nextAt: now + row.everyMinutes * 60_000 });
      continue;
    }

    const nextTicksSent = row.ticksSent + 1;
    if (nextTicksSent >= row.maxTicks) {
      store.deleteHeartbeat(row.agentId);
      removed += 1;
    } else {
      store.saveHeartbeat({
        ...row,
        ticksSent: nextTicksSent,
        nextAt: now + row.everyMinutes * 60_000,
      });
    }

    const messageId = randomUUID();
    const text = `${HEARTBEAT_PROMPTS[row.role]} (tick ${nextTicksSent}/${row.maxTicks})`;
    try {
      store.notePluginMessage(row.agentId, messageId, now);
      await api.agents.ref(row.agentId).send(text, { messageId, activeTurnBehavior: "steer" });
      sent += 1;
    } catch {
      /* Delivery failure already bounded by maxTicks/until; never loop-retry. */
    }
  }

  return { checked, sent, removed };
}
