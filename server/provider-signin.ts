import { createHash } from "node:crypto";
import { hostname } from "node:os";
import { harnessOf } from "../shared/operations";
import { availableOwner } from "./authority";
import { enqueueObserverAnomaly, enqueueOwnerNotice } from "./observer";
import type { MemberRecord, RoomStore } from "./store";

const FAILURES_BEFORE_HOLD = 3;
const HOLD_MS = 30 * 60_000;
const HOLD_MAX_MS = 6 * 3_600_000;
const STREAK_MS = 24 * 3_600_000;
const REFRESH_MS = 60_000;
const NOTICE_MS = 6 * 3_600_000;

const SIGN_IN =
  /not logged in|please run \/login|failed to authenticate|authentication_error|invalid (?:authentication credentials|bearer token|x-api-key)|\b401\b[^\n]{0,40}unauthori[sz]ed|unauthori[sz]ed[^\n]{0,20}\b401\b|refresh token (?:was |has |is )?(?:already )?(?:used|expired|revoked)|sign in again/i;

export const providerSignIn = (error: string | null | undefined) => Boolean(error && SIGN_IN.test(error));

const LOGIN: Record<string, string> = {
  claude: "run `claude` and sign in with /login",
  codex: "run `codex login`",
  pi: "sign in to the Pi provider",
  devin: "run `alliance-work login devin <role>`",
};

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

export class SignIn {
  constructor(
    private store: RoomStore,
    private now: () => number = Date.now,
  ) {}

  failed(id: string, error: string) {
    const member = this.store.member(id);
    const harness = harnessOf(member?.provider ?? "");
    if (!member || !harness) return;
    const now = this.now();
    const prior = member.signIn && now - member.signIn.lastAt < STREAK_MS ? member.signIn : undefined;
    if (prior && now < prior.until) {
      if (now - prior.lastAt >= REFRESH_MS)
        this.store.updateMember(id, { signIn: { ...prior, lastAt: now } });
      return;
    }
    const failures = (prior?.failures ?? 0) + 1;
    const since = prior?.since ?? now;
    if (failures < FAILURES_BEFORE_HOLD) {
      this.store.updateMember(id, {
        signIn: { since, lastAt: now, failures, holds: prior?.holds ?? 0, until: 0, reason: "" },
      });
      return;
    }
    const holds = (prior?.holds ?? 0) + 1;
    const until = now + Math.min(HOLD_MS * 2 ** (holds - 1), HOLD_MAX_MS);
    const host = hostname();
    const loginHint = LOGIN[harness] ?? `sign in to ${harness}`;
    const reason = `${harness} sign-in failed on ${host}: ${error.split("\n", 1)[0].slice(0, 200)}. On that host, ${loginHint}. Alliance holds automatic prompts until ${new Date(until).toISOString()}, or until a ${harness} turn completes.`;
    this.store.updateMember(id, { signIn: { since, lastAt: now, failures, holds, until, reason } });
    if (holds === 1) this.notify(member, harness, host, since, until, loginHint);
  }

  private notify(
    member: MemberRecord,
    harness: string,
    host: string,
    since: number,
    until: number,
    loginHint: string,
  ) {
    const now = this.now();
    const owner = availableOwner(this.store, member.id, now);
    const key = `signin-${sha256(`${owner ?? member.roomId}:${harness}:${Math.floor(since / NOTICE_MS)}`).slice(0, 32)}`;
    const body = `${member.role} ${member.id} cannot use ${harness} on ${host}: signed out. Human: ${loginHint} on ${host}. Alliance stopped automatic prompts until ${new Date(until).toISOString()}.`;
    if (owner) {
      enqueueOwnerNotice(this.store, {
        key,
        roomId: member.roomId,
        ownerId: owner,
        memberId: member.id,
        kind: "signin",
        body,
        now,
        expiresAt: now + NOTICE_MS,
      });
    }
    enqueueObserverAnomaly(
      this.store,
      member,
      { kind: "signin", topic: key, what: body },
      now,
      [owner],
      now + NOTICE_MS,
    );
  }

  recovered(id: string) {
    const harness = harnessOf(this.store.member(id)?.provider ?? "");
    if (!harness) return;
    for (const member of this.store.members())
      if (member.signIn && harnessOf(member.provider) === harness)
        this.store.updateMember(member.id, { signIn: undefined });
  }
}
