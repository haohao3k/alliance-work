import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, realpath, rename, writeFile } from "node:fs/promises";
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
  type RadarCheckVerdictRecord,
  type RadarEvent,
  RadarEventRecord,
  type RadarGateName,
  type RadarLayer1SignalRecord,
  type RadarSnapshotRecord,
  type RadarSoftGateResultRecord,
} from "../shared/radar-contracts";
import type { LiveActivityAlert } from "./activity-monitor";
import { decisionChain } from "./authority";
import { REQUEST_UNKNOWN } from "./instructions";
import { assertNoLinks } from "./profile-integrity.mjs";
import { type RadarJudgeManifest, type RadarJudgeRunner, runRadarJudge } from "./radar-judge";
import {
  enforceEvidenceBoundVerdicts,
  evaluateSignalOnlyEscalation,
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
  now?: () => number;
  judgeTimeoutMs?: number;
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

/** Merge Layer 1 deterministic verdicts and Layer 2 LLM verdicts without allowing LLM to erase concrete Layer 1 FAILs. */
export function mergeRadarVerdicts(
  layer1Signals: readonly RadarLayer1SignalRecord[],
  layer2Verdicts: readonly RadarCheckVerdictRecord[],
): RadarCheckVerdictRecord[] {
  const merged = new Map<string, RadarCheckVerdictRecord>();

  for (const signal of layer1Signals) {
    const existing = merged.get(signal.checkId);
    const candidate: RadarCheckVerdictRecord = {
      checkId: signal.checkId,
      suite: RADAR_RULE_BY_ID.get(signal.checkId)?.suite ?? signal.suite,
      status: signal.status,
      urgency: signal.urgency,
      evidence: redact(signal.evidence),
      recommendation: redact(signal.recommendation),
      source: "layer1",
      ...(signal.verificationStep ? { verificationStep: redact(signal.verificationStep) } : {}),
    };
    if (!existing || VERDICT_RANK[candidate.status] > VERDICT_RANK[existing.status]) {
      merged.set(signal.checkId, candidate);
    }
  }

  for (const verdict of layer2Verdicts) {
    const existing = merged.get(verdict.checkId);
    if (!existing) {
      merged.set(verdict.checkId, verdict);
      continue;
    }
    if (VERDICT_RANK[verdict.status] > VERDICT_RANK[existing.status]) {
      merged.set(verdict.checkId, {
        ...verdict,
        evidence: verdict.evidence || existing.evidence,
      });
    } else if (VERDICT_RANK[verdict.status] === VERDICT_RANK[existing.status]) {
      merged.set(verdict.checkId, {
        ...existing,
        urgency: Math.max(existing.urgency, verdict.urgency),
        recommendation: verdict.recommendation || existing.recommendation,
      });
    }
  }

  return enforceEvidenceBoundVerdicts([...merged.values()]);
}

export function radarLedgerPath(room: Pick<RoomRecord, "artifacts">): string {
  return join(room.artifacts, "radar", "events.jsonl");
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
 * Alliance Work Radar Engine v0.3.2 (PA1 Stateless 1-Shot Judge inside Paseo plugin daemon).
 *
 * Hard guarantees enforced in code:
 * - ZERO auto-spawn of Supervisor sessions.
 * - ZERO `send` / steering calls to Lead, Peer, or Lens (strictly read-only snapshots).
 * - Code-enforced `evidence_bound_verdict` (unanchored FAIL -> UNVERIFIED_RISK).
 * - Code-enforced `signal_only_escalation` (clean PASS -> silent log only, zero alert cards/notices).
 * - Atomic owner-only (0600/0700) JSONL persistence at `<allianceHome>/rooms/<roomId>/radar/events.jsonl`.
 * - Soft Accept Gate: surfaces findings & alert cards without ever hard-blocking `accept`.
 * - Full compatibility with both `director` and legacy `hq` root coordinators.
 */
export class RadarEngine {
  private readonly home: string;
  private readonly root: string;
  private readonly manifest?: RadarJudgeManifest | null;
  private judgeRunner?: RadarJudgeRunner | null;
  private readonly now: () => number;
  private readonly judgeTimeoutMs?: number;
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
    this.now = options.now ?? Date.now;
    this.judgeTimeoutMs = options.judgeTimeoutMs;
  }

  /** Replace or inject the stateless 1-shot LLM judge runner (used for tests or custom backends). */
  setJudgeRunner(runner: RadarJudgeRunner | null | undefined) {
    this.judgeRunner = runner ?? null;
  }

  /** Pending deduplicated FAIL alerts for root coordinator timeline cards (consumed by watcher fallback too). */
  pendingAlerts(agentId: string): readonly LiveActivityAlert[] {
    return this.alertBuffer.get(agentId) ?? [];
  }

  /** Read persisted radar events for a room (optionally filtered by agentId). */
  async readEvents(
    roomId: string,
    options: { agentId?: string; limit?: number } = {},
  ): Promise<RadarEvent[]> {
    let room: RoomRecord;
    try {
      room = this.store.room(roomId);
    } catch {
      return [];
    }
    const path = radarLedgerPath(room);
    const text = await readFile(path, "utf8").catch((err) => {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return "";
      throw err;
    });
    if (!text.trim()) return [];
    const events: RadarEvent[] = [];
    for (const line of text.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = RadarEventRecord.safeParse(JSON.parse(trimmed));
        if (!parsed.success) continue;
        if (options.agentId && parsed.data.agentId !== options.agentId) continue;
        events.push(parsed.data);
      } catch {
        /* Ignore malformed trailing/corrupted lines cleanly. */
      }
    }
    const limit = options.limit ?? 200;
    return events.slice(-limit);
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
      });
    });
  }

  /**
   * Gate 4 (`accept` Soft Gate — v0.3.2):
   * Surfaces active Radar FAIL / WARN / UNVERIFIED_RISK findings in `memberAcceptCheck` and `memberDisposition`,
   * emits deduplicated `alliance-alert` card to room root coordinator (`director` / `hq`) on FAIL,
   * logs the evaluation in `radar/events.jsonl`, and NEVER hard-blocks `accept`.
   */
  async evaluateAcceptSoftGate(input: {
    agentId: string;
    checkout?: string;
    candidate?: string;
    paseo?: PaseoApi | null;
    gitDiffOverride?: string | null;
  }): Promise<RadarSoftGateResultRecord> {
    const cleanResult: RadarSoftGateResultRecord = {
      ok: true,
      blocked: false,
      warnings: [],
      failCount: 0,
      warnCount: 0,
      unverifiedCount: 0,
      alertKey: null,
    };
    if (this.closed) return cleanResult;

    const member = this.store.member(input.agentId);
    if (!member) return cleanResult;
    const room = this.safeRoom(member.roomId);
    if (!room) return cleanResult;

    const checkout = input.checkout ?? member.cwd ?? room.cwd;
    const headSha = await readGitHeadSha(checkout);
    const existingEvents = await this.readEvents(room.id, { agentId: member.id, limit: 100 });

    // Pick the latest relevant event per gate (matching current headSha or non-SHA-bound gates).
    const latestByGate = new Map<RadarGateName, RadarEvent>();
    for (const event of existingEvents) {
      if (event.gate === "accept") continue;
      if (headSha && event.headSha && event.headSha !== headSha) continue;
      latestByGate.set(event.gate, event);
    }

    // Run fast 0-token Layer 1 checks on current state/diff if no handback/diff evaluation exists for this headSha.
    const freshSignals: RadarLayer1SignalRecord[] = [];
    const effortSignal = detectEffortFloorSignal(member);
    if (effortSignal) freshSignals.push(effortSignal);
    freshSignals.push(...(await detectOwnershipContentionSignals(this.store, member)));

    const hasDiffScan = latestByGate.has("handback") || latestByGate.has("diff");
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
    for (const [gate, event] of latestByGate) {
      for (const verdict of event.verdicts) {
        if (verdict.status === "PASS") continue;
        const prev = activeVerdicts.get(verdict.checkId);
        if (!prev || VERDICT_RANK[verdict.status] >= VERDICT_RANK[prev.verdict.status]) {
          activeVerdicts.set(verdict.checkId, { gate, verdict });
        }
      }
    }
    for (const verdict of mergeRadarVerdicts(freshSignals, [])) {
      if (verdict.status === "PASS") continue;
      const prev = activeVerdicts.get(verdict.checkId);
      if (!prev || VERDICT_RANK[verdict.status] >= VERDICT_RANK[prev.verdict.status]) {
        activeVerdicts.set(verdict.checkId, { gate: "accept", verdict });
      }
    }

    const collectedVerdicts = enforceEvidenceBoundVerdicts(
      [...activeVerdicts.values()].map((entry) => entry.verdict),
    );
    const escalation = evaluateSignalOnlyEscalation(collectedVerdicts);

    const warnings = [...activeVerdicts.values()].map(({ gate, verdict }) => {
      const enforced = collectedVerdicts.find((item) => item.checkId === verdict.checkId) ?? verdict;
      const ev = enforced.evidence ? ` — ${enforced.evidence}` : "";
      const rec = enforced.recommendation ? ` (${enforced.recommendation})` : "";
      return `[Radar ${enforced.status} · ${gate} · ${enforced.checkId}]${ev}${rec}`;
    });

    const failCount = collectedVerdicts.filter((v) => v.status === "FAIL").length;
    const warnCount = collectedVerdicts.filter((v) => v.status === "WARN").length;
    const unverifiedCount = collectedVerdicts.filter((v) => v.status === "UNVERIFIED_RISK").length;

    let alertKey: string | null = null;
    if (escalation.emitAlertCard) {
      alertKey = `radar:accept:${member.id}:${headSha ?? member.lastTurnId ?? "current"}`;
      const detail = warnings.slice(0, 4).join(" | ").slice(0, 600);
      await this.emitCoordinatorAlertCard(
        room,
        member,
        {
          key: alertKey,
          kind: "scope-drift",
          title: `Radar FAIL (accept · ${member.role})`,
          detail: redact(detail),
          since: this.now(),
        },
        input.paseo ?? null,
      );
    }

    // Record accept-gate evaluation in JSONL ledger.
    const acceptEvent: RadarEvent = {
      version: 1,
      id: `radar-${randomUUID().slice(0, 12)}`,
      at: new Date(this.now()).toISOString(),
      dedupeKey: `accept:${member.id}:${headSha ?? input.candidate ?? "none"}`,
      gate: "accept",
      roomId: room.id,
      agentId: member.id,
      role: member.role,
      turnId: member.lastTurnId ?? null,
      headSha,
      overallStatus: escalation.overallStatus,
      maxUrgency: escalation.maxUrgency,
      judgeMode: "layer1-only",
      judgeModel: null,
      judgeError: null,
      escalated: escalation.escalate,
      alertKey,
      summary:
        warnings.length > 0
          ? `Soft accept gate surfaced ${failCount} FAIL, ${warnCount} WARN, ${unverifiedCount} UNVERIFIED_RISK finding(s).`
          : "",
      layer1Signals: freshSignals,
      verdicts: collectedVerdicts,
    };
    await this.appendLedger(room, acceptEvent);

    return {
      ok: true,
      blocked: false,
      warnings,
      failCount,
      warnCount,
      unverifiedCount,
      alertKey,
    };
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
  }): Promise<RadarEvent> {
    const judgeOutcome = await runRadarJudge({
      home: this.home,
      root: this.root,
      manifest: this.manifest,
      snapshot: input.snapshot,
      rules: input.rules,
      runner: this.judgeRunner,
      timeoutMs: this.judgeTimeoutMs,
    });

    const verdicts = mergeRadarVerdicts(input.snapshot.layer1Signals, judgeOutcome.verdicts);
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

    const event: RadarEvent = {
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
    };

    await this.appendLedger(input.room, event);
    return event;
  }

  /**
   * Append one redacted JSONL event record atomically with owner-only permissions (0700 dir / 0600 file).
   */
  private async appendLedger(room: RoomRecord, event: RadarEvent): Promise<void> {
    if (this.store.readOnly) return;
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
        const serialized = `${JSON.stringify(event)}\n`;
        const temp = `${path}.${randomUUID()}.tmp`;
        await writeFile(temp, `${existing}${serialized}`, { mode: 0o600, flag: "wx" });
        await rename(temp, path);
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

    const roomCoordinators = this.store
      .members(room.id)
      .filter((candidate) => !candidate.archivedAt && isDirectorRole(candidate.role));

    let targets = roomCoordinators;
    if (targets.length === 0) {
      const chain = new Set(decisionChain(this.store, member.id));
      const allCoordinators = this.store
        .members()
        .filter((candidate) => !candidate.archivedAt && isDirectorRole(candidate.role));
      const chainCoordinators = allCoordinators.filter((candidate) => chain.has(candidate.id));
      const globalDirectors = allCoordinators.filter((candidate) => candidate.role === "director");
      targets =
        chainCoordinators.length > 0
          ? chainCoordinators
          : globalDirectors.length > 0
            ? globalDirectors
            : allCoordinators;
    }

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
