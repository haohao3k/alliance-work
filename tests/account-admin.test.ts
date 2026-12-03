import assert from "node:assert/strict";
import { chmod, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import type { PluginRpcContract } from "@getpaseo/plugin";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { prepareProfiles } from "../scripts/profiles.mjs";
import { registerAccountAdmin } from "../server/account-admin";
import { createPassphrase } from "../server/account-gate-store.mjs";
import { addCodexAccount } from "../server/account-pools";
import { looksSecret } from "../server/redact";
import {
  gateUnlock,
  loginCancel,
  loginStart,
  loginStatus,
  loginSubmit,
} from "../shared/account-gate-contracts";
import {
  accountsRemove,
  accountsRename,
  poolsRead,
  poolsUsage,
  poolsWrite,
} from "../shared/account-pool-contracts";
import { temporary } from "./temp";

const PASS = "correct horse battery";
const GRANT_REFUSAL = /Human-only/;

/** A stand-in for the plugin runtime: validates input with the contract like the daemon does, then calls the handler. */
async function fixture() {
  const root = await temporary("alliance-admin-");
  const home = join(root, "home");
  const harnessBin = join(root, "harness-called");
  await writeFile(join(root, "fake-harness"), `#!/bin/sh\necho "$@" >> "${harnessBin}"\nexit 1\n`, {
    mode: 0o700,
  });
  await prepareProfiles({
    home,
    isolatedRoot: join(root, "profiles"),
    executables: Object.fromEntries(
      ["codex", "claude", "pi"].map((harness) => [harness, join(root, "fake-harness")]),
    ),
  });
  const handlers = new Map<
    string,
    { contract: PluginRpcContract; run: (input: unknown) => Promise<unknown> }
  >();
  const server = {
    handle: (contract: PluginRpcContract, run: (input: unknown) => Promise<unknown>) =>
      void handlers.set(contract.name, { contract, run }),
  } as unknown as PluginServerContext;
  const close = registerAccountAdmin(server, {
    home: async () => home,
    limits: async () => [],
    quotaReader: () => async () => null,
  });
  const call = async <C extends PluginRpcContract>(contract: C, input: unknown) => {
    const handler = handlers.get(contract.name);
    assert.ok(handler, `${contract.name} is registered`);
    return handler.run(contract.input.parse(input)) as Promise<any>;
  };
  const login = async (name: string) => {
    const auth = join(root, "logins", name, "auth.json");
    await mkdir(join(root, "logins", name), { recursive: true });
    await writeFile(auth, `synthetic-${name}`, { mode: 0o600 });
    await chmod(auth, 0o600);
    await addCodexAccount(home, name, auth);
  };
  const humanUnlocks = async () => {
    await createPassphrase(home, PASS);
    return call(gateUnlock, { passphrase: PASS }) as Promise<{ grant: string }>;
  };
  return { root, home, harnessBin, call, login, close, humanUnlocks };
}

test("every account-changing RPC is refused without the Human's grant, and nothing changes", async () => {
  const { home, call, login, root, harnessBin } = await fixture();
  await login("acc1");
  const before = await call(poolsRead, {});
  const forged = "A".repeat(43);
  for (const grant of [undefined, "", forged]) {
    const withGrant = grant === undefined ? {} : { grant };
    const attempts: [PluginRpcContract, unknown][] = [
      [poolsWrite, { revision: before.revision, pools: [], ...withGrant }],
      [accountsRemove, { harness: "codex", id: "acc1", revision: before.revision, ...withGrant }],
      [accountsRename, { harness: "codex", id: "acc1", label: "X", revision: before.revision, ...withGrant }],
      [loginStart, { harness: "codex", id: "acc9", ...withGrant }],
      [loginStatus, { sessionId: "s", ...withGrant }],
      [loginSubmit, { sessionId: "s", code: "123", ...withGrant }],
      [loginCancel, { sessionId: "s", ...withGrant }],
    ];
    for (const [contract, input] of attempts) {
      // Inputs without a well-formed grant fail the contract itself; either way nothing runs.
      await assert.rejects(
        call(contract, input),
        (error: Error) => GRANT_REFUSAL.test(error.message) || error.name === "ZodError",
        contract.name,
      );
    }
  }
  assert.deepEqual(await call(poolsRead, {}), before);
  await assert.rejects(readFile(harnessBin), { code: "ENOENT" }, "no harness program was started");
  await assert.rejects(readdir(join(home, "codex-accounts")), { code: "ENOENT" });
  assert.ok(root);
});

test("with the Human's grant a pool edit works, and a stale revision is refused", async () => {
  const { call, login, humanUnlocks } = await fixture();
  await login("acc1");
  await login("acc2");
  const { grant } = await humanUnlocks();
  const state = await call(poolsRead, {});
  const pool = {
    harness: "codex",
    id: "ultra",
    label: "Ultra",
    models: ["gpt-6.1*"],
    accounts: ["acc1", "acc2"],
    overflowTo: [],
  };
  const saved = await call(poolsWrite, { revision: state.revision, grant, pools: [pool] });
  assert.ok(
    saved.pools.some(
      (p: { id: string; overflowTo: string[] }) => p.id === "ultra" && p.overflowTo.length === 0,
    ),
  );
  await assert.rejects(call(poolsWrite, { revision: state.revision, grant, pools: [] }), /changed|revision/i);
});

test("a wrong passphrase gives no grant, the passphrase never appears in any output, and the RPC cannot set one", async () => {
  const { call, humanUnlocks } = await fixture();
  await assert.rejects(call(gateUnlock, { passphrase: PASS }), /No account-admin passphrase is set/);
  await humanUnlocks();
  await assert.rejects(call(gateUnlock, { passphrase: "wrong wrong wrong" }), /Wrong passphrase/);
  const unlocked = await call(gateUnlock, { passphrase: PASS });
  assert.ok(!JSON.stringify(unlocked).includes(PASS));
  // There is no RPC that sets or changes the passphrase: that is the Human's terminal.
  await assert.rejects(
    call({ name: "accounts.gate.setup", input: { parse: (value: unknown) => value } } as never, {}),
    /is registered/,
  );
});

test("removing an account that a binding names is refused", async () => {
  const { call, login, humanUnlocks } = await fixture();
  await login("acc1");
  const { grant } = await humanUnlocks();
  const state = await call(poolsRead, {});
  const bound = await call(poolsWrite, {
    revision: state.revision,
    grant,
    bindings: [{ scope: { kind: "role", role: "peer" }, harness: "codex", accounts: ["acc1"] }],
  });
  await assert.rejects(
    call(accountsRemove, { harness: "codex", id: "acc1", revision: bound.revision, grant }),
    /bound by/,
  );
  assert.equal(bound.bindings.find((b: { harness: string }) => b.harness === "codex").spill, false);
});

test("reads need no grant and carry no credential text", async () => {
  const { call, login } = await fixture();
  await login("acc1");
  const state = await call(poolsRead, {});
  const usage = await call(poolsUsage, { force: true });
  assert.ok(state.accounts.some((a: { id: string }) => a.id === "acc1"));
  assert.ok(!looksSecret(JSON.stringify([state, usage])));
  assert.ok(!JSON.stringify([state, usage]).includes("synthetic-acc1"));
});

test("alliance-work accounts write commands refuse every agent environment, set-passphrase needs a real terminal", async () => {
  const { spawnSync } = await import("node:child_process");
  const { home } = await fixture();
  const cwd = join(import.meta.dirname, "..");
  const run = (env: Record<string, string>, ...args: string[]) =>
    spawnSync(process.execPath, ["scripts/cli.mjs", "accounts", ...args, "--home", home], {
      cwd,
      env: { PATH: process.env.PATH ?? "", ...env },
      encoding: "utf8",
    });
  const environments: Record<string, string>[] = [
    { PASEO_AGENT_ID: "agent-1" },
    { ALLIANCE_ROLE: "peer", ALLIANCE_BOUND_ROOM: "room-1" },
    { ALLIANCE_BOUND_ROOM: "room-1" },
    { PASEO_AGENT_ID: "agent-1", ALLIANCE_ROLE: "lead" },
  ];
  for (const env of environments)
    for (const args of [
      ["set-passphrase"],
      ["gate", "reset"],
      ["import", "5x"],
      ["select", "default", "20x"],
    ]) {
      const result = run(env, ...args);
      assert.notEqual(result.status, 0, `${JSON.stringify(env)} ${args.join(" ")}`);
      assert.match(result.stderr, /belong to the Human|agent is unknown/);
    }
  // A Human environment without a terminal (a pipe, a script, an agent that scrubbed its env) cannot set it either.
  const piped = spawnSync(
    process.execPath,
    ["scripts/cli.mjs", "accounts", "set-passphrase", "--home", home],
    {
      cwd,
      env: { PATH: process.env.PATH ?? "" },
      input: `${PASS}\n${PASS}\n`,
      encoding: "utf8",
    },
  );
  assert.notEqual(piped.status, 0);
  assert.match(piped.stderr, /needs a real terminal/);
  assert.equal(JSON.parse(run({}, "gate", "status").stdout).configured, false);
});

/** Drives the command on a real pseudo-terminal, typing each answer after its prompt appears. */
async function onTerminal(home: string, answers: string[]) {
  const { spawn } = await import("node:child_process");
  const child = spawn(
    "python3",
    [
      "-I",
      join(import.meta.dirname, "../scripts/pty-run.py"),
      process.execPath,
      "scripts/cli.mjs",
      "accounts",
      "set-passphrase",
      "--home",
      home,
    ],
    { cwd: join(import.meta.dirname, ".."), env: { PATH: process.env.PATH ?? "" } },
  );
  let output = "";
  child.stdout.on("data", (chunk) => {
    output += chunk;
  });
  let answered = 0;
  const deadline = Date.now() + 60000;
  while (child.exitCode === null && Date.now() < deadline) {
    const prompts = (output.match(/passphrase[^:]*: /gi) ?? []).length;
    if (answered < answers.length && prompts > answered) {
      child.stdin.write(`${answers[answered++]}\r`);
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  const code = await new Promise<number | null>((resolve) =>
    child.exitCode !== null ? resolve(child.exitCode) : child.once("exit", resolve),
  );
  return { code, output };
}

test("set-passphrase on a terminal sets the first passphrase, hidden; changing it asks for the old one", async () => {
  const { home, call } = await fixture();
  const first = await onTerminal(home, [PASS, PASS]);
  assert.equal(first.code, 0, first.output);
  assert.ok(!first.output.includes(PASS), "what is typed is never echoed");
  assert.match(first.output, /"set": true/);
  await call(gateUnlock, { passphrase: PASS });
  // Change: a wrong old passphrase changes nothing; the right one does, and the old one stops working.
  const wrong = await onTerminal(home, ["not the old one", "a second passphrase", "a second passphrase"]);
  assert.notEqual(wrong.code, 0);
  await call(gateUnlock, { passphrase: PASS });
  const changed = await onTerminal(home, [PASS, "a second passphrase", "a second passphrase"]);
  assert.equal(changed.code, 0, changed.output);
  await assert.rejects(call(gateUnlock, { passphrase: PASS }), /Wrong passphrase/);
  await call(gateUnlock, { passphrase: "a second passphrase" });
  // Two different entries change nothing.
  const differ = await onTerminal(home, ["a second passphrase", "third passphrase 1", "third passphrase 2"]);
  assert.notEqual(differ.code, 0);
  await call(gateUnlock, { passphrase: "a second passphrase" });
});
