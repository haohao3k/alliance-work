import { createHash } from "node:crypto";
import { isDirectorRole } from "../shared/contracts";
import { economicalModelOf } from "../shared/model-rules.mjs";
import { accountScoped, accountsOf, apartFromLimit, harnessOf, responsibleOwner } from "../shared/operations";
import { claudeAccountsState } from "./claude-accounts.mjs";
import { enqueueObserverAnomaly, enqueueOwnerNotice, SUPERVISOR_EMPTY_LIMIT } from "./observer";
import { type MemberRecord, type RoomStore, signInHeld } from "./store";

const HOUR = 3_600_000;
const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

const limitKey = (identity: string) =>
  `quota-limit-${createHash("sha256").update(identity).digest("hex").slice(0, 32)}`;
const memberLimitKey = (member: MemberRecord) => limitKey(`${member.id}:${member.limited?.until}`);

export { SUPERVISOR_EMPTY_LIMIT };

/** Detect provider quota/rate-limit text from failed turns and parse reset time when present. */
const LIMIT_TEXT =
  /usage limit|session limit|rate limit|quota (?:exceeded|depleted|reached)|hit your limit|too many requests|\b429\b|overloaded_error|usageLimitExceeded|sessionBudgetExceeded/i;

export function limitKind(text: string | undefined): "quota" | null {
  return text && LIMIT_TEXT.test(text) ? "quota" : null;
}

export function quotaReset(error: string | undefined, now: number): number | null {
  if (!error || !limitKind(error)) return null;
  const iso = /\b(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))\b/.exec(error);
  if (iso) {
    const parsed = Date.parse(iso[1]);
    if (!Number.isNaN(parsed) && parsed > now) return parsed + 60_000;
  }
  const mins = /\bin\s+(\d+)\s*(?:minutes?|mins?)\b/i.exec(error);
  if (mins) return now + (Number(mins[1]) + 1) * 60_000;
  const hrs = /\bin\s+(\d+)\s*(?:hours?|hrs?)\b/i.exec(error);
  if (hrs) return now + Number(hrs[1]) * HOUR + 60_000;
  // Default conservative 1-hour hold when reset timestamp is unspecified.
  return now + HOUR;
}

export function quotaNoticeKey(member: MemberRecord, store?: RoomStore) {
  const account = member.limited?.account;
  const harness = harnessOf(member.provider);
  if (!store || !member.limited || !accountScoped(harness, account)) return memberLimitKey(member);
  const reset = member.limited.until;
  const peers = store
    .members()
    .filter(
      (peer) =>
        harnessOf(peer.provider) === harness &&
        peer.limited?.account === account &&
        (peer.limited?.until ?? 0) === reset,
    );
  const accountKey = (until: number) => limitKey(`${harness}-account:${account}:${until}`);
  return accountKey(Math.min(...peers.map((peer) => peer.limited?.until ?? reset)));
}

export function quotaContacts(store: RoomStore, reporter: MemberRecord) {
  const result = store
    .members(reporter.roomId)
    .filter((m) => isDirectorRole(m.role))
    .map((m) => m.id);
  const seen = new Set([reporter.id]);
  let owner = responsibleOwner(reporter);
  while (owner && !seen.has(owner)) {
    result.push(owner);
    seen.add(owner);
    const member = store.member(owner);
    owner = member ? responsibleOwner(member) : null;
  }
  for (const m of store.members()) {
    if (!m.archivedAt && isDirectorRole(m.role)) result.push(m.id);
  }
  return [...new Set(result)].filter((id) => id !== reporter.id);
}

export function contactAvailable(
  store: RoomStore,
  id: string,
  now: number,
  available: (id: string) => boolean = () => true,
) {
  const m = store.member(id);
  return (
    !!m &&
    !m.archivedAt &&
    !!harnessOf(m.provider) &&
    !signInHeld(m, now) &&
    !m.approvals?.length &&
    store.heldUntil(id, now) === null &&
    (m.role !== "supervisor" || (m.emptyStreak ?? 0) < SUPERVISOR_EMPTY_LIMIT) &&
    m.handbackPhase !== "archived" &&
    available(id)
  );
}

export function quotaContact(
  store: RoomStore,
  reporter: MemberRecord,
  now: number,
  available: (id: string) => boolean = () => true,
) {
  const harness = harnessOf(reporter.provider);
  return (
    quotaContacts(store, reporter).find((id) => {
      const m = store.member(id);
      return (
        m &&
        contactAvailable(store, id, now, available) &&
        (harnessOf(m.provider) !== harness ||
          apartFromLimit(harness, reporter.limited?.account, accountsOf(m)))
      );
    }) ?? null
  );
}

export function replacementBrief(member: MemberRecord) {
  return `Replacement for ${member.id}. Read durable assignment ${member.assignment}. Preserve the assignment's authority, model and effort, worktree and prior results; reconcile ownership before side effects.`;
}

export function quotaNotice(store: RoomStore, id: string, now: number, available?: (id: string) => boolean) {
  const member = store.member(id);
  const limit = member?.limited;
  const harness = member && harnessOf(member.provider);
  if (!member || member.archivedAt || !harness || !limit || limit.until <= now) return null;
  const ownerId = quotaContact(store, member, now, available);
  const successful = store.members().flatMap((m) => {
    const turn =
      m.lastSuccessfulTurn ??
      (m.lastOutcome === "completed" && m.lastTurnEndedAt !== undefined
        ? { endedAt: m.lastTurnEndedAt, provider: m.provider, model: m.launchModel }
        : null);
    return turn && turn.endedAt >= now - HOUR && turn.endedAt <= now ? [{ member: m, turn }] : [];
  });
  const recent = [...new Set(successful.map(({ turn }) => harnessOf(turn.provider)).filter(Boolean))].sort();
  const usable = new Set<string | null>(
    successful
      .filter(({ member: m }) => !m.archivedAt && !signInHeld(m, now) && store.heldUntil(m.id, now) === null)
      .map(({ turn }) => harnessOf(turn.provider)),
  );
  const other = ["claude", "codex", "agy", "pi", "devin"].find((h) => h !== harness && usable.has(h));
  const target = other ? { harness: other, model: economicalModelOf(other) } : null;
  const brief = replacementBrief(member);
  const command = target
    ? `paseo agent run --no-wait --cwd ${quote(member.cwd ?? store.room(member.roomId).cwd)} --provider ${quote(`alliance-${target.harness}-${member.role}/${target.model}`)} ${quote(brief)}`
    : null;
  const account = limit.account;
  const accountAdvice: string[] = [];
  if (harness === "claude" && accountScoped(harness, account)) {
    const otherAcct = account === "5x" ? "20x" : account === "20x" ? "5x" : null;
    accountAdvice.push(
      `If ${otherAcct ?? "another account"} is in this session's pool and can run it, Alliance moves the session there automatically. Only the Human may force an account${otherAcct ? `: alliance-work accounts select ${member.role} ${otherAcct}` : ""}.`,
    );
  }
  const reason = [
    `${harness}${limit.account ? ` account ${limit.account}` : ""} quota depleted until ${new Date(limit.until).toISOString()}; reported by ${member.role} ${id} in ${member.roomId}.`,
    ...accountAdvice,
    `Recorded successful turns on this host within 1h: ${recent.join(", ") || "none"}.`,
    target
      ? `Suggested replacement: ${target.harness}/${target.model}:\n${command}`
      : `No other harness ran a successful turn here within 1h. Pick a model from a live catalog. Assignment: ${member.assignment}.`,
  ].join("\n\n");
  return { key: quotaNoticeKey(member, store), ownerId, harness, until: limit.until, reason, command };
}

export async function announceAccountLimit(store: RoomStore, home: string, id: string, now: number) {
  try {
    const reporter = store.member(id);
    const notice = quotaNotice(store, id, now);
    if (!reporter || !notice) return;
    enqueueObserverAnomaly(
      store,
      reporter,
      {
        kind: "quota",
        topic: notice.key,
        what: `${reporter.role} ${id} (${notice.harness}${reporter.limited?.account ? ` account ${reporter.limited.account}` : ""}) hit provider quota until ${new Date(notice.until).toISOString()}.`,
      },
      now,
      [notice.ownerId],
      notice.until,
    );
    if (!notice.ownerId) return;
    let body = notice.reason;
    const account = reporter.limited?.account;
    if (notice.harness === "claude" && accountScoped("claude", account)) {
      try {
        const { config } = await claudeAccountsState(home);
        const others = (config.accounts as string[]).filter((name) => name !== account);
        const other = others.find((name) => name === (account === "5x" ? "20x" : "5x")) ?? others[0];
        if (other) body += `\n\nClaude account ${other} is provisioned on this host.`;
      } catch {
        /* General notice still delivered. */
      }
    }
    enqueueOwnerNotice(store, {
      key: notice.key,
      roomId: reporter.roomId,
      ownerId: notice.ownerId,
      memberId: id,
      kind: "quota",
      body: body.slice(0, 2000),
      now,
      expiresAt: notice.until,
    });
  } catch {
    /* Non-fatal quota announcement failure. */
  }
}
