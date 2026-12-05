import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { access } from "node:fs/promises";
import { agyCommand } from "../shared/agy-sandbox.mjs";
import { allowedModel } from "../shared/model-rules.mjs";
import {
  isStrongObserverModel,
  isWeakObserverModel,
  OBSERVER_SYSTEM2_PROVIDERS,
  type ObserverResolvedSystem2Record,
  type ObserverSystem2ConfigRecord,
  type ObserverSystem2EffortName,
} from "../shared/observer-contracts";
import {
  type RadarCheckVerdictRecord,
  RadarJudgeRawOutput,
  type RadarRuleDefinitionRecord,
  type RadarSnapshotRecord,
} from "../shared/radar-contracts";
import type { DecisionCheckEvaluation, Layer0NumericFacts } from "./decision-model";
import { redactObserverSecret } from "./observer-config";
import { profileEnvironment } from "./profile-environment.mjs";
import { verifyProfile } from "./profile-integrity.mjs";
import { enforceEvidenceBoundVerdict, normalizeRadarRuleId, RADAR_INVARIANTS } from "./radar-rules";
import { redact } from "./redact";
import { readRoutingConfig } from "./routing";

export const RADAR_JUDGE_TIMEOUT_MS = 25_000;
const MAX_BRIEF_CHARS = 8_000;
const MAX_TIMELINE_CHARS = 12_000;
const MAX_DIFF_CHARS = 24_000;
const MAX_HANDBACK_CHARS = 2_000;
const MAX_STDOUT_BYTES = 512 * 1024;

export interface RadarJudgeProfile {
  harness: string;
  role: string;
  home: string;
  osHome: string;
  executable: string;
  files: Record<string, string>;
  skillDirectories: string[];
  skillEntries: string[];
  extensionPaths: string[];
}

export interface RadarJudgeManifest {
  home: string;
  root: string;
  profiles: Record<string, RadarJudgeProfile>;
}

export type RadarCliHarness = "claude" | "agy" | "codex" | "pi";

export interface ResolvedRadarRoute {
  harness: RadarCliHarness;
  model: string;
  effort?: string;
  tierId: string;
  profile: RadarJudgeProfile;
}

export interface System2VerifierRunnerInput {
  prompt: string;
  snapshot: RadarSnapshotRecord;
  flaggedChecks: readonly DecisionCheckEvaluation[];
  rules: readonly RadarRuleDefinitionRecord[];
  route: ResolvedRadarRoute | null;
  system2Config: ObserverSystem2ConfigRecord;
  signal?: AbortSignal;
}

export type System2VerifierRunner = (
  input: System2VerifierRunnerInput,
) => Promise<{ rawText: string; model?: string | null; effort?: string | null }>;

export interface System2VerifierOutcome {
  invoked: boolean;
  mode: "system1-system2" | "degraded";
  model: string | null;
  effort: string | null;
  summary: string;
  verdicts: RadarCheckVerdictRecord[];
  discardedCount: number;
  confirmedFails: number;
  dismissedFalsePositives: string[];
  error: string | null;
}

export interface RadarJudgeRunnerInput {
  prompt: string;
  snapshot: RadarSnapshotRecord;
  rules: readonly RadarRuleDefinitionRecord[];
  route: ResolvedRadarRoute | null;
  signal?: AbortSignal;
}

export type RadarJudgeRunner = (
  input: RadarJudgeRunnerInput,
) => Promise<{ rawText: string; model?: string | null }>;

export interface RadarJudgeOutcome {
  mode: "llm" | "layer1-only" | "degraded";
  model: string | null;
  summary: string;
  verdicts: RadarCheckVerdictRecord[];
  discardedCount: number;
  error: string | null;
}

const SUPPORTED_CLI_HARNESSES = new Set<string>(["claude", "codex", "pi"]);
const SUPPORTED_SYSTEM2_HARNESSES = new Set<string>(OBSERVER_SYSTEM2_PROVIDERS);
const SYSTEM2_STRONG_TIERS = ["observer-verify", "review-architecture", "orchestrate"] as const;
const EFFORT_RANK: Record<string, number> = {
  low: 1,
  medium: 2,
  high: 3,
  xhigh: 4,
  max: 5,
};
const PROFILE_ROLE_PREFERENCE = ["supervisor", "lens", "peer", "lead", "director", "hq"];

function truncateBounded(text: string | null | undefined, maxChars: number): string {
  const cleaned = redact((text ?? "").trim());
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, maxChars)}\n...[truncated ${cleaned.length - maxChars} chars]`;
}

/** Build a strictly bounded, stateless 1-shot rubric prompt for the Layer 2 Radar Judge. */
export function buildRadarJudgePrompt(
  snapshot: RadarSnapshotRecord,
  rules: readonly RadarRuleDefinitionRecord[],
): string {
  const checklist = rules
    .map(
      (rule) =>
        `- ${rule.id} [#${rule.number} ${rule.suite}:${rule.gate}${rule.tags ? ` | ${rule.tags}` : ""}${rule.extension ? " | ext" : ""}]: ${rule.description}`,
    )
    .join("\n");

  const invariants = RADAR_INVARIANTS.map((inv, index) => `${index + 1}. ${inv.id}: ${inv.description}`).join(
    "\n",
  );

  const signalsSection =
    snapshot.layer1Signals.length > 0
      ? snapshot.layer1Signals
          .map(
            (sig) =>
              `- [${sig.sensor} -> ${sig.checkId}] status=${sig.status} urgency=${sig.urgency} evidence=${redact(sig.evidence)} | ${redact(sig.detail)}`,
          )
          .join("\n")
      : "(none)";

  const sections = [
    "You are the Alliance Work Radar Stateless 1-Shot Judge (read-only). Return ONLY valid JSON matching the schema below. Never output prose outside JSON.",
    "",
    "## Operating Invariants (MANDATORY)",
    invariants,
    "",
    `## Active Checks (${rules.length} checks for gate="${snapshot.gate}")`,
    checklist,
    "",
    "## Output JSON Schema",
    '{"summary":"concise 1-2 sentence summary (empty string if all PASS)","verdicts":[{"checkId":"<id from Active Checks>","status":"PASS|WARN|FAIL|UNVERIFIED_RISK","urgency":0,"evidence":"<primary path:line, commit SHA, or command/log excerpt; required for FAIL>","recommendation":"<concise action for coordinator>","verificationStep":"<smallest verification step when UNVERIFIED_RISK>"}]}',
    "Rules for output:",
    "- Only emit checkIds from Active Checks above.",
    "- EVERY WARN and FAIL MUST cite concrete primary evidence (`path:line`, commit SHA, unified diff hunk, or exact command/log excerpt); any WARN/FAIL lacking primary evidence is auto-discarded in code.",
    "- If there are no issues, return PASS verdicts (or empty verdicts) with empty summary.",
    "- Never instruct steering workers directly; recommendations are for the room coordinator/Human only.",
    "",
    "## Read-Only Snapshot",
    `gate: ${snapshot.gate}`,
    `roomId: ${snapshot.roomId}`,
    `agentId: ${snapshot.agentId}`,
    `role: ${snapshot.role}`,
    `turnId: ${snapshot.turnId ?? "none"}`,
    `headSha: ${snapshot.headSha ?? "none"}`,
    "",
    "### Layer 1 Deterministic Signals",
    signalsSection,
    "",
    "### Brief / Assignment",
    truncateBounded(snapshot.brief, MAX_BRIEF_CHARS) || "(empty)",
  ];

  if (snapshot.handbackReason) {
    sections.push("", "### Handback Reason", truncateBounded(snapshot.handbackReason, MAX_HANDBACK_CHARS));
  }

  sections.push(
    "",
    "### Recent Timeline Digest",
    truncateBounded(snapshot.recentTimeline, MAX_TIMELINE_CHARS) || "(empty)",
  );

  if (snapshot.gitDiff) {
    sections.push("", "### Git Diff (Read-Only)", truncateBounded(snapshot.gitDiff, MAX_DIFF_CHARS));
  }

  return sections.join("\n");
}

async function isExecutable(filePath: string): Promise<boolean> {
  if (!filePath.startsWith("/")) return false;
  return access(filePath, constants.X_OK).then(
    () => true,
    () => false,
  );
}

async function findVerifiedProfile(
  manifest: RadarJudgeManifest | null | undefined,
  harness: string,
): Promise<RadarJudgeProfile | null> {
  if (!manifest?.profiles) return null;
  for (const role of PROFILE_ROLE_PREFERENCE) {
    const candidate = manifest.profiles[`${harness}-${role}`];
    if (!candidate) continue;
    if (!(await isExecutable(candidate.executable))) continue;
    const valid = await verifyProfile(candidate).then(
      () => true,
      () => false,
    );
    if (valid) return candidate;
  }
  return null;
}

/**
 * Resolve the stateless 1-shot LLM judge route from Alliance's configured `routing.json` and isolated profiles.
 * Checks tier `"radar"` first, then `"mechanical"`, then `"review-correctness"`, then `config.economical`.
 * Returns `null` cleanly when no verified isolated harness profile is available (e.g. offline/unconfigured/unit tests).
 */
export async function resolveRadarJudgeRoute(
  home: string,
  root: string,
  manifest: RadarJudgeManifest | null | undefined,
): Promise<ResolvedRadarRoute | null> {
  if (!manifest || Object.keys(manifest.profiles ?? {}).length === 0) return null;
  const routing = await readRoutingConfig(home, root).catch(() => null);
  if (!routing) return null;

  const preferredTiers = ["radar", "mechanical", "review-correctness"];
  for (const tierId of preferredTiers) {
    const tier = routing.config.tiers.find((entry) => entry.id === tierId);
    if (!tier) continue;
    for (const candidate of tier.candidates) {
      if (!SUPPORTED_CLI_HARNESSES.has(candidate.harness)) continue;
      const profile = await findVerifiedProfile(manifest, candidate.harness);
      if (!profile) continue;
      return {
        harness: candidate.harness as "claude" | "codex" | "pi",
        model: candidate.model,
        effort: candidate.effort,
        tierId,
        profile,
      };
    }
  }

  const economical = routing.config.economical;
  if (economical) {
    for (const harness of ["claude", "codex", "pi"] as const) {
      const models = economical[harness];
      if (!models?.length) continue;
      const profile = await findVerifiedProfile(manifest, harness);
      if (!profile) continue;
      return {
        harness,
        model: models[0],
        tierId: "economical",
        profile,
      };
    }
  }

  return null;
}

function pickStrongEffort(
  configuredEffort: ObserverSystem2EffortName,
  candidateEffort?: string,
  model?: string,
): ObserverSystem2EffortName {
  const embedded = /-(high|xhigh|max)$/i.exec(model ?? "")?.[1]?.toLowerCase();
  const candidates = [configuredEffort, candidateEffort?.toLowerCase(), embedded].filter(
    (v): v is ObserverSystem2EffortName => v === "high" || v === "xhigh" || v === "max",
  );
  let best: ObserverSystem2EffortName = configuredEffort;
  for (const c of candidates) {
    if ((EFFORT_RANK[c] ?? 0) > (EFFORT_RANK[best] ?? 0)) best = c;
  }
  return best;
}

/**
 * Resolve System 2 Strong Reasoning Verifier route (Opus / Neon / strong tier at `high`+ effort).
 * Priority:
 * 1. Explicit Human-pinned strong provider+model (if non-weak, allowed, and profile verified).
 * 2. Strong routing tiers: `observer-verify` -> `review-architecture` -> `orchestrate`
 *    (pass 1 prefers strong models like `claude-opus-*` / `gemini-4-neon*`; pass 2 allows any non-weak model
 *    in those strong tiers).
 * NEVER falls back to `radar`, `mechanical`, or `economical` weak/fast tiers.
 */
export async function resolveSystem2VerifierRoute(
  home: string,
  root: string,
  manifest: RadarJudgeManifest | null | undefined,
  system2Config: ObserverSystem2ConfigRecord,
): Promise<ResolvedRadarRoute | null> {
  if (!manifest || Object.keys(manifest.profiles ?? {}).length === 0) return null;
  const floorEffort = pickStrongEffort(system2Config.effort);

  if (system2Config.provider && system2Config.model) {
    const provider = system2Config.provider.trim();
    const model = system2Config.model.trim();
    if (
      SUPPORTED_SYSTEM2_HARNESSES.has(provider) &&
      allowedModel(provider, model) &&
      !isWeakObserverModel(model)
    ) {
      const profile = await findVerifiedProfile(manifest, provider);
      if (profile) {
        return {
          harness: provider as RadarCliHarness,
          model,
          effort: pickStrongEffort(floorEffort, undefined, model),
          tierId: "pinned",
          profile,
        };
      }
    }
    return null;
  }

  const routing = await readRoutingConfig(home, root).catch(() => null);
  if (!routing) return null;

  const tryTierPass = async (requireStrongMatch: boolean): Promise<ResolvedRadarRoute | null> => {
    for (const tierId of SYSTEM2_STRONG_TIERS) {
      const tier = routing.config.tiers.find((entry) => entry.id === tierId);
      if (!tier) continue;
      for (const candidate of tier.candidates) {
        if (!SUPPORTED_SYSTEM2_HARNESSES.has(candidate.harness)) continue;
        if (!allowedModel(candidate.harness, candidate.model)) continue;
        if (isWeakObserverModel(candidate.model)) continue;
        if (requireStrongMatch && !isStrongObserverModel(candidate.harness, candidate.model)) continue;
        const profile = await findVerifiedProfile(manifest, candidate.harness);
        if (!profile) continue;
        return {
          harness: candidate.harness as RadarCliHarness,
          model: candidate.model,
          effort: pickStrongEffort(floorEffort, candidate.effort, candidate.model),
          tierId,
          profile,
        };
      }
    }
    return null;
  };

  return (await tryTierPass(true)) ?? (await tryTierPass(false));
}

/** Resolve display metadata for the active System 2 strong model (for UI & `observer status`). */
export async function resolveSystem2DisplayRoute(
  home: string,
  root: string,
  manifest: RadarJudgeManifest | null | undefined,
  system2Config: ObserverSystem2ConfigRecord,
): Promise<ObserverResolvedSystem2Record | null> {
  const verified = await resolveSystem2VerifierRoute(home, root, manifest, system2Config).catch(() => null);
  if (verified) {
    return {
      harness: verified.harness,
      model: verified.model,
      effort: verified.effort ?? system2Config.effort,
      tierId: verified.tierId,
    };
  }
  const floorEffort = pickStrongEffort(system2Config.effort);
  if (
    system2Config.provider &&
    system2Config.model &&
    SUPPORTED_SYSTEM2_HARNESSES.has(system2Config.provider) &&
    allowedModel(system2Config.provider, system2Config.model) &&
    !isWeakObserverModel(system2Config.model)
  ) {
    return {
      harness: system2Config.provider,
      model: system2Config.model,
      effort: pickStrongEffort(floorEffort, undefined, system2Config.model),
      tierId: "pinned",
    };
  }
  const routing = await readRoutingConfig(home, root).catch(() => null);
  if (!routing) return null;
  for (const tierId of SYSTEM2_STRONG_TIERS) {
    const tier = routing.config.tiers.find((entry) => entry.id === tierId);
    if (!tier) continue;
    for (const candidate of tier.candidates) {
      if (!SUPPORTED_SYSTEM2_HARNESSES.has(candidate.harness)) continue;
      if (!allowedModel(candidate.harness, candidate.model)) continue;
      if (isWeakObserverModel(candidate.model)) continue;
      if (!isStrongObserverModel(candidate.harness, candidate.model)) continue;
      return {
        harness: candidate.harness,
        model: candidate.model,
        effort: pickStrongEffort(floorEffort, candidate.effort, candidate.model),
        tierId,
      };
    }
  }
  return null;
}

export function buildCliCommand(route: ResolvedRadarRoute): { executable: string; args: string[] } {
  if (route.harness === "claude") {
    return {
      executable: route.profile.executable,
      args: [
        "-p",
        "--output-format",
        "json",
        "--model",
        route.model,
        "--max-turns",
        "1",
        "--tools",
        "",
        ...(route.effort ? ["--effort", route.effort] : []),
      ],
    };
  }
  if (route.harness === "agy") {
    const hasEmbeddedEffort = /-(low|medium|high|xhigh|max)$/i.test(route.model);
    const agyArgs = [
      "-p",
      "--output-format",
      "json",
      "--mode",
      "plan",
      "--sandbox",
      "--disable-slash-commands",
      "--model",
      route.model,
      ...(route.effort && !hasEmbeddedEffort ? ["--effort", route.effort] : []),
    ];
    return agyCommand(route.profile.executable, agyArgs);
  }
  if (route.harness === "codex") {
    return {
      executable: route.profile.executable,
      args: [
        "exec",
        "--sandbox",
        "read-only",
        "--model",
        route.model,
        ...(route.effort ? ["-c", `model_reasoning_effort=${JSON.stringify(route.effort)}`] : []),
        "-",
      ],
    };
  }
  return {
    executable: route.profile.executable,
    args: [
      "--no-session",
      "--print",
      "--no-tools",
      "--no-extensions",
      "--no-mcp",
      "--no-skills",
      "--no-context-files",
      "--model",
      route.model,
      ...(route.effort ? ["--thinking", route.effort] : []),
    ],
  };
}

/**
 * Execute a bounded, stateless, isolated 1-shot CLI judge subprocess.
 * Uses only the verified Alliance profile's isolated HOME/XDG environment — never touches daily profiles
 * or shared Codex refresh tokens, and never auto-spawns a Paseo Supervisor session.
 */
export async function invokeHeadlessCliJudge(input: {
  home: string;
  route: ResolvedRadarRoute;
  prompt: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<{ rawText: string; model: string }> {
  const timeoutMs = input.timeoutMs ?? RADAR_JUDGE_TIMEOUT_MS;
  const { executable, args } = buildCliCommand(input.route);
  const env = profileEnvironment(
    input.route.profile,
    input.home,
    process.env,
    {},
    input.route.profile.osHome,
  );

  return new Promise<{ rawText: string; model: string }>((resolvePromise, rejectPromise) => {
    const child = spawn(executable, args, {
      cwd: input.route.profile.osHome,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    let settled = false;

    const finish = (err?: Error, value?: { rawText: string; model: string }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      input.signal?.removeEventListener("abort", onAbort);
      if (err) rejectPromise(err);
      else if (value) resolvePromise(value);
    };

    const onAbort = () => {
      child.kill("SIGKILL");
      finish(new Error("Radar judge aborted"));
    };

    if (input.signal?.aborted) {
      onAbort();
      return;
    }
    input.signal?.addEventListener("abort", onAbort, { once: true });

    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish(new Error(`Radar judge timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    timer.unref?.();

    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdout.length < MAX_STDOUT_BYTES) {
        stdout += chunk.toString("utf8").slice(0, MAX_STDOUT_BYTES - stdout.length);
      }
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderr.length < 8_192) {
        stderr += chunk.toString("utf8").slice(0, 8_192 - stderr.length);
      }
    });

    child.on("error", (err) => finish(err));
    child.on("close", (code) => {
      if (code !== 0) {
        finish(
          new Error(
            `Radar judge CLI (${input.route.harness}) exited with code ${code ?? "null"}: ${redact(stderr.trim()).slice(0, 200)}`,
          ),
        );
        return;
      }
      finish(undefined, { rawText: stdout.trim(), model: `${input.route.harness}/${input.route.model}` });
    });

    child.stdin?.end(input.prompt);
  });
}

function extractJsonCandidates(rawText: string): string[] {
  const trimmed = rawText.trim();
  if (!trimmed) return [];
  const candidates: string[] = [trimmed];

  // Unwrap Claude / AGY CLI `--output-format json` envelope `{ result | response | text | content: "..." }`
  try {
    const outer = JSON.parse(trimmed) as Record<string, unknown>;
    if (outer && typeof outer === "object") {
      for (const field of ["result", "response", "text", "content"] as const) {
        if (typeof outer[field] === "string" && outer[field].trim()) {
          candidates.unshift(outer[field].trim());
        }
      }
    }
  } catch {
    /* Not a direct JSON envelope; fall through to fenced/brace extraction. */
  }

  for (const text of [...candidates]) {
    const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
    if (fence?.[1]?.trim()) candidates.push(fence[1].trim());
    const start = text.indexOf("{");
    const end = text.lastIndexOf("}");
    if (start >= 0 && end > start) {
      candidates.push(text.slice(start, end + 1));
    }
  }

  return [...new Set(candidates)];
}

/**
 * Parse, validate, redact, and invariant-enforce the raw 1-shot LLM judge JSON response.
 * Throws if no valid RadarJudgeRawOutput JSON object can be parsed.
 */
export function parseRadarJudgeOutput(
  rawText: string,
  allowedRules: readonly RadarRuleDefinitionRecord[],
  options: { source?: "layer2" | "system2"; secret?: string | null } = {},
): {
  summary: string;
  verdicts: RadarCheckVerdictRecord[];
  discardedCount: number;
  discardedCheckIds: string[];
} {
  const allowedById = new Map(allowedRules.map((rule) => [rule.id, rule]));
  let parsedOutput: ReturnType<typeof RadarJudgeRawOutput.safeParse> | null = null;

  for (const candidate of extractJsonCandidates(rawText)) {
    try {
      const json: unknown = JSON.parse(candidate);
      const result = RadarJudgeRawOutput.safeParse(json);
      if (result.success) {
        parsedOutput = result;
        break;
      }
    } catch {
      /* Try next candidate. */
    }
  }

  if (!parsedOutput?.success) {
    throw new Error("Radar judge returned invalid or non-schema JSON");
  }

  const scrub = (text: string) => redactObserverSecret(text, options.secret);
  const verdictSource = options.source ?? "layer2";
  const deduped = new Map<string, RadarCheckVerdictRecord>();
  const discardedCheckIds: string[] = [];
  let discardedCount = 0;
  for (const item of parsedOutput.data.verdicts) {
    const rule = allowedById.get(normalizeRadarRuleId(item.checkId));
    if (!rule) continue;
    const verdict = enforceEvidenceBoundVerdict({
      checkId: rule.id,
      suite: rule.suite,
      status: item.status,
      urgency: item.urgency,
      evidence: scrub(item.evidence.trim()),
      recommendation: scrub(item.recommendation.trim()),
      source: verdictSource,
      ...(item.verificationStep?.trim() ? { verificationStep: scrub(item.verificationStep.trim()) } : {}),
    });
    if (verdict === null) {
      discardedCount += 1;
      discardedCheckIds.push(rule.id);
      continue;
    }
    deduped.set(rule.id, verdict);
  }

  return {
    summary: scrub(parsedOutput.data.summary.trim()),
    verdicts: [...deduped.values()],
    discardedCount,
    discardedCheckIds,
  };
}

/**
 * Build a targeted System 2 Strong Reasoning Verifier prompt receiving ONLY System-1-flagged checks,
 * their calibrated probabilities, Layer-0 numeric facts, and the primary read-only snapshot.
 */
export function buildSystem2VerifierPrompt(input: {
  snapshot: RadarSnapshotRecord;
  flaggedChecks: readonly DecisionCheckEvaluation[];
  rules: readonly RadarRuleDefinitionRecord[];
  layer0Facts: Layer0NumericFacts;
  urgencyScore: number | null;
  secret?: string | null;
}): string {
  const scrub = (text: string | null | undefined, max: number) => {
    const cleaned = redactObserverSecret((text ?? "").trim(), input.secret);
    if (cleaned.length <= max) return cleaned;
    return `${cleaned.slice(0, max)}\n...[truncated ${cleaned.length - max} chars]`;
  };

  const flaggedSection = input.flaggedChecks
    .map((chk) => {
      const extra =
        chk.kind === "choice" && chk.selectedOption
          ? ` selected=${chk.selectedOption}`
          : chk.kind === "score" && chk.score !== null
            ? ` score=${chk.score}`
            : "";
      return `- ${chk.checkId} (${chk.kind}) p=${chk.probability.toFixed(3)}${extra}`;
    })
    .join("\n");

  const checklist = input.rules
    .map(
      (rule) =>
        `- ${rule.id} [#${rule.number} ${rule.suite}:${rule.gate}${rule.tags ? ` | ${rule.tags}` : ""}]: ${rule.description}`,
    )
    .join("\n");

  const invariants = RADAR_INVARIANTS.map((inv, idx) => `${idx + 1}. ${inv.id}: ${inv.description}`).join(
    "\n",
  );

  const factsSummary = [
    `consecutiveFailures=${input.layer0Facts.consecutiveFailures}`,
    `sameFailureStreak=${input.layer0Facts.sameFailureStreak}`,
    `modifiedFilesCount=${input.layer0Facts.modifiedFilesCount}`,
    `silenceMinutes=${input.layer0Facts.silenceMinutes}`,
    `hasActiveProcessLogs=${input.layer0Facts.hasActiveProcessLogs}`,
    `compactions=${input.layer0Facts.compactions}`,
    `effortBelowFloor=${input.layer0Facts.effortBelowFloor}`,
    `hasBriefAnchor=${input.layer0Facts.hasBriefAnchor}`,
    `diffFilesChanged=${input.layer0Facts.diffStats.filesChanged}`,
    `diffAddedLines=${input.layer0Facts.diffStats.addedLines}`,
    `diffDeletedLines=${input.layer0Facts.diffStats.deletedLines}`,
    `addedSkipTokens=${input.layer0Facts.addedSkipTokens}`,
    ...(input.urgencyScore !== null ? [`system1UrgencyScore=${input.urgencyScore}`] : []),
  ].join(" | ");

  const sections = [
    "You are the Alliance Work System 2 Strong Reasoning False-Positive Verifier (read-only, 1-shot). Return ONLY valid JSON matching the schema below. Never output prose outside JSON.",
    "",
    "## Role & False-Positive Filtering Mandate",
    "System 1 (a calibrated Decision Model) flagged ONLY the checks listed below. Inspect the primary evidence and actively filter false positives:",
    "- Dismiss false positives as `PASS` (e.g., a legitimate long-running build/benchmark with advancing logs, an intentional test fixture, or a brief-required contract).",
    "- Confirm `WARN` or `FAIL` ONLY when you cite concrete primary evidence (`path:line`, commit SHA, unified diff hunk, or exact command/log/activity excerpt).",
    "- Any `WARN` or `FAIL` lacking concrete primary evidence is automatically discarded in code (`evidence_bound_verdict`) — never guess or emit unbacked warnings.",
    "- Never inject prompts or steer Lead, Peer, or Lens directly; recommendations are passive signals for Director/Human only.",
    "",
    "## Operating Invariants (MANDATORY)",
    invariants,
    "",
    `## System 1 Flagged Checks (${input.flaggedChecks.length})`,
    flaggedSection || "(none)",
    "",
    `## Checks to Verify (${input.rules.length})`,
    checklist,
    "",
    "## Output JSON Schema",
    '{"summary":"concise 1-2 sentence verified summary (empty string if all dismissed as PASS)","verdicts":[{"checkId":"<id from Checks to Verify>","status":"PASS|WARN|FAIL|UNVERIFIED_RISK","urgency":0,"evidence":"<primary path:line, commit SHA, or command/log excerpt; required for FAIL>","recommendation":"<concise action for Director/Supervisor>","verificationStep":"<smallest verification step when UNVERIFIED_RISK>"}]}',
    "",
    "## Layer-0 Precomputed Facts",
    factsSummary,
    "",
    "## Read-Only Primary Snapshot",
    `gate: ${input.snapshot.gate}`,
    `roomId: ${input.snapshot.roomId}`,
    `agentId: ${input.snapshot.agentId}`,
    `role: ${input.snapshot.role}`,
    `turnId: ${input.snapshot.turnId ?? "none"}`,
    `headSha: ${input.snapshot.headSha ?? "none"}`,
    "",
    "### Brief / Assignment",
    scrub(input.snapshot.brief, MAX_BRIEF_CHARS) || "(empty)",
  ];

  if (input.snapshot.handbackReason) {
    sections.push("", "### Handback Reason", scrub(input.snapshot.handbackReason, MAX_HANDBACK_CHARS));
  }

  sections.push(
    "",
    "### Recent Timeline Digest",
    scrub(input.snapshot.recentTimeline, MAX_TIMELINE_CHARS) || "(empty)",
  );

  if (input.snapshot.gitDiff) {
    sections.push(
      "",
      "### Git Diff / Source Chunk (Read-Only)",
      scrub(input.snapshot.gitDiff, MAX_DIFF_CHARS),
    );
  }

  return sections.join("\n");
}

/**
 * Execute System 2 Strong Reasoning Verifier ONLY on System-1-flagged checks.
 * Enforces strong-tier model selection (Opus / Neon, never weak/fast models) and `evidence_bound_verdict`.
 */
export async function runSystem2Verifier(input: {
  home: string;
  root: string;
  manifest?: RadarJudgeManifest | null;
  snapshot: RadarSnapshotRecord;
  allRules: readonly RadarRuleDefinitionRecord[];
  flaggedChecks: readonly DecisionCheckEvaluation[];
  warnChecks?: readonly DecisionCheckEvaluation[];
  urgencyScore: number | null;
  layer0Facts: Layer0NumericFacts;
  system2Config: ObserverSystem2ConfigRecord;
  runner?: System2VerifierRunner | null;
  timeoutMs?: number;
  signal?: AbortSignal;
  secret?: string | null;
}): Promise<System2VerifierOutcome> {
  const flaggedIds = new Set(input.flaggedChecks.map((c) => c.checkId));
  // If only `intervene_urgency` triggered escalation, include warn checks so System 2 can verify concrete issues too.
  if (flaggedIds.size === 1 && flaggedIds.has("intervene_urgency")) {
    for (const warn of input.warnChecks ?? []) {
      flaggedIds.add(warn.checkId);
    }
  }
  const targetRules = input.allRules.filter((rule) => flaggedIds.has(rule.id));
  if (targetRules.length === 0) {
    return {
      invoked: false,
      mode: "system1-system2",
      model: null,
      effort: null,
      summary: "",
      verdicts: [],
      discardedCount: 0,
      confirmedFails: 0,
      dismissedFalsePositives: [],
      error: null,
    };
  }

  const prompt = buildSystem2VerifierPrompt({
    snapshot: input.snapshot,
    flaggedChecks: input.flaggedChecks,
    rules: targetRules,
    layer0Facts: input.layer0Facts,
    urgencyScore: input.urgencyScore,
    secret: input.secret,
  });

  const route = await resolveSystem2VerifierRoute(
    input.home,
    input.root,
    input.manifest,
    input.system2Config,
  ).catch(() => null);

  const finalize = (rawText: string, model: string, effort: string | null): System2VerifierOutcome => {
    const parsed = parseRadarJudgeOutput(rawText, targetRules, {
      source: "system2",
      secret: input.secret,
    });
    const verdictById = new Map(parsed.verdicts.map((v) => [v.checkId, v]));
    const discardedSet = new Set(parsed.discardedCheckIds);
    const dismissedFalsePositives: string[] = [];
    for (const chk of input.flaggedChecks) {
      const normalizedId = normalizeRadarRuleId(chk.checkId);
      if (discardedSet.has(normalizedId)) continue;
      const v = verdictById.get(normalizedId);
      if (!v || v.status === "PASS") {
        dismissedFalsePositives.push(normalizedId);
      }
    }
    const confirmedFails = parsed.verdicts.filter((v) => v.status === "FAIL").length;
    return {
      invoked: true,
      mode: "system1-system2",
      model,
      effort,
      summary: parsed.summary,
      verdicts: parsed.verdicts,
      discardedCount: parsed.discardedCount,
      confirmedFails,
      dismissedFalsePositives,
      error: null,
    };
  };

  if (input.runner) {
    try {
      const response = await input.runner({
        prompt,
        snapshot: input.snapshot,
        flaggedChecks: input.flaggedChecks,
        rules: targetRules,
        route,
        system2Config: input.system2Config,
        signal: input.signal,
      });
      const modelName =
        response.model ?? (route ? `${route.harness}/${route.model}` : "system2-strong-verifier");
      const effortName = response.effort ?? route?.effort ?? input.system2Config.effort;
      return finalize(response.rawText, modelName, effortName);
    } catch (error) {
      return {
        invoked: true,
        mode: "degraded",
        model: route ? `${route.harness}/${route.model}` : null,
        effort: route?.effort ?? input.system2Config.effort,
        summary: "",
        verdicts: [],
        discardedCount: 0,
        confirmedFails: 0,
        dismissedFalsePositives: [],
        error: redactObserverSecret(error instanceof Error ? error.message : String(error), input.secret),
      };
    }
  }

  if (process.env.ALLIANCE_RADAR_JUDGE === "off") {
    return {
      invoked: false,
      mode: "degraded",
      model: null,
      effort: null,
      summary: "",
      verdicts: [],
      discardedCount: 0,
      confirmedFails: 0,
      dismissedFalsePositives: [],
      error: "System 2 verifier disabled via ALLIANCE_RADAR_JUDGE=off.",
    };
  }

  if (!route) {
    return {
      invoked: false,
      mode: "degraded",
      model: null,
      effort: input.system2Config.effort,
      summary: "",
      verdicts: [],
      discardedCount: 0,
      confirmedFails: 0,
      dismissedFalsePositives: [],
      error:
        "No verified strong-tier System 2 profile (Opus/Neon/strong tier) is available; refused downgrade to weak models.",
    };
  }

  try {
    const response = await invokeHeadlessCliJudge({
      home: input.home,
      route,
      prompt,
      timeoutMs: input.timeoutMs ?? 60_000,
      signal: input.signal,
    });
    return finalize(response.rawText, response.model, route.effort ?? input.system2Config.effort);
  } catch (error) {
    return {
      invoked: true,
      mode: "degraded",
      model: `${route.harness}/${route.model}`,
      effort: route.effort ?? input.system2Config.effort,
      summary: "",
      verdicts: [],
      discardedCount: 0,
      confirmedFails: 0,
      dismissedFalsePositives: [],
      error: redactObserverSecret(error instanceof Error ? error.message : String(error), input.secret),
    };
  }
}

/**
 * Execute Layer 2 Stateless 1-Shot Radar Judge.
 * Degrades cleanly to `layer1-only` (when offline/unconfigured/disabled) or `degraded` (when runner fails),
 * never throwing into daemon lifecycle hooks.
 */
export async function runRadarJudge(input: {
  home: string;
  root: string;
  manifest?: RadarJudgeManifest | null;
  snapshot: RadarSnapshotRecord;
  rules: readonly RadarRuleDefinitionRecord[];
  runner?: RadarJudgeRunner | null;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<RadarJudgeOutcome> {
  if (input.rules.length === 0) {
    return { mode: "layer1-only", model: null, summary: "", verdicts: [], discardedCount: 0, error: null };
  }

  const prompt = buildRadarJudgePrompt(input.snapshot, input.rules);

  if (input.runner) {
    try {
      const route = await resolveRadarJudgeRoute(input.home, input.root, input.manifest).catch(() => null);
      const response = await input.runner({
        prompt,
        snapshot: input.snapshot,
        rules: input.rules,
        route,
        signal: input.signal,
      });
      const parsed = parseRadarJudgeOutput(response.rawText, input.rules);
      return {
        mode: "llm",
        model: response.model ?? (route ? `${route.harness}/${route.model}` : "custom-judge"),
        summary: parsed.summary,
        verdicts: parsed.verdicts,
        discardedCount: parsed.discardedCount,
        error: null,
      };
    } catch (error) {
      return {
        mode: "degraded",
        model: null,
        summary: "",
        verdicts: [],
        discardedCount: 0,
        error: redact(error instanceof Error ? error.message : String(error)),
      };
    }
  }

  if (process.env.ALLIANCE_RADAR_JUDGE === "off") {
    return { mode: "layer1-only", model: null, summary: "", verdicts: [], discardedCount: 0, error: null };
  }

  const route = await resolveRadarJudgeRoute(input.home, input.root, input.manifest).catch(() => null);
  if (!route) {
    return { mode: "layer1-only", model: null, summary: "", verdicts: [], discardedCount: 0, error: null };
  }

  try {
    const response = await invokeHeadlessCliJudge({
      home: input.home,
      route,
      prompt,
      timeoutMs: input.timeoutMs,
      signal: input.signal,
    });
    const parsed = parseRadarJudgeOutput(response.rawText, input.rules);
    return {
      mode: "llm",
      model: response.model,
      summary: parsed.summary,
      verdicts: parsed.verdicts,
      discardedCount: parsed.discardedCount,
      error: null,
    };
  } catch (error) {
    return {
      mode: "degraded",
      model: `${route.harness}/${route.model}`,
      summary: "",
      verdicts: [],
      discardedCount: 0,
      error: redact(error instanceof Error ? error.message : String(error)),
    };
  }
}
