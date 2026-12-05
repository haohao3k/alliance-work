import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { lstat, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, extname, join, posix, relative, resolve } from "node:path";
import { promisify } from "node:util";
import type {
  ObserverScanChunkFindingRecord,
  ObserverScanRunInputRecord,
  ObserverScanRunOutputRecord,
  ObserverSweepChunkerName,
  ObserverSweepConfigRecord,
} from "../shared/observer-contracts";
import type { RadarCheckVerdictRecord, RadarSnapshotRecord } from "../shared/radar-contracts";
import {
  buildDecisionInput,
  buildDecisionQuestions,
  type DecisionFetch,
  type Layer0NumericFacts,
  runDecisionModelBatch,
  stripLogNoise,
} from "./decision-model";
import { detectSrcwalkBinary, readObserverRuntimeCredentials, redactObserverSecret } from "./observer-config";
import { assertNoLinks } from "./profile-integrity.mjs";
import { type RadarJudgeManifest, runSystem2Verifier, type System2VerifierRunner } from "./radar-judge";
import { DECISION_RADAR_RULES, evaluateSignalOnlyEscalation } from "./radar-rules";

const execFileAsync = promisify(execFile);

const SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  "out",
  "target",
  ".next",
  ".nuxt",
  "vendor",
  ".runtime",
  "coverage",
  "__pycache__",
  ".venv",
  "venv",
  ".tox",
  ".mypy_cache",
  ".pytest_cache",
]);

const SOURCE_EXTENSIONS = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".py", ".go", ".rs"]);

const MAX_DISCOVERED_FILES = 600;
const SRCWALK_DEPS_CAP = 60;
const SRCWALK_TIMEOUT_MS = 8_000;

export interface ObserverSweepChunk {
  id: string;
  files: string[];
  bytes: number;
  content: string;
  lineCount: number;
  addedSkipTokens: number;
}

export interface DependencyChunkResult {
  chunker: ObserverSweepChunkerName;
  totalFiles: number;
  chunks: ObserverSweepChunk[];
}

function toPosix(relPath: string): string {
  return relPath.split("\\").join("/");
}

/** Recursively discover regular source files under `repoPath`, ignoring build/vendor/git dirs & symlinks. */
export async function discoverRepoSourceFiles(
  repoPath: string,
  maxFiles: number = MAX_DISCOVERED_FILES,
): Promise<string[]> {
  const root = resolve(repoPath);
  const discovered: string[] = [];

  async function walk(dir: string) {
    if (discovered.length >= maxFiles) return;
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (discovered.length >= maxFiles) return;
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        await walk(join(dir, entry.name));
        continue;
      }
      if (!entry.isFile()) continue;
      const ext = extname(entry.name).toLowerCase();
      if (!SOURCE_EXTENSIONS.has(ext)) continue;
      const full = join(dir, entry.name);
      const rel = toPosix(relative(root, full));
      if (!rel || rel.startsWith("..")) continue;
      discovered.push(rel);
    }
  }

  await walk(root);
  return discovered;
}

/** Parse local import targets for TS/JS, Go, and Python source files. */
export function extractLocalImports(
  relPath: string,
  source: string,
  knownFiles: ReadonlySet<string>,
): string[] {
  const ext = extname(relPath).toLowerCase();
  const dir = posix.dirname(relPath);
  const targets = new Set<string>();

  const tryResolveRelative = (specifier: string) => {
    const joined = posix.normalize(dir === "." ? specifier : posix.join(dir, specifier));
    const candidates = [
      joined,
      `${joined}.ts`,
      `${joined}.tsx`,
      `${joined}.js`,
      `${joined}.jsx`,
      `${joined}.mjs`,
      `${joined}.cjs`,
      `${joined}/index.ts`,
      `${joined}/index.tsx`,
      `${joined}/index.js`,
      `${joined}/index.mjs`,
    ];
    // Handle TS ESM imports that write `./foo.js` pointing at `./foo.ts`.
    if (joined.endsWith(".js") || joined.endsWith(".jsx")) {
      const stem = joined.replace(/\.jsx?$/, "");
      candidates.push(`${stem}.ts`, `${stem}.tsx`);
    }
    for (const candidate of candidates) {
      if (knownFiles.has(candidate) && candidate !== relPath) {
        targets.add(candidate);
        return;
      }
    }
  };

  if ([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"].includes(ext)) {
    const re =
      /(?:import|export)\s+(?:[\s\S]*?\s+from\s+)?["'](\.[^"']+)["']|(?:require|import)\s*\(\s*["'](\.[^"']+)["']\s*\)/g;
    for (const match of source.matchAll(re)) {
      const spec = match[1] ?? match[2];
      if (spec) tryResolveRelative(spec);
    }
  } else if (ext === ".py") {
    for (const match of source.matchAll(/^\s*from\s+(\.{1,3}[A-Za-z0-9_.]*|[A-Za-z0-9_.]+)\s+import\b/gm)) {
      const mod = match[1];
      if (!mod) continue;
      if (mod.startsWith(".")) {
        const dots = mod.match(/^\.+/)?.[0].length ?? 1;
        const rest = mod.slice(dots).replace(/\./g, "/");
        let baseDir = dir;
        for (let i = 1; i < dots; i++) baseDir = posix.dirname(baseDir);
        const rel = rest ? posix.join(baseDir, rest) : baseDir;
        for (const cand of [`${rel}.py`, `${rel}/__init__.py`]) {
          const norm = posix.normalize(cand);
          if (knownFiles.has(norm) && norm !== relPath) targets.add(norm);
        }
      } else {
        const asPath = mod.replace(/\./g, "/");
        for (const cand of [`${asPath}.py`, `${asPath}/__init__.py`]) {
          if (knownFiles.has(cand) && cand !== relPath) targets.add(cand);
        }
      }
    }
    for (const match of source.matchAll(/^\s*import\s+([A-Za-z0-9_.,\s]+)/gm)) {
      for (const part of match[1].split(",")) {
        const name = part
          .trim()
          .split(/\s+as\s+/)[0]
          ?.trim();
        if (!name) continue;
        const asPath = name.replace(/\./g, "/");
        for (const cand of [`${asPath}.py`, `${asPath}/__init__.py`]) {
          if (knownFiles.has(cand) && cand !== relPath) targets.add(cand);
        }
      }
    }
  } else if (ext === ".go") {
    const quoted = [...source.matchAll(/^\s*(?:import\s+)?(?:[A-Za-z0-9_.]+\s+)?"([^"]+)"/gm)];
    for (const match of quoted) {
      const pkg = match[1];
      if (!pkg) continue;
      const tail = pkg.split("/").slice(-2).join("/");
      const last = pkg.split("/").at(-1) ?? "";
      for (const known of knownFiles) {
        if (!known.endsWith(".go") || known === relPath) continue;
        const knownDir = posix.dirname(known);
        if (
          knownDir === pkg ||
          knownDir.endsWith(`/${tail}`) ||
          knownDir === last ||
          knownDir.endsWith(`/${last}`)
        ) {
          targets.add(known);
        }
      }
    }
  }

  return [...targets];
}

/** Parse real `srcwalk deps <file>` text output (or JSON fixture output) into local neighbor paths. */
export function parseSrcwalkDepsOutput(stdout: string, knownFiles: ReadonlySet<string>): string[] {
  const trimmed = stdout.trim();
  if (!trimmed) return [];

  // Support optional JSON format for structured wrappers / test fixtures.
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      const neighbors = new Set<string>();
      const pushPath = (value: unknown) => {
        if (typeof value !== "string") return;
        const norm = toPosix(value.trim().replace(/:\d+.*$/, ""));
        if (knownFiles.has(norm)) neighbors.add(norm);
      };
      if (Array.isArray(parsed)) {
        for (const item of parsed) pushPath(item);
      } else if (parsed && typeof parsed === "object") {
        const obj = parsed as Record<string, unknown>;
        for (const key of ["uses", "usedBy", "used_by", "dependencies", "dependents", "neighbors", "files"]) {
          const arr = obj[key];
          if (Array.isArray(arr)) {
            for (const item of arr) pushPath(item);
          }
        }
      }
      if (neighbors.size > 0) return [...neighbors];
    } catch {
      /* Fall through to standard srcwalk text parser. */
    }
  }

  const neighbors = new Set<string>();
  let inLocalSection = false;
  let currentDir = "";

  for (const rawLine of trimmed.split("\n")) {
    if (rawLine.startsWith("## ")) {
      const heading = rawLine.slice(3).trim().toLowerCase();
      inLocalSection =
        heading.startsWith("uses (local)") || heading === "used by" || heading.startsWith("used by (");
      currentDir = "";
      continue;
    }
    if (!inLocalSection) continue;
    const stripped = rawLine.trim();
    if (!stripped || stripped === "(none)" || stripped.startsWith(">") || stripped.startsWith("[~")) {
      continue;
    }

    if (!rawLine.startsWith(" ") && !rawLine.startsWith("\t")) {
      if (stripped === "(root)" || stripped === "(root files)") {
        currentDir = "";
      } else if (stripped.endsWith("/")) {
        currentDir = stripped.replace(/\/+$/, "");
      } else {
        const token = stripped.split(/\s+/)[0]?.replace(/:\d+.*$/, "") ?? "";
        const norm = toPosix(token);
        if (knownFiles.has(norm)) neighbors.add(norm);
      }
      continue;
    }

    const token = stripped.split(/\s+/)[0]?.replace(/:\d+.*$/, "") ?? "";
    if (!token) continue;
    const candidate = toPosix(currentDir ? `${currentDir}/${token}` : token);
    if (knownFiles.has(candidate)) {
      neighbors.add(candidate);
    } else if (knownFiles.has(toPosix(token))) {
      neighbors.add(toPosix(token));
    }
  }

  return [...neighbors];
}

/** Cluster files by BFS traversal over the undirected dependency graph, respecting file & byte caps. */
async function packGraphIntoChunks(input: {
  repoPath: string;
  files: readonly string[];
  adjacency: ReadonlyMap<string, ReadonlySet<string>>;
  maxChunks: number;
  maxFilesPerChunk: number;
  maxChunkBytes: number;
  secret?: string | null;
}): Promise<ObserverSweepChunk[]> {
  const root = resolve(input.repoPath);
  const contents = new Map<string, string>();
  const readSource = async (rel: string): Promise<string> => {
    const cached = contents.get(rel);
    if (cached !== undefined) return cached;
    const full = join(root, rel);
    const info = await lstat(full).catch(() => null);
    if (!info?.isFile()) {
      contents.set(rel, "");
      return "";
    }
    const raw = await readFile(full, "utf8").catch(() => "");
    contents.set(rel, raw);
    return raw;
  };

  // Order seeds by descending degree (most connected files first) for coherent dependency clusters.
  const orderedSeeds = [...input.files].sort((a, b) => {
    const degDiff = (input.adjacency.get(b)?.size ?? 0) - (input.adjacency.get(a)?.size ?? 0);
    return degDiff !== 0 ? degDiff : a.localeCompare(b);
  });

  const visited = new Set<string>();
  const chunks: ObserverSweepChunk[] = [];
  const skipRe =
    /\b(?:test|it|describe|suite)\.(?:skip|todo|only)\s*\(|\{\s*skip\s*:\s*true\b|\bpytest\.mark\.skip\b|\bt\.Skip\s*\(|@ts-ignore\b|@ts-nocheck\b|eslint-disable\b/g;

  for (const seed of orderedSeeds) {
    if (chunks.length >= input.maxChunks) break;
    if (visited.has(seed)) continue;

    // BFS within this file's dependency neighborhood, packing into a bounded chunk.
    const queue: string[] = [seed];
    const chunkFiles: string[] = [];
    const formattedParts: string[] = [];
    let chunkBytes = 0;
    let totalLines = 0;
    let skipCount = 0;

    while (queue.length > 0 && chunkFiles.length < input.maxFilesPerChunk) {
      const current = queue.shift() as string;
      if (visited.has(current)) continue;

      const raw = await readSource(current);
      const cleaned = stripLogNoise(raw, input.secret);
      const numberedLines = cleaned.split("\n").map((line, i) => `${i + 1}: ${line}`);
      let section = `// === FILE: ${current} ===\n${numberedLines.join("\n")}\n`;
      let sectionBytes = Buffer.byteLength(section, "utf8");

      if (chunkFiles.length > 0 && chunkBytes + sectionBytes > input.maxChunkBytes) {
        // Leave this file for a subsequent chunk so we strictly respect `maxChunkBytes`.
        continue;
      }
      if (chunkFiles.length === 0 && sectionBytes > input.maxChunkBytes) {
        const suffix = "\n// ...[truncated to maxChunkBytes]\n";
        const budget = Math.max(256, input.maxChunkBytes - Buffer.byteLength(suffix, "utf8"));
        section = `${Buffer.from(section, "utf8").subarray(0, budget).toString("utf8")}${suffix}`;
        sectionBytes = Buffer.byteLength(section, "utf8");
      }

      visited.add(current);
      chunkFiles.push(current);
      formattedParts.push(section);
      chunkBytes += sectionBytes;
      totalLines += numberedLines.length;
      const matches = cleaned.match(skipRe);
      if (matches) skipCount += matches.length;

      const neighbors = [...(input.adjacency.get(current) ?? [])].sort();
      for (const nb of neighbors) {
        if (!visited.has(nb)) queue.push(nb);
      }
      // For isolated degree-0 files, co-pack unvisited degree-0 siblings in the same directory so
      // standalone files do not consume an entire `maxChunksPerSweep` slot each.
      if (queue.length === 0 && (input.adjacency.get(seed)?.size ?? 0) === 0) {
        const seedDir = posix.dirname(seed);
        for (const candidate of orderedSeeds) {
          if (
            !visited.has(candidate) &&
            (input.adjacency.get(candidate)?.size ?? 0) === 0 &&
            posix.dirname(candidate) === seedDir &&
            !queue.includes(candidate)
          ) {
            queue.push(candidate);
          }
        }
      }
    }

    if (chunkFiles.length > 0) {
      chunks.push({
        id: `chunk-${String(chunks.length + 1).padStart(2, "0")}`,
        files: chunkFiles,
        bytes: chunkBytes,
        content: formattedParts.join("\n"),
        lineCount: totalLines,
        addedSkipTokens: skipCount,
      });
    }
  }

  return chunks;
}

/**
 * Build dependency-clustered chunks for a repository using `srcwalk` when available,
 * with automatic fallback to the built-in TS/JS/Go/Python import-graph chunker.
 */
export async function buildDependencyChunks(input: {
  repoPath: string;
  sweepConfig: ObserverSweepConfigRecord;
  envPath?: string;
  secret?: string | null;
}): Promise<DependencyChunkResult> {
  const root = resolve(input.repoPath);
  const files = await discoverRepoSourceFiles(root);
  const knownFiles = new Set(files);
  if (files.length === 0) {
    return { chunker: "import-graph", totalFiles: 0, chunks: [] };
  }

  const adjacency = new Map<string, Set<string>>();
  for (const file of files) adjacency.set(file, new Set());

  const addEdge = (a: string, b: string) => {
    if (a === b || !knownFiles.has(a) || !knownFiles.has(b)) return;
    adjacency.get(a)?.add(b);
    adjacency.get(b)?.add(a);
  };

  let chunker: ObserverSweepChunkerName = "import-graph";
  const detected = await detectSrcwalkBinary(input.sweepConfig.srcwalkPath, input.envPath);

  if (detected.available && detected.path) {
    const srcwalkBin = detected.path;
    let srcwalkSucceeded = false;

    // 1. Check if srcwalk `overview` works cleanly (also allows structured JSON chunk fixtures).
    const overviewOut = await execFileAsync(srcwalkBin, ["overview", "--scope", root], {
      cwd: root,
      timeout: SRCWALK_TIMEOUT_MS,
      maxBuffer: 2 * 1024 * 1024,
    }).catch(() => null);

    if (overviewOut) {
      const trimmedOverview = overviewOut.stdout.trim();
      if (trimmedOverview.startsWith("{")) {
        try {
          const parsed = JSON.parse(trimmedOverview) as { chunks?: unknown };
          if (Array.isArray(parsed.chunks)) {
            for (const group of parsed.chunks) {
              if (!Array.isArray(group)) continue;
              const validGroup = group
                .filter((item): item is string => typeof item === "string")
                .map(toPosix)
                .filter((p) => knownFiles.has(p));
              for (let i = 1; i < validGroup.length; i++) {
                addEdge(validGroup[0], validGroup[i]);
              }
            }
            srcwalkSucceeded = true;
          }
        } catch {
          /* Standard text overview; proceed with `srcwalk deps` queries below. */
        }
      }

      if (!srcwalkSucceeded) {
        // Query `srcwalk deps <file> --scope <root>` on a bounded subset of files to build dependency clusters.
        const probeFiles = files.slice(0, Math.min(files.length, SRCWALK_DEPS_CAP));
        let okCount = 0;
        for (const rel of probeFiles) {
          const depsOut = await execFileAsync(srcwalkBin, ["deps", rel, "--scope", root], {
            cwd: root,
            timeout: SRCWALK_TIMEOUT_MS,
            maxBuffer: 1024 * 1024,
          }).catch(() => null);
          if (!depsOut) continue;
          okCount += 1;
          for (const neighbor of parseSrcwalkDepsOutput(depsOut.stdout, knownFiles)) {
            addEdge(rel, neighbor);
          }
        }
        srcwalkSucceeded = okCount > 0;
      }
    }

    if (srcwalkSucceeded) {
      chunker = "srcwalk";
    }
  }

  // Fallback (or fill remaining unprobed files beyond SRCWALK_DEPS_CAP) via built-in import-graph parser.
  if (chunker === "import-graph") {
    for (const rel of files) {
      const source = await readFile(join(root, rel), "utf8").catch(() => "");
      if (!source) continue;
      for (const target of extractLocalImports(rel, source, knownFiles)) {
        addEdge(rel, target);
      }
    }
  }

  const chunks = await packGraphIntoChunks({
    repoPath: root,
    files,
    adjacency,
    maxChunks: input.sweepConfig.maxChunksPerSweep,
    maxFilesPerChunk: input.sweepConfig.maxFilesPerChunk,
    maxChunkBytes: input.sweepConfig.maxChunkBytes,
    secret: input.secret,
  });

  return {
    chunker,
    totalFiles: files.length,
    chunks,
  };
}

function formatTimestampForFilename(nowMs: number): string {
  return new Date(nowMs).toISOString().replace(/[:.]/g, "-");
}

function sanitizeRepoSlug(repoPath: string): string {
  const base = basename(resolve(repoPath))
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return base || "repo";
}

async function writeReportAtomic(reportPath: string, content: string): Promise<void> {
  await assertNoLinks(reportPath);
  await mkdir(dirname(reportPath), { recursive: true, mode: 0o700 });
  const staged = `${reportPath}.${randomBytes(8).toString("hex")}.tmp`;
  try {
    await writeFile(staged, content, { mode: 0o600, flag: "wx" });
    await rename(staged, reportPath);
  } finally {
    await rm(staged, { force: true }).catch(() => undefined);
  }
}

export interface RunObserverSweepOptions {
  home: string;
  root: string;
  manifest?: RadarJudgeManifest | null;
  input?: ObserverScanRunInputRecord;
  defaultRepoPath?: string;
  isBusy?: () => Promise<boolean> | boolean;
  readOnly?: boolean;
  fetchFn?: DecisionFetch;
  system2Runner?: System2VerifierRunner | null;
  envPath?: string;
  now?: () => number;
}

export type ObserverSweepRunOutput = ObserverScanRunOutputRecord & {
  discardedCount: number;
};

/**
 * Run a bounded full-project dependency-chunked Observer sweep:
 * 1. Honor `idleOnly` cap when live dev agents are active (unless `force: true`).
 * 2. Cluster files with `srcwalk` (fallback: built-in TS/JS/Go/Python import-graph chunker) under quota caps.
 * 3. Triage each chunk with System 1 (`decision-radar` 11 typed questions — numeric probabilities only).
 * 4. Verify flagged chunks with System 2 Strong Reasoning Verifier (Opus / Neon) to extract primary evidence
 *    and dismiss false positives. Any unbacked `WARN`/`FAIL` is auto-discarded (`discardedCount`).
 * 5. Write detailed markdown report to `<allianceHome>/reports/observer-<repo>-<ts>.md` and return `<= 10`-line summary.
 */
export async function runObserverSweep(options: RunObserverSweepOptions): Promise<ObserverSweepRunOutput> {
  const now = options.now ?? Date.now;
  const repoPath = resolve(options.input?.path ?? options.defaultRepoPath ?? process.cwd());
  const creds = await readObserverRuntimeCredentials(options.home);
  const { config, apiKey } = creds;
  const scrub = (text: string) => redactObserverSecret(text, apiKey);

  const sweepConfig: ObserverSweepConfigRecord = {
    srcwalkPath: config.sweep.srcwalkPath,
    maxChunksPerSweep: options.input?.maxChunks ?? config.sweep.maxChunksPerSweep,
    maxFilesPerChunk: options.input?.maxFilesPerChunk ?? config.sweep.maxFilesPerChunk,
    maxChunkBytes: options.input?.maxChunkBytes ?? config.sweep.maxChunkBytes,
    idleOnly: config.sweep.idleOnly,
  };

  if (sweepConfig.idleOnly && !options.input?.force && options.isBusy) {
    const busy = await options.isBusy();
    if (busy) {
      const reason =
        "Paused observer sweep: live dev agent(s) are active (idleOnly=true). Re-run when idle or pass force=true.";
      return {
        ok: true,
        skippedReason: reason,
        repoPath,
        chunker: "import-graph",
        totalFilesScanned: 0,
        chunksEvaluated: 0,
        chunksFlaggedBySystem1: 0,
        chunksVerifiedBySystem2: 0,
        confirmedFailCount: 0,
        dismissedFpCount: 0,
        unverifiedCount: 0,
        warnCount: 0,
        discardedCount: 0,
        reportPath: null,
        summaryLines: [reason],
        findings: [],
      };
    }
  }

  if (!config.system1.enabled || !config.system1.endpoint.trim() || !config.system1.model.trim()) {
    const reason =
      "System 1 Decision Model is disabled or unconfigured. Enable and configure it in Observer settings before running a sweep.";
    return {
      ok: false,
      skippedReason: reason,
      repoPath,
      chunker: "import-graph",
      totalFilesScanned: 0,
      chunksEvaluated: 0,
      chunksFlaggedBySystem1: 0,
      chunksVerifiedBySystem2: 0,
      confirmedFailCount: 0,
      dismissedFpCount: 0,
      unverifiedCount: 0,
      warnCount: 0,
      discardedCount: 0,
      reportPath: null,
      summaryLines: [reason],
      findings: [],
    };
  }

  const chunked = await buildDependencyChunks({
    repoPath,
    sweepConfig,
    envPath: options.envPath,
    secret: apiKey,
  });

  const questions = buildDecisionQuestions(DECISION_RADAR_RULES);
  const findings: ObserverScanChunkFindingRecord[] = [];
  const reportDetails: Array<{
    chunkId: string;
    files: string[];
    status: string;
    flaggedText: string[];
    verdicts: RadarCheckVerdictRecord[];
    dismissed: string[];
    summary: string;
  }> = [];
  const degradedChunkErrors: Array<{ chunkId: string; files: string[]; error: string }> = [];

  let chunksFlaggedBySystem1 = 0;
  let chunksVerifiedBySystem2 = 0;
  let confirmedFailCount = 0;
  let dismissedFpCount = 0;
  let unverifiedCount = 0;
  let warnCount = 0;
  let discardedCount = 0;

  for (const chunk of chunked.chunks) {
    const snapshot: RadarSnapshotRecord = {
      gate: "diff",
      roomId: `sweep-${sanitizeRepoSlug(repoPath)}`,
      agentId: `observer-sweep-${chunk.id}`,
      role: "supervisor",
      turnId: null,
      brief: `Full-project architectural & defect audit of dependency cluster ${chunk.id}: ${chunk.files.join(", ")}`,
      recentTimeline: "",
      handbackReason: null,
      gitDiff: chunk.content,
      headSha: null,
      layer1Signals: [],
    };

    const layer0Facts: Layer0NumericFacts = {
      consecutiveFailures: 0,
      sameFailureStreak: 0,
      modifiedFilesCount: chunk.files.length,
      silenceMinutes: 0,
      hasActiveProcessLogs: false,
      compactions: 0,
      effortBelowFloor: false,
      hasBriefAnchor: true,
      diffStats: {
        filesChanged: chunk.files.length,
        addedLines: chunk.lineCount,
        deletedLines: 0,
      },
      addedSkipTokens: chunk.addedSkipTokens,
    };

    const state = buildDecisionInput(snapshot, layer0Facts, {
      secret: apiKey,
      maxDiffChars: sweepConfig.maxChunkBytes,
    });

    const batch = await runDecisionModelBatch({
      config: config.system1,
      apiKey,
      state,
      questions,
      fetchFn: options.fetchFn,
      now,
    });

    const flaggedSummaries = batch.flaggedChecks.map((chk) => ({
      checkId: chk.checkId,
      probability: chk.probability,
      ...(chk.selectedOption !== null ? { selectedOption: chk.selectedOption } : {}),
      ...(chk.score !== null ? { score: chk.score } : {}),
    }));

    if (batch.decision === "PASS") {
      findings.push({
        chunkId: chunk.id,
        files: chunk.files,
        status: "PASS",
        flaggedChecks: [],
        confirmedFails: 0,
        dismissedFalsePositives: 0,
        unverifiedRisks: 0,
        summary: "",
      });
      continue;
    }

    // Strict Invariant #1 (`evidence_bound_verdict`): System 1 outputs calibrated probabilities ONLY and
    // NEVER emits unbacked WARN/FAIL verdicts directly. When below escalation threshold or System 2 is off,
    // record chunk as PASS (counting unverified escalations in `discardedCount` when System 2 is off).
    if (batch.decision === "WARN" || config.system2.mode === "off") {
      if (config.system2.mode === "off" && batch.flaggedChecks.length > 0) {
        discardedCount += batch.flaggedChecks.length;
      }
      findings.push({
        chunkId: chunk.id,
        files: chunk.files,
        status: "PASS",
        flaggedChecks: flaggedSummaries,
        confirmedFails: 0,
        dismissedFalsePositives: 0,
        unverifiedRisks: 0,
        summary: "",
      });
      continue;
    }

    // System 1 flagged this chunk -> run System 2 Strong Reasoning Verifier (Opus / Neon).
    chunksFlaggedBySystem1 += 1;
    const sys2 = await runSystem2Verifier({
      home: options.home,
      root: options.root,
      manifest: options.manifest,
      snapshot,
      allRules: DECISION_RADAR_RULES,
      flaggedChecks: batch.flaggedChecks,
      warnChecks: batch.warnChecks,
      urgencyScore: batch.urgencyScore,
      layer0Facts,
      system2Config: config.system2,
      runner: options.system2Runner,
      secret: apiKey,
    });
    if (sys2.invoked) chunksVerifiedBySystem2 += 1;

    const degradedWithoutVerdicts =
      (sys2.mode === "degraded" || Boolean(sys2.error)) && sys2.verdicts.length === 0;

    if (degradedWithoutVerdicts) {
      const degradedReason = scrub(
        sys2.error ?? "System 2 verifier degraded; flagged checks auto-discarded.",
      );
      discardedCount += batch.flaggedChecks.length;
      degradedChunkErrors.push({ chunkId: chunk.id, files: chunk.files, error: degradedReason });

      findings.push({
        chunkId: chunk.id,
        files: chunk.files,
        status: "PASS",
        flaggedChecks: flaggedSummaries,
        confirmedFails: 0,
        dismissedFalsePositives: 0,
        unverifiedRisks: 0,
        summary: degradedReason,
      });

      reportDetails.push({
        chunkId: chunk.id,
        files: chunk.files,
        status: "PASS (System 2 degraded)",
        flaggedText: batch.flaggedChecks.map(
          (c) =>
            `${c.checkId} (p=${c.probability.toFixed(2)}${c.selectedOption ? `, choice=${c.selectedOption}` : ""})`,
        ),
        verdicts: [],
        dismissed: [],
        summary: degradedReason,
      });
      continue;
    }

    const escalation = evaluateSignalOnlyEscalation(sys2.verdicts);
    const chunkDiscarded = sys2.discardedCount + escalation.discardedCount;
    discardedCount += chunkDiscarded;
    const chunkFails = escalation.failVerdicts.length;
    const chunkUnverified = sys2.verdicts.filter((v) => v.status === "UNVERIFIED_RISK").length;
    const chunkDismissed = sys2.dismissedFalsePositives.length;

    confirmedFailCount += chunkFails;
    dismissedFpCount += chunkDismissed;
    unverifiedCount += chunkUnverified;
    if (escalation.overallStatus === "WARN") warnCount += 1;

    const chunkSummary = scrub(
      sys2.summary ||
        (chunkFails > 0
          ? escalation.failVerdicts.map((v) => `${v.checkId}: ${v.evidence}`).join(" | ")
          : chunkDismissed > 0
            ? `System 2 dismissed ${chunkDismissed} false positive(s)`
            : ""),
    );

    findings.push({
      chunkId: chunk.id,
      files: chunk.files,
      status: escalation.overallStatus,
      flaggedChecks: flaggedSummaries,
      confirmedFails: chunkFails,
      dismissedFalsePositives: chunkDismissed,
      unverifiedRisks: chunkUnverified,
      summary: chunkSummary,
    });

    if (chunkFails > 0 || chunkUnverified > 0 || chunkDismissed > 0 || escalation.overallStatus !== "PASS") {
      reportDetails.push({
        chunkId: chunk.id,
        files: chunk.files,
        status: escalation.overallStatus,
        flaggedText: batch.flaggedChecks.map(
          (c) =>
            `${c.checkId} (p=${c.probability.toFixed(2)}${c.selectedOption ? `, choice=${c.selectedOption}` : ""})`,
        ),
        verdicts: sys2.verdicts,
        dismissed: sys2.dismissedFalsePositives,
        summary: chunkSummary,
      });
    }
  }

  let reportPath: string | null = null;
  if (!options.readOnly) {
    const slug = sanitizeRepoSlug(repoPath);
    const ts = formatTimestampForFilename(now());
    reportPath = join(resolve(options.home), "reports", `observer-${slug}-${ts}.md`);
    const mdLines: string[] = [
      `# Alliance Observer Sweep — ${slug}`,
      "",
      `- **Repository:** \`${repoPath}\``,
      `- **Timestamp:** ${new Date(now()).toISOString()}`,
      `- **Chunker:** \`${chunked.chunker}\` (caps: maxChunks=${sweepConfig.maxChunksPerSweep}, maxFiles/chunk=${sweepConfig.maxFilesPerChunk}, maxBytes/chunk=${sweepConfig.maxChunkBytes})`,
      `- **System 1:** \`${config.system1.adapter}\` / \`${config.system1.model}\` (warn=${config.system1.warnProbability}, escalate=${config.system1.escalateProbability})`,
      `- **System 2:** mode=\`${config.system2.mode}\`, effort=\`${config.system2.effort}\`${config.system2.provider && config.system2.model ? `, pinned=\`${config.system2.provider}/${config.system2.model}\`` : " (Auto Strong Tier: Opus / Neon)"}`,
      "",
      "## Summary",
      `- Files scanned: ${chunked.totalFiles}`,
      `- Chunks evaluated: ${chunked.chunks.length}`,
      `- Chunks flagged by System 1: ${chunksFlaggedBySystem1}`,
      `- Chunks verified by System 2: ${chunksVerifiedBySystem2}`,
      `- Confirmed FAILs: ${confirmedFailCount}`,
      `- Dismissed false positives: ${dismissedFpCount}`,
      `- Unverified risks: ${unverifiedCount}`,
      `- Warnings: ${warnCount}`,
      `- Auto-discarded unbacked signals: ${discardedCount}`,
      "",
    ];

    if (reportDetails.length === 0) {
      mdLines.push("## Findings", "", "Clean pass: zero issues flagged across all evaluated chunks.");
    } else {
      mdLines.push("## Findings", "");
      for (const detail of reportDetails) {
        mdLines.push(`### ${detail.chunkId} — ${detail.status}`);
        mdLines.push(`- **Files:** ${detail.files.map((f) => `\`${f}\``).join(", ")}`);
        mdLines.push(`- **System 1 signals:** ${detail.flaggedText.join(", ") || "none"}`);
        if (detail.dismissed.length > 0) {
          mdLines.push(`- **System 2 dismissed false positives:** ${detail.dismissed.join(", ")}`);
        }
        if (detail.verdicts.length === 0 && detail.summary) {
          mdLines.push(`- **Telemetry:** ${detail.summary}`);
        }
        for (const v of detail.verdicts) {
          if (v.status === "PASS") continue;
          mdLines.push(
            `- **[${v.status} · ${v.checkId}]** ${v.evidence || "(no evidence)"}${v.recommendation ? ` — ${v.recommendation}` : ""}`,
          );
        }
        mdLines.push("");
      }
    }

    await writeReportAtomic(reportPath, scrub(`${mdLines.join("\n")}\n`));
  }

  // Build concise `<= 10`-line Human-Contract summary.
  const summaryLines: string[] = [
    `Observer sweep (${sanitizeRepoSlug(repoPath)}): ${chunked.chunks.length} chunk(s), ${chunked.totalFiles} file(s) via ${chunked.chunker}.`,
    `System 1 flagged ${chunksFlaggedBySystem1} chunk(s) -> System 2 verified ${chunksVerifiedBySystem2} (FAIL=${confirmedFailCount}, dismissed FP=${dismissedFpCount}, UNVERIFIED=${unverifiedCount}, WARN=${warnCount}, discarded=${discardedCount}).`,
  ];

  const topFails = findings.filter((f) => f.confirmedFails > 0).slice(0, 4);
  for (const item of topFails) {
    summaryLines.push(
      `FAIL [${item.chunkId}] (${item.files.slice(0, 3).join(", ")}): ${item.summary.slice(0, 140)}`,
    );
  }
  for (const item of degradedChunkErrors.slice(0, 3)) {
    summaryLines.push(
      `DEGRADED [${item.chunkId}] (${item.files.slice(0, 3).join(", ")}): ${item.error.slice(0, 140)}`,
    );
  }
  const topUnverified = findings.filter((f) => f.status === "UNVERIFIED_RISK").slice(0, 3);
  for (const item of topUnverified) {
    summaryLines.push(
      `UNVERIFIED [${item.chunkId}] (${item.files.slice(0, 3).join(", ")}): ${item.summary.slice(0, 140)}`,
    );
  }
  if (
    confirmedFailCount === 0 &&
    unverifiedCount === 0 &&
    warnCount === 0 &&
    degradedChunkErrors.length === 0
  ) {
    summaryLines.push("Result: CLEAN PASS (zero confirmed issues).");
  }
  if (reportPath) {
    summaryLines.push(`Report: ${reportPath}`);
  }

  return {
    ok: true,
    skippedReason: null,
    repoPath,
    chunker: chunked.chunker,
    totalFilesScanned: chunked.totalFiles,
    chunksEvaluated: chunked.chunks.length,
    chunksFlaggedBySystem1,
    chunksVerifiedBySystem2,
    confirmedFailCount,
    dismissedFpCount,
    unverifiedCount,
    warnCount,
    discardedCount,
    reportPath,
    summaryLines: summaryLines.slice(0, 10),
    findings,
  };
}
