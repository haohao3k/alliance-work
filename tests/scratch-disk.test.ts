import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync } from "node:fs";
import { chmod, mkdir, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { test } from "node:test";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import contribute from "../index.server";
import { launchPlan, profileEnvironment } from "../scripts/launch.mjs";
import { prepareProfiles, projectRoot } from "../scripts/profiles.mjs";
import {
  cleanOwnScratch,
  ensureScratch,
  installationKey,
  installationScratch,
  ownScratch,
  scratchEnvironment,
  scratchPath,
} from "../server/scratch.mjs";
import { scratchFixture } from "./disk-fixture";

const uid = process.getuid?.() ?? 0;

test("every session gets its own owner-only scratch, namespaced by installation, room and agent", async () => {
  const f = await scratchFixture();
  const other = join(f.root, "other-home");
  await mkdir(other);
  const a = ensureScratch(f.home, "room-1", "agent-a", { env: f.env });
  const b = ensureScratch(f.home, "room-1", "agent-b", { env: f.env });
  const c = ensureScratch(f.home, "room-2", "agent-a", { env: f.env });
  const d = ensureScratch(other, "room-1", "agent-a", { env: f.env });
  assert.equal(new Set([a, b, c, d]).size, 4, "no two sessions share a directory");
  assert.equal(ensureScratch(f.home, "room-1", "agent-a", { env: f.env }), a, "a reopened session returns");
  assert.notEqual(installationKey(f.home), installationKey(other));
  for (let level = a; level !== f.scratchRoot; level = join(level, "..")) {
    assert.equal(lstatSync(level).mode & 0o077, 0, `${level} is owner-only`);
    assert.equal(lstatSync(level).uid, uid);
  }
  assert(a.startsWith(join(f.scratchRoot, `alliance-${uid}`)));
  for (const unsafe of ["..", "a/b", "", ".hidden/../x"])
    assert.throws(() => scratchPath(f.home, "room-1", unsafe, { env: f.env }), /Unsafe/);
});

test("a planted symlink or foreign directory never becomes a session's scratch, and the session still opens", async () => {
  const f = await scratchFixture();
  const outside = join(f.root, "elsewhere");
  await mkdir(outside);
  await mkdir(join(f.scratchRoot, "unused"));
  await symlink(outside, join(f.scratchRoot, `alliance-${uid}`));
  assert.throws(() => ensureScratch(f.home, "room-1", "agent-a", { env: f.env }), /not a plain directory/);
  assert.deepEqual(await readdir(outside), [], "nothing was created through the link");
  const messages: string[] = [];
  const env = scratchEnvironment(f.home, "room-1", "agent-a", {
    env: f.env,
    log: (m: string) => messages.push(m),
  });
  assert.deepEqual(env, { ALLIANCE_SCRATCH: "" }, "no TMPDIR is invented when scratch is unavailable");
  assert.equal(messages.length, 1);
});

test("the launch hook gives every harness a scratch that reaches the native process environment", async () => {
  const f = await scratchFixture();
  const repo = join(f.root, "repo");
  const repo2 = join(f.root, "repo2");
  await mkdir(repo);
  await mkdir(repo2);
  const manifest = await prepareProfiles({
    home: f.home,
    isolatedRoot: join(f.root, "roles"),
    executables: {
      codex: "/usr/bin/false",
      claude: "/usr/bin/false",
      pi: "/usr/bin/false",
    },
  });
  assert(manifest);
  type Handler = (input: unknown, context: unknown) => Promise<unknown>;
  const handlers = new Map<string, Handler>();
  const hooks = new Map<string, Handler>();
  const before = process.env.ALLIANCE_SCRATCH_ROOT;
  process.env.ALLIANCE_SCRATCH_ROOT = f.scratchRoot;
  const dispose = contribute({
    registerProvider() {},
    registerUsageSource() {},
    registerSettings: () => ({
      read: async () => ({ status: "ready", values: { home: f.home } }),
      subscribe: () => () => {},
    }),
    handle: (rpc: { name: string; input: { parse(value: unknown): unknown } }, handler: Handler) =>
      handlers.set(rpc.name, (input, context) => handler(rpc.input.parse(input), context)),
    addHook: (name: string, handler: Handler) => hooks.set(name, handler),
  } as unknown as PluginServerContext);
  const workspace = (id: string) => ({
    id,
    refresh: async () => ({ title: null }),
    setTitle: async () => ({}),
  });
  const paseo = {
    agents: { ref: () => ({ refresh: async () => ({ agent: { model: "claude-sonnet-5-5" } }) }) },
    workspaces: { open: async () => workspace("w"), ref: workspace },
  };
  const call = (name: string, input: unknown) => {
    const method = handlers.get(name) ?? hooks.get(name);
    assert(method, `${name} is registered`);
    return method(input, { paseo });
  };
  try {
    const first = (await call("rooms.create", { cwd: repo })) as { id: string };
    const second = (await call("rooms.create", { cwd: repo2 })) as { id: string };
    const open = async (
      agentId: string,
      harness: string,
      cwd: string,
      ambient: Record<string, string> = {},
    ) =>
      (
        (await call("agent.open.before", {
          request: { agentId, workspaceId: "w", provider: `alliance-${harness}-peer`, cwd, env: ambient },
        })) as { env: Record<string, string> }
      ).env;
    const seen = new Map<string, string>();
    for (const harness of ["codex", "claude", "pi"]) {
      // A stale inherited TMPDIR (the daemon's) must lose to the session's own scratch.
      const env = await open(`${harness}-agent`, harness, repo, { TMPDIR: "/tmp/daemon" });
      assert.equal(env.TMPDIR, env.ALLIANCE_SCRATCH);
      assert.equal(env.ALLIANCE_SCRATCH, scratchPath(f.home, first.id, `${harness}-agent`, { env: f.env }));
      assert(lstatSync(env.TMPDIR).isDirectory());
      assert(!seen.has(env.TMPDIR));
      seen.set(env.TMPDIR, harness);
      // The launcher the native process starts through keeps both variables.
      const plan = await launchPlan(
        f.home,
        `${harness}-peer`,
        ["--version"],
        { PATH: process.env.PATH, PASEO_AGENT_ID: `${harness}-agent`, ...env },
        repo,
      );
      assert.equal(plan.env.TMPDIR, env.TMPDIR, `${harness} sees its own TMPDIR`);
      assert.equal(plan.env.ALLIANCE_SCRATCH, env.ALLIANCE_SCRATCH, `${harness} sees ALLIANCE_SCRATCH`);
    }
    const other = await open("codex-agent", "codex", repo2);
    assert.equal(
      other.ALLIANCE_SCRATCH,
      scratchPath(f.home, first.id, "codex-agent", { env: f.env }),
      "a reopened member keeps its room's scratch",
    );
    assert.notEqual(
      (await open("codex-elsewhere", "codex", repo2)).ALLIANCE_SCRATCH,
      other.ALLIANCE_SCRATCH,
      "another room's member never shares it",
    );
    assert(second.id !== first.id);
  } finally {
    await dispose();
    if (before === undefined) delete process.env.ALLIANCE_SCRATCH_ROOT;
    else process.env.ALLIANCE_SCRATCH_ROOT = before;
  }
});

test("scratch clean empties only the session's own scratch and refuses anything resolving outside it", async () => {
  const f = await scratchFixture();
  const mine = ensureScratch(f.home, "room-1", "agent-a", { env: f.env });
  const neighbour = ensureScratch(f.home, "room-1", "agent-b", { env: f.env });
  const outside = join(f.root, "precious");
  await mkdir(outside);
  await writeFile(join(outside, "keep.txt"), "keep");
  await writeFile(join(neighbour, "theirs.txt"), "theirs");
  await mkdir(join(mine, "pytest/readonly"), { recursive: true });
  await writeFile(join(mine, "pytest/readonly/fixture.bin"), "x".repeat(4096));
  await chmod(join(mine, "pytest/readonly"), 0o500);
  await symlink(outside, join(mine, "link-to-outside"));
  await symlink(neighbour, join(mine, "link-to-neighbour"));
  const session = {
    ...f.env,
    PASEO_AGENT_ID: "agent-a",
    ALLIANCE_BOUND_ROOM: "room-1",
    ALLIANCE_SCRATCH: mine,
  };
  const refusals: [string, NodeJS.ProcessEnv][] = [
    ["another session's directory", { ...session, ALLIANCE_SCRATCH: neighbour }],
    ["a directory outside scratch", { ...session, ALLIANCE_SCRATCH: outside }],
    ["a path climbing out", { ...session, ALLIANCE_SCRATCH: `${mine}/../../../../precious` }],
    ["no ALLIANCE_SCRATCH", { ...session, ALLIANCE_SCRATCH: "" }],
    ["no agent identity", { ...session, PASEO_AGENT_ID: "" }],
  ];
  for (const [what, env] of refusals) {
    await assert.rejects(cleanOwnScratch(f.home, env), /nothing was removed/, what);
    assert(existsSync(join(outside, "keep.txt")), what);
    assert(existsSync(join(neighbour, "theirs.txt")), what);
    assert(existsSync(join(mine, "link-to-outside")), `${what} left this session's own files`);
  }
  const result = await cleanOwnScratch(f.home, session);
  assert(result.removed >= 4);
  assert.deepEqual(await readdir(mine), [], "everything inside, including a read-only fixture tree, is gone");
  assert(existsSync(mine), "the directory itself stays so TMPDIR remains valid");
  assert.equal(
    await (await import("node:fs/promises")).readFile(join(outside, "keep.txt"), "utf8"),
    "keep",
    "a symlink is removed, never followed",
  );
  assert(existsSync(join(neighbour, "theirs.txt")));
});

test("scratch clean refuses a scratch directory that is itself a symlink or reached through one", async () => {
  const f = await scratchFixture();
  const mine = ensureScratch(f.home, "room-1", "agent-a", { env: f.env });
  const outside = join(f.root, "precious");
  await mkdir(outside);
  await writeFile(join(outside, "keep.txt"), "keep");
  const session = {
    ...f.env,
    PASEO_AGENT_ID: "agent-a",
    ALLIANCE_BOUND_ROOM: "room-1",
    ALLIANCE_SCRATCH: mine,
  };
  const { rm, rename } = await import("node:fs/promises");
  await rm(mine, { recursive: true });
  await symlink(outside, mine);
  await assert.rejects(cleanOwnScratch(f.home, session), /nothing was removed/);
  assert(existsSync(join(outside, "keep.txt")));
  await rm(mine);
  const roomDirectory = join(mine, "..");
  await rm(roomDirectory, { recursive: true });
  await rename(outside, join(f.root, "moved"));
  await mkdir(outside);
  await writeFile(join(outside, "keep.txt"), "keep");
  await mkdir(join(outside, "agent-a"));
  await writeFile(join(outside, "agent-a", "victim.txt"), "keep");
  await symlink(outside, roomDirectory);
  await assert.rejects(cleanOwnScratch(f.home, session), /nothing was removed/);
  assert(
    existsSync(join(outside, "agent-a", "victim.txt")),
    "a symlinked room directory cannot redirect the clean",
  );
});

test("the scratch command runs through the real CLI and needs no approval", async () => {
  const f = await scratchFixture();
  const mine = ensureScratch(f.home, "room-1", "agent-a", { env: f.env });
  await writeFile(join(mine, "junk"), "junk");
  const run = (env: NodeJS.ProcessEnv) =>
    spawnSync(
      process.execPath,
      [join(projectRoot, "scripts/cli.mjs"), "scratch", "clean", "--home", f.home],
      {
        encoding: "utf8",
        env: { PATH: process.env.PATH, ALLIANCE_ROLE: "peer", ...env },
      },
    );
  const refused = run({ ...f.env, PASEO_AGENT_ID: "agent-a", ALLIANCE_BOUND_ROOM: "room-1" });
  assert.notEqual(refused.status, 0, "a session without scratch is refused");
  assert(existsSync(join(mine, "junk")));
  const ok = run({
    ...f.env,
    PASEO_AGENT_ID: "agent-a",
    ALLIANCE_BOUND_ROOM: "room-1",
    ALLIANCE_SCRATCH: mine,
  });
  assert.equal(ok.status, 0, ok.stderr);
  assert(!existsSync(join(mine, "junk")));
});

test("F6: ALLIANCE_SCRATCH_ROOT is normalized and inherited through scratchEnvironment and profileEnvironment/launchPlan so cleanOwnScratch works", async (t) => {
  const f = await scratchFixture();
  const repo = join(f.root, "repo");
  await mkdir(repo);
  const manifest = await prepareProfiles({
    home: f.home,
    isolatedRoot: join(f.root, "roles"),
    executables: {
      codex: "/usr/bin/false",
      claude: "/usr/bin/false",
      pi: "/usr/bin/false",
    },
  });
  const profile = manifest.profiles["claude-peer"];

  // (a) Custom ALLIANCE_SCRATCH_ROOT with trailing slash AND symlinked root path.
  const linkedRoot = join(f.root, "scratch-link");
  await symlink(f.scratchRoot, linkedRoot);
  for (const [label, rawRoot] of [
    ["trailing slash", `${f.scratchRoot}/`],
    ["symlinked root with trailing slash", `${linkedRoot}/`],
  ] as const) {
    const normalizedRoot = resolve(rawRoot);
    const daemonEnv = { ALLIANCE_SCRATCH_ROOT: rawRoot };
    const scratchEnv = scratchEnvironment(f.home, "room-f6", "agent-f6", { env: daemonEnv });
    assert.equal(
      scratchEnv.ALLIANCE_SCRATCH_ROOT,
      normalizedRoot,
      `${label}: scratchEnvironment emits normalized ALLIANCE_SCRATCH_ROOT`,
    );
    const ambient = {
      PATH: process.env.PATH ?? "",
      PASEO_AGENT_ID: "agent-f6",
      ALLIANCE_BOUND_ROOM: "room-f6",
      ALLIANCE_WORKSPACE_CWD: repo,
      ...scratchEnv,
    };
    const childEnv = profileEnvironment(profile, f.home, ambient);
    assert.equal(
      childEnv.ALLIANCE_SCRATCH_ROOT,
      normalizedRoot,
      `${label}: profileEnvironment forwards ALLIANCE_SCRATCH_ROOT`,
    );
    const plan = await launchPlan(f.home, "claude-peer", ["--version"], ambient, repo);
    assert.equal(
      plan.env.ALLIANCE_SCRATCH_ROOT,
      normalizedRoot,
      `${label}: launchPlan preserves ALLIANCE_SCRATCH_ROOT`,
    );
    const junk = join(plan.env.ALLIANCE_SCRATCH, "artifact.tmp");
    await writeFile(junk, "temporary");
    const cleaned = await cleanOwnScratch(f.home, plan.env);
    assert.equal(cleaned.removed, 1, `${label}: cleanOwnScratch empties session scratch`);
    assert(!existsSync(junk));
  }

  // (b) Unset or whitespace-only ALLIANCE_SCRATCH_ROOT is omitted; default /var/tmp clean still works.
  const defaultInstallDir = installationScratch(f.home, { env: {} });
  t.after(() => rm(defaultInstallDir, { recursive: true, force: true }));
  for (const daemonEnv of [{}, { ALLIANCE_SCRATCH_ROOT: "   " }]) {
    const scratchEnv = scratchEnvironment(f.home, "room-default", "agent-default", { env: daemonEnv });
    assert.equal(
      "ALLIANCE_SCRATCH_ROOT" in scratchEnv,
      false,
      "unset root is omitted from scratchEnvironment",
    );
    const childEnv = profileEnvironment(profile, f.home, {
      PATH: process.env.PATH ?? "",
      PASEO_AGENT_ID: "agent-default",
      ALLIANCE_BOUND_ROOM: "room-default",
      ...scratchEnv,
    });
    assert.equal("ALLIANCE_SCRATCH_ROOT" in childEnv, false, "unset root is omitted from childEnv");
    const junk = join(childEnv.ALLIANCE_SCRATCH, "default.tmp");
    await writeFile(junk, "tmp");
    const cleaned = await cleanOwnScratch(f.home, childEnv);
    assert.equal(cleaned.removed, 1, "default /var/tmp clean still works");
    assert(!existsSync(junk));
  }

  // (c) Custody invariants: tampered ALLIANCE_SCRATCH and relative ALLIANCE_SCRATCH_ROOT remain refused.
  const validEnv = profileEnvironment(profile, f.home, {
    PATH: process.env.PATH ?? "",
    PASEO_AGENT_ID: "agent-f6",
    ALLIANCE_BOUND_ROOM: "room-f6",
    ...scratchEnvironment(f.home, "room-f6", "agent-f6", { env: { ALLIANCE_SCRATCH_ROOT: f.scratchRoot } }),
  });
  await assert.rejects(
    ownScratch(f.home, { ...validEnv, ALLIANCE_SCRATCH: f.root }),
    /not this session's scratch directory/,
  );
  await assert.rejects(
    cleanOwnScratch(f.home, { ...validEnv, ALLIANCE_SCRATCH_ROOT: "relative/scratch" }),
    /must be absolute/,
  );
});
