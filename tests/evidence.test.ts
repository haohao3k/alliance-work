import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, open, readFile, realpath, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  candidateSnapshot,
  formatVerifyRerun,
  isSameRepoWorktree,
  runVerification,
  validateAnalysisEvidence,
  validateEvidence,
} from "../server/evidence.mjs";
import {
  buildIntegrationProof,
  validateIntegrationCurrentSync,
  validateIntegrationProof,
} from "../server/integration.mjs";
import { temporary } from "./temp";

test("large evidence and candidate files are hashed without retaining a file-sized buffer", async () => {
  const cwd = await temporary("alliance-large-evidence-");
  const path = join(cwd, "large.bin");
  const size = 128 * 1024 * 1024;
  const handle = await open(path, "wx");
  await handle.truncate(size);
  await handle.close();
  const source = `
    import {artifact, candidateCapture} from ${JSON.stringify(new URL("../server/evidence.mjs", import.meta.url).href)};
    let peak = process.memoryUsage().arrayBuffers;
    const sample = () => { peak = Math.max(peak, process.memoryUsage().arrayBuffers); };
    const timer = setInterval(sample, 1);
    try {
      const proof = await artifact(process.argv[1]);
      sample();
      const captured = await candidateCapture(process.argv[2], ['large.bin']);
      sample();
      console.log(JSON.stringify({peak, proof, file: captured.files.get('large.bin')}));
    } finally { clearInterval(timer); }
  `;
  const { stdout } = await promisify(execFile)(
    process.execPath,
    ["--max-old-space-size=32", "--input-type=module", "-e", source, path, cwd],
    { timeout: 30000 },
  );
  const result = JSON.parse(stdout);
  const sha = createHash("sha256");
  const blob = createHash("sha1").update(`blob ${size}\0`);
  const chunk = Buffer.alloc(1024 * 1024);
  for (let i = 0; i < 128; i++) {
    sha.update(chunk);
    blob.update(chunk);
  }
  assert.equal(result.proof.digest, sha.digest("hex"));
  assert.equal(result.file.fingerprint.digest, result.proof.digest);
  assert.equal(result.file.oid, blob.digest("hex"));
  assert.ok(result.peak < size / 2, `hashing retained ${result.peak} bytes in buffers`);
});

test("evidence binds the actual command, candidate, ignored inputs and artifacts; stale proof is refused", async () => {
  const root = await temporary("alliance-evidence-");
  const cwd = join(root, "repo");
  await mkdir(cwd);
  execFileSync("git", ["init", "-q", cwd]);
  await writeFile(join(cwd, "code.txt"), "works");
  await writeFile(join(cwd, ".gitignore"), ".env.local\n");
  await writeFile(join(cwd, ".env.local"), "fixture-only");
  const result = await runVerification({
    cwd,
    output: join(root, "proof"),
    command: [
      process.execPath,
      "-e",
      "if(require('fs').readFileSync('code.txt','utf8')!=='works')process.exit(1)",
    ],
    scenario: "actual-behavior",
    kind: "test",
    inputs: [".env.local"],
  });
  const report = await validateEvidence(result.path, cwd, result.report.candidate.digest);
  assert.equal(report.verdict, "PASS");
  await writeFile(join(cwd, ".env.local"), "changed");
  await assert.rejects(validateEvidence(result.path, cwd, report.candidate.digest), /changed|stale/i);
  await writeFile(join(cwd, ".env.local"), "fixture-only");
  await writeFile(join(cwd, "new-source.txt"), "untracked change");
  await assert.rejects(validateEvidence(result.path, cwd, report.candidate.digest), /changed|stale/i);
  await unlink(join(cwd, "new-source.txt"));
  await writeFile(report.artifacts[0].path, "altered output");
  await assert.rejects(validateEvidence(result.path, cwd, report.candidate.digest), /artifact changed/);
  const bad = await runVerification({
    cwd,
    output: join(root, "failed"),
    command: [process.execPath, "-e", "process.exit(1)"],
    scenario: "failing-check",
    kind: "test",
  });
  await assert.rejects(validateEvidence(bad.path, cwd, bad.report.candidate.digest), /PASS/);
  assert.equal(JSON.parse(await readFile(bad.path, "utf8")).verdict, "FAIL");
});

test("verification reports source mutations and blocked commands without claiming PASS; non-Git deliverables use explicit inputs", async () => {
  const root = await temporary("alliance-check-outcomes-");
  const cwd = join(root, "documents");
  await mkdir(cwd);
  await writeFile(join(cwd, "report.txt"), "first");
  const stale = await runVerification({
    cwd,
    inputs: ["report.txt"],
    output: join(root, "stale"),
    scenario: "document-check",
    command: [process.execPath, "-e", "require('fs').writeFileSync('report.txt','second')"],
  });
  assert.equal(stale.report.verdict, "STALE");
  const blocked = await runVerification({
    cwd,
    inputs: ["report.txt"],
    output: join(root, "blocked"),
    scenario: "missing-driver",
    command: [join(root, "missing-driver")],
  });
  assert.equal(blocked.report.verdict, "BLOCKED");
  const timedOut = await runVerification({
    cwd,
    inputs: ["report.txt"],
    output: join(root, "timeout"),
    scenario: "hung-check",
    command: [process.execPath, "-e", "setInterval(()=>{},1000)"],
    timeoutMs: 100,
  });
  assert.equal(timedOut.report.verdict, "BLOCKED");
  await assert.rejects(validateEvidence(timedOut.path, cwd, timedOut.report.candidate.digest), /PASS/);
  const passed = await runVerification({
    cwd,
    inputs: ["report.txt"],
    output: join(root, "passed"),
    scenario: "document-check",
    kind: "analysis",
    command: [
      process.execPath,
      "-e",
      "if(require('fs').readFileSync('report.txt','utf8')!=='second')process.exit(1)",
    ],
  });
  await validateEvidence(passed.path, cwd, passed.report.candidate.digest);
});

test("wrong-checkout reports identify their scope before requesting inputs or reading candidate files", async () => {
  const root = await temporary("alliance-evidence-scope-");
  const repo = join(root, "repo");
  const member = join(root, "member");
  const bundle = join(root, "bundle");
  await Promise.all([mkdir(repo), mkdir(member), mkdir(bundle)]);
  execFileSync("git", ["init", "-q", repo]);
  await writeFile(join(repo, "source.txt"), "candidate");
  const git = await runVerification({
    cwd: repo,
    output: join(root, "git-proof"),
    scenario: "git-candidate",
    command: [process.execPath, "-e", "process.exit(0)"],
  });
  const scopeError = (error: unknown) => {
    assert(error instanceof Error);
    assert.match(error.message, /checkout/i);
    assert.doesNotMatch(error.message, /--input|ENOENT/);
    return true;
  };
  // Observed: a Git report with no inputs was submitted against a non-Git member directory.
  await assert.rejects(validateEvidence(git.path, member, git.report.candidate.digest), scopeError);
  const nested = join(repo, "nested");
  await mkdir(nested);
  await validateEvidence(git.path, nested, git.report.candidate.digest);

  await writeFile(join(bundle, "analysis.txt"), "bounded analysis");
  const analysis = await runVerification({
    cwd: bundle,
    inputs: ["analysis.txt"],
    output: join(root, "analysis-proof"),
    scenario: "analysis-candidate",
    kind: "analysis",
    command: [process.execPath, "-e", "process.exit(0)"],
  });
  // Observed: explicit bundle inputs were instead looked up in the member checkout.
  await assert.rejects(validateEvidence(analysis.path, repo, analysis.report.candidate.digest), scopeError);
  await validateEvidence(analysis.path, bundle, analysis.report.candidate.digest);
});

test("same-repo git worktree reports resolve cleanly while preserving checkout/HEAD audit trail and rejecting unrelated or stale worktrees", async () => {
  const root = await temporary("alliance-evidence-worktree-");
  const repo = join(root, "repo");
  const worktree = join(root, "wt-a");
  const worktreeB = join(root, "wt-b");
  const otherRepo = join(root, "other-repo");
  const nonGit = join(root, "shared-non-git");
  await Promise.all([mkdir(repo), mkdir(otherRepo), mkdir(nonGit)]);
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, stdio: "ignore" });
  git(repo, "init", "-q");
  await writeFile(join(repo, "file.txt"), "base\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "base");
  git(repo, "worktree", "add", "-q", "-b", "branch-a", worktree);
  git(repo, "worktree", "add", "-q", "-b", "branch-b", worktreeB);
  await writeFile(join(worktree, "file.txt"), "worktree-a\n");
  git(worktree, "add", ".");
  git(worktree, "commit", "-q", "-m", "worktree a commit");

  git(otherRepo, "init", "-q");
  await writeFile(join(otherRepo, "file.txt"), "other\n");
  git(otherRepo, "add", ".");
  git(otherRepo, "commit", "-q", "-m", "other");

  // Worktree-specific .alliance/skills.json must be checked against the resolved worktree, not main repo.
  await mkdir(join(worktree, ".alliance"), { recursive: true });
  await writeFile(
    join(worktree, ".alliance/skills.json"),
    `${JSON.stringify({ version: 1, skills: [], disabledBundled: ["alliance-friction"] })}\n`,
  );

  const proof = await runVerification({
    cwd: worktree,
    output: join(root, "wt-proof"),
    scenario: "worktree-check",
    command: [process.execPath, "-e", "process.exit(0)"],
  });
  assert.equal(await isSameRepoWorktree(repo, worktree), true);
  assert.equal(await isSameRepoWorktree(repo, otherRepo), false);
  assert.equal(await isSameRepoWorktree(nonGit, worktree), false);

  // Validating against main repo, a nested subdir of main repo, or sibling worktree resolves cleanly and preserves worktree cwd + HEAD.
  const fromMain = await validateEvidence(proof.path, repo, proof.report.candidate.digest);
  assert.equal(fromMain.candidate.cwd, await realpath(worktree));
  assert.equal(fromMain.candidate.head, proof.report.candidate.head);
  const nested = join(repo, "sub");
  await mkdir(nested);
  await validateEvidence(proof.path, nested, proof.report.candidate.digest);
  await validateEvidence(proof.path, worktreeB, proof.report.candidate.digest);

  // Explicit strict checkout mode still rejects when caller names a different checkout.
  await assert.rejects(
    validateEvidence(proof.path, repo, proof.report.candidate.digest, { allowSameRepoWorktree: false }),
    /belongs to another checkout/,
  );

  // Unrelated repo and non-Git directory are still rejected.
  await assert.rejects(
    validateEvidence(proof.path, otherRepo, proof.report.candidate.digest),
    /belongs to another checkout/,
  );
  await assert.rejects(
    validateEvidence(proof.path, nonGit, proof.report.candidate.digest),
    /belongs to another checkout/,
  );

  // Mutating a file or advancing HEAD in the worktree still invalidates the proof.
  await writeFile(join(worktree, "file.txt"), "tampered\n");
  await assert.rejects(validateEvidence(proof.path, repo, proof.report.candidate.digest), /changed|stale/i);
  await writeFile(join(worktree, "file.txt"), "worktree-a\n");
  await validateEvidence(proof.path, repo, proof.report.candidate.digest);

  git(worktree, "commit", "-q", "--allow-empty", "-m", "moved head");
  await assert.rejects(validateEvidence(proof.path, repo, proof.report.candidate.digest), /changed|stale/i);

  // Removing the worktree rejects cleanly rather than accepting a stale report.
  await rm(worktree, { recursive: true, force: true });
  await assert.rejects(
    validateEvidence(proof.path, repo, proof.report.candidate.digest),
    /belongs to another checkout/,
  );
});

test("F10: verify --input allows canonical files inside this room's artifacts, rejects escapes/symlinks/other rooms, and works with integration proof", async () => {
  const sourceRoot = fileURLToPath(new URL("..", import.meta.url).href);
  const root = await temporary("alliance-f10-artifacts-input-");
  const repo = join(root, "repo");
  const worktree = join(root, "wt-peer");
  const roomArtifacts = join(root, "room-a-artifacts");
  const otherRoomArtifacts = join(root, "room-b-artifacts");
  const outsideDir = join(root, "outside");
  await Promise.all([mkdir(repo), mkdir(roomArtifacts), mkdir(otherRoomArtifacts), mkdir(outsideDir)]);
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], {
      cwd,
      encoding: "utf8",
    }).trim();
  git(repo, "init", "-q");
  await writeFile(join(repo, "app.txt"), "base\n");
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "base");
  const base = git(repo, "rev-parse", "HEAD");
  git(repo, "worktree", "add", "-q", "-b", "peer-branch", worktree);
  await writeFile(join(worktree, "app.txt"), "updated\n");
  git(worktree, "add", ".");
  git(worktree, "commit", "-qm", "peer change");

  const journeyScript = join(roomArtifacts, "M1-journey.mjs");
  const otherScript = join(otherRoomArtifacts, "other-journey.mjs");
  const externalFile = join(outsideDir, "secret.txt");
  await writeFile(journeyScript, "console.log('journey ok');\n");
  await writeFile(otherScript, "console.log('other room');\n");
  await writeFile(externalFile, "secret\n");
  const artifactSubdir = join(roomArtifacts, "nested");
  await mkdir(artifactSubdir);
  const evilSymlink = join(roomArtifacts, "evil-link.mjs");
  await symlink(externalFile, evilSymlink);
  const evilDirLink = join(roomArtifacts, "link-dir");
  await symlink(outsideDir, evilDirLink);

  // 1. runVerification + validateEvidence accept a canonical file inside this room's artifacts
  //    (including when validated from main checkout against a same-repo worktree report).
  const peerProof = await runVerification({
    cwd: worktree,
    output: join(roomArtifacts, "evidence", "peer-1"),
    command: [process.execPath, journeyScript],
    scenario: "journey-in-artifacts",
    kind: "runtime",
    base,
    inputs: [journeyScript],
    allowedInputRoots: [roomArtifacts],
  });
  assert.equal(peerProof.report.verdict, "PASS");
  assert.ok(peerProof.report.candidate.inputs.includes(await realpath(journeyScript)));
  // Room artifact input is a proof input only, never a git contribution output.
  assert.deepEqual(
    peerProof.report.contribution?.outputs.map((o: { path: string }) => o.path),
    ["app.txt"],
  );

  // Validating from main checkout against worktree report succeeds with this room's artifacts.
  const verified = await validateEvidence(peerProof.path, repo, peerProof.report.candidate.digest, {
    allowedInputRoots: [roomArtifacts],
  });
  assert.equal(verified.verdict, "PASS");

  // Tampering with the artifact script after verify invalidates the candidate digest.
  await writeFile(journeyScript, "console.log('tampered');\n");
  await assert.rejects(
    validateEvidence(peerProof.path, repo, peerProof.report.candidate.digest, {
      allowedInputRoots: [roomArtifacts],
    }),
    /changed|stale/i,
  );
  await writeFile(journeyScript, "console.log('journey ok');\n");

  // Validating with another room's artifacts (or no allowedInputRoots) refuses the report.
  await assert.rejects(
    validateEvidence(peerProof.path, repo, peerProof.report.candidate.digest, {
      allowedInputRoots: [otherRoomArtifacts],
    }),
    /outside the checkout/,
  );
  await assert.rejects(
    validateEvidence(peerProof.path, repo, peerProof.report.candidate.digest),
    /outside the checkout/,
  );

  // 2. Negative controls on runVerification --input:
  //    symlink escaping artifacts, symlinked dir inside artifacts, .. traversal, other room, external file, directory.
  for (const [label, badInput, pattern] of [
    ["symlink inside room artifacts", evilSymlink, /Symlink|outside/i],
    ["symlinked subdir inside room artifacts", join(evilDirLink, "secret.txt"), /Symlink|outside/i],
    [
      ".. traversal into another room",
      join(roomArtifacts, "..", "room-b-artifacts", "other-journey.mjs"),
      /outside the checkout/,
    ],
    ["another room's artifacts", otherScript, /outside the checkout/],
    ["arbitrary external host file", externalFile, /outside the checkout/],
    ["directory inside room artifacts", artifactSubdir, /regular file|outside/i],
    ["room artifacts root itself", roomArtifacts, /outside the checkout|regular file/i],
  ] as const) {
    await assert.rejects(
      runVerification({
        cwd: repo,
        output: join(roomArtifacts, "evidence", `bad-${label.replace(/\W+/g, "-")}`),
        command: [process.execPath, "-e", "process.exit(0)"],
        scenario: label,
        inputs: [badInput],
        allowedInputRoots: [roomArtifacts],
      }),
      pattern,
      label,
    );
  }

  // 3. validateAnalysisEvidence still strictly requires inputs inside analysisRoot.
  const analysisBundle = join(roomArtifacts, "analysis-bundle");
  await mkdir(analysisBundle);
  await writeFile(join(analysisBundle, "notes.md"), "findings\n");
  const mixedAnalysis = await runVerification({
    cwd: analysisBundle,
    output: join(roomArtifacts, "evidence", "analysis-mixed"),
    command: [process.execPath, "-e", "process.exit(0)"],
    scenario: "analysis-with-outside-input",
    kind: "analysis",
    inputs: ["notes.md", journeyScript],
    allowedInputRoots: [roomArtifacts],
  });
  await assert.rejects(
    validateAnalysisEvidence(
      mixedAnalysis.path,
      analysisBundle,
      [roomArtifacts],
      mixedAnalysis.report.candidate.digest,
    ),
    /outside the bundle/,
  );

  // 4. Integrated product proof (buildIntegrationProof + validateIntegrationProof + validateIntegrationCurrentSync)
  //    works when the parent runtime report has a journey script in roomArtifacts, and rejects tampering.
  git(repo, "merge", "--ff-only", "peer-branch");
  const decisionEvidence = join(roomArtifacts, "peer-disposition.json");
  const decisionAt = new Date(1700000001000).toISOString();
  await writeFile(
    decisionEvidence,
    JSON.stringify({
      agentId: "peer-1",
      decision: "accepted",
      at: decisionAt,
      candidate: peerProof.report.candidate.digest,
      evidence: peerProof.path,
      verification: peerProof.report,
    }),
  );
  const contributor = {
    agentId: "peer-1",
    decisionEvidence,
    decisionAt,
    decisionTurnId: "turn-1",
    lastTurnId: "turn-1",
    parentId: "lead-1",
    ownerId: "lead-1",
  };
  const parentProof = await runVerification({
    cwd: repo,
    output: join(roomArtifacts, "evidence", "parent-runtime"),
    command: [process.execPath, journeyScript],
    scenario: "integrated-journey",
    kind: "runtime",
    inputs: [journeyScript],
    allowedInputRoots: [roomArtifacts],
  });
  const proof = await buildIntegrationProof({
    report: parentProof.report,
    contributors: [contributor],
    allowedInputRoots: [roomArtifacts],
  });
  assert.ok(proof);
  await validateIntegrationProof(proof, parentProof.report, { allowedInputRoots: [roomArtifacts] });
  assert.equal(
    validateIntegrationCurrentSync(parentProof.report, proof, [], sourceRoot, [roomArtifacts]),
    undefined,
  );

  // Tampering with journeyScript fails both validateIntegrationProof and validateIntegrationCurrentSync.
  await writeFile(journeyScript, "console.log('tampered-2');\n");
  await assert.rejects(
    validateIntegrationProof(proof, parentProof.report, { allowedInputRoots: [roomArtifacts] }),
    /candidate changed|stale/i,
  );
  assert.throws(
    () => validateIntegrationCurrentSync(parentProof.report, proof, [], sourceRoot, [roomArtifacts]),
    /changed|stale/i,
  );
});

test("Commit 1: verify --input names allowed roots, scratch --artifact fails cleanly after scratch clean while room artifacts survive, and stale evidence reports exact file digests and rerun command", async () => {
  const root = await temporary("alliance-c1-actionable-evidence-");
  const repo = join(root, "repo");
  const roomArtifacts = join(root, "room-artifacts");
  const scratch = join(root, "scratch");
  await Promise.all([mkdir(repo), mkdir(roomArtifacts), mkdir(scratch)]);
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], {
      cwd,
      encoding: "utf8",
    }).trim();
  git(repo, "init", "-q");
  await writeFile(join(repo, "src.js"), "export const v = 1;\n");
  await writeFile(join(repo, ".gitignore"), ".env.test\n");
  await writeFile(join(repo, ".env.test"), "MODE=a\n");
  git(repo, "add", "src.js", ".gitignore");
  git(repo, "commit", "-qm", "init");
  const base = git(repo, "rev-parse", "HEAD");

  const scratchScript = join(scratch, "repro.mjs");
  const durableArtifact = join(roomArtifacts, "lens-report.md");
  const durableInput = join(roomArtifacts, "driver.mjs");
  await writeFile(scratchScript, "process.exit(0);\n");
  await writeFile(durableArtifact, "# Lens report\n");
  await writeFile(durableInput, "process.exit(0);\n");

  const realRepo = await realpath(repo);
  const realArtifacts = await realpath(roomArtifacts);

  // 1. --input from scratch is refused with an actionable message naming allowed roots + $ALLIANCE_ARTIFACTS
  //    (and NEVER advising leaving --artifact in scratch across scratch clean).
  await assert.rejects(
    runVerification({
      cwd: repo,
      output: join(roomArtifacts, "evidence", "scratch-input"),
      command: [process.execPath, "-e", "process.exit(0)"],
      scenario: "lens-scratch-input",
      kind: "analysis",
      inputs: [scratchScript],
      allowedInputRoots: [roomArtifacts],
    }),
    (err: unknown) => {
      assert(err instanceof Error);
      assert.match(err.message, /Verification input is outside the checkout/);
      assert.ok(err.message.includes(realRepo), `missing repo root in: ${err.message}`);
      assert.ok(err.message.includes(realArtifacts), `missing artifacts root in: ${err.message}`);
      assert.match(err.message, /\$ALLIANCE_ARTIFACTS/);
      return true;
    },
  );

  // 2. --artifact in scratch fails with actionable guidance if scratch is cleaned before acceptance,
  //    whereas --artifact and --input in $ALLIANCE_ARTIFACTS survive scratch clean and pass acceptance.
  const scratchArtifactProof = await runVerification({
    cwd: repo,
    output: join(roomArtifacts, "evidence", "scratch-artifact"),
    command: [process.execPath, "-e", "process.exit(0)"],
    scenario: "scratch-artifact-cleaned",
    kind: "analysis",
    artifacts: [scratchScript],
    allowedInputRoots: [roomArtifacts],
  });
  const durableProof = await runVerification({
    cwd: repo,
    output: join(roomArtifacts, "evidence", "durable-artifact"),
    command: [process.execPath, durableInput],
    scenario: "durable-check",
    kind: "runtime",
    base,
    inputs: [".env.test", durableInput],
    artifacts: [durableArtifact],
    allowedInputRoots: [roomArtifacts],
  });
  // Simulate `alliance-work scratch clean` wiping scratch directory before owner runs `accept`.
  await rm(scratch, { recursive: true, force: true });
  await assert.rejects(
    validateEvidence(scratchArtifactProof.path, repo, scratchArtifactProof.report.candidate.digest, {
      allowedInputRoots: [roomArtifacts],
    }),
    (err: unknown) => {
      assert(err instanceof Error);
      assert.match(err.message, /Evidence artifact is missing/);
      assert.ok(err.message.includes("repro.mjs"));
      assert.match(err.message, /\$ALLIANCE_ARTIFACTS/);
      return true;
    },
  );
  const acceptedDurable = await validateEvidence(
    durableProof.path,
    repo,
    durableProof.report.candidate.digest,
    {
      allowedInputRoots: [roomArtifacts],
    },
  );
  assert.equal(acceptedDurable.verdict, "PASS");

  // 3. Stale candidate errors report exact changed file path + old/new digest prefixes + rerun verify command
  //    across (i) tracked file edit, (ii) ignored --input edit, and (iii) $ALLIANCE_ARTIFACTS --input edit.
  const oldSrcDigest = createHash("sha256").update("export const v = 1;\n").digest("hex").slice(0, 12);
  const newSrcDigest = createHash("sha256").update("export const v = 2;\n").digest("hex").slice(0, 12);
  await writeFile(join(repo, "src.js"), "export const v = 2;\n");
  await assert.rejects(
    validateEvidence(durableProof.path, repo, durableProof.report.candidate.digest, {
      allowedInputRoots: [roomArtifacts],
    }),
    (err: unknown) => {
      assert(err instanceof Error);
      assert.match(err.message, /Candidate changed or evidence is stale/);
      assert.ok(err.message.includes("src.js"), `expected src.js in: ${err.message}`);
      assert.ok(
        err.message.includes(oldSrcDigest) || err.message.includes(newSrcDigest),
        `expected digest in: ${err.message}`,
      );
      assert.match(err.message, /alliance-work verify --kind runtime --project /);
      assert.match(err.message, /--scenario durable-check/);
      assert.ok(err.message.includes(`--base ${base}`), `expected --base in: ${err.message}`);
      return true;
    },
  );
  await writeFile(join(repo, "src.js"), "export const v = 1;\n");

  const oldEnvDigest = createHash("sha256").update("MODE=a\n").digest("hex").slice(0, 12);
  const newEnvDigest = createHash("sha256").update("MODE=b\n").digest("hex").slice(0, 12);
  await writeFile(join(repo, ".env.test"), "MODE=b\n");
  await assert.rejects(
    validateEvidence(durableProof.path, repo, durableProof.report.candidate.digest, {
      allowedInputRoots: [roomArtifacts],
    }),
    (err: unknown) => {
      assert(err instanceof Error);
      assert.ok(err.message.includes(".env.test"), `expected .env.test in: ${err.message}`);
      assert.ok(
        err.message.includes(oldEnvDigest) && err.message.includes(newEnvDigest),
        `digests: ${err.message}`,
      );
      assert.match(err.message, /alliance-work verify/);
      return true;
    },
  );
  await writeFile(join(repo, ".env.test"), "MODE=a\n");

  await writeFile(durableInput, "console.log('edited');\n");
  await assert.rejects(
    validateEvidence(durableProof.path, repo, durableProof.report.candidate.digest, {
      allowedInputRoots: [roomArtifacts],
    }),
    (err: unknown) => {
      assert(err instanceof Error);
      assert.ok(err.message.includes("driver.mjs"), `expected driver.mjs in: ${err.message}`);
      assert.match(err.message, /alliance-work verify/);
      return true;
    },
  );
});

test("Commit 1b (F1/F2/F3): candidateSnapshot stays upgrade/rollback compatible across clean/dirty/input, formatVerifyRerun preserves all flags, and finalGuard reports file drift", async () => {
  const sourceRoot = fileURLToPath(new URL("..", import.meta.url).href);
  const root = await temporary("alliance-c1b-compat-");
  const repo = join(root, "repo");
  const subdir = join(repo, "packages", "sub");
  const roomArtifacts = join(root, "room-artifacts");
  await Promise.all([mkdir(subdir, { recursive: true }), mkdir(roomArtifacts)]);
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], {
      cwd,
      encoding: "utf8",
    }).trim();
  git(repo, "init", "-q");
  await writeFile(join(repo, "tracked.js"), "export const x = 1;\n");
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "init");
  const base = git(repo, "rev-parse", "HEAD");

  const extInput = join(roomArtifacts, "check-input.txt");
  const extraArtifact = join(roomArtifacts, "review-notes.md");
  await writeFile(extInput, "input-v1\n");
  await writeFile(extraArtifact, "# Review notes\n");

  // F1: Test all 4 combinations (clean, dirty, --input, dirty + --input) for both upgrade and rollback invariants.
  const cases = [
    { name: "clean", dirty: false, inputs: [] as string[] },
    { name: "dirty", dirty: true, inputs: [] as string[] },
    { name: "input", dirty: false, inputs: [extInput] },
    { name: "dirty-and-input", dirty: true, inputs: [extInput] },
  ];
  for (const c of cases) {
    await writeFile(join(repo, "tracked.js"), c.dirty ? "export const x = 2;\n" : "export const x = 1;\n");
    const run = await runVerification({
      cwd: subdir,
      output: join(roomArtifacts, "evidence", `case-${c.name}`),
      command: [process.execPath, "-e", "process.exit(0)"],
      scenario: `compat-${c.name}`,
      kind: "runtime",
      target: "sub-service",
      base: c.dirty ? undefined : base,
      inputs: c.inputs,
      artifacts: [extraArtifact],
      unverified: ["load-under-spike"],
      allowedInputRoots: [roomArtifacts],
    });
    // Candidate keys must stay strictly { cwd, head, digest, inputs } so 0.2.8 rollback JSON.stringify equality holds.
    assert.deepEqual(Object.keys(run.report.candidate).sort(), ["cwd", "digest", "head", "inputs"], c.name);
    assert.equal(
      "fingerprints" in run.report,
      false,
      `${c.name}: top-level report schema must stay 0.2.8-clean`,
    );
    const snap = await candidateSnapshot(run.report.candidate.cwd, run.report.candidate.inputs, {
      allowedInputRoots: [roomArtifacts],
    });
    assert.equal(
      JSON.stringify(snap),
      JSON.stringify(run.report.candidate),
      `${c.name}: rollback JSON equality`,
    );

    // Simulate a pre-upgrade 0.2.8 report on disk (strict 4-key candidate, no sibling fingerprints.json).
    await rm(join(roomArtifacts, "evidence", `case-${c.name}`, "fingerprints.json"), { force: true });
    const legacyReport = {
      ...run.report,
      candidate: {
        cwd: run.report.candidate.cwd,
        head: run.report.candidate.head,
        digest: run.report.candidate.digest,
        inputs: run.report.candidate.inputs,
      },
    };
    const reportBytes = await readFile(run.path);
    const receipt = {
      path: run.path,
      digest: createHash("sha256").update(reportBytes).digest("hex"),
    };
    await validateEvidence(run.path, repo, run.report.candidate.digest, {
      allowedInputRoots: [roomArtifacts],
    });
    assert.equal(
      validateIntegrationCurrentSync(legacyReport, undefined, [receipt], sourceRoot, [roomArtifacts]),
      undefined,
      `${c.name}: 0.2.8 report passes validateIntegrationCurrentSync`,
    );

    // F3: formatVerifyRerun preserves --project, --target, --artifact (excluding command.log), --unverified, --input, --base.
    const rerun = formatVerifyRerun(run.report);
    assert.ok(rerun.includes(`--project ${await realpath(subdir)}`), `missing --project in: ${rerun}`);
    assert.ok(rerun.includes("--target sub-service"), `missing --target in: ${rerun}`);
    assert.ok(
      rerun.includes(`--artifact ${await realpath(extraArtifact)}`) ||
        rerun.includes(`--artifact ${extraArtifact}`),
      `missing --artifact in: ${rerun}`,
    );
    assert.ok(!rerun.includes("command.log"), `command.log should not be in --artifact: ${rerun}`);
    assert.ok(rerun.includes("--unverified load-under-spike"), `missing --unverified in: ${rerun}`);
  }

  // F2: finalGuard (validateIntegrationCurrentSync) surfaces changed file + old/new digests + rerun command.
  await writeFile(join(repo, "tracked.js"), "export const x = 1;\n");
  await writeFile(extInput, "input-v1\n");
  const fresh = await runVerification({
    cwd: repo,
    output: join(roomArtifacts, "evidence", "fresh-guard"),
    command: [process.execPath, "-e", "process.exit(0)"],
    scenario: "guard-drift",
    kind: "runtime",
    inputs: [extInput],
    allowedInputRoots: [roomArtifacts],
  });
  const freshBytes = await readFile(fresh.path);
  const freshReceipt = {
    path: fresh.path,
    digest: createHash("sha256").update(freshBytes).digest("hex"),
  };
  const oldInDig = createHash("sha256").update("input-v1\n").digest("hex").slice(0, 12);
  const newInDig = createHash("sha256").update("input-v2\n").digest("hex").slice(0, 12);
  await writeFile(extInput, "input-v2\n");
  assert.throws(
    () =>
      validateIntegrationCurrentSync(fresh.report, undefined, [freshReceipt], sourceRoot, [roomArtifacts]),
    (err: unknown) => {
      assert(err instanceof Error);
      assert.ok(err.message.includes("check-input.txt"), `expected file in finalGuard error: ${err.message}`);
      assert.ok(
        err.message.includes(oldInDig) && err.message.includes(newInDig),
        `expected old/new digests in finalGuard error: ${err.message}`,
      );
      assert.match(err.message, /alliance-work verify --kind runtime/);
      return true;
    },
  );

  // Legacy 0.2.8 report (no fingerprints.json) or missing reportPath must NEVER falsely blame unchanged
  // --input files or pre-existing dirty files when another file drifts.
  await writeFile(extInput, "input-v1\n");
  await writeFile(join(repo, "pre-dirty.js"), "export const dirty = 1;\n");
  await writeFile(join(repo, "other.js"), "export const o = 1;\n");
  const legacyDriftRun = await runVerification({
    cwd: repo,
    output: join(roomArtifacts, "evidence", "legacy-no-false-blame"),
    command: [process.execPath, "-e", "process.exit(0)"],
    scenario: "no-false-blame",
    kind: "runtime",
    inputs: [extInput],
    allowedInputRoots: [roomArtifacts],
  });
  await rm(join(roomArtifacts, "evidence", "legacy-no-false-blame", "fingerprints.json"), { force: true });
  await writeFile(join(repo, "other.js"), "export const o = 2;\n");
  await assert.rejects(
    validateEvidence(legacyDriftRun.path, repo, legacyDriftRun.report.candidate.digest, {
      allowedInputRoots: [roomArtifacts],
    }),
    (err: unknown) => {
      assert(err instanceof Error);
      const driftPart = err.message.split("; rerun:")[0] ?? "";
      assert.ok(
        !driftPart.includes("check-input.txt"),
        `must NOT falsely blame unchanged --input: ${driftPart}`,
      );
      assert.ok(
        !driftPart.includes("pre-dirty.js"),
        `must NOT falsely blame pre-existing dirty file: ${driftPart}`,
      );
      assert.match(driftPart, /digest [0-9a-f]{12} -> [0-9a-f]{12}/);
      return true;
    },
  );
});
