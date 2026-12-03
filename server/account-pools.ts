import type { z } from "zod";
import {
  type AccountLimit,
  Binding,
  HARNESSES,
  type Harness,
  LEGACY_ACCOUNT,
  Pool,
  type PoolsState,
  type QuotaSnapshot,
  type Selection,
  type UsageCard,
} from "../shared/account-pools";
import { bindingName, eligibleIds, selectAccount } from "../shared/account-select";
import { harnessOf } from "../shared/operations";
import { bindingsEqual, editRegistry, readRegistry, sameScope } from "./account-registry.mjs";
import { removeClaudeAccount } from "./claude-accounts.mjs";
import { codexNeedsLogin, ensureCodexFresh } from "./codex-refresh";
import { createQuotaReader, type QuotaOf } from "./quota-readers";
import type { MemberRecord } from "./store";

export { accountSourcePath, addCodexAccount, readRegistry } from "./account-registry.mjs";

type RegistryState = Awaited<ReturnType<typeof readRegistry>>;
type Members = Pick<MemberRecord, "provider" | "limited">[];

/**
 * Recorded limits as per-ACCOUNT facts for every harness: a member that met a limit on account X holds X
 * until its reset, whether or not that member is archived. A limit without an attributed account is not
 * a fact about any account here (the legacy per-harness hold still covers it).
 */
export function limitsFromMembers(members: Members, now: number): AccountLimit[] {
  return members.flatMap((member) => {
    const harness = harnessOf(member.provider);
    const limited = member.limited;
    return harness &&
      (HARNESSES as readonly string[]).includes(harness) &&
      limited?.account &&
      limited.until > now
      ? [{ harness: harness as Harness, account: limited.account, until: limited.until }]
      : [];
  });
}

const without = ({ origin: _origin, ...binding }: Binding) => binding;

/** The registry as the contract states it, usage not yet attached. */
export async function readPools(home: string): Promise<Omit<PoolsState, "usage">> {
  const state = await readRegistry(home);
  return {
    revision: state.revision,
    accounts: state.accounts,
    pools: state.pools,
    bindings: state.bindings,
    defaulted: state.defaulted,
  };
}

/** One Usage card per account: its snapshot (null = unreadable, never "full") and any recorded limit. */
export async function usageCards(
  accounts: { harness: Harness; id: string; loggedIn: boolean }[],
  quotaOf: QuotaOf,
  limits: AccountLimit[],
  now: number,
  options: { force?: boolean; harness?: Harness; home?: string } = {},
): Promise<UsageCard[]> {
  const home = options.home ?? "";
  return Promise.all(
    accounts
      .filter((a) => !options.harness || a.harness === options.harness)
      .map(async (a) => {
        const snapshot = a.loggedIn ? await quotaOf(a.harness, a.id, { force: options.force }) : null;
        const until = limits
          .filter((l) => l.harness === a.harness && l.account === a.id && l.until > now)
          .reduce((latest, l) => Math.max(latest, l.until), 0);
        return {
          harness: a.harness,
          account: a.id,
          snapshot,
          limitedUntil: until || null,
          error: !a.loggedIn
            ? "Not logged in."
            : snapshot
              ? null
              : a.harness === "codex" && codexNeedsLogin(home, a.id)
                ? "Needs login: this account's token expired and could not be refreshed."
                : "Quota could not be read.",
        };
      }),
  );
}

export async function poolsState(
  home: string,
  options: { quotaOf: QuotaOf; limits: AccountLimit[]; now?: number; force?: boolean },
): Promise<PoolsState> {
  const state = await readPools(home);
  const usage = await usageCards(state.accounts, options.quotaOf, options.limits, options.now ?? Date.now(), {
    force: options.force,
    home,
  });
  return { ...state, usage };
}

/* ---------- writes (no policy here: the handler checks the Human's grant first) ---------- */

function validatePools(pools: Pool[], known: { harness: Harness; id: string }[]) {
  const seen = new Set<string>();
  for (const pool of pools) {
    const key = `${pool.harness}:${pool.id}`;
    if (seen.has(key)) throw new Error(`Pool ${pool.id} is listed twice for ${pool.harness}.`);
    seen.add(key);
    for (const id of pool.accounts)
      if (!known.some((a) => a.harness === pool.harness && a.id === id))
        throw new Error(`Pool ${pool.id} names ${pool.harness} account ${id}, which is not registered.`);
    if (new Set(pool.accounts).size !== pool.accounts.length)
      throw new Error(`Pool ${pool.id} lists an account twice.`);
    for (const target of pool.overflowTo)
      if (target === pool.id || !pools.some((p) => p.harness === pool.harness && p.id === target))
        throw new Error(`Pool ${pool.id} overflows to ${target}, which is not another ${pool.harness} pool.`);
  }
}

function validateBindings(bindings: Binding[], known: { harness: Harness; id: string }[]) {
  const keys: Binding[] = [];
  for (const binding of bindings) {
    if (keys.some((other) => sameScope(other, binding)))
      throw new Error(`${binding.harness} ${bindingName(binding.scope)} is bound twice.`);
    keys.push(binding);
    for (const id of binding.accounts)
      if (!known.some((a) => a.harness === binding.harness && a.id === id))
        throw new Error(
          `${bindingName(binding.scope)} is bound to ${binding.harness} account ${id}, which is not registered.`,
        );
    if (new Set(binding.accounts).size !== binding.accounts.length)
      throw new Error(`${bindingName(binding.scope)} lists an account twice.`);
  }
}

/**
 * Replace the pools and/or the bindings. A binding equal to the pin carried over from the old registries
 * is left there (so the old CLI keeps editing it); a carried-over pin missing from the list is stored as
 * an unbind. Refused on a stale revision or an unknown account/pool.
 */
export async function writePools(
  home: string,
  input: { revision: string; pools?: z.input<typeof Pool>[]; bindings?: z.input<typeof Binding>[] },
) {
  const pools = input.pools?.map((pool) => Pool.parse(pool));
  const bindings = input.bindings?.map((binding) => Binding.parse(binding));
  return editRegistry(home, input.revision, (state: RegistryState) => {
    const known = state.accounts.map((a) => ({ harness: a.harness, id: a.id }));
    const file = { ...state.file };
    if (pools) {
      validatePools(pools, known);
      file.pools = pools;
      file.configured = [...HARNESSES];
    }
    if (bindings) {
      validateBindings(bindings, known);
      const carried = state.legacyBindings as Binding[];
      const own = bindings
        .filter((b) => !carried.some((pin) => bindingsEqual(pin, b)))
        // An unbind with nothing carried over to cancel is nothing.
        .filter((b) => b.accounts.length || carried.some((pin) => sameScope(pin, b)))
        .map(without);
      const cancelled = carried
        .filter((pin) => !bindings.some((b) => sameScope(pin, b)))
        .map((pin) => ({ scope: pin.scope, harness: pin.harness, accounts: [], spill: false }));
      file.bindings = [...own, ...cancelled];
    }
    return file;
  });
}

export async function renameAccount(
  home: string,
  input: { harness: Harness; id: string; label: string; revision: string },
) {
  return editRegistry(home, input.revision, (state: RegistryState) => {
    if (!state.accounts.some((a) => a.harness === input.harness && a.id === input.id))
      throw new Error(`${input.harness} account ${input.id} is not registered.`);
    return { ...state.file, labels: { ...state.file.labels, [`${input.harness}:${input.id}`]: input.label } };
  });
}

/**
 * Remove an account: refused while any binding or pin names it, dropped from every pool it was in. The
 * login's own files are not deleted here (Claude's stored credential is: that is its whole existence).
 * `remove` deletes Claude's stored credential; injectable for tests.
 */
export async function removeAccount(
  home: string,
  input: { harness: Harness; id: string; revision: string },
  remove?: Parameters<typeof removeClaudeAccount>[2],
) {
  const { harness, id } = input;
  if (id === LEGACY_ACCOUNT) throw new Error("The host login cannot be removed.");
  return editRegistry(home, input.revision, async (state: RegistryState) => {
    if (!state.accounts.some((a) => a.harness === harness && a.id === id))
      throw new Error(`${harness} account ${id} is not registered.`);
    const holders = state.bindings.filter((b) => b.harness === harness && b.accounts.includes(id));
    if (holders.length)
      throw new Error(
        `${harness} account ${id} is bound by ${holders.map((b) => bindingName(b.scope)).join(", ")}; change that binding first.`,
      );
    const file = { ...state.file };
    if (harness === "claude") await removeClaudeAccount(home, id, remove);
    else {
      const { [id]: _gone, ...codex } = file.codex;
      file.codex = codex;
    }
    const { [`${harness}:${id}`]: _label, ...labels } = file.labels;
    file.labels = labels;
    file.pools = file.pools.map((pool: Pool) =>
      pool.harness === harness ? { ...pool, accounts: pool.accounts.filter((a) => a !== id) } : pool,
    );
    return file;
  });
}

/* ---------- selection ---------- */

type SelectionInput = {
  home: string;
  harness: Harness;
  model?: string;
  roomId?: string;
  role?: typeof import("../shared/account-pools").AGENT_ROLES[number];
  pinnedAccount?: string;
  current?: string;
  now?: number;
};

/** The accounts a session MAY use (pin / binding / pool / overflow), in order, before any quota or login. */
export async function eligibleAccounts(input: Omit<SelectionInput, "current" | "now">): Promise<string[]> {
  const state = await readRegistry(input.home);
  return eligibleIds({ config: state, ...input });
}

/**
 * Which account a session of `harness` opens under right now. Reads the registry, the recorded limits and
 * each eligible account's quota (cached, 0 tokens), then applies the pure selector. A refusal that rests on
 * a cached quota reading is checked once more with a fresh read first: windows are rolling and may have
 * recovered. `quotaOf` and `now` are test seams.
 */
export async function chooseAccount(
  input: SelectionInput & {
    store: { members(): Members };
    quotaOf?: QuotaOf;
    /** Test seam: refreshes a pooled Codex account's expired token before it is considered. */
    codexFresh?: typeof ensureCodexFresh;
  },
): Promise<Selection> {
  const now = input.now ?? Date.now();
  const state = await readRegistry(input.home);
  const quotaOf = input.quotaOf ?? createQuotaReader(input.home);
  // A Codex account whose token is expired is refreshed by Codex itself before it is chosen or opened on;
  // one that cannot be refreshed counts as not logged in. Nothing falls back to another account's tokens.
  const stale = new Set<string>();
  if (input.harness === "codex")
    await Promise.all(
      eligibleIds({ config: state, ...input }).map(async (id) => {
        const fresh = await (input.codexFresh ?? ensureCodexFresh)({ home: input.home, account: id });
        if (fresh.state === "needs-login") stale.add(id);
      }),
    );
  const config = {
    accounts: state.accounts.map((a) =>
      a.harness === "codex" && stale.has(a.id) ? { ...a, loggedIn: false } : a,
    ),
    pools: state.pools,
    bindings: state.bindings,
  };
  const limits = limitsFromMembers(input.store.members(), now);
  const ids = eligibleIds({ config, ...input }).filter((id) =>
    config.accounts.some((a) => a.harness === input.harness && a.id === id && a.loggedIn),
  );
  const read = async (force: boolean, only = ids) => {
    const quotas: Record<string, QuotaSnapshot | null> = {};
    await Promise.all(
      only.map(async (id) => {
        quotas[id] = await quotaOf(input.harness, id, { force }).catch(() => null);
      }),
    );
    return quotas;
  };
  let quotas = await read(false);
  const run = () => selectAccount({ config, ...input, limits, quotas, now });
  let selection = run();
  if (selection.account === null && selection.refusal.code === "spent") {
    const spent = selection.ranked.filter((r) => r.state === "spent").map((r) => r.account);
    if (spent.length) {
      quotas = { ...quotas, ...(await read(true, spent)) };
      selection = run();
    }
  }
  return selection;
}
