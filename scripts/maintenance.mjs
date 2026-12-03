import { randomUUID } from "node:crypto";
import { constants, rmSync } from "node:fs";
import { access, chmod, lstat, mkdir, readFile, rm, rmdir, unlink } from "node:fs/promises";
import { homedir, hostname } from "node:os";
import { dirname, join, resolve } from "node:path";
import { diskHealth } from "../server/disk-health.mjs";
import { bootTime, LOCK, lockState, MUTEX, takeLock } from "../server/maintenance-lock.mjs";
import { storeAccessAt } from "../server/store-compat.mjs";
import { authStatus, setAuthSource } from "./auth.mjs";
import { inspectCapabilities } from "./capabilities.mjs";
import { run } from "./distribution.mjs";
import { configuredExecutable, recordedCodexFinding, resolveCodex } from "./executables.mjs";
import { install } from "./install.mjs";
import {
  ACTIVATION_SETTLE_MS,
  instanceState,
  paseo,
  reloadRegisteredPlugin,
  requireCompatibleDaemon,
  requireIdle,
  requireIdleSettled,
  requireIdleSwitchDaemon,
  settle,
  verifyRuntime,
} from "./paseo.mjs";
import { bundledPi } from "./pi-runtime.mjs";
import {
  assertNoLinks,
  atomicWrite,
  loadManifest,
  prepareProfiles,
  projectRoot,
  verifyProfile,
} from "./profiles.mjs";

export async function installation(home) {
  return readFile(join(home, "installation.json"), "utf8")
    .then(JSON.parse)
    .catch((error) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
}
/** Cleanups to run if the process is interrupted while it holds the maintenance lock. */
export const onInterrupt = new Set();
/** Whether this process holds the scheduler pause; an interrupt removes only locks it holds. */
let paused = false;
const ownerRecord = (started = new Date()) =>
  `${JSON.stringify({ pid: process.pid, host: hostname(), boot: bootTime(), started: started.toISOString() })}\n`;
/**
 * Pause scheduled prompts: running plugins read LOCK at the start of every round. Returns when it
 * was taken (epoch ms). Throws while another command holds it.
 */
export async function pauseScheduler(home) {
  const path = await takeLock(home);
  paused = true;
  const started = new Date();
  await atomicWrite(join(path, "owner.json"), ownerRecord(started));
  return started.getTime();
}
export async function resumeScheduler(home) {
  if (!paused) return;
  paused = false;
  await rm(join(home, LOCK), { recursive: true, force: true });
}
/**
 * One maintenance command per home: it holds MUTEX for its whole run and, unless `pause` is false,
 * the scheduler pause too. A waiting update passes false and pauses for each activation attempt.
 */
export async function withMaintenance(home, action, { pause = true } = {}) {
  await assertNoLinks(home);
  await mkdir(home, { recursive: true, mode: 0o700 });
  if (process.env.ALLIANCE_PARENT_MAINTENANCE === String(process.ppid)) {
    // The candidate installer runs under the pause its parent update holds.
    const owner = await readFile(join(home, LOCK, "owner.json"), "utf8").then(JSON.parse);
    const hold = owner.holdId
      ? await readFile(join(home, "maintenance-hold.json"), "utf8").then(JSON.parse)
      : null;
    const controller =
      owner.controllerPid === process.ppid && hold?.id === owner.holdId && hold.phase !== "complete";
    if (owner.pid !== process.ppid && !controller) throw new Error("Parent maintenance lock does not match.");
    return action();
  }
  const mutex = await takeLock(home, MUTEX);
  // Interrupting a long wait must not leave a lock or a staged copy behind.
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"];
  const onSignal = (signal) => {
    for (const cleanup of onInterrupt)
      try {
        cleanup();
      } catch {}
    if (paused) rmSync(join(home, LOCK), { recursive: true, force: true });
    rmSync(mutex, { recursive: true, force: true });
    process.exit(128 + (signal === "SIGINT" ? 2 : signal === "SIGTERM" ? 15 : 1));
  };
  for (const signal of signals) process.on(signal, onSignal);
  try {
    await atomicWrite(join(mutex, "owner.json"), ownerRecord());
    // Releases before 0.1.19 take only the pause; refuse while one of their commands runs.
    const older = await lockState(home);
    if (older.held)
      throw new Error(
        `Another maintenance operation owns ${older.path}. If it crashed, verify its process has exited before removing this lock.`,
      );
    if (pause) await pauseScheduler(home);
    return await action();
  } finally {
    for (const signal of signals) process.off(signal, onSignal);
    await resumeScheduler(home);
    await rm(mutex, { recursive: true, force: true });
  }
}
export async function findExecutable(name) {
  for (const directory of (process.env.PATH ?? "").split(":")) {
    const candidate = resolve(directory, name);
    try {
      await access(candidate, constants.X_OK);
      return candidate;
    } catch {}
  }
  throw new Error(`${name} is missing from PATH. Install the native harness, then rerun setup.`);
}
const quote = (value) => `'${value.replaceAll("'", "'\\''")}'`;
const marker = "# Alliance Work managed launcher";
export async function writeLauncher(path, home, root) {
  await assertNoLinks(path);
  const old = await readFile(path, "utf8").catch((error) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (old && !old.includes(marker)) throw new Error(`Refusing to replace an unrelated executable: ${path}`);
  await atomicWrite(
    path,
    `#!/bin/sh\n${marker}\nexec ${quote(process.execPath)} ${quote(join(root, "scripts/cli.mjs"))} --home ${quote(home)} "$@"\n`,
  );
  await chmod(path, 0o755);
}
export async function snapshot(home, paseoHome, binPath) {
  const manifest = await loadManifest(home).catch((error) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  const paths = new Set([
    ...Object.values(manifest?.profiles ?? {}).flatMap((profile) => Object.keys(profile.files)),
    ...["profiles.json", "providers.json", "installation.json", "auth-source.json"].map((name) =>
      join(home, name),
    ),
    join(paseoHome, "config.json"),
    join(paseoHome, "alliance-instance.json"),
    binPath,
  ]);
  const files = {};
  for (const path of paths) {
    await assertNoLinks(path);
    try {
      files[path] = {
        bytes: (await readFile(path)).toString("base64"),
        mode: (await lstat(path)).mode & 0o777,
      };
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      files[path] = null;
    }
  }
  const backup = join(
    home,
    "backups",
    `${new Date().toISOString().replaceAll(":", "-")}-${randomUUID()}`,
    "managed-files.json",
  );
  await atomicWrite(backup, JSON.stringify(files));
  return { files, backup };
}
export async function restore(home, saved) {
  const current = await loadManifest(home).catch(() => null);
  for (const profile of Object.values(current?.profiles ?? {})) {
    for (const path of Object.keys(profile.files)) {
      if (path in saved.files) continue;
      await unlink(path).catch((error) => {
        if (error.code !== "ENOENT") throw error;
      });
      let parent = dirname(path);
      while (parent !== profile.home && parent !== dirname(parent)) {
        try {
          await rmdir(parent);
        } catch {
          break;
        }
        parent = dirname(parent);
      }
    }
  }
  for (const [path, value] of Object.entries(saved.files)) {
    if (value) {
      await atomicWrite(path, Buffer.from(value.bytes, "base64"));
      await chmod(path, value.mode);
    } else
      await unlink(path).catch((error) => {
        if (error.code !== "ENOENT") throw error;
      });
  }
}

export async function activate({
  home,
  paseoHome,
  root = projectRoot,
  port = 6771,
  binDir,
  isolatedRoot,
  authFrom,
  separateAuth = false,
}) {
  const previous = await installation(home);
  paseoHome = resolve(paseoHome ?? previous?.paseoHome ?? join(homedir(), ".paseo-alliance-work"));
  const binPath =
    previous?.binPath ?? join(resolve(binDir ?? join(homedir(), ".local/bin")), "alliance-work");
  const oldManifest = await loadManifest(home).catch((error) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  const previousRoot = previous?.root ?? oldManifest?.root ?? root;
  const state = await instanceState(paseoHome, root);
  if (state) {
    const owner = await readFile(join(paseoHome, "alliance-instance.json"), "utf8")
      .then(JSON.parse)
      .catch(() => null);
    if (owner?.allianceHome !== home)
      throw new Error("Selected Paseo home is not owned by this Alliance installation.");
    if (state.localDaemon === "running") await requireIdleSettled(paseoHome, root);
    else if (state.localDaemon !== "stopped") throw new Error("Daemon state unknown; no update applied.");
  }
  const pkg = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
  requireCompatibleDaemon(state?.daemonVersion, pkg.devDependencies["@getpaseo/cli"]);
  if (state?.localDaemon === "running") await requireIdleSwitchDaemon(paseoHome);
  const capabilities = await inspectCapabilities(root);
  if (!capabilities.ok) throw new Error("Candidate is missing required Alliance capabilities");
  const pi = await bundledPi(root);
  const codex = await resolveCodex(home);
  const executables = Object.fromEntries(
    await Promise.all(
      ["codex", "claude", "pi"].map(async (name) => {
        const executable =
          name === "codex"
            ? codex.executable
            : name === "pi" && pi
              ? pi.executable
              : await findExecutable(name);
        await access(executable, constants.X_OK);
        return [name, executable];
      }),
    ),
  );
  const devin = await configuredExecutable(home, "devin");
  if (devin) executables.devin = devin;
  const agy =
    (await configuredExecutable(home, "agy")) ?? (await findExecutable("agy").catch(() => undefined));
  if (agy) executables.agy = agy;
  else if (oldManifest?.profiles["agy-peer"])
    throw new Error("Installed agy profiles require agy on PATH; update refused.");
  run("npm", ["run", "typecheck"], { cwd: root, stdio: "inherit" });
  const saved = await snapshot(home, paseoHome, binPath);
  try {
    await prepareProfiles({ home, root, executables, isolatedRoot });
    if (authFrom) await setAuthSource(home, authFrom);
    else if (separateAuth) await setAuthSource(home, null);
    const runtime = await install({ home, paseoHome, port, root, previousRoot });
    await writeLauncher(binPath, home, root);
    const record = {
      version: pkg.version,
      sourceDigest: capabilities.sourceDigest,
      capabilities: capabilities.capabilities,
      root,
      home,
      paseoHome,
      binPath,
      previous:
        previous?.root !== root && previous
          ? { version: previous.version, root: previous.root }
          : previous?.previous,
      backup: saved.backup,
      installedAt: new Date().toISOString(),
    };
    await atomicWrite(join(home, "installation.json"), JSON.stringify(record, null, 2) + "\n");
    return {
      ...runtime,
      version: pkg.version,
      command: binPath,
      home,
      auth: await authStatus(home),
      ...(codex.warning ? { warnings: [codex.warning] } : {}),
    };
  } catch (error) {
    let recovery = "Managed files restored.";
    if (state?.localDaemon !== "running") {
      try {
        const created = await instanceState(paseoHome, root);
        if (created?.localDaemon === "running") {
          requireIdle(paseoHome, root);
          paseo(["daemon", "stop"], paseoHome, root);
        }
      } catch {
        recovery =
          "Managed files restored; could not verify cleanup of the newly started dedicated daemon. Check doctor/native status.";
      }
    }
    await restore(home, saved);
    if (state?.localDaemon === "running") {
      try {
        await settle("Daemon", async () => paseo(["daemon", "reload"], paseoHome, previousRoot));
        await reloadRegisteredPlugin(paseoHome, previousRoot);
        await verifyRuntime(paseoHome, previousRoot, { windowMs: ACTIVATION_SETTLE_MS });
      } catch {
        recovery =
          "Managed files restored; live recovery could not be verified. Run doctor before continuing.";
      }
    }
    throw new Error(`${error.message}\n${recovery} Backup: ${saved.backup}`);
  }
}

export async function doctor(home) {
  const findings = [];
  let manifest;
  try {
    manifest = await loadManifest(home);
    for (const [id, profile] of Object.entries(manifest.profiles)) {
      await verifyProfile(profile);
      await access(profile.executable, constants.X_OK);
      findings.push({ check: id, ok: true, skills: profile.skillDirectories.length });
    }
  } catch (error) {
    findings.push({ check: "profiles", ok: false, error: error.message });
  }
  // Advice only: an old Codex is reported, never a failed check, and never blocks an update.
  findings.push(...(await recordedCodexFinding(manifest).catch(() => [])));
  const auth = await authStatus(home);
  findings.push({ check: "codex-auth", ok: auth.ready !== false, ...auth });
  const record = await installation(home);
  try {
    findings.push({
      check: "capabilities",
      ...(await inspectCapabilities(record?.root ?? projectRoot, record?.sourceDigest)),
    });
  } catch (error) {
    findings.push({ check: "capabilities", ok: false, error: error.message });
  }
  const paseoHome = record?.paseoHome ?? join(homedir(), ".paseo-alliance-work");
  try {
    findings.push({
      check: "runtime",
      ok: true,
      ...(await verifyRuntime(paseoHome, record?.root ?? projectRoot)),
    });
  } catch (error) {
    findings.push({ check: "runtime", ok: false, error: error.message });
  }
  try {
    const store = await storeAccessAt(home);
    if (store)
      findings.push({
        check: "store",
        ok: store.access === "write",
        ...(store.access === "write"
          ? { level: store.level }
          : {
              access: store.access,
              level: store.level,
              neededLevel: store.access === "none" ? store.readLevel : store.writeLevel,
              markedBy: store.markedBy,
              error: store.message,
            }),
      });
  } catch (error) {
    findings.push({ check: "store", ok: false, error: `Could not read rooms.sqlite: ${error.message}` });
  }
  // Advice only: a full disk is reported, never a failed check, and never blocks an update.
  const disk = await diskHealth({ home, paseoHome }).catch((error) => ({
    warnings: [],
    error: error.message,
  }));
  findings.push({ check: "disk", ok: true, ...disk });
  if (!record)
    findings.push({
      check: "installation",
      ok: false,
      error: "Run ./install.sh to register this checkout and its CLI.",
    });
  return { ok: findings.every((finding) => finding.ok), version: record?.version, home, findings };
}
