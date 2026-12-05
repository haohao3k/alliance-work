import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { lstat, readFile } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import type { PaseoApi } from "@getpaseo/client";
import {
  blockedOn,
  normalizeObligationRecord,
  type Obligation,
  ObligationAction,
  ObligationArchiveEntry,
  ObligationInput,
  type ObligationListFilterInput,
  STALE_OBLIGATION_TTL_MS,
} from "../shared/obligations";
import { assertNoLinksSync } from "./profile-integrity.mjs";
import type { RoomStore } from "./store";

const ACTIVE_MILESTONE_PREFIX = "obligations:active-milestone";
const ARCHIVE_DIGEST_PREFIX = "obligations:archive-digest";

const milestoneKvKey = (roomId?: string | null) =>
  roomId ? `${ACTIVE_MILESTONE_PREFIX}:${roomId}` : ACTIVE_MILESTONE_PREFIX;

export function obligationsArchivePath(roomArtifacts: string): string {
  return join(roomArtifacts, "obligations-archive.jsonl");
}

function legacyInputHash(input: ReturnType<typeof ObligationInput.parse>): string {
  const { scope: _s, milestone: _m, priority: _p, ...legacyShape } = input;
  return createHash("sha256").update(JSON.stringify(legacyShape)).digest("hex");
}

export class Obligations {
  constructor(
    private store: RoomStore,
    private now: () => number = Date.now,
  ) {}

  private readAll(): Obligation[] {
    return this.store.obligations().map((o) => normalizeObligationRecord(o));
  }

  private readOne(key: string): Obligation | undefined {
    const row = this.store.obligation(key);
    return row ? normalizeObligationRecord(row) : undefined;
  }

  activeMilestone(roomId?: string | null): string | null {
    const readKv = (k: string) => {
      try {
        return this.store.kvGet<string>(k);
      } catch (err) {
        if (String(err).includes("no such table")) return null;
        throw err;
      }
    };
    if (roomId) {
      const roomScoped = readKv(milestoneKvKey(roomId));
      if (typeof roomScoped === "string" && roomScoped.trim()) return roomScoped.trim();
    }
    const globalScoped = readKv(milestoneKvKey(null));
    return typeof globalScoped === "string" && globalScoped.trim() ? globalScoped.trim() : null;
  }

  setActiveMilestone(milestone: string | null, roomId?: string | null) {
    if (roomId) this.store.room(roomId);
    const k = milestoneKvKey(roomId);
    const trimmed = milestone?.trim() || null;
    if (trimmed === null) this.store.kvDelete(k);
    else this.store.kvSet(k, trimmed, this.now());
    return { roomId: roomId ?? null, milestone: trimmed };
  }

  /**
   * Deterministic 24h stale-TTL sweep: any `open` obligation with `now - lastActivityAt > 24h`
   * transitions to `dormant` with atomic CAS, retaining full history and writing a compact archive
   * digest into `rooms/<id>/obligations-archive.jsonl` + `kv`. Read-only stores never mutate disk.
   */
  sweepStale(now: number = this.now(), options?: { readOnly?: boolean }): Obligation[] {
    const readOnly = Boolean(options?.readOnly || this.store.readOnly);
    const all = this.readAll();
    const transitioned: Obligation[] = [];
    for (const old of all) {
      if (old.state !== "open") continue;
      if (now - old.lastActivityAt <= STALE_OBLIGATION_TTL_MS) continue;
      const next: Obligation = {
        ...old,
        revision: old.revision + 1,
        updatedAt: now,
        state: "dormant",
        dormantAt: now,
        dormantReason: "stale-ttl-24h",
      };
      if (readOnly) {
        transitioned.push(next);
        continue;
      }
      try {
        this.store.atomic(() => {
          this.store.saveObligation(next, old.revision);
          const digestKey = `${ARCHIVE_DIGEST_PREFIX}:${next.roomId}`;
          const prev = this.store.kvGet<{ count: number; keys: string[]; lastArchivedAt: number }>(
            digestKey,
          ) ?? { count: 0, keys: [], lastArchivedAt: 0 };
          const keys = [...prev.keys.filter((k) => k !== next.key), next.key].slice(-50);
          this.store.kvSet(digestKey, { count: prev.count + 1, keys, lastArchivedAt: now }, now);
        });
        this.appendArchiveDigest(next, now);
        transitioned.push(next);
      } catch {
        /* Concurrent action won CAS revision; keep the live update cleanly. */
      }
    }
    return transitioned;
  }

  private appendArchiveDigest(record: Obligation, now: number) {
    try {
      const room = this.store.room(record.roomId);
      const path = obligationsArchivePath(room.artifacts);
      assertNoLinksSync(path);
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      const entry = ObligationArchiveEntry.parse({
        version: 1,
        archivedAt: new Date(now).toISOString(),
        key: record.key,
        roomId: record.roomId,
        ownerId: record.ownerId,
        scope: record.scope,
        milestone: record.milestone,
        priority: record.priority,
        revision: record.revision,
        reason: record.dormantReason ?? "stale-ttl-24h",
        lastActivityAt: record.lastActivityAt,
        nextAction: record.nextAction,
      });
      let existing = "";
      try {
        existing = readFileSync(path, "utf8");
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
      }
      const tmp = `${path}.${randomUUID()}.tmp`;
      writeFileSync(tmp, `${existing}${JSON.stringify(entry)}\n`, { mode: 0o600, flag: "wx" });
      renameSync(tmp, path);
    } catch {
      /* Archive JSONL compression is best-effort; SQLite state + kv digest remain authoritative. */
    }
  }

  list(ownerOrFilter?: string | null | ObligationListFilterInput, options?: { readOnly?: boolean }) {
    const filter: ObligationListFilterInput =
      typeof ownerOrFilter === "object" && ownerOrFilter !== null
        ? ownerOrFilter
        : { ownerId: ownerOrFilter };
    const readOnly = Boolean(options?.readOnly || this.store.readOnly);
    const now = this.now();
    const simulatedDormant = new Map(this.sweepStale(now, { readOnly }).map((o) => [o.key, o]));
    const records = this.readAll().map((o) => (readOnly ? (simulatedDormant.get(o.key) ?? o) : o));

    return records
      .filter((o) => {
        if (filter.ownerId !== undefined && o.ownerId !== filter.ownerId) return false;
        if (filter.roomId !== undefined && o.roomId !== filter.roomId) return false;
        if (filter.all) return true;

        if (o.state === "dormant" && !filter.includeDormant) return false;
        if ((o.state === "fulfilled" || o.state === "canceled") && !filter.includeClosed) return false;

        if (filter.scope !== undefined) {
          if (o.scope !== filter.scope) return false;
          if (filter.milestone !== undefined && o.milestone !== filter.milestone) return false;
          return true;
        }
        if (filter.milestone !== undefined) {
          return o.scope === "p0" || (o.scope === "milestone" && o.milestone === filter.milestone);
        }
        // Default active Director view: ONLY P0 + Active Milestone (never backlog, old milestones, dormant, or closed).
        if (o.scope === "p0") return true;
        if (o.scope === "milestone") {
          const active = this.activeMilestone(o.roomId);
          return active !== null ? o.milestone === active : o.milestone === null;
        }
        return false;
      })
      .map((o) => ({ ...o, blockedOn: blockedOn(o, now) }));
  }

  private async available(ownerId: string | null, api: PaseoApi) {
    if (ownerId === null) return;
    if (!this.store.member(ownerId)) throw new Error("Unknown obligation owner");
    const live = await api.agents.ref(ownerId).refresh();
    if (
      !live ||
      live.agent.archivedAt ||
      !["idle", "running", "starting", "initializing"].includes(live.agent.status)
    )
      throw new Error("Obligation owner unavailable; preserve it and hand off explicitly");
  }

  async add(raw: unknown, api: PaseoApi) {
    const input = ObligationInput.parse(raw);
    this.store.room(input.roomId);
    const inputHash = createHash("sha256").update(JSON.stringify(input)).digest("hex");
    const old = this.readOne(input.key);
    if (old) {
      const matchesLegacy =
        input.scope === "p0" &&
        input.milestone === null &&
        input.priority === "p0" &&
        old.inputHash === legacyInputHash(input);
      if (old.inputHash !== inputHash && !matchesLegacy)
        throw new Error("Obligation key already names different work");
      return old;
    }
    await this.available(input.ownerId, api);
    const now = this.now();
    const record: Obligation = {
      ...input,
      inputHash,
      revision: 1,
      createdAt: now,
      updatedAt: now,
      lastActivityAt: now,
      state: "open",
      dormantAt: null,
      dormantReason: null,
      observations: [],
      receipt: null,
    };
    this.store.atomic(() => this.store.saveObligation(record));
    return record;
  }

  async action(raw: unknown, api: PaseoApi) {
    const input = ObligationAction.parse(raw);
    const old = this.readOne(input.key);
    if (!old || old.ownerId !== input.ownerId || old.revision !== input.revision)
      throw new Error("Obligation changed; refresh owner and revision");
    if (old.state === "fulfilled" || old.state === "canceled")
      throw new Error("Obligation is terminal; retain its history");
    if (input.action === "reopen" && old.state !== "dormant")
      throw new Error("Only dormant obligations can be reopened");
    if (input.action === "fulfill" && old.state === "dormant")
      throw new Error(
        "Dormant obligation must be reopened or observed with fresh evidence before fulfillment",
      );

    if (input.action === "handoff") {
      if (input.nextOwnerId === undefined) throw new Error("Handoff requires nextOwnerId (null for Human)");
      if (input.nextOwnerId === old.ownerId) throw new Error("Handoff requires a different owner");
      await this.available(input.nextOwnerId, api);
    }

    if (!isAbsolute(input.evidence)) throw new Error("Evidence must be an absolute regular file");
    for (let p = input.evidence; p !== dirname(p); p = dirname(p)) {
      if ((await lstat(p)).isSymbolicLink()) throw new Error("Evidence symlinks are not supported");
    }
    const stat = await lstat(input.evidence);
    if (!stat.isFile() || stat.size > 4 * 1024 * 1024)
      throw new Error("Evidence must be a regular file of at most 4 MiB");
    const digest = createHash("sha256")
      .update(await readFile(input.evidence))
      .digest("hex");
    const now = this.now();
    const receipt = { path: input.evidence, digest, at: now };
    const wakes =
      old.state === "dormant" && ["reopen", "observe", "reconcile", "handoff"].includes(input.action);
    const next: Obligation = {
      ...old,
      revision: old.revision + 1,
      updatedAt: now,
      lastActivityAt: now,
      receipt,
      ...(wakes ? { state: "open" as const, dormantAt: null, dormantReason: null } : {}),
    };

    if (input.action === "reopen") {
      const revised = ObligationInput.parse({
        ...old,
        nextAction: input.nextAction ?? old.nextAction,
        authority: input.authority ?? old.authority,
        scope: input.scope ?? old.scope,
        milestone: input.milestone !== undefined ? input.milestone : old.milestone,
        priority: input.priority ?? old.priority,
        conditions: input.conditions ?? old.conditions,
      });
      Object.assign(next, revised, { state: "open", dormantAt: null, dormantReason: null });
    } else if (input.action === "observe") {
      if (
        !old.conditions.some((c) => c.id === input.conditionId) ||
        !input.validUntil ||
        input.validUntil <= now
      )
        throw new Error("Observation requires a known condition and future validUntil");
      next.observations = [
        ...old.observations.filter((o) => o.conditionId !== input.conditionId),
        { conditionId: input.conditionId as string, validUntil: input.validUntil, receipt },
      ];
    } else if (input.action === "reconcile") {
      const revised = ObligationInput.parse({
        ...old,
        nextAction: input.nextAction ?? old.nextAction,
        authority: input.authority ?? old.authority,
        scope: input.scope ?? old.scope,
        milestone: input.milestone !== undefined ? input.milestone : old.milestone,
        priority: input.priority ?? old.priority,
        conditions: input.conditions ?? old.conditions,
      });
      Object.assign(next, revised, { observations: [] });
    } else if (input.action === "handoff") {
      next.ownerId = input.nextOwnerId as string | null;
    } else {
      if (
        input.action === "fulfill" &&
        old.conditions.some(
          (c) => !old.observations.some((v) => v.conditionId === c.id && v.validUntil > now),
        )
      )
        throw new Error("Unmet conditions; reconcile before fulfillment");
      next.state = input.action === "fulfill" ? "fulfilled" : "canceled";
    }

    return this.store.atomic(() => {
      this.store.saveObligation(next, old.revision);
      return next;
    });
  }
}
