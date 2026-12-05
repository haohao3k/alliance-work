import { isAbsolute, relative, resolve } from "node:path";
import type { PaseoAgentTimelineEvent, PaseoAgentTimelineSubscription, PaseoApi } from "@getpaseo/client";
import type { AgentTimelineItem, ToolCallTimelineItem } from "@getpaseo/protocol/agent-types";
import { availableOwner } from "./authority";
import { enqueueObserverAnomaly, enqueueOwnerNotice, selectObservers } from "./observer";
import type { MemberRecord, RoomStore } from "./store";

export const SILENT_HANG_MS = 15 * 60_000;
export const TOOL_LOOP_FAILURES = 4;
export const TOOL_LOOP_REPEAT_FAILURES = 3;
export const DRIFT_EDIT_FILES_THRESHOLD = 12;
export const DRIFT_TOOL_CALLS_THRESHOLD = 30;
export const DRIFT_HANDBACK_FILES_THRESHOLD = 6;

const MONITORED_ROLES = new Set(["lead", "peer", "lens"]);
const ACTIVE_STATUSES = new Set(["running", "starting", "initializing"]);

export type LiveAnomalyKind = "silent-hang" | "tool-loop" | "scope-drift";

export interface LiveActivityAlert {
  key: string;
  kind: LiveAnomalyKind;
  title: string;
  detail: string;
  since: number;
}

export interface LiveActivitySnapshot {
  lastEventAt: number;
  toolCalls: number;
  failedToolCalls: number;
  consecutiveFailures: number;
  lastTool: string | null;
  lastFilePath: string | null;
  silenceMs: number;
  anomaly: LiveAnomalyKind | null;
  anomalyDetail: string | null;
}

interface TrackedTurn {
  turnId: string;
  startedAt: number;
  lastEventAt: number;
  seenCallIds: Set<string>;
  failedCallIds: Set<string>;
  toolCalls: number;
  failedToolCalls: number;
  consecutiveFailures: number;
  lastFailureSig: string | null;
  sameFailureStreak: number;
  lastTool: string | null;
  lastFilePath: string | null;
  modifiedFiles: Set<string>;
  emitted: Set<string>;
  alerts: LiveActivityAlert[];
  anomaly: LiveAnomalyKind | null;
  anomalyDetail: string | null;
}

export interface LiveActivityAnomalyEvent {
  agentId: string;
  roomId: string;
  role: MemberRecord["role"];
  turnId: string;
  kind: LiveAnomalyKind | "drift-milestone";
  detail: string;
  filePath?: string | null;
  toolName?: string | null;
  consecutiveFailures?: number;
  sameFailureStreak?: number;
  silenceMs?: number;
  modifiedFiles?: readonly string[];
  toolCalls?: number;
  at: number;
}

export interface ActivityMonitorOptions {
  silentHangMs?: number;
  toolLoopFailures?: number;
  toolLoopRepeatFailures?: number;
  driftEditFilesThreshold?: number;
  driftToolCallsThreshold?: number;
  driftHandbackFilesThreshold?: number;
  onAnomaly?: (event: LiveActivityAnomalyEvent) => void;
}

type LiveAgent = Awaited<ReturnType<PaseoApi["agents"]["list"]>>["entries"][number]["agent"];

function isWithin(target: string, root: string): boolean {
  const rel = relative(resolve(root), resolve(target));
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function isAllowedWritePath(filePath: string, member: MemberRecord, store: RoomStore): boolean {
  if (!isAbsolute(filePath)) return true;
  const resolved = resolve(filePath);
  const allowedRoots: string[] = [];
  if (member.cwd) allowedRoots.push(member.cwd);
  try {
    const room = store.room(member.roomId);
    if (room.cwd) allowedRoots.push(room.cwd);
    if (room.artifacts) allowedRoots.push(room.artifacts);
  } catch {
    /* Room lookup may fail in synthetic unit tests without a room row. */
  }
  allowedRoots.push("/tmp", "/var/tmp", "/private/tmp", "/private/var/tmp");
  if (process.env.ALLIANCE_SCRATCH) allowedRoots.push(process.env.ALLIANCE_SCRATCH);
  return allowedRoots.some((root) => isWithin(resolved, root));
}

function extractToolFilePath(item: ToolCallTimelineItem): string | null {
  const detail = item.detail;
  if (!detail || typeof detail !== "object") return null;
  if (detail.type === "edit" || detail.type === "write" || detail.type === "read") {
    return typeof detail.filePath === "string" && detail.filePath.trim() ? detail.filePath.trim() : null;
  }
  return null;
}

function failureSignature(item: ToolCallTimelineItem): string {
  const detail = item.detail;
  let detailKey = "";
  if (detail && typeof detail === "object") {
    if (detail.type === "shell" && typeof detail.command === "string") {
      detailKey = detail.command.trim().slice(0, 80);
    } else if (
      (detail.type === "edit" || detail.type === "write" || detail.type === "read") &&
      typeof detail.filePath === "string"
    ) {
      detailKey = detail.filePath;
    }
  }
  const errKey =
    typeof item.error === "string"
      ? item.error.slice(0, 80)
      : item.error && typeof item.error === "object"
        ? JSON.stringify(item.error).slice(0, 80)
        : "";
  return `${item.name}|${detailKey}|${errKey}`;
}

/**
 * Paseo-native zero-token activity monitor.
 *
 * Subscribes to live `agent.timeline.subscribe` streams for active running members
 * (`lead`, `peer`, `lens`) and detects concrete execution anomalies without LLM polling:
 * - `silent-hang`: no Paseo timeline activity for `silentHangMs` (default 15m) while running.
 * - `tool-loop`: consecutive tool failures (default 4) or repeated identical tool errors (3).
 * - `scope-drift`: `peer` or `lens` edits/writes outside its assigned workspace/artifacts/tmp.
 * - `drift_check`: event-driven milestone checkpoint routed to idle room Supervisor for
 *   semantic-drift review and workflow lessons (0 tokens if no Supervisor is active).
 */
export class NativeActivityMonitor {
  private readonly silentHangMs: number;
  private readonly toolLoopFailures: number;
  private readonly toolLoopRepeatFailures: number;
  private readonly driftEditFilesThreshold: number;
  private readonly driftToolCallsThreshold: number;
  private readonly driftHandbackFilesThreshold: number;
  private readonly onAnomaly?: (event: LiveActivityAnomalyEvent) => void;
  private readonly subscriptions = new Map<string, PaseoAgentTimelineSubscription>();
  private readonly turns = new Map<string, TrackedTurn>();
  private stopped = false;

  constructor(
    private store: RoomStore,
    private now: () => number = Date.now,
    options?: ActivityMonitorOptions,
  ) {
    this.silentHangMs = options?.silentHangMs ?? SILENT_HANG_MS;
    this.toolLoopFailures = options?.toolLoopFailures ?? TOOL_LOOP_FAILURES;
    this.toolLoopRepeatFailures = options?.toolLoopRepeatFailures ?? TOOL_LOOP_REPEAT_FAILURES;
    this.driftEditFilesThreshold = options?.driftEditFilesThreshold ?? DRIFT_EDIT_FILES_THRESHOLD;
    this.driftToolCallsThreshold = options?.driftToolCallsThreshold ?? DRIFT_TOOL_CALLS_THRESHOLD;
    this.driftHandbackFilesThreshold = options?.driftHandbackFilesThreshold ?? DRIFT_HANDBACK_FILES_THRESHOLD;
    this.onAnomaly = options?.onAnomaly;
  }

  /** Reset live tracking when a member begins a new turn. */
  noteTurnStarted(agentId: string, turnId: string | null, startedAt: number = this.now()) {
    this.turns.set(agentId, this.freshTurn(turnId ?? `turn-${startedAt}`, startedAt));
  }

  /** Capture end-of-turn milestone for Supervisor semantic-drift review and detach stream. */
  noteTurnEnded(agentId: string, turnId: string | null, now: number = this.now()) {
    const tracked = this.turns.get(agentId);
    const member = this.store.member(agentId);
    if (tracked && member && !member.archivedAt && (member.role === "peer" || member.role === "lead")) {
      if (tracked.modifiedFiles.size >= this.driftHandbackFilesThreshold) {
        const key = `drift-turn:${agentId}:${turnId ?? tracked.turnId}`;
        if (!tracked.emitted.has(key)) {
          tracked.emitted.add(key);
          const sample = [...tracked.modifiedFiles].slice(0, 6).join(", ");
          enqueueObserverAnomaly(
            this.store,
            member,
            {
              kind: "drift_check",
              topic: key,
              what: `${member.role} ${agentId} completed turn ${turnId ?? tracked.turnId} after modifying ${tracked.modifiedFiles.size} files (${tracked.toolCalls} tool calls; sample: ${sample}). Review diff/activity against the brief's Constraints & Outcome for semantic drift and capture durable workflow lessons if any.`,
            },
            now,
          );
        }
      }
    }
    this.detach(agentId);
    this.turns.delete(agentId);
  }

  /** Detach immediately when a member is archived (no milestone digest). */
  noteArchived(agentId: string) {
    this.detach(agentId);
    this.turns.delete(agentId);
  }

  /** Sync native Paseo timeline subscriptions with the set of currently running Alliance members. */
  syncActive(api: PaseoApi, liveAgents: ReadonlyMap<string, LiveAgent>) {
    if (this.stopped) return;
    const activeIds = new Set<string>();

    for (const member of this.store.members()) {
      if (member.archivedAt || !MONITORED_ROLES.has(member.role)) continue;
      const live = liveAgents.get(member.id);
      const isRunning = Boolean(live && !live.archivedAt && ACTIVE_STATUSES.has(live.status));
      if (!isRunning || !live) continue;

      activeIds.add(member.id);
      const startedAt =
        (live.activeTurn?.startedAt ? Date.parse(live.activeTurn.startedAt) : undefined) ??
        member.activeTurnStartedAt ??
        member.turnStartedAt ??
        this.now();
      const turnId = live.activeTurn?.turnId ?? member.lastTurnId ?? `turn-${startedAt}`;
      const existing = this.turns.get(member.id);
      if (!existing || existing.turnId !== turnId) {
        const updatedMs = live.updatedAt ? Date.parse(live.updatedAt) : NaN;
        const lastEventAt = Number.isFinite(updatedMs) && updatedMs >= startedAt ? updatedMs : startedAt;
        const fresh = this.freshTurn(turnId, startedAt);
        fresh.lastEventAt = lastEventAt;
        this.turns.set(member.id, fresh);
      }

      if (!this.subscriptions.has(member.id)) {
        this.attach(api, member.id);
      }
    }

    for (const subscribedId of [...this.subscriptions.keys()]) {
      if (!activeIds.has(subscribedId)) {
        this.detach(subscribedId);
        this.turns.delete(subscribedId);
      }
    }
  }

  /** Evaluate silent-hang liveness for all tracked active members (0 LLM tokens). */
  evaluateSilentHangs(liveAgents: ReadonlyMap<string, LiveAgent>, now: number = this.now()) {
    for (const [agentId, tracked] of this.turns) {
      const member = this.store.member(agentId);
      if (!member || member.archivedAt || !MONITORED_ROLES.has(member.role)) continue;
      const live = liveAgents.get(agentId);
      if (!live || live.archivedAt || !ACTIVE_STATUSES.has(live.status) || live.pendingPermissions?.length) {
        continue;
      }
      const updatedMs = live.updatedAt ? Date.parse(live.updatedAt) : NaN;
      if (Number.isFinite(updatedMs) && updatedMs > tracked.lastEventAt) {
        tracked.lastEventAt = updatedMs;
      }
      const silenceMs = Math.max(0, now - tracked.lastEventAt);
      if (silenceMs < this.silentHangMs) continue;

      const key = `silent-hang:${agentId}:${tracked.turnId}`;
      if (tracked.emitted.has(key)) continue;
      tracked.emitted.add(key);
      tracked.anomaly = "silent-hang";

      const mins = Math.round(silenceMs / 60_000);
      const lastDetail = tracked.lastTool ? ` (last tool: ${tracked.lastTool})` : "";
      const detail = `${member.role} ${agentId} has emitted no Paseo activity for ${mins} minutes during turn ${tracked.turnId}${lastDetail}.`;
      tracked.anomalyDetail = detail;
      tracked.alerts.push({
        key,
        kind: "silent-hang",
        title: `Silent hang (${member.role})`,
        detail,
        since: now,
      });
      enqueueObserverAnomaly(this.store, member, { kind: "silent_hang", topic: key, what: detail }, now);
      this.onAnomaly?.({
        agentId,
        roomId: member.roomId,
        role: member.role,
        turnId: tracked.turnId,
        kind: "silent-hang",
        detail,
        toolName: tracked.lastTool,
        silenceMs,
        at: now,
      });
    }
  }

  /** Process one native Paseo timeline stream event for an active member (pure & unit-testable). */
  ingestStreamEvent(agentId: string, event: PaseoAgentTimelineEvent, at: number = this.now()) {
    if (this.stopped) return;
    if (!("type" in event) || event.type !== "agent_stream") return;
    const member = this.store.member(agentId);
    if (!member || member.archivedAt || !MONITORED_ROLES.has(member.role)) return;

    const payload = event.event;
    if (payload.type === "turn_started") {
      this.turns.set(agentId, this.freshTurn(payload.turnId ?? `turn-${at}`, at));
      return;
    }

    const turnId =
      ("turnId" in payload && typeof payload.turnId === "string" ? payload.turnId : undefined) ??
      member.lastTurnId ??
      `turn-${member.activeTurnStartedAt ?? at}`;
    let tracked = this.turns.get(agentId);
    if (!tracked || (turnId && tracked.turnId !== turnId && payload.type === "timeline")) {
      tracked = this.freshTurn(turnId, member.activeTurnStartedAt ?? at);
      this.turns.set(agentId, tracked);
    }
    tracked.lastEventAt = Math.max(tracked.lastEventAt, at);
    if (tracked.anomaly === "silent-hang") {
      tracked.anomaly = null;
      tracked.anomalyDetail = null;
    }

    if (payload.type === "timeline") {
      this.ingestTimelineItem(agentId, member, tracked, payload.item, at);
    }
  }

  /** Snapshot current zero-token Paseo activity for `rooms.list` / Rooms UI. */
  snapshot(agentId: string, now: number = this.now()): LiveActivitySnapshot | undefined {
    const tracked = this.turns.get(agentId);
    if (!tracked) return undefined;
    return {
      lastEventAt: tracked.lastEventAt,
      toolCalls: tracked.toolCalls,
      failedToolCalls: tracked.failedToolCalls,
      consecutiveFailures: tracked.consecutiveFailures,
      lastTool: tracked.lastTool,
      lastFilePath: tracked.lastFilePath,
      silenceMs: Math.max(0, now - tracked.lastEventAt),
      anomaly: tracked.anomaly,
      anomalyDetail: tracked.anomalyDetail,
    };
  }

  /** Zero-token live alerts for HQ timeline cards (independent of 45m wall-clock stall). */
  alerts(agentId: string): readonly LiveActivityAlert[] {
    return this.turns.get(agentId)?.alerts ?? [];
  }

  /** Number of active Paseo native timeline subscriptions. */
  subscriptionCount(): number {
    return this.subscriptions.size;
  }

  stop() {
    this.stopped = true;
    for (const id of [...this.subscriptions.keys()]) {
      this.detach(id);
    }
    this.turns.clear();
  }

  private freshTurn(turnId: string, startedAt: number): TrackedTurn {
    return {
      turnId,
      startedAt,
      lastEventAt: startedAt,
      seenCallIds: new Set(),
      failedCallIds: new Set(),
      toolCalls: 0,
      failedToolCalls: 0,
      consecutiveFailures: 0,
      lastFailureSig: null,
      sameFailureStreak: 0,
      lastTool: null,
      lastFilePath: null,
      modifiedFiles: new Set(),
      emitted: new Set(),
      alerts: [],
      anomaly: null,
      anomalyDetail: null,
    };
  }

  private attach(api: PaseoApi, agentId: string) {
    try {
      const ref = api.agents.ref(agentId);
      const subscribe = ref?.timeline?.subscribe;
      if (typeof subscribe !== "function") return;
      const sub = subscribe.call(ref.timeline, (event) => {
        this.ingestStreamEvent(agentId, event, this.now());
      });
      this.subscriptions.set(agentId, sub);
      void sub?.ready?.catch(() => {
        if (this.subscriptions.get(agentId) === sub) {
          this.subscriptions.delete(agentId);
        }
      });
    } catch {
      /* Subscription is advisory; fallback sweep keeps running cleanly. */
    }
  }

  private detach(agentId: string) {
    const sub = this.subscriptions.get(agentId);
    if (!sub) return;
    this.subscriptions.delete(agentId);
    try {
      sub();
    } catch {
      /* Ignore disconnect cleanup errors. */
    }
  }

  private ingestTimelineItem(
    agentId: string,
    member: MemberRecord,
    tracked: TrackedTurn,
    item: AgentTimelineItem,
    at: number,
  ) {
    if (item.type !== "tool_call") return;

    const callId = item.callId || `${item.name}-${tracked.toolCalls}`;
    if (!tracked.seenCallIds.has(callId)) {
      tracked.seenCallIds.add(callId);
      tracked.toolCalls += 1;
    }
    tracked.lastTool = item.name;
    const filePath = extractToolFilePath(item);
    if (filePath) tracked.lastFilePath = filePath;

    const isWriteTool = item.detail?.type === "edit" || item.detail?.type === "write";
    if (isWriteTool && filePath) {
      tracked.modifiedFiles.add(filePath);
      if (
        (member.role === "peer" || member.role === "lens") &&
        !isAllowedWritePath(filePath, member, this.store)
      ) {
        this.raiseScopeDrift(agentId, member, tracked, filePath, at);
      }
    }

    if (item.status === "completed") {
      tracked.consecutiveFailures = 0;
      tracked.lastFailureSig = null;
      tracked.sameFailureStreak = 0;
    } else if (item.status === "failed" && !tracked.failedCallIds.has(callId)) {
      tracked.failedCallIds.add(callId);
      tracked.failedToolCalls += 1;
      tracked.consecutiveFailures += 1;
      const sig = failureSignature(item);
      if (sig === tracked.lastFailureSig) {
        tracked.sameFailureStreak += 1;
      } else {
        tracked.lastFailureSig = sig;
        tracked.sameFailureStreak = 1;
      }
      if (
        tracked.consecutiveFailures >= this.toolLoopFailures ||
        tracked.sameFailureStreak >= this.toolLoopRepeatFailures
      ) {
        this.raiseToolLoop(agentId, member, tracked, item, at);
      }
    }

    if (
      (member.role === "peer" || member.role === "lead") &&
      (tracked.modifiedFiles.size >= this.driftEditFilesThreshold ||
        tracked.toolCalls >= this.driftToolCallsThreshold)
    ) {
      this.raiseDriftCheckpoint(agentId, member, tracked, at);
    }
  }

  private raiseToolLoop(
    agentId: string,
    member: MemberRecord,
    tracked: TrackedTurn,
    item: ToolCallTimelineItem,
    at: number,
  ) {
    const key = `tool-loop:${agentId}:${tracked.turnId}`;
    if (tracked.emitted.has(key)) return;
    tracked.emitted.add(key);
    tracked.anomaly = "tool-loop";

    const detail = `${member.role} ${agentId} hit a tool failure loop (${tracked.consecutiveFailures} consecutive failures, ${tracked.sameFailureStreak} repeated on ${item.name}) during turn ${tracked.turnId}.`;
    tracked.anomalyDetail = detail;
    tracked.alerts.push({
      key,
      kind: "tool-loop",
      title: `Tool failure loop (${member.role})`,
      detail,
      since: at,
    });
    enqueueObserverAnomaly(this.store, member, { kind: "tool_loop", topic: key, what: detail }, at);
    this.onAnomaly?.({
      agentId,
      roomId: member.roomId,
      role: member.role,
      turnId: tracked.turnId,
      kind: "tool-loop",
      detail,
      toolName: item.name,
      consecutiveFailures: tracked.consecutiveFailures,
      sameFailureStreak: tracked.sameFailureStreak,
      at,
    });

    // If no healthy room Supervisor exists and this Peer has an accountable Lead, notify the Lead once (never HQ).
    if (member.role === "peer" && selectObservers(this.store, member, at).length === 0) {
      const ownerId = availableOwner(this.store, agentId, at);
      const owner = ownerId ? this.store.member(ownerId) : null;
      if (owner && owner.role === "lead") {
        enqueueOwnerNotice(this.store, {
          key: `owner-tool-loop:${agentId}:${tracked.turnId}`,
          roomId: member.roomId,
          ownerId: owner.id,
          memberId: agentId,
          kind: "tool_loop",
          body: `[Alliance native monitor] ${detail} Inspect via \`get_agent_activity\` and redirect with \`alliance-work tell ${agentId} --interrupt ...\` only if stuck.`,
          now: at,
        });
      }
    }
  }

  private raiseScopeDrift(
    agentId: string,
    member: MemberRecord,
    tracked: TrackedTurn,
    filePath: string,
    at: number,
  ) {
    const key = `scope-drift:${agentId}:${tracked.turnId}`;
    if (tracked.emitted.has(key)) return;
    tracked.emitted.add(key);
    tracked.anomaly = "scope-drift";

    const detail = `${member.role} ${agentId} modified ${filePath}, which lies outside its assigned workspace (${member.cwd ?? "unknown"}).`;
    tracked.anomalyDetail = detail;
    tracked.alerts.push({
      key,
      kind: "scope-drift",
      title: `Out-of-scope edit (${member.role})`,
      detail,
      since: at,
    });
    enqueueObserverAnomaly(this.store, member, { kind: "scope_drift", topic: key, what: detail }, at);
    this.onAnomaly?.({
      agentId,
      roomId: member.roomId,
      role: member.role,
      turnId: tracked.turnId,
      kind: "scope-drift",
      detail,
      filePath,
      at,
    });
  }

  private raiseDriftCheckpoint(agentId: string, member: MemberRecord, tracked: TrackedTurn, at: number) {
    const key = `drift-milestone:${agentId}:${tracked.turnId}`;
    if (tracked.emitted.has(key)) return;
    tracked.emitted.add(key);

    const sample = [...tracked.modifiedFiles].slice(0, 6).join(", ");
    const what = `${member.role} ${agentId} reached an active work milestone (${tracked.modifiedFiles.size} files edited, ${tracked.toolCalls} tool calls${sample ? `; sample: ${sample}` : ""}) in turn ${tracked.turnId}. Audit against the brief's Constraints & Outcome for semantic drift, advise once via \`alliance-work tell\` if drifting, and capture durable workflow improvements in \`.alliance/lessons.md\`.`;
    enqueueObserverAnomaly(this.store, member, { kind: "drift_check", topic: key, what }, at);
    this.onAnomaly?.({
      agentId,
      roomId: member.roomId,
      role: member.role,
      turnId: tracked.turnId,
      kind: "drift-milestone",
      detail: what,
      modifiedFiles: [...tracked.modifiedFiles],
      toolCalls: tracked.toolCalls,
      at,
    });
  }
}
