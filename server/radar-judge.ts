import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { access } from "node:fs/promises";
import {
  type RadarCheckVerdictRecord,
  RadarJudgeRawOutput,
  type RadarRuleDefinitionRecord,
  type RadarSnapshotRecord,
} from "../shared/radar-contracts";
import { profileEnvironment } from "./profile-environment.mjs";
import { verifyProfile } from "./profile-integrity.mjs";
import { enforceEvidenceBoundVerdict, RADAR_INVARIANTS } from "./radar-rules";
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

export interface ResolvedRadarRoute {
  harness: "claude" | "codex" | "pi";
  model: string;
  effort?: string;
  tierId: string;
  profile: RadarJudgeProfile;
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
  error: string | null;
}

const SUPPORTED_CLI_HARNESSES = new Set(["claude", "codex", "pi"]);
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
    "- Every FAIL MUST include concrete primary evidence (`path:line`, commit SHA, or command/log/activity excerpt); otherwise use `UNVERIFIED_RISK` with a minimal `verificationStep`.",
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

export function buildCliCommand(route: ResolvedRadarRoute): { executable: string; args: string[] } {
  if (route.harness === "claude") {
    return {
      executable: route.profile.executable,
      args: ["-p", "--output-format", "json", "--model", route.model, "--max-turns", "1", "--tools", ""],
    };
  }
  if (route.harness === "codex") {
    return {
      executable: route.profile.executable,
      args: ["exec", "--sandbox", "read-only", "--model", route.model, "-"],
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

  // Unwrap Claude CLI `--output-format json` envelope `{ result: "..." }`
  try {
    const outer = JSON.parse(trimmed) as { result?: unknown };
    if (outer && typeof outer === "object" && typeof outer.result === "string") {
      candidates.unshift(outer.result.trim());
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
): { summary: string; verdicts: RadarCheckVerdictRecord[] } {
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

  const deduped = new Map<string, RadarCheckVerdictRecord>();
  for (const item of parsedOutput.data.verdicts) {
    const rule = allowedById.get(item.checkId);
    if (!rule) continue;
    const verdict: RadarCheckVerdictRecord = enforceEvidenceBoundVerdict({
      checkId: rule.id,
      suite: rule.suite,
      status: item.status,
      urgency: item.urgency,
      evidence: redact(item.evidence.trim()),
      recommendation: redact(item.recommendation.trim()),
      source: "layer2",
      ...(item.verificationStep?.trim() ? { verificationStep: redact(item.verificationStep.trim()) } : {}),
    });
    deduped.set(rule.id, verdict);
  }

  return {
    summary: redact(parsedOutput.data.summary.trim()),
    verdicts: [...deduped.values()],
  };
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
    return { mode: "layer1-only", model: null, summary: "", verdicts: [], error: null };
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
        error: null,
      };
    } catch (error) {
      return {
        mode: "degraded",
        model: null,
        summary: "",
        verdicts: [],
        error: redact(error instanceof Error ? error.message : String(error)),
      };
    }
  }

  if (process.env.ALLIANCE_RADAR_JUDGE === "off") {
    return { mode: "layer1-only", model: null, summary: "", verdicts: [], error: null };
  }

  const route = await resolveRadarJudgeRoute(input.home, input.root, input.manifest).catch(() => null);
  if (!route) {
    return { mode: "layer1-only", model: null, summary: "", verdicts: [], error: null };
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
      error: null,
    };
  } catch (error) {
    return {
      mode: "degraded",
      model: `${route.harness}/${route.model}`,
      summary: "",
      verdicts: [],
      error: redact(error instanceof Error ? error.message : String(error)),
    };
  }
}
