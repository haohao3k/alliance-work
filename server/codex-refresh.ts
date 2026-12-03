import { spawn } from "node:child_process";
import { mkdir, readFile, rm, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { accountSourcePath } from "./account-registry.mjs";
import { ambientEnv, harnessExecutable } from "./quota-readers";

/**
 * Refresh for a pooled Codex account's own login. The Alliance bridge never refreshes (and never holds a
 * refresh token): it injects the access token from the account's auth.json, which expires within hours.
 * Codex itself refreshes when it manages the file, so the refresh is Codex's own: a short-lived
 * `codex app-server` in the account's own CODEX_HOME is asked `account/read {refreshToken: true}` ("in
 * managed auth mode this triggers the normal refresh-token flow") and rewrites auth.json itself. Alliance
 * only reads the expiry claim in-process afterwards; no token is returned, logged or moved.
 *
 * The host's legacy login is not touched: the Human's own Codex keeps that one alive.
 */

export const REFRESH_MARGIN_MS = 10 * 60_000;
const LOCK_STALE_MS = 2 * 60_000;

export type CodexFreshness = { state: "fresh" | "refreshed" | "needs-login"; reason?: string };

/** The access token's expiry in ms; Infinity for an API key; null when the file or claim cannot be read. */
export async function codexAuthExpiry(authPath: string): Promise<number | null> {
  try {
    const data = JSON.parse(await readFile(authPath, "utf8"));
    if (data.auth_mode === "apikey" && typeof data.OPENAI_API_KEY === "string" && data.OPENAI_API_KEY)
      return Number.POSITIVE_INFINITY;
    const token = data.tokens?.access_token;
    if (typeof token !== "string") return null;
    const claims = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString());
    return Number.isFinite(claims.exp) ? claims.exp * 1000 : null;
  } catch {
    return null;
  }
}

const needsLogin = new Set<string>();
const inflight = new Map<string, Promise<CodexFreshness>>();
const keyOf = (home: string, account: string) => `${home}\0${account}`;

/** Whether the last refresh attempt for this account failed: the Usage card says "needs login". */
export const codexNeedsLogin = (home: string, account: string) => needsLogin.has(keyOf(home, account));

/** The app-server exchange: initialize, then account/read with refreshToken. Resolves when Codex has answered. */
export function codexRefreshViaAppServer(input: {
  executable: string;
  codexHome: string;
  timeoutMs: number;
}) {
  return new Promise<void>((resolve, reject) => {
    const child = spawn(input.executable, ["app-server", "-c", 'cli_auth_credentials_store="file"'], {
      env: { ...ambientEnv(), CODEX_HOME: input.codexHome },
      stdio: ["pipe", "pipe", "ignore"],
    });
    let settled = false;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.kill("SIGTERM");
      if (error) reject(error);
      else resolve();
    };
    const timer = setTimeout(() => finish(new Error("timeout")), input.timeoutMs);
    const send = (message: unknown) => child.stdin.write(`${JSON.stringify(message)}\n`);
    let buffer = "";
    child.stdout.on("data", (chunk) => {
      buffer += chunk;
      for (let end = buffer.indexOf("\n"); end >= 0; end = buffer.indexOf("\n")) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        try {
          const message = JSON.parse(line);
          if (message.method || message.id === undefined) continue;
          if (message.error) return finish(new Error("rpc error"));
          if (message.id === 1) {
            send({ method: "initialized" });
            send({ id: 2, method: "account/read", params: { refreshToken: true } });
          } else if (message.id === 2) finish();
        } catch {}
      }
    });
    child.stdin.on("error", () => {});
    child.on("error", () => finish(new Error("spawn failed")));
    child.on("close", () => finish(new Error("exited")));
    send({
      id: 1,
      method: "initialize",
      params: { clientInfo: { name: "alliance-refresh", title: "Alliance refresh", version: "0" } },
    });
  });
}

async function withLock<T>(dir: string, waitMs: number, work: () => Promise<T>, wait: () => Promise<T>) {
  const lock = join(dir, ".alliance-refresh.lock");
  const deadline = Date.now() + waitMs;
  for (;;) {
    try {
      await mkdir(lock, { mode: 0o700 });
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const age = await stat(lock).then(
        (info) => Date.now() - info.mtimeMs,
        () => 0,
      );
      if (age > LOCK_STALE_MS) await rm(lock, { recursive: true, force: true });
      else if (Date.now() > deadline) return wait();
      else await new Promise((done) => setTimeout(done, 100));
    }
  }
  try {
    return await work();
  } finally {
    await rm(lock, { recursive: true, force: true });
  }
}

/**
 * Make sure a pooled Codex account's access token is not expired or about to be. Only a registered account
 * whose login is `<CODEX_HOME>/auth.json` is refreshed; one refresh per account at a time (in this
 * process, and across processes by a lock directory in its home). A refresh that does not leave a fresh
 * token is "needs-login": the caller treats the account as not logged in and never borrows another's.
 * @param run test seam for the app-server exchange
 */
export async function ensureCodexFresh(input: {
  home: string;
  account: string;
  now?: number;
  marginMs?: number;
  timeoutMs?: number;
  executable?: string;
  run?: typeof codexRefreshViaAppServer;
}): Promise<CodexFreshness> {
  const key = keyOf(input.home, input.account);
  const running = inflight.get(key);
  if (running) return running;
  const attempt = refresh(input).finally(() => inflight.delete(key));
  inflight.set(key, attempt);
  return attempt;
}

async function refresh(input: Parameters<typeof ensureCodexFresh>[0]): Promise<CodexFreshness> {
  const { home, account } = input;
  const margin = input.marginMs ?? REFRESH_MARGIN_MS;
  const timeoutMs = input.timeoutMs ?? 30_000;
  const source = await accountSourcePath(home, "codex", account);
  if (source?.kind !== "codex-auth-source" || !source.path) return { state: "fresh" };
  const authPath = source.path;
  const fresh = async () => {
    const exp = await codexAuthExpiry(authPath);
    return exp !== null && exp - (input.now ?? Date.now()) > margin;
  };
  const done = (state: CodexFreshness) => {
    if (state.state === "needs-login") needsLogin.add(keyOf(home, account));
    else needsLogin.delete(keyOf(home, account));
    return state;
  };
  if (await fresh()) return done({ state: "fresh" });
  if (basename(authPath) !== "auth.json")
    return done({ state: "needs-login", reason: "The login is not a Codex home's auth.json." });
  const codexHome = dirname(authPath);
  return withLock(
    codexHome,
    timeoutMs,
    async () => {
      // Another process may have refreshed while this one waited for the lock.
      if (await fresh()) return done({ state: "refreshed" });
      try {
        await (input.run ?? codexRefreshViaAppServer)({
          executable: input.executable ?? (await harnessExecutable(home, "codex")),
          codexHome,
          timeoutMs,
        });
      } catch {
        return done({ state: "needs-login", reason: "Codex could not refresh this login." });
      }
      return done(
        (await fresh())
          ? { state: "refreshed" }
          : { state: "needs-login", reason: "Codex could not refresh this login." },
      );
    },
    async () =>
      done(
        (await fresh())
          ? { state: "refreshed" }
          : { state: "needs-login", reason: "Refresh in progress elsewhere did not finish." },
      ),
  );
}
