import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { install } from "../scripts/install.mjs";
import { instanceState, paseo, requireIdle } from "../scripts/paseo.mjs";
import { prepareProfiles, projectRoot } from "../scripts/profiles.mjs";
import { createPassphrase } from "../server/account-gate-store.mjs";
import { profileEnvironment } from "../server/profile-environment.mjs";
import { temporary } from "./temp";

const PASS = "disposable passphrase 1";

/**
 * The real wire: a disposable Paseo daemon with this plugin, harness binaries replaced by stubs that exit
 * (never the real claude/codex), and an AGENT-origin client (the environment an Alliance role launcher
 * gives its session, running a Node script like an agent's Bash could) next to a Human-origin one.
 * Whatever the origin, the plugin RPCs that change accounts are refused without the Human's grant.
 */
test("native daemon: account-changing plugin RPCs refuse an agent-origin client and pass with the Human's grant", {
  skip: process.env.ALLIANCE_NATIVE_PASEO_TESTS !== "1",
  timeout: 600000,
}, async (t) => {
  const dir = await temporary("alliance-accounts-native-");
  const bin = join(dir, "bin");
  await mkdir(bin, { recursive: true });
  await symlink(process.execPath, join(bin, "node"));
  for (const name of ["claude", "codex", "pi"])
    await writeFile(join(bin, name), '#!/bin/sh\ncase "$*" in *--version*) echo stub;; esac\nexit 1\n', {
      mode: 0o755,
    });
  const home = join(dir, "alliance");
  const paseoHome = join(dir, "paseo");
  const osHome = join(dir, "os-home");
  await mkdir(osHome);
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const port = (probe.address() as { port: number }).port;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  const environment = { PATH: `${bin}:/usr/bin:/bin:/usr/sbin:/sbin`, HOME: osHome };
  const previous = { PATH: process.env.PATH, HOME: process.env.HOME, PASEO_HOME: process.env.PASEO_HOME };
  Object.assign(process.env, environment);
  t.after(async () => {
    const state = await instanceState(paseoHome);
    if (state?.localDaemon === "running") {
      requireIdle(paseoHome);
      paseo(["daemon", "stop"], paseoHome);
    }
    Object.assign(process.env, previous);
    await rm(dir, { recursive: true, force: true });
  });
  const manifest = await prepareProfiles({
    home,
    root: projectRoot,
    isolatedRoot: join(dir, "roles"),
    executables: Object.fromEntries(["codex", "claude", "pi"].map((name) => [name, join(bin, name)])),
  });
  try {
    await install({ home, paseoHome, port, root: projectRoot, previousRoot: projectRoot });
  } catch (error) {
    // The stub harnesses cannot answer Paseo's provider probe; the plugin itself must be running.
    if (!/Providers still in error/.test((error as Error).message)) throw error;
  }

  const open = async (clientId: string) => {
    const client = new DaemonClient({
      url: `ws://127.0.0.1:${port}/ws`,
      clientId,
      connectTimeoutMs: 10000,
      reconnect: { enabled: false },
    });
    await client.connect();
    return client;
  };
  const human = await open("alliance-settings-ui");
  t.after(() => human.close());
  const rpc = (client: DaemonClient, method: string, input: unknown) =>
    client.invokePluginRpc("alliance-work", method, input) as Promise<any>;

  // Agent origin: a child process in the environment Alliance gives a session of each role/harness, speaking to the
  // daemon itself like an agent's Bash could.
  const agentScript = join(dir, "agent.mjs");
  await writeFile(
    agentScript,
    `import { DaemonClient } from ${JSON.stringify(join(projectRoot, "node_modules/@getpaseo/client/dist/daemon-client.js"))};
const c = new DaemonClient({ url: "ws://127.0.0.1:${port}/ws", clientId: "agent-shell", connectTimeoutMs: 10000, reconnect: { enabled: false } });
await c.connect();
const out = {};
for (const [name, method, input] of JSON.parse(process.argv[2])) {
  try { out[name] = ["ok", await c.invokePluginRpc("alliance-work", method, input)]; } catch (e) { out[name] = ["refused", String(e.message)]; }
}
console.log(JSON.stringify(out)); await c.close();`,
  );
  const environments = ["pi-peer", "claude-lead", "codex-hq"].map((name) =>
    profileEnvironment(manifest.profiles[name], home, {
      PATH: environment.PATH,
      PASEO_AGENT_ID: "agent-1",
      ALLIANCE_BOUND_ROOM: "room-1",
    }),
  );
  const asAgent = (calls: [string, string, unknown][], which = 0) => {
    const run = spawnSync(process.execPath, [agentScript, JSON.stringify(calls)], {
      env: environments[which],
      encoding: "utf8",
      timeout: 60000,
    });
    assert.equal(run.status, 0, run.stderr);
    return JSON.parse(run.stdout) as Record<string, ["ok" | "refused", any]>;
  };

  const state = await rpc(human, "pools.read", {});
  const forged = "A".repeat(43);
  const attempts: [string, string, unknown][] = [
    ["write", "pools.write", { revision: state.revision, pools: [] }],
    ["write-forged", "pools.write", { revision: state.revision, pools: [], grant: forged }],
    ["login", "accounts.login.start", { harness: "codex", id: "evil", grant: forged }],
  ];

  // (a) No passphrase set: everything is refused, for every role environment, and no RPC can set one.
  assert.equal((await rpc(human, "accounts.gate.status", {})).configured, false);
  for (const which of environments.keys()) {
    const refused = asAgent(
      [
        ...attempts,
        ["unlock", "accounts.gate.unlock", { passphrase: "password1234" }],
        ["set", "accounts.gate.setup", { passphrase: "an agent chosen passphrase" }],
      ],
      which,
    );
    for (const [name] of attempts) {
      assert.equal(refused[name][0], "refused", `${name} (${which})`);
      assert.match(refused[name][1], /Human-only/, name);
    }
    assert.equal(refused.unlock[0], "refused");
    assert.match(refused.unlock[1], /No account-admin passphrase is set/);
    assert.equal(refused.set[0], "refused", "there is no RPC that sets the passphrase");
  }
  assert.equal((await rpc(human, "accounts.gate.status", {})).configured, false, "nothing was set");
  assert.equal(asAgent([["read", "pools.read", {}]]).read[0], "ok", "reads stay open: no secret is in them");

  // The Human sets it in a terminal on the host (the command's own test drives the real prompt).
  await createPassphrase(home, PASS);

  // (b) A wrong passphrase gives an agent nothing.
  const wrong = asAgent([
    ["guess", "accounts.gate.unlock", { passphrase: "password1234" }],
    ["write", "pools.write", { revision: state.revision, pools: [] }],
  ]);
  assert.match(wrong.guess[1], /Wrong passphrase/);
  assert.match(wrong.write[1], /Human-only/);

  // The Human unlocks and edits.
  const { grant } = await rpc(human, "accounts.gate.unlock", { passphrase: PASS });
  const saved = await rpc(human, "pools.write", { revision: state.revision, grant, pools: [] });
  assert.notEqual(saved.revision, undefined);
  assert.equal(
    asAgent([["write", "pools.write", { revision: saved.revision, pools: [] }]]).write[0],
    "refused",
  );

  // (c) Repeated wrong guesses lock unlocking out, for the right passphrase too.
  const guesses = asAgent(
    Array.from(
      { length: 6 },
      (_, i) =>
        [`g${i}`, "accounts.gate.unlock", { passphrase: `wrong guess ${i}` }] as [string, string, unknown],
    ),
  );
  assert.match(guesses.g5[1], /Locked until/);
  await assert.rejects(rpc(human, "accounts.gate.unlock", { passphrase: PASS }), /Locked until/);
  assert.ok((await rpc(human, "accounts.gate.status", {})).lockedUntil > Date.now());

  // Neither the passphrase nor the grant is in the plugin's logs or the gate file.
  const logs = paseo(["plugin", "logs", "alliance-work"], paseoHome);
  const text = JSON.stringify(logs);
  assert.match(text, /Plugin ready/, "the log was read");
  assert.ok(!text.includes(PASS));
  assert.ok(!text.includes(grant));
  assert.ok(await readFile(join(home, "account-gate.json"), "utf8").then((body) => !body.includes(PASS)));
});
