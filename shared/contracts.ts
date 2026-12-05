import { defineRpc, defineSettings } from "@getpaseo/plugin";
import { z } from "zod";
import { IntegrationPlan } from "./integration.mjs";
import { workKinds } from "./naming";
import { ObligationRecord } from "./obligations";

export const CANONICAL_ROLES = ["director", "supervisor", "lead", "peer", "lens"] as const;
export const Role = z.enum(["director", "hq", "supervisor", "lead", "peer", "lens"]);
export const isDirectorRole = (role: string | null | undefined): role is "director" | "hq" =>
  role === "director" || role === "hq";
export const canonicalRole = (role: string): string => (role === "hq" ? "director" : role);
export const Harness = z.enum(["codex", "claude", "pi", "devin", "agy"]);
export const HandbackPhase = z.enum(["active", "review", "blocked", "waiting", "archived"]);
export const ALLIANCE_ALERT_KIND = "alliance-alert";
export const ALLIANCE_ALERT_VERSION = 1;

export const AllianceAlertData = z.object({
  key: z.string(),
  title: z.string(),
  detail: z.string(),
  memberId: z.string(),
  roomId: z.string(),
  since: z.number(),
});

export const LiveActivity = z.object({
  lastEventAt: z.number(),
  toolCalls: z.number().int().nonnegative(),
  failedToolCalls: z.number().int().nonnegative(),
  consecutiveFailures: z.number().int().nonnegative(),
  lastTool: z.string().nullable(),
  lastFilePath: z.string().nullable(),
  silenceMs: z.number().int().nonnegative(),
  anomaly: z.enum(["silent-hang", "tool-loop", "scope-drift"]).nullable(),
  anomalyDetail: z.string().nullable().optional(),
});
export type LiveActivityEntry = z.infer<typeof LiveActivity>;

export const DecisionActor = z.object({
  kind: z.enum(["ai", "human"]),
  role: Role.nullable(),
  harness: Harness.nullable(),
  model: z.string().trim().min(1).nullable(),
});

export const HumanDecisionSource = z.object({
  messageId: z.string().trim().min(1).max(500),
  timestamp: z.iso.datetime(),
});

export const settings = defineSettings({
  id: "alliance",
  scope: "host",
  version: 1,
  schema: z.object({ home: z.string().default("") }),
});

export const Room = z.object({
  nativeTitle: z.string().optional(),
  id: z.string(),
  title: z.string(),
  cwd: z.string(),
  workspaceId: z.string(),
  mission: z.string(),
  artifacts: z.string(),
  createdAt: z.string(),
});

export const ProductAcceptance = z.object({
  outcome: z.string().trim().min(1).max(2000),
  journey: z.string().trim().min(1).max(4000),
  reviewer: z.string().trim().min(1).max(200),
  remaining: z.array(z.string().trim().min(1).max(2000)).max(30),
});

export const RadarOverride = z.object({
  at: z.string(),
  actorId: z.string().nullable(),
  actorRole: z.enum(["human", "director", "hq"]),
  overriddenRuleIds: z.array(z.string().min(1)).min(1),
  justification: z.string().trim().min(16).max(2000),
  candidateSha: z.string().nullable(),
});
export type RadarOverrideRecord = z.infer<typeof RadarOverride>;

export const Acceptance = z.object({
  decision: z.enum(["accepted", "rejected", "closed"]),
  kind: z.string().nullable(),
  candidate: z.string(),
  target: z.string().nullable(),
  at: z.string(),
  evidence: z.string(),
  product: ProductAcceptance.optional(),
  decisionActor: DecisionActor.optional(),
  decidedBy: z.string().nullable().optional(),
  authorizedBy: z.literal("Human").optional(),
  source: HumanDecisionSource.optional(),
  radarOverride: RadarOverride.optional(),
});

export const Member = z.object({
  id: z.string(),
  roomId: z.string(),
  role: Role,
  provider: z.string(),
  title: z.string(),
  model: z.string().nullable(),
  selectedModel: z.string().nullable().optional(),
  runtimeModel: z.string().nullable().optional(),
  updatedAt: z.string().nullable(),
  archived: z.boolean(),
  parentId: z.string().nullable(),
  assignment: z.string(),
  lastOutcome: z.string().nullable(),
  lastTurnId: z.string().nullable(),
  resultPath: z.string().nullable(),
  decision: z.enum(["open", "accepted", "rejected", "closed"]),
  decisionEvidence: z.string().nullable(),
  handbackPhase: HandbackPhase.optional(),
  handbackReason: z.string().nullable().optional(),
  handbackAt: z.number().nullable().optional(),
  reworkCount: z.number().int().nonnegative().optional(),
  status: z.string(),
  error: z.string().nullable(),
  ownerId: z.string().nullable(),
  ownerLabel: z.string(),
  ownerStatus: z.string(),
  ownerRevision: z.number().int(),
  ownerEvidence: z.string().nullable(),
  lastAcceptance: Acceptance.nullable(),
  radarOverride: RadarOverride.optional(),
  decisionBy: z.string().optional(),
  decisionScope: z.enum(["technical", "product"]).nullable(),
  decisionParked: z.boolean().optional(),
  signIn: z
    .object({
      since: z.number(),
      lastAt: z.number(),
      failures: z.number().int(),
      holds: z.number().int(),
      until: z.number(),
      reason: z.string(),
    })
    .optional(),
  denied: z
    .object({ requestId: z.string(), tool: z.string(), command: z.string().nullable(), at: z.string() })
    .optional(),
  effortWarning: z
    .object({
      model: z.string(),
      effort: z.string(),
      expected: z.literal("high"),
      at: z.number(),
      told: z.boolean(),
      message: z.string(),
    })
    .optional(),
  emptyStreak: z.number().int().nonnegative().optional(),
  supervisorHealth: z
    .object({
      kind: z.enum(["error", "empty", "quota", "signin"]),
      since: z.number(),
      detail: z.string(),
      alertKey: z.string().nullable(),
      notifiedAt: z.number().nullable(),
    })
    .optional(),
  stall: z
    .object({
      turnId: z.string(),
      key: z.string(),
      kind: z.enum(["long-working", "silent-hang", "tool-loop", "scope-drift"]),
      detail: z.string(),
      since: z.number(),
    })
    .optional(),
  liveActivity: LiveActivity.optional(),
  claudeAccount: z.string().optional(),
  codexAccount: z.string().optional(),
  lastAccountSwitch: z
    .object({ at: z.number(), from: z.string(), to: z.string(), text: z.string() })
    .optional(),
  lifecycle: z.object({
    state: z.enum(["archived", "archivable", "held", "awaiting-decision", "rejected"]),
    blockers: z.array(z.string()),
    needsHuman: z.object({ since: z.string(), ageHours: z.number(), reason: z.string() }).optional(),
  }),
});

export const roomList = defineRpc({
  name: "rooms.list",
  input: z.object({ readOnly: z.boolean().optional() }),
  output: z.object({
    rooms: z.array(Room),
    members: z.array(Member),
    obligations: z.array(
      ObligationRecord.safeExtend({
        blockedOn: z.array(z.string()),
        ownerStatus: z.string(),
        ownerLabel: z.string(),
      }),
    ),
    watcherHealth: z.object({
      checkedAt: z.string().nullable(),
      error: z.string().nullable(),
      daemon: z
        .object({ version: z.string().nullable(), agentMessageProvenance: z.boolean() })
        .nullable()
        .optional(),
    }),
    lifecycleSummary: z
      .object({
        awaitingDecision: z.number(),
        needsHuman: z.number(),
        rejected: z.number(),
        held: z.record(z.string(), z.number()),
      })
      .optional(),
  }),
});

export const roomCreate = defineRpc({
  name: "rooms.create",
  input: z.object({
    title: z.string().trim().max(160).default(""),
    cwd: z.string().min(1),
    mission: z.string().trim().max(50000).default(""),
  }),
  output: Room,
});

export const roomName = defineRpc({
  name: "rooms.name",
  input: z.object({
    cwd: z.string().min(1),
    kind: z.enum(workKinds),
    task: z.string().trim().min(1).max(200),
  }),
  output: z.object({ title: z.string() }),
});

export const directoryList = defineRpc({
  name: "directories.list",
  input: z.object({ query: z.string().max(4096) }),
  output: z.object({ current: z.string().nullable(), parent: z.string(), paths: z.array(z.string()) }),
});

export const memberLaunch = defineRpc({
  name: "members.launch",
  input: z.object({
    roomId: z.string(),
    key: z.string().min(1).max(160),
    role: Role,
    harness: Harness,
    model: z.string().min(1).optional(),
    prompt: z.string().min(1).max(100000),
    thinking: z.string().optional(),
    mode: z.string().optional(),
  }),
  output: z.object({ agentId: z.string() }),
});

export const roomModelPolicy = defineRpc({
  name: "models.read",
  input: z.object({}),
  // Lists saved by releases that restricted model choice; they are ignored, never rewritten.
  output: z.object({ saved: z.array(z.object({ roomId: z.string(), revision: z.number().int() })) }),
});

export const memberResume = defineRpc({
  name: "members.resume",
  input: z.object({ agentId: z.string(), prompt: z.string().min(1).max(100000) }),
  output: z.object({ sent: z.literal(true) }),
});

export const TellCaller = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(/^[a-z0-9][a-z0-9._-]*$/i, "Caller must be an identifier (letters, digits, ., _, -)");

export const memberTell = defineRpc({
  name: "members.tell",
  input: z.object({
    agentId: z.string().min(1),
    message: z.string().min(1).max(262_144),
    interrupt: z.boolean().optional(),
    actorId: z.string().min(1).nullable().optional(),
    caller: TellCaller.optional(),
  }),
  output: z.object({ sent: z.literal(true), mode: z.enum(["steer", "interrupt"]) }),
});

/** Mandatory machine-parseable status block returned by Director when `caller === "poke"`. */
export const PokeStatusBlock = z.object({
  status: z.string().trim().min(1).max(200),
  p0_repo: z.string().trim().min(1).max(200),
  active_lead: z.string().trim().min(1).max(200),
  human_tradeoff_required: z.boolean(),
});
export type PokeStatusBlockRecord = z.infer<typeof PokeStatusBlock>;

export interface ParsedPokeReply {
  ok: boolean;
  block: PokeStatusBlockRecord | null;
  question: string | null;
  error?: string;
}

/** Parse and validate a Director reply to a `caller="poke"` request. */
export function parsePokeReply(rawText: string): ParsedPokeReply {
  const text = rawText.trim();
  const fence = /```(?:json)?\s*(\{[\s\S]*?\})\s*```/i.exec(text);
  const rawJson = fence
    ? fence[1]
    : (/\{[\s\S]*?"human_tradeoff_required"[\s\S]*?\}/.exec(text)?.[0] ?? null);
  if (!rawJson) return { ok: false, block: null, question: null, error: "Missing Poke JSON status block" };
  let parsed: ReturnType<typeof PokeStatusBlock.safeParse>;
  try {
    parsed = PokeStatusBlock.safeParse(JSON.parse(rawJson));
  } catch {
    return { ok: false, block: null, question: null, error: "Malformed Poke JSON status block" };
  }
  if (!parsed.success) {
    return {
      ok: false,
      block: null,
      question: null,
      error: parsed.error.issues[0]?.message ?? "Invalid Poke block",
    };
  }
  const remainder = text.replace(fence ? fence[0] : rawJson, "").trim();
  const nonEmptyLines = remainder
    ? remainder
        .split("\n")
        .map((l) => l.trim())
        .filter(Boolean)
    : [];
  if (!parsed.data.human_tradeoff_required) {
    return { ok: true, block: parsed.data, question: null };
  }
  if (nonEmptyLines.length !== 1 || nonEmptyLines[0].length > 300) {
    return {
      ok: false,
      block: parsed.data,
      question: nonEmptyLines[0] ?? null,
      error:
        "human_tradeoff_required=true requires exactly one short question (<= 300 chars) after the JSON block",
    };
  }
  return { ok: true, block: parsed.data, question: nonEmptyLines[0] };
}

export const memberHandback = defineRpc({
  name: "members.handback",
  input: z.object({
    agentId: z.string().min(1),
    phase: HandbackPhase,
    reason: z.string().trim().min(1).max(4000),
    actorId: z.string().min(1).nullable().optional(),
  }),
  output: z.object({
    saved: z.literal(true),
    phase: HandbackPhase,
    reason: z.string(),
    at: z.number(),
  }),
});

export const memberDisposition = defineRpc({
  name: "members.disposition",
  input: z.object({
    agentId: z.string(),
    decision: z.enum(["accepted", "rejected", "closed"]),
    candidate: z.string().min(1),
    evidence: z.string().min(1),
    product: ProductAcceptance.optional(),
    integration: IntegrationPlan.optional(),
    analysisRoot: z.string().min(1).optional(),
    checkout: z.string().min(1).optional(),
    actorId: z.string().min(1).nullable().optional(),
    rework: z.string().trim().min(1).max(100000).optional(),
    park: z.boolean().optional(),
    overrideRadar: z.string().max(2000).optional(),
  }),
  output: z.object({
    saved: z.literal(true),
    decisionActor: DecisionActor.optional(),
    decidedBy: z.string().nullable().optional(),
    rework: z.object({ sent: z.boolean(), error: z.string().optional() }).optional(),
    warning: z.string().optional(),
    radarWarnings: z.array(z.string()).optional(),
    radarOverride: RadarOverride.optional(),
  }),
});

export const memberAcceptCheck = defineRpc({
  name: "members.accept_check",
  input: z.object({
    agentId: z.string(),
    candidate: z.string().min(1),
    evidence: z.string().min(1),
    product: ProductAcceptance.optional(),
    integration: IntegrationPlan.optional(),
    analysisRoot: z.string().min(1).optional(),
    checkout: z.string().min(1).optional(),
    actorId: z.string().min(1).nullable().optional(),
    overrideRadar: z.string().max(2000).optional(),
  }),
  output: z.object({
    saved: z.literal(false),
    dryRun: z.literal(true),
    ok: z.boolean(),
    blockers: z.array(z.string()),
    radarWarnings: z.array(z.string()).optional(),
  }),
});

export const profileStatus = defineRpc({
  name: "profiles.status",
  input: z.object({}),
  output: z.object({
    home: z.string(),
    profiles: z.array(z.object({ id: z.string(), home: z.string(), skills: z.number() })),
  }),
});

export const memberOwner = defineRpc({
  name: "members.owner",
  input: z.object({
    agentId: z.string(),
    ownerId: z.string().nullable(),
    revision: z.number().int().nonnegative(),
    evidence: z.string().min(1),
  }),
  output: z.object({
    saved: z.literal(true),
    warning: z.string().optional(),
  }),
});

export type RoomRecord = z.infer<typeof Room>;
export type RoleName = z.infer<typeof Role>;
export type HandbackPhaseName = z.infer<typeof HandbackPhase>;
