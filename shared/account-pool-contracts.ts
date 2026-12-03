import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { AccountId, Binding, Harness, Pool, PoolsState, UsageCard } from "./account-pools";

/** `grant` is the Human's one-time passphrase grant, checked by the handler (index.server.ts), never by the registry.
 * Login is NOT here: the UI login flow is Human-only and lives apart from anything an agent can reach. */

export const poolsRead = defineRpc({
  name: "pools.read",
  input: z.object({}),
  output: PoolsState,
});

/**
 * Replaces the pools and/or the bindings with the lists given (omit a key to leave it). A binding that
 * equals the pin carried over from the old registries is not stored; a carried-over pin missing from the
 * list is stored as an explicit unbind. Refused when `revision` is stale, a pool/binding names an
 * unregistered account or pool, or overflow crosses harnesses.
 */
export const poolsWrite = defineRpc({
  name: "pools.write",
  input: z.object({
    revision: z.string(),
    grant: z.string().optional(),
    pools: z.array(Pool).optional(),
    bindings: z.array(Binding).optional(),
  }),
  output: PoolsState,
});

/** Usage cards for the Settings page. `force` bypasses the 60s/5min cache (still 0 tokens). */
export const poolsUsage = defineRpc({
  name: "pools.usage",
  input: z.object({ harness: Harness.optional(), force: z.boolean().optional() }),
  output: z.array(UsageCard),
});

/** Refused while a binding names the account; it is dropped from every pool it was in. `legacy` cannot be removed. */
export const accountsRemove = defineRpc({
  name: "accounts.remove",
  input: z.object({ harness: Harness, id: AccountId, revision: z.string(), grant: z.string().optional() }),
  output: PoolsState,
});

export const accountsRename = defineRpc({
  name: "accounts.rename",
  input: z.object({
    harness: Harness,
    id: AccountId,
    label: z.string().min(1).max(80),
    revision: z.string(),
    grant: z.string().optional(),
  }),
  output: PoolsState,
});
