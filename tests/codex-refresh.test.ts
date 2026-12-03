import assert from "node:assert/strict";
import { chmod, mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { addCodexAccount, chooseAccount } from "../server/account-pools";
import { codexAuthExpiry, codexNeedsLogin, ensureCodexFresh } from "../server/codex-refresh";
import { temporary } from "./temp";

const NOW = Date.parse("2026-11-17T10:30:00Z");
const jwt = (expMs: number) =>
  `h.${Buffer.from(JSON.stringify({ exp: Math.floor(expMs / 1000) })).toString("base64url")}.s`;
const authJson = (expMs: number, tag: string) =>
  JSON.stringify({ tokens: { access_token: jwt(expMs), refresh_token: `REFRESH-${tag}`, account_id: tag } });

async function host() {
  const root = await temporary("alliance-codex-refresh-");
  const home = join(root, "home");
  await mkdir(home, { mode: 0o700 });
  const account = async (id: string, expMs: number) => {
    const codexHome = join(home, "codex-accounts", id, "home");
    await mkdir(codexHome, { recursive: true, mode: 0o700 });
    const path = join(codexHome, "auth.json");
    await writeFile(path, authJson(expMs, id), { mode: 0o600 });
    await addCodexAccount(home, id, path, id);
    return { codexHome, path };
  };
  // A stand-in app-server. Behaviour comes from <root>/mode: refresh (rewrite auth.json like Codex does),
  // noop (answer without refreshing), die (exit at once).
  const log = join(root, "calls.log");
  const executable = join(root, "codex");
  await writeFile(
    executable,
    `#!/usr/bin/env node
const fs = require("node:fs");
const mode = fs.readFileSync(${JSON.stringify(join(root, "mode"))}, "utf8").trim();
const dir = process.env.CODEX_HOME;
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ argv: process.argv.slice(2), dir, env: Object.keys(process.env) }) + "\\n");
if (mode === "die") process.exit(1);
if (mode === "hang") setInterval(() => {}, 1000);
if (mode !== "hang") require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const m = JSON.parse(line);
  const reply = (result) => process.stdout.write(JSON.stringify({ id: m.id, result }) + "\\n");
  if (m.method === "initialize") reply({ userAgent: "stand-in" });
  else if (m.method === "account/read") {
    if (mode === "refresh" && m.params && m.params.refreshToken === true) {
      const file = dir + "/auth.json";
      const data = JSON.parse(fs.readFileSync(file, "utf8"));
      data.tokens.access_token = "h." + Buffer.from(JSON.stringify({ exp: Math.floor(${NOW} / 1000) + 7200 })).toString("base64url") + ".s";
      fs.writeFileSync(file, JSON.stringify(data), { mode: 0o600 });
    }
    reply({ account: null, requiresOpenaiAuth: true });
  }
});
`,
    { mode: 0o700 },
  );
  await chmod(executable, 0o700);
  const setMode = (mode: string) => writeFile(join(root, "mode"), mode);
  const calls = async () =>
    (await readFile(log, "utf8").catch(() => ""))
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l));
  return { root, home, account, executable, setMode, calls };
}

test("an expired access token is refreshed by Codex itself in the account's own home; only the expiry is read", async () => {
  const h = await host();
  await h.setMode("refresh");
  const a = await h.account("plus", NOW - 3_600_000);
  const b = await h.account("other", NOW - 3_600_000);
  const before = await readFile(b.path, "utf8");
  assert.equal(await codexAuthExpiry(a.path), NOW - 3_600_000);
  const result = await ensureCodexFresh({
    home: h.home,
    account: "plus",
    now: NOW,
    executable: h.executable,
  });
  assert.deepEqual(result, { state: "refreshed" });
  assert.equal(await codexAuthExpiry(a.path), NOW + 7_200_000);
  const [call] = await h.calls();
  assert.deepEqual(call.argv, ["app-server", "-c", 'cli_auth_credentials_store="file"']);
  assert.equal(call.dir, a.codexHome);
  assert.ok(!call.env.some((name: string) => /TOKEN|AUTH|KEY/i.test(name)), "no credential variable");
  assert.equal(await readFile(b.path, "utf8"), before, "another account's login is untouched");
  assert.equal((await readdir(a.codexHome)).includes(".alliance-refresh.lock"), false, "lock released");
  assert.equal(codexNeedsLogin(h.home, "plus"), false);
});

test("a token with time left, the legacy login and an unknown account start nothing", async () => {
  const h = await host();
  await h.setMode("refresh");
  await h.account("plus", NOW + 3_600_000);
  const legacy = join(h.root, "legacy-auth.json");
  await writeFile(legacy, authJson(NOW - 1000, "legacy"), { mode: 0o600 });
  await writeFile(join(h.home, "auth-source.json"), JSON.stringify({ codex: { path: legacy } }));
  for (const account of ["plus", "legacy", "ghost"])
    assert.equal(
      (await ensureCodexFresh({ home: h.home, account, now: NOW, executable: h.executable })).state,
      "fresh",
    );
  assert.deepEqual(await h.calls(), []);
});

test("a refresh that leaves the token expired, crashes or hangs is needs-login with a generic reason", async () => {
  const h = await host();
  const a = await h.account("plus", NOW - 3_600_000);
  for (const mode of ["noop", "die"]) {
    await h.setMode(mode);
    const result = await ensureCodexFresh({
      home: h.home,
      account: "plus",
      now: NOW,
      executable: h.executable,
    });
    assert.equal(result.state, "needs-login", mode);
    assert.ok(!JSON.stringify(result).includes("REFRESH") && !JSON.stringify(result).includes(a.path));
    assert.equal(codexNeedsLogin(h.home, "plus"), true);
  }
  await h.setMode("hang");
  const hung = await ensureCodexFresh({
    home: h.home,
    account: "plus",
    now: NOW,
    timeoutMs: 400,
    executable: h.executable,
  });
  assert.equal(hung.state, "needs-login");
});

test("concurrent opens share one refresh per account", async () => {
  const h = await host();
  await h.setMode("refresh");
  await h.account("plus", NOW - 1000);
  const results = await Promise.all(
    [1, 2, 3].map(() =>
      ensureCodexFresh({ home: h.home, account: "plus", now: NOW, executable: h.executable }),
    ),
  );
  assert.deepEqual(
    results.map((r) => r.state),
    ["refreshed", "refreshed", "refreshed"],
  );
  assert.equal((await h.calls()).length, 1);
});

test("a stale lock left by a crashed refresh does not block the next one", async () => {
  const h = await host();
  await h.setMode("refresh");
  const a = await h.account("plus", NOW - 1000);
  const lock = join(a.codexHome, ".alliance-refresh.lock");
  await mkdir(lock);
  const old = new Date(Date.now() - 10 * 60_000);
  const { utimes } = await import("node:fs/promises");
  await utimes(lock, old, old);
  assert.equal(
    (await ensureCodexFresh({ home: h.home, account: "plus", now: NOW, executable: h.executable })).state,
    "refreshed",
  );
  assert.ok((await stat(a.codexHome)).isDirectory());
});

test("choosing refreshes first; an account that cannot be refreshed is not logged in and nothing borrows another's tokens", async () => {
  const h = await host();
  await h.setMode("refresh");
  await h.account("plus", NOW - 3_600_000);
  await h.account("pro", NOW + 3_600_000);
  const members = { members: () => [] };
  const quotaOf = async () => null;
  const picked = await chooseAccount({
    home: h.home,
    harness: "codex",
    pinnedAccount: "plus",
    store: members,
    now: NOW,
    quotaOf,
    codexFresh: (i) => ensureCodexFresh({ ...i, now: NOW, executable: h.executable }),
  });
  assert.equal(picked.account, "plus");
  assert.equal(codexNeedsLogin(h.home, "plus"), false);
  // Now plus cannot be refreshed: a pin refuses (no borrowing), the pool uses its other account.
  const h2 = await host();
  await h2.setMode("noop");
  await h2.account("plus", NOW - 3_600_000);
  await h2.account("pro", NOW + 3_600_000);
  const fresh = (i: { home: string; account: string }) =>
    ensureCodexFresh({ ...i, now: NOW, executable: h2.executable });
  const pinned = await chooseAccount({
    home: h2.home,
    harness: "codex",
    pinnedAccount: "plus",
    store: members,
    now: NOW,
    quotaOf,
    codexFresh: fresh,
  });
  assert.equal(pinned.account, null);
  assert.equal(pinned.account === null && pinned.refusal.code, "not-logged-in");
  const pooled = await chooseAccount({
    home: h2.home,
    harness: "codex",
    store: members,
    now: NOW,
    quotaOf,
    codexFresh: fresh,
  });
  assert.equal(pooled.account, "pro");
  assert.equal(codexNeedsLogin(h2.home, "plus"), true);
});
