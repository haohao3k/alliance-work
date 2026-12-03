import type { Harness } from "../shared/account-pools";
import {
  accountEnvironment,
  accountForOpen,
  type ChooseAccount,
  type Chosen,
  recordedAccount,
  switchNotice,
} from "./account-open";
import type { MemberRecord, RoomStore } from "./store";

export type OpenRequest = {
  agentId: string;
  harness: Harness;
  role: string;
  roomId: string;
  model?: string;
  reason: "create" | "resume" | "refresh" | "import";
  purpose: "interactive" | "history";
};

export type OpenDeps = {
  home: string;
  store: RoomStore;
  choose: ChooseAccount;
  /** The accounts the rule lets this session use (no quota): what a provider limit is held against. */
  eligible: (input: {
    home: string;
    harness: Harness;
    model?: string;
    roomId?: string;
    role?: never;
  }) => Promise<string[]>;
  /**
   * The accounts of the binding the Human set (room > role > host) for this session, or null when none: pins
   * carried over from the old registries do not count. Only such a binding moves a session off `legacy`.
   */
  explicitBinding: (input: { harness: Harness; roomId?: string; role?: string }) => Promise<string[] | null>;
  /** Whether the host configured any pool for the harness: without one a session opens on its role's own login. */
  configured: (harness: Harness) => Promise<boolean>;
};

/** What the open applies once the member exists: its environment, its record and the words for the Human. */
export type OpenAccount = {
  harness: Harness;
  /** The account the session runs under; "" = the host's login on a host that never added an account. */
  account: string;
  env: Record<string, string>;
  /** Present on a cross-account switch: both accounts and the one-line reason. */
  switched?: { from: string; to: string; text: string };
  /** Writes the decision on the member (call after the member is bound). */
  commit: () => void;
};

/**
 * Claude and Codex keep one native session under any account (Claude resumes the same session id, Codex
 * the same rollout), so a switch is only the account the next launch reads.
 */
export async function openAccount(deps: OpenDeps, request: OpenRequest): Promise<OpenAccount> {
  const { store } = deps;
  const member = store.member(request.agentId);
  const recorded = recordedAccount(member, request.harness);
  const set = (account: string): Partial<MemberRecord> =>
    request.harness === "claude" ? { claudeAccount: account } : { codexAccount: account };
  // A history open only reads the session: it keeps the account it ran under and decides nothing.
  if (request.purpose === "history")
    return {
      harness: request.harness,
      account: recorded ?? "",
      env: recorded ? accountEnvironment(request.harness, recorded) : {},
      commit: () => {},
    };
  const chosen: Chosen | null = await accountForOpen(
    deps.choose,
    {
      home: deps.home,
      harness: request.harness,
      model: request.model,
      roomId: request.roomId,
      role: request.role as never,
      current: recorded,
      store,
    },
    deps.configured,
  );
  if (!chosen) return { harness: request.harness, account: "", env: {}, commit: () => {} };
  const to = chosen.account;
  const eligibleAccounts = await deps.eligible({
    home: deps.home,
    harness: request.harness,
    model: request.model,
    roomId: request.roomId,
    role: request.role as never,
  });
  const from = recorded && recorded !== to ? recorded : undefined;
  return {
    harness: request.harness,
    account: to,
    env: accountEnvironment(request.harness, to),
    switched: from ? { from, to, text: switchNotice(request.harness, from, to, chosen.reason) } : undefined,
    commit: () => {
      if (store.member(request.agentId))
        store.updateMember(request.agentId, { ...set(to), eligibleAccounts });
    },
  };
}
