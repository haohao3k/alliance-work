import { createHash, randomUUID } from "node:crypto";
import type { PaseoApi } from "@getpaseo/client";
import { ALLIANCE_ALERT_KIND, ALLIANCE_ALERT_VERSION, isDirectorRole } from "../shared/contracts";
import { responsibleOwner } from "../shared/operations";
import {
  type ActivityMonitorOptions,
  type LiveActivityAlert,
  type LiveActivitySnapshot,
  NativeActivityMonitor,
} from "./activity-monitor";
import { availableOwner, decisionChain } from "./authority";
import { enqueueObserverAnomaly, flushDueObserverDigests, SUPERVISOR_EMPTY_LIMIT } from "./observer";
import { concluded, type MemberRecord, type RoomStore, signInHeld } from "./store";

export const APPROVAL_TIMEOUT_MS = 5 * 60_000;
export const STALL_TIMEOUT_MS = 45 * 60_000;
export const QUIESCENT_DEADLOCK_MS = 10 * 60_000;
export const QUIESCENT_REPEAT_MS = 10 * 60_000;
export const QUIESCENT_MAX_ALERTS = 3;

const DENIAL_MESSAGE =
  "Alliance denied this request after 5 minutes: nobody approves commands for Alliance members. Redo the step without requiring interactive approval (for example, clean scratch with `alliance-work scratch clean`) and continue your task.";

const sha = (text: string) => createHash("sha256").update(text).digest("hex");

type LiveAgent = Awaited<ReturnType<PaseoApi["agents"]["list"]>>["entries"][number]["agent"];
type Permission = NonNullable<LiveAgent["pendingPermissions"]>[number];

export interface WatcherOptions extends ActivityMonitorOptions {
  approvalTimeoutMs?: number;
  stallTimeoutMs?: number;
  quiescentDeadlockMs?: number;
  quiescentRepeatMs?: number;
  radarAlerts?: (agentId: string) => readonly LiveActivityAlert[];
  onSweepTick?: (now: number) => void;
}

/**
 * Unified deterministic Watcher for Paseo Alliance rooms (zero LLM timer polling):
 * 1. Auto-denies unattended member approval prompts after 5 minutes (non-HQ).
 * 2. Tracks running members natively via Paseo `timeline.subscribe` (0 tokens): detects silent
 *    hangs (>15m without stream events), tool-failure loops, out-of-scope edits, and work
 *    milestones routed to idle room Supervisors for semantic-drift oversight.
 * 3. Flags long-running stalls (>45m) once per turn via HQ alert card + Supervisor digest.
 * 4. Detects quiescent undecided lanes (>10m idle), alerts owner at most 3x, then sets
 *    `humanEscalation` (`needsHuman`) with 0 further prompts (100% AFK-safe).
 * 5. Monitors Supervisor health (native error, emptyStreak >= 2, quota, sign-in).
 * 6. Appends deduplicated `alliance-alert` timeline cards to room HQ (0 prompts / 0 turns).
 * 7. Flushes idle Observer digests and one-shot owner notices.
 */
export class AllianceWatcher {
  private readonly approvalTimeoutMs: number;
  private readonly stallTimeoutMs: number;
  private readonly quiescentDeadlockMs: number;
  private readonly quiescentRepeatMs: number;
  private readonly radarAlerts?: (agentId: string) => readonly LiveActivityAlert[];
  private readonly onSweepTick?: (now: number) => void;
  readonly activity: NativeActivityMonitor;
  private running?: Promise<void>;
  private stopped = false;

  constructor(
    private store: RoomStore,
    private now: () => number = Date.now,
    options?: WatcherOptions,
  ) {
    this.approvalTimeoutMs = options?.approvalTimeoutMs ?? APPROVAL_TIMEOUT_MS;
    this.stallTimeoutMs = options?.stallTimeoutMs ?? STALL_TIMEOUT_MS;
    this.quiescentDeadlockMs = options?.quiescentDeadlockMs ?? QUIESCENT_DEADLOCK_MS;
    this.quiescentRepeatMs = options?.quiescentRepeatMs ?? QUIESCENT_REPEAT_MS;
    this.radarAlerts = options?.radarAlerts;
    this.onSweepTick = options?.onSweepTick;
    this.activity = new NativeActivityMonitor(store, now, options);
  }

  liveActivity(agentId: string): LiveActivitySnapshot | undefined {
    return this.activity.snapshot(agentId, this.now());
  }

  /** Record the moment Paseo reported a member's approval request. */
  requestedPermission(id: string, requestId: string) {
    const member = this.store.member(id);
    if (!member || member.archivedAt || member.approvals?.some((a) => a.id === requestId)) return;
    this.store.updateMember(id, {
      approvals: [...(member.approvals ?? []), { id: requestId, since: this.now() }],
    });
  }

  /** Clear a resolved approval request. */
  resolvedPermission(id: string, requestId: string) {
    const member = this.store.member(id);
    if (!member?.approvals?.length) return;
    const next = member.approvals.filter((a) => a.id !== requestId);
    if (next.length !== member.approvals.length) {
      this.store.updateMember(id, { approvals: next.length ? next : undefined });
    }
  }

  sweep(api: PaseoApi, pluginApi?: PaseoApi | null) {
    if (this.stopped) return Promise.resolve();
    this.running ??= this.round(api, pluginApi).finally(() => {
      this.running = undefined;
    });
    return this.running;
  }

  async stop() {
    this.stopped = true;
    this.activity.stop();
    await this.running?.catch(() => undefined);
  }

  private async round(api: PaseoApi, pluginApi?: PaseoApi | null) {
    const listedAt = this.now();
    const liveAgents = new Map<string, LiveAgent>();
    const listed = await api.agents.list();
    for (const entry of listed.entries) liveAgents.set(entry.agent.id, entry.agent);

    this.activity.syncActive(api, liveAgents);
    this.activity.evaluateSilentHangs(liveAgents, this.now());

    for (const member of this.store.members()) {
      if (this.stopped) return;
      const live = liveAgents.get(member.id);
      await this.checkApprovals(member.id, live, listedAt, api).catch(() => undefined);
      this.checkStall(member.id, live);
      this.checkSupervisorHealth(member.id, live);
    }

    await this.checkQuiescentDeadlocks(api, liveAgents);
    await this.emitHqAlertCards(pluginApi === undefined ? api : pluginApi);
    await flushDueObserverDigests(api, this.store, this.now());
    if (!this.stopped) this.onSweepTick?.(this.now());
  }

  private async checkApprovals(id: string, agent: LiveAgent | undefined, listedAt: number, api: PaseoApi) {
    const member = this.store.member(id);
    if (!member) return;
    const pending = member.archivedAt || agent?.archivedAt ? [] : (agent?.pendingPermissions ?? []);
    const asking = pending.filter((p) => p.id);
    const prior = member.approvals ?? [];
    const approvals = [
      ...prior.filter((a) => a.since >= listedAt || asking.some((p) => p.id === a.id)),
      ...asking
        .filter((p) => !prior.some((a) => a.id === p.id))
        .map((p) => ({ id: p.id, since: this.now() })),
    ];
    if (JSON.stringify(approvals) !== JSON.stringify(prior)) {
      this.store.updateMember(id, { approvals: approvals.length ? approvals : undefined });
    }
    // Director/HQ interacts with the Human directly; other Alliance members run unattended and auto-deny after 5m.
    if (isDirectorRole(member.role)) return;
    for (const p of asking) {
      const since = approvals.find((a) => a.id === p.id)?.since ?? this.now();
      if (this.now() - since < this.approvalTimeoutMs) continue;
      await api.agents
        .ref(id)
        .respondToPermission({ requestId: p.id, response: { behavior: "deny", message: DENIAL_MESSAGE } });
      if (this.store.member(id)?.denied?.requestId !== p.id) {
        this.recordDenial(member, p);
      }
    }
  }

  private recordDenial(member: MemberRecord, p: Permission) {
    const now = this.now();
    const input = p.input?.command;
    const command = p.detail?.type === "shell" ? p.detail.command : typeof input === "string" ? input : null;
    this.store.updateMember(member.id, {
      denied: {
        requestId: p.id,
        tool: p.name,
        command: command?.slice(0, 300) ?? null,
        at: new Date(now).toISOString(),
      },
    });
    enqueueObserverAnomaly(
      this.store,
      member,
      {
        kind: "approval_timeout",
        topic: `permission:${member.id}:${p.id}`,
        what: `Alliance auto-denied ${member.role} ${member.id}'s pending approval for ${p.name}${command ? ` (${command.slice(0, 140)})` : ""} after 5 minutes.`,
      },
      now,
    );
  }

  private checkStall(id: string, agent: LiveAgent | undefined) {
    const member = this.store.member(id);
    if (!member || member.archivedAt) return;
    const running =
      agent &&
      !agent.archivedAt &&
      ["running", "starting", "initializing"].includes(agent.status) &&
      !agent.pendingPermissions?.length;
    if (!running) {
      if (member.stall) this.store.updateMember(id, { stall: undefined });
      return;
    }
    const startedAt =
      (agent.activeTurn?.startedAt ? Date.parse(agent.activeTurn.startedAt) : undefined) ??
      member.activeTurnStartedAt ??
      member.turnStartedAt;
    if (!startedAt || Number.isNaN(startedAt)) return;
    const now = this.now();
    if (now - startedAt < this.stallTimeoutMs) return;

    const turnId = agent.activeTurn?.turnId ?? member.lastTurnId ?? `turn-${startedAt}`;
    const key = `stall:${member.id}:${turnId}`;
    if (member.stall?.key === key) return;

    const mins = Math.round((now - startedAt) / 60_000);
    const detail = `${member.role} ${member.id} has been running turn ${turnId} for ${mins} minutes without finishing.`;
    this.store.updateMember(id, {
      stall: { turnId, key, kind: "long-working", detail, since: now },
    });
    enqueueObserverAnomaly(this.store, member, { kind: "stall", topic: key, what: detail }, now);
  }

  private checkSupervisorHealth(id: string, agent: LiveAgent | undefined) {
    const member = this.store.member(id);
    if (member?.role !== "supervisor") return;
    if (member.archivedAt || agent?.archivedAt) {
      if (member.supervisorHealth) this.store.updateMember(id, { supervisorHealth: undefined });
      return;
    }
    const now = this.now();
    let degraded: { kind: "error" | "empty" | "quota" | "signin"; detail: string } | null = null;
    if (signInHeld(member, now)) {
      degraded = { kind: "signin", detail: member.signIn?.reason || "Supervisor provider is signed out." };
    } else if (this.store.heldUntil(member.id, now) !== null) {
      degraded = { kind: "quota", detail: "Supervisor provider is quota-limited." };
    } else if (agent?.status === "error") {
      degraded = {
        kind: "error",
        detail: `Supervisor entered native error state${agent.lastError ? `: ${agent.lastError.slice(0, 200)}` : "."}`,
      };
    } else if ((member.emptyStreak ?? 0) >= SUPERVISOR_EMPTY_LIMIT) {
      degraded = {
        kind: "empty",
        detail: `Supervisor completed ${member.emptyStreak} consecutive empty turns.`,
      };
    }

    if (!degraded) {
      if (member.supervisorHealth) this.store.updateMember(id, { supervisorHealth: undefined });
      return;
    }
    if (member.supervisorHealth?.kind === degraded.kind) return;
    this.store.updateMember(id, {
      supervisorHealth: {
        kind: degraded.kind,
        since: now,
        detail: degraded.detail,
        alertKey: `supervisor-health:${member.id}:${degraded.kind}:${Math.floor(now / 3_600_000)}`,
        notifiedAt: now,
      },
    });
  }

  private async checkQuiescentDeadlocks(api: PaseoApi, liveAgents: ReadonlyMap<string, LiveAgent>) {
    const now = this.now();
    const members = this.store.members();
    for (const member of members) {
      if (this.stopped) return;
      if (member.archivedAt || concluded(member) || member.decision === "rejected") continue;
      if (isDirectorRole(member.role) || member.role === "supervisor") continue;
      if (member.humanEscalation) continue;
      if (member.handbackPhase === "waiting" || member.handbackPhase === "blocked") continue;

      const readyForDecision =
        member.handbackPhase === "review" ||
        (member.lastOutcome === "completed" && member.lastTurnEndedAt !== undefined);
      if (!readyForDecision) continue;

      const settledAt = member.handbackAt ?? member.lastTurnEndedAt ?? 0;
      if (!settledAt || now - settledAt < this.quiescentDeadlockMs) continue;

      const live = liveAgents.get(member.id);
      if (live && ["running", "starting", "initializing"].includes(live.status)) continue;

      // Lane-scoped quiescence: if any active descendant of this member is still working, it's not deadlocked.
      const hasBusyChild = members.some((other) => {
        if (other.archivedAt || other.id === member.id) return false;
        if (!decisionChain(this.store, other.id).includes(member.id)) return false;
        const otherLive = liveAgents.get(other.id);
        return Boolean(otherLive && ["running", "starting", "initializing"].includes(otherLive.status));
      });
      if (hasBusyChild) continue;

      const ownerId = availableOwner(this.store, member.id, now);
      const turnTag = member.lastTurnId ?? `at-${settledAt}`;
      const prior =
        member.quiescentReminder?.turnId === turnTag
          ? member.quiescentReminder
          : { turnId: turnTag, count: 0, lastSentAt: 0 };

      if (!ownerId) {
        this.store.updateMember(member.id, {
          humanEscalation: {
            since: now,
            reason: `${member.role} ${member.id} completed work awaiting decision, but no live owner is available.`,
          },
        });
        continue;
      }

      const ownerLive = liveAgents.get(ownerId);
      if (
        !ownerLive ||
        ownerLive.archivedAt ||
        ownerLive.status !== "idle" ||
        ownerLive.activeTurn ||
        ownerLive.pendingPermissions?.length
      ) {
        continue;
      }

      if (prior.count >= QUIESCENT_MAX_ALERTS) {
        this.store.updateMember(member.id, {
          humanEscalation: {
            since: now,
            reason: `Quiescent deadlock: ${member.role} ${member.id} remained undecided after ${QUIESCENT_MAX_ALERTS} reminders to ${ownerId}. Human action needed (0 further automatic prompts).`,
          },
        });
        enqueueObserverAnomaly(
          this.store,
          member,
          {
            kind: "deadlock",
            topic: `deadlock:${member.id}:${turnTag}`,
            what: `${member.role} ${member.id} escalated to needsHuman after ${QUIESCENT_MAX_ALERTS} undecided deadlock reminders to ${ownerId}.`,
          },
          now,
        );
        continue;
      }

      if (prior.lastSentAt && now - prior.lastSentAt < this.quiescentRepeatMs) continue;

      const nextCount = prior.count + 1;
      const messageId = randomUUID();
      const text = `[Alliance deadlock reminder ${nextCount}/${QUIESCENT_MAX_ALERTS}] ${member.role} ${member.id} finished turn ${turnTag} and awaits an explicit decision (\`alliance-work accept\`, \`reject\`, \`close\`, or \`tell ${member.id} ...\`). After reminder ${QUIESCENT_MAX_ALERTS}, Alliance escalates to Human with zero further automatic prompts.`;
      try {
        this.store.notePluginMessage(ownerId, messageId, now);
        await api.agents.ref(ownerId).send(text, { messageId, activeTurnBehavior: "steer" });
        this.store.updateMember(member.id, {
          quiescentReminder: { turnId: turnTag, count: nextCount, lastSentAt: now },
        });
      } catch {
        /* Delivery failure is bounded; next sweep retries safely. */
      }
    }
  }

  /** Append deduplicated zero-prompt alert cards to each room HQ's native Paseo timeline. */
  private async emitHqAlertCards(api: PaseoApi | null) {
    if (!api) return;
    for (const room of this.store.rooms()) {
      if (this.stopped) return;
      const members = this.store.members(room.id).filter((m) => !m.archivedAt);
      const roomDirectors = members.filter((m) => isDirectorRole(m.role));
      const hqs = roomDirectors.length
        ? roomDirectors
        : this.store.members().filter((m) => !m.archivedAt && isDirectorRole(m.role));
      if (!hqs.length) continue;

      const alerts: { key: string; title: string; detail: string; memberId: string; since: number }[] = [];
      for (const m of members) {
        if (m.humanEscalation) {
          alerts.push({
            key: `needs-human:${m.id}:${m.humanEscalation.since}`,
            title: `Human decision needed (${m.role})`,
            detail: m.humanEscalation.reason,
            memberId: m.id,
            since: m.humanEscalation.since,
          });
        }
        if (m.supervisorHealth?.alertKey) {
          alerts.push({
            key: m.supervisorHealth.alertKey,
            title: `Supervisor degraded (${m.supervisorHealth.kind})`,
            detail: m.supervisorHealth.detail,
            memberId: m.id,
            since: m.supervisorHealth.since,
          });
        }
        if (m.stall) {
          alerts.push({
            key: m.stall.key,
            title: `Member stalled (${m.role})`,
            detail: m.stall.detail,
            memberId: m.id,
            since: m.stall.since,
          });
        }
        for (const liveAlert of this.activity.alerts(m.id)) {
          alerts.push({
            key: liveAlert.key,
            title: liveAlert.title,
            detail: liveAlert.detail,
            memberId: m.id,
            since: liveAlert.since,
          });
        }
        for (const radarAlert of this.radarAlerts?.(m.id) ?? []) {
          alerts.push({
            key: radarAlert.key,
            title: radarAlert.title,
            detail: radarAlert.detail,
            memberId: m.id,
            since: radarAlert.since,
          });
        }
      }
      if (!alerts.length) continue;

      for (const hq of hqs) {
        if (this.stopped) return;
        const freshHq = this.store.member(hq.id);
        if (!freshHq || freshHq.archivedAt) continue;
        const ref = api.agents.ref(hq.id);
        const append = ref?.timeline?.append;
        if (typeof append !== "function") continue;
        const seen = new Set(freshHq.alertCards ?? []);
        let changed = false;
        for (const alert of alerts) {
          if (seen.has(alert.key)) continue;
          try {
            await append.call(ref.timeline, {
              type: "plugin",
              id: `alliance-alert-${sha(alert.key).slice(0, 24)}`,
              kind: ALLIANCE_ALERT_KIND,
              version: ALLIANCE_ALERT_VERSION,
              data: {
                key: alert.key,
                title: alert.title,
                detail: alert.detail,
                memberId: alert.memberId,
                roomId: room.id,
                since: alert.since,
              },
            });
            seen.add(alert.key);
            changed = true;
          } catch {
            /* Timeline append is advisory; never fail sweep. */
          }
        }
        if (changed) this.store.updateMember(hq.id, { alertCards: [...seen].slice(-128) });
      }
    }
  }
}

export { responsibleOwner };
