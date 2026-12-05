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
  source: z.enum(["layer1", "layer2", "enforced"]).optional(),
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
  judgeMode: z.enum(["llm", "layer1-only", "degraded"]),
  judgeModel: z.string().nullable(),
  judgeError: z.string().nullable().optional(),
  escalated: z.boolean(),
  alertKey: z.string().nullable(),
  summary: z.string(),
  layer1Signals: z.array(RadarLayer1Signal),
  verdicts: z.array(RadarCheckVerdict),
});
export type RadarEvent = z.infer<typeof RadarEventRecord>;

export const RadarSoftGateResult = z.object({
  ok: z.literal(true),
  blocked: z.literal(false),
  warnings: z.array(z.string()),
  failCount: z.number().int().nonnegative(),
  warnCount: z.number().int().nonnegative(),
  unverifiedCount: z.number().int().nonnegative(),
  alertKey: z.string().nullable(),
});
export type RadarSoftGateResultRecord = z.infer<typeof RadarSoftGateResult>;

export const radarEventsRead = defineRpc({
  name: "radar.events.read",
  input: z.object({
    roomId: z.string().min(1),
    agentId: z.string().min(1).optional(),
    limit: z.number().int().min(1).max(200).optional(),
  }),
  output: z.object({
    events: z.array(RadarEventRecord),
  }),
});

/** Compatible with both canonical v0.3.2 `director` and legacy `hq` root coordinators. */
export const isRootCoordinatorRole = isDirectorRole;

export function isWorkerRole(role: string | null | undefined): boolean {
  return role === "lead" || role === "peer" || role === "lens";
}
