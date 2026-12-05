import { z } from "zod";

/**
 * Unified account pools (0.1.64). Pure data contracts shared by the server, the launch hook and the
 * UI. Nothing here carries a credential: an account only REFERENCES where its login lives on this host.
 */

export const Harness = z.enum(["claude", "codex"]);
export type Harness = z.infer<typeof Harness>;
export const HARNESSES = Harness.options;

/** An account's name within its harness: `20x`, `5x`, `acc1`, `legacy`. Unique per harness, not an identity of the person. */
export const AccountId = z.string().regex(/^[a-z0-9][a-z0-9-]{0,23}$/);
export const PoolId = z.string().regex(/^[a-z][a-z0-9-]{0,31}$/);
/** The host's single pre-accounts login of a harness (today's behaviour). Selectable, never removable. */
export const LEGACY_ACCOUNT = "legacy";

/** Where an account's login lives ON THIS HOST. A path or a store key, never the secret. */
export const AccountSource = z.discriminatedUnion("kind", [
  /** Claude: the token sits in the OS credential store under a key derived from the id; no local path. */
  z.object({ kind: z.literal("claude-credential") }),
  /** Codex: a read-only auth-source file (bridgeCodexAuth); only the path is recorded. */
  z.object({ kind: z.literal("codex-auth-source"), path: z.string().startsWith("/") }),
  /** The harness's pre-accounts shared login (role-home login, auth-source.json). */
  z.object({ kind: z.literal("host-login") }),
]);
export type AccountSource = z.infer<typeof AccountSource>;

export const Account = z.object({
  harness: Harness,
  id: AccountId,
  label: z.string().max(80),
  /** Subscription plan when known (`max_20x`, `team`, `ultra`, `pro`, `plus`): informational, from the quota reader. */
  plan: z.string().nullable(),
  source: AccountSource,
  /** Computed on read from the login's existence and file mode; the credential's bytes are never read. */
  loggedIn: z.boolean(),
});
export type Account = z.infer<typeof Account>;

/**
 * Model patterns: `*` globs matched case-insensitively against the model id WITHOUT its effort
 * suffix (`gemini-4-hydrogen-low` is matched as `gemini-4-hydrogen`; `gemini-4-hydrogen*` and `*` both match).
 * The pool with the most specific matching pattern (most literal characters) wins; ties go to list order.
 */
export const ModelPattern = z.string().min(1).max(80);

export const Pool = z.object({
  harness: Harness,
  id: PoolId,
  label: z.string().max(80),
  models: z.array(ModelPattern).min(1),
  /** Order is the tie-break when accounts have equal remaining quota, and the order unreadable quotas are tried. */
  accounts: z.array(AccountId),
  /** Pools of the same harness to try, in order, ONLY when this pool is spent. Empty = refuse instead (the default). */
  overflowTo: z.array(PoolId).default([]),
});
export type Pool = z.infer<typeof Pool>;

export const AGENT_ROLES = ["director", "hq", "supervisor", "lead", "peer", "lens"] as const;
/** What a binding applies to. Precedence: room > role > host. */
export const BindingScope = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("room"), id: z.string().min(1) }),
  z.object({ kind: z.literal("role"), role: z.enum(AGENT_ROLES) }),
  z.object({ kind: z.literal("host") }),
]);
export type BindingScope = z.infer<typeof BindingScope>;

export const Binding = z.object({
  scope: BindingScope,
  harness: Harness,
  /**
   * Accounts the scope may use, picked among by quota. EMPTY means "explicitly unbound": it cancels a
   * pin carried over from claude-accounts.json so the pool decides again.
   */
  accounts: z.array(AccountId),
  /** Default false: when every bound account is spent the open is refused with the earliest reset. */
  spill: z.boolean().default(false),
  /** Output only. `legacy-pin` = derived from the existing role/room/host pins, not stored in the pools file. */
  origin: z.enum(["registry", "legacy-pin"]).optional(),
});
export type Binding = z.infer<typeof Binding>;

/* ---------- quota ---------- */

export const QuotaWindow = z.object({
  /** `5h` and `weekly` are recognised; anything else is carried as `other` with its windowMinutes. */
  kind: z.enum(["5h", "weekly", "other"]),
  label: z.string().optional(),
  windowMinutes: z.number().nullable(),
  /** 0..100. */
  usedPct: z.number(),
  /** ISO instant (UTC) or null. */
  resetsAt: z.string().nullable(),
  /** Model-id globs this window is limited to (claude `weekly Fable` = ["*fable*"]); absent = every model of the group. */
  appliesTo: z.array(z.string()).optional(),
});
export type QuotaWindow = z.infer<typeof QuotaWindow>;

export const QuotaGroup = z.object({
  id: z.string(),
  label: z.string().optional(),
  /**
   * Which models the group serves: model-id globs (`claude-*`) and/or display names (`Gemini 4 Hydrogen`,
   * matched against the model id with its effort suffix removed and `-` read as a space).
   */
  models: z.array(z.string()),
  /** The group a model of no listed family falls into. */
  fallback: z.boolean().optional(),
  windows: z.array(QuotaWindow),
});
export type QuotaGroup = z.infer<typeof QuotaGroup>;

export const QuotaSnapshot = z.object({
  harness: Harness,
  account: AccountId,
  plan: z.string().nullable(),
  fetchedAt: z.string(),
  groups: z.array(QuotaGroup),
  /** Codex `rateLimitReachedType` when the server says the limit is reached right now. */
  reached: z.string().nullable().optional(),
});
export type QuotaSnapshot = z.infer<typeof QuotaSnapshot>;

/** A recorded 429 / usageLimitExceeded: a fact about ONE account until `until`, for every harness. */
export const AccountLimit = z.object({
  harness: Harness,
  account: AccountId,
  /** epoch ms */
  until: z.number(),
});
export type AccountLimit = z.infer<typeof AccountLimit>;

/** Fresh = trusted; older than the harness TTL x2 = unknown (never "full"). Claude 60s, Codex 5 min. */
export const QUOTA_TTL_MS: Record<Harness, number> = { claude: 60_000, codex: 300_000 };
/** A window this close to empty is spent: the request that empties it is the one that fails. */
export const EXHAUSTED_PCT_LEFT = 1;

/* ---------- selection ---------- */

export const SelectionVia = z.discriminatedUnion("kind", [
  /** The caller named the account (`pinnedAccount`). */
  z.object({ kind: z.literal("pinned") }),
  z.object({ kind: z.literal("binding"), scope: BindingScope, spilled: z.boolean().optional() }),
  z.object({ kind: z.literal("pool"), pool: PoolId, overflowFrom: PoolId.optional() }),
  /** No pool or binding configured for the harness: the host's single login, as before accounts. */
  z.object({ kind: z.literal("legacy") }),
]);
export type SelectionVia = z.infer<typeof SelectionVia>;

export const RankedAccount = z.object({
  account: AccountId,
  /** Smallest remaining percentage over the windows that apply to the model, or null = unknown. */
  remainingPct: z.number().nullable(),
  window: z.string().nullable(),
  /** epoch ms the account is usable again, when spent or in a recorded limit. */
  spentUntil: z.number().nullable(),
  /** `ok` | `unknown-quota` | `spent` | `limited` | `not-logged-in` | `unregistered` */
  state: z.enum(["ok", "unknown-quota", "spent", "limited", "not-logged-in", "unregistered"]),
});
export type RankedAccount = z.infer<typeof RankedAccount>;

export const Refusal = z.object({
  code: z.enum(["spent", "no-account", "no-pool", "not-logged-in", "unregistered"]),
  /** Human-readable, names every account's state. Never silently spills. */
  reason: z.string(),
  /** epoch ms: the earliest reset across the accounts the rule allowed. null when none can ever come back (nothing logged in). */
  earliestReset: z.number().nullable(),
});
export type Refusal = z.infer<typeof Refusal>;

export const Selection = z.discriminatedUnion("account", [
  z.object({
    account: AccountId,
    harness: Harness,
    via: SelectionVia,
    /** One line for the owner notice: why this account (binding/pool, quota). */
    reason: z.string(),
    /** Set when `current` was given and differs: the cross-account switch the notice must name. */
    switched: z.object({ from: AccountId, to: AccountId }).optional(),
    ranked: z.array(RankedAccount),
  }),
  z.object({
    account: z.null(),
    harness: Harness,
    refusal: Refusal,
    ranked: z.array(RankedAccount),
  }),
]);
export type Selection = z.infer<typeof Selection>;

/* ---------- RPC state ---------- */

export const UsageCard = z.object({
  harness: Harness,
  account: AccountId,
  /** null = quota could not be read (shown as unknown, never as full). */
  snapshot: QuotaSnapshot.nullable(),
  /** epoch ms of the account's recorded limit, when still in force. */
  limitedUntil: z.number().nullable(),
  error: z.string().nullable(),
});
export type UsageCard = z.infer<typeof UsageCard>;

export const PoolsState = z.object({
  /** Covers the pools file AND the claude registries it wraps: a stale save is refused. */
  revision: z.string(),
  accounts: z.array(Account),
  pools: z.array(Pool),
  /** Effective bindings: registry bindings plus pins carried over from claude-accounts.json (origin). */
  bindings: z.array(Binding),
  usage: z.array(UsageCard),
  /** Harnesses whose pools are still the migration defaults (nothing written yet). */
  defaulted: z.array(Harness),
});
export type PoolsState = z.infer<typeof PoolsState>;

/* ---------- selector input (implementation: shared/account-select.ts) ---------- */

/** The registry as the selector sees it: accounts (with loggedIn), pools and effective bindings. */
export type PoolsConfig = Pick<PoolsState, "accounts" | "pools" | "bindings">;

export type SelectInput = {
  config: PoolsConfig;
  harness: Harness;
  /** Launch model id; its effort suffix is ignored. */
  model?: string;
  roomId?: string;
  role?: (typeof AGENT_ROLES)[number];
  /** The caller names ONE account (an explicit pin on this agent): it is a binding of one account with spill off. */
  pinnedAccount?: string;
  /** The account the agent runs under now. Kept while it stays eligible and not spent (no pointless cache-cold switch); a change is reported in `switched`. */
  current?: string;
  limits: AccountLimit[];
  /** By account id; absent / null / older than 2x the harness TTL = unknown quota (ranks after known quota, tried before refusing). */
  quotas: Record<string, QuotaSnapshot | null | undefined>;
  /** epoch ms */
  now: number;
};
