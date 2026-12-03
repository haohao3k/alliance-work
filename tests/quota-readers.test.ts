import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { chmod, lstat, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { osCredentialStore } from "../server/claude-accounts.mjs";
import { codexRateLimitsViaAppServer, createQuotaReader, readClaudeQuota } from "../server/quota-readers";
import { codexLimitUntil } from "../shared/account-select";
import { codexLimitSignal, codexSnapshot } from "../shared/quota-normalize";
import { temporary } from "./temp";

const fixture = (name: string) => readFileSync(`${import.meta.dirname}/fixtures/quota/${name}`, "utf8");
const NOW = Date.parse("2026-11-17T10:30:00Z");
const envelope = (result: string, extra = {}) =>
  JSON.stringify({ type: "result", is_error: false, result, ...extra });

test("Claude /usage runs under the account's own config dir with no credential variable, and parses the real output", async () => {
  const calls: { args: string[]; env: Record<string, string> }[] = [];
  const snapshot = await readClaudeQuota({
    account: "20x",
    configDir: "/home/u/.claude-20x",
    executable: "/bin/claude",
    now: NOW,
    run: async (_exe, args, { env }) => {
      calls.push({ args, env });
      return envelope(fixture("claude-usage-20x.txt"));
    },
  });
  assert.deepEqual(calls[0].args, ["-p", "/usage", "--output-format", "json"]);
  assert.equal(calls[0].env.CLAUDE_CONFIG_DIR, "/home/u/.claude-20x");
  assert.ok(!Object.keys(calls[0].env).some((key) => /TOKEN|API_KEY|OAUTH/i.test(key)));
  assert.deepEqual(
    snapshot.groups[0].windows.map((w) => [w.kind, w.usedPct]),
    [
      ["weekly", 39],
      ["weekly", 19],
    ],
  );
});

test("a Claude read that fails, errors, or has no profile is an unreadable quota with a generic message", async () => {
  const base = { account: "5x", executable: "/bin/claude", now: NOW };
  await assert.rejects(readClaudeQuota({ ...base, configDir: null }), /Claude quota unavailable/);
  await assert.rejects(
    readClaudeQuota({
      ...base,
      configDir: "/d",
      run: async () => {
        throw new Error("SECRET-TOKEN-xyz");
      },
    }),
    (error: Error) => /Claude quota unavailable/.test(error.message) && !/SECRET/.test(error.message),
  );
  await assert.rejects(
    readClaudeQuota({
      ...base,
      configDir: "/d",
      run: async () => envelope("Not logged in", { is_error: true }),
    }),
  );
  await assert.rejects(
    readClaudeQuota({ ...base, configDir: "/d", run: async () => envelope("Login required. Run /login") }),
  );
});

test("the reader caches per account for the TTL, shares concurrent reads, forces on request, and never caches a failure", async () => {
  const root = await temporary("alliance-quota-");
  const home = join(root, "home");
  await mkdir(home, { mode: 0o700 });
  const auth = join(root, "auth.json");
  await writeFile(auth, "synthetic", { mode: 0o600 });
  await writeFile(join(home, "auth-source.json"), JSON.stringify({ codex: { path: auth } }), { mode: 0o600 });
  let now = NOW;
  let reads = 0;
  let fail = false;
  const quotaOf = createQuotaReader(home, {
    now: () => now,
    codexFresh: async () => ({ state: "fresh" as const }),
    codexRateLimits: async () => {
      reads++;
      if (fail) throw new Error("boom");
      return JSON.parse(fixture("codex-rate-limits-plus.json"));
    },
  });
  const [a, b] = await Promise.all([quotaOf("codex", "legacy"), quotaOf("codex", "legacy")]);
  assert.equal(reads, 1);
  assert.equal(a, b);
  now += 299_000;
  await quotaOf("codex", "legacy");
  assert.equal(reads, 1);
  now += 2_000;
  await quotaOf("codex", "legacy");
  assert.equal(reads, 2, "past the 5 min TTL");
  await quotaOf("codex", "legacy", { force: true });
  assert.equal(reads, 3);
  fail = true;
  assert.equal(await quotaOf("codex", "legacy", { force: true }), null, "unreadable = unknown");
  fail = false;
  assert.ok(await quotaOf("codex", "legacy"), "the failure was not cached");
  assert.equal(await quotaOf("codex", "nobody"), null);
});

test("Codex rate limits come through Alliance's auth bridge from the account's auth source, read by window duration", async () => {
  const root = await temporary("alliance-codex-quota-");
  const jwt = `x.${Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600 })).toString("base64url")}.y`;
  const authSource = join(root, "auth.json");
  await writeFile(authSource, JSON.stringify({ tokens: { access_token: jwt, account_id: "acct-1" } }), {
    mode: 0o600,
  });
  // A stand-in app-server speaking the same JSON-RPC lines; it records whether the login it was handed carried the account.
  const body = JSON.parse(fixture("codex-rate-limits-plus.json"));
  const fake = join(root, "codex");
  await writeFile(
    fake,
    `#!/usr/bin/env node
const body = ${JSON.stringify({ rateLimits: body.rateLimits, rateLimitsByLimitId: body.rateLimitsByLimitId })};
let login = false;
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const m = JSON.parse(line);
  const reply = (result) => process.stdout.write(JSON.stringify({ id: m.id, result }) + "\\n");
  if (m.method === "initialize") reply({ userAgent: "fake" });
  else if (m.method === "account/login/start") { login = m.params?.chatgptAccountId === "acct-1"; reply({ type: "chatgptAuthTokens" }); }
  else if (m.method === "account/rateLimits/read") reply(login ? body : { rateLimits: { primary: { usedPercent: 100, windowDurationMins: 300 } } });
});
`,
    { mode: 0o700 },
  );
  await chmod(fake, 0o700);
  const result = await codexRateLimitsViaAppServer({ authSource, executable: fake, timeoutMs: 10000 });
  assert.equal(result.rateLimits.primary?.windowDurationMins, 300);
  assert.equal(result.rateLimits.secondary?.windowDurationMins, 10080);
  await assert.rejects(
    codexRateLimitsViaAppServer({
      authSource: join(root, "missing.json"),
      executable: fake,
      timeoutMs: 3000,
    }),
    /Codex quota unavailable/,
  );
});

test("the Claude account's config dir is the one Paseo's profile registry lists under the same id", async () => {
  const root = await temporary("alliance-claude-quota-");
  const home = join(root, "home");
  await mkdir(home, { mode: 0o700 });
  const claudeRegistry = join(root, "claude-accounts.json");
  await writeFile(
    claudeRegistry,
    JSON.stringify({
      version: 1,
      accounts: [
        { id: "5x", label: "Company", configDir: "/cfg/5x" },
        { id: "20x", label: "Personal", configDir: "/cfg/20x" },
      ],
    }),
    { mode: 0o600 },
  );
  const bin = join(root, "bin");
  await mkdir(bin);
  await writeFile(join(bin, "claude"), "#!/bin/sh\n", { mode: 0o700 });
  const dirs: string[] = [];
  const quotaOf = createQuotaReader(home, {
    claudeRegistry,
    now: () => NOW,
    run: async (_exe, _args, { env }) => {
      dirs.push(env.CLAUDE_CONFIG_DIR);
      return envelope(fixture("claude-usage-5x.txt"));
    },
  });
  const savedPath = process.env.PATH;
  process.env.PATH = `${bin}:${savedPath}`;
  try {
    assert.ok(await quotaOf("claude", "20x"));
    assert.equal(await quotaOf("claude", "legacy"), null, "no profile: unknown");
  } finally {
    process.env.PATH = savedPath;
  }
  assert.deepEqual(dirs, ["/cfg/20x"]);
});

async function standInClaude(root: string, logPath: string, acceptedToken: string) {
  const script = join(root, "claude");
  const text = JSON.stringify(
    readFileSync(`${import.meta.dirname}/fixtures/quota/claude-usage-5x.txt`, "utf8"),
  );
  await writeFile(
    script,
    `#!/usr/bin/env node
const fs = require("node:fs");
const dir = process.env.CLAUDE_CONFIG_DIR;
const token = process.env.CLAUDE_CODE_OAUTH_TOKEN;
fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({
  argv: process.argv.slice(2), hasToken: !!token, dir,
  dirEmpty: dir && fs.existsSync(dir) ? fs.readdirSync(dir).length === 0 : null,
}) + "\\n");
if (token === ${JSON.stringify(acceptedToken)} && dir && fs.existsSync(dir)) {
  process.stdout.write(JSON.stringify({ type: "result", is_error: false, result: ${text} }));
} else {
  process.stdout.write("Invalid " + (token ?? "") + " for " + dir);
  process.exit(1);
}
`,
    { mode: 0o700 },
  );
  return script;
}
const logged = (path: string) =>
  readFileSync(path, "utf8")
    .trim()
    .split("\n")
    .map(
      (line) =>
        JSON.parse(line) as { argv: string[]; hasToken: boolean; dir: string; dirEmpty: boolean | null },
    );

test("a token-only Claude account is read with its setup-token in the child's environment only, under an empty throw-away config dir", async () => {
  const root = await temporary("alliance-claude-token-");
  const home = join(root, "home");
  await mkdir(home, { mode: 0o700 });
  await writeFile(
    join(home, "claude-accounts.json"),
    JSON.stringify({ version: 1, accounts: ["work-team"], defaultAccount: "legacy", roles: {} }),
    { mode: 0o600 },
  );
  const secret = `sk-ant-oat01-${"s".repeat(40)}`;
  const log = join(root, "calls.log");
  const executable = await standInClaude(root, log, secret);
  const quotaOf = createQuotaReader(home, {
    claudeRegistry: join(root, "none.json"),
    executables: { claude: executable },
    claudeToken: async (account) => (account === "work-team" ? secret : null),
    now: () => NOW,
  });
  const snapshot = await quotaOf("claude", "work-team");
  assert.ok(snapshot);
  assert.deepEqual(
    snapshot.groups[0].windows.map((w) => [w.kind, w.usedPct]),
    [
      ["5h", 33],
      ["weekly", 12],
      ["weekly", 1],
    ],
  );
  const [call] = logged(log);
  assert.deepEqual(call.argv, ["-p", "/usage", "--output-format", "json"]);
  assert.ok(call.hasToken && !call.argv.join(" ").includes("sk-ant"));
  assert.equal(call.dirEmpty, true);
  await assert.rejects(lstat(call.dir), "the throw-away config dir is removed");
  assert.ok(!JSON.stringify(snapshot).includes(secret));
});

test("a wrong or expired token is unreadable quota; nothing thrown or returned carries the token or the process output", async () => {
  const root = await temporary("alliance-claude-token2-");
  const secret = `sk-ant-oat01-${"w".repeat(40)}`;
  const log = join(root, "calls.log");
  const executable = await standInClaude(root, log, "something-else");
  let thrown = "";
  await readClaudeQuota({
    account: "work-team",
    configDir: null,
    token: async () => secret,
    executable,
    now: NOW,
  }).catch((error: Error) => {
    thrown = `${error.message}${error.stack}`;
  });
  assert.match(thrown, /Claude quota unavailable/);
  assert.ok(!thrown.includes(secret) && !thrown.includes("Invalid"));
  await assert.rejects(
    readClaudeQuota({ account: "x", configDir: null, token: async () => null, executable, now: NOW }),
    /Claude quota unavailable/,
  );
  await assert.rejects(
    readClaudeQuota({
      account: "x",
      configDir: null,
      token: async () => {
        throw new Error(secret);
      },
      executable,
      now: NOW,
    }),
    (e: Error) => !e.message.includes(secret),
  );
});

test("a logged-in profile config dir is used first; when it cannot answer the account's own token is the fallback", async () => {
  const root = await temporary("alliance-claude-both-");
  const secret = `sk-ant-oat01-${"b".repeat(40)}`;
  const log = join(root, "calls.log");
  const executable = await standInClaude(root, log, secret);
  // The stand-in rejects the profile dir (no token): like a profile that is not logged in.
  const viaProfile = readClaudeQuota({
    account: "20x",
    configDir: "/cfg/20x",
    token: async () => secret,
    executable,
    now: NOW,
  });
  assert.ok(await viaProfile);
  const calls = logged(log);
  assert.equal(calls.length, 2);
  assert.deepEqual([calls[0].dir, calls[0].hasToken], ["/cfg/20x", false]);
  assert.equal(calls[1].hasToken, true);
});

test("a Codex limit is recognised from structured signals, never wording, and recorded until the account's reset", () => {
  assert.deepEqual(
    codexLimitSignal({
      method: "turn/completed",
      params: { turn: { error: { codexErrorInfo: "usageLimitExceeded", message: "anything" } } },
    }),
    { kind: "usage-limit", reachedType: null },
  );
  assert.equal(
    codexLimitSignal({ method: "error", params: { error: { codexErrorInfo: "rateLimitExceeded" } } })?.kind,
    "rate-limit",
  );
  assert.equal(
    codexLimitSignal({ method: "error", params: { error: { codexErrorInfo: "contextWindowExceeded" } } }),
    null,
  );
  assert.equal(
    codexLimitSignal({
      method: "turn/completed",
      params: { turn: { error: { message: "You've hit your usage limit" } } },
    }),
    null,
  );
  const body = JSON.parse(fixture("codex-rate-limits-plus.json"));
  assert.equal(
    codexLimitSignal({ method: "account/rateLimits/updated", params: { rateLimits: body.rateLimits } }),
    null,
  );
  assert.deepEqual(
    codexLimitSignal({
      method: "account/rateLimits/updated",
      params: {
        rateLimits: { ...body.rateLimits, rateLimitReachedType: "workspace_member_usage_limit_reached" },
      },
    }),
    { kind: "usage-limit", reachedType: "workspace_member_usage_limit_reached" },
  );
  // After the signal the account's rate limits are re-read: the reached type and the spent window give the reset.
  const reached = codexSnapshot(
    "plus",
    {
      ...body,
      rateLimits: {
        ...body.rateLimits,
        primary: { ...body.rateLimits.primary, usedPercent: 100 },
        rateLimitReachedType: "rate_limit_reached",
      },
    },
    new Date(NOW).toISOString(),
  );
  assert.equal(reached.reached, "rate_limit_reached");
  assert.equal(codexLimitUntil(reached, undefined, NOW), body.rateLimits.primary.resetsAt * 1000);
  assert.equal(codexLimitUntil(null, undefined, NOW), NOW + 30 * 60_000);
});

test("on Linux the token comes from the sealed credential file; no macOS command is involved", async () => {
  const root = await temporary("alliance-claude-linux-");
  const home = join(root, "home");
  await mkdir(home, { mode: 0o700 });
  await writeFile(
    join(home, "claude-accounts.json"),
    JSON.stringify({ version: 1, accounts: ["work-team"], defaultAccount: "legacy", roles: {} }),
    { mode: 0o600 },
  );
  const secret = `sk-ant-oat01-${"l".repeat(40)}`;
  const commands: string[] = [];
  const store = osCredentialStore(home, "linux", async (command, args) => {
    commands.push(command);
    return args[0] === "encrypt" ? "sealed" : secret;
  });
  await store.put("work-team", secret);
  const executable = await standInClaude(root, join(root, "calls.log"), secret);
  const quotaOf = createQuotaReader(home, {
    claudeRegistry: join(root, "none.json"),
    executables: { claude: executable },
    claudeToken: (id) => store.get(id),
    now: () => NOW,
  });
  assert.ok(await quotaOf("claude", "work-team"));
  assert.ok(commands.every((command) => command === "/usr/bin/systemd-creds"));
});
