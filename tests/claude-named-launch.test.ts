import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { selectedClaudeLaunch } from "../server/claude-accounts.mjs";
import { temporary } from "./temp";

async function host(registry: object) {
  const home = await temporary("alliance-claude-named-");
  await mkdir(home, { recursive: true });
  await writeFile(join(home, "claude-accounts.json"), JSON.stringify(registry), { mode: 0o600 });
  const read: string[] = [];
  const store = {
    get: async (id: string) => {
      read.push(id);
      return `token-of-${id}`;
    },
    put: async () => {},
  };
  return { home, store, read };
}

test("the account the open chose wins over the registry's selection, and only that account's credential is read", async () => {
  const h = await host({
    version: 1,
    accounts: ["5x", "20x"],
    defaultAccount: "20x",
    roles: {},
  });
  const named = await selectedClaudeLaunch(h.home, "peer", h.store, undefined, "5x");
  assert.deepEqual(named, { account: "5x", credentials: { CLAUDE_CODE_OAUTH_TOKEN: "token-of-5x" } });
  assert.deepEqual(h.read, ["5x"]);
  // Without a named account the registry still decides, as for the Human's own launches.
  assert.equal((await selectedClaudeLaunch(h.home, "peer", h.store)).account, "20x");
});

test("a named account that is not provisioned on this host refuses; nothing falls back to another account", async () => {
  const h = await host({ version: 1, accounts: ["20x"], defaultAccount: "20x", roles: {} });
  await assert.rejects(selectedClaudeLaunch(h.home, "peer", h.store, undefined, "5x"), /not provisioned/);
  assert.deepEqual(h.read, []);
  assert.deepEqual(await selectedClaudeLaunch(h.home, "peer", h.store, undefined, "legacy"), {
    account: "legacy",
    credentials: null,
  });
});
