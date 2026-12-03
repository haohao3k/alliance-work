import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, open, readFile, readlink, realpath, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { finished } from "node:stream/promises";
import { promisify } from "node:util";
import { z } from "zod";
import { assertNoLinks } from "../server/profile-integrity.mjs";
import { Contribution } from "../shared/integration.mjs";
import { fileDigest } from "./file-digest.mjs";
import { contributionFor } from "./integration.mjs";
import { projectSkills } from "./project-skills.mjs";

const execute = promisify(execFile);
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const Digest = z.string().regex(/^[a-f0-9]{64}$/);
const Artifact = z.object({ path: z.string().min(1), digest: Digest });
export const Evidence = z.object({
  version: z.literal(1),
  id: z.string().uuid(),
  createdAt: z.string(),
  candidate: z.object({
    cwd: z.string(),
    head: z.string().nullable(),
    digest: Digest,
    inputs: z.array(z.string()),
  }),
  assignment: z.string().nullable(),
  agentId: z.string().nullable(),
  verifier: z.object({ version: z.string(), host: z.string(), projectSkills: Digest }),
  kind: z.enum(["runtime", "test", "analysis"]),
  target: z.string().min(1),
  scenario: z.string().min(1),
  command: z.array(z.string()).min(1),
  commandCwd: z.string(),
  exitCode: z.number().int().nullable(),
  verdict: z.enum(["PASS", "FAIL", "BLOCKED", "STALE"]),
  error: z.string().nullable(),
  artifacts: z.array(Artifact).min(1),
  unverified: z.array(z.string()),
  contribution: Contribution.optional(),
});

function within(root, path) {
  const rel = relative(root, path);
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/** @param {string} cwd @param {string[]} [inputs] @param {{ allowedInputRoots?: string[] }} [options] */
export async function candidateSnapshot(cwd, inputs = [], options = {}) {
  return (await candidateCapture(cwd, inputs, undefined, options)).candidate;
}

/** Canonical git top-level and shared git-common-dir for a directory, or null if not in a Git worktree.
 * @param {string} dir
 */
export async function gitCheckoutIdentity(dir) {
  let resolvedDir;
  try {
    resolvedDir = await realpath(dir);
  } catch {
    return null;
  }
  try {
    const { stdout } = await execute("git", ["rev-parse", "--show-toplevel", "--git-common-dir"], {
      cwd: resolvedDir,
      maxBuffer: 1024 * 1024,
    });
    const [rawTop, rawCommon] = stdout.trim().split(/\r?\n/);
    if (!rawTop || !rawCommon) return null;
    const toplevel = await realpath(rawTop.trim());
    const commonDir = await realpath(resolve(resolvedDir, rawCommon.trim()));
    return { toplevel, commonDir };
  } catch {
    return null;
  }
}

/** Whether `target` is a registered Git worktree belonging to the same canonical repository as `source`.
 * @param {string} source @param {string} target
 */
export async function isSameRepoWorktree(source, target) {
  const [sourceGit, targetGit] = await Promise.all([
    gitCheckoutIdentity(source),
    gitCheckoutIdentity(target),
  ]);
  if (!sourceGit || !targetGit || sourceGit.commonDir !== targetGit.commonDir) return false;
  const targetResolved = await realpath(target).catch(() => null);
  if (!targetResolved || targetGit.toplevel !== targetResolved) return false;
  try {
    const { stdout } = await execute("git", ["worktree", "list", "--porcelain"], {
      cwd: sourceGit.toplevel,
      maxBuffer: 4 * 1024 * 1024,
    });
    const worktrees = await Promise.all(
      stdout
        .split(/\r?\n/)
        .filter((line) => line.startsWith("worktree "))
        .map((line) => realpath(line.slice("worktree ".length).trim()).catch(() => null)),
    );
    return worktrees.includes(targetResolved);
  } catch {
    return false;
  }
}

/** The candidate and portable fingerprints from the same reads; Git inputs outside its file list remain proof inputs only.
 * @param {string} cwd @param {string[]} [inputs] @param {string} [expectedCwd] @param {{ allowSameRepoWorktree?: boolean, allowedInputRoots?: string[] }} [options]
 */
export async function candidateCapture(
  cwd,
  inputs = [],
  expectedCwd,
  { allowSameRepoWorktree = false, allowedInputRoots = [] } = {},
) {
  cwd = await realpath(cwd);
  const git = async (...args) => (await execute("git", args, { cwd, maxBuffer: 32 * 1024 * 1024 })).stdout;
  let root;
  try {
    root = (await git("rev-parse", "--show-toplevel")).trim();
  } catch {
    root = null;
  }
  cwd = root ? await realpath(root) : cwd;
  if (expectedCwd !== undefined && cwd !== expectedCwd) {
    if (allowSameRepoWorktree && root && (await isSameRepoWorktree(cwd, expectedCwd))) {
      cwd = await realpath(expectedCwd);
      root = cwd;
    } else {
      throw new Error(
        `Verification report belongs to another checkout; verify the member's registered checkout before accepting. If the member's work is in ${expectedCwd}, the owner names it with accept --checkout ${expectedCwd}`,
      );
    }
  }
  if (!root && !inputs.length)
    throw new Error("For non-Git work, name the candidate files with --input FILE");
  const canonicalRoots = [];
  for (const rootDir of allowedInputRoots) {
    if (typeof rootDir !== "string" || !rootDir.trim()) continue;
    const resolvedRoot = resolve(rootDir);
    await assertNoLinks(resolvedRoot);
    const realRoot = await realpath(resolvedRoot).catch(() => null);
    if (realRoot && (await lstat(realRoot).catch(() => null))?.isDirectory()) canonicalRoots.push(realRoot);
  }
  const head = root
    ? await execute("git", ["rev-parse", "--verify", "HEAD"], { cwd })
        .then((r) => r.stdout.trim())
        .catch(() => null)
    : null;
  const listed = root
    ? (
        await execute("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
          cwd,
          maxBuffer: 32 * 1024 * 1024,
        })
      ).stdout
        .split("\0")
        .filter(Boolean)
    : [];
  const extraCheckout = [];
  const extraExternal = [];
  const allowedRoots = [cwd, ...canonicalRoots].join(", ");
  const inputRootError = (target) =>
    `Verification input is outside the checkout and allowed roots (${allowedRoots}): ${target}. Copy durable proof inputs into $ALLIANCE_ARTIFACTS (files in $ALLIANCE_SCRATCH are outside allowed --input roots and are deleted by scratch clean before acceptance).`;
  for (const input of inputs) {
    const path = resolve(cwd, input);
    if (within(cwd, path)) {
      extraCheckout.push(relative(cwd, path));
      continue;
    }
    if (!canonicalRoots.some((dir) => path !== dir && within(dir, path)))
      throw new Error(inputRootError(input));
    await assertNoLinks(path);
    const realPath = await realpath(path);
    if (!canonicalRoots.some((dir) => realPath !== dir && within(dir, realPath)))
      throw new Error(inputRootError(input));
    if (!(await lstat(realPath)).isFile())
      throw new Error(`Verification input is not a regular file: ${input}`);
    extraExternal.push(realPath);
  }
  if (!root && !extraCheckout.length)
    throw new Error("For non-Git work, name the candidate files with --input FILE");
  const objectFormat = root ? (await git("rev-parse", "--show-object-format")).trim() : "sha1";
  const files = new Map();
  const digest = createHash("sha256").update(JSON.stringify({ cwd, head }));
  for (const name of [...new Set([...listed, ...extraCheckout])].sort()) {
    const path = join(cwd, name);
    const stat = await lstat(path).catch((error) => {
      if (error.code === "ENOENT" && !extraCheckout.includes(name)) return null;
      throw error;
    });
    let content;
    let fingerprint = null;
    let oid = null;
    let kind = "absent";
    if (!stat) content = "deleted";
    else if (stat.isSymbolicLink()) {
      const bytes = Buffer.from(await readlink(path));
      content = `link:${bytes.toString()}`;
      fingerprint = hash(bytes);
      oid = createHash(objectFormat).update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
      kind = "symlink";
    } else if (stat.isFile()) {
      const file = await fileDigest(path, objectFormat);
      fingerprint = file.digest;
      oid = file.oid;
      content = `file:${stat.mode & 0o111}:${fingerprint}`;
      kind = "file";
    } else
      throw new Error(
        `Candidate contains a directory/submodule entry: ${name}; verify that checkout separately.`,
      );
    digest.update(JSON.stringify([name, content]));
    files.set(name, {
      fingerprint: {
        path: name,
        kind,
        digest: fingerprint,
        executable: kind === "file" && !!(stat.mode & 0o111),
      },
      oid,
    });
  }
  // Room-artifact inputs are proof inputs hashed into candidate.digest only, never candidate code outputs.
  const externalNames = [...new Set(extraExternal)].sort();
  const externalDigests = new Map();
  for (const path of externalNames) {
    await assertNoLinks(path);
    const stat = await lstat(path);
    if (!stat.isFile()) throw new Error(`Verification input is not a regular file: ${path}`);
    const file = await fileDigest(path, objectFormat);
    const content = `file:${stat.mode & 0o111}:${file.digest}`;
    digest.update(JSON.stringify([path, content]));
    externalDigests.set(path, file.digest);
  }
  const dirtyNames = root
    ? await execute("git", ["status", "--porcelain=v1", "-z"], { cwd, maxBuffer: 8 * 1024 * 1024 })
        .then((r) => {
          const entries = r.stdout.split("\0").filter(Boolean);
          const out = [];
          for (let i = 0; i < entries.length; i++) {
            const entry = entries[i];
            const xy = entry.slice(0, 2);
            const p = entry.slice(3);
            if (p) out.push(p);
            if (xy[0] === "R" || xy[0] === "C") i++;
          }
          return out;
        })
        .catch(() => [])
    : [];
  const fingerprints = {};
  let recordedCount = 0;
  for (const name of [...new Set([...extraCheckout, ...dirtyNames])].sort()) {
    if (recordedCount >= 200) break;
    if (files.has(name)) {
      fingerprints[name] = files.get(name).fingerprint.digest;
      recordedCount++;
    }
  }
  for (const path of externalNames) {
    if (recordedCount >= 200) break;
    fingerprints[path] = externalDigests.get(path) ?? null;
    recordedCount++;
  }
  return {
    candidate: {
      cwd,
      head,
      digest: digest.digest("hex"),
      inputs: [...new Set([...extraCheckout, ...externalNames])].sort(),
    },
    fingerprints,
    files,
    externalDigests,
    gitFiles: root ? new Set(listed) : null,
  };
}

export async function artifact(path) {
  path = resolve(path);
  await assertNoLinks(path);
  const stat = await lstat(path).catch((err) => {
    if (err?.code === "ENOENT")
      throw new Error(
        `Evidence artifact is missing: ${path}. Keep verify artifacts in $ALLIANCE_ARTIFACTS (not $ALLIANCE_SCRATCH if scratch clean runs before acceptance) or rerun verify.`,
      );
    throw err;
  });
  if (!stat.isFile()) throw new Error(`Evidence artifact is not a file: ${path}`);
  return { path, digest: (await fileDigest(path)).digest };
}

/** Run one owner-chosen check. Command success describes only that check's boundary.
 * @param {{cwd:string, output:string, command:string[], scenario:string, kind?:string, target?:string, inputs?:string[], artifacts?:string[], unverified?:string[], assignment?:string|null, agentId?:string|null, timeoutMs?:number, signal?:AbortSignal, base?:string, allowedInputRoots?:string[]}} options
 */
export async function runVerification({
  cwd,
  output,
  command,
  scenario,
  kind = "test",
  target = "",
  inputs = [],
  artifacts = [],
  unverified = [],
  assignment = null,
  agentId = null,
  timeoutMs = 600000,
  signal,
  base,
  allowedInputRoots = [],
}) {
  if (!command.length || !scenario?.trim()) throw new Error("A scenario and command are required");
  Evidence.shape.kind.parse(kind);
  const commandCwd = await realpath(cwd);
  const captured = await candidateCapture(cwd, inputs, undefined, { allowedInputRoots });
  const before = captured.candidate;
  const contribution = await contributionFor(captured, base);
  cwd = before.cwd;
  output = resolve(output);
  if (within(cwd, output)) throw new Error("Evidence output must be outside the candidate checkout");
  await assertNoLinks(output);
  await mkdir(output, { recursive: true, mode: 0o700 });
  const log = join(output, "command.log");
  const sink = (await open(log, "wx", 0o600)).createWriteStream();
  let error = null;
  let exitCode = null;
  try {
    exitCode = await new Promise((done) => {
      const child = spawn(command[0], command.slice(1), {
        cwd: commandCwd,
        stdio: ["ignore", "pipe", "pipe"],
        detached: process.platform !== "win32",
      });
      const stop = (signal) => {
        if (!child.pid) return;
        try {
          process.platform === "win32" ? child.kill(signal) : process.kill(-child.pid, signal);
        } catch (failure) {
          if (failure.code !== "ESRCH") throw failure;
        }
      };
      const abort = () => {
        error = "Verification aborted";
        stop("SIGKILL");
      };
      signal?.addEventListener("abort", abort, { once: true });
      if (signal?.aborted) abort();
      let force;
      const timeout = setTimeout(() => {
        error = "Verification command timed out";
        stop("SIGTERM");
        force = setTimeout(() => stop("SIGKILL"), 1000);
        force.unref();
      }, timeoutMs);
      timeout.unref();
      child.stdout.pipe(sink, { end: false });
      child.stderr.pipe(sink, { end: false });
      child.on("error", (failure) => {
        clearTimeout(timeout);
        error = failure.message;
      });
      child.on("close", (code, exitSignal) => {
        signal?.removeEventListener("abort", abort);
        clearTimeout(timeout);
        clearTimeout(force);
        if (exitSignal) error = `Command ended with ${exitSignal}`;
        done(code);
      });
    });
  } finally {
    sink.end();
    await finished(sink);
  }
  const after = await candidateSnapshot(cwd, inputs, { allowedInputRoots });
  const pkg = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
  const report = Evidence.parse({
    version: 1,
    id: randomUUID(),
    createdAt: new Date().toISOString(),
    candidate: before,
    assignment,
    agentId,
    verifier: { version: pkg.version, host: hostname(), projectSkills: (await projectSkills(cwd)).digest },
    kind,
    target: target || cwd,
    scenario,
    command,
    commandCwd,
    exitCode,
    verdict: before.digest !== after.digest ? "STALE" : error ? "BLOCKED" : exitCode === 0 ? "PASS" : "FAIL",
    error,
    artifacts: await Promise.all([log, ...artifacts.map((path) => resolve(cwd, path))].map(artifact)),
    unverified,
    contribution,
  });
  const path = join(output, "report.json");
  await writeFile(path, `${JSON.stringify(report, null, 2)}\n`, { flag: "wx", mode: 0o600 });
  await writeFile(join(output, "fingerprints.json"), `${JSON.stringify(captured.fingerprints, null, 2)}\n`, {
    flag: "wx",
    mode: 0o600,
  });
  return { path, report };
}

/**
 * Analysis can name an explicit file bundle within the artifacts of any room of this installation
 * (a Lead's bundle often sits in the room it works from, not the Peer's), never a product checkout.
 * @param {string[]} roomArtifacts
 */
export async function validateAnalysisEvidence(path, root, roomArtifacts, candidate) {
  if (!isAbsolute(root)) throw new Error("Analysis root must be absolute");
  await assertNoLinks(root);
  const actual = await realpath(root);
  const artifacts = await Promise.all(roomArtifacts.map((dir) => realpath(dir).catch(() => null)));
  if (!artifacts.some((dir) => dir && actual !== dir && within(dir, actual)))
    throw new Error("Analysis root must be a dedicated directory inside a room's artifacts");
  await assertNoLinks(path);
  const report = Evidence.parse(JSON.parse(await readFile(path, "utf8")));
  if (
    report.kind !== "analysis" ||
    report.candidate.head !== null ||
    !report.candidate.inputs.length ||
    report.candidate.cwd !== actual
  )
    throw new Error(
      "Analysis root requires an analysis report bound to explicit files in that non-Git bundle",
    );
  for (const input of report.candidate.inputs) {
    const file = resolve(actual, input);
    if (!within(actual, file)) throw new Error("Analysis input is outside the bundle");
    await assertNoLinks(file);
    if (!(await lstat(file)).isFile()) throw new Error("Analysis inputs must be regular files");
  }
  if ((await candidateCapture(actual, report.candidate.inputs)).gitFiles !== null)
    throw new Error("Analysis root must be a non-Git file bundle");
  const verified = await validateEvidence(path, actual, candidate);
  if (JSON.stringify(verified) !== JSON.stringify(report))
    throw new Error("Analysis verification report changed during review");
  return verified;
}

function shellArg(value) {
  return /^[A-Za-z0-9_./:@=-]+$/.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;
}

export function formatVerifyRerun(report) {
  const parts = ["alliance-work", "verify", "--kind", report.kind, "--project", shellArg(report.commandCwd)];
  if (report.target && report.target !== report.candidate.cwd)
    parts.push("--target", shellArg(report.target));
  parts.push("--scenario", shellArg(report.scenario));
  if (report.contribution?.base) parts.push("--base", shellArg(report.contribution.base));
  for (const input of report.candidate.inputs) parts.push("--input", shellArg(input));
  for (const art of report.artifacts.slice(1)) parts.push("--artifact", shellArg(art.path));
  for (const item of report.unverified) parts.push("--unverified", shellArg(item));
  parts.push("--", ...report.command.map(shellArg));
  return parts.join(" ");
}

async function readDiagnosticFingerprints(reportPath) {
  if (typeof reportPath !== "string" || !isAbsolute(reportPath)) return null;
  const fpPath = join(dirname(reportPath), "fingerprints.json");
  try {
    await assertNoLinks(fpPath);
    const stat = await lstat(fpPath);
    if (!stat.isFile() || stat.size > 4 * 1024 * 1024) return null;
    const parsed = JSON.parse(await readFile(fpPath, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export async function describeCandidateDrift(reportPath, report, current, captured, expectedDigest) {
  const reasons = [];
  if (report.candidate.cwd !== current.cwd)
    reasons.push(`checkout ${report.candidate.cwd} -> ${current.cwd}`);
  if (report.candidate.head !== current.head)
    reasons.push(
      `HEAD ${(report.candidate.head ?? "none").slice(0, 12)} -> ${(current.head ?? "none").slice(0, 12)}`,
    );
  const fileDiffs = new Map();
  const prevMap = await readDiagnosticFingerprints(reportPath);
  const curMap = captured.fingerprints ?? {};
  const lookupCurrentDigest = (key) =>
    captured.files.has(key)
      ? captured.files.get(key).fingerprint.digest
      : (captured.externalDigests?.get(key) ?? null);
  if (prevMap !== null) {
    for (const [key, oldDig] of Object.entries(prevMap)) {
      const curDig = lookupCurrentDigest(key);
      if (curDig !== oldDig)
        fileDiffs.set(
          key,
          `${key} (${oldDig ? oldDig.slice(0, 12) : "absent"} -> ${curDig ? curDig.slice(0, 12) : "absent"})`,
        );
    }
  }
  // Only compare against HEAD blobs when we know the baseline was clean for those files:
  // either `fingerprints.json` exists (`prevMap !== null`, so any key absent from `prevMap` was clean/absent
  // at verify time), or `report.contribution?.committed === true` proves the Git tree had zero dirty files.
  const canCompareAgainstHead = prevMap !== null || report.contribution?.committed === true;
  if (canCompareAgainstHead) {
    const candidatesToInspect = new Set(
      prevMap !== null ? Object.keys(curMap).filter((k) => !(k in prevMap)) : [],
    );
    if (captured.gitFiles && report.candidate.head) {
      const gitChanged = await execute("git", ["diff", "--name-only", "-z", report.candidate.head], {
        cwd: current.cwd,
        maxBuffer: 4 * 1024 * 1024,
      })
        .then((r) => r.stdout.split("\0").filter(Boolean))
        .catch(() => []);
      for (const p of gitChanged.slice(0, 8)) candidatesToInspect.add(p);
    }
    for (const key of [...candidatesToInspect].slice(0, 8)) {
      if (fileDiffs.has(key)) continue;
      if (prevMap === null && !captured.files.has(key)) continue;
      let oldDig = null;
      if (captured.gitFiles && report.candidate.head && captured.files.has(key)) {
        oldDig = await execute("git", ["show", `${report.candidate.head}:${key}`], {
          cwd: current.cwd,
          encoding: "buffer",
          maxBuffer: 16 * 1024 * 1024,
        })
          .then((r) => hash(r.stdout))
          .catch(() => null);
      }
      const curDig = lookupCurrentDigest(key);
      if (oldDig !== curDig)
        fileDiffs.set(
          key,
          `${key} (${oldDig ? oldDig.slice(0, 12) : "absent"} -> ${curDig ? curDig.slice(0, 12) : "absent"})`,
        );
    }
  }
  if (fileDiffs.size) reasons.push(`files: ${[...fileDiffs.values()].slice(0, 6).join(", ")}`);
  if (report.candidate.digest !== expectedDigest && current.digest === expectedDigest)
    reasons.push(
      `report digest ${report.candidate.digest.slice(0, 12)} != expected ${String(expectedDigest).slice(0, 12)}`,
    );
  if (!reasons.length)
    reasons.push(`digest ${report.candidate.digest.slice(0, 12)} -> ${current.digest.slice(0, 12)}`);
  return reasons.join("; ");
}

/**
 * @param {string} path
 * @param {string} cwd
 * @param {string} candidate
 * @param {{ allowSameRepoWorktree?: boolean, allowedInputRoots?: string[] }} [options]
 */
export async function validateEvidence(
  path,
  cwd,
  candidate,
  { allowSameRepoWorktree = true, allowedInputRoots = [] } = {},
) {
  if (!isAbsolute(path))
    throw new Error("Evidence must be an absolute report.json path from alliance-work verify");
  await assertNoLinks(path);
  const report = Evidence.parse(JSON.parse(await readFile(path, "utf8")));
  if (report.verdict !== "PASS" || report.exitCode !== 0)
    throw new Error(
      "Acceptance needs a PASS verification report; record a rejection or resolve the failed/blocked check",
    );
  const captured = await candidateCapture(cwd, report.candidate.inputs, report.candidate.cwd, {
    allowSameRepoWorktree,
    allowedInputRoots,
  });
  const current = captured.candidate;
  if (
    report.candidate.cwd !== current.cwd ||
    report.candidate.digest !== candidate ||
    current.digest !== candidate
  ) {
    const drift = await describeCandidateDrift(path, report, current, captured, candidate);
    throw new Error(`Candidate changed or evidence is stale (${drift}); rerun: ${formatVerifyRerun(report)}`);
  }
  if (
    report.contribution &&
    JSON.stringify(await contributionFor(captured, report.contribution.base ?? undefined)) !==
      JSON.stringify(report.contribution)
  )
    throw new Error(`Contribution scope or output fingerprints changed; rerun: ${formatVerifyRerun(report)}`);
  if ((await projectSkills(current.cwd)).digest !== report.verifier.projectSkills)
    throw new Error(`Project skills changed after verification; rerun: ${formatVerifyRerun(report)}`);
  for (const expected of report.artifacts) {
    if ((await artifact(expected.path)).digest !== expected.digest)
      throw new Error(`Evidence artifact changed: ${expected.path}`);
  }
  return report;
}
