import type { QuotaGroup, QuotaSnapshot, QuotaWindow } from "./account-pools";

const MINUTES = { "5h": 300, weekly: 10080 } as const;
const kindOfMinutes = (minutes: number | null): QuotaWindow["kind"] =>
  minutes === MINUTES["5h"] ? "5h" : minutes === MINUTES.weekly ? "weekly" : "other";

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/** Offset of `zone` from UTC at an instant, in ms. Throws RangeError for an unknown zone. */
function zoneOffset(zone: string, at: number) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      hourCycle: "h23",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      second: "numeric",
    })
      .formatToParts(new Date(at))
      .map((p) => [p.type, p.value]),
  );
  const local = Date.UTC(
    +parts.year,
    +parts.month - 1,
    +parts.day,
    +parts.hour,
    +parts.minute,
    +parts.second,
  );
  return local - Math.floor(at / 1000) * 1000;
}

/**
 * Claude's reset text, `Nov 23 at 12:59am (Asia/Saigon)` or `8:39pm (Asia/Saigon)`, as an ISO instant. The
 * text has no year: the first such date after `after`. Null when it cannot be read: unknown, not guessed.
 */
export function parseClaudeReset(text: string, after: number): string | null {
  const m = /^(?:([A-Za-z]{3})[a-z]* (\d{1,2}) at )?(\d{1,2})(?::(\d{2}))?\s*([ap]m)\s*\(([^)]+)\)/i.exec(
    text.trim(),
  );
  if (!m) return null;
  const [, mon, day, hour12, minute, meridiem, zone] = m;
  const hour = (+hour12 % 12) + (meridiem.toLowerCase() === "pm" ? 12 : 0);
  try {
    const wall = (year: number, month: number, d: number) => {
      const guess = Date.UTC(year, month, d, hour, +(minute ?? 0));
      const first = guess - zoneOffset(zone, guess);
      return guess - zoneOffset(zone, first);
    };
    const nowInZone = new Date(after + zoneOffset(zone, after));
    const year = nowInZone.getUTCFullYear();
    const month = mon ? MONTHS.indexOf(mon.toLowerCase()) : nowInZone.getUTCMonth();
    if (month < 0) return null;
    const d = day ? +day : nowInZone.getUTCDate();
    let instant = wall(year, month, d);
    if (instant < after - 60_000) instant = mon ? wall(year + 1, month, d) : wall(year, month, d + 1);
    return new Date(instant).toISOString();
  } catch {
    return null;
  }
}

/**
 * The `result` text of `claude -p /usage --output-format json` (0 tokens). Lines look like
 * `Current session: 33% used · resets Nov 17 at 8:39pm (Asia/Saigon)`; the session line is absent at low
 * use on some plans, which leaves that window unknown rather than full or empty. Throws when no window is present.
 */
export function parseClaudeUsage(
  text: string,
  account: string,
  fetchedAt: string,
  plan: string | null = null,
) {
  const after = Date.parse(fetchedAt);
  const windows: QuotaWindow[] = [];
  for (const line of text.split("\n")) {
    const m =
      /^Current (session|week(?: \(([^)]+)\))?):\s*(\d+(?:\.\d+)?)%\s*used(?:\s*·\s*resets\s+(.+))?$/i.exec(
        line.trim(),
      );
    if (!m) continue;
    const [, which, scope, pct, reset] = m;
    const resetsAt = reset ? parseClaudeReset(reset, after) : null;
    if (/^session$/i.test(which))
      windows.push({ kind: "5h", label: "Session", windowMinutes: MINUTES["5h"], usedPct: +pct, resetsAt });
    else if (!scope || /^all models$/i.test(scope))
      windows.push({
        kind: "weekly",
        label: "Weekly",
        windowMinutes: MINUTES.weekly,
        usedPct: +pct,
        resetsAt,
      });
    else
      windows.push({
        kind: "weekly",
        label: `Weekly · ${scope}`,
        windowMinutes: MINUTES.weekly,
        usedPct: +pct,
        resetsAt,
        appliesTo: [`*${scope.toLowerCase().replace(/\s+/g, "-")}*`],
      });
  }
  if (!windows.length) throw new Error("Claude usage text had no quota window.");
  const group: QuotaGroup = { id: "claude", label: "Claude", models: ["*"], fallback: true, windows };
  return { harness: "claude", account, plan, fetchedAt, groups: [group] } satisfies QuotaSnapshot;
}

type CodexWindow = { usedPercent: number; windowDurationMins?: number | null; resetsAt?: number | null };
type CodexSnapshot = {
  limitId?: string | null;
  normalModelSlug?: string | null;
  primary?: CodexWindow | null;
  secondary?: CodexWindow | null;
  planType?: string | null;
  rateLimitReachedType?: string | null;
};

const codexWindow = (w: CodexWindow): QuotaWindow => {
  const minutes = w.windowDurationMins ?? null;
  return {
    kind: kindOfMinutes(minutes),
    windowMinutes: minutes,
    usedPct: w.usedPercent,
    resetsAt: w.resetsAt ? new Date(w.resetsAt * 1000).toISOString() : null,
  };
};

/**
 * Codex `account/rateLimits/read`. `primary` is NOT assumed to be the 5h window: a Pro login reports only
 * a weekly one there. Each window's kind comes from its own windowDurationMins. Extra per-model limit
 * buckets (rateLimitsByLimitId) become groups of their model.
 */
export function codexSnapshot(
  account: string,
  result: { rateLimits: CodexSnapshot; rateLimitsByLimitId?: Record<string, CodexSnapshot> | null },
  fetchedAt: string,
): QuotaSnapshot {
  const windowsOf = (s: CodexSnapshot) =>
    [s.primary, s.secondary].flatMap((w) => (w ? [codexWindow(w)] : []));
  const main = result.rateLimits;
  const groups: QuotaGroup[] = [
    { id: main.limitId ?? "codex", models: ["*"], fallback: true, windows: windowsOf(main) },
  ];
  for (const [id, s] of Object.entries(result.rateLimitsByLimitId ?? {})) {
    if (id === (main.limitId ?? "codex") || !s.normalModelSlug) continue;
    groups.push({ id, models: [s.normalModelSlug], windows: windowsOf(s) });
  }
  return {
    harness: "codex",
    account,
    plan: main.planType ?? null,
    fetchedAt,
    groups,
    reached: main.rateLimitReachedType ?? null,
  };
}

/** Structured codex limit evidence: a rate-limit snapshot with `rateLimitReachedType`, or a failed turn's `codexErrorInfo`. */
export type CodexLimitSignal = {
  kind: "usage-limit" | "rate-limit" | "budget";
  /** `rateLimitReachedType` when the server named one. */
  reachedType: string | null;
};

/**
 * Whether an app-server message is a structured Codex limit signal, never by its wording:
 * `error.codexErrorInfo` / `turn.error.codexErrorInfo` of `usageLimitExceeded`, `sessionBudgetExceeded` or
 * `rateLimitExceeded`, or an `account/rateLimits/updated` notification whose snapshot has a
 * `rateLimitReachedType`. The message carries no account: the caller attributes it to the account the
 * agent was running under, then reads that account's quota for the reset (codexLimitUntil).
 */
export function codexLimitSignal(message: unknown): CodexLimitSignal | null {
  const m = message as {
    method?: string;
    params?: {
      error?: { codexErrorInfo?: unknown };
      turn?: { error?: { codexErrorInfo?: unknown } };
      rateLimits?: { rateLimitReachedType?: string | null };
    };
  } | null;
  const info = m?.params?.error?.codexErrorInfo ?? m?.params?.turn?.error?.codexErrorInfo;
  if (info === "usageLimitExceeded") return { kind: "usage-limit", reachedType: null };
  if (info === "sessionBudgetExceeded") return { kind: "budget", reachedType: null };
  if (info === "rateLimitExceeded") return { kind: "rate-limit", reachedType: null };
  const reached =
    m?.method === "account/rateLimits/updated" ? m.params?.rateLimits?.rateLimitReachedType : null;
  return reached ? { kind: "usage-limit", reachedType: reached } : null;
}
