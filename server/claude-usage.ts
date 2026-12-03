import { homedir } from "node:os";
import { join } from "node:path";
import type { QuotaSnapshot } from "../shared/account-pools";
import { readQuotaRegistry } from "./claude-quota.mjs";
import { harnessExecutable, readClaudeQuota } from "./quota-readers";

export type ClaudeQuotaWindow = { label: string; usedPct: number; resetsAt: string | null };
export type ClaudeQuotaAccount = {
  id: string;
  label: string;
  windows: ClaudeQuotaWindow[];
  error: string | null;
};

/** The labels the usage cards have always read. */
const windowLabel = (window: QuotaSnapshot["groups"][number]["windows"][number]) =>
  window.kind === "5h"
    ? "Session (5h)"
    : window.kind === "weekly" && !window.appliesTo
      ? "Weekly"
      : (window.label ?? "Weekly");

/**
 * Quota of the Claude profiles Paseo lists, read by `claude -p /usage` (0 tokens) run with that profile's
 * own config directory: the profile's login answers for itself. No credential is read, copied or sent
 * from here (this used to read the profile's token from the OS credential store and call the usage API).
 * A profile that cannot be read is an error entry, never a full or empty window.
 */
export async function claudeQuota(
  input: {
    registry?: string;
    accountId?: string;
    /** Alliance home, for the executable a role profile runs; otherwise `claude` on PATH. */
    home?: string;
    read?: typeof readClaudeQuota;
    now?: number;
  } = {},
) {
  const registry = await readQuotaRegistry(
    input.registry ?? join(homedir(), ".config/paseo/claude-accounts.json"),
  );
  const read = input.read ?? readClaudeQuota;
  const accounts = await Promise.all(
    registry.accounts
      .filter((account: { id: string }) => !input.accountId || account.id === input.accountId)
      .map(
        async ({
          id,
          label,
          configDir,
        }: {
          id: string;
          label: string;
          configDir: string;
        }): Promise<ClaudeQuotaAccount> => {
          const base = { id, label, windows: [] as ClaudeQuotaWindow[] };
          try {
            const snapshot = await read({
              account: id,
              configDir,
              executable: await harnessExecutable(input.home ?? "/nonexistent", "claude"),
              now: input.now,
            });
            const windows = snapshot.groups
              .flatMap((group) => group.windows)
              .map((window) => ({
                label: windowLabel(window),
                usedPct: window.usedPct,
                resetsAt: window.resetsAt,
              }));
            return { ...base, windows, error: windows.length ? null : "No quota windows returned." };
          } catch {
            return { ...base, error: "Quota unavailable. Check this profile login and connectivity." };
          }
        },
      ),
  );
  return { fetchedAt: new Date(input.now ?? Date.now()).toISOString(), accounts };
}
