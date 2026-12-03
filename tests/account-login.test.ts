import assert from "node:assert/strict";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import {
  AccountLogins,
  codexAccountHome,
  deviceCode,
  type LoginDeps,
  loginUrl,
  printedToken,
} from "../server/account-login";
import { looksSecret, redact } from "../server/redact";
import type { LoginStatus } from "../shared/account-gate-contracts";
import { temporary } from "./temp";

const FAKE = join(import.meta.dirname, "fixtures/fake-login.mjs");
const FAKE_TOKEN = "sk-ant-oat01-FAKEFAKEFAKEFAKEFAKEFAKEFAKE0123456789";
const PASTED = "PASTED-CODE-4/0AbCdEfGhIjKlMnOpQrStUv";
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function fixture(t: TestContext, mode = "ok", extra: Partial<LoginDeps> = {}) {
  const home = await temporary("alliance-login-");
  const bin = join(home, "fake-harness");
  await writeFile(bin, `#!/bin/sh\nexec "${process.execPath}" "${FAKE}" --mode=${mode} "$@"\n`, {
    mode: 0o700,
  });
  const calls: { kind: string; id: string; value: string; label?: string }[] = [];
  const lines: string[] = [];
  const logins = new AccountLogins({
    home,
    ptyHelper: join(import.meta.dirname, "../scripts/pty-run.py"),
    executable: async () => bin,
    registry: {
      codex: async (id, path, label) => void calls.push({ kind: "codex", id, value: path, label }),
      claude: async (id, token, label) => void calls.push({ kind: "claude", id, value: token, label }),
    },
    // The Human's shell secrets must not reach the login program.
    ambient: {
      PATH: process.env.PATH,
      ANTHROPIC_API_KEY: "SHELL-SECRET-1",
      GITHUB_TOKEN: "SHELL-SECRET-2",
      LANG: "C",
    },
    log: (line) => lines.push(line),
    ...extra,
  });
  t.after(() => logins.close());
  const statuses: LoginStatus[] = [];
  const watch = async (id: string, until: (s: LoginStatus) => boolean, ms = 8000) => {
    const end = Date.now() + ms;
    for (;;) {
      const status = logins.status(id);
      statuses.push(status);
      if (until(status)) return status;
      if (Date.now() > end) assert.fail(`timed out in state ${status.state}`);
      await sleep(40);
    }
  };
  return { home, logins, calls, lines, statuses, watch };
}
const gone = async (pid: number) => {
  for (let i = 0; i < 100; i++) {
    try {
      process.kill(pid, 0);
    } catch {
      return;
    }
    await sleep(50);
  }
  assert.fail(`login process ${pid} still running`);
};
const seen = async (dir: string) => JSON.parse(await readFile(join(dir, "fake-login-seen.json"), "utf8"));
/** The throw-away home a running Claude login was given. */
const claudeScratch = async (home: string) => {
  const [scratch] = await readdir(join(home, "claude-login"));
  return join(home, "claude-login", scratch);
};

test("a sign-in link that does not point at the harness's own provider is never shown", async (t) => {
  const { logins, watch } = await fixture(t, "foreign");
  const start = await logins.start("claude", "work3");
  const waiting = await watch(start.sessionId, (s) => s.state === "awaiting-code");
  assert.match(waiting.url ?? "", /^https:\/\/claude\.com\//);
  assert.ok(!JSON.stringify(waiting).includes("evil.example"));
});

test("codex: device code and URL shown, nothing to paste, auth.json registered by path only", async (t) => {
  const { home, logins, calls, statuses, watch } = await fixture(t);
  const start = await logins.start("codex", "plus2");
  const waiting = await watch(start.sessionId, (s) => s.state === "awaiting-device");
  assert.equal(waiting.url, "https://auth.openai.com/codex/device");
  assert.equal(waiting.userCode, "N80F-SIO7A");
  assert.throws(() => logins.submit(start.sessionId, "anything"), /not waiting for a code/);
  await watch(start.sessionId, (s) => s.state === "done");
  const authPath = join(codexAccountHome(home, "plus2"), "auth.json");
  assert.deepEqual(calls, [{ kind: "codex", id: "plus2", value: authPath, label: undefined }]);
  const run = await seen(codexAccountHome(home, "plus2"));
  assert.ok(run.argv.includes("--device-auth"));
  assert.equal(run.env.CODEX_HOME, codexAccountHome(home, "plus2"));
  assert.ok(!JSON.stringify([statuses, run.argv]).includes("FAKE-REFRESH"));
});

test("claude: runs on a terminal, the printed token goes to the credential store only, the scratch home is removed", async (t) => {
  const { home, logins, calls, lines, statuses, watch } = await fixture(t);
  const start = await logins.start("claude", "work2", "Work 2");
  const waiting = await watch(start.sessionId, (s) => s.state === "awaiting-code");
  assert.equal(waiting.url, "https://claude.com/cai/oauth/authorize?code=true&client_id=fake&state=xyz");
  logins.submit(start.sessionId, PASTED);
  const done = await watch(start.sessionId, (s) => s.state === "done");
  assert.equal(done.error, null);
  assert.deepEqual(calls, [{ kind: "claude", id: "work2", value: FAKE_TOKEN, label: "Work 2" }]);
  const everything = JSON.stringify([statuses, lines]);
  assert.ok(!everything.includes(FAKE_TOKEN));
  assert.ok(!everything.includes(PASTED));
  assert.ok(!looksSecret(everything));
  await sleep(100);
  assert.deepEqual(await readdir(join(home, "claude-login")), []);
});

test("a login that exits without a usable credential registers nothing and reports a fixed sentence", async (t) => {
  for (const [harness, mode] of [
    ["codex", "loose"],
    ["claude", "no-token"],
  ] as const) {
    const { logins, calls, statuses, watch } = await fixture(t, mode);
    const start = await logins.start(harness, "x1");
    if (harness !== "codex") await watch(start.sessionId, (s) => s.state === "awaiting-code");
    if (harness !== "codex") logins.submit(start.sessionId, PASTED);
    const failed = await watch(start.sessionId, (s) => s.state === "failed");
    assert.deepEqual(calls, [], `${harness}/${mode}`);
    assert.match(failed.error ?? "", /Nothing was (registered|stored)/);
    assert.ok(!JSON.stringify(statuses).includes(PASTED));
  }
});

test("a rejected code (program exits non-zero) fails the login without echoing program output", async (t) => {
  const { logins, calls, watch } = await fixture(t);
  const start = await logins.start("claude", "work3");
  await watch(start.sessionId, (s) => s.state === "awaiting-code");
  logins.submit(start.sessionId, "bad");
  const failed = await watch(start.sessionId, (s) => s.state === "failed");
  assert.deepEqual(calls, []);
  assert.equal(failed.error, "The sign-in program stopped before the sign-in completed.");
});

test("a login nobody finishes expires, its process is killed, and the code is then refused", async (t) => {
  let now = Date.parse("2026-11-17T12:00:00Z");
  const { home, logins, watch } = await fixture(t, "hang", { now: () => now });
  const start = await logins.start("claude", "work3");
  await watch(start.sessionId, (s) => s.state === "awaiting-code");
  const { pid } = await seen(await claudeScratch(home));
  now += 16 * 60_000;
  const expired = logins.status(start.sessionId);
  assert.equal(expired.state, "expired");
  assert.equal(expired.error, "The sign-in was not completed in time.");
  await gone(pid);
  assert.throws(() => logins.submit(start.sessionId, PASTED), /not waiting for a code/);
});

test("cancel stops the login; a second login for the same account cannot run in parallel", async (t) => {
  const { home, logins, calls, watch } = await fixture(t, "hang");
  const start = await logins.start("claude", "work3");
  await watch(start.sessionId, (s) => s.state === "awaiting-code");
  const { pid } = await seen(await claudeScratch(home));
  await assert.rejects(logins.start("claude", "work3"), /already in progress/);
  assert.equal(logins.cancel(start.sessionId).state, "cancelled");
  await gone(pid);
  assert.deepEqual(calls, []);
  const again = await logins.start("claude", "work3");
  assert.equal(logins.cancel(again.sessionId).state, "cancelled");
});

test("an unknown session id and a multi-line code are refused", async (t) => {
  const { logins, watch } = await fixture(t, "hang");
  assert.throws(() => logins.status("nope"), /Unknown or expired/);
  const start = await logins.start("claude", "work3");
  await watch(start.sessionId, (s) => s.state === "awaiting-code");
  assert.throws(() => logins.submit(start.sessionId, "one\ntwo"), /single line/);
  logins.cancel(start.sessionId);
});

test("parsers: URL from an OSC-8 link, device code under colour codes, token under terminal styling", () => {
  const esc = String.fromCharCode(27);
  const bel = String.fromCharCode(7);
  const link = `${esc}]8;id=9;https://claude.com/cai/oauth/authorize?x=1${bel}claude.com${esc}]8;;${bel}`;
  assert.equal(loginUrl("claude", link), "https://claude.com/cai/oauth/authorize?x=1");
  assert.equal(loginUrl("claude", "see http://claude.com/x and https://example.com/y"), null);
  assert.equal(
    deviceCode(`2. Enter this one-time code (15 min)\n   ${esc}[94mABCD-EFGH1${esc}[0m\n`),
    "ABCD-EFGH1",
  );
  assert.equal(printedToken(`${esc}[1m${FAKE_TOKEN}${esc}[0m\r\n`), FAKE_TOKEN);
});

test("redact removes credential shapes from text", () => {
  const sample = `refresh_token: rt-abcdefghijklmnopqrstuvwxyz0123 and ${FAKE_TOKEN} and Bearer abcdefghijklmnop`;
  assert.ok(looksSecret(sample));
  assert.ok(!looksSecret(redact(sample)));
});
