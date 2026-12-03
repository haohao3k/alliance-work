import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { access, mkdtemp, readFile, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { type Harness, QUOTA_TTL_MS, type QuotaSnapshot } from "../shared/account-pools";
import { codexSnapshot, parseClaudeUsage } from "../shared/quota-normalize";
import { accountSourcePath } from "./account-registry.mjs";
import { claudeAccountsState, osCredentialStore } from "./claude-accounts.mjs";
import { readQuotaRegistry } from "./claude-quota.mjs";
import { bridgeCodexAuth } from "./codex-auth-bridge.mjs";
import { ensureCodexFresh } from "./codex-refresh";

/**
 * Quota readers (0 model tokens). Each returns a snapshot or throws a generic error: a failed read is
 * unknown quota to the selector, never a refusal and never "full". Subprocess output and errors are never
 * attached to what is thrown: they can carry credential text.
 */

const unavailable = (what: string) => new Error(`${what} quota unavailable; its output was not logged.`);
const AMBIENT =
  /^(PATH|HOME|USER|LOGNAME|LANG|LC_.*|TZ|TMPDIR|SSL_CERT_FILE|SSL_CERT_DIR|NODE_EXTRA_CA_CERTS|(HTTPS?|ALL|NO)_PROXY)$/i;
export const ambientEnv = (source: NodeJS.ProcessEnv = process.env) =>
  Object.fromEntries(
    Object.entries(source).filter((entry): entry is [string, string] => AMBIENT.test(entry[0]) && !!entry[1]),
  );

export type RunCommand = (
  executable: string,
  args: string[],
  options: { env: Record<string, string>; cwd: string; timeoutMs: number },
) => Promise<string>;

/** stdout of one short command, capped; fails generically on a non-zero exit, timeout or oversize output. */
export const runCommand: RunCommand = (executable, args, { env, cwd, timeoutMs }) =>
  new Promise((resolve, reject) => {
    const child = spawn(executable, args, { env, cwd, stdio: ["ignore", "pipe", "ignore"] });
    let output = "";
    let settled = false;
    const finish = (failed: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (failed) {
        child.kill("SIGKILL");
        reject(new Error("command failed"));
      } else resolve(output);
    };
    const timer = setTimeout(() => finish(true), timeoutMs);
    child.stdout.on("data", (chunk) => {
      output += chunk.toString();
      if (output.length > 262144) finish(true);
    });
    child.on("error", () => finish(true));
    child.on("close", (code) => finish(code !== 0));
  });

/** A harness executable: the one a role profile runs, else the first on PATH. */
export async function harnessExecutable(home: string, harness: Harness, path = process.env.PATH ?? "") {
  try {
    const manifest = JSON.parse(await readFile(join(home, "profiles.json"), "utf8"));
    for (const [name, profile] of Object.entries<{ executable?: string }>(manifest.profiles ?? {}))
      if (name.startsWith(`${harness}-`) && profile.executable?.startsWith("/")) return profile.executable;
  } catch {}
  for (const directory of path.split(":").filter(Boolean)) {
    const candidate = join(directory, harness);
    try {
      await access(candidate, constants.X_OK);
      return candidate;
    } catch {}
  }
  throw new Error(`${harness} not found on this host.`);
}

/**
 * `claude -p /usage --output-format json` (0 tokens), for the two kinds of Claude account:
 *  - a profile whose config directory holds its own login (Paseo's Claude profile registry lists it under
 *    the same id): run with CLAUDE_CONFIG_DIR set to it;
 *  - a token-only account (setup-token in the OS credential store, as the UI adds them): run with the token
 *    in CLAUDE_CODE_OAUTH_TOKEN of the child's environment only (never argv, never logged, never in what is
 *    thrown) and an empty throw-away CLAUDE_CONFIG_DIR, so no other login can answer for it.
 * The profile is tried first; the token only when there is no profile or its read failed. A read that fails
 * either way is unreadable quota, which the selector treats as unknown.
 */
export async function readClaudeQuota(input: {
  account: string;
  configDir: string | null;
  /** Reads the account's setup-token from the credential store; called only when the token is needed. */
  token?: () => Promise<string | null>;
  executable: string;
  run?: RunCommand;
  now?: number;
}): Promise<QuotaSnapshot> {
  const run = input.run ?? runCommand;
  const fetchedAt = new Date(input.now ?? Date.now()).toISOString();
  const usage = async (env: Record<string, string>) => {
    const stdout = await run(input.executable, ["-p", "/usage", "--output-format", "json"], {
      env: { ...ambientEnv(), ...env },
      cwd: tmpdir(),
      timeoutMs: 30000,
    });
    const envelope = JSON.parse(stdout);
    if (envelope.is_error || typeof envelope.result !== "string") throw new Error("error result");
    return parseClaudeUsage(envelope.result, input.account, fetchedAt);
  };
  if (input.configDir) {
    try {
      return await usage({ CLAUDE_CONFIG_DIR: input.configDir });
    } catch {
      /* fall through to the token, if the account has one */
    }
  }
  const token = await input.token?.().catch(() => null);
  if (!token) throw unavailable("Claude");
  const configDir = await mkdtemp(join(tmpdir(), "alliance-claude-quota-"));
  try {
    return await usage({ CLAUDE_CODE_OAUTH_TOKEN: token, CLAUDE_CONFIG_DIR: configDir });
  } catch {
    throw unavailable("Claude");
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
}

type RateLimitsResult = Parameters<typeof codexSnapshot>[1];

/**
 * `account/rateLimits/read` from a throw-away `codex app-server` whose auth comes through Alliance's own
 * bridge from the account's auth-source file (read-only; the token reaches only that process). CODEX_HOME is
 * an empty temp dir, so nothing of any profile is touched.
 */
export async function codexRateLimitsViaAppServer(input: {
  authSource: string;
  executable: string;
  timeoutMs?: number;
}): Promise<RateLimitsResult> {
  const codexHome = await mkdtemp(join(tmpdir(), "alliance-codex-quota-"));
  const child = spawn(input.executable, ["app-server"], {
    env: { ...ambientEnv(), CODEX_HOME: codexHome },
    stdio: ["pipe", "pipe", "ignore"],
  });
  const toBridge = new PassThrough();
  const fromBridge = new PassThrough();
  bridgeCodexAuth({ child, source: input.authSource, input: toBridge, output: fromBridge });
  let next = 1;
  const pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  let buffer = "";
  fromBridge.on("data", (chunk) => {
    buffer += chunk;
    for (let end = buffer.indexOf("\n"); end >= 0; end = buffer.indexOf("\n")) {
      const line = buffer.slice(0, end);
      buffer = buffer.slice(end + 1);
      try {
        const message = JSON.parse(line);
        const waiter = message.method ? undefined : pending.get(message.id);
        if (!waiter) continue;
        pending.delete(message.id);
        if (message.error) waiter.reject(new Error("rpc error"));
        else waiter.resolve(message.result);
      } catch {}
    }
  });
  const request = (method: string, params?: unknown) =>
    new Promise<unknown>((resolve, reject) => {
      const id = next++;
      pending.set(id, { resolve, reject });
      toBridge.write(`${JSON.stringify({ id, method, params })}\n`);
    });
  const failure = new Promise<never>((_, reject) => {
    child.on("error", () => reject(unavailable("Codex")));
    child.on("close", () => reject(unavailable("Codex")));
    setTimeout(() => reject(unavailable("Codex")), input.timeoutMs ?? 20000).unref();
  });
  try {
    return await Promise.race([
      (async () => {
        await request("initialize", {
          clientInfo: { name: "alliance-quota", title: "Alliance quota", version: "0" },
          capabilities: { experimentalApi: true },
        });
        return (await request("account/rateLimits/read")) as RateLimitsResult;
      })(),
      failure,
    ]);
  } catch {
    throw unavailable("Codex");
  } finally {
    toBridge.end();
    child.kill("SIGTERM");
    await rm(codexHome, { recursive: true, force: true });
  }
}

export type QuotaOf = (
  harness: Harness,
  account: string,
  options?: { force?: boolean },
) => Promise<QuotaSnapshot | null>;

export type QuotaDeps = {
  /** Paseo's Claude profile registry (id, configDir); defaults to ~/.config/paseo/claude-accounts.json. */
  claudeRegistry?: string;
  run?: RunCommand;
  /** Executables by harness; default: the role profiles' own, else PATH. */
  executables?: Partial<Record<Harness, string>>;
  /** A Claude account's setup-token from the credential store (default: the OS store of `home`). */
  claudeToken?: (account: string) => Promise<string | null>;
  /** Test seam for ensureCodexFresh. */
  codexFresh?: (input: { home: string; account: string; now: number }) => ReturnType<typeof ensureCodexFresh>;
  codexRateLimits?: (authSource: string) => Promise<RateLimitsResult>;
  now?: () => number;
};

/**
 * The cached reader the selector is fed from: one read per (harness, account) per TTL (60s Claude, 5 min
 * Codex), concurrent callers share it, a failure is not cached and gives null (unknown). `force` is for
 * re-reading a spent account before refusing, and for the Usage page's refresh.
 */
export function createQuotaReader(home: string, deps: QuotaDeps = {}): QuotaOf {
  const clock = deps.now ?? Date.now;
  const cache = new Map<string, { at: number; promise: Promise<QuotaSnapshot | null> }>();
  const fetchOne = async (harness: Harness, account: string): Promise<QuotaSnapshot> => {
    if (harness === "claude") {
      const registry = await readQuotaRegistry(
        deps.claudeRegistry ?? join(homedir(), ".config/paseo/claude-accounts.json"),
      ).catch(() => ({ accounts: [] as { id: string; configDir: string }[] }));
      const configDir =
        registry.accounts.find((entry: { id: string }) => entry.id === account)?.configDir ?? null;
      const provisioned = (await claudeAccountsState(home)).config.accounts.includes(account);
      return readClaudeQuota({
        account,
        configDir,
        token: provisioned
          ? () => (deps.claudeToken ?? ((id: string) => osCredentialStore(home).get(id)))(account)
          : undefined,
        executable: deps.executables?.claude ?? (await harnessExecutable(home, "claude")),
        run: deps.run,
        now: clock(),
      });
    }
    const source = await accountSourcePath(home, harness, account);
    if (!source?.path) throw unavailable("Codex");
    // An expired access token is refreshed by Codex itself first; a login that cannot be is unreadable here.
    if (
      (await (deps.codexFresh ?? ensureCodexFresh)({ home, account, now: clock() })).state === "needs-login"
    )
      throw unavailable("Codex");
    const read =
      deps.codexRateLimits ??
      (async (authSource: string) =>
        codexRateLimitsViaAppServer({
          authSource,
          executable: deps.executables?.codex ?? (await harnessExecutable(home, "codex")),
        }));
    return codexSnapshot(account, await read(source.path), new Date(clock()).toISOString());
  };
  return (harness, account, options) => {
    const key = `${harness}:${account}`;
    const hit = cache.get(key);
    if (hit && !options?.force && clock() - hit.at <= QUOTA_TTL_MS[harness]) return hit.promise;
    const promise = fetchOne(harness, account).catch(() => {
      cache.delete(key);
      return null;
    });
    cache.set(key, { at: clock(), promise });
    return promise;
  };
}
