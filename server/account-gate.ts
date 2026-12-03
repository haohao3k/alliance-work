import { createHash, randomBytes } from "node:crypto";
import type { GateGrant, GateStatus } from "../shared/account-gate-contracts";
import {
  checkPassphrase,
  GATE_FILE,
  GateError,
  generationOf,
  readGate,
  resetGate,
  SET_COMMAND,
} from "./account-gate-store.mjs";

export { GATE_FILE, GateError, LOCKOUT_MS, MAX_FAILURES, MIN_PASSPHRASE } from "./account-gate-store.mjs";
export const GRANT_IDLE_MS = 10 * 60_000;
export const GRANT_MAX_MS = 30 * 60_000;

type Grant = { generation: string; issuedAt: number; lastUsed: number };
const grantKey = (grant: string) => createHash("sha256").update(grant).digest("hex");

/**
 * The Human's proof of presence for account administration. The passphrase is set only by the terminal command
 * (`alliance-work accounts set-passphrase`), so with none set every guarded RPC is refused. Unlock = the right
 * passphrase -> a short-lived grant held in memory. A new passphrase or a reset kills every grant.
 */
export class AccountGate {
  private grants = new Map<string, Grant>();
  constructor(
    private home: string,
    private now: () => number = Date.now,
  ) {}

  resetHint() {
    return `On the host that serves this UI, as the Human in a terminal outside any agent session: alliance-work accounts gate reset (or delete ${this.home}/${GATE_FILE}), then ${SET_COMMAND}.`;
  }
  async status(): Promise<GateStatus> {
    const stored = await readGate(this.home);
    const locked = stored?.lockedUntil && stored.lockedUntil > this.now() ? stored.lockedUntil : null;
    return {
      configured: Boolean(stored),
      setAt: stored?.setAt ?? null,
      lockedUntil: locked,
      setCommand: SET_COMMAND,
      resetHint: this.resetHint(),
    };
  }

  async unlock(passphrase: string): Promise<GateGrant> {
    const stored = await checkPassphrase(this.home, passphrase, this.now());
    const grant = randomBytes(32).toString("base64url");
    const now = this.now();
    for (const [key, entry] of this.grants)
      if (now - entry.lastUsed > GRANT_IDLE_MS || now - entry.issuedAt > GRANT_MAX_MS)
        this.grants.delete(key);
    this.grants.set(grantKey(grant), { generation: generationOf(stored), issuedAt: now, lastUsed: now });
    return { grant, expiresAt: now + GRANT_IDLE_MS };
  }

  lock(grant: string) {
    this.grants.delete(grantKey(grant));
  }

  /** Throws unless `grant` was issued for the current passphrase and is within its idle and absolute lifetime; renews the idle clock. */
  async require(grant: string | undefined) {
    const entry = grant ? this.grants.get(grantKey(grant)) : undefined;
    const now = this.now();
    const stored = entry ? await readGate(this.home) : null;
    if (
      !entry ||
      !stored ||
      entry.generation !== generationOf(stored) ||
      now - entry.lastUsed > GRANT_IDLE_MS ||
      now - entry.issuedAt > GRANT_MAX_MS
    ) {
      if (grant) this.grants.delete(grantKey(grant));
      throw new GateError(
        "Account administration is Human-only: unlock it in the Alliance Work settings with the account-admin passphrase.",
        "no-grant",
      );
    }
    entry.lastUsed = now;
  }

  async reset() {
    this.grants.clear();
    await resetGate(this.home);
  }
}
