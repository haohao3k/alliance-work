import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { isNewerRelease, verifyChecksum } from "../scripts/distribution.mjs";
import { restore, snapshot } from "../scripts/maintenance.mjs";
import {
  reloadPlugin,
  requireCompatibleDaemon,
  requireIdleSettled,
  requireIdleState,
  verifyRuntime,
} from "../scripts/paseo.mjs";
import { loadManifest, prepareProfiles, projectRoot, verifyProfile } from "../scripts/profiles.mjs";
import { AllianceRuntime } from "../server/runtime";
import { ROLE_WORD_BUDGETS } from "../shared/slp.mjs";
import { temporary } from "./temp";

const executables = { codex: "/usr/bin/false", claude: "/usr/bin/false", pi: "/usr/bin/false" };
async function fixture() {
  const dir = await temporary("alliance-maintenance-");
  const home = join(dir, "home");
  const isolatedRoot = join(dir, "profiles");
  const manifest = await prepareProfiles({ home, isolatedRoot, executables });
  return { dir, home, isolatedRoot, manifest };
}

test("an update drops the agy profiles a 0.2.6 install made and leaves their role homes and logins untouched", async () => {
  const f = await fixture();
  // What 0.2.6 prepared when agy was on PATH: five agy-<role> profiles beside the others, each with its own
  // role home holding managed skills and instructions, plus the Human's login in its os-home.
  const manifest = await loadManifest(f.home);
  const untouched: Record<string, Buffer> = {};
  for (const role of ["hq", "supervisor", "lead", "peer", "lens"]) {
    const source = manifest.profiles[`claude-${role}`];
    const roleHome = join(f.isolatedRoot, "agy", role);
    const files: Record<string, string> = {};
    for (const path of Object.keys(source.files).filter((path: string) => !path.endsWith("settings.json"))) {
      const target = join(roleHome, path.slice(source.home.length + 1));
      const bytes = await readFile(path);
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, bytes);
      files[target] = createHash("sha256").update(bytes).digest("hex");
      untouched[target] = bytes;
    }
    const token = join(roleHome, "os-home/.gemini/antigravity-cli/antigravity-oauth-token");
    await mkdir(dirname(token), { recursive: true });
    await writeFile(token, "synthetic", { mode: 0o600 });
    untouched[token] = Buffer.from("synthetic");
    manifest.profiles[`agy-${role}`] = {
      ...source,
      harness: "agy",
      home: roleHome,
      osHome: join(roleHome, "os-home"),
      files,
      skillDirectories: source.skillDirectories.map((dir: string) =>
        join(roleHome, dir.slice(source.home.length + 1)),
      ),
      skillEntries: [],
      extensionPaths: [],
    };
  }
  // An instruction the Human edited in one of them: still not a reason to refuse or to touch it.
  const edited = Object.keys(manifest.profiles["agy-peer"].files)[0];
  await writeFile(edited, "edited by hand");
  untouched[edited] = Buffer.from("edited by hand");
  await writeFile(join(f.home, "profiles.json"), `${JSON.stringify(manifest, null, 2)}\n`);

  const updated = await prepareProfiles({ home: f.home, isolatedRoot: f.isolatedRoot, executables });
  assert.deepEqual(
    Object.keys(updated.profiles).filter((id) => !/^(codex|claude|pi)-/.test(id)),
    [],
  );
  const providers = JSON.parse(await readFile(join(f.home, "providers.json"), "utf8"));
  assert.deepEqual(
    Object.keys(providers).filter((id) => !/^alliance-(codex|claude|pi)-/.test(id)),
    [],
  );
  for (const [path, bytes] of Object.entries(untouched)) assert.deepEqual(await readFile(path), bytes, path);
});

test("Pi native preferences survive verified launches and profile refresh without relaxing isolation", async () => {
  const f = await fixture();
  const profile = f.manifest.profiles["pi-peer"];
  const path = join(profile.home, "settings.json");
  const managed = JSON.parse(await readFile(path, "utf8"));
  const preferences = {
    lastChangelogVersion: "1.0.0",
    defaultProvider: "cpa",
    defaultModel: "glm-5.3-flash",
    defaultThinkingLevel: "medium",
    theme: "light",
  };
  await writeFile(path, JSON.stringify({ ...managed, ...preferences }));
  await verifyProfile(profile);
  const refreshed = await prepareProfiles({
    home: f.home,
    isolatedRoot: f.isolatedRoot,
    executables,
  });
  const settings = JSON.parse(await readFile(path, "utf8"));
  for (const [key, value] of Object.entries(preferences)) assert.equal(settings[key], value);
  assert.deepEqual(settings.packages, managed.packages);
  assert.deepEqual(settings.compaction, managed.compaction);
  for (const change of [
    { packages: ["unapproved-package"] },
    { extensions: ["/unapproved-extension.mjs"] },
    { compaction: { enabled: false } },
  ]) {
    await writeFile(path, JSON.stringify({ ...settings, ...change }));
    await assert.rejects(verifyProfile(refreshed.profiles["pi-peer"]), /Managed profile file changed/);
  }
});

test("profile updates preflight every role before overwriting an earlier role", async () => {
  const f = await fixture();
  const candidate = join(f.dir, "candidate");
  await cp(join(projectRoot, "room"), join(candidate, "room"), { recursive: true });
  const ownership = join(candidate, "room/policies/agent-ownership.md");
  await writeFile(ownership, (await readFile(ownership, "utf8")) + "\nCandidate ownership policy.\n");
  const early = join(f.manifest.profiles["codex-hq"].home, "root-instructions.md");
  const before = await readFile(early);
  const late = join(f.manifest.profiles["pi-lens"].home, "settings.json");
  await writeFile(late, '{"handwritten":true}\n');
  await assert.rejects(
    prepareProfiles({ home: f.home, isolatedRoot: f.isolatedRoot, executables, root: candidate }),
    /unowned/,
  );
  assert.deepEqual(await readFile(early), before);
  assert.equal(await readFile(late, "utf8"), '{"handwritten":true}\n');
});

test("role instructions stay within lean SLP word budgets; Peer and Lens carry no owner orchestration", async () => {
  const f = await fixture();
  // Every session pays for these words on every turn; owner duties belong only to owner roles,
  // and read-only Lenses skip mutable-execution operating boilerplate.
  const worker = (role: string) => ["peer", "lens"].includes(role);
  const budgets: Record<string, number> = ROLE_WORD_BUDGETS;
  const duties = await readFile(join(projectRoot, "room/policies/owner-duties.md"), "utf8");
  const operating = await readFile(join(projectRoot, "room/policies/operating-contract.md"), "utf8");
  for (const [id, profile] of Object.entries(f.manifest.profiles)) {
    const text = await readFile(join(profile.home, "root-instructions.md"), "utf8");
    const words = text.split(/\s+/).filter(Boolean).length;
    const budget = budgets[profile.role];
    assert.ok(words <= budget, `${id} has ${words} words; budget ${budget}`);
    assert.equal(text.includes(duties), !worker(profile.role), `${id}: owner duties`);
    assert.equal(text.includes(operating), profile.role !== "lens", `${id}: operating contract`);
    if (worker(profile.role)) {
      for (const ownerVerb of ["create_agent", "create_workspace", "members owner"]) {
        assert.equal(text.includes(ownerVerb), false, `${id} must not carry owner verb ${ownerVerb}`);
      }
    }
  }
});

test("rollback onto a release before 0.1.19 builds the role prompts that release shipped", async () => {
  const f = await fixture();
  // Rollback activates the previous root with this release's installer code.
  const previous = join(f.dir, "previous");
  await cp(join(projectRoot, "room"), join(previous, "room"), { recursive: true });
  await rm(join(previous, "room/policies/owner-duties.md"), { force: true });
  // This release ships no model policy file; the release being rolled back to did.
  await writeFile(
    join(previous, "room/policies/model-selection.md"),
    "# Model selection\nLegacy policy text.\n",
  );
  const manifest = await prepareProfiles({
    home: f.home,
    isolatedRoot: f.isolatedRoot,
    executables,
    root: previous,
  });
  // Those releases gave every role, Peer and Lens included, the model policy.
  const shared = [await readFile(join(previous, "room/policies/model-selection.md"), "utf8")];
  for (const [id, profile] of Object.entries(manifest.profiles)) {
    const text = await readFile(join(profile.home, "root-instructions.md"), "utf8");
    assert.ok(
      shared.every((policy) => text.includes(policy)),
      `${id} lacks the shared policy files`,
    );
  }
});

test("rollback restores managed profiles/config while preserving auth, sessions and room artifacts", async () => {
  const f = await fixture();
  const paseo = join(f.dir, "paseo");
  const bin = join(f.dir, "bin/alliance-work");
  await mkdir(paseo);
  await writeFile(join(paseo, "config.json"), '{"listen":"unchanged"}');
  const role = f.manifest.profiles["codex-lead"];
  const auth = join(role.home, "auth.json");
  await writeFile(auth, '{"fixture":"private-session"}', { mode: 0o600 });
  await mkdir(join(f.home, "rooms/example"), { recursive: true });
  await writeFile(join(f.home, "rooms/example/assignment.md"), "Keep the real assignment.");
  const saved = await snapshot(f.home, paseo, bin);
  const instruction = join(role.home, "root-instructions.md");
  const original = await readFile(instruction);
  await writeFile(instruction, "broken candidate");
  await writeFile(join(paseo, "config.json"), "{}");
  await restore(f.home, saved);
  assert.deepEqual(await readFile(instruction), original);
  assert.equal(await readFile(join(paseo, "config.json"), "utf8"), '{"listen":"unchanged"}');
  assert.equal(await readFile(auth, "utf8"), '{"fixture":"private-session"}');
  assert.equal(
    await readFile(join(f.home, "rooms/example/assignment.md"), "utf8"),
    "Keep the real assignment.",
  );
  assert(!(await readFile(saved.backup, "utf8")).includes(auth));
  assert.equal((await loadManifest(f.home)).profiles["codex-lead"].home, role.home);
});

test("maintenance refuses active agents, scripts and unknown readback", () => {
  requireIdleState([{ id: "finished", status: "idle" }], []);
  requireIdleState([{ id: "closed-after-restart", status: "closed" }], []);
  assert.throws(() => requireIdleState([{ id: "working", status: "running" }], []), /working:running/);
  assert.throws(() => requireIdleState([], [{ scriptName: "dev", lifecycle: "running" }]), /dev:running/);
  assert.throws(() => requireIdleState([{ id: "unknown" }], []), /blocked/);
  assert.throws(() => requireIdleState(null, []), /unknown/);
});

test("a runtime check survives the daemon resetting the idle connection it reuses", async () => {
  const root = await temporary("alliance-runtime-check-");
  // The second check's first probe is reset, as when the daemon closed the pooled keep-alive socket
  // while the checking process was blocked in a paseo call.
  let requests = 0;
  const server = createServer((request, response) => {
    if (++requests === 3) return request.socket.resetAndDestroy();
    response.end("ok");
  });
  // This daemon has no provider list: the check's websocket is refused and the HTTP probes stand alone.
  server.on("upgrade", (_request, socket) => socket.destroy());
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert(address && typeof address !== "string");
  // The release's Paseo CLI: a stand-in reporting a reachable daemon that runs this plugin source.
  const paseoCli = join(root, "node_modules/@getpaseo/cli/bin/paseo");
  await mkdir(dirname(paseoCli), { recursive: true });
  await writeFile(
    paseoCli,
    `console.log(JSON.stringify(process.argv[2] === "daemon"
  ? { localDaemon: "running", connectedDaemon: "reachable", listen: "127.0.0.1:${address.port}", daemonVersion: "0.12.0" }
  : [{ id: "alliance-work", status: "running", path: ${JSON.stringify(root)} }]));\n`,
  );
  const paseoHome = join(root, "paseo");
  await mkdir(paseoHome);
  await writeFile(join(paseoHome, "config.json"), "{}");
  try {
    for (let check = 0; check < 2; check++)
      assert.equal((await verifyRuntime(paseoHome, root)).plugin, "running");
    assert.equal(requests, 5, "the reset probe was retried once");
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

// A virtual clock for the settle window: each call to now() costs a second, each sleep its length.
function clock() {
  let at = 0;
  const sleeps: number[] = [];
  return {
    sleeps,
    now: () => (at += 1000),
    sleep: async (ms: number) => {
      sleeps.push(ms);
      at += ms;
    },
    log: () => undefined,
  };
}

// As host-alpha's Paseo 0.16.2 reported a reload whose child missed the 30 s initialize deadline.
const lateInitialize = `Paseo plugin reload alliance-work failed: ${JSON.stringify({
  error: {
    name: "DaemonRpcError",
    requestType: "plugin.reload.request",
    code: "handler_error",
    message:
      "Request failed: Plugin alliance-work did not initialize requestType=plugin.reload.request code=handler_error",
  },
})}`;

test("a plugin reload is repeated within the settle window only while the host is slow", async () => {
  const root = await temporary("alliance-reload-retry-");
  // The release's Paseo CLI: a stand-in that fails each reload with the next scripted error.
  const paseoCli = join(root, "node_modules/@getpaseo/cli/bin/paseo");
  await mkdir(dirname(paseoCli), { recursive: true });
  const script = join(root, "errors.json"),
    calls = join(root, "calls");
  await writeFile(
    paseoCli,
    `import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
appendFileSync(${JSON.stringify(calls)}, "x");
const [error, ...rest] = JSON.parse(readFileSync(${JSON.stringify(script)}, "utf8"));
writeFileSync(${JSON.stringify(script)}, JSON.stringify(rest));
if (error) { console.error(error); process.exit(1); }
console.log("{}");\n`,
  );
  const windowMs = 240000;
  const attempts = async (errors: (string | null)[]) => {
    await writeFile(script, JSON.stringify(errors));
    await writeFile(calls, "");
    const time = clock();
    try {
      await reloadPlugin(join(root, "paseo"), root, { windowMs, ...time });
      return { calls: (await readFile(calls, "utf8")).length, sleeps: time.sleeps };
    } catch (error) {
      return {
        calls: (await readFile(calls, "utf8")).length,
        sleeps: time.sleeps,
        error: (error as Error).message,
      };
    }
  };
  const recovered = await attempts([lateInitialize, lateInitialize, null]);
  assert.equal(recovered.calls, 3);
  assert.deepEqual(recovered.sleeps, [5000, 15000], "retries are spaced, never a tight loop");

  const never = await attempts(Array(50).fill(lateInitialize));
  assert.match(never.error ?? "", /did not initialize/);
  assert(never.calls > 4, "more than the former three retries");
  assert(never.calls < 12, "bounded");
  assert(never.sleeps.every((ms) => ms >= 5000));
  assert(never.sleeps.reduce((a, b) => a + b, 0) <= windowMs, "the waits stay inside the window");

  const slowDaemon = await attempts(["spawnSync node ETIMEDOUT", "Alliance daemon is not reachable", null]);
  assert.equal(slowDaemon.calls, 3, "a timed-out or unreachable daemon is waited for like a missed deadline");

  const other = await attempts(["Plugin alliance-work exited during initialization", null]);
  assert.equal(other.calls, 1, "a plugin that fails on its own is not reloaded again");
  assert.match(other.error ?? "", /exited during initialization/);
});

test("the runtime check waits for a daemon that is unreachable under load, then fails once the window ends", async () => {
  const root = await temporary("alliance-runtime-settle-");
  const server = createServer((_request, response) => response.end("ok"));
  server.on("upgrade", (_request, socket) => socket.destroy());
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert(address && typeof address !== "string");
  // The release's Paseo CLI: `daemon status` reports the daemon unreachable (its 1.5 s probe missed)
  // for the first `unreachable` calls, as host-alpha's did right after a reload; then it answers.
  const paseoCli = join(root, "node_modules/@getpaseo/cli/bin/paseo");
  await mkdir(dirname(paseoCli), { recursive: true });
  const counter = join(root, "status-calls");
  await writeFile(counter, "0");
  await writeFile(join(root, "unreachable"), "2");
  await writeFile(
    paseoCli,
    `import { readFileSync, writeFileSync } from "node:fs";
if (process.argv[2] === "daemon") {
  const calls = Number(readFileSync(${JSON.stringify(counter)}, "utf8")) + 1;
  writeFileSync(${JSON.stringify(counter)}, String(calls));
  const missed = calls <= Number(readFileSync(${JSON.stringify(join(root, "unreachable"))}, "utf8"));
  console.log(JSON.stringify({ localDaemon: "running", connectedDaemon: missed ? "unreachable" : "reachable", listen: "127.0.0.1:${address.port}", daemonVersion: "0.12.0" }));
} else console.log(JSON.stringify([{ id: "alliance-work", status: "running", path: ${JSON.stringify(root)} }]));\n`,
  );
  const paseoHome = join(root, "paseo");
  await mkdir(paseoHome);
  await writeFile(join(paseoHome, "config.json"), "{}");
  const windowMs = 240000;
  try {
    const slow = clock();
    assert.equal((await verifyRuntime(paseoHome, root, { windowMs, ...slow })).plugin, "running");
    assert.deepEqual(slow.sleeps, [5000, 15000]);

    await writeFile(counter, "0");
    await writeFile(join(root, "unreachable"), "1000");
    const stuck = clock();
    await assert.rejects(verifyRuntime(paseoHome, root, { windowMs, ...stuck }), /not reachable/);
    assert(stuck.sleeps.length > 3 && stuck.sleeps.length < 15, "bounded attempts");
    assert(stuck.sleeps.reduce((a, b) => a + b, 0) <= windowMs);

    await writeFile(counter, "0");
    await assert.rejects(
      verifyRuntime(paseoHome, root),
      /not reachable/,
      "doctor reads the runtime without waiting",
    );
    assert.equal(await readFile(counter, "utf8"), "1");
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test("the idle readback waits out a daemon that times out under load but never accepts a busy one", async () => {
  const root = await temporary("alliance-idle-settle-");
  const paseoCli = join(root, "node_modules/@getpaseo/cli/bin/paseo");
  await mkdir(dirname(paseoCli), { recursive: true });
  const timeouts = join(root, "timeouts"),
    agents = join(root, "agents.json"),
    calls = join(root, "calls");
  await writeFile(
    paseoCli,
    `import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
if (process.argv[2] === "agent") {
  appendFileSync(${JSON.stringify(calls)}, "x");
  const left = Number(readFileSync(${JSON.stringify(timeouts)}, "utf8"));
  if (left > 0) { writeFileSync(${JSON.stringify(timeouts)}, String(left - 1)); console.error("spawnSync node ETIMEDOUT"); process.exit(1); }
  console.log(readFileSync(${JSON.stringify(agents)}, "utf8"));
} else console.log("[]");\n`,
  );
  const read = async (timedOut: number, list: unknown[]) => {
    await writeFile(timeouts, String(timedOut));
    await writeFile(agents, JSON.stringify(list));
    await writeFile(calls, "");
    const time = clock();
    const result = await requireIdleSettled(join(root, "paseo"), root, { windowMs: 240000, ...time }).then(
      () => "idle",
      (error) => (error as Error).message,
    );
    return { result, calls: (await readFile(calls, "utf8")).length, sleeps: time.sleeps };
  };
  assert.deepEqual(await read(2, []), { result: "idle", calls: 3, sleeps: [5000, 15000] });
  const busy = await read(0, [{ id: "working", status: "running" }]);
  assert.match(busy.result, /working:running/);
  assert.equal(busy.calls, 1, "a busy runtime is refused at once, not waited for");
  const stuck = await read(1000, []);
  assert.match(stuck.result, /ETIMEDOUT/);
  assert(stuck.sleeps.reduce((a, b) => a + b, 0) <= 240000);
});

test("release corruption is rejected before extraction/activation", () => {
  assert.equal(
    isNewerRelease("v0.1.0", "0.1.1"),
    false,
    "A latest-release pointer must not downgrade the installation",
  );
  const archive = Buffer.from("release fixture");
  const hash = createHash("sha256").update(archive).digest("hex");
  assert.equal(verifyChecksum(archive, `${hash}  release.tar.gz\n`, "release.tar.gz"), hash);
  assert.throws(
    () => verifyChecksum(Buffer.from("changed"), `${hash}  release.tar.gz\n`, "release.tar.gz"),
    /Checksum mismatch/,
  );
});

test("update --check uses the private edition without creating or changing installation state", async () => {
  const dir = await temporary("alliance-update-check-");
  const bin = join(dir, "bin"),
    home = join(dir, "home");
  await mkdir(bin);
  await mkdir(home);
  await writeFile(join(home, "installation.json"), JSON.stringify({ version: "0.1.0" }));
  await writeFile(join(home, "untouched"), "user state");
  await writeFile(
    join(bin, "gh"),
    `#!/bin/sh
case " $* " in
  *" --repo haohao3k/alliance-work "*) ;;
  *) echo 'Refusing a release request outside the public edition' >&2; exit 1 ;;
esac
printf '%s\\n' '{"tagName":"v0.1.1","url":"https://github.com/haohao3k/alliance-work/releases/tag/v0.1.1"}'
`,
    { mode: 0o755 },
  );
  const before = await readFile(join(home, "installation.json"));
  const result = spawnSync(
    process.execPath,
    [join(projectRoot, "scripts/cli.mjs"), "update", "--check", "--home", home],
    { encoding: "utf8", env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).updateAvailable, true);
  assert.equal(
    JSON.parse(result.stdout).url,
    "https://github.com/haohao3k/alliance-work/releases/tag/v0.1.1",
  );
  assert.deepEqual(await readFile(join(home, "installation.json")), before);
  assert.deepEqual((await readdir(home)).sort(), ["installation.json", "untouched"]);
});

/**
 * Runs `update --wait-idle 1` from a terminal. The candidate notes who holds the scheduler pause
 * (the lock running plugins read) while it is checked and at each activation attempt. Its
 * installer finds the host busy twice; meanwhile another installer activates this same release.
 */
async function waitingUpdate(...extra: string[]) {
  const dir = await temporary("alliance-update-wait-");
  const bin = join(dir, "bin"),
    home = join(dir, "home"),
    paseoHome = join(dir, "paseo"),
    published = join(dir, "published"),
    candidate = join(dir, "source", "alliance-work"),
    log = join(dir, "pause.jsonl");
  for (const path of [bin, home, paseoHome, published, join(candidate, "scripts")])
    await mkdir(path, { recursive: true });
  await writeFile(
    join(paseoHome, "config.json"),
    JSON.stringify({ version: 1, daemon: { listen: "127.0.0.1:1" } }),
  );
  await writeFile(join(home, "installation.json"), JSON.stringify({ version: "0.1.0", home, paseoHome }));
  const note = `import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
const { FIXTURE_HOME: home, FIXTURE_LOG: log } = process.env;
const phase = process.argv[2] === "install" ? "attempt" : "staging";
let pause = null;
try { pause = JSON.parse(readFileSync(home + "/.maintenance-lock/owner.json", "utf8")); } catch {}
const entry = { phase, pause };
if (phase === "staging")
  entry.other = spawnSync(process.execPath, [process.env.FIXTURE_CLI, "auth", "codex", "--separate", "--home", home], { encoding: "utf8" }).stderr;
appendFileSync(log, JSON.stringify(entry) + "\\n");
const attempts = readFileSync(log, "utf8").split("\\n").filter((line) => line.includes('"attempt"')).length;
if (phase === "attempt" && attempts === 2) {
  const installed = JSON.parse(readFileSync(home + "/installation.json", "utf8"));
  writeFileSync(home + "/installation.json", JSON.stringify({ ...installed, version: "9.9.9" }));
}
if (phase === "attempt") process.exit(attempts < 3 ? 75 : 0);
`;
  await writeFile(join(candidate, "scripts/cli.mjs"), note);
  await writeFile(
    join(candidate, "package.json"),
    JSON.stringify({ name: "alliance-work", version: "9.9.9", scripts: { check: "node scripts/cli.mjs" } }),
  );
  await writeFile(
    join(candidate, "package-lock.json"),
    JSON.stringify({
      name: "alliance-work",
      version: "9.9.9",
      lockfileVersion: 3,
      requires: true,
      packages: { "": { name: "alliance-work", version: "9.9.9" } },
    }),
  );
  const archive = join(published, "alliance-work-v9.9.9.tar.gz");
  spawnSync("tar", ["-czf", archive, "-C", dirname(candidate), "alliance-work"], {
    env: { ...process.env, COPYFILE_DISABLE: "1" },
  });
  const hash = createHash("sha256")
    .update(await readFile(archive))
    .digest("hex");
  await writeFile(join(published, "checksums.txt"), `${hash}  alliance-work-v9.9.9.tar.gz\n`);
  await writeFile(
    join(bin, "gh"),
    `#!/bin/sh
case "$1 $2" in
  "release view") printf '%s\\n' '{"tagName":"v9.9.9","url":"https://example.invalid/v9.9.9"}' ;;
  "release download") while [ "$#" -gt 0 ]; do [ "$1" = "--dir" ] && cp '${archive}' '${published}/checksums.txt' "$2"; shift; done ;;
  *) exit 1 ;;
esac
`,
    { mode: 0o755 },
  );
  const cli = join(projectRoot, "scripts/cli.mjs");
  // Run as from a terminal: under npm test, npm's exported settings would reach the staged npm ci.
  const terminal = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^npm_/i.test(name)));
  const update = spawnSync(process.execPath, [cli, "update", "--wait-idle", "1", ...extra, "--home", home], {
    encoding: "utf8",
    timeout: 120000,
    env: {
      ...terminal,
      PATH: `${bin}:${process.env.PATH}`,
      PASEO_AGENT_ID: "",
      ALLIANCE_ROLE: "",
      ALLIANCE_BOUND_ROOM: "",
      FIXTURE_HOME: home,
      FIXTURE_LOG: log,
      FIXTURE_CLI: cli,
    },
  });
  const entries = async () =>
    (await readFile(log, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
  return { update, home, entries };
}

test("a waiting update pauses scheduled prompts only for each activation attempt it still needs", async () => {
  const { update, home, entries } = await waitingUpdate();
  assert.equal(update.status, 0, update.stderr);
  const [staging, ...attempts] = await entries();
  assert.equal(staging.pause, null, "while it stages and waits, owners keep receiving handbacks");
  assert.match(staging.other, /Another maintenance operation/, "it still excludes other maintenance");
  assert.deepEqual(
    attempts.map((attempt) => attempt.pause?.pid),
    [update.pid, update.pid],
    "each activation attempt runs paused",
  );
  assert.notEqual(attempts[0].pause.started, attempts[1].pause.started, "a busy attempt releases the pause");
  // The release became active meanwhile: no third attempt, and nothing staged or locked remains.
  assert.match(update.stdout, /v9\.9\.9/);
  assert.deepEqual(await readdir(join(home, "releases")), []);
  assert.deepEqual(
    (await readdir(home)).filter((name) => name.startsWith(".maintenance")),
    [],
    "no lock is left behind",
  );
});

test("with --hold a waiting update keeps scheduled prompts paused from the end of staging through activation", async () => {
  const { update, home, entries } = await waitingUpdate("--hold");
  assert.equal(update.status, 0, update.stderr);
  const [staging, ...attempts] = await entries();
  assert.equal(staging.pause, null, "while it stages, owners keep receiving handbacks");
  // Agents an operator stops while it waits are not woken: one pause spans every attempt.
  assert.deepEqual(
    attempts.map((attempt) => attempt.pause?.pid),
    [update.pid, update.pid],
  );
  assert.equal(attempts[1].pause.started, attempts[0].pause.started, "a busy attempt keeps the pause");
  assert.deepEqual(
    (await readdir(home)).filter((name) => name.startsWith(".maintenance")),
    [],
    "the pause ends with the update",
  );
  // Without a wait the whole update runs paused already; --hold alone is refused, not ignored.
  const bare = spawnSync(
    process.execPath,
    [join(projectRoot, "scripts/cli.mjs"), "update", "--hold", "--home", home],
    { encoding: "utf8" },
  );
  assert.equal(bare.status, 1);
  assert.match(bare.stderr, /--wait-idle/);
});

test("an activation attempt waits for a scheduler round that began after the pause, or for no plugin at all", async () => {
  // Loaded here: 0.1.19 adds it, and the rest of this file still runs against older releases.
  const { schedulerPaused } = await import("../scripts/paseo.mjs");
  const since = Date.now();
  const round = (offset: number) => ({ checkedAt: new Date(since + offset).toISOString() });
  // A round that began before the pause may still send; the next one reads the pause first.
  const answers = [{ checkedAt: null }, round(-4000), round(10)];
  let polls = 0;
  const running = async () => true;
  assert.equal(
    await schedulerPaused(since, { health: async () => answers[polls++], running, interval: 1 }),
    true,
  );
  assert.equal(polls, 3);
  const stuck = { health: async () => round(-1), running, interval: 1, timeoutMs: 30 };
  assert.equal(await schedulerPaused(since, stuck), false, "a stuck round blocks activation");
  // Without an answer only a plugin that is not running shows that no round is in flight.
  const silent = {
    health: async () => {
      throw new Error("Plugin RPC failed");
    },
    interval: 1,
    timeoutMs: 30,
  };
  assert.equal(await schedulerPaused(since, { ...silent, running }), false);
  assert.equal(await schedulerPaused(since, { ...silent, running: async () => false }), true);
});

test("an activation probes alliance providers left in error by a stale workspace and fails only if one stays in error", async () => {
  const { requireProvidersSettled } = await import("../scripts/paseo.mjs");
  const stale = "spawn /usr/bin/node ENOENT";
  // A fake daemon: each provider's status per read, and what a diagnostic probe turns it into.
  const daemon = (states: Record<string, string[]>, probeTo: Record<string, string> = {}) => {
    const probed: string[] = [];
    const client = {
      connect: async () => undefined,
      close: async () => undefined,
      getProvidersSnapshot: async () => ({
        entries: [
          { provider: "claude", status: "error", error: "not ours" },
          ...Object.entries(states).map(([provider, seq]) => ({
            provider,
            status: seq.length > 1 ? seq.shift() : seq[0],
            error: stale,
          })),
        ],
      }),
      getProviderDiagnostic: async (id: string) => {
        probed.push(id);
        if (probeTo[id]) states[id] = [probeTo[id]];
      },
    };
    return { client, probed };
  };
  const quick = { interval: 1, timeoutMs: 50 };

  const healthy = daemon({
    "alliance-pi-a": ["ready"],
    "alliance-codex": ["ready"],
  });
  await requireProvidersSettled(healthy.client, quick);
  assert.deepEqual(healthy.probed, [], "nothing in error, nothing probed");

  const recovering = daemon(
    { "alliance-pi-a": ["error"], "alliance-codex": ["ready"] },
    { "alliance-pi-a": "ready" },
  );
  await requireProvidersSettled(recovering.client, quick);
  assert.deepEqual(recovering.probed, ["alliance-pi-a"], "only the alliance entry in error, once");

  const stuck = daemon({
    "alliance-pi-a": ["error"],
    "alliance-pi-b": ["error"],
    "alliance-codex": ["ready"],
  });
  await assert.rejects(
    requireProvidersSettled(stuck.client, quick),
    /alliance-pi-a \(spawn \/usr\/bin\/node ENOENT\); alliance-pi-b[\s\S]*workspace whose directory/,
  );
  assert.deepEqual(stuck.probed, ["alliance-pi-a", "alliance-pi-b"]);

  // Providers still registering are waited for, not probed or misreported.
  const loading = daemon({ "alliance-pi-a": ["loading", "loading", "ready"] });
  await requireProvidersSettled(loading.client, quick);
  assert.deepEqual(loading.probed, []);

  const unavailable = daemon({ "alliance-pi-a": ["error"] });
  unavailable.client.getProvidersSnapshot = async () => {
    throw new Error("Providers request failed");
  };
  await requireProvidersSettled(unavailable.client, quick);
  assert.deepEqual(unavailable.probed, []);

  // An unsigned-in native AGY ACP role replies "Authentication required" after initialize; that must not block activation,
  // whereas any real error (like ENOENT) on an AGY provider still fails activation.
  const unsignedAgy = {
    probed: [] as string[],
    client: {
      connect: async () => undefined,
      close: async () => undefined,
      getProvidersSnapshot: async () => ({
        entries: [{ provider: "alliance-agy-peer", status: "error", error: "Authentication required" }],
      }),
      getProviderDiagnostic: async (id: string) => {
        unsignedAgy.probed.push(id);
      },
    },
  };
  await requireProvidersSettled(unsignedAgy.client, quick);
  assert.deepEqual(unsignedAgy.probed, []);
  const brokenAgy = daemon({ "alliance-agy-peer": ["error"] });
  await assert.rejects(requireProvidersSettled(brokenAgy.client, quick), /alliance-agy-peer \(spawn/);
});

test("native Codex project trust survives profile verification and refresh without allowing other config drift", async () => {
  const f = await fixture();
  const profile = f.manifest.profiles["codex-peer"];
  const path = join(profile.home, "config.toml");
  const nativeConfig =
    (await readFile(path, "utf8")) + '\n[projects."/temporary/demo"]\ntrust_level = "trusted"\n';
  await writeFile(path, nativeConfig);
  await verifyProfile(profile);
  const runtime = await new AllianceRuntime(f.home).ready();
  try {
    await runtime.profile("alliance-codex-peer");
  } finally {
    runtime.close();
  }
  const refreshed = await prepareProfiles({ home: f.home, executables });
  assert.equal(await readFile(path, "utf8"), nativeConfig);
  await verifyProfile(refreshed.profiles["codex-peer"]);
  await writeFile(path, nativeConfig + '\n[mcp_servers.unmanaged]\ncommand="unexpected"\n');
  await assert.rejects(verifyProfile(refreshed.profiles["codex-peer"]), /changed/);
});

test("daemon compatibility accepts only the pinned runtime and the validated newer host", () => {
  requireCompatibleDaemon("0.16.2", "0.16.2");
  for (const version of ["0.11.2", "0.12.0", "0.14.0", "0.15.2", "0.15.3", "0.16.0-beta.1"])
    assert.throws(() => requireCompatibleDaemon(version, "0.16.2"), /not validated/);
});

test("stable updates accept installed host prereleases without downgrading a newer base", () => {
  assert.equal(isNewerRelease("v0.1.5", "0.1.4-host.1"), true);
  assert.equal(isNewerRelease("v0.1.4", "0.1.4-host.2"), true);
  assert.equal(isNewerRelease("v0.1.4", "0.1.5-host.1"), false);
});

test("analysis acceptance CLI refuses promotion to product scope before reading evidence", () => {
  const result = spawnSync(
    process.execPath,
    [
      join(projectRoot, "scripts/cli.mjs"),
      "accept",
      "--agent",
      "analysis-fixture",
      "--report",
      "/missing/report.json",
      "--analysis-root",
      "/missing/bundle",
      "--product",
      "/missing/product.json",
    ],
    { encoding: "utf8", timeout: 15000 },
  );
  assert.equal(result.status, 1);
  assert.match(result.stderr, /technical analysis only/);
});

test("install recognizes pre-ACP 0.2.6 alliance-agy-* commands from the same Alliance home and rejects foreign ones", async () => {
  const { ownedLegacyAgyCommand } = await import("../scripts/install.mjs");
  const ctx = {
    home: "/tmp/alliance-home",
    root: "/tmp/alliance-src",
    previousRoot: "/tmp/alliance-home/releases/v0.2.9-abc",
  };
  assert.equal(
    ownedLegacyAgyCommand(
      "alliance-agy-peer",
      [
        "/usr/local/bin/node",
        "/tmp/alliance-home/releases/v0.2.6-old/scripts/launch.mjs",
        ctx.home,
        "agy-peer",
      ],
      ctx,
    ),
    true,
  );
  assert.equal(
    ownedLegacyAgyCommand(
      "alliance-agy-peer",
      ["/usr/local/bin/node", "/tmp/other-home/releases/v0.2.6-old/scripts/launch.mjs", ctx.home, "agy-peer"],
      ctx,
    ),
    false,
  );
  assert.equal(
    ownedLegacyAgyCommand(
      "alliance-agy-peer",
      [
        "/usr/local/bin/node",
        "/tmp/alliance-home/releases/v0.2.6-old/scripts/launch.mjs",
        "/tmp/other-home",
        "agy-peer",
      ],
      ctx,
    ),
    false,
  );
  assert.equal(
    ownedLegacyAgyCommand(
      "alliance-codex-peer",
      [
        "/usr/local/bin/node",
        "/tmp/alliance-home/releases/v0.2.6-old/scripts/launch.mjs",
        ctx.home,
        "codex-peer",
      ],
      ctx,
    ),
    false,
  );
});

test("re-enabling a previously retired AGY harness upgrades unmodified managed files from backup hashes and still refuses modified ones", async () => {
  const root = await temporary("alliance-agy-reenable-");
  const home = join(root, "home");
  const isolatedRoot = join(root, "roles");
  const withAgy = { ...executables, agy: process.execPath };
  const initial = await prepareProfiles({ home, isolatedRoot, executables: withAgy });
  const skillPath = join(initial.profiles["agy-hq"].home, "skills/alliance-friction/SKILL.md");

  // Simulate a 0.2.6 -> 0.2.9 host: backup retains the 0.2.6 manifest hash, while the live file has
  // older content from 0.2.6 and 0.2.9 dropped agy-* from profiles.json without retiredProfiles.
  const oldContent = "# Older 0.2.6 bundled skill\n";
  await writeFile(skillPath, oldContent);
  const { createHash } = await import("node:crypto");
  const oldHash = createHash("sha256").update(oldContent).digest("hex");
  const backupManifest = structuredClone(initial);
  backupManifest.profiles["agy-hq"].files[skillPath] = oldHash;
  const backupDir = join(home, "backups/2026-11-25T14-39-55.000Z-legacy");
  await mkdir(backupDir, { recursive: true });
  await writeFile(
    join(backupDir, "managed-files.json"),
    JSON.stringify({
      [join(home, "profiles.json")]: {
        bytes: Buffer.from(JSON.stringify(backupManifest)).toString("base64"),
        mode: 0o600,
      },
    }),
  );
  // Drop agy-* from current profiles.json (as 0.2.9 did, with no retiredProfiles field).
  const retired = await prepareProfiles({ home, isolatedRoot, executables });
  const withoutRetired = { ...retired, retiredProfiles: undefined };
  await writeFile(join(home, "profiles.json"), `${JSON.stringify(withoutRetired, null, 2)}\n`);

  // Re-enabling AGY verifies the exact backup hash and upgrades cleanly.
  const upgraded = await prepareProfiles({ home, isolatedRoot, executables: withAgy });
  assert.ok(upgraded.profiles["agy-hq"]);
  assert.notEqual(await readFile(skillPath, "utf8"), oldContent);

  // If the file on disk was modified by the user (1 byte different), re-enabling still refuses it.
  await prepareProfiles({ home, isolatedRoot, executables });
  await writeFile(skillPath, `${oldContent}user-edit\n`);
  await assert.rejects(
    prepareProfiles({ home, isolatedRoot, executables: withAgy }),
    /Refusing to overwrite unowned file/,
  );
});
