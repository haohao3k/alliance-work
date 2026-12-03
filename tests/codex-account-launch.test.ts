import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { authSource } from "../scripts/auth.mjs";
import { launchPlan } from "../scripts/launch.mjs";
import { prepareProfiles } from "../scripts/profiles.mjs";
import { addCodexAccount } from "../server/account-pools";
import { temporary } from "./temp";

const SECRET = "SECRET-TOKEN-BYTES-MUST-NEVER-SURFACE";

async function host() {
  const root = await temporary("alliance-codex-account-");
  const home = join(root, "home");
  const manifest = await prepareProfiles({
    home,
    isolatedRoot: join(root, "profiles"),
    executables: {
      codex: "/usr/bin/false",
      claude: "/usr/bin/false",
      pi: "/usr/bin/false",
    },
  });
  const login = async (name: string) => {
    const path = join(root, "logins", name, "auth.json");
    await mkdir(join(root, "logins", name), { recursive: true });
    await writeFile(path, JSON.stringify({ tokens: { access_token: SECRET, account_id: name } }), {
      mode: 0o600,
    });
    return path;
  };
  return { root, home, manifest, login };
}

test("a session opened for a Codex account reads that account's auth-source file, a path only, and never another login", async () => {
  const h = await host();
  const legacy = await h.login("legacy");
  const plus = await h.login("plus");
  await writeFile(join(h.home, "auth-source.json"), JSON.stringify({ codex: { path: legacy } }), {
    mode: 0o600,
  });
  await addCodexAccount(h.home, "plus", plus, "Plus");
  assert.equal(await authSource(h.home), legacy);
  assert.equal(await authSource(h.home, "legacy"), legacy);
  assert.equal(await authSource(h.home, "plus"), plus);
  await assert.rejects(authSource(h.home, "ghost"), /not registered on this host; no other login was used/);
  assert.equal(await authSource(h.home, undefined), legacy);
});

test("the launch plan carries the chosen account's source path and no credential content, for a named account and a refused one", async () => {
  const h = await host();
  const legacy = await h.login("legacy");
  const plus = await h.login("plus");
  await writeFile(join(h.home, "auth-source.json"), JSON.stringify({ codex: { path: legacy } }), {
    mode: 0o600,
  });
  await addCodexAccount(h.home, "plus", plus, "Plus");
  const env = (account?: string) => ({
    PATH: process.env.PATH,
    PASEO_AGENT_ID: "native-peer",
    ALLIANCE_BOUND_ROOM: "room",
    ALLIANCE_WORKSPACE_CWD: h.root,
    ...(account ? { ALLIANCE_CODEX_ACCOUNT: account } : {}),
  });
  const named = await launchPlan(h.home, "codex-peer", ["--version"], env("plus"), h.root);
  assert.equal(named.authSource, plus);
  assert.ok(!JSON.stringify(named).includes(SECRET));
  // The Human's own launches (no agent id) keep the host's login whatever the environment says.
  const own = await launchPlan(
    h.home,
    "codex-peer",
    ["--version"],
    { ...env("plus"), PASEO_AGENT_ID: undefined },
    h.root,
  );
  assert.equal(own.authSource, legacy);
  await assert.rejects(
    launchPlan(h.home, "codex-peer", ["--version"], env("ghost"), h.root),
    (error: Error) => {
      assert.ok(!error.message.includes(SECRET));
      assert.match(error.message, /Codex account ghost is not registered/);
      return true;
    },
  );
});
