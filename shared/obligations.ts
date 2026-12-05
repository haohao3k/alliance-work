import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

const text = z.string().trim().min(1).max(4000);
const key = z.string().trim().min(1).max(160);

/** Open obligations with no observation or action for > 24h auto-transition to `dormant`. */
export const STALE_OBLIGATION_TTL_MS = 24 * 60 * 60 * 1000;

export const ObligationScope = z.enum(["p0", "milestone", "backlog"]);
export type ObligationScopeName = z.infer<typeof ObligationScope>;
export const ObligationPriority = z.enum(["p0", "p1", "p2"]);
export type ObligationPriorityName = z.infer<typeof ObligationPriority>;
export const ObligationState = z.enum(["open", "dormant", "fulfilled", "canceled"]);
export type ObligationStateName = z.infer<typeof ObligationState>;

export const Condition = z.object({ id: key, requires: text });
export const Receipt = z.object({
  path: text,
  digest: z.string(),
  at: z.number(),
});
export const Observation = z.object({
  conditionId: key,
  receipt: Receipt,
  validUntil: z.number().int().positive(),
});
export const ObligationInput = z
  .object({
    key,
    roomId: key,
    ownerId: key.nullable(),
    assignment: text,
    authority: text,
    nextAction: text,
    closeWhen: text,
    scope: ObligationScope.default("p0"),
    milestone: key.nullable().default(null),
    priority: ObligationPriority.default("p0"),
    conditions: z.array(Condition).max(32).default([]),
  })
  .refine(
    (v) => new Set(v.conditions.map((c) => c.id)).size === v.conditions.length,
    "Duplicate condition ID",
  );
export const ObligationRecord = ObligationInput.safeExtend({
  revision: z.number().int().positive(),
  inputHash: z.string(),
  createdAt: z.number(),
  updatedAt: z.number(),
  lastActivityAt: z.number(),
  state: ObligationState,
  dormantAt: z.number().nullable().default(null),
  dormantReason: z.string().nullable().default(null),
  observations: z.array(Observation),
  receipt: Receipt.nullable(),
});
export type Obligation = z.infer<typeof ObligationRecord>;
export const ObligationArchiveEntry = z.object({
  version: z.literal(1),
  archivedAt: z.string(),
  key,
  roomId: key,
  ownerId: key.nullable(),
  scope: ObligationScope,
  milestone: key.nullable(),
  priority: ObligationPriority,
  revision: z.number().int().positive(),
  reason: z.string().min(1),
  lastActivityAt: z.number(),
  nextAction: text,
});
export const ObligationAction = z.object({
  key,
  ownerId: key.nullable(),
  revision: z.number().int().positive(),
  action: z.enum(["observe", "reconcile", "handoff", "reopen", "fulfill", "cancel"]),
  evidence: text,
  conditionId: key.optional(),
  validUntil: z.number().int().positive().optional(),
  nextOwnerId: key.nullable().optional(),
  nextAction: text.optional(),
  authority: text.optional(),
  scope: ObligationScope.optional(),
  milestone: key.nullable().optional(),
  priority: ObligationPriority.optional(),
  conditions: z.array(Condition).max(32).optional(),
});
export const ObligationListFilter = z.object({
  ownerId: key.nullable().optional(),
  roomId: key.optional(),
  scope: ObligationScope.optional(),
  milestone: key.optional(),
  all: z.boolean().optional(),
  includeDormant: z.boolean().optional(),
  includeClosed: z.boolean().optional(),
});
export type ObligationListFilterInput = z.infer<typeof ObligationListFilter>;
export const obligationList = defineRpc({
  name: "obligations.list",
  input: ObligationListFilter,
  output: z.array(ObligationRecord.safeExtend({ blockedOn: z.array(z.string()) })),
});
export const obligationMilestone = defineRpc({
  name: "obligations.milestone",
  input: z.object({
    roomId: key.optional(),
    milestone: key.nullable().optional(),
  }),
  output: z.object({
    roomId: key.nullable(),
    milestone: key.nullable(),
  }),
});
export const obligationAdd = defineRpc({
  name: "obligations.add",
  input: ObligationInput,
  output: ObligationRecord,
});
export const obligationAction = defineRpc({
  name: "obligations.action",
  input: ObligationAction,
  output: ObligationRecord,
});
export const obligationHistory = defineRpc({
  name: "obligations.history",
  input: z.object({ key }),
  output: z.array(ObligationRecord),
});

/** Backwards-compatible normalizer for legacy SQLite rows written before v0.4.0 scope/TTL fields. */
export function normalizeObligationRecord(raw: Record<string, unknown>): Obligation {
  const updatedAt =
    typeof raw.updatedAt === "number" && Number.isFinite(raw.updatedAt)
      ? raw.updatedAt
      : typeof raw.createdAt === "number" && Number.isFinite(raw.createdAt)
        ? raw.createdAt
        : 0;
  const observations = Array.isArray(raw.observations) ? raw.observations : [];
  const latestObservationAt = observations.reduce((max: number, item: unknown) => {
    const at = (item as { receipt?: { at?: unknown } })?.receipt?.at;
    return typeof at === "number" && Number.isFinite(at) ? Math.max(max, at) : max;
  }, 0);
  const lastActivityAt =
    typeof raw.lastActivityAt === "number" && Number.isFinite(raw.lastActivityAt)
      ? raw.lastActivityAt
      : Math.max(updatedAt, latestObservationAt);
  const scope = raw.scope === "p0" || raw.scope === "milestone" || raw.scope === "backlog" ? raw.scope : "p0";
  const priority =
    raw.priority === "p0" || raw.priority === "p1" || raw.priority === "p2"
      ? raw.priority
      : scope === "p0"
        ? "p0"
        : scope === "milestone"
          ? "p1"
          : "p2";
  return {
    ...(raw as Obligation),
    scope,
    milestone: typeof raw.milestone === "string" && raw.milestone.trim() ? raw.milestone.trim() : null,
    priority,
    lastActivityAt,
    dormantAt: typeof raw.dormantAt === "number" && Number.isFinite(raw.dormantAt) ? raw.dormantAt : null,
    dormantReason: typeof raw.dormantReason === "string" ? raw.dormantReason : null,
  };
}

// These are accountable, bounded observations, not automatic proof of external predicates.
export function blockedOn(o: Obligation, now: number): string[] {
  if (o.state !== "open") return [`Obligation ${o.state}`];
  return [
    ...(o.ownerId === null ? ["Human owns the next decision"] : []),
    ...o.conditions
      .filter((c) => !o.observations.some((v) => v.conditionId === c.id && v.validUntil > now))
      .map((c) => `${c.id}: ${c.requires}`),
  ];
}
