import type { AGENT_ROLES, Harness, Refusal, Selection } from "../shared/account-pools";
import type { MemberRecord, RoomStore } from "./store";

/**
 * Which account a Claude or Codex session runs under is decided here, at every open of a session
 * that is not running a turn (index.server.ts `agent.open.before`) and by the account sweep for an idle
 * one. The pools and bindings, the quota and the recorded limits are pool-core's (`chooseAccount`); this
 * file turns its answer into what the open needs: the launch environment, the member's record, a refusal
 * the Human can read, and the notice that names both accounts.
 */

export type Chosen = Extract<Selection, { account: string }>;
export type ChooseAccount = (input: {
  home: string;
  harness: Harness;
  model?: string;
  roomId?: string;
  role?: (typeof AGENT_ROLES)[number];
  pinnedAccount?: string;
  current?: string;
  store: RoomStore;
}) => Promise<Selection>;

const when = (epoch: number | null) => (epoch === null ? null : new Date(epoch).toISOString());

/** The error an open is refused with: what rule applied, every account's state, and when one comes back. */
export function refusalMessage(harness: Harness, refusal: Refusal) {
  const reset = when(refusal.earliestReset);
  return `Alliance refused to open this ${harness} session: ${refusal.reason}${/[.!]$/.test(refusal.reason) ? "" : "."} ${
    reset
      ? `Earliest reset: ${reset}. Nothing was started and no other account was used; the open works again then, or when the Human changes the pool or binding in Settings.`
      : "No account can come back on its own: log an account in on this host (Settings), then retry."
  }`;
}

/**
 * The account to open under, or throws the refusal; `null` when the host has configured nothing for this
 * harness at all (no pool, no binding, no login of its own): the session then opens exactly as before
 * accounts existed, on its role's own login. A refusal never falls back to another account.
 */
export async function accountForOpen(
  choose: ChooseAccount,
  input: Parameters<ChooseAccount>[0] & { harness: Harness },
  configured: (harness: Harness) => Promise<boolean>,
): Promise<Chosen | null> {
  const selection = await choose(input);
  if (selection.account !== null) return selection;
  if (selection.refusal.code === "no-pool" && !(await configured(input.harness))) return null;
  throw new Error(refusalMessage(input.harness, selection.refusal));
}

/**
 * The account a session that is only being read (`purpose: "history"`) shows: the one it already
 * runs under, never a new choice. A history open must not move a conversation or spend quota reads.
 */
export function recordedAccount(member: MemberRecord | null, harness: Harness) {
  return harness === "claude" ? member?.claudeAccount : member?.codexAccount;
}

/** The launch environment that names the account (scripts/launch.mjs reads it). */
export function accountEnvironment(harness: Harness, account: string | undefined): Record<string, string> {
  if (harness === "claude") return { ALLIANCE_CLAUDE_ACCOUNT: account ?? "" };
  if (harness === "codex") return { ALLIANCE_CODEX_ACCOUNT: account ?? "" };
  return {};
}

const LABEL: Record<Harness, string> = { claude: "Claude", codex: "Codex" };

/** What the Human reads on the timeline and what the owner is told on every cross-account switch. */
export function switchNotice(
  harness: Harness,
  from: string,
  to: string,
  reason: string,
  how: "moved" | "reseeded" | "next-turn" = "next-turn",
) {
  const effect =
    how === "moved"
      ? "conversation moved"
      : how === "reseeded"
        ? "conversation could not be copied, so it continues in a new one seeded from its records"
        : "the next turn runs on the new account with the same session and history";
  return `${LABEL[harness]} account ${from} → ${to}: ${effect}. ${reason}`;
}

/**
 * The prompt that resumes a turn a provider limit cut short, on the account that replaced the limited
 * one. A failed turn stays in the history as a message nobody answered, so the prompt says so.
 */
export function failoverPrompt(harness: Harness, from: string, to: string) {
  return `Your ${LABEL[harness]} account ${from} hit its usage limit during your previous turn and this session now runs on account ${to}; the history is intact. That turn was cut off, and its last user message is still unanswered. Continue the same unfinished assignment from the retained history: inspect existing files, tool results and background jobs before retrying any action, do not duplicate finished work, and preserve scope, budgets, ownership and acceptance conditions. The account change does not complete the assignment.`;
}
