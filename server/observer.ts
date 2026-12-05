import { createHash, randomUUID } from "node:crypto";
import type { PaseoApi } from "@getpaseo/client";
import type { RoleName } from "../shared/contracts";
import { decisionChain } from "./authority";
import { regrounding } from "./instructions";
import { type MemberRecord, type ObserverDigest, type RoomStore, signInHeld } from "./store";

export const LANE_DIGEST_MS = 10 * 60_000;
export const LANE_NOTICE_MS = 6 * 3_600_000;
export const SUPERVISOR_EMPTY_LIMIT = 2;
const MAX_DIGEST_BODY = 2000;
const OBSERVED_ROLES: ReadonlySet<RoleName> = new Set(["lead", "peer", "lens"]);

export type LaneAnomalyKind =
  | "stall"
  | "silent_hang"
  | "tool_loop"
  | "scope_drift"
  | "drift_check"
  | "deadlock"
  | "quota"
  | "signin"
  | "rework"
  | "compaction"
  | "effort"
  | "approval_timeout";

const OBSERVER_RULES =
  "Lane anomaly / semantic-drift digest for the room Supervisor (read-only Safe Workflow Maintainer — information, not a product task). You do not own or decide product work and never steer Lead/Peer/Lens directly. Compare actual diffs/activity and the Radar ledger against the brief's Constraints & Outcome, report verified drift or failures to the Director via `alliance-work tell`, and turn confirmed drift lessons into durable rules in `.alliance/lessons.md` or reversible workflow PRs.";

const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const digestRef = (topic: string, observerId: string) => sha(`${topic}:${observerId}`).slice(0, 8);
const memberKindTag = (memberId: string, kind: LaneAnomalyKind) => `[${kind} @${memberId.slice(0, 12)}]`;

/** Select healthy, non-archived room Supervisors outside the member's decision chain. */
export function selectObservers(
  store: RoomStore,
  member: MemberRecord,
  now: number = Date.now(),
  exclude: readonly (string | null | undefined)[] = [],
): MemberRecord[] {
  if (!OBSERVED_ROLES.has(member.role)) return [];
  const owners = new Set(decisionChain(store, member.id));
  const excluded = new Set(exclude.filter((id): id is string => Boolean(id)));
  return store.members(member.roomId).filter((candidate) => {
    if (candidate.role !== "supervisor") return false;
    if (candidate.id === member.id) return false;
    if (excluded.has(candidate.id) || owners.has(candidate.id)) return false;
    if (candidate.archivedAt) return false;
    if ((candidate.emptyStreak ?? 0) >= SUPERVISOR_EMPTY_LIMIT) return false;
    if (candidate.supervisorHealth) return false;
    if (candidate.approvals?.length) return false;
    if (signInHeld(candidate, now)) return false;
    if (store.heldUntil(candidate.id, now) !== null) return false;
    return true;
  });
}

/**
 * Coalesce a lane anomaly into an idle-only Supervisor digest, deduplicated 1x per topic
 * and 1x per (member, kind) pending batch so Supervisors are never spammed.
 */
export function enqueueObserverAnomaly(
  store: RoomStore,
  member: MemberRecord,
  event: { kind: LaneAnomalyKind; topic: string; what: string },
  now: number = Date.now(),
  exclude: readonly (string | null | undefined)[] = [],
  expiresAt: number = now + LANE_NOTICE_MS,
): ObserverDigest[] {
  const createdOrUpdated: ObserverDigest[] = [];
  const observers = selectObservers(store, member, now, exclude);
  for (const observer of observers) {
    const ref = digestRef(event.topic, observer.id);
    const kindMarker = memberKindTag(member.id, event.kind);
    const line = `- [${event.kind} ${ref}] ${kindMarker} ${event.what.slice(0, 560)}`;
    const mine = store.observerDigests({ roomId: member.roomId, observerId: observer.id });
    if (
      mine.some(
        (d) =>
          (d.status === "pending" || (d.status === "sent" && d.expiresAt > now)) &&
          d.body.includes(`[${event.kind} ${ref}]`),
      )
    ) {
      continue;
    }
    const pending = mine.filter((d) => d.status === "pending");
    if (pending.some((d) => d.body.includes(kindMarker))) continue;

    const lastSentAt = Math.max(0, ...mine.map((d) => d.sentAt ?? 0));
    const earliest = lastSentAt > 0 ? Math.max(now, lastSentAt + LANE_DIGEST_MS) : now;
    const dueAt = Math.min(...pending.map((d) => d.dueAt), earliest);
    const fit = pending.find((d) => `${d.body}\n${line}`.length <= MAX_DIGEST_BODY);
    if (fit) {
      const updated: ObserverDigest = {
        ...fit,
        body: `${fit.body}\n${line}`,
        dueAt: Math.min(fit.dueAt, dueAt),
        expiresAt: Math.max(expiresAt, fit.expiresAt),
      };
      store.saveObserverDigest(updated);
      createdOrUpdated.push(updated);
      continue;
    }
    const digest: ObserverDigest = {
      id: `lane-digest-${sha(`${observer.id}:${member.roomId}:${now}:${ref}`).slice(0, 20)}`,
      roomId: member.roomId,
      observerId: observer.id,
      memberId: member.id,
      kind: event.kind,
      topic: event.topic,
      body: `${OBSERVER_RULES}\n${line}`,
      status: "pending",
      dueAt,
      expiresAt: Math.max(expiresAt, dueAt + 60_000),
      sentAt: null,
      createdAt: now,
    };
    store.saveObserverDigest(digest);
    createdOrUpdated.push(digest);
  }
  return createdOrUpdated;
}

/**
 * Queue a single deduplicated notice for an accountable owner (e.g. sign-in failure or quota limit).
 * Stored in `observer_digests` so it is delivered once when the owner is idle and never spams.
 */
export function enqueueOwnerNotice(
  store: RoomStore,
  input: {
    key: string;
    roomId: string;
    ownerId: string;
    memberId: string;
    kind: LaneAnomalyKind;
    body: string;
    now?: number;
    expiresAt?: number;
  },
): ObserverDigest | null {
  const now = input.now ?? Date.now();
  const expiresAt = input.expiresAt ?? now + LANE_NOTICE_MS;
  const existing = store.observerDigests({ roomId: input.roomId, observerId: input.ownerId });
  if (existing.some((d) => d.id === input.key && (d.status === "pending" || d.expiresAt > now))) {
    return null;
  }
  const digest: ObserverDigest = {
    id: input.key,
    roomId: input.roomId,
    observerId: input.ownerId,
    memberId: input.memberId,
    kind: input.kind,
    topic: input.key,
    body: input.body,
    status: "pending",
    dueAt: now,
    expiresAt,
    sentAt: null,
    createdAt: now,
  };
  store.saveObserverDigest(digest);
  return digest;
}

const activeFlushes = new WeakMap<RoomStore, Promise<number>>();

/** Flush due observer digests & one-shot owner notices only when the recipient is idle. */
export async function flushDueObserverDigests(
  api: PaseoApi,
  store: RoomStore,
  now: number = Date.now(),
): Promise<number> {
  const inFlight = activeFlushes.get(store);
  if (inFlight) return inFlight;
  const run = executeFlush(api, store, now).finally(() => {
    if (activeFlushes.get(store) === run) activeFlushes.delete(store);
  });
  activeFlushes.set(store, run);
  return run;
}

async function executeFlush(api: PaseoApi, store: RoomStore, now: number): Promise<number> {
  const pending = store.observerDigests({ status: "pending" });
  let sentCount = 0;
  for (const digest of pending) {
    if (digest.expiresAt <= now) {
      store.saveObserverDigest({ ...digest, status: "expired" });
      continue;
    }
    if (digest.dueAt > now) continue;

    const target = store.member(digest.observerId);
    const isOperationalNotice = digest.kind === "quota" || digest.kind === "signin";
    if (
      target &&
      !isOperationalNotice &&
      (target.role === "lead" || target.role === "peer" || target.role === "lens")
    ) {
      store.saveObserverDigest({ ...digest, status: "canceled" });
      continue;
    }
    if (!target || target.archivedAt || signInHeld(target, now) || store.heldUntil(target.id, now) !== null) {
      if (!target || target.archivedAt) store.saveObserverDigest({ ...digest, status: "canceled" });
      continue;
    }

    let live: Awaited<ReturnType<ReturnType<PaseoApi["agents"]["ref"]>["refresh"]>>;
    try {
      live = await api.agents.ref(digest.observerId).refresh();
    } catch {
      continue;
    }
    if (!live?.agent || live.agent.archivedAt) {
      store.saveObserverDigest({ ...digest, status: "canceled" });
      continue;
    }
    if (live.agent.status !== "idle" || live.agent.activeTurn || live.agent.pendingPermissions?.length) {
      continue;
    }

    const messageId = randomUUID();
    const recover = regrounding(target);
    const text = recover ? `${digest.body}\n\n${recover}` : digest.body;
    try {
      store.notePluginMessage(digest.observerId, messageId, now);
      await api.agents.ref(digest.observerId).send(text, { messageId, activeTurnBehavior: "steer" });
      if (recover) store.toldCompaction(digest.observerId);
      store.saveObserverDigest({ ...digest, status: "sent", sentAt: now });
      sentCount += 1;
    } catch {
      /* Delivery uncertainty: keep pending until expiry without crashing the sweep. */
    }
  }
  return sentCount;
}
