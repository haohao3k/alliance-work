import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  gateLock,
  gateStatus,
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
import type { AccountLimit } from "../shared/account-pools";
import { AccountGate } from "./account-gate";
import { AccountLogins } from "./account-login";
import {
  accountSourcePath,
  addCodexAccount,
  readPools,
  removeAccount,
  renameAccount,
  usageCards,
  writePools,
} from "./account-pools";
import { importClaudeAccount } from "./claude-accounts.mjs";
import { createQuotaReader, harnessExecutable, type QuotaOf } from "./quota-readers";

export type AdminDeps = {
  home(): Promise<string>;
  /** Recorded per-account limits (from the members' `limited`), for the Usage cards. */
  limits(): Promise<AccountLimit[]>;
  /** Overridable for tests; default reads quotas with the harness's own 0-token commands. */
  quotaReader?: (home: string) => QuotaOf;
  log?: (line: string) => void;
};

/**
 * Account administration RPCs. Reading the pools and usage is open (no secrets). Everything that changes
 * accounts, pools or bindings, or signs an account in, needs the Human's grant: the plugin RPC transport
 * cannot tell the Paseo UI from an agent's shell, so the check is on what only the Human holds.
 */
export function registerAccountAdmin(server: PluginServerContext, deps: AdminDeps) {
  type Services = { home: string; gate: AccountGate; logins: AccountLogins; quotaOf: QuotaOf };
  let services: Promise<Services> | undefined;
  const get = () =>
    (services ??= (async () => {
      const home = await deps.home();
      return {
        home,
        gate: new AccountGate(home),
        quotaOf: (deps.quotaReader ?? createQuotaReader)(home),
        logins: new AccountLogins({
          home,
          // The running source: profiles.json records the root the plugin was installed from.
          ptyHelper: join(
            JSON.parse(await readFile(join(home, "profiles.json"), "utf8")).root,
            "scripts/pty-run.py",
          ),
          executable: (harness) => harnessExecutable(home, harness),
          registry: {
            codex: async (id, authPath, label) => void (await addCodexAccount(home, id, authPath, label)),
            claude: async (id, token) => void (await importClaudeAccount(home, id, token)),
          },
          locate: async (harness, id) => {
            const source = await accountSourcePath(home, harness, id).catch(() => null);
            if (source?.kind === "codex-auth-source" && source.path) return dirname(source.path);
            return null;
          },
          log: (line) => deps.log?.(line),
        }),
      } satisfies Services;
    })().catch((error) => {
      services = undefined;
      throw error;
    }));
  const guarded = async (grant: string | undefined) => {
    const s = await get();
    await s.gate.require(grant);
    return s;
  };

  server.handle(gateStatus, async () => (await get()).gate.status());
  server.handle(gateUnlock, async ({ passphrase }) => (await get()).gate.unlock(passphrase));
  server.handle(gateLock, async ({ grant }) => {
    (await get()).gate.lock(grant);
    return {};
  });

  // The registry without usage: reading quota runs the harness's own commands, so it is a separate, explicit call.
  server.handle(poolsRead, async () => {
    const { home } = await get();
    return { ...(await readPools(home)), usage: [] };
  });
  server.handle(poolsUsage, async ({ harness, force }) => {
    const { home, quotaOf } = await get();
    const state = await readPools(home);
    return usageCards(state.accounts, quotaOf, await deps.limits(), Date.now(), { force, harness, home });
  });
  const withUsage = async (state: Awaited<ReturnType<typeof readPools>>) => ({ ...state, usage: [] });
  server.handle(poolsWrite, async ({ grant, ...input }) => {
    const { home } = await guarded(grant);
    await writePools(home, input);
    return withUsage(await readPools(home));
  });
  server.handle(accountsRemove, async ({ grant, ...input }) => {
    const { home } = await guarded(grant);
    await removeAccount(home, input);
    return withUsage(await readPools(home));
  });
  server.handle(accountsRename, async ({ grant, ...input }) => {
    const { home } = await guarded(grant);
    await renameAccount(home, input);
    return withUsage(await readPools(home));
  });

  server.handle(loginStart, async ({ grant, harness, id, label }) =>
    (await guarded(grant)).logins.start(harness, id, label),
  );
  server.handle(loginStatus, async ({ grant, sessionId }) => (await guarded(grant)).logins.status(sessionId));
  server.handle(loginSubmit, async ({ grant, sessionId, code }) =>
    (await guarded(grant)).logins.submit(sessionId, code),
  );
  server.handle(loginCancel, async ({ grant, sessionId }) => (await guarded(grant)).logins.cancel(sessionId));

  return {
    /** For the older selection RPCs (a pin is a binding): same grant, same refusal. */
    requireGrant: async (grant: string | undefined) => void (await guarded(grant)),
    close: async () => {
      if (services) await (await services.catch(() => undefined))?.logins.close();
    },
  };
}
