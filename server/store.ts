import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { PluginHookAgent } from "@getpaseo/plugin/server";
import type { z } from "zod";
import type {
  Acceptance,
  HandbackPhaseName,
  HeartbeatEntry,
  RoleName,
  RoomRecord,
} from "../shared/contracts";
import type { Contributor } from "../shared/integration.mjs";
import type { Obligation } from "../shared/obligations";
import { accountsOf, apartFromLimit, harnessOf, heldByLimits } from "../shared/operations";
import { guardWrites, StoreBlockedError, storeAccess } from "./store-compat.mjs";

export type MemberAgent = Pick<
  PluginHookAgent,
  "id" | "provider" | "cwd" | "workspaceId" | "parentAgentId" | "title"
>;

export type SupervisorHealthKind = "error" | "empty" | "quota" | "signin";

export interface SupervisorHealth {
  kind: SupervisorHealthKind;
  since: number;
  detail: string;
  alertKey: string | null;
  notifiedAt: number | null;
}

export interface MemberStall {
  turnId: string;
  key: string;
  kind: "long-working";
  detail: string;
  since: number;
}

export interface ObserverDigest {
  id: string;
  roomId: string;
  observerId: string;
  memberId: string;
  kind: string;
  topic: string;
  body: string;
  status: "pending" | "sent" | "expired" | "canceled";
  dueAt: number;
  expiresAt: number;
  sentAt: number | null;
  createdAt: number;
}

/** The owner's decision ended this lane: accepted work or a close-out. A rejection is not an end. */
export const concluded = (member: Pick<MemberRecord, "decision">) =>
  member.decision === "accepted" || member.decision === "closed";

export interface MemberRecord {
  id: string;
  roomId: string;
  role: RoleName;
  provider: string;
  parentId: string | null;
  assignment: string;
  cwd?: string;
  lastOutcome: string | null;
  resultPath: string | null;
  decision: "open" | "accepted" | "rejected" | "closed";
  decisionEvidence: string | null;
  launchKey: string | null;
  launchHash: string | null;
  launchModel?: string;
  launchEffort?: string;
  ownership?: { ownerId: string | null; revision: number; evidence: string; at: string };
  handbackPhase?: HandbackPhaseName;
  handbackReason?: string;
  handbackAt?: number;
  reworkCount?: number;
  lastTurnId?: string | null;
  lastTurnEndedAt?: number;
  turnStartedAt?: number;
  activeTurnStartedAt?: number | null;
  lastTurnEmpty?: boolean;
  emptyStreak?: number;
  supervisorHealth?: SupervisorHealth;
  humanEscalation?: { since: number; reason: string };
  quiescentReminder?: { turnId: string; count: number; lastSentAt: number };
  stall?: MemberStall;
  alertCards?: string[];
  lastSuccessfulTurn?: { endedAt: number; provider: string; model?: string };
  compactions?: { count: number; turnId: string | null; told: boolean };
  effortWarning?: {
    model: string;
    effort: string;
    expected: "high";
    at: number;
    told: boolean;
    message: string;
  };
  decisionBy?: string | null;
  decisionAt?: string;
  decisionScope?: "technical" | "product";
  decisionParked?: boolean;
  decisionIntegration?: {
    contributorsStamp: string;
    contributors: z.infer<typeof Contributor>[];
    dispositionDigest: string;
  };
  decisionTurnId?: string | null;
  pluginMessages?: { id: string; at: number }[];
  archivedAt?: string;
  limited?: { until: number; messageId: string | null; account?: string };
  claudeAccounts?: string[];
  claudeAccount?: string;
  codexAccount?: string;
  eligibleAccounts?: string[];
  codexRepair?: { item: string; at: number; dropped: number; stuck?: boolean };
  lastAccountSwitch?: { at: number; from: string; to: string; text: string };
  signIn?: { since: number; lastAt: number; failures: number; holds: number; until: number; reason: string };
  approvals?: { id: string; since: number }[];
  denied?: { requestId: string; tool: string; command: string | null; at: string };
  lastAcceptance?: z.infer<typeof Acceptance>;
}

/** True while Alliance must not prompt this member by itself: its provider is signed out. */
export const signInHeld = (member: Pick<MemberRecord, "signIn"> | null | undefined, now: number) =>
  (member?.signIn?.until ?? 0) > now;

/** Reset per-turn transient state when new work starts. */
export const newTurn = (turnId: string | null, startedAt: number = Date.now()): Partial<MemberRecord> => ({
  lastTurnId: turnId,
  turnStartedAt: startedAt,
  activeTurnStartedAt: startedAt,
  lastOutcome: null,
  resultPath: null,
  decision: "open",
  decisionEvidence: null,
  decisionBy: undefined,
  decisionAt: undefined,
  decisionScope: undefined,
  decisionParked: undefined,
  decisionIntegration: undefined,
  decisionTurnId: undefined,
  handbackPhase: "active",
  handbackReason: undefined,
  handbackAt: undefined,
  lastTurnEmpty: undefined,
  humanEscalation: undefined,
  quiescentReminder: undefined,
  stall: undefined,
  archivedAt: undefined,
});

export class RoomStore {
  private db: ReturnType<typeof guardWrites>;
  readonly readOnly: ReturnType<typeof storeAccess> | null = null;

  constructor(home: string) {
    mkdirSync(home, { recursive: true, mode: 0o700 });
    const path = join(home, "rooms.sqlite");
    const raw = new DatabaseSync(path);
    const access = storeAccess(raw);
    if (access.access !== "write") {
      raw.close();
      if (access.access === "none") throw new StoreBlockedError(access);
      this.readOnly = access;
      this.db = guardWrites(new DatabaseSync(path, { readOnly: true }));
      return;
    }
    this.db = guardWrites(raw);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS rooms(id TEXT PRIMARY KEY, cwd TEXT NOT NULL UNIQUE, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS members(id TEXT PRIMARY KEY, roomId TEXT NOT NULL, launchKey TEXT, data TEXT NOT NULL, UNIQUE(roomId, launchKey));
      CREATE TABLE IF NOT EXISTS obligations(key TEXT PRIMARY KEY, revision INTEGER NOT NULL, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS obligation_history(key TEXT NOT NULL, revision INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY(key,revision));
      CREATE TABLE IF NOT EXISTS room_model_policies(roomId TEXT PRIMARY KEY, revision INTEGER NOT NULL, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS heartbeats(agentId TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS observer_digests(id TEXT PRIMARY KEY, roomId TEXT NOT NULL, observerId TEXT NOT NULL, status TEXT NOT NULL, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS kv(key TEXT PRIMARY KEY, value TEXT NOT NULL, updatedAt INTEGER NOT NULL);`);
  }

  /** Lists saved by releases that restricted model choice; ignored, never rewritten so rollback sees them intact. */
  legacyModelPolicies(): { roomId: string; revision: number }[] {
    try {
      return this.db.prepare("SELECT roomId,revision FROM room_model_policies ORDER BY roomId").all() as {
        roomId: string;
        revision: number;
      }[];
    } catch (error) {
      if (String(error).includes("no such table")) return [];
      throw error;
    }
  }

  atomic<T>(action: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = action();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  kvGet<T = unknown>(key: string): T | null {
    const row = this.db.prepare("SELECT value FROM kv WHERE key=?").get(key) as { value: string } | undefined;
    return row ? (JSON.parse(row.value) as T) : null;
  }

  kvSet(key: string, value: unknown, now: number = Date.now()) {
    this.db
      .prepare(
        "INSERT INTO kv(key,value,updatedAt) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updatedAt=excluded.updatedAt",
      )
      .run(key, JSON.stringify(value), now);
  }

  kvDelete(key: string) {
    this.db.prepare("DELETE FROM kv WHERE key=?").run(key);
  }

  heartbeats(): HeartbeatEntry[] {
    return (this.db.prepare("SELECT data FROM heartbeats ORDER BY agentId").all() as { data: string }[]).map(
      (r) => JSON.parse(r.data) as HeartbeatEntry,
    );
  }

  heartbeat(agentId: string): HeartbeatEntry | null {
    const row = this.db.prepare("SELECT data FROM heartbeats WHERE agentId=?").get(agentId) as
      | { data: string }
      | undefined;
    return row ? (JSON.parse(row.data) as HeartbeatEntry) : null;
  }

  saveHeartbeat(entry: HeartbeatEntry) {
    this.db
      .prepare(
        "INSERT INTO heartbeats(agentId,data) VALUES(?,?) ON CONFLICT(agentId) DO UPDATE SET data=excluded.data",
      )
      .run(entry.agentId, JSON.stringify(entry));
  }

  deleteHeartbeat(agentId: string): boolean {
    const res = this.db.prepare("DELETE FROM heartbeats WHERE agentId=?").run(agentId);
    return Number(res.changes) > 0;
  }

  observerDigests(filter?: {
    roomId?: string;
    observerId?: string;
    status?: ObserverDigest["status"];
  }): ObserverDigest[] {
    const clauses: string[] = [];
    const args: string[] = [];
    if (filter?.roomId) {
      clauses.push("roomId=?");
      args.push(filter.roomId);
    }
    if (filter?.observerId) {
      clauses.push("observerId=?");
      args.push(filter.observerId);
    }
    if (filter?.status) {
      clauses.push("status=?");
      args.push(filter.status);
    }
    const where = clauses.length ? ` WHERE ${clauses.join(" AND ")}` : "";
    return (
      this.db.prepare(`SELECT data FROM observer_digests${where} ORDER BY rowid`).all(...args) as {
        data: string;
      }[]
    ).map((r) => JSON.parse(r.data) as ObserverDigest);
  }

  saveObserverDigest(digest: ObserverDigest) {
    this.db
      .prepare(
        `INSERT INTO observer_digests(id,roomId,observerId,status,data) VALUES(?,?,?,?,?)
         ON CONFLICT(id) DO UPDATE SET status=excluded.status, data=excluded.data`,
      )
      .run(digest.id, digest.roomId, digest.observerId, digest.status, JSON.stringify(digest));
  }

  obligations(): Obligation[] {
    return (this.db.prepare("SELECT data FROM obligations ORDER BY rowid").all() as { data: string }[]).map(
      (r) => JSON.parse(r.data),
    );
  }

  obligation(key: string): Obligation | undefined {
    const row = this.db.prepare("SELECT data FROM obligations WHERE key=?").get(key) as
      | { data: string }
      | undefined;
    return row ? JSON.parse(row.data) : undefined;
  }

  obligationHistory(key: string): Obligation[] {
    return (
      this.db.prepare("SELECT data FROM obligation_history WHERE key=? ORDER BY revision").all(key) as {
        data: string;
      }[]
    ).map((r) => JSON.parse(r.data));
  }

  saveObligation(o: Obligation, revision?: number) {
    const data = JSON.stringify(o);
    const result =
      revision === undefined
        ? this.db
            .prepare("INSERT INTO obligations(key,revision,data) VALUES(?,?,?) ON CONFLICT DO NOTHING")
            .run(o.key, o.revision, data)
        : this.db
            .prepare("UPDATE obligations SET revision=?,data=? WHERE key=? AND revision=?")
            .run(o.revision, data, o.key, revision);
    if (!result.changes) throw new Error("Obligation changed; refresh owner and revision");
    this.db
      .prepare("INSERT INTO obligation_history(key,revision,data) VALUES(?,?,?)")
      .run(o.key, o.revision, data);
  }

  rooms(): RoomRecord[] {
    return (this.db.prepare("SELECT data FROM rooms ORDER BY rowid DESC").all() as { data: string }[]).map(
      (row) => JSON.parse(row.data),
    );
  }

  room(id: string): RoomRecord {
    const row = this.db.prepare("SELECT data FROM rooms WHERE id=?").get(id) as { data: string } | undefined;
    if (!row) throw new Error(`Unknown room: ${id}`);
    return JSON.parse(row.data);
  }

  addRoom(room: RoomRecord) {
    this.db
      .prepare("INSERT INTO rooms(id,cwd,data) VALUES(?,?,?)")
      .run(room.id, room.cwd, JSON.stringify(room));
  }

  updateRoomTitle(id: string, expected: string, title: string) {
    const room = this.room(id);
    if (room.title !== expected || room.nativeTitle !== expected) return;
    this.db
      .prepare("UPDATE rooms SET data=? WHERE id=?")
      .run(JSON.stringify({ ...room, title, nativeTitle: title }), id);
  }

  setRoomTitle(id: string, title: string) {
    this.db
      .prepare("UPDATE rooms SET data=? WHERE id=?")
      .run(JSON.stringify({ ...this.room(id), title, nativeTitle: title }), id);
  }

  members(roomId?: string): MemberRecord[] {
    const rows = roomId
      ? this.db.prepare("SELECT data FROM members WHERE roomId=?").all(roomId)
      : this.db.prepare("SELECT data FROM members").all();
    return (rows as { data: string }[]).map((row) => JSON.parse(row.data));
  }

  member(id: string): MemberRecord | null {
    const row = this.db.prepare("SELECT data FROM members WHERE id=?").get(id) as
      | { data: string }
      | undefined;
    return row ? JSON.parse(row.data) : null;
  }

  heldUntil(agentId: string, now: number): number | null {
    const asker = this.member(agentId);
    const harness = harnessOf(asker?.provider ?? "");
    if (!harness) return null;
    const rows = this.db
      .prepare(
        "SELECT data FROM members WHERE json_extract(data, '$.provider') LIKE ? AND json_extract(data, '$.archivedAt') IS NULL AND json_extract(data, '$.limited.until') > ?",
      )
      .all(`alliance-${harness}-%`, now) as { data: string }[];
    if (asker?.eligibleAccounts?.length)
      return heldByLimits(
        rows.flatMap(({ data }) => {
          const limited = (JSON.parse(data) as MemberRecord).limited;
          return limited ? [{ account: limited.account, until: limited.until }] : [];
        }),
        asker.eligibleAccounts,
      );
    let until: number | null = null;
    for (const { data } of rows) {
      const limited = (JSON.parse(data) as MemberRecord).limited;
      if (!limited || apartFromLimit(harness, limited.account, accountsOf(asker))) continue;
      if (until === null || limited.until > until) until = limited.until;
    }
    return until;
  }

  noteClaudeAccounts(id: string, accounts: string[] | undefined) {
    const current = this.member(id);
    if (!current || JSON.stringify(current.claudeAccounts) === JSON.stringify(accounts)) return;
    this.saveMember({ ...current, claudeAccounts: accounts });
  }

  byLaunch(roomId: string, key: string): MemberRecord | null {
    const row = this.db.prepare("SELECT data FROM members WHERE roomId=? AND launchKey=?").get(roomId, key) as
      | { data: string }
      | undefined;
    return row ? JSON.parse(row.data) : null;
  }

  saveMember(member: MemberRecord) {
    this.db
      .prepare(
        "INSERT INTO members(id,roomId,launchKey,data) VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data",
      )
      .run(member.id, member.roomId, member.launchKey, JSON.stringify(member));
  }

  updateMember(id: string, change: Partial<MemberRecord>) {
    const current = this.member(id);
    if (!current) throw new Error(`Unknown room member: ${id}`);
    this.saveMember({ ...current, ...change });
  }

  notePluginMessage(id: string, messageId: string, at: number) {
    const member = this.member(id);
    if (member)
      this.updateMember(id, {
        pluginMessages: [...(member.pluginMessages ?? []).slice(-31), { id: messageId, at }],
      });
  }

  noteCompaction(id: string, turnId: string | null) {
    const member = this.member(id);
    if (!member) return;
    if (turnId !== null && member.compactions?.turnId === turnId) return;
    this.updateMember(id, {
      compactions: { count: (member.compactions?.count ?? 0) + 1, turnId, told: false },
    });
  }

  toldCompaction(id: string) {
    const member = this.member(id);
    if (!member) return;
    const change: Partial<MemberRecord> = {};
    if (member.compactions && !member.compactions.told)
      change.compactions = { ...member.compactions, told: true };
    if (member.effortWarning && !member.effortWarning.told)
      change.effortWarning = { ...member.effortWarning, told: true };
    if (Object.keys(change).length) this.updateMember(id, change);
  }

  saveOwnership(id: string, ownership: NonNullable<MemberRecord["ownership"]>, revision: number) {
    const result = this.db
      .prepare(`UPDATE members SET data=json_set(data, '$.ownership', json(?))
      WHERE id=? AND COALESCE(json_extract(data, '$.ownership.revision'), 0)=?`)
      .run(JSON.stringify(ownership), id, revision);
    if (!result.changes) throw new Error("Owner changed; refresh before handing off");
  }

  close() {
    this.db.close();
  }
}
