import type { PaseoApi } from "@getpaseo/client";
import { harnessOf } from "../shared/operations";
import { type ChooseAccount, failoverPrompt } from "./account-open";
import type { IdleRetirement } from "./claude-switch";
import type { OpenDeps } from "./open-accounts";
import type { MemberRecord, RoomStore } from "./store";

type Harness = "claude" | "codex";
const HARNESSES = new Set<string>(["claude", "codex"]);

const accountOf = (member: MemberRecord, harness: Harness) =>
  harness === "claude" ? member.claudeAccount : member.codexAccount;

/**
 * An idle session whose account can no longer serve it is moved at its next open: the runtime is retired
 * (nothing is stopped mid-turn) and, when a provider limit cut its turn short, the retry that continues
 * the assignment is made due now instead of at the reset. Claude's retirement is ClaudeSwitch's (it holds
 * the process receipts); this sweep keeps every member's eligible accounts current and, for Codex,
 * retires the runtime.
 *
 * A member is looked at only when its account is limited or no longer eligible: spent quota alone is
 * decided at the next open, so an idle fleet costs no quota reads.
 */
export class AccountSweep {
  private round?: Promise<void>;
  constructor(
    private home: string,
    private store: RoomStore,
    private choose: ChooseAccount,
    private eligible: OpenDeps["eligible"],
    private failover: (id: string, prompt: string) => boolean,
    private now: () => number = Date.now,
  ) {}
  sweep(paseo: PaseoApi, retire?: IdleRetirement) {
    this.round ??= this.run(paseo, retire).finally(() => {
      this.round = undefined;
    });
    return this.round;
  }
  private async run(paseo: PaseoApi, retire?: IdleRetirement) {
    const now = this.now();
    for (const member of this.store.members()) {
      const harness = harnessOf(member.provider);
      if (member.archivedAt || !harness || !HARNESSES.has(harness)) continue;
      const kind = harness as Harness;
      const current = accountOf(member, kind);
      if (!current) continue;
      try {
        const eligible = await this.eligible({
          home: this.home,
          harness: kind,
          model: member.launchModel,
          roomId: member.roomId,
          role: member.role as never,
        });
        if (JSON.stringify(eligible) !== JSON.stringify(member.eligibleAccounts))
          this.store.updateMember(member.id, { eligibleAccounts: eligible });
        const limited = !!member.limited && member.limited.until > now && member.limited.account === current;
        if (!limited && eligible.includes(current)) continue;
        const choice = await this.choose({
          home: this.home,
          harness: kind,
          model: member.launchModel,
          roomId: member.roomId,
          role: member.role as never,
          current,
          store: this.store,
        });
        // Nothing else can run it: it waits for its limit like any other member, and the open refuses.
        if (choice.account === null || choice.account === current) continue;
        const live = (await paseo.agents.ref(member.id).refresh())?.agent;
        if (!live || live.archivedAt || live.activeTurn || live.pendingPermissions.length) continue;
        if (live.status !== "closed") {
          if (live.status !== "idle" || kind === "claude" || !retire) continue;
          if (!(await retire(member.id, new Date(live.updatedAt).toISOString()))) continue;
        }
        if (limited) this.failover(member.id, failoverPrompt(kind, current, choice.account));
      } catch {
        /* Uncertain readback or retirement: the member stays where it is and the next sweep looks again. */
      }
    }
  }
}
