import { responsibleOwner } from "../shared/operations";
import { concluded, type MemberRecord, type RoomStore, signInHeld } from "./store";

export const coordinatingRoles = new Set(["director", "hq", "lead"]);

export interface LiveState {
  status: string;
  archived: boolean;
  permissions: number;
}

export interface LifecycleView {
  state: "archived" | "archivable" | "held" | "awaiting-decision" | "rejected";
  blockers: string[];
  needsHuman?: { since: string; ageHours: number; reason: string };
}

/**
 * The ordered list of accountable member owners above `id` (never includes `id` itself or cycles).
 * Starts with `responsibleOwner(member)` (explicit ownership override or parentId) and walks up.
 */
export function decisionChain(store: RoomStore, id: string): string[] {
  const chain: string[] = [];
  const seen = new Set<string>([id]);
  let current = store.member(id);
  while (current) {
    const owner = responsibleOwner(current);
    if (!owner || seen.has(owner)) break;
    seen.add(owner);
    chain.push(owner);
    current = store.member(owner);
  }
  return chain;
}

/** Non-archived, non-held member owners above `id` who can receive an escalation right now. */
export function availableOwners(store: RoomStore, id: string, now: number = Date.now()): string[] {
  return decisionChain(store, id).filter((ownerId) => {
    const owner = store.member(ownerId);
    return (
      !!owner &&
      !owner.archivedAt &&
      !signInHeld(owner, now) &&
      !owner.approvals?.length &&
      store.heldUntil(ownerId, now) === null
    );
  });
}

export function availableOwner(store: RoomStore, id: string, now: number = Date.now()): string | null {
  return availableOwners(store, id, now)[0] ?? null;
}

/** Accepted direct/owned contributors under `id` across rooms (used for integrated product acceptance). */
export function acceptedContributors(store: RoomStore, id: string) {
  return store
    .members()
    .filter(
      (child) =>
        child.id !== id &&
        child.decision === "accepted" &&
        (responsibleOwner(child) === id || child.parentId === id),
    )
    .map((child) => ({
      agentId: child.id,
      decisionEvidence: child.decisionEvidence ?? null,
      decisionAt: child.decisionAt ?? null,
      decisionTurnId: child.decisionTurnId ?? null,
      lastTurnId: child.lastTurnId ?? null,
      parentId: child.parentId ?? null,
      ownerId: responsibleOwner(child),
    }))
    .sort((a, b) => a.agentId.localeCompare(b.agentId));
}

/**
 * Enforce anti-self-acceptance and owner-chain authority for accept / reject / close.
 * `actorId === null` represents the Human operating the CLI directly.
 */
export function authorizeDecision(store: RoomStore, id: string, actorId: string | null) {
  const member = store.member(id);
  if (!member) throw new Error("Unknown Alliance member");
  if (actorId === null) return;
  if (actorId === id) throw new Error("Self-acceptance is forbidden; your owner or the Human must decide");
  const actor = store.member(actorId);
  if (!actor) throw new Error(`Unknown deciding actor: ${actorId}`);
  if (actor.role === "supervisor" || actor.role === "lens" || actor.role === "peer")
    throw new Error(`Role ${actor.role} cannot decide acceptance or close lanes`);
  const chain = decisionChain(store, id);
  if (chain.includes(actorId)) return;
  if (actor.role === "director") return;
  if (actor.role === "hq" && actor.roomId === member.roomId) return;
  throw new Error(`Actor ${actorId} is not in the responsible owner chain for ${id}`);
}

/**
 * Whether `actorId` (`null` = Human) holds Director / legacy HQ / Human authority
 * to override critical Radar Hard Blocks. Leads, Peers, Lenses, and Supervisors cannot.
 */
export function canOverrideCriticalRadar(store: RoomStore, actorId: string | null): boolean {
  if (actorId === null) return true;
  const actor = store.member(actorId);
  return actor?.role === "director" || actor?.role === "hq";
}

/**
 * Enforce Director/HQ/Human authority for `--override-radar`.
 * Leads, Peers, Lenses, and Supervisors cannot silently bypass critical Radar policy.
 */
export function authorizeRadarOverride(
  store: RoomStore,
  id: string,
  actorId: string | null,
  ruleIds: readonly string[],
): "human" | "director" | "hq" {
  authorizeDecision(store, id, actorId);
  if (actorId === null) return "human";
  const actor = store.member(actorId);
  if (!actor) throw new Error(`Unknown deciding actor: ${actorId}`);
  if (canOverrideCriticalRadar(store, actorId)) {
    return actor.role === "director" ? "director" : "hq";
  }
  throw new Error(
    `Radar hard-block override requires Director (legacy HQ) or Human authority; ${actor.role} ${actorId} cannot bypass critical Radar rule(s) [${ruleIds.join(", ")}]. Fix the defect or escalate to Director/Human with --override-radar.`,
  );
}

/**
 * Authorize `alliance-work handback`: the member itself, its responsible owner chain,
 * same-room HQ, or the Human (`actorId === null`) may record a handback phase.
 */
export function authorizeHandback(store: RoomStore, id: string, actorId: string | null) {
  const member = store.member(id);
  if (!member) throw new Error("Unknown Alliance member");
  if (actorId === null || actorId === id) return;
  const actor = store.member(actorId);
  if (!actor) throw new Error(`Unknown handback actor: ${actorId}`);
  if (decisionChain(store, id).includes(actorId)) return;
  if (actor.role === "director") return;
  if (actor.role === "hq" && actor.roomId === member.roomId) return;
  throw new Error(`Actor ${actorId} cannot change handback state for ${id}`);
}

/** Pure status projection for a member (zero background prompts or nagging). */
export function describeLifecycle(
  store: RoomStore,
  member: MemberRecord,
  live: LiveState,
  now: number = Date.now(),
): LifecycleView {
  if (live.archived || member.archivedAt) {
    return { state: "archived", blockers: [] };
  }
  const blockers: string[] = [];
  if (["running", "starting", "initializing"].includes(live.status)) blockers.push("running");
  if (live.permissions > 0 || member.approvals?.length) blockers.push("pending-permission");
  const openObs = store.obligations().filter((o) => o.ownerId === member.id && o.state === "open");
  if (openObs.length) blockers.push(`open-obligations:${openObs.length}`);
  if (signInHeld(member, now)) blockers.push("sign-in");
  if (store.heldUntil(member.id, now) !== null) blockers.push("quota-limit");
  if (member.handbackPhase === "blocked") blockers.push("handback-blocked");
  if (member.handbackPhase === "waiting") blockers.push("handback-waiting");

  const needsHuman = member.humanEscalation
    ? {
        since: new Date(member.humanEscalation.since).toISOString(),
        ageHours: Number(((now - member.humanEscalation.since) / 3_600_000).toFixed(2)),
        reason: member.humanEscalation.reason,
      }
    : undefined;

  if (member.decision === "rejected") {
    return { state: "rejected", blockers, ...(needsHuman ? { needsHuman } : {}) };
  }
  if (concluded(member)) {
    return blockers.length
      ? { state: "held", blockers, ...(needsHuman ? { needsHuman } : {}) }
      : { state: "archivable", blockers: [] };
  }
  if (blockers.length) {
    return { state: "held", blockers, ...(needsHuman ? { needsHuman } : {}) };
  }
  if (member.handbackPhase === "review" || member.lastOutcome === "completed") {
    return { state: "awaiting-decision", blockers: [], ...(needsHuman ? { needsHuman } : {}) };
  }
  return { state: "held", blockers: ["open"], ...(needsHuman ? { needsHuman } : {}) };
}

export function summarizeLifecycle(views: LifecycleView[]) {
  const held: Record<string, number> = {};
  let awaitingDecision = 0;
  let needsHuman = 0;
  let rejected = 0;
  for (const view of views) {
    if (view.state === "awaiting-decision") awaitingDecision++;
    if (view.state === "rejected") rejected++;
    if (view.needsHuman) needsHuman++;
    if (view.state === "held") {
      for (const blocker of view.blockers) {
        const key = blocker.split(":", 1)[0];
        held[key] = (held[key] ?? 0) + 1;
      }
    }
  }
  return { awaitingDecision, needsHuman, rejected, held };
}
