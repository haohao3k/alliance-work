import type { Binding, BindingScope, Harness, Pool, PoolsConfig, UsageCard } from "./account-pools";
import { bindingFor, bindingName, modelMatches, poolFor } from "./account-select";

/**
 * Edits of the pools and bindings as the Settings page makes them, and the one-line account rule shown
 * next to a room or an agent. Pure: the page keeps a draft, sends it whole through `pools.write`.
 */

export const sameScope = (a: BindingScope, b: BindingScope) =>
  a.kind === b.kind &&
  (a.kind !== "room" || a.id === (b as { id: string }).id) &&
  (a.kind !== "role" || a.role === (b as { role: string }).role);

export function newPool(harness: Harness, pools: Pool[]): Pool {
  let n = pools.filter((p) => p.harness === harness).length + 1;
  while (pools.some((p) => p.harness === harness && p.id === `pool-${n}`)) n++;
  return { harness, id: `pool-${n}`, label: `Pool ${n}`, models: ["*"], accounts: [], overflowTo: [] };
}

export const replacePool = (pools: Pool[], harness: Harness, id: string, change: (pool: Pool) => Pool) =>
  pools.map((pool) => (pool.harness === harness && pool.id === id ? change(pool) : pool));

/** Removing a pool also removes it as an overflow target, so no pool is left pointing at nothing. */
export const removePool = (pools: Pool[], harness: Harness, id: string) =>
  pools
    .filter((pool) => !(pool.harness === harness && pool.id === id))
    .map((pool) =>
      pool.harness === harness
        ? { ...pool, overflowTo: pool.overflowTo.filter((target) => target !== id) }
        : pool,
    );

export function moveItem<T>(list: T[], index: number, direction: -1 | 1) {
  const to = index + direction;
  if (to < 0 || to >= list.length) return list;
  const next = [...list];
  [next[index], next[to]] = [next[to], next[index]];
  return next;
}

export const toggleItem = (list: string[], item: string) =>
  list.includes(item) ? list.filter((entry) => entry !== item) : [...list, item];

/** Patterns as typed: trimmed, deduplicated, never empty (a pool with none would serve nothing). */
export function cleanPatterns(patterns: string[]) {
  const seen = [...new Set(patterns.map((pattern) => pattern.trim()).filter(Boolean))];
  return seen.length ? seen : ["*"];
}

/** Models of the live catalog this pool's patterns serve, and those another pool serves instead. */
export function coverage(pools: Pool[], harness: Harness, pool: Pool, catalog: string[]) {
  const served = catalog.filter((model) => poolFor(pools, harness, model)?.id === pool.id);
  const unserved = catalog.filter((model) => !poolFor(pools, harness, model));
  return { served, unserved };
}
export const patternMatchesAnyModel = (pattern: string, catalog: string[]) =>
  catalog.some((model) => modelMatches(pattern, model));

/**
 * Set the accounts of one scope's binding. A new binding spills NEVER; an existing binding keeps its spill
 * choice. No accounts means "no binding": it is dropped, or, for a pin carried over from the old registries,
 * kept as an explicit empty one (core stores that as the unbind).
 */
export function setBinding(
  bindings: Binding[],
  harness: Harness,
  scope: BindingScope,
  accounts: string[],
  spill?: boolean,
): Binding[] {
  const existing = bindings.find((b) => b.harness === harness && sameScope(b.scope, scope));
  const next: Binding = {
    scope,
    harness,
    accounts,
    spill: spill ?? existing?.spill ?? false,
    ...(existing?.origin ? { origin: existing.origin } : {}),
  };
  if (!existing) return accounts.length ? [...bindings, next] : bindings;
  if (!accounts.length && existing.origin !== "legacy-pin") return bindings.filter((b) => b !== existing);
  return bindings.map((b) => (b === existing ? next : b));
}

/** The bindings that name an account (they block its removal), named by `name`. */
export const bindingsHolding = (
  bindings: Binding[],
  harness: Harness,
  account: string,
  name: (scope: BindingScope) => string = bindingName,
) => bindings.filter((b) => b.harness === harness && b.accounts.includes(account)).map((b) => name(b.scope));

export const withoutOrigin = ({ origin: _origin, ...binding }: Binding): Binding => binding;

const labelOf = (config: PoolsConfig, harness: Harness, id: string) =>
  config.accounts.find((a) => a.harness === harness && a.id === id)?.label ?? id;

/**
 * What decides the account of a session of `harness` in `roomId` as `role` (using `model` when known),
 * in words: "bound to 5x only (room)", "bound to acc1, acc2 (role peer), spill to pool ultra", "pool ultra",
 * "host login". Matches shared/account-select.ts precedence: room, role, host, then the model's pool.
 */
export function accountRule(
  config: PoolsConfig,
  harness: Harness,
  where: { roomId?: string; role?: string; model?: string },
  /** Names a room in the text (its title); default is the room id. */
  roomName: (roomId: string) => string = (id) => id,
): string {
  const binding = bindingFor(config, harness, where.roomId, where.role);
  const pool = poolFor(config.pools, harness, where.model);
  if (binding) {
    const names = binding.accounts.map((id) => labelOf(config, harness, id)).join(", ");
    const scope =
      binding.scope.kind === "host"
        ? "host default"
        : binding.scope.kind === "room"
          ? `room ${roomName(binding.scope.id)}`
          : bindingName(binding.scope);
    const spill = binding.spill
      ? `; spills to ${pool ? `pool ${pool.label || pool.id}` : "the model pool"} when spent`
      : " only; refuses when spent";
    return `bound to ${names} (${scope})${spill}`;
  }
  if (pool) {
    const overflow = pool.overflowTo.length
      ? `; overflows to ${pool.overflowTo.join(", ")}`
      : "; refuses when spent";
    return `pool ${pool.label || pool.id}${overflow}`;
  }
  return "host login";
}

/* ---------- Usage card ---------- */

const windowName = (w: { kind: string; label?: string; windowMinutes: number | null }) =>
  w.kind === "5h"
    ? "5-hour"
    : w.kind === "weekly"
      ? "Weekly"
      : (w.label ?? (w.windowMinutes ? `${Math.round(w.windowMinutes / 60)}h` : "Window"));

/**
 * The lines of an account's Usage card: used percentage per window with its reset, the plan, a recorded
 * limit. A card with no snapshot says the usage is unknown, never that the account is empty or full.
 */
export function usageLines(
  card: { snapshot: UsageCard["snapshot"]; limitedUntil: number | null; error: string | null },
  format: (value: number | string | null) => string,
): { text: string; level: "ok" | "warn" | "bad" | "muted" }[] {
  const lines: { text: string; level: "ok" | "warn" | "bad" | "muted" }[] = [];
  if (card.limitedUntil) lines.push({ text: `Limited until ${format(card.limitedUntil)}`, level: "bad" });
  if (!card.snapshot) {
    lines.push({ text: `Usage unknown${card.error ? ` · ${card.error}` : ""}`, level: "muted" });
    return lines;
  }
  const multiple = card.snapshot.groups.length > 1;
  for (const group of card.snapshot.groups) {
    if (!group.windows.length)
      lines.push({ text: `${group.label ?? group.id}: no usage window reported`, level: "muted" });
    for (const w of group.windows) {
      const used = Math.round(w.usedPct);
      lines.push({
        text: `${multiple ? `${group.label ?? group.id} · ` : ""}${windowName(w)}: ${used}% used · resets ${w.resetsAt ? format(w.resetsAt) : "unknown"}`,
        level: used >= 99 ? "bad" : used >= 85 ? "warn" : "ok",
      });
    }
  }
  lines.push({ text: `Read ${format(card.snapshot.fetchedAt)}`, level: "muted" });
  return lines;
}
