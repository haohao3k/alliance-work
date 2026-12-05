import {
  type AccountLimit,
  type Binding,
  EXHAUSTED_PCT_LEFT,
  type Harness,
  LEGACY_ACCOUNT,
  type Pool,
  type PoolsConfig,
  QUOTA_TTL_MS,
  type QuotaGroup,
  type QuotaSnapshot,
  type RankedAccount,
  type SelectInput,
  type Selection,
  type SelectionVia,
} from "./account-pools";

/** Spent without a known reset: retry no sooner than this. */
export const UNKNOWN_RESET_MS = 30 * 60_000;
const EFFORT_SUFFIX = /-(low|medium|high|xhigh|max|ultra)$/;

const globToRegExp = (pattern: string) =>
  new RegExp(
    `^${pattern
      .toLowerCase()
      .replace(/[.+?^${}()|[\]\\]/g, "\\$&")
      .replaceAll("*", ".*")}$`,
  );

/** Whether `model` (with or without its effort suffix) matches a `*` glob, case-insensitively. */
export function modelMatches(pattern: string, model: string) {
  const regex = globToRegExp(pattern);
  const lower = model.toLowerCase();
  return regex.test(lower) || regex.test(lower.replace(EFFORT_SUFFIX, ""));
}

/** Most literal characters of a matching pattern; -1 when none matches. */
function specificity(pool: Pool, model: string | undefined) {
  if (model === undefined) return pool.models.includes("*") ? 0 : -1;
  let best = -1;
  for (const pattern of pool.models)
    if (modelMatches(pattern, model)) best = Math.max(best, pattern.replaceAll("*", "").length);
  return best;
}

/** The pool serving a model: most specific matching pattern, then list order. Without a model, the first pool. */
export function poolFor(pools: Pool[], harness: Harness, model: string | undefined) {
  const mine = pools.filter((pool) => pool.harness === harness);
  if (model === undefined) return mine[0] ?? null;
  let best: Pool | null = null;
  let bestScore = -1;
  for (const pool of mine) {
    const score = specificity(pool, model);
    if (score > bestScore) {
      best = pool;
      bestScore = score;
    }
  }
  return best;
}

/** The quota group of a model: a listed family or glob, else the fallback group, else the only group. */
export function groupFor(snapshot: QuotaSnapshot, model: string | undefined): QuotaGroup | null {
  if (model) {
    const words = (text: string) =>
      text
        .toLowerCase()
        .replace(/[-._\s]+/g, " ")
        .trim();
    const family = words(model.replace(EFFORT_SUFFIX, ""));
    const hit = snapshot.groups.find((group) =>
      group.models.some(
        (entry) =>
          modelMatches(entry, model) ||
          (!entry.includes("*") && family.length > 0 && words(entry).includes(family)),
      ),
    );
    if (hit) return hit;
  }
  return (
    snapshot.groups.find((group) => group.fallback) ??
    (snapshot.groups.length === 1 ? snapshot.groups[0] : null)
  );
}

/**
 * Remaining quota of one account for one model. A window that already reset since the read is
 * ignored (rolling windows: its usage is gone); no applicable window = unknown, never "full".
 */
export function remainingFor(snapshot: QuotaSnapshot, model: string | undefined, now: number) {
  const group = groupFor(snapshot, model);
  if (!group) return null;
  let pct: number | null = null;
  let window: string | null = null;
  let spentUntil = 0;
  let applicable = 0;
  for (const w of group.windows) {
    if (w.appliesTo?.length && (!model || !w.appliesTo.some((pattern) => modelMatches(pattern, model))))
      continue;
    const resetsAt = w.resetsAt ? Date.parse(w.resetsAt) : null;
    if (resetsAt !== null && resetsAt <= now) continue;
    applicable++;
    const left = Math.max(0, 100 - w.usedPct);
    if (pct === null || left < pct) {
      pct = left;
      window = w.label ?? w.kind;
    }
    if (left <= EXHAUSTED_PCT_LEFT) spentUntil = Math.max(spentUntil, resetsAt ?? now + UNKNOWN_RESET_MS);
  }
  if (!applicable && !snapshot.reached) return null;
  if (snapshot.reached && !spentUntil) spentUntil = now + UNKNOWN_RESET_MS;
  return { pct: pct ?? 0, window, spentUntil: spentUntil || null };
}

/** A snapshot older than twice its harness TTL is unknown, not trusted. */
export const snapshotFresh = (snapshot: QuotaSnapshot, now: number) =>
  now - Date.parse(snapshot.fetchedAt) <= 2 * QUOTA_TTL_MS[snapshot.harness];

function rank(
  config: PoolsConfig,
  harness: Harness,
  account: string,
  input: Pick<SelectInput, "model" | "limits" | "quotas" | "now">,
): RankedAccount {
  const base = { account, remainingPct: null, window: null, spentUntil: null };
  const entry = config.accounts.find((a) => a.harness === harness && a.id === account);
  if (!entry) return { ...base, state: "unregistered" };
  if (!entry.loggedIn) return { ...base, state: "not-logged-in" };
  const limited = input.limits
    .filter((l: AccountLimit) => l.harness === harness && l.account === account && l.until > input.now)
    .reduce((latest, l) => Math.max(latest, l.until), 0);
  const snapshot = input.quotas[account];
  const read =
    snapshot && snapshotFresh(snapshot, input.now) ? remainingFor(snapshot, input.model, input.now) : null;
  const quotaSpent = read?.spentUntil ?? 0;
  const until = Math.max(limited, quotaSpent);
  if (until) {
    return {
      account,
      remainingPct: read?.pct ?? null,
      window: read?.window ?? null,
      spentUntil: until,
      state: quotaSpent ? "spent" : "limited",
    };
  }
  if (!read) return { ...base, state: "unknown-quota" };
  return { account, remainingPct: read.pct, window: read.window, spentUntil: null, state: "ok" };
}

type Pick_ = { ranked: RankedAccount[]; chosen: RankedAccount | null };

/** Most remaining first (ties in list order); accounts of unknown quota after every known one. */
function choose(ranked: RankedAccount[], current: string | undefined): Pick_ {
  const usable = ranked.filter((r) => r.state === "ok" || r.state === "unknown-quota");
  const kept = usable.find((r) => r.account === current);
  if (kept) return { ranked, chosen: kept };
  const ordered = [...usable].sort((a, b) => (b.remainingPct ?? -1) - (a.remainingPct ?? -1));
  return { ranked, chosen: ordered[0] ?? null };
}

const describe = (r: RankedAccount) => {
  switch (r.state) {
    case "not-logged-in":
      return `${r.account}: not logged in`;
    case "unregistered":
      return `${r.account}: not registered on this host`;
    case "spent":
    case "limited":
      return `${r.account}: out of quota until ${new Date(r.spentUntil ?? 0).toISOString()}`;
    default:
      return `${r.account}: available`;
  }
};

/**
 * Which account a session of `harness` runs under. Pure: the caller reads the registry, quotas and limits.
 *
 * 1. `pinnedAccount` (or the binding that applies: room > role > host) names the only accounts allowed.
 *    They are picked among by remaining quota. When all are spent the result is a refusal carrying the
 *    earliest reset: no other account is used unless the binding has `spill`.
 * 2. Otherwise the pool serving the model (most specific pattern) picks by remaining quota. A spent pool
 *    refuses, unless it lists `overflowTo` pools that serve the model: those are then tried in order.
 * 3. A harness with no pool at all runs under its single `legacy` login, as it did before accounts.
 */
export function selectAccount(input: SelectInput): Selection {
  const { config, harness, model } = input;
  const attempts: { label: string; ranked: RankedAccount[] }[] = [];
  const done = (chosen: RankedAccount, via: SelectionVia, how: string): Selection => {
    const all = attempts.flatMap((a) => a.ranked);
    return {
      account: chosen.account,
      harness,
      via,
      reason: `${how}: ${chosen.remainingPct === null ? "quota not readable, tried in list order" : `most remaining quota (${Math.round(chosen.remainingPct)}%)`}`,
      ...(input.current && input.current !== chosen.account
        ? { switched: { from: input.current, to: chosen.account } }
        : {}),
      ranked: all,
    };
  };
  const refuse = (): Selection => {
    const all = attempts.flatMap((a) => a.ranked);
    const resets = all.flatMap((r) => (r.spentUntil ? [r.spentUntil] : []));
    const earliestReset = resets.length ? Math.min(...resets) : null;
    const code = resets.length
      ? "spent"
      : all.some((r) => r.state === "unregistered") && !all.some((r) => r.state === "not-logged-in")
        ? "unregistered"
        : all.length
          ? "not-logged-in"
          : attempts.length
            ? "no-account"
            : "no-pool";
    const detail = attempts
      .map((a) => `${a.label} [${a.ranked.map(describe).join("; ") || "no account"}]`)
      .join(" -> ");
    return {
      account: null,
      harness,
      refusal: {
        code,
        reason: `No ${harness} account can start a session${model ? ` for ${model}` : ""}: ${detail || "no pool or binding serves it"}. No fallback was used.`,
        earliestReset,
      },
      ranked: all,
    };
  };
  const evaluate = (ids: string[]) => ids.map((id) => rank(config, harness, id, input));

  // 1. A pin or binding.
  const binding = input.pinnedAccount ? null : bindingFor(config, harness, input.roomId, input.role);
  const bound = input.pinnedAccount ? [input.pinnedAccount] : (binding?.accounts ?? []);
  if (bound.length) {
    const via: SelectionVia = input.pinnedAccount
      ? { kind: "pinned" }
      : { kind: "binding", scope: (binding as NonNullable<typeof binding>).scope };
    const label = input.pinnedAccount
      ? `pinned ${input.pinnedAccount}`
      : `binding ${bindingName((binding as NonNullable<typeof binding>).scope)}`;
    const picked = choose(evaluate(bound), input.current);
    attempts.push({ label, ranked: picked.ranked });
    if (picked.chosen) return done(picked.chosen, via, label);
    if (!binding?.spill) return refuse();
    attempts[attempts.length - 1].label = `${label} (spill on)`;
    return fromPools(true);
  }
  return fromPools(false);

  // 2./3. The pool, its overflow, or the host's single login.
  function fromPools(spilled: boolean): Selection {
    const mine = config.pools.filter((pool) => pool.harness === harness);
    const first = poolFor(config.pools, harness, model);
    if (!first) {
      if (!mine.length) {
        const legacy = evaluate([LEGACY_ACCOUNT]);
        if (config.accounts.some((a) => a.harness === harness && a.id === LEGACY_ACCOUNT)) {
          attempts.push({ label: "host login", ranked: legacy });
          const picked = choose(legacy, input.current);
          return picked.chosen ? done(picked.chosen, { kind: "legacy" }, "host login") : refuse();
        }
      }
      return refuse();
    }
    const seen = new Set<string>();
    let from: Pool | null = null;
    for (let pool: Pool | null = first; pool && !seen.has(pool.id); ) {
      seen.add(pool.id);
      const picked = choose(evaluate(pool.accounts), input.current);
      attempts.push({ label: `pool ${pool.id}`, ranked: picked.ranked });
      if (picked.chosen) {
        const via: SelectionVia = { kind: "pool", pool: pool.id, ...(from ? { overflowFrom: from.id } : {}) };
        return done(
          picked.chosen,
          spilled && !from ? { kind: "binding", scope: scopeOf(), spilled: true } : via,
          spilled
            ? `pool ${pool.id} (binding spill)`
            : from
              ? `pool ${pool.id} (overflow from ${from.id})`
              : `pool ${pool.id}`,
        );
      }
      // Overflow is the pool's own opt-in, and only to a pool that serves this model.
      const next: Pool | undefined = pool.overflowTo
        .map((id) => mine.find((p) => p.id === id))
        .find((p): p is Pool => !!p && !seen.has(p.id) && specificity(p, model) >= 0);
      from = from ?? pool;
      pool = next ?? null;
    }
    return refuse();
  }
  function scopeOf() {
    return (binding as NonNullable<typeof binding>).scope;
  }
}

/** The binding that applies: room, then role, then host; an unbind (no accounts) is skipped. */
export function bindingFor(
  config: PoolsConfig,
  harness: Harness,
  roomId: string | undefined,
  role: string | undefined,
): Binding | null {
  const live = config.bindings.filter((b) => b.harness === harness && b.accounts.length);
  const alias = role === "director" ? "hq" : role === "hq" ? "director" : undefined;
  return (
    (roomId ? live.find((b) => b.scope.kind === "room" && b.scope.id === roomId) : undefined) ??
    (role ? live.find((b) => b.scope.kind === "role" && b.scope.role === role) : undefined) ??
    (alias ? live.find((b) => b.scope.kind === "role" && b.scope.role === alias) : undefined) ??
    live.find((b) => b.scope.kind === "host") ??
    null
  );
}

/**
 * The accounts a session MAY run under, in order, before any quota or login is looked at: the pinned
 * account, or the binding's accounts (plus the model's pool when the binding spills), or the pool and
 * its overflow chain. This is the set failover may move within.
 */
export function eligibleIds(
  input: Pick<SelectInput, "config" | "harness" | "model" | "roomId" | "role" | "pinnedAccount">,
): string[] {
  const { config, harness, model } = input;
  const binding = input.pinnedAccount ? null : bindingFor(config, harness, input.roomId, input.role);
  const ids: string[] = input.pinnedAccount ? [input.pinnedAccount] : [...(binding?.accounts ?? [])];
  if (ids.length && !binding?.spill) return ids;
  const mine = config.pools.filter((pool) => pool.harness === harness);
  const seen = new Set<string>();
  for (let pool = poolFor(config.pools, harness, model); pool && !seen.has(pool.id); ) {
    seen.add(pool.id);
    ids.push(...pool.accounts);
    const current: Pool = pool;
    pool =
      current.overflowTo
        .map((id) => mine.find((p) => p.id === id))
        .find((p): p is Pool => !!p && !seen.has(p.id) && specificity(p, model) >= 0) ?? null;
  }
  if (
    !mine.length &&
    !ids.length &&
    config.accounts.some((a) => a.harness === harness && a.id === LEGACY_ACCOUNT)
  )
    ids.push(LEGACY_ACCOUNT);
  return [...new Set(ids)];
}

/** `room abc`, `role peer`, `host default`: names the binding in a notice or refusal. */
export function bindingName(scope: { kind: string; id?: string; role?: string }) {
  return scope.kind === "room"
    ? `room ${scope.id}`
    : scope.kind === "role"
      ? `role ${scope.role}`
      : "host default";
}

/**
 * When an account's quota for `model` is back, per a fresh snapshot, or null when it is not spent. After a
 * Codex `usageLimitExceeded` / `rateLimitReachedType` failure the caller re-reads the account's rate limits
 * and records this as that account's limit.
 */
export function spentUntil(snapshot: QuotaSnapshot, model: string | undefined, now: number) {
  return remainingFor(snapshot, model, now)?.spentUntil ?? null;
}

/**
 * The limit to record for a Codex account after a limit signal: the reset of its spent windows from a fresh
 * snapshot (which also carries `rateLimitReachedType` in `reached`), else half an hour from now.
 */
export function codexLimitUntil(snapshot: QuotaSnapshot | null, model: string | undefined, now: number) {
  return (snapshot ? spentUntil(snapshot, model, now) : null) ?? now + UNKNOWN_RESET_MS;
}
