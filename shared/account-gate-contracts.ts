import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { AccountId, Harness } from "./account-pools";

/**
 * Account administration (login, remove, pool edits) belongs to the Human. The plugin RPC transport cannot
 * tell the Paseo UI from an agent's shell (every owner connection holds `daemon.manage`), so the Human proves
 * presence with a passphrase only they know and receives a short-lived `grant` that every mutating RPC must carry.
 * The passphrase is set only by a terminal command on the host, never over RPC: with none set everything is refused.
 */
export const Grant = z.string().min(20).max(200);

export const GateStatus = z.object({
  configured: z.boolean(),
  /** ISO instant the passphrase was set; null when none is set yet. */
  setAt: z.string().nullable(),
  /** epoch ms; the gate refuses every unlock until then. */
  lockedUntil: z.number().nullable(),
  /** The terminal command (on the host, outside any agent) that sets or changes the passphrase. */
  setCommand: z.string(),
  /** How the Human resets a passphrase they did not set or forgot, on the host that serves this UI. */
  resetHint: z.string(),
});
export type GateStatus = z.infer<typeof GateStatus>;

export const GateGrant = z.object({ grant: Grant, expiresAt: z.number() });
export type GateGrant = z.infer<typeof GateGrant>;

export const gateStatus = defineRpc({
  name: "accounts.gate.status",
  input: z.object({}),
  output: GateStatus,
});
export const gateUnlock = defineRpc({
  name: "accounts.gate.unlock",
  input: z.object({ passphrase: z.string().min(1).max(256) }),
  output: GateGrant,
});
export const gateLock = defineRpc({
  name: "accounts.gate.lock",
  input: z.object({ grant: Grant }),
  output: z.object({}),
});

/* ---------- login ---------- */

export const LoginState = z.enum([
  "starting",
  /** The Human opens `url`, signs in and pastes the code the page shows (claude). */
  "awaiting-code",
  /** The Human opens `url` and types `userCode` there; nothing to paste back (codex). */
  "awaiting-device",
  "finishing",
  "done",
  "failed",
  "cancelled",
  "expired",
]);
export type LoginState = z.infer<typeof LoginState>;

/** Nothing here is a credential: the URL carries a PKCE challenge, the user code is a device-flow display code. */
export const LoginStatus = z.object({
  sessionId: z.string(),
  harness: Harness,
  id: AccountId,
  state: LoginState,
  url: z.string().nullable(),
  userCode: z.string().nullable(),
  /** epoch ms the session is killed unless finished. */
  expiresAt: z.number(),
  /** A fixed, token-free sentence. */
  error: z.string().nullable(),
});
export type LoginStatus = z.infer<typeof LoginStatus>;

export const loginStart = defineRpc({
  name: "accounts.login.start",
  input: z.object({
    grant: Grant,
    harness: Harness,
    id: AccountId,
    label: z.string().min(1).max(80).optional(),
  }),
  output: LoginStatus,
});
export const loginStatus = defineRpc({
  name: "accounts.login.status",
  input: z.object({ grant: Grant, sessionId: z.string() }),
  output: LoginStatus,
});
/** `code` goes to the harness login process's stdin and nowhere else. */
export const loginSubmit = defineRpc({
  name: "accounts.login.submit",
  input: z.object({ grant: Grant, sessionId: z.string(), code: z.string().min(1).max(4096) }),
  output: LoginStatus,
});
export const loginCancel = defineRpc({
  name: "accounts.login.cancel",
  input: z.object({ grant: Grant, sessionId: z.string() }),
  output: LoginStatus,
});
