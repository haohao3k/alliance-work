import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { isDirectorRole } from "./contracts";

export const RadarGate = z.enum(["brief", "scan", "handback", "diff", "accept"]);
export type RadarGateName = z.infer<typeof RadarGate>;

export const RadarSuite = z.enum(["room-radar", "decision-radar"]);
export type RadarSuiteName = z.infer<typeof RadarSuite>;

export const RadarVerdictStatus = z.enum(["PASS", "WARN", "FAIL", "UNVERIFIED_RISK"]);
export type RadarVerdictStatusName = z.infer<typeof RadarVerdictStatus>;

export const RadarUrgency = z.number().int().min(0).max(2);

export const RadarRuleGate = z.enum(["scan", "handback", "brief", "diff"]);
export type RadarRuleGateName = z.infer<typeof RadarRuleGate>;

export const RadarRuleDefinition = z.object({
  id: z.string().min(1),
  number: z.number().int().positive(),
  suite: RadarSuite,
  gate: RadarRuleGate,
  extension: z.boolean(),
  tags: z.string().nullable(),
  description: z.string().min(1),
});
export type RadarRuleDefinitionRecord = z.infer<typeof RadarRuleDefinition>;

export const RadarInvariantId = z.enum(["evidence_bound_verdict", "signal_only_escalation"]);
export type RadarInvariantIdName = z.infer<typeof RadarInvariantId>;

export const RadarInvariantDefinition = z.object({
  id: RadarInvariantId,
  description: z.string().min(1),
});
export type RadarInvariantDefinitionRecord = z.infer<typeof RadarInvariantDefinition>;

export const RadarSensorKind = z.enum([
  "tool-loop",
  "silent-hang",
  "scope-drift",
  "unanchored-brief",
  "effort-floor",
  "hollow-test-or-skip",
  "silent-fallback",
  "ownership-contention",
  "secret-or-pii",
  "drift-milestone",
]);
export type RadarSensorKindName = z.infer<typeof RadarSensorKind>;

export const RadarLayer1Signal = z.object({
  sensor: RadarSensorKind,
  checkId: z.string().min(1),
  suite: RadarSuite,
  status: RadarVerdictStatus,
  urgency: RadarUrgency,
  evidence: z.string().min(1),
  detail: z.string().min(1),
  recommendation: z.string().min(1),
  verificationStep: z.string().optional(),
});
export type RadarLayer1SignalRecord = z.infer<typeof RadarLayer1Signal>;

export const RadarCheckVerdict = z.object({
  checkId: z.string().min(1),
  suite: RadarSuite,
  status: RadarVerdictStatus,
  urgency: RadarUrgency,
  evidence: z.string(),
  recommendation: z.string(),
  source: z.enum(["layer1", "layer2", "system2", "enforced"]).optional(),
  downgradedFrom: z.literal("FAIL").optional(),
  downgradeReason: z.string().optional(),
  verificationStep: z.string().optional(),
});
export type RadarCheckVerdictRecord = z.infer<typeof RadarCheckVerdict>;

export const RadarJudgeRawVerdict = z.object({
  checkId: z.string().trim().min(1),
  status: RadarVerdictStatus,
  urgency: RadarUrgency.default(0),
  evidence: z.string().default(""),
  recommendation: z.string().default(""),
  verificationStep: z.string().optional(),
});

export const RadarJudgeRawOutput = z.object({
  summary: z.string().default(""),
  verdicts: z.array(RadarJudgeRawVerdict),
});
export type RadarJudgeRawOutputRecord = z.infer<typeof RadarJudgeRawOutput>;

export const RadarSnapshot = z.object({
  gate: RadarGate,
  roomId: z.string().min(1),
  agentId: z.string().min(1),
  role: z.string().min(1),
  turnId: z.string().nullable(),
  brief: z.string(),
  recentTimeline: z.string(),
  handbackReason: z.string().nullable(),
  gitDiff: z.string().nullable(),
  headSha: z.string().nullable(),
  layer1Signals: z.array(RadarLayer1Signal),
});
export type RadarSnapshotRecord = z.infer<typeof RadarSnapshot>;

export const RadarSystem1CheckSignal = z.object({
  checkId: z.string().min(1),
  kind: z.enum(["predicate", "choice", "score"]),
  probability: z.number().min(0).max(1),
  selectedOption: z.string().nullable().optional(),
  score: z.number().nullable().optional(),
  flagged: z.boolean(),
  refused: z.boolean().optional(),
});
export type RadarSystem1CheckSignalRecord = z.infer<typeof RadarSystem1CheckSignal>;

export const RadarSystem1Record = z.object({
  adapter: z.enum(["openai-decisions", "jev-native"]),
  model: z.string(),
  latencyMs: z.number().int().nonnegative(),
  decision: z.enum(["PASS", "WARN", "ESCALATE", "DEGRADED"]),
  urgencyScore: z.number().nullable(),
  flaggedCheckIds: z.array(z.string()),
  checks: z.array(RadarSystem1CheckSignal),
  error: z.string().nullable().optional(),
});
export type RadarSystem1Summary = z.infer<typeof RadarSystem1Record>;

export const RadarSystem2Record = z.object({
  mode: z.enum(["stateless", "supervisor", "off"]),
  invoked: z.boolean(),
  model: z.string().nullable(),
  effort: z.string().nullable().optional(),
  confirmedFails: z.number().int().nonnegative(),
  dismissedFalsePositives: z.array(z.string()),
  turnInjectedTo: z.string().nullable().optional(),
  error: z.string().nullable().optional(),
});
export type RadarSystem2Summary = z.infer<typeof RadarSystem2Record>;

export const RadarEventRecord = z.object({
  version: z.literal(1),
  id: z.string().min(1),
  at: z.string(),
  dedupeKey: z.string().min(1),
  gate: RadarGate,
  roomId: z.string().min(1),
  agentId: z.string().min(1),
  role: z.string().min(1),
  turnId: z.string().nullable(),
  headSha: z.string().nullable(),
  overallStatus: RadarVerdictStatus,
  maxUrgency: RadarUrgency,
  judgeMode: z.enum(["llm", "layer1-only", "degraded", "system1-pass", "system1-warn", "system1-system2"]),
  judgeModel: z.string().nullable(),
  judgeError: z.string().nullable().optional(),
  escalated: z.boolean(),
  alertKey: z.string().nullable(),
  summary: z.string(),
  layer1Signals: z.array(RadarLayer1Signal),
  verdicts: z.array(RadarCheckVerdict),
  discardedCount: z.number().int().nonnegative().default(0),
  system1: RadarSystem1Record.optional(),
  system2: RadarSystem2Record.optional(),
});
export type RadarEvent = z.infer<typeof RadarEventRecord>;

/** Standardized v2 flat per-finding JSONL line for `rooms/<id>/radar/events.jsonl` & MCP `get_radar_alerts`. */
export const RadarAlertLine = z.object({
  version: z.literal(2),
  kind: z.literal("radar_alert"),
  eventId: z.string().min(1),
  timestamp: z.iso.datetime(),
  roomId: z.string().min(1),
  targetAgentId: z.string().min(1),
  targetRole: z.string().min(1),
  gate: RadarGate,
  suite: RadarSuite,
  ruleId: z.string().min(1),
  severity: z.enum(["WARN", "FAIL"]),
  critical: z.boolean(),
  urgency: RadarUrgency,
  evidence: z.string().min(8),
  recommendation: z.string().max(400),
  source: z.enum(["layer1", "layer2", "system2"]),
  turnId: z.string().nullable(),
  headSha: z.string().nullable(),
  alertKey: z.string().nullable(),
  dedupeKey: z.string().min(1),
});
export type RadarAlertLineRecord = z.infer<typeof RadarAlertLine>;

/** Immutable v2 audit line recorded whenever Director/HQ/Human overrides a critical Radar Hard Block. */
export const RadarOverrideLine = z.object({
  version: z.literal(2),
  kind: z.literal("radar_override"),
  eventId: z.string().min(1),
  timestamp: z.iso.datetime(),
  roomId: z.string().min(1),
  targetAgentId: z.string().min(1),
  gate: z.literal("accept"),
  actorId: z.string().nullable(),
  actorRole: z.enum(["human", "director", "hq"]),
  candidateSha: z.string().nullable(),
  overriddenRuleIds: z.array(z.string().min(1)).min(1),
  justification: z.string().trim().min(16).max(2000),
});
export type RadarOverrideLineRecord = z.infer<typeof RadarOverrideLine>;

export const RadarLedgerLine = z.discriminatedUnion("kind", [RadarAlertLine, RadarOverrideLine]);
export type RadarLedgerLineRecord = z.infer<typeof RadarLedgerLine>;

export const RadarAcceptGateResult = z.object({
  ok: z.boolean(),
  blocked: z.boolean(),
  criticalBlockers: z.array(z.string()),
  criticalRuleIds: z.array(z.string()),
  warnings: z.array(z.string()),
  failCount: z.number().int().nonnegative(),
  warnCount: z.number().int().nonnegative(),
  discardedCount: z.number().int().nonnegative(),
  alertKey: z.string().nullable(),
  headSha: z.string().nullable(),
});
export type RadarAcceptGateResultRecord = z.infer<typeof RadarAcceptGateResult>;

export const radarEventsRead = defineRpc({
  name: "radar.events.read",
  input: z.object({
    roomId: z.string().min(1),
    agentId: z.string().min(1).optional(),
    severity: z.enum(["WARN", "FAIL"]).optional(),
    ruleId: z.string().min(1).optional(),
    gate: RadarGate.optional(),
    includeOverrides: z.boolean().optional(),
    limit: z.number().int().min(1).max(200).optional(),
  }),
  output: z.object({
    alerts: z.array(RadarAlertLine).default([]),
    overrides: z.array(RadarOverrideLine).default([]),
    events: z.array(RadarEventRecord),
  }),
});

/** Compatible with both canonical v0.3.2 `director` and legacy `hq` root coordinators. */
export const isRootCoordinatorRole = isDirectorRole;

export function isWorkerRole(role: string | null | undefined): boolean {
  return role === "lead" || role === "peer" || role === "lens";
}
