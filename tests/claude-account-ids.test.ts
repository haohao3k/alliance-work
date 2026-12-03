import assert from "node:assert/strict";
import { lstat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import {
  claudeAccountsState,
  deleteClaudeCredential,
  importClaudeAccount,
  osCredentialStore,
  removeClaudeAccount,
  selectClaudeAccount,
  selectedClaudeLaunch,
} from "../server/claude-accounts.mjs";
import { ClaudeAccountId, ClaudeSelection } from "../shared/claude-accounts.mjs";
import { apartFromLimit } from "../shared/operations";
import { temporary } from "./temp";

const token = (name: string) => `sk-ant-oat01-${name.padEnd(30, "x")}`;
function memoryStore() {
  const values = new Map<string, string>();
  return {
    values,
    put: async (id: string, secret: string) => void values.set(id, secret),
    get: async (id: string) => {
      if (!values.has(id)) throw new Error("missing");
      return values.get(id) as string;
    },
  };
}

test("host files written when only 5x and 20x existed read unchanged, and the new names work beside them", async () => {
  const home = await temporary("claude-ids-");
  const old = {
    version: 1,
    accounts: ["5x", "20x"],
    defaultAccount: "20x",
    roles: { peer: "5x", lead: "legacy" },
  };
  await writeFile(join(home, "claude-accounts.json"), JSON.stringify(old), { mode: 0o600 });
  const room = "11111111-1111-4111-8111-111111111111";
  await writeFile(
    join(home, "claude-project-accounts.json"),
    JSON.stringify({ version: 1, projects: { [room]: "5x" } }),
    { mode: 0o600 },
  );
  const before = await claudeAccountsState(home);
  assert.deepEqual(before.config, { ...old, projects: { [room]: "5x" } });
  const store = memoryStore();
  store.values.set("20x", token("twenty"));
  store.values.set("5x", token("five"));
  await importClaudeAccount(home, "work-team-2", token("work"), store);
  let state = await claudeAccountsState(home);
  assert.deepEqual(state.config.accounts, ["5x", "20x", "work-team-2"]);
  state = { ...state, ...(await selectClaudeAccount(home, "hq", "work-team-2", state.revision, store)) };
  assert.deepEqual(await selectedClaudeLaunch(home, "hq", store), {
    account: "work-team-2",
    credentials: { CLAUDE_CODE_OAUTH_TOKEN: token("work") },
  });
  // The pre-existing pins still resolve to their own credentials.
  assert.equal((await selectedClaudeLaunch(home, "peer", store)).account, "5x");
  assert.equal((await selectedClaudeLaunch(home, "lead", store)).account, "legacy");
  assert.equal((await selectedClaudeLaunch(home, "lens", store)).account, "20x");
  assert.ok(!JSON.stringify(await claudeAccountsState(home)).includes("sk-ant"));
});

test("account names are restricted to what is safe in a credential-store key and a file name", () => {
  for (const ok of ["5x", "20x", "personal", "acme-2", "a".repeat(24)])
    assert.ok(ClaudeAccountId.safeParse(ok).success, ok);
  for (const bad of [
    "",
    "legacy",
    "inherit",
    "auto",
    "default",
    "A",
    "x y",
    "../x",
    "a/b",
    "-x",
    "a".repeat(25),
    "é",
    "x;y",
    "x\n",
  ])
    assert.ok(!ClaudeAccountId.safeParse(bad).success, JSON.stringify(bad));
  assert.ok(ClaudeSelection.safeParse("legacy").success);
  assert.ok(!ClaudeSelection.safeParse("inherit").success);
});

test("credential keys differ per account and per host; the token only ever travels on stdin (macOS) or sealed (Linux)", async () => {
  const homeA = await temporary("claude-keyA-");
  const homeB = await temporary("claude-keyB-");
  const seen: { args: string[]; input: string }[] = [];
  const run = async (_command: string, args: string[], input = "") => {
    seen.push({ args, input });
    return token("x");
  };
  const service = (home: string, id: string) =>
    osCredentialStore(home, "darwin", run)
      .put(id, token(id))
      .then(() => /-s (\S+) -w/.exec(seen.at(-1)?.input ?? "")?.[1]);
  const names = [await service(homeA, "5x"), await service(homeA, "work-team"), await service(homeB, "5x")];
  assert.equal(new Set(names).size, 3);
  assert.ok(names[1]?.endsWith("-work-team"));
  assert.ok(names.every((name) => /^alliance-claude-[0-9a-f]{16}-[a-z0-9-]+$/.test(name ?? "")));
  assert.ok(seen.every((call) => !call.args.join(" ").includes("sk-ant")));
});

test("removal deletes the credential on macOS (security) and Linux (sealed file) and never needs `security` on Linux", async () => {
  const home = await temporary("claude-remove-");
  const calls: { command: string; args: string[] }[] = [];
  const run = async (command: string, args: string[]) => {
    calls.push({ command, args });
    return "";
  };
  await deleteClaudeCredential(home, "work-team", "darwin", run);
  assert.equal(calls[0].command, "/usr/bin/security");
  assert.deepEqual(calls[0].args.slice(0, 4), ["delete-generic-password", "-a", "alliance-work", "-s"]);
  assert.ok(calls[0].args[4].endsWith("-work-team"));
  const linux = osCredentialStore(home, "linux", async (_command, args) =>
    args[0] === "encrypt" ? "sealed" : token("w"),
  );
  await linux.put("work-team", token("w"));
  assert.ok((await lstat(join(home, "claude-secrets", "work-team.cred"))).isFile());
  await deleteClaudeCredential(home, "work-team", "linux", run);
  await assert.rejects(lstat(join(home, "claude-secrets", "work-team.cred")));
  assert.equal(calls.length, 1, "no command ran for the Linux removal");
  await assert.rejects(
    deleteClaudeCredential(home, "work-team", "win32", run),
    /No supported OS credential store/,
  );
});

test("removeClaudeAccount keeps the registration when the credential cannot be deleted", async () => {
  const home = await temporary("claude-remove2-");
  const store = memoryStore();
  await importClaudeAccount(home, "work-team", token("w"), store);
  await assert.rejects(
    removeClaudeAccount(home, "work-team", async () => {
      throw new Error("locked");
    }),
    /locked/,
  );
  assert.deepEqual((await claudeAccountsState(home)).config.accounts, ["work-team"]);
  await removeClaudeAccount(home, "work-team", async () => {});
  assert.deepEqual((await claudeAccountsState(home)).config.accounts, []);
});

test("a limit on any provisioned Claude account releases only members known to run another named account", () => {
  assert.equal(apartFromLimit("claude", "work-team", ["20x"]), true);
  assert.equal(apartFromLimit("claude", "20x", ["work-team", "5x"]), true);
  assert.equal(apartFromLimit("claude", "work-team", ["work-team"]), false);
  assert.equal(
    apartFromLimit("claude", "work-team", ["legacy"]),
    false,
    "legacy may be the same subscription",
  );
  assert.equal(apartFromLimit("claude", "work-team", undefined), false);
  assert.equal(apartFromLimit("claude", "legacy", ["20x"]), false);
});
