import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { allowedModel, refusedModel } from "./model-rules.mjs";

export const ObserverSystem1Adapter = z.enum(["openai-decisions", "jev-native"]);
export type ObserverSystem1AdapterName = z.infer<typeof ObserverSystem1Adapter>;

export const ObserverSystem2Mode = z.enum(["stateless", "supervisor", "off"]);
export type ObserverSystem2ModeName = z.infer<typeof ObserverSystem2Mode>;

export const OBSERVER_SYSTEM2_PROVIDERS = ["claude", "agy", "codex", "pi"] as const;
export const ObserverSystem2Provider = z.enum(OBSERVER_SYSTEM2_PROVIDERS);
export type ObserverSystem2ProviderName = z.infer<typeof ObserverSystem2Provider>;

export const ObserverSystem2Effort = z.enum(["high", "xhigh", "max"]);
export type ObserverSystem2EffortName = z.infer<typeof ObserverSystem2Effort>;

/**
 * Demon Invariant #2 (`signal_only_escalation`): Radar/Observer NEVER injects prompts or turns.
 * `ObserverEscalationActionInput` preserves the legacy union type for standalone compile compatibility
 * during migration while `ObserverEscalationAction` strictly rejects `"card-and-turn"` at runtime.
 */
export const SIGNAL_ONLY_ESCALATION_ERROR =
  'Demon Invariant #2 (signal_only_escalation): escalationAction "card-and-turn" is forbidden; only "card-only" is permitted (passive alert card + Conditional Hard Gate, zero prompt or turn injection).';

export const ObserverEscalationActionInput = z.enum(["card-only", "card-and-turn"]);
export type ObserverEscalationActionInputName = z.infer<typeof ObserverEscalationActionInput>;

export const ObserverEscalationAction = ObserverEscalationActionInput.superRefine((value, ctx) => {
  if (value !== "card-only") {
    ctx.addIssue({
      code: "custom",
      message: SIGNAL_ONLY_ESCALATION_ERROR,
    });
  }
});
export type ObserverEscalationActionName = z.infer<typeof ObserverEscalationAction>;

/** Backwards-compatible disk reader normalizing legacy `"card-and-turn"` configs to `"card-only"`. */
const LegacyStoredEscalationAction = ObserverEscalationActionInput.transform(
  (): ObserverEscalationActionName => "card-only",
);

export const ObserverSweepChunker = z.enum(["srcwalk", "import-graph"]);
export type ObserverSweepChunkerName = z.infer<typeof ObserverSweepChunker>;

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

/**
 * Validate a Decision Model endpoint URL.
 * Allows `https://` or loopback `http://127.0.0.1` / `http://localhost` / `http://[::1]` only.
 * Rejects plaintext non-loopback `http://`, non-HTTP schemes, and embedded URL credentials.
 */
export function validateObserverEndpoint(
  raw: string,
): { ok: true; normalized: string } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, error: "Decision endpoint URL is required." };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: "Decision endpoint must be a valid absolute URL." };
  }
  if (parsed.username || parsed.password) {
    return {
      ok: false,
      error: "Decision endpoint URL must not embed credentials; store the API key separately.",
    };
  }
  const protocol = parsed.protocol.toLowerCase();
  if (protocol === "https:") {
    if (!parsed.hostname) {
      return { ok: false, error: "Decision endpoint URL must include a hostname." };
    }
    return { ok: true, normalized: trimmed };
  }
  if (protocol === "http:") {
    const host = parsed.hostname.toLowerCase();
    if (LOOPBACK_HOSTS.has(host)) {
      return { ok: true, normalized: trimmed };
    }
    return {
      ok: false,
      error:
        "Plaintext http:// is allowed only for loopback (127.0.0.1, localhost, [::1]); use https:// for remote endpoints.",
    };
  }
  return {
    ok: false,
    error: "Decision endpoint must use https:// (or loopback http://127.0.0.1 / localhost / [::1]).",
  };
}

/** Mask an API key for readback hints only (never returns raw key text). */
export function maskObserverApiKey(apiKey: string | null | undefined): string | null {
  const trimmed = (apiKey ?? "").trim();
  if (!trimmed) return null;
  if (trimmed.length <= 4) return "••••";
  return `••••${trimmed.slice(-4)}`;
}

const WEAK_OR_FAST_MODEL_RE =
  /(?:^|[-/_])(flash|haiku|mini|nano|hydrogen|lite|fast|small|tiny|instant)(?:$|[-/_])/i;

const STRONG_MODEL_RE =
  /(?:^|[-/_])(opus|neon|fable|carbon|astra|pro|o1|o3|sonnet-5|gpt-6\.2-astra)(?:$|[-/_])/i;

/** True when a model ID looks like a weak/fast/economical model unsuitable for System 2 verification. */
export function isWeakObserverModel(modelId: string): boolean {
  return WEAK_OR_FAST_MODEL_RE.test(modelId.trim());
}

/** True when a model ID belongs to Alliance's strong reasoning tier (e.g. Opus, Neon, Carbon, Fable, Astra). */
export function isStrongObserverModel(harness: string, modelId: string): boolean {
  const id = modelId.trim();
  if (!id || !allowedModel(harness, id)) return false;
  if (isWeakObserverModel(id)) return false;
  if (harness === "agy") {
    return /^gemini-.*-(neon|carbon)-(high|xhigh|max)$/i.test(id);
  }
  return STRONG_MODEL_RE.test(id);
}

const ObserverSystem1BaseShape = {
  enabled: z.boolean().default(false),
  adapter: ObserverSystem1Adapter.default("openai-decisions"),
  endpoint: z.string().trim().max(512).default(""),
  model: z.string().trim().max(160).default(""),
  warnProbability: z.number().min(0).max(1).default(0.5),
  escalateProbability: z.number().min(0).max(1).default(0.65),
  urgencyThreshold: z.number().min(0).max(2).default(1.0),
  timeoutMs: z.number().int().min(1_000).max(120_000).default(10_000),
};

export const ObserverSystem1StoredConfig = z.object(ObserverSystem1BaseShape);
export type ObserverSystem1StoredConfigRecord = z.infer<typeof ObserverSystem1StoredConfig>;

export const ObserverSystem1ReadConfig = z.object({
  ...ObserverSystem1BaseShape,
  hasApiKey: z.boolean(),
  apiKeyHint: z.string().nullable(),
});
export type ObserverSystem1ReadConfigRecord = z.infer<typeof ObserverSystem1ReadConfig>;

export const ObserverSystem1SaveConfig = z.object({
  ...ObserverSystem1BaseShape,
  apiKey: z.string().max(512).nullable().optional(),
  clearApiKey: z.boolean().optional(),
});
export type ObserverSystem1SaveConfigRecord = z.infer<typeof ObserverSystem1SaveConfig>;

export const ObserverSystem2Config = z.object({
  mode: ObserverSystem2Mode.default("stateless"),
  provider: ObserverSystem2Provider.nullable().default(null),
  model: z.string().trim().min(1).max(160).nullable().default(null),
  effort: ObserverSystem2Effort.default("high"),
  escalationAction: ObserverEscalationAction.default("card-only"),
});
export type ObserverSystem2ConfigRecord = z.infer<typeof ObserverSystem2Config>;

const ObserverSystem2StoredSchema = ObserverSystem2Config.extend({
  escalationAction: LegacyStoredEscalationAction.default("card-only"),
});

export const ObserverSweepConfig = z.object({
  srcwalkPath: z.string().trim().min(1).max(512).nullable().default(null),
  maxChunksPerSweep: z.number().int().min(1).max(200).default(25),
  maxFilesPerChunk: z.number().int().min(1).max(50).default(8),
  maxChunkBytes: z.number().int().min(4_096).max(262_144).default(49_152),
  idleOnly: z.boolean().default(true),
});
export type ObserverSweepConfigRecord = z.infer<typeof ObserverSweepConfig>;

export const DEFAULT_OBSERVER_SYSTEM1: ObserverSystem1StoredConfigRecord = {
  enabled: false,
  adapter: "openai-decisions",
  endpoint: "",
  model: "",
  warnProbability: 0.5,
  escalateProbability: 0.65,
  urgencyThreshold: 1.0,
  timeoutMs: 10_000,
};

export const DEFAULT_OBSERVER_SYSTEM2: ObserverSystem2ConfigRecord = {
  mode: "stateless",
  provider: null,
  model: null,
  effort: "high",
  escalationAction: "card-only",
};

export const DEFAULT_OBSERVER_SWEEP: ObserverSweepConfigRecord = {
  srcwalkPath: null,
  maxChunksPerSweep: 25,
  maxFilesPerChunk: 8,
  maxChunkBytes: 49_152,
  idleOnly: true,
};

function refineObserverSettings(
  value: {
    system1: ObserverSystem1StoredConfigRecord & { apiKey?: string | null; clearApiKey?: boolean };
    system2: ObserverSystem2ConfigRecord;
  },
  ctx: z.RefinementCtx,
) {
  const { system1, system2 } = value;
  if (system1.warnProbability > system1.escalateProbability) {
    ctx.addIssue({
      code: "custom",
      path: ["system1", "warnProbability"],
      message: "Warn probability must be less than or equal to escalate probability.",
    });
  }
  if (system1.endpoint) {
    const valid = validateObserverEndpoint(system1.endpoint);
    if (!valid.ok) {
      ctx.addIssue({
        code: "custom",
        path: ["system1", "endpoint"],
        message: valid.error,
      });
    }
  } else if (system1.enabled) {
    ctx.addIssue({
      code: "custom",
      path: ["system1", "endpoint"],
      message: "Endpoint URL is required when System 1 is enabled.",
    });
  }
  if (system1.enabled && !system1.model.trim()) {
    ctx.addIssue({
      code: "custom",
      path: ["system1", "model"],
      message: "Model ID is required when System 1 is enabled.",
    });
  }
  if (system1.clearApiKey && system1.apiKey && system1.apiKey.trim().length > 0) {
    ctx.addIssue({
      code: "custom",
      path: ["system1", "apiKey"],
      message: "Cannot provide a new API key and clearApiKey at the same time.",
    });
  }
  if ((system2.provider === null) !== (system2.model === null)) {
    ctx.addIssue({
      code: "custom",
      path: ["system2", system2.provider === null ? "provider" : "model"],
      message: "Set both provider and model to pin System 2, or leave both empty for Auto Strong Tier.",
    });
  }
  if (system2.provider && system2.model && !allowedModel(system2.provider, system2.model)) {
    ctx.addIssue({
      code: "custom",
      path: ["system2", "model"],
      message: refusedModel(system2.model),
    });
  }
  if (system2.model && isWeakObserverModel(system2.model)) {
    ctx.addIssue({
      code: "custom",
      path: ["system2", "model"],
      message: `System 2 verifier requires a strong reasoning model (Opus / Neon / strong tier); "${system2.model}" is a weak/fast model.`,
    });
  }
}

export const ObserverStoredConfig = z
  .object({
    version: z.literal(1).default(1),
    system1: ObserverSystem1StoredConfig.default(DEFAULT_OBSERVER_SYSTEM1),
    system2: ObserverSystem2StoredSchema.default(DEFAULT_OBSERVER_SYSTEM2),
    sweep: ObserverSweepConfig.default(DEFAULT_OBSERVER_SWEEP),
  })
  .strict()
  .superRefine(refineObserverSettings);
export type ObserverStoredConfigRecord = z.infer<typeof ObserverStoredConfig>;

export const ObserverResolvedSystem2 = z.object({
  harness: z.string(),
  model: z.string(),
  effort: z.string(),
  tierId: z.string(),
});
export type ObserverResolvedSystem2Record = z.infer<typeof ObserverResolvedSystem2>;

export const ObserverSrcwalkStatus = z.object({
  available: z.boolean(),
  path: z.string().nullable(),
});
export type ObserverSrcwalkStatusRecord = z.infer<typeof ObserverSrcwalkStatus>;

export const ObserverConfigState = z.object({
  version: z.literal(1),
  revision: z.string(),
  source: z.enum(["user", "default"]),
  system1: ObserverSystem1ReadConfig,
  system2: ObserverSystem2Config,
  sweep: ObserverSweepConfig,
  resolvedSystem2: ObserverResolvedSystem2.nullable(),
  srcwalkDetected: ObserverSrcwalkStatus,
});
export type ObserverConfigStateRecord = z.infer<typeof ObserverConfigState>;

export const ObserverConfigSaveInput = z
  .object({
    revision: z.string().optional(),
    /** Human passphrase grant (from accounts.gate.unlock). Required for every save. */
    grant: z.string().optional(),
    system1: ObserverSystem1SaveConfig,
    system2: ObserverSystem2Config,
    sweep: ObserverSweepConfig,
  })
  .superRefine(refineObserverSettings);
export type ObserverConfigSaveInputRecord = z.infer<typeof ObserverConfigSaveInput>;

export const ObserverConfigTestInput = z.object({
  /** Human passphrase grant. Required when testing an unsaved endpoint or unsaved apiKey. */
  grant: z.string().optional(),
  adapter: ObserverSystem1Adapter.optional(),
  endpoint: z.string().trim().max(512).optional(),
  model: z.string().trim().max(160).optional(),
  apiKey: z.string().max(512).optional(),
  timeoutMs: z.number().int().min(1_000).max(120_000).optional(),
});
export type ObserverConfigTestInputRecord = z.infer<typeof ObserverConfigTestInput>;

export const ObserverConfigTestOutput = z.object({
  ok: z.boolean(),
  status: z.number().int().nullable(),
  latencyMs: z.number().int().nonnegative(),
  probability: z.number().min(0).max(1).nullable(),
  adapter: ObserverSystem1Adapter,
  model: z.string(),
  error: z.string().nullable(),
});
export type ObserverConfigTestOutputRecord = z.infer<typeof ObserverConfigTestOutput>;

export const ObserverScanFlaggedCheck = z.object({
  checkId: z.string().min(1),
  probability: z.number().min(0).max(1),
  selectedOption: z.string().nullable().optional(),
  score: z.number().nullable().optional(),
});
export type ObserverScanFlaggedCheckRecord = z.infer<typeof ObserverScanFlaggedCheck>;

export const ObserverScanChunkFinding = z.object({
  chunkId: z.string().min(1),
  files: z.array(z.string()),
  status: z.enum(["PASS", "WARN", "FAIL", "UNVERIFIED_RISK"]),
  flaggedChecks: z.array(ObserverScanFlaggedCheck),
  confirmedFails: z.number().int().nonnegative(),
  dismissedFalsePositives: z.number().int().nonnegative(),
  unverifiedRisks: z.number().int().nonnegative(),
  summary: z.string(),
});
export type ObserverScanChunkFindingRecord = z.infer<typeof ObserverScanChunkFinding>;

export const ObserverScanRunInput = z.object({
  path: z.string().trim().min(1).max(1024).optional(),
  maxChunks: z.number().int().min(1).max(200).optional(),
  maxFilesPerChunk: z.number().int().min(1).max(50).optional(),
  maxChunkBytes: z.number().int().min(4_096).max(262_144).optional(),
  force: z.boolean().optional(),
});
export type ObserverScanRunInputRecord = z.infer<typeof ObserverScanRunInput>;

export const ObserverScanRunOutput = z.object({
  ok: z.boolean(),
  skippedReason: z.string().nullable(),
  repoPath: z.string(),
  chunker: ObserverSweepChunker,
  totalFilesScanned: z.number().int().nonnegative(),
  chunksEvaluated: z.number().int().nonnegative(),
  chunksFlaggedBySystem1: z.number().int().nonnegative(),
  chunksVerifiedBySystem2: z.number().int().nonnegative(),
  confirmedFailCount: z.number().int().nonnegative(),
  dismissedFpCount: z.number().int().nonnegative(),
  unverifiedCount: z.number().int().nonnegative(),
  warnCount: z.number().int().nonnegative(),
  discardedCount: z.number().int().nonnegative().optional(),
  reportPath: z.string().nullable(),
  summaryLines: z.array(z.string()).max(10),
  findings: z.array(ObserverScanChunkFinding),
});
export type ObserverScanRunOutputRecord = z.infer<typeof ObserverScanRunOutput>;

export const observerConfigRead = defineRpc({
  name: "observer.config.read",
  input: z.object({}),
  output: ObserverConfigState,
});

export const observerConfigSave = defineRpc({
  name: "observer.config.save",
  input: ObserverConfigSaveInput,
  output: ObserverConfigState,
});

export const observerConfigTest = defineRpc({
  name: "observer.config.test",
  input: ObserverConfigTestInput,
  output: ObserverConfigTestOutput,
});

export const observerScanRun = defineRpc({
  name: "observer.scan.run",
  input: ObserverScanRunInput,
  output: ObserverScanRunOutput,
});
