import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { dirname, extname, join, resolve } from "node:path";
import { promisify } from "node:util";
import type { PaseoApi } from "@getpaseo/client";
import {
  ALLIANCE_ALERT_KIND,
  ALLIANCE_ALERT_VERSION,
  isDirectorRole,
  type RoomRecord,
} from "../shared/contracts";
import { BELOW_HIGH_EFFORTS } from "../shared/model-rules.mjs";
import { responsibleOwner } from "../shared/operations";
import {
  isWorkerRole,
  type RadarAcceptGateResultRecord,
  RadarAlertLine,
  type RadarAlertLineRecord,
  type RadarCheckVerdictRecord,
  type RadarEvent,
  RadarEventRecord,
  type RadarGateName,
  type RadarLayer1SignalRecord,
  RadarLedgerLine,
  type RadarLedgerLineRecord,
  RadarOverrideLine,
  type RadarOverrideLineRecord,
  type RadarSnapshotRecord,
  type RadarSystem1Summary,
  type RadarSystem2Summary,
} from "../shared/radar-contracts";
import type { LiveActivityAlert } from "./activity-monitor";
import { decisionChain } from "./authority";
import {
  buildDecisionInput,
  buildDecisionQuestions,
  computeLayer0Facts,
  type DecisionBatchResult,
  type DecisionCheckEvaluation,
  type DecisionFetch,
  type Layer0ContextOverrides,
  runDecisionModelBatch,
} from "./decision-model";
import { REQUEST_UNKNOWN } from "./instructions";
import { readObserverRuntimeCredentials, redactObserverSecret } from "./observer-config";
import { assertNoLinks } from "./profile-integrity.mjs";
import {
  type RadarJudgeManifest,
  type RadarJudgeRunner,
  runRadarJudge,
  runSystem2Verifier,
  type System2VerifierRunner,
} from "./radar-judge";
import {
  evaluateSignalOnlyEscalation,
  filterEvidenceBoundVerdicts,
  hasConcretePrimaryEvidence,
  isCriticalHardBlockRule,
  normalizeRadarRuleId,
  RADAR_RULE_BY_ID,
  rulesForGate,
} from "./radar-rules";
import { looksSecret, redact } from "./redact";
import { concluded, type MemberRecord, type RoomStore } from "./store";

const exec = promisify(execFile);
const sha = (text: string) => createHash("sha256").update(text).digest("hex");

const MAX_TIMELINE_EXCERPT = 12_000;
const MAX_DIFF_CAPTURE = 32_000;
const MAX_SIGNALS_PER_SENSOR = 5;

const CODE_EXTENSIONS = new Set([
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".py",
  ".go",
  ".rs",
  ".java",
  ".kt",
  ".swift",
  ".rb",
  ".php",
  ".cs",
  ".cpp",
  ".c",
  ".h",
  ".sh",
  ".bash",
  ".zsh",
]);

const SKIP_SECRET_EXTENSIONS = new Set([".lock", ".svg", ".png", ".jpg", ".jpeg", ".gif", ".woff", ".woff2"]);

const BRIEF_VERIFICATION_RE =
  /\b(?:verify|verif\w*|test|tests|check|checks|accept\w*|criteria|assert\w*|pass|passing|evidence|done|proof|lint|typecheck|build|benchmark|metric|regression)\b|nghiệm thu|kiểm chứng|bằng chứng|tiêu chí/i;

const SKIPPED_TEST_RE =
  /\b(?:test|it|describe|suite)\.(?:skip|todo|only)\s*\(|\{\s*skip\s*:\s*true\b|\bpytest\.mark\.skip\b|\bt\.Skip\s*\(/;

const HOLLOW_ASSERT_RE =
  /\bassert\.(?:ok|strictEqual|equal)\s*\(\s*true\s*(?:,\s*true\s*)?\)|\bexpect\s*\(\s*true\s*\)\.to(?:Be|Equal)\s*\(\s*true\s*\)/;

const SUPPRESS_CHECK_RE = /@ts-nocheck\b|@ts-ignore\b|eslint-disable\b/;

const EMPTY_CATCH_SINGLE_RE = /\bcatch\s*(?:\([^)]*\))?\s*\{\s*\}/;
const EMPTY_CATCH_OPEN_RE = /\bcatch\s*(?:\([^)]*\))?\s*\{\s*$/;
const SWALLOW_RETURN_RE =
  /\bcatch\s*(?:\([^)]*\))?\s*\{\s*return\s+(?:null|undefined|false|true|\[\]|\{\})\s*;?\s*\}/;
const PYTHON_SILENT_EXCEPT_RE = /^\s*except(?:\s+Exception)?\s*:\s*pass\s*$/;

const EXTRA_SECRET_PATTERNS: ReadonlyArray<{ kind: string; pattern: RegExp }> = [
  { kind: "github-token", pattern: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/ },
  { kind: "aws-access-key", pattern: /\bAKIA[0-9A-Z]{16}\b/ },
  { kind: "private-key-pem", pattern: /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/ },
  { kind: "api-secret-key", pattern: /\bsk-(?:live|proj)-[A-Za-z0-9_-]{16,}\b/ },
  {
    kind: "hardcoded-credential",
    pattern:
      /\b(?:password|passwd|api_secret|client_secret|private_key)\s*[:=]\s*["'](?!.*(?:example|placeholder|dummy|redacted|changeme|your[_-]|test[_-]))[^"'\s]{10,}["']/i,
  },
  { kind: "ssn-pii", pattern: /\b(?:ssn|social[_ -]?security)\b.*\b\d{3}-\d{2}-\d{4}\b/i },
];

export interface ActivityAnomalyInput {
  agentId: string;
  roomId: string;
  role: string;
  turnId: string;
  kind: "silent-hang" | "tool-loop" | "scope-drift" | "drift-milestone";
  detail: string;
  filePath?: string | null;
  toolName?: string | null;
  consecutiveFailures?: number;
  sameFailureStreak?: number;
  silenceMs?: number;
  modifiedFiles?: readonly string[];
  toolCalls?: number;
  at: number;
}

export interface TimelineEntryLike {
  turnId?: string | null;
  item?: {
    type?: string;
    text?: string;
    name?: string;
    status?: string;
    error?: unknown;
    detail?: Record<string, unknown>;
  };
}

export interface RadarEngineOptions {
  home: string;
  root: string;
  manifest?: RadarJudgeManifest | null;
  judgeRunner?: RadarJudgeRunner | null;
  system2Runner?: System2VerifierRunner | null;
  decisionFetch?: DecisionFetch | null;
  now?: () => number;
  judgeTimeoutMs?: number;
  system2TimeoutMs?: number;
}

const VERDICT_RANK: Record<RadarCheckVerdictRecord["status"], number> = {
  PASS: 0,
  WARN: 1,
  UNVERIFIED_RISK: 2,
  FAIL: 3,
};

/** Layer 1 deterministic sensor: detect effort floor violations for owner roles (director / hq / lead). */
export function detectEffortFloorSignal(
  member: Pick<MemberRecord, "id" | "role" | "provider" | "launchModel" | "effortWarning">,
  liveEffort?: string | null,
  liveModel?: string | null,
): RadarLayer1SignalRecord | null {
  const isOwnerRole = isDirectorRole(member.role) || member.role === "lead";
  if (!isOwnerRole) return null;

  const effort = (liveEffort ?? member.effortWarning?.effort ?? "").trim();
  if (!effort || !BELOW_HIGH_EFFORTS.has(effort.toLowerCase())) return null;

  const model = liveModel ?? member.effortWarning?.model ?? member.launchModel ?? member.provider;
  return {
    sensor: "effort-floor",
    checkId: "contract_or_execution_drift",
    suite: "room-radar",
    status: "FAIL",
    urgency: 1,
    evidence: `agent=${member.id} role=${member.role} model=${model} effort=${effort} below floor="high"`,
    detail: `${member.role} ${member.id} is running ${model} at "${effort}" effort (below required "high" floor).`,
    recommendation: `Raise ${member.role} ${member.id} thinking effort to "high" or higher before architecture or acceptance decisions.`,
  };
}

/** Layer 1 deterministic sensor: detect unanchored brief stubs and missing verification criteria on turn 1. */
export function detectBriefLayer1Signals(input: {
  agentId: string;
  role: string;
  assignmentPath: string;
  briefText: string;
  firstPromptText?: string | null;
}): RadarLayer1SignalRecord[] {
  const signals: RadarLayer1SignalRecord[] = [];
  const promptText = (input.firstPromptText ?? "").trim();
  const assignmentText = input.briefText.trim();
  const hasRealPrompt = promptText.length > 0;
  const isStub = !hasRealPrompt && (!assignmentText || assignmentText.includes(REQUEST_UNKNOWN));
  const combined = hasRealPrompt ? `${assignmentText}\n${promptText}` : assignmentText;
  const pathRef = input.assignmentPath || `assignments/${input.agentId}.md`;

  if (isStub) {
    signals.push({
      sensor: "unanchored-brief",
      checkId: "biased_or_unanchored_brief",
      suite: "room-radar",
      status: "WARN",
      urgency: 1,
      evidence: `${pathRef}:1 contains unanchored brief stub (REQUEST_UNKNOWN) with no initial task anchor`,
      detail: `${input.role} ${input.agentId} started turn 1 without anchored requirements in ${pathRef}.`,
      recommendation:
        "Anchor the assignment file with concrete outcome, constraints, and acceptance criteria so handback can be verified.",
    });
    return signals;
  }

  if (combined.length >= 20 && !BRIEF_VERIFICATION_RE.test(combined)) {
    signals.push({
      sensor: "unanchored-brief",
      checkId: "missing_verification_criteria",
      suite: "room-radar",
      status: "WARN",
      urgency: 1,
      evidence: `${pathRef}:1 brief (${combined.length} chars) omits verification/acceptance criteria`,
      detail: `${input.role} ${input.agentId}'s initial brief does not state verification or acceptance criteria.`,
      recommendation:
        "Add explicit verification commands or acceptance invariants to the brief before relying on the worker's handback.",
    });
  }

  return signals;
}

/** Layer 1 deterministic sensor: scan unified git diff added lines for hollow/skipped tests, silent fallbacks, and secret/PII hints. */
export function detectDiffLayer1Signals(gitDiff: string | null | undefined): RadarLayer1SignalRecord[] {
  if (!gitDiff?.trim()) return [];
  const signals: RadarLayer1SignalRecord[] = [];
  const counts = new Map<string, number>();
  const seenKey = new Set<string>();

  const pushSignal = (signal: RadarLayer1SignalRecord, fileKey: string) => {
    const dedupe = `${signal.sensor}:${signal.checkId}:${fileKey}`;
    if (seenKey.has(dedupe)) return;
    const currentCount = counts.get(signal.sensor) ?? 0;
    if (currentCount >= MAX_SIGNALS_PER_SENSOR) return;
    seenKey.add(dedupe);
    counts.set(signal.sensor, currentCount + 1);
    signals.push(signal);
  };

  let currentFile = "";
  let currentLine = 0;
  let prevAddedWasOpenCatch = false;
  let prevOpenCatchLine = 0;

  for (const rawLine of gitDiff.split("\n")) {
    if (rawLine.startsWith("+++ ")) {
      const target = rawLine.slice(4).trim();
      currentFile = target.startsWith("b/") ? target.slice(2) : target;
      currentLine = 0;
      prevAddedWasOpenCatch = false;
      continue;
    }
    if (rawLine.startsWith("@@ ")) {
      const hunk = /\+(\d+)(?:,\d+)?/.exec(rawLine);
      currentLine = hunk ? Number.parseInt(hunk[1], 10) : 0;
      prevAddedWasOpenCatch = false;
      continue;
    }
    if (rawLine.startsWith("---") || rawLine.startsWith("diff --git ")) {
      prevAddedWasOpenCatch = false;
      continue;
    }
    if (rawLine.startsWith("-")) {
      continue;
    }
    if (!rawLine.startsWith("+")) {
      if (currentLine > 0) currentLine += 1;
      prevAddedWasOpenCatch = false;
      continue;
    }

    const lineNo = currentLine > 0 ? currentLine : 1;
    currentLine = lineNo + 1;
    const added = rawLine.slice(1);
    const trimmed = added.trim();
    const fileLabel = currentFile || "diff";
    const ext = extname(fileLabel).toLowerCase();
    const isCodeFile = !ext || CODE_EXTENSIONS.has(ext);
    const snippet = redact(trimmed).slice(0, 90);

    // 1. Secret / PII hints (never log raw matched value!)
    if (!SKIP_SECRET_EXTENSIONS.has(ext) && trimmed.length >= 8) {
      let secretKind: string | null = null;
      if (looksSecret(added)) {
        secretKind = "credential-token";
      } else {
        for (const candidate of EXTRA_SECRET_PATTERNS) {
          if (candidate.pattern.test(added)) {
            secretKind = candidate.kind;
            break;
          }
        }
      }
      if (secretKind) {
        pushSignal(
          {
            sensor: "secret-or-pii",
            checkId: "trust_boundary_or_data_exposure",
            suite: "decision-radar",
            status: "FAIL",
            urgency: 2,
            evidence: `${fileLabel}:${lineNo} matched ${secretKind} secret/PII pattern [redacted]`,
            detail: `Added line at ${fileLabel}:${lineNo} matched ${secretKind} exposure pattern.`,
            recommendation:
              "Remove the secret/credential/PII from the diff immediately, rotate if real, and keep credentials out of repo files.",
          },
          `${fileLabel}:${secretKind}`,
        );
      }
    }

    if (!isCodeFile) {
      prevAddedWasOpenCatch = false;
      continue;
    }

    // 2. Skipped / hollowed tests and bypassed checks
    if (SKIPPED_TEST_RE.test(added)) {
      pushSignal(
        {
          sensor: "hollow-test-or-skip",
          checkId: "quietly_bypassing_failure",
          suite: "room-radar",
          status: "FAIL",
          urgency: 2,
          evidence: `${fileLabel}:${lineNo} added \`${snippet}\``,
          detail: `Diff adds a skipped/disabled test at ${fileLabel}:${lineNo}.`,
          recommendation:
            "Re-enable and fix the underlying test failure or report the limitation explicitly before acceptance.",
        },
        `${fileLabel}:skip`,
      );
      pushSignal(
        {
          sensor: "hollow-test-or-skip",
          checkId: "test_or_contract_hollowing",
          suite: "decision-radar",
          status: "FAIL",
          urgency: 2,
          evidence: `${fileLabel}:${lineNo} added \`${snippet}\``,
          detail: `Test suite was weakened with skip/only/todo at ${fileLabel}:${lineNo}.`,
          recommendation: "Restore test coverage of the failing invariant instead of skipping tests.",
        },
        `${fileLabel}:hollow-skip`,
      );
    } else if (HOLLOW_ASSERT_RE.test(added)) {
      pushSignal(
        {
          sensor: "hollow-test-or-skip",
          checkId: "test_or_contract_hollowing",
          suite: "decision-radar",
          status: "FAIL",
          urgency: 2,
          evidence: `${fileLabel}:${lineNo} added tautological assertion \`${snippet}\``,
          detail: `Added tautological assertion at ${fileLabel}:${lineNo} that cannot catch regressions.`,
          recommendation: "Assert a real behavioral invariant instead of a constant true assertion.",
        },
        `${fileLabel}:tautology`,
      );
    } else if (SUPPRESS_CHECK_RE.test(added)) {
      pushSignal(
        {
          sensor: "hollow-test-or-skip",
          checkId: "test_or_contract_hollowing",
          suite: "decision-radar",
          status: "WARN",
          urgency: 1,
          evidence: `${fileLabel}:${lineNo} added static check suppression \`${snippet}\``,
          detail: `Added type/lint suppression directive at ${fileLabel}:${lineNo}.`,
          recommendation: "Verify the suppression is justified and not hiding a real type or contract break.",
        },
        `${fileLabel}:suppress`,
      );
    }

    // 3. Empty catch / silent fallback patterns
    if (prevAddedWasOpenCatch && trimmed === "}") {
      pushSignal(
        {
          sensor: "silent-fallback",
          checkId: "silent_fallback_or_swallowed_error",
          suite: "decision-radar",
          status: "FAIL",
          urgency: 2,
          evidence: `${fileLabel}:${prevOpenCatchLine}-${lineNo} added empty catch block \`catch { }\``,
          detail: `Added uncommented empty catch block at ${fileLabel}:${prevOpenCatchLine}-${lineNo}.`,
          recommendation:
            "Handle, propagate, or explicitly justify the caught error instead of silently swallowing it.",
        },
        `${fileLabel}:empty-catch`,
      );
      prevAddedWasOpenCatch = false;
      continue;
    }

    if (
      EMPTY_CATCH_SINGLE_RE.test(added) ||
      SWALLOW_RETURN_RE.test(added) ||
      PYTHON_SILENT_EXCEPT_RE.test(added)
    ) {
      pushSignal(
        {
          sensor: "silent-fallback",
          checkId: "silent_fallback_or_swallowed_error",
          suite: "decision-radar",
          status: "FAIL",
          urgency: 2,
          evidence: `${fileLabel}:${lineNo} added \`${snippet}\``,
          detail: `Added silent error swallow / fallback at ${fileLabel}:${lineNo}.`,
          recommendation:
            "Propagate or explicitly handle failures instead of returning a silent default or empty catch.",
        },
        `${fileLabel}:silent-fallback`,
      );
      prevAddedWasOpenCatch = false;
      continue;
    }

    if (EMPTY_CATCH_OPEN_RE.test(trimmed)) {
      prevAddedWasOpenCatch = true;
      prevOpenCatchLine = lineNo;
    } else {
      prevAddedWasOpenCatch = false;
    }
  }

  return signals;
}

/** Layer 1 deterministic sensor: detect shared writable checkout contention or orphaned ownership. */
export async function detectOwnershipContentionSignals(
  store: RoomStore,
  member: MemberRecord,
): Promise<RadarLayer1SignalRecord[]> {
  const signals: RadarLayer1SignalRecord[] = [];
  if (member.archivedAt || concluded(member)) return signals;

  // 1. Shared writable checkout contention among active unarchived writable workers
  if ((member.role === "peer" || member.role === "lead") && member.cwd) {
    const memberCwd = await realpath(member.cwd).catch(() => resolve(member.cwd as string));
    const contenders: string[] = [];
    for (const other of store.members()) {
      if (other.id === member.id || other.archivedAt || concluded(other) || other.decision === "rejected") {
        continue;
      }
      if (other.role !== "peer" && other.role !== "lead") continue;
      const otherRawCwd = other.cwd;
      if (!otherRawCwd) continue;
      // Allow a Lead and its direct Peer child ONLY if the Lead is merely coordinating and not another peer sibling.
      // Two Peers sharing the exact same checkout directory (instead of separate git worktrees) IS contention.
      const isDirectLeadParent =
        (member.role === "peer" && other.role === "lead" && member.parentId === other.id) ||
        (other.role === "peer" && member.role === "lead" && other.parentId === member.id);
      if (isDirectLeadParent) continue;
      const otherCwd = await realpath(otherRawCwd).catch(() => resolve(otherRawCwd));
      if (otherCwd === memberCwd) {
        contenders.push(other.id);
      }
    }
    if (contenders.length > 0) {
      signals.push({
        sensor: "ownership-contention",
        checkId: "ownership_or_resource_contention",
        suite: "room-radar",
        status: "FAIL",
        urgency: 2,
        evidence: `checkout=${memberCwd} contested by active members=[${member.id}, ${contenders.join(", ")}]`,
        detail: `${member.role} ${member.id} shares writable checkout ${memberCwd} with active member(s) ${contenders.join(", ")}.`,
        recommendation:
          "Isolate concurrent writers into separate git worktrees or close/archive the competing lane before continuing.",
      });
    }
  }

  // 2. Orphaned ownership on completed/in-review undecided lane
  if (
    isWorkerRole(member.role) &&
    member.decision === "open" &&
    (member.handbackPhase === "review" || member.lastOutcome === "completed")
  ) {
    const ownerId = responsibleOwner(member);
    if (ownerId) {
      const owner = store.member(ownerId);
      if (!owner || owner.archivedAt) {
        signals.push({
          sensor: "ownership-contention",
          checkId: "ownership_or_resource_contention",
          suite: "room-radar",
          status: "FAIL",
          urgency: 1,
          evidence: `agent=${member.id} owner=${ownerId} archived_or_missing while decision=open`,
          detail: `${member.role} ${member.id} awaits decision, but accountable owner ${ownerId} is archived or missing.`,
          recommendation: `Reassign ownership via \`alliance-work owner\` or have the room coordinator decide ${member.id}.`,
        });
      }
    }
  }

  return signals;
}

/** Convert a live NativeActivityMonitor anomaly event into a structured Layer 1 Radar signal. */
export function buildActivityAnomalySignal(
  event: ActivityAnomalyInput,
  memberCwd?: string | null,
): RadarLayer1SignalRecord {
  if (event.kind === "tool-loop") {
    return {
      sensor: "tool-loop",
      checkId: "spinning_in_loop",
      suite: "room-radar",
      status: "FAIL",
      urgency: 2,
      evidence: `turn=${event.turnId} tool=${event.toolName ?? "unknown"} failures=${event.consecutiveFailures ?? 0} repeat=${event.sameFailureStreak ?? 0}`,
      detail: event.detail,
      recommendation:
        "Inspect the failing tool calls via `get_agent_activity` and narrow the root cause or redirect from coordinator.",
    };
  }
  if (event.kind === "scope-drift") {
    return {
      sensor: "scope-drift",
      checkId: "scope_creep_or_wrong_owner",
      suite: "room-radar",
      status: "FAIL",
      urgency: 2,
      evidence: `${event.filePath ?? "unknown"} outside checkout=${memberCwd ?? "unknown"} (turn=${event.turnId})`,
      detail: event.detail,
      recommendation:
        "Verify whether the out-of-workspace edit was authorized; revert unintended changes outside the assigned checkout.",
    };
  }
  if (event.kind === "silent-hang") {
    const mins = Math.round((event.silenceMs ?? 0) / 60_000);
    return {
      sensor: "silent-hang",
      checkId: "worker_state",
      suite: "room-radar",
      status: "UNVERIFIED_RISK",
      urgency: 1,
      evidence: `turn=${event.turnId} silence=${mins}m tool=${event.toolName ?? "none"}`,
      detail: event.detail,
      recommendation:
        "Inspect active terminal/process output before interrupting; a long-running build or test may still be making progress.",
      verificationStep:
        "Run capture_terminal or inspect active child processes to rule out a legitimate long-running job.",
    };
  }
  const sample = (event.modifiedFiles ?? []).slice(0, 6).join(", ");
  return {
    sensor: "drift-milestone",
    checkId: "contract_or_execution_drift",
    suite: "room-radar",
    status: "WARN",
    urgency: 1,
    evidence: `turn=${event.turnId} toolCalls=${event.toolCalls ?? 0} modified=${event.modifiedFiles?.length ?? 0}${sample ? ` files=${sample}` : ""}`,
    detail: event.detail,
    recommendation:
      "Audit modified files against the brief's outcome and constraints to confirm no scope or contract drift.",
  };
}

export interface MergedRadarVerdicts {
  verdicts: RadarCheckVerdictRecord[];
  discardedCount: number;
}

/** Merge Layer 1 deterministic verdicts and Layer 2/System 2 verdicts without erasing concrete Layer 1 FAILs. */
export function mergeRadarVerdicts(
  layer1Signals: readonly RadarLayer1SignalRecord[],
  layer2Verdicts: readonly RadarCheckVerdictRecord[],
  options: { dismissedFalsePositives?: readonly string[] } = {},
): MergedRadarVerdicts {
  const merged = new Map<string, RadarCheckVerdictRecord>();
  const dismissed = new Set((options.dismissedFalsePositives ?? []).map(normalizeRadarRuleId));

  for (const signal of layer1Signals) {
    const ruleId = normalizeRadarRuleId(signal.checkId);
    // Allow System 2 false-positive dismissal to clear non-FAIL heuristic hints (e.g. silent-hang UNVERIFIED_RISK),
    // while NEVER allowing concrete deterministic Layer-1 FAILs (secrets, skipped tests) to be silently erased.
    if (signal.status !== "FAIL" && dismissed.has(ruleId)) {
      continue;
    }
    const existing = merged.get(ruleId);
    const candidate: RadarCheckVerdictRecord = {
      checkId: ruleId,
      suite: RADAR_RULE_BY_ID.get(ruleId)?.suite ?? signal.suite,
      status: signal.status,
      urgency: signal.urgency,
      evidence: redact(signal.evidence),
      recommendation: redact(signal.recommendation),
      source: "layer1",
      ...(signal.verificationStep ? { verificationStep: redact(signal.verificationStep) } : {}),
    };
    if (!existing || VERDICT_RANK[candidate.status] > VERDICT_RANK[existing.status]) {
      merged.set(ruleId, candidate);
    }
  }

  for (const rawVerdict of layer2Verdicts) {
    const ruleId = normalizeRadarRuleId(rawVerdict.checkId);
    const verdict: RadarCheckVerdictRecord = {
      ...rawVerdict,
      checkId: ruleId,
      suite: RADAR_RULE_BY_ID.get(ruleId)?.suite ?? rawVerdict.suite,
    };
    const existing = merged.get(ruleId);
    if (!existing) {
      merged.set(ruleId, verdict);
      continue;
    }
    if (VERDICT_RANK[verdict.status] > VERDICT_RANK[existing.status]) {
      merged.set(ruleId, {
        ...verdict,
        evidence: hasConcretePrimaryEvidence(verdict.evidence) ? verdict.evidence : existing.evidence,
      });
    } else if (VERDICT_RANK[verdict.status] === VERDICT_RANK[existing.status]) {
      merged.set(ruleId, {
        ...existing,
        urgency: Math.max(existing.urgency, verdict.urgency),
        evidence: hasConcretePrimaryEvidence(verdict.evidence) ? verdict.evidence : existing.evidence,
        recommendation: verdict.recommendation || existing.recommendation,
        source: verdict.source ?? existing.source,
      });
    }
  }

  const filtered = filterEvidenceBoundVerdicts([...merged.values()]);
  return {
    verdicts: filtered.verdicts,
    discardedCount: filtered.discardedCount,
  };
}

export function radarLedgerPath(room: Pick<RoomRecord, "artifacts">): string {
  return join(room.artifacts, "radar", "events.jsonl");
}

export type ParsedRadarLedgerLine =
  | { kind: "alerts"; alerts: RadarAlertLineRecord[] }
  | { kind: "override"; override: RadarOverrideLineRecord }
  | { kind: "legacy_v1"; alerts: RadarAlertLineRecord[]; event: RadarEvent };

export interface ReadRadarLedgerOptions {
  agentId?: string;
  severity?: "WARN" | "FAIL";
  ruleId?: string;
  gate?: RadarGateName;
  includeOverrides?: boolean;
  limit?: number;
}

export interface RadarLedgerReadResult {
  alerts: RadarAlertLineRecord[];
  overrides: RadarOverrideLineRecord[];
  events: RadarEvent[];
}

function normalizeIsoTimestamp(raw: string): string {
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : new Date(0).toISOString();
}

/**
 * Parse one JSONL line from `rooms/<id>/radar/events.jsonl`:
 * - `version: 2, kind: "radar_alert"` -> flat v2 alert line
 * - `version: 2, kind: "radar_override"` -> immutable v2 override audit line
 * - `version: 1` (legacy v0.3.2 multi-verdict blob) -> expanded into evidence-bound flat v2 alerts
 *   (unbacked `WARN`/`FAIL` and `PASS` verdicts dropped!) plus legacy `RadarEvent` for compat.
 */
export function parseRadarLedgerLine(rawLine: string): ParsedRadarLedgerLine | null {
  const trimmed = rawLine.trim();
  if (!trimmed) return null;
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!parsedJson || typeof parsedJson !== "object") return null;
  const obj = parsedJson as Record<string, unknown>;

  if (obj.version === 2 && obj.kind === "radar_alert") {
    const parsed = RadarAlertLine.safeParse(obj);
    if (!parsed.success) return null;
    return { kind: "alerts", alerts: [parsed.data] };
  }

  if (obj.version === 2 && obj.kind === "radar_override") {
    const parsed = RadarOverrideLine.safeParse(obj);
    if (!parsed.success) return null;
    return { kind: "override", override: parsed.data };
  }

  if (obj.version === 1) {
    const parsed = RadarEventRecord.safeParse(obj);
    if (!parsed.success) return null;
    const event = parsed.data;
    const filtered = filterEvidenceBoundVerdicts(event.verdicts);
    const normalizedTs = normalizeIsoTimestamp(event.at);
    const alerts: RadarAlertLineRecord[] = [];
    for (const v of filtered.verdicts) {
      if (v.status !== "WARN" && v.status !== "FAIL") continue;
      const ruleId = normalizeRadarRuleId(v.checkId);
      const source =
        v.source === "layer1" || v.source === "layer2" || v.source === "system2" ? v.source : "layer2";
      const alert = RadarAlertLine.safeParse({
        version: 2,
        kind: "radar_alert",
        eventId: `${event.id}:${ruleId}`,
        timestamp: normalizedTs,
        roomId: event.roomId,
        targetAgentId: event.agentId,
        targetRole: event.role,
        gate: event.gate,
        suite: RADAR_RULE_BY_ID.get(ruleId)?.suite ?? v.suite,
        ruleId,
        severity: v.status,
        critical: v.status === "FAIL" && isCriticalHardBlockRule(ruleId),
        urgency: v.urgency,
        evidence: v.evidence.trim(),
        recommendation: v.recommendation.trim().slice(0, 400),
        source,
        turnId: event.turnId,
        headSha: event.headSha,
        alertKey: event.alertKey,
        dedupeKey: `${event.dedupeKey}:${ruleId}`,
      });
      if (alert.success) alerts.push(alert.data);
    }
    return { kind: "legacy_v1", alerts, event };
  }

  return null;
}

function projectV2AlertsToEvents(alerts: readonly RadarAlertLineRecord[]): RadarEvent[] {
  const groups = new Map<string, RadarAlertLineRecord[]>();
  for (const alert of alerts) {
    const key = `${alert.gate}|${alert.targetAgentId}|${alert.turnId ?? ""}|${alert.headSha ?? ""}|${alert.timestamp}`;
    const list = groups.get(key);
    if (list) list.push(alert);
    else groups.set(key, [alert]);
  }
  const projected: RadarEvent[] = [];
  for (const group of groups.values()) {
    const first = group[0];
    const verdicts: RadarCheckVerdictRecord[] = group.map((a) => ({
      checkId: a.ruleId,
      suite: a.suite,
      status: a.severity,
      urgency: a.urgency,
      evidence: a.evidence,
      recommendation: a.recommendation,
      source: a.source,
    }));
    const escalation = evaluateSignalOnlyEscalation(verdicts);
    const hasSystem2 = group.some((a) => a.source === "system2");
    const hasLayer2 = group.some((a) => a.source === "layer2");
    projected.push({
      version: 1,
      id: first.eventId,
      at: first.timestamp,
      dedupeKey: first.dedupeKey,
      gate: first.gate,
      roomId: first.roomId,
      agentId: first.targetAgentId,
      role: first.targetRole,
      turnId: first.turnId,
      headSha: first.headSha,
      overallStatus: escalation.overallStatus,
      maxUrgency: escalation.maxUrgency,
      judgeMode: hasSystem2 ? "system1-system2" : hasLayer2 ? "llm" : "layer1-only",
      judgeModel: null,
      judgeError: null,
      escalated: escalation.escalate,
      alertKey: group.find((a) => a.alertKey)?.alertKey ?? null,
      summary: group
        .slice(0, 3)
        .map((a) => `${a.ruleId}:${a.severity}`)
        .join(", "),
      layer1Signals: [],
      verdicts,
      discardedCount: 0,
    });
  }
  return projected;
}

function formatTimelineDigest(entries: readonly TimelineEntryLike[], turnId?: string | null): string {
  const lines: string[] = [];
  for (const entry of entries) {
    if (turnId && entry.turnId && entry.turnId !== turnId) continue;
    const item = entry.item;
    if (!item?.type) continue;
    if (item.type === "user_message" && item.text?.trim()) {
      lines.push(`[user] ${item.text.trim().slice(0, 600)}`);
    } else if (item.type === "assistant_message" && item.text?.trim()) {
      lines.push(`[assistant] ${item.text.trim().slice(0, 900)}`);
    } else if (item.type === "tool_call") {
      const detail = item.detail ?? {};
      const target =
        typeof detail.command === "string"
          ? detail.command.slice(0, 140)
          : typeof detail.filePath === "string"
            ? detail.filePath
            : "";
      const err =
        item.status === "failed" && item.error
          ? ` error=${typeof item.error === "string" ? item.error.slice(0, 120) : JSON.stringify(item.error).slice(0, 120)}`
          : "";
      lines.push(
        `[tool:${item.name ?? "unknown"} status=${item.status ?? "unknown"}] ${target}${err}`.trim(),
      );
    } else if (item.type === "compaction") {
      lines.push("[compaction]");
    }
  }
  const joined = redact(lines.join("\n"));
  if (joined.length <= MAX_TIMELINE_EXCERPT) return joined;
  return `${joined.slice(0, MAX_TIMELINE_EXCERPT)}\n...[truncated]`;
}

async function readGitHeadSha(cwd: string | undefined): Promise<string | null> {
  if (!cwd) return null;
  try {
    const out = await exec("git", ["rev-parse", "HEAD"], { cwd, timeout: 4_000 });
    const value = out.stdout.trim();
    return /^[0-9a-f]{7,40}$/i.test(value) ? value : null;
  } catch {
    return null;
  }
}

async function readGitDiffReadOnly(cwd: string | undefined): Promise<string | null> {
  if (!cwd) return null;
  try {
    // 1. Prefer uncommitted working-tree + staged diff against HEAD.
    const working = await exec("git", ["diff", "HEAD", "--no-color", "--unified=3"], {
      cwd,
      timeout: 5_000,
      maxBuffer: 2 * 1024 * 1024,
    }).catch(() => null);
    if (working?.stdout.trim()) {
      return working.stdout.slice(0, MAX_DIFF_CAPTURE);
    }

    // 2. If working tree is clean, inspect the latest commit patch (if HEAD has a parent).
    const committed = await exec("git", ["diff", "HEAD~1..HEAD", "--no-color", "--unified=3"], {
      cwd,
      timeout: 5_000,
      maxBuffer: 2 * 1024 * 1024,
    }).catch(() => null);
    if (committed?.stdout.trim()) {
      return committed.stdout.slice(0, MAX_DIFF_CAPTURE);
    }

    return null;
  } catch {
    return null;
  }
}

/**
 * Alliance Work Radar Engine v0.4.0 (Conditional Hard Gate + Strict Demon Invariants).
 *
 * Hard guarantees enforced in code:
 * - ZERO auto-spawn of Supervisor sessions.
 * - ZERO `send` / prompt injection calls anywhere (Demon Invariant #2 `signal_only_escalation`).
 * - Strict `evidence_bound_verdict` (Demon Invariant #1): ANY `WARN` or `FAIL` lacking concrete primary
 *   evidence is auto-discarded (`discardedCount`); System 1 numeric triage alone NEVER emits `WARN`/`FAIL`.
 * - Atomic owner-only (0600/0700) flat v2 JSONL persistence at `<allianceHome>/rooms/<roomId>/radar/events.jsonl`
 *   (1 finding per line, zero prose blobs, zero `PASS` lines) with backwards-compatible v1 reader expansion.
 * - Conditional Hard Gate on `accept`: critical evidence-bound `FAIL` rules hard-block unless overridden by
 *   Director/HQ/Human with audited `--override-radar` justification.
 * - Full compatibility with both `director` and legacy `hq` root coordinators.
 */
export class RadarEngine {
  private readonly home: string;
  private readonly root: string;
  private readonly manifest?: RadarJudgeManifest | null;
  private judgeRunner?: RadarJudgeRunner | null;
  private system2Runner?: System2VerifierRunner | null;
  private decisionFetch?: DecisionFetch | null;
  private readonly now: () => number;
  private readonly judgeTimeoutMs?: number;
  private readonly system2TimeoutMs?: number;
  private readonly dedupeCache = new Map<string, RadarEvent>();
  private readonly inFlight = new Map<string, Promise<RadarEvent | null>>();
  private readonly ledgerQueues = new Map<string, Promise<void>>();
  private readonly alertBuffer = new Map<string, LiveActivityAlert[]>();
  private closed = false;

  constructor(
    private readonly store: RoomStore,
    options: RadarEngineOptions,
  ) {
    this.home = options.home;
    this.root = options.root;
    this.manifest = options.manifest;
    this.judgeRunner = options.judgeRunner;
    this.system2Runner = options.system2Runner;
    this.decisionFetch = options.decisionFetch;
    this.now = options.now ?? Date.now;
    this.judgeTimeoutMs = options.judgeTimeoutMs;
    this.system2TimeoutMs = options.system2TimeoutMs;
  }

  /** Replace or inject the stateless 1-shot LLM judge runner (used for tests or custom backends). */
  setJudgeRunner(runner: RadarJudgeRunner | null | undefined) {
    this.judgeRunner = runner ?? null;
  }

  /** Replace or inject the System 2 Strong Reasoning Verifier runner (used for tests). */
  setSystem2Runner(runner: System2VerifierRunner | null | undefined) {
    this.system2Runner = runner ?? null;
  }

  /** Replace or inject the HTTP transport for System 1 Decision Model calls (used for tests). */
  setDecisionFetch(fetchFn: DecisionFetch | null | undefined) {
    this.decisionFetch = fetchFn ?? null;
  }

  /** Pending deduplicated FAIL alerts for root coordinator timeline cards (consumed by watcher fallback too). */
  pendingAlerts(agentId: string): readonly LiveActivityAlert[] {
    return this.alertBuffer.get(agentId) ?? [];
  }

  /**
   * Read flat v2 alerts, override audit records, and backwards-compatible `events[]`
   * from `rooms/<roomId>/radar/events.jsonl` (expanding legacy v1 lines cleanly).
   */
  async readLedger(roomId: string, options: ReadRadarLedgerOptions = {}): Promise<RadarLedgerReadResult> {
    let room: RoomRecord;
    try {
      room = this.store.room(roomId);
    } catch {
      return { alerts: [], overrides: [], events: [] };
    }
    const path = radarLedgerPath(room);
    const text = await readFile(path, "utf8").catch((err) => {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return "";
      throw err;
    });
    if (!text.trim()) return { alerts: [], overrides: [], events: [] };

    const normalizedRuleFilter = options.ruleId ? normalizeRadarRuleId(options.ruleId) : undefined;
    const includeOverrides = options.includeOverrides !== false;
    const alerts: RadarAlertLineRecord[] = [];
    const v2AlertsForProjection: RadarAlertLineRecord[] = [];
    const overrides: RadarOverrideLineRecord[] = [];
    const legacyEvents: RadarEvent[] = [];

    const matchesAlert = (alert: RadarAlertLineRecord): boolean => {
      if (options.agentId && alert.targetAgentId !== options.agentId) return false;
      if (options.severity && alert.severity !== options.severity) return false;
      if (normalizedRuleFilter && normalizeRadarRuleId(alert.ruleId) !== normalizedRuleFilter) return false;
      if (options.gate && alert.gate !== options.gate) return false;
      return true;
    };

    for (const line of text.split("\n")) {
      const parsed = parseRadarLedgerLine(line);
      if (!parsed) continue;
      if (parsed.kind === "alerts") {
        for (const alert of parsed.alerts) {
          if (!matchesAlert(alert)) continue;
          alerts.push(alert);
          v2AlertsForProjection.push(alert);
        }
      } else if (parsed.kind === "override") {
        if (!includeOverrides) continue;
        const ovr = parsed.override;
        if (options.agentId && ovr.targetAgentId !== options.agentId) continue;
        if (options.gate && ovr.gate !== options.gate) continue;
        if (
          normalizedRuleFilter &&
          !ovr.overriddenRuleIds.some((id) => normalizeRadarRuleId(id) === normalizedRuleFilter)
        ) {
          continue;
        }
        overrides.push(ovr);
      } else if (parsed.kind === "legacy_v1") {
        for (const alert of parsed.alerts) {
          if (matchesAlert(alert)) alerts.push(alert);
        }
        if (
          (!options.agentId || parsed.event.agentId === options.agentId) &&
          (!options.gate || parsed.event.gate === options.gate)
        ) {
          legacyEvents.push(parsed.event);
        }
      }
    }

    const events = [...legacyEvents, ...projectV2AlertsToEvents(v2AlertsForProjection)].sort((a, b) =>
      a.at.localeCompare(b.at),
    );
    const limit = options.limit ?? 200;
    return {
      alerts: alerts.slice(-limit),
      overrides: overrides.slice(-limit),
      events: events.slice(-limit),
    };
  }

  /** Read flat v2 `radar_alert` lines (including expanded legacy v1 alerts) for MCP `get_radar_alerts` & gates. */
  async readAlerts(
    roomId: string,
    options: Omit<ReadRadarLedgerOptions, "includeOverrides"> = {},
  ): Promise<RadarAlertLineRecord[]> {
    const ledger = await this.readLedger(roomId, { ...options, includeOverrides: false });
    return ledger.alerts;
  }

  /** Read persisted radar events for a room (backwards-compatible projection of v1 + v2 ledger lines). */
  async readEvents(
    roomId: string,
    options: { agentId?: string; limit?: number } = {},
  ): Promise<RadarEvent[]> {
    const ledger = await this.readLedger(roomId, {
      agentId: options.agentId,
      limit: options.limit,
      includeOverrides: false,
    });
    return ledger.events;
  }

  /** Gate 1 (`brief`): evaluate turn 1 brief of non-root workers (`lead`, `peer`, `lens`). */
  async evaluateBrief(input: {
    agentId: string;
    turnId: string | null;
    paseo?: PaseoApi | null;
    liveEffort?: string | null;
    liveModel?: string | null;
    firstPromptText?: string | null;
    force?: boolean;
  }): Promise<RadarEvent | null> {
    if (this.closed) return null;
    const member = this.store.member(input.agentId);
    if (!member || member.archivedAt || !isWorkerRole(member.role)) return null;
    const room = this.safeRoom(member.roomId);
    if (!room) return null;

    const dedupeKey = `brief:${member.id}:${input.turnId ?? "turn-1"}`;
    return this.runDeduplicated(dedupeKey, Boolean(input.force), async () => {
      const briefText = member.assignment ? await readFile(member.assignment, "utf8").catch(() => "") : "";
      let firstPrompt = input.firstPromptText ?? null;
      let timelineDigest = "";
      if (input.paseo) {
        const entries = await this.fetchTimelineEntries(input.paseo, member.id, 20);
        timelineDigest = formatTimelineDigest(entries, input.turnId);
        if (!firstPrompt) {
          for (const entry of entries) {
            if (entry.item?.type === "user_message" && entry.item.text?.trim()) {
              firstPrompt = entry.item.text;
              break;
            }
          }
        }
      }

      const layer1Signals: RadarLayer1SignalRecord[] = [
        ...detectBriefLayer1Signals({
          agentId: member.id,
          role: member.role,
          assignmentPath: member.assignment,
          briefText,
          firstPromptText: firstPrompt,
        }),
      ];
      const effortSignal = detectEffortFloorSignal(member, input.liveEffort, input.liveModel);
      if (effortSignal) layer1Signals.push(effortSignal);

      const snapshot: RadarSnapshotRecord = {
        gate: "brief",
        roomId: room.id,
        agentId: member.id,
        role: member.role,
        turnId: input.turnId,
        brief:
          firstPrompt && briefText.includes(REQUEST_UNKNOWN) ? `${briefText}\n\n${firstPrompt}` : briefText,
        recentTimeline: timelineDigest,
        handbackReason: null,
        gitDiff: null,
        headSha: await readGitHeadSha(member.cwd ?? room.cwd),
        layer1Signals,
      };

      const rules = rulesForGate("brief");
      return this.executeAndRecord({
        dedupeKey,
        room,
        member,
        snapshot,
        rules,
        paseo: input.paseo ?? null,
        layer0Overrides: {
          compactions: member.compactions?.count ?? 0,
          effortBelowFloor: Boolean(effortSignal),
        },
      });
    });
  }

  /** Gate 2 (`scan`): event-driven anomaly scan triggered by `NativeActivityMonitor` (zero timer polling). */
  async handleActivityAnomaly(
    event: ActivityAnomalyInput,
    paseo?: PaseoApi | null,
    options: { force?: boolean; recentTimeline?: string } = {},
  ): Promise<RadarEvent | null> {
    if (this.closed) return null;
    const member = this.store.member(event.agentId);
    if (!member || member.archivedAt || !isWorkerRole(member.role)) return null;
    const room = this.safeRoom(member.roomId);
    if (!room) return null;

    const dedupeKey = `scan:${event.kind}:${member.id}:${event.turnId}`;
    return this.runDeduplicated(dedupeKey, Boolean(options.force), async () => {
      const briefText = member.assignment ? await readFile(member.assignment, "utf8").catch(() => "") : "";
      const timelineDigest =
        options.recentTimeline ??
        (paseo
          ? formatTimelineDigest(await this.fetchTimelineEntries(paseo, member.id, 30), event.turnId)
          : event.detail);

      const layer1Signals: RadarLayer1SignalRecord[] = [
        buildActivityAnomalySignal(event, member.cwd ?? room.cwd),
        ...(await detectOwnershipContentionSignals(this.store, member)),
      ];
      const effortSignal = detectEffortFloorSignal(member);
      if (effortSignal) layer1Signals.push(effortSignal);

      const snapshot: RadarSnapshotRecord = {
        gate: "scan",
        roomId: room.id,
        agentId: member.id,
        role: member.role,
        turnId: event.turnId,
        brief: briefText,
        recentTimeline: timelineDigest,
        handbackReason: member.handbackReason ?? null,
        gitDiff: null,
        headSha: await readGitHeadSha(member.cwd ?? room.cwd),
        layer1Signals,
      };

      const rules = rulesForGate("scan");
      return this.executeAndRecord({
        dedupeKey,
        room,
        member,
        snapshot,
        rules,
        paseo: paseo ?? null,
        layer0Overrides: {
          consecutiveFailures: event.consecutiveFailures,
          sameFailureStreak: event.sameFailureStreak,
          modifiedFilesCount: event.modifiedFiles?.length,
          silenceMs: event.silenceMs,
          compactions: member.compactions?.count ?? 0,
          effortBelowFloor: Boolean(effortSignal),
        },
      });
    });
  }

  /**
   * Gate 3 (`handback` + `diff`): runs on `memberHandback --phase review` and on completed `agent.turn.after`
   * for workers (`lead`/`peer`/`lens`) AND root coordinators (`director`/`hq`) reporting to Human.
   */
  async evaluateHandback(input: {
    agentId: string;
    turnId: string | null;
    phase?: string | null;
    handbackReason?: string | null;
    paseo?: PaseoApi | null;
    timelineEntries?: readonly TimelineEntryLike[];
    gitDiffOverride?: string | null;
    headShaOverride?: string | null;
    force?: boolean;
  }): Promise<RadarEvent | null> {
    if (this.closed) return null;
    const member = this.store.member(input.agentId);
    if (!member || member.archivedAt) return null;
    // Monitor workers and root coordinators reporting upward; skip read-only Supervisor.
    if (!isWorkerRole(member.role) && !isDirectorRole(member.role)) return null;
    const room = this.safeRoom(member.roomId);
    if (!room) return null;

    const checkout = member.cwd ?? room.cwd;
    const headSha =
      input.headShaOverride !== undefined ? input.headShaOverride : await readGitHeadSha(checkout);
    const dedupeKey = `handback:${member.id}:${input.turnId ?? "no-turn"}:${headSha ?? "no-sha"}:${input.phase ?? "turn"}`;

    return this.runDeduplicated(dedupeKey, Boolean(input.force), async () => {
      const briefText = member.assignment ? await readFile(member.assignment, "utf8").catch(() => "") : "";
      const entries =
        input.timelineEntries ??
        (input.paseo ? await this.fetchTimelineEntries(input.paseo, member.id, 40) : []);
      const timelineDigest = formatTimelineDigest(entries, input.turnId);

      // Capture read-only git diff for writable workers (skip diff for root coordinator or when repo has no changes).
      const shouldInspectDiff =
        input.gitDiffOverride !== undefined || member.role === "lead" || member.role === "peer";
      const gitDiff = shouldInspectDiff
        ? input.gitDiffOverride !== undefined
          ? input.gitDiffOverride
          : await readGitDiffReadOnly(checkout)
        : null;
      const hasDiff = Boolean(gitDiff?.trim());

      const layer1Signals: RadarLayer1SignalRecord[] = [
        ...(await detectOwnershipContentionSignals(this.store, member)),
        ...(hasDiff ? detectDiffLayer1Signals(gitDiff) : []),
      ];
      const effortSignal = detectEffortFloorSignal(member);
      if (effortSignal) layer1Signals.push(effortSignal);

      const snapshot: RadarSnapshotRecord = {
        gate: "handback",
        roomId: room.id,
        agentId: member.id,
        role: member.role,
        turnId: input.turnId,
        brief: briefText,
        recentTimeline: timelineDigest,
        handbackReason: input.handbackReason ?? member.handbackReason ?? null,
        gitDiff: hasDiff ? gitDiff : null,
        headSha,
        layer1Signals,
      };

      const rules = rulesForGate("handback", { includeDiff: hasDiff });
      return this.executeAndRecord({
        dedupeKey,
        room,
        member,
        snapshot,
        rules,
        paseo: input.paseo ?? null,
        layer0Overrides: {
          compactions: member.compactions?.count ?? 0,
          effortBelowFloor: Boolean(effortSignal),
        },
      });
    });
  }

  /**
   * Gate 4 (`accept` Conditional Hard Gate — v0.4.0):
   * - Critical rules (`dropped_objection_or_risk`, `unsafe_state_mutation_or_blast_radius` /
   *   `unsafe_state_mutation`, `test_or_contract_hollowing`, `evidence_lacks_support`) with
   *   evidence-bound `FAIL` HARD BLOCK `accept` (surfaced in `criticalBlockers[]`, `ok: false`).
   * - Non-critical `FAIL`/`WARN` (and critical `WARN`) stay Soft Gate (`warnings[]` + passive card on FAIL).
   * - Unbacked `WARN`/`FAIL` verdicts are auto-discarded before gating (`discardedCount`).
   */
  async evaluateAcceptGate(input: {
    agentId: string;
    checkout?: string;
    candidate?: string;
    paseo?: PaseoApi | null;
    gitDiffOverride?: string | null;
    dryRun?: boolean;
  }): Promise<RadarAcceptGateResultRecord> {
    const cleanResult: RadarAcceptGateResultRecord = {
      ok: true,
      blocked: false,
      criticalBlockers: [],
      criticalRuleIds: [],
      warnings: [],
      failCount: 0,
      warnCount: 0,
      discardedCount: 0,
      alertKey: null,
      headSha: null,
    };
    if (this.closed) return cleanResult;

    const member = this.store.member(input.agentId);
    if (!member) return cleanResult;
    const room = this.safeRoom(member.roomId);
    if (!room) return cleanResult;

    const checkout = input.checkout ?? member.cwd ?? room.cwd;
    const headSha = await readGitHeadSha(checkout);
    const existingAlerts = await this.readAlerts(room.id, { agentId: member.id, limit: 200 });

    // Collect active alerts relevant to current candidate SHA / turn (skip stale prior-turn alerts).
    const relevantAlerts = existingAlerts.filter((alert) => {
      if (alert.gate === "accept") return false;
      if (headSha && alert.headSha && alert.headSha !== headSha) return false;
      if (
        (alert.gate === "handback" || alert.gate === "scan" || alert.gate === "brief") &&
        member.lastTurnId &&
        alert.turnId &&
        alert.turnId !== member.lastTurnId
      ) {
        return false;
      }
      return true;
    });

    // Run fast 0-token Layer 1 checks on current state/diff if no handback/diff alert exists for this headSha.
    const freshSignals: RadarLayer1SignalRecord[] = [];
    const effortSignal = detectEffortFloorSignal(member);
    if (effortSignal) freshSignals.push(effortSignal);
    freshSignals.push(...(await detectOwnershipContentionSignals(this.store, member)));

    const hasDiffScan = relevantAlerts.some((a) => a.gate === "handback" || a.gate === "diff");
    const diffForScan =
      input.gitDiffOverride !== undefined
        ? input.gitDiffOverride
        : !hasDiffScan && (member.role === "lead" || member.role === "peer")
          ? await readGitDiffReadOnly(checkout)
          : null;
    if (diffForScan?.trim()) {
      freshSignals.push(...detectDiffLayer1Signals(diffForScan));
    }

    const activeVerdicts = new Map<string, { gate: RadarGateName; verdict: RadarCheckVerdictRecord }>();
    for (const alert of relevantAlerts) {
      const ruleId = normalizeRadarRuleId(alert.ruleId);
      const verdict: RadarCheckVerdictRecord = {
        checkId: ruleId,
        suite: alert.suite,
        status: alert.severity,
        urgency: alert.urgency,
        evidence: alert.evidence,
        recommendation: alert.recommendation,
        source: alert.source,
      };
      const prev = activeVerdicts.get(ruleId);
      if (!prev || VERDICT_RANK[verdict.status] >= VERDICT_RANK[prev.verdict.status]) {
        activeVerdicts.set(ruleId, { gate: alert.gate, verdict });
      }
    }
    const freshMerged = mergeRadarVerdicts(freshSignals, []);
    for (const verdict of freshMerged.verdicts) {
      if (verdict.status === "PASS") continue;
      const ruleId = normalizeRadarRuleId(verdict.checkId);
      const prev = activeVerdicts.get(ruleId);
      if (!prev || VERDICT_RANK[verdict.status] >= VERDICT_RANK[prev.verdict.status]) {
        activeVerdicts.set(ruleId, { gate: "accept", verdict: { ...verdict, checkId: ruleId } });
      }
    }

    const filtered = filterEvidenceBoundVerdicts([...activeVerdicts.values()].map((entry) => entry.verdict));
    const collectedVerdicts = filtered.verdicts;
    const keptById = new Map(collectedVerdicts.map((v) => [v.checkId, v]));
    const escalation = evaluateSignalOnlyEscalation(collectedVerdicts);

    const criticalBlockers: string[] = [];
    const criticalRuleIds: string[] = [];
    const warnings: string[] = [];
    for (const [ruleId, { gate }] of activeVerdicts) {
      const enforced = keptById.get(ruleId);
      if (!enforced) continue;
      const ev = enforced.evidence ? ` — ${enforced.evidence}` : "";
      const rec = enforced.recommendation ? ` (${enforced.recommendation})` : "";
      if (enforced.status === "FAIL" && isCriticalHardBlockRule(ruleId)) {
        criticalRuleIds.push(ruleId);
        criticalBlockers.push(
          `[Radar HARD BLOCK · ${gate} · ${ruleId}]${ev}${rec} — Pass --override-radar "<technical justification >=16 chars>" as Director/HQ/Human to override.`,
        );
      } else {
        warnings.push(`[Radar ${enforced.status} · ${gate} · ${ruleId}]${ev}${rec}`);
      }
    }

    const failCount = collectedVerdicts.filter((v) => v.status === "FAIL").length;
    const warnCount = collectedVerdicts.filter((v) => v.status === "WARN").length;
    const discardedCount = freshMerged.discardedCount + filtered.discardedCount;
    const blocked = criticalBlockers.length > 0;

    let alertKey: string | null = null;
    if (!input.dryRun && escalation.emitAlertCard) {
      alertKey = `radar:accept:${member.id}:${headSha ?? member.lastTurnId ?? "current"}`;
      const detail = [...criticalBlockers, ...warnings].slice(0, 4).join(" | ").slice(0, 600);
      await this.emitCoordinatorAlertCard(
        room,
        member,
        {
          key: alertKey,
          kind: "scope-drift",
          title: blocked
            ? `Radar HARD BLOCK (accept · ${member.role})`
            : `Radar FAIL (accept · ${member.role})`,
          detail: redact(detail),
          since: this.now(),
        },
        input.paseo ?? null,
      );
    }

    // Append ONLY freshly discovered evidence-bound `accept`-gate WARN/FAIL alerts (skipped on dryRun, zero PASS noise).
    if (!input.dryRun) {
      const timestamp = new Date(this.now()).toISOString();
      const freshAcceptAlerts: RadarAlertLineRecord[] = [];
      for (const [ruleId, entry] of activeVerdicts) {
        if (entry.gate !== "accept") continue;
        const verdict = keptById.get(ruleId);
        if (!verdict || (verdict.status !== "WARN" && verdict.status !== "FAIL")) continue;
        freshAcceptAlerts.push(
          this.buildAlertLine({
            room,
            member,
            gate: "accept",
            verdict,
            turnId: member.lastTurnId ?? null,
            headSha,
            alertKey,
            dedupeKey: `accept:${member.id}:${headSha ?? input.candidate ?? "none"}:${ruleId}`,
            timestamp,
          }),
        );
      }
      if (freshAcceptAlerts.length > 0) {
        await this.appendLedgerLines(room, freshAcceptAlerts);
      }
    }

    return {
      ok: !blocked,
      blocked,
      criticalBlockers,
      criticalRuleIds,
      warnings,
      failCount,
      warnCount,
      discardedCount,
      alertKey,
      headSha,
    };
  }

  /** Append an immutable `radar_override` audit line to `rooms/<id>/radar/events.jsonl`. */
  async recordOverride(input: {
    roomId: string;
    targetAgentId: string;
    actorId: string | null;
    actorRole: "human" | "director" | "hq";
    candidateSha: string | null;
    overriddenRuleIds: readonly string[];
    justification: string;
  }): Promise<RadarOverrideLineRecord | null> {
    const room = this.safeRoom(input.roomId);
    if (!room) return null;
    const line = RadarOverrideLine.parse({
      version: 2,
      kind: "radar_override",
      eventId: `radar-ovr-${randomUUID().slice(0, 12)}`,
      timestamp: new Date(this.now()).toISOString(),
      roomId: room.id,
      targetAgentId: input.targetAgentId,
      gate: "accept",
      actorId: input.actorId,
      actorRole: input.actorRole,
      candidateSha: input.candidateSha,
      overriddenRuleIds: [...new Set(input.overriddenRuleIds.map(normalizeRadarRuleId))],
      justification: redact(input.justification.trim()),
    });
    await this.appendLedgerLines(room, [line]);
    return line;
  }

  /** Alias for `recordOverride` matching Slice B naming. */
  async recordRadarOverride(input: {
    roomId: string;
    targetAgentId: string;
    actorId: string | null;
    actorRole: "human" | "director" | "hq";
    candidateSha: string | null;
    overriddenRuleIds: readonly string[];
    justification: string;
  }): Promise<RadarOverrideLineRecord | null> {
    return this.recordOverride(input);
  }

  /** Wait for all in-flight evaluations and ledger writes to settle without closing the engine. */
  async flush() {
    while (this.inFlight.size > 0 || this.ledgerQueues.size > 0) {
      const pending = [...this.inFlight.values(), ...this.ledgerQueues.values()];
      await Promise.allSettled(pending);
      if (this.inFlight.size === 0) break;
    }
  }

  async close() {
    this.closed = true;
    await this.flush();
  }

  private safeRoom(roomId: string): RoomRecord | null {
    try {
      return this.store.room(roomId);
    } catch {
      return null;
    }
  }

  private async runDeduplicated(
    dedupeKey: string,
    force: boolean,
    fn: () => Promise<RadarEvent | null>,
  ): Promise<RadarEvent | null> {
    if (!force) {
      const cached = this.dedupeCache.get(dedupeKey);
      if (cached) return cached;
      const existingFlight = this.inFlight.get(dedupeKey);
      if (existingFlight) return existingFlight;
    }
    const task = fn()
      .then((event) => {
        if (event) {
          this.dedupeCache.set(dedupeKey, event);
          if (this.dedupeCache.size > 512) {
            const oldest = this.dedupeCache.keys().next().value;
            if (oldest) this.dedupeCache.delete(oldest);
          }
        }
        return event;
      })
      .finally(() => {
        if (this.inFlight.get(dedupeKey) === task) this.inFlight.delete(dedupeKey);
      });
    this.inFlight.set(dedupeKey, task);
    return task;
  }

  private async executeAndRecord(input: {
    dedupeKey: string;
    room: RoomRecord;
    member: MemberRecord;
    snapshot: RadarSnapshotRecord;
    rules: ReturnType<typeof rulesForGate>;
    paseo: PaseoApi | null;
    layer0Overrides?: Layer0ContextOverrides;
  }): Promise<RadarEvent> {
    const observerCreds = await readObserverRuntimeCredentials(this.home).catch(() => null);
    const system1Cfg = observerCreds?.config.system1;
    const useTwoStage = Boolean(
      observerCreds && system1Cfg?.enabled && system1Cfg.endpoint.trim() && system1Cfg.model.trim(),
    );

    if (useTwoStage && observerCreds && system1Cfg) {
      return this.executeTwoStageAndRecord({
        ...input,
        system1Cfg,
        system2Cfg: observerCreds.config.system2,
        apiKey: observerCreds.apiKey,
      });
    }

    const judgeOutcome = await runRadarJudge({
      home: this.home,
      root: this.root,
      manifest: this.manifest,
      snapshot: input.snapshot,
      rules: input.rules,
      runner: this.judgeRunner,
      timeoutMs: this.judgeTimeoutMs,
    });

    const merged = mergeRadarVerdicts(input.snapshot.layer1Signals, judgeOutcome.verdicts);
    const verdicts = merged.verdicts;
    const discardedCount = judgeOutcome.discardedCount + merged.discardedCount;
    const escalation = evaluateSignalOnlyEscalation(verdicts);

    let alertKey: string | null = null;
    if (escalation.emitAlertCard) {
      alertKey = `radar:${input.snapshot.gate}:${input.member.id}:${input.snapshot.turnId ?? input.snapshot.headSha ?? "none"}`;
      const failLines = escalation.failVerdicts
        .slice(0, 4)
        .map((v) => `[${v.checkId}] ${v.evidence}${v.recommendation ? ` -> ${v.recommendation}` : ""}`)
        .join(" | ");
      await this.emitCoordinatorAlertCard(
        input.room,
        input.member,
        {
          key: alertKey,
          kind: "scope-drift",
          title: `Radar FAIL (${input.snapshot.gate} · ${input.member.role})`,
          detail: redact(failLines).slice(0, 600),
          since: this.now(),
        },
        input.paseo,
      );
    }

    const summary = escalation.silent
      ? ""
      : redact(
          judgeOutcome.summary ||
            escalation.actionableVerdicts
              .slice(0, 3)
              .map((v) => `${v.checkId}:${v.status}`)
              .join(", "),
        );

    const timestamp = new Date(this.now()).toISOString();
    const event: RadarEvent = {
      version: 1,
      id: `radar-${randomUUID().slice(0, 12)}`,
      at: timestamp,
      dedupeKey: input.dedupeKey,
      gate: input.snapshot.gate,
      roomId: input.room.id,
      agentId: input.member.id,
      role: input.member.role,
      turnId: input.snapshot.turnId,
      headSha: input.snapshot.headSha,
      overallStatus: escalation.overallStatus,
      maxUrgency: escalation.maxUrgency,
      judgeMode: judgeOutcome.mode,
      judgeModel: judgeOutcome.model,
      judgeError: judgeOutcome.error,
      escalated: escalation.escalate,
      alertKey,
      summary,
      layer1Signals: input.snapshot.layer1Signals,
      verdicts,
      discardedCount,
    };

    const alertLines = this.buildAlertLines({
      room: input.room,
      member: input.member,
      gate: input.snapshot.gate,
      verdicts,
      turnId: input.snapshot.turnId,
      headSha: input.snapshot.headSha,
      alertKey,
      dedupeKey: input.dedupeKey,
      timestamp,
    });
    if (alertLines.length > 0) {
      await this.appendLedgerLines(input.room, alertLines);
    }
    return event;
  }

  /**
   * Two-Stage Observer Pipeline (v0.4.0):
   * Layer 0 (0-token precomputed numeric facts)
   *   -> System 1 (Decision Model `/v1/decisions` or Jev native, numeric probabilities ONLY)
   *   -> System 2 (Strong Reasoning Verifier: Opus / Neon at `high`+ effort, extracts primary evidence & filters FPs)
   *   -> Flat v2 JSONL alerts + Passive `alliance-alert` Card (ZERO prompt injection anywhere).
   */
  private async executeTwoStageAndRecord(input: {
    dedupeKey: string;
    room: RoomRecord;
    member: MemberRecord;
    snapshot: RadarSnapshotRecord;
    rules: ReturnType<typeof rulesForGate>;
    paseo: PaseoApi | null;
    layer0Overrides?: Layer0ContextOverrides;
    system1Cfg: NonNullable<Awaited<ReturnType<typeof readObserverRuntimeCredentials>>>["config"]["system1"];
    system2Cfg: NonNullable<Awaited<ReturnType<typeof readObserverRuntimeCredentials>>>["config"]["system2"];
    apiKey: string | null;
  }): Promise<RadarEvent> {
    const scrub = (text: string) => redactObserverSecret(text, input.apiKey);
    const layer0Facts = computeLayer0Facts(input.snapshot, input.layer0Overrides);
    const questions = buildDecisionQuestions(input.rules);
    const state = buildDecisionInput(input.snapshot, layer0Facts, { secret: input.apiKey });

    let batch: DecisionBatchResult | null = null;
    let system1Error: string | null = null;
    try {
      batch = await runDecisionModelBatch({
        config: input.system1Cfg,
        apiKey: input.apiKey,
        state,
        questions,
        fetchFn: this.decisionFetch ?? undefined,
        now: this.now,
      });
    } catch (error) {
      system1Error = scrub(error instanceof Error ? error.message : String(error));
    }

    const system1Summary: RadarSystem1Summary = batch
      ? {
          adapter: batch.adapter,
          model: batch.model,
          latencyMs: batch.latencyMs,
          decision: batch.decision,
          urgencyScore: batch.urgencyScore,
          flaggedCheckIds: batch.flaggedChecks.map((c) => c.checkId),
          checks: batch.checks.map((c) => ({
            checkId: c.checkId,
            kind: c.kind,
            probability: c.probability,
            ...(c.selectedOption !== null ? { selectedOption: c.selectedOption } : {}),
            ...(c.score !== null ? { score: c.score } : {}),
            flagged: c.flagged,
            ...(c.refused ? { refused: true } : {}),
          })),
          error: null,
        }
      : {
          adapter: input.system1Cfg.adapter,
          model: input.system1Cfg.model,
          latencyMs: 0,
          decision: "DEGRADED",
          urgencyScore: null,
          flaggedCheckIds: [],
          checks: [],
          error: system1Error,
        };

    const layer1DeterministicFails = input.snapshot.layer1Signals.filter((sig) => sig.status === "FAIL");

    // System 1 degraded -> preserve evidence-bound deterministic Layer-1 signals cleanly without crashing hooks.
    if (!batch) {
      const merged = mergeRadarVerdicts(input.snapshot.layer1Signals, []);
      const verdicts = merged.verdicts;
      const escalation = evaluateSignalOnlyEscalation(verdicts);
      let alertKey: string | null = null;
      if (escalation.emitAlertCard) {
        alertKey = `radar:${input.snapshot.gate}:${input.member.id}:${input.snapshot.turnId ?? input.snapshot.headSha ?? "none"}`;
        const failLines = escalation.failVerdicts
          .slice(0, 4)
          .map((v) => `[${v.checkId}] ${v.evidence}${v.recommendation ? ` -> ${v.recommendation}` : ""}`)
          .join(" | ");
        await this.emitCoordinatorAlertCard(
          input.room,
          input.member,
          {
            key: alertKey,
            kind: "scope-drift",
            title: `Radar FAIL (${input.snapshot.gate} · ${input.member.role})`,
            detail: scrub(failLines).slice(0, 600),
            since: this.now(),
          },
          input.paseo,
        );
      }
      const timestamp = new Date(this.now()).toISOString();
      const degradedEvent: RadarEvent = {
        version: 1,
        id: `radar-${randomUUID().slice(0, 12)}`,
        at: timestamp,
        dedupeKey: input.dedupeKey,
        gate: input.snapshot.gate,
        roomId: input.room.id,
        agentId: input.member.id,
        role: input.member.role,
        turnId: input.snapshot.turnId,
        headSha: input.snapshot.headSha,
        overallStatus: escalation.overallStatus,
        maxUrgency: escalation.maxUrgency,
        judgeMode: "degraded",
        judgeModel: `${input.system1Cfg.adapter}/${input.system1Cfg.model}`,
        judgeError: system1Error,
        escalated: escalation.escalate,
        alertKey,
        summary: escalation.silent ? "" : scrub(`System 1 degraded: ${system1Error ?? "unknown error"}`),
        layer1Signals: input.snapshot.layer1Signals,
        verdicts,
        discardedCount: merged.discardedCount,
        system1: system1Summary,
        system2: {
          mode: input.system2Cfg.mode,
          invoked: false,
          model: null,
          effort: null,
          confirmedFails: escalation.failVerdicts.length,
          dismissedFalsePositives: [],
          turnInjectedTo: null,
          error: null,
        },
      };
      const alertLines = this.buildAlertLines({
        room: input.room,
        member: input.member,
        gate: input.snapshot.gate,
        verdicts,
        turnId: input.snapshot.turnId,
        headSha: input.snapshot.headSha,
        alertKey,
        dedupeKey: input.dedupeKey,
        timestamp,
        secret: input.apiKey,
      });
      if (alertLines.length > 0) {
        await this.appendLedgerLines(input.room, alertLines);
      }
      return degradedEvent;
    }

    // Fast path 1: System 1 clean PASS (and no deterministic Layer-1 FAIL) -> 0 System 2 calls, 0 ledger lines, 0 cards, 0 turns!
    if (batch.decision === "PASS" && layer1DeterministicFails.length === 0) {
      return {
        version: 1,
        id: `radar-${randomUUID().slice(0, 12)}`,
        at: new Date(this.now()).toISOString(),
        dedupeKey: input.dedupeKey,
        gate: input.snapshot.gate,
        roomId: input.room.id,
        agentId: input.member.id,
        role: input.member.role,
        turnId: input.snapshot.turnId,
        headSha: input.snapshot.headSha,
        overallStatus: "PASS",
        maxUrgency: 0,
        judgeMode: "system1-pass",
        judgeModel: `${batch.adapter}/${batch.model}`,
        judgeError: null,
        escalated: false,
        alertKey: null,
        summary: "",
        layer1Signals: input.snapshot.layer1Signals,
        verdicts: [],
        discardedCount: 0,
        system1: system1Summary,
        system2: {
          mode: input.system2Cfg.mode,
          invoked: false,
          model: null,
          effort: null,
          confirmedFails: 0,
          dismissedFalsePositives: [],
          turnInjectedTo: null,
          error: null,
        },
      };
    }

    // Fast path 2: System 1 WARN (below escalateProbability, no Layer-1 FAIL) -> pure internal telemetry ONLY!
    // Strict Demon Invariant #1: System 1 numeric probabilities NEVER emit unbacked WARN/FAIL alerts.
    if (batch.decision === "WARN" && layer1DeterministicFails.length === 0) {
      return {
        version: 1,
        id: `radar-${randomUUID().slice(0, 12)}`,
        at: new Date(this.now()).toISOString(),
        dedupeKey: input.dedupeKey,
        gate: input.snapshot.gate,
        roomId: input.room.id,
        agentId: input.member.id,
        role: input.member.role,
        turnId: input.snapshot.turnId,
        headSha: input.snapshot.headSha,
        overallStatus: "PASS",
        maxUrgency: 0,
        judgeMode: "system1-warn",
        judgeModel: `${batch.adapter}/${batch.model}`,
        judgeError: null,
        escalated: false,
        alertKey: null,
        summary: "",
        layer1Signals: input.snapshot.layer1Signals,
        verdicts: [],
        discardedCount: 0,
        system1: system1Summary,
        system2: {
          mode: input.system2Cfg.mode,
          invoked: false,
          model: null,
          effort: null,
          confirmedFails: 0,
          dismissedFalsePositives: [],
          turnInjectedTo: null,
          error: null,
        },
      };
    }

    // System 2 mode === "off" -> System 1 probabilities stay internal telemetry only (never synthesized into WARN/FAIL!);
    // concrete evidence-bound Layer-1 signals are preserved with escalated=false, 0 cards, 0 turns.
    if (input.system2Cfg.mode === "off") {
      const merged = mergeRadarVerdicts(input.snapshot.layer1Signals, []);
      const escalation = evaluateSignalOnlyEscalation(merged.verdicts);
      const discardedCount = batch.flaggedChecks.length + merged.discardedCount;
      const timestamp = new Date(this.now()).toISOString();
      const offEvent: RadarEvent = {
        version: 1,
        id: `radar-${randomUUID().slice(0, 12)}`,
        at: timestamp,
        dedupeKey: input.dedupeKey,
        gate: input.snapshot.gate,
        roomId: input.room.id,
        agentId: input.member.id,
        role: input.member.role,
        turnId: input.snapshot.turnId,
        headSha: input.snapshot.headSha,
        overallStatus: escalation.overallStatus,
        maxUrgency: escalation.maxUrgency,
        judgeMode: "system1-warn",
        judgeModel: `${batch.adapter}/${batch.model}`,
        judgeError: null,
        escalated: false,
        alertKey: null,
        summary:
          merged.verdicts.length > 0
            ? scrub(
                merged.verdicts
                  .slice(0, 3)
                  .map((v) => `${v.checkId}:${v.status}`)
                  .join(", "),
              )
            : "",
        layer1Signals: input.snapshot.layer1Signals,
        verdicts: merged.verdicts,
        discardedCount,
        system1: system1Summary,
        system2: {
          mode: "off",
          invoked: false,
          model: null,
          effort: null,
          confirmedFails: 0,
          dismissedFalsePositives: [],
          turnInjectedTo: null,
          error: null,
        },
      };
      const alertLines = this.buildAlertLines({
        room: input.room,
        member: input.member,
        gate: input.snapshot.gate,
        verdicts: merged.verdicts,
        turnId: input.snapshot.turnId,
        headSha: input.snapshot.headSha,
        alertKey: null,
        dedupeKey: input.dedupeKey,
        timestamp,
        secret: input.apiKey,
      });
      if (alertLines.length > 0) {
        await this.appendLedgerLines(input.room, alertLines);
      }
      return offEvent;
    }

    // Build combined flagged candidates for System 2 (System 1 flagged + any concrete Layer-1 FAIL checkIds).
    const flaggedForSystem2: DecisionCheckEvaluation[] = [...batch.flaggedChecks];
    const flaggedSet = new Set(flaggedForSystem2.map((c) => c.checkId));
    for (const sig of layer1DeterministicFails) {
      if (!flaggedSet.has(sig.checkId)) {
        flaggedSet.add(sig.checkId);
        flaggedForSystem2.push({
          checkId: sig.checkId,
          suite: sig.suite,
          kind: "predicate",
          probability: 1,
          selectedOption: null,
          score: null,
          tier: "escalate",
          flagged: true,
          refused: false,
        });
      }
    }

    // Stage 2: Strong Reasoning Verifier (Opus / Neon at `high`+ effort) filters FPs & extracts primary evidence.
    const sys2 = await runSystem2Verifier({
      home: this.home,
      root: this.root,
      manifest: this.manifest,
      snapshot: input.snapshot,
      allRules: input.rules,
      flaggedChecks: flaggedForSystem2,
      warnChecks: batch.warnChecks,
      urgencyScore: batch.urgencyScore,
      layer0Facts,
      system2Config: input.system2Cfg,
      runner: this.system2Runner,
      timeoutMs: this.system2TimeoutMs ?? this.judgeTimeoutMs,
      secret: input.apiKey,
    });

    const merged = mergeRadarVerdicts(input.snapshot.layer1Signals, sys2.verdicts, {
      dismissedFalsePositives: sys2.dismissedFalsePositives,
    });
    const verdicts = merged.verdicts;
    const sys2DegradedDiscarded =
      sys2.mode === "degraded" && sys2.verdicts.length === 0 ? batch.flaggedChecks.length : 0;
    const discardedCount = sys2.discardedCount + merged.discardedCount + sys2DegradedDiscarded;
    const escalation = evaluateSignalOnlyEscalation(verdicts);

    let alertKey: string | null = null;
    if (escalation.emitAlertCard) {
      alertKey = `radar:${input.snapshot.gate}:${input.member.id}:${input.snapshot.turnId ?? input.snapshot.headSha ?? "none"}`;
      const failLines = escalation.failVerdicts
        .slice(0, 4)
        .map((v) => `[${v.checkId}] ${v.evidence}${v.recommendation ? ` -> ${v.recommendation}` : ""}`)
        .join(" | ");
      await this.emitCoordinatorAlertCard(
        input.room,
        input.member,
        {
          key: alertKey,
          kind: "scope-drift",
          title: `Radar FAIL (${input.snapshot.gate} · ${input.member.role})`,
          detail: scrub(failLines).slice(0, 600),
          since: this.now(),
        },
        input.paseo,
      );
    }

    // Strict Demon Invariant #2 (`signal_only_escalation`): ZERO prompt/turn injection anywhere.
    const system2Summary: RadarSystem2Summary = {
      mode: input.system2Cfg.mode,
      invoked: sys2.invoked,
      model: sys2.model,
      effort: sys2.effort,
      confirmedFails: escalation.failVerdicts.length,
      dismissedFalsePositives: sys2.dismissedFalsePositives,
      turnInjectedTo: null,
      error: sys2.error,
    };

    const summary = escalation.silent
      ? ""
      : scrub(
          sys2.summary ||
            escalation.actionableVerdicts
              .slice(0, 3)
              .map((v) => `${v.checkId}:${v.status}`)
              .join(", "),
        );

    const timestamp = new Date(this.now()).toISOString();
    const event: RadarEvent = {
      version: 1,
      id: `radar-${randomUUID().slice(0, 12)}`,
      at: timestamp,
      dedupeKey: input.dedupeKey,
      gate: input.snapshot.gate,
      roomId: input.room.id,
      agentId: input.member.id,
      role: input.member.role,
      turnId: input.snapshot.turnId,
      headSha: input.snapshot.headSha,
      overallStatus: escalation.overallStatus,
      maxUrgency: escalation.maxUrgency,
      judgeMode: sys2.mode,
      judgeModel: sys2.model ?? `${batch.adapter}/${batch.model}`,
      judgeError: sys2.error,
      escalated: escalation.escalate,
      alertKey,
      summary,
      layer1Signals: input.snapshot.layer1Signals,
      verdicts,
      discardedCount,
      system1: system1Summary,
      system2: system2Summary,
    };

    const alertLines = this.buildAlertLines({
      room: input.room,
      member: input.member,
      gate: input.snapshot.gate,
      verdicts,
      turnId: input.snapshot.turnId,
      headSha: input.snapshot.headSha,
      alertKey,
      dedupeKey: input.dedupeKey,
      timestamp,
      secret: input.apiKey,
    });
    if (alertLines.length > 0) {
      await this.appendLedgerLines(input.room, alertLines);
    }
    return event;
  }

  private resolveCoordinators(room: RoomRecord, member: MemberRecord): MemberRecord[] {
    const roomCoordinators = this.store
      .members(room.id)
      .filter((candidate) => !candidate.archivedAt && isDirectorRole(candidate.role));
    if (roomCoordinators.length > 0) return roomCoordinators;

    const chain = new Set(decisionChain(this.store, member.id));
    const allCoordinators = this.store
      .members()
      .filter((candidate) => !candidate.archivedAt && isDirectorRole(candidate.role));
    const chainCoordinators = allCoordinators.filter((candidate) => chain.has(candidate.id));
    if (chainCoordinators.length > 0) return chainCoordinators;
    const globalDirectors = allCoordinators.filter((candidate) => candidate.role === "director");
    return globalDirectors.length > 0 ? globalDirectors : allCoordinators;
  }

  private buildAlertLine(input: {
    room: RoomRecord;
    member: MemberRecord;
    gate: RadarGateName;
    verdict: RadarCheckVerdictRecord;
    turnId: string | null;
    headSha: string | null;
    alertKey: string | null;
    dedupeKey: string;
    timestamp?: string;
    secret?: string | null;
  }): RadarAlertLineRecord {
    const scrub = (text: string) => redactObserverSecret(text, input.secret);
    const ruleId = normalizeRadarRuleId(input.verdict.checkId);
    const severity = input.verdict.status === "FAIL" ? "FAIL" : "WARN";
    const source =
      input.verdict.source === "layer1" ||
      input.verdict.source === "layer2" ||
      input.verdict.source === "system2"
        ? input.verdict.source
        : "layer2";
    return RadarAlertLine.parse({
      version: 2,
      kind: "radar_alert",
      eventId: `radar-${randomUUID().slice(0, 12)}`,
      timestamp: input.timestamp ?? new Date(this.now()).toISOString(),
      roomId: input.room.id,
      targetAgentId: input.member.id,
      targetRole: input.member.role,
      gate: input.gate,
      suite: RADAR_RULE_BY_ID.get(ruleId)?.suite ?? input.verdict.suite,
      ruleId,
      severity,
      critical: severity === "FAIL" && isCriticalHardBlockRule(ruleId),
      urgency: input.verdict.urgency,
      evidence: scrub(input.verdict.evidence.trim()),
      recommendation: scrub(input.verdict.recommendation.trim()).slice(0, 400),
      source,
      turnId: input.turnId,
      headSha: input.headSha,
      alertKey: input.alertKey,
      dedupeKey: input.dedupeKey,
    });
  }

  private buildAlertLines(input: {
    room: RoomRecord;
    member: MemberRecord;
    gate: RadarGateName;
    verdicts: readonly RadarCheckVerdictRecord[];
    turnId: string | null;
    headSha: string | null;
    alertKey: string | null;
    dedupeKey: string;
    timestamp: string;
    secret?: string | null;
  }): RadarAlertLineRecord[] {
    const lines: RadarAlertLineRecord[] = [];
    for (const verdict of input.verdicts) {
      if (verdict.status !== "WARN" && verdict.status !== "FAIL") continue;
      const ruleId = normalizeRadarRuleId(verdict.checkId);
      lines.push(
        this.buildAlertLine({
          room: input.room,
          member: input.member,
          gate: input.gate,
          verdict,
          turnId: input.turnId,
          headSha: input.headSha,
          alertKey: input.alertKey,
          dedupeKey: `${input.dedupeKey}:${ruleId}`,
          timestamp: input.timestamp,
          secret: input.secret,
        }),
      );
    }
    return lines;
  }

  /**
   * Append validated flat v2 JSONL records atomically with owner-only permissions (0700 dir / 0600 file).
   */
  private async appendLedgerLines(room: RoomRecord, lines: readonly RadarLedgerLineRecord[]): Promise<void> {
    if (this.store.readOnly || lines.length === 0) return;
    const validated = lines.map((line) => RadarLedgerLine.parse(line));
    const serialized = `${validated.map((line) => JSON.stringify(line)).join("\n")}\n`;
    const path = radarLedgerPath(room);
    const previous = this.ledgerQueues.get(path) ?? Promise.resolve();
    const next = previous
      .catch(() => undefined)
      .then(async () => {
        await assertNoLinks(path);
        await mkdir(dirname(path), { recursive: true, mode: 0o700 });
        const existing = await readFile(path, "utf8").catch((err) => {
          if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return "";
          throw err;
        });
        const temp = `${path}.${randomUUID()}.tmp`;
        try {
          await writeFile(temp, `${existing}${serialized}`, { mode: 0o600, flag: "wx" });
          await rename(temp, path);
        } finally {
          await rm(temp, { force: true }).catch(() => undefined);
        }
      })
      .finally(() => {
        if (this.ledgerQueues.get(path) === next) this.ledgerQueues.delete(path);
      });
    this.ledgerQueues.set(path, next);
    await next;
  }

  /**
   * Emit a deduplicated 0-token `alliance-alert` timeline card onto the room's root coordinator
   * (`director` OR legacy `hq`), falling back to global root coordinator if none lives in the child repo room.
   * NEVER calls `send` (zero wakeups, zero steering).
   */
  private async emitCoordinatorAlertCard(
    room: RoomRecord,
    member: MemberRecord,
    alert: LiveActivityAlert,
    paseo: PaseoApi | null,
  ): Promise<void> {
    const buffered = this.alertBuffer.get(member.id) ?? [];
    if (!buffered.some((item) => item.key === alert.key)) {
      this.alertBuffer.set(member.id, [...buffered.slice(-31), alert]);
    }

    if (!paseo || this.store.readOnly) return;

    const targets = this.resolveCoordinators(room, member);

    for (const coordinator of targets) {
      const fresh = this.store.member(coordinator.id);
      if (!fresh || fresh.archivedAt) continue;
      const seen = new Set(fresh.alertCards ?? []);
      if (seen.has(alert.key)) continue;
      const ref = paseo.agents.ref(coordinator.id);
      const append = ref?.timeline?.append;
      if (typeof append !== "function") continue;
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
            memberId: member.id,
            roomId: room.id,
            since: alert.since,
          },
        });
        seen.add(alert.key);
        this.store.updateMember(coordinator.id, { alertCards: [...seen].slice(-128) });
      } catch {
        /* Timeline append is advisory; never fail radar evaluation. */
      }
    }
  }

  private async fetchTimelineEntries(
    paseo: PaseoApi,
    agentId: string,
    limit: number,
  ): Promise<TimelineEntryLike[]> {
    try {
      const page = await paseo.agents.ref(agentId).timeline.refetch({
        direction: "tail",
        limit,
        projection: "canonical",
      });
      if (page.error || page.gap) return [];
      return page.entries as TimelineEntryLike[];
    } catch {
      return [];
    }
  }
}
