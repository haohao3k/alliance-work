export function responsibleOwner(member: {
  parentId: string | null;
  ownership?: { ownerId: string | null };
}) {
  return member.ownership ? member.ownership.ownerId : member.parentId;
}

/** The harness of an Alliance provider alias (alliance-claude-peer → claude), or null. */
export const harnessOf = (provider: string) =>
  /^alliance-(codex|claude|pi|devin|agy)-/.exec(provider)?.[1] ?? null;

/** Not working: a finished session is idle, and closed once Paseo unloads it (e.g. after a restart). */
export const atRest = (status: string) => status === "idle" || status === "closed";

/**
 * Whether a plugin prompt may be sent now. Paseo loads a closed session when it receives a prompt,
 * so idle and closed agents qualify; an archived one would be restored by the send, a pending
 * permission must be answered first, and a provider that cannot load refuses the prompt.
 */
export function deliverable(agent: {
  status: string;
  archivedAt?: string | null;
  pendingPermissions?: readonly unknown[] | null;
  providerUnavailable?: boolean;
}) {
  return (
    atRest(agent.status) &&
    !agent.archivedAt &&
    !agent.pendingPermissions?.length &&
    !agent.providerUnavailable
  );
}

export type OwnerAgent = { id: string; title: string; status: string; archived: boolean };
export function ownerState(id: string | null, agents: readonly OwnerAgent[]) {
  if (!id) return { ownerId: null, ownerLabel: "Human", ownerStatus: "human" };
  const agent = agents.find((a) => a.id === id);
  const available =
    agent &&
    !agent.archived &&
    ["idle", "running", "starting", "initializing", "awaiting_permission"].includes(agent.status);
  return {
    ownerId: id,
    ownerLabel: agent?.title || id,
    ownerStatus: available ? "available" : "needs-owner",
  };
}

export function acceptanceLabel(value: {
  decision: string;
  kind?: string | null;
  lastOutcome?: string | null;
}) {
  if (value.decision === "accepted") return `Accepted ${value.kind || "scope unspecified"}`;
  if (value.decision === "rejected") return "Rejected";
  if (value.decision === "closed") return "Closed";
  return value.lastOutcome === "completed" ? "Turn finished · awaiting acceptance" : "Not accepted";
}

/**
 * Whether a limit on `limited` (the account the limited turn ran on) leaves a member alone. Only
 * a member known to run a different named account is released. An unknown account, an unrecorded
 * limit account or `legacy` (a role's own login, which may be the same subscription) stay held:
 * that is how every Claude limit held before accounts were recorded. Every provisioned Claude account
 * is named. Other harnesses have no accounts.
 */
export function apartFromLimit(
  harness: string | null,
  limited: string | undefined,
  running: readonly string[] | undefined,
) {
  if (limited === undefined || running === undefined || running.length === 0) return false;
  return (
    harness === "claude" &&
    limited !== "legacy" &&
    running.every((account) => account !== "legacy" && account !== limited)
  );
}

/** The accounts a member's next prompt can run under, or undefined when unknown (that member is held by every limit). */
export function accountsOf(
  member: { provider: string; claudeAccounts?: string[]; claudeAccount?: string } | null | undefined,
) {
  if (harnessOf(member?.provider ?? "") !== "claude") return undefined;
  if (member?.claudeAccounts?.length) return member.claudeAccounts;
  return member?.claudeAccount ? [member.claudeAccount] : undefined;
}

/** Whether a harness's limits can be scoped to the account that hit them. */
export const accountScoped = (harness: string | null, account: string | undefined) =>
  account !== undefined && account !== "legacy" && (harness === "codex" || harness === "claude");

/**
 * How long a member is held by recorded limits when its pool/binding rule names the accounts its next
 * open may use (`eligible`): only while EVERY one of them is limited, and then until the earliest of
 * those resets. A limit without an attributed account holds every member of the harness, as before.
 * Null = not held.
 */
export function heldByLimits(
  limits: readonly { account?: string; until: number }[],
  eligible: readonly string[],
) {
  const unscoped = limits.filter((l) => l.account === undefined).map((l) => l.until);
  let until = unscoped.length ? Math.max(...unscoped) : null;
  const resets = eligible.map((account) => {
    const mine = limits.filter((l) => l.account === account).map((l) => l.until);
    return mine.length ? Math.max(...mine) : null;
  });
  if (resets.length && resets.every((r) => r !== null)) {
    const free = Math.min(...(resets as number[]));
    until = until === null ? free : Math.max(until, free);
  }
  return until;
}
