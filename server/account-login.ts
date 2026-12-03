import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat, mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import type { LoginState, LoginStatus } from "../shared/account-gate-contracts";
import type { Harness } from "../shared/account-pools";
import { assertNoLinks } from "./profile-integrity.mjs";

/**
 * Signs an account in by running the harness's OWN login program on this host, in the account's own home.
 * The Human opens the URL and (for claude) pastes the code the page shows. What crosses the RPC boundary
 * is the state, the URL and a device display code; the pasted code goes to the program's stdin; a credential
 * (a file in the account home, or claude's printed token) is stored by this process and never returned,
 * logged, put in argv/env or kept after the session.
 */

export const LOGIN_TTL_MS = 15 * 60_000;
const OUTPUT_LIMIT = 256 * 1024;
const MAX_SESSIONS = 4;

/** Sign-in hosts the Human is sent to; anything else the program prints is not shown. */
const URL_HOSTS: Record<Harness, string[]> = {
  codex: ["auth.openai.com"],
  claude: ["claude.com", "claude.ai", "platform.claude.com"],
};

export class LoginError extends Error {}

export type LoginRegistry = {
  /** `authPath` is the account home's auth.json (owner-only); only the path is recorded. Idempotent. */
  codex(id: string, authPath: string, label?: string): Promise<void>;
  /** Stores the setup-token in the OS credential store under the account id. The token is never kept by the caller. */
  claude(id: string, token: string, label?: string): Promise<void>;
};

export type LoginDeps = {
  /** Alliance home. */
  home: string;
  /** The pty helper (`scripts/pty-run.py` of the running Alliance source); claude's setup-token needs a terminal. */
  ptyHelper: string;
  /** The harness executable on this host. */
  executable(harness: Harness): Promise<string>;
  registry: LoginRegistry;
  /** Where an already registered account's login lives (codex CODEX_HOME), so signing in again refreshes it in place. */
  locate?(harness: Harness, id: string): Promise<string | null>;
  /** Environment to take PATH, locale and proxies from. */
  ambient?: NodeJS.ProcessEnv;
  now?: () => number;
  ttlMs?: number;
  /** Fixed sentences only (no harness output): "login.start codex acc2", "login.failed …". */
  log?: (line: string) => void;
  /** Tests inject fake login programs by replacing how the command is started. */
  spawnProcess?: typeof spawn;
};

type Session = {
  id: string;
  harness: Harness;
  account: string;
  label?: string;
  state: LoginState;
  url: string | null;
  userCode: string | null;
  error: string | null;
  expiresAt: number;
  child?: ChildProcess;
  output: string;
  timer?: NodeJS.Timeout;
  cleanup: string[];
  /** The account home the login runs in (CODEX_HOME). */
  homeDir?: string;
  /** Whether we created the account home in this session and must not leave an empty login behind. */
  settled: boolean;
};

const ESC = String.fromCharCode(27);
const BEL = String.fromCharCode(7);
const OSC8 = new RegExp(`${ESC}\\]8;[^;]*;([^${BEL}${ESC}]*)(?:${BEL}|${ESC}\\\\)`, "g");
const OSC = new RegExp(`${ESC}\\][^${BEL}${ESC}]*(?:${BEL}|${ESC}\\\\)`, "g");
const CSI = new RegExp(`${ESC}\\[[0-9;?<>=]*[ -/]*[@-~]`, "g");
const OTHER_ESC = new RegExp(`${ESC}[()#][A-Za-z0-9]|${ESC}[=>78Mc]`, "g");
// biome-ignore lint/suspicious/noControlCharactersInRegex: terminal control bytes are what is being removed
const CONTROL = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;
export const plainText = (raw: string) =>
  raw.replace(OSC, "").replace(CSI, "").replace(OTHER_ESC, "").replace(/\r\n?/g, "\n").replace(CONTROL, "");

/** The first sign-in link the program printed that points at its own provider, https only. */
export function loginUrl(harness: Harness, raw: string): string | null {
  const candidates = [
    ...[...raw.matchAll(OSC8)].map((match) => match[1]).filter(Boolean),
    ...(plainText(raw).match(/https:\/\/[^\s"'<>]+/g) ?? []),
  ];
  for (const candidate of candidates) {
    try {
      const url = new URL(candidate);
      if (url.protocol === "https:" && !url.username && URL_HOSTS[harness].includes(url.hostname))
        return url.toString();
    } catch {
      /* not a URL */
    }
  }
  return null;
}
/** The device-flow display code (`ABCD-EFGHI`) printed after the URL; not a credential. */
export function deviceCode(raw: string): string | null {
  const text = plainText(raw);
  const after = /one-time code[^\n]*\n?\s*([A-Z0-9]{4,8}-[A-Z0-9]{4,8})/i.exec(text);
  return after ? after[1] : null;
}
/** claude's printed 1-year token. Only ever handed to the credential store. */
export function printedToken(raw: string): string | null {
  return /sk-ant-oat\d+-[A-Za-z0-9_-]{20,}/.exec(plainText(raw))?.[0] ?? null;
}

const FIXED: Record<Harness, string> = {
  codex: "Codex exited without leaving an owner-only auth.json in the account home. Nothing was registered.",
  claude: "Claude finished but printed no token that could be stored. Nothing was stored.",
};

export const codexAccountHome = (home: string, id: string) => join(home, "codex-accounts", id, "home");

export class AccountLogins {
  private sessions = new Map<string, Session>();
  private now: () => number;
  constructor(private deps: LoginDeps) {
    this.now = deps.now ?? Date.now;
  }
  private log(line: string) {
    this.deps.log?.(line);
  }

  private view(session: Session): LoginStatus {
    return {
      sessionId: session.id,
      harness: session.harness,
      id: session.account,
      state: session.state,
      url: session.url,
      userCode: session.userCode,
      expiresAt: session.expiresAt,
      error: session.error,
    };
  }
  private get(sessionId: string) {
    const session = this.sessions.get(sessionId);
    if (!session) throw new LoginError("Unknown or expired login session.");
    return session;
  }
  private active(session: Session) {
    return ["starting", "awaiting-code", "awaiting-device", "finishing"].includes(session.state);
  }

  async start(harness: Harness, account: string, label?: string): Promise<LoginStatus> {
    for (const session of this.sessions.values())
      if (this.active(session) && session.harness === harness && session.account === account)
        throw new LoginError(`A ${harness} login for ${account} is already in progress.`);
    if ([...this.sessions.values()].filter((session) => this.active(session)).length >= MAX_SESSIONS)
      throw new LoginError("Too many logins in progress. Finish or cancel one first.");
    const session: Session = {
      id: randomUUID(),
      harness,
      account,
      label,
      state: "starting",
      url: null,
      userCode: null,
      error: null,
      expiresAt: this.now() + (this.deps.ttlMs ?? LOGIN_TTL_MS),
      output: "",
      cleanup: [],
      settled: false,
    };
    this.sessions.set(session.id, session);
    try {
      const plan = await this.plan(session);
      const run = this.deps.spawnProcess ?? spawn;
      const child = run(plan.file, plan.args, {
        env: plan.env,
        cwd: plan.cwd,
        stdio: ["pipe", "pipe", "pipe"],
        detached: true,
      });
      session.child = child;
      const take = (chunk: Buffer) => {
        if (session.settled) return;
        session.output = (session.output + chunk.toString("utf8")).slice(-OUTPUT_LIMIT);
        this.progress(session);
      };
      child.stdout?.on("data", take);
      child.stderr?.on("data", take);
      child.stdin?.on("error", () => undefined);
      child.once("error", () => this.fail(session, `Could not start ${harness} on this host.`));
      child.once("exit", (code) => void this.exited(session, code));
      session.timer = setTimeout(() => this.expire(session), session.expiresAt - this.now());
      session.timer.unref?.();
      this.log(`login.start ${harness} ${account}`);
    } catch (error) {
      this.fail(
        session,
        error instanceof LoginError ? error.message : `Could not start ${harness} on this host.`,
      );
    }
    return this.view(session);
  }

  status(sessionId: string) {
    const session = this.get(sessionId);
    if (this.active(session) && this.now() >= session.expiresAt) this.expire(session);
    return this.view(session);
  }

  /** The pasted code goes to the login program's stdin, one line, and is not kept. */
  submit(sessionId: string, code: string) {
    const session = this.get(sessionId);
    if (session.state !== "awaiting-code") throw new LoginError("This login is not waiting for a code.");
    const line = code.trim();
    // biome-ignore lint/suspicious/noControlCharactersInRegex: reject terminal control input
    if (!line || /[\x00-\x1f\x7f]/.test(line))
      throw new LoginError("The code must be a single line of text.");
    session.state = "finishing";
    const child = session.child;
    if (session.harness === "claude") {
      // Pasted into a terminal UI: the text, then Enter.
      child?.stdin?.write(line);
      setTimeout(() => child?.stdin?.write("\r"), 150).unref?.();
    } else child?.stdin?.write(`${line}\n`);
    this.log(`login.code ${session.harness} ${session.account}`);
    return this.view(session);
  }

  cancel(sessionId: string) {
    const session = this.get(sessionId);
    if (this.active(session)) this.end(session, "cancelled", null);
    return this.view(session);
  }

  /** Plugin stop: no login process outlives the daemon's plugin. */
  async close() {
    for (const session of this.sessions.values())
      if (this.active(session)) this.end(session, "cancelled", null);
  }

  /* ---------- internals ---------- */

  private async plan(session: Session) {
    const { harness, account } = session;
    const ambient = this.deps.ambient ?? process.env;
    const executable = await this.deps.executable(harness);
    const base: Record<string, string> = {};
    for (const [key, value] of Object.entries(ambient))
      if (
        value !== undefined &&
        /^(PATH|LANG|LC_.*|TZ|TERM|COLORTERM|TMPDIR|USER|LOGNAME|SSL_CERT_FILE|SSL_CERT_DIR|HTTPS?_PROXY|NO_PROXY|SSH_CLIENT|SSH_CONNECTION|SSH_TTY)$/i.test(
          key,
        )
      )
        base[key] = value;
    // Opening a browser on the host would be wrong (it may be headless; the Human's browser is elsewhere).
    const noBrowser = existsSync("/usr/bin/true") ? "/usr/bin/true" : "/bin/true";
    const homeEnv = (osHome: string) => ({
      HOME: osHome,
      XDG_CONFIG_HOME: join(osHome, ".config"),
      XDG_DATA_HOME: join(osHome, ".local/share"),
      XDG_CACHE_HOME: join(osHome, ".cache"),
      BROWSER: noBrowser,
    });
    if (harness === "codex") {
      const codexHome =
        (await this.deps.locate?.("codex", account)) ?? codexAccountHome(this.deps.home, account);
      session.homeDir = codexHome;
      await ensureHome(codexHome);
      return {
        file: executable,
        // File store: a keyring entry would not live in the account home (and could collide between accounts).
        args: ["login", "--device-auth", "-c", 'cli_auth_credentials_store="file"'],
        env: { ...base, ...homeEnv(codexHome), CODEX_HOME: codexHome },
        cwd: codexHome,
      };
    }
    // claude: a throwaway home, because setup-token only prints the token; nothing of the login must remain.
    await ensureHome(join(this.deps.home, "claude-login"));
    const scratch = await mkdtemp(join(this.deps.home, "claude-login", "s-"));
    session.cleanup.push(scratch);
    return {
      file: "python3",
      args: ["-I", this.deps.ptyHelper, executable, "setup-token"],
      env: { ...base, ...homeEnv(scratch), CLAUDE_CONFIG_DIR: join(scratch, ".claude") },
      cwd: scratch,
    };
  }

  private progress(session: Session) {
    if (!["starting", "awaiting-code", "awaiting-device"].includes(session.state)) return;
    const url = session.url ?? loginUrl(session.harness, session.output);
    if (!url) return;
    session.url = url;
    if (session.harness === "codex") {
      const code = session.userCode ?? deviceCode(session.output);
      if (code) {
        session.userCode = code;
        session.state = "awaiting-device";
      }
    } else if (session.state === "starting") session.state = "awaiting-code";
  }

  private async exited(session: Session, code: number | null) {
    if (session.timer) clearTimeout(session.timer);
    if (session.settled || !this.active(session)) return this.release(session);
    if (code !== 0 && code !== null)
      return this.fail(session, "The sign-in program stopped before the sign-in completed.");
    session.state = "finishing";
    try {
      await this.finish(session);
      session.settled = true;
      session.state = "done";
      this.log(`login.done ${session.harness} ${session.account}`);
    } catch (error) {
      this.fail(session, error instanceof LoginError ? error.message : FIXED[session.harness]);
      return;
    }
    this.release(session);
  }

  private async finish(session: Session) {
    const { harness, account, label } = session;
    if (harness === "codex") {
      const auth = join(session.homeDir ?? codexAccountHome(this.deps.home, account), "auth.json");
      await ownerOnly(auth, FIXED.codex);
      await this.deps.registry.codex(account, auth, label);
    } else {
      const token = printedToken(session.output);
      if (!token) throw new LoginError(FIXED.claude);
      await this.deps.registry.claude(account, token, label);
    }
  }

  private fail(session: Session, error: string) {
    this.end(session, "failed", error);
    this.log(`login.failed ${session.harness} ${session.account}`);
  }
  private expire(session: Session) {
    if (!this.active(session)) return;
    this.end(session, "expired", "The sign-in was not completed in time.");
    this.log(`login.expired ${session.harness} ${session.account}`);
  }
  private end(session: Session, state: LoginState, error: string | null) {
    session.state = state;
    session.error = error;
    session.settled = true;
    this.kill(session.child);
    this.release(session);
  }
  private kill(child: ChildProcess | undefined) {
    if (!child?.pid || child.exitCode !== null) return;
    try {
      process.kill(-child.pid, "SIGTERM");
    } catch {
      child.kill("SIGTERM");
    }
    setTimeout(() => {
      try {
        if (child.pid && child.exitCode === null) process.kill(-child.pid, "SIGKILL");
      } catch {
        /* gone */
      }
    }, 2000).unref?.();
  }
  /** Drops what the program printed (it may hold a token) and the scratch home. */
  private release(session: Session) {
    session.output = "";
    if (session.timer) clearTimeout(session.timer);
    for (const path of session.cleanup.splice(0)) void rm(path, { recursive: true, force: true });
    if (this.sessions.size > 64)
      for (const [key, value] of this.sessions) if (!this.active(value)) this.sessions.delete(key);
  }
}

async function ensureHome(path: string) {
  await assertNoLinks(path);
  await mkdir(path, { recursive: true, mode: 0o700 });
}
async function ownerOnly(path: string, message: string) {
  try {
    await assertNoLinks(path);
    const info = await lstat(path);
    if (info.isFile() && !(info.mode & 0o077) && info.size > 0) return;
  } catch {
    /* fall through */
  }
  throw new LoginError(message);
}
