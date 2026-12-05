/** Display recorded decision provenance; never infer a reviewer model from a target or live session. */
const text = (value) => (typeof value === "string" && value.trim() ? value.trim() : null);
const roles = ["director", "hq", "supervisor", "lead", "peer", "lens"];
const harnesses = ["codex", "claude", "pi", "devin", "agy"];

/**
 * @typedef {{kind: "ai"|"human", role: string|null, harness: string|null, model: string|null}} Actor
 * @typedef {{decisionActor?: {kind?: string, role?: string|null, harness?: string|null, model?: string|null},
 * decidedBy?: string|null, source?: {messageId?: string, timestamp?: string}}} Decision
 * @param {Decision} [record]
 * @returns {Actor}
 */
export function decisionActorOf(record = {}) {
  const actor = record.decisionActor;
  if (
    (actor?.kind === "ai" || actor?.kind === "human") &&
    (actor.role === null || roles.includes(actor.role)) &&
    (actor.harness === null || typeof actor.harness === "string") &&
    (actor.model === null || text(actor.model))
  )
    // A harness no longer run (agy) shows as unknown; the recorded role and model stay.
    return {
      kind: actor.kind,
      role: actor.role,
      harness: harnesses.includes(actor.harness) ? actor.harness : null,
      model: text(actor.model),
    };
  return { kind: record.decidedBy === null ? "human" : "ai", role: null, harness: null, model: null };
}

/** @param {Decision} [record] */
export function decisionActorLabel(record = {}) {
  const actor = decisionActorOf(record);
  if (actor.kind === "human") {
    const messageId = Number.isFinite(Date.parse(record.source?.timestamp ?? ""))
      ? text(record.source?.messageId)
      : null;
    return messageId ? `Human (message ${messageId})` : "Human";
  }
  return ["AI", actor.role?.toUpperCase(), actor.harness, actor.model ?? "unknown model"]
    .filter(Boolean)
    .join(" · ");
}

/**
 * @param {Decision & {decision?: string, decisionBy?: string|null, decisionEvidence?: string|null,
 * lastAcceptance?: (Decision & {decision?: string, evidence?: string})|null}} member
 */
export function memberDecisionActorLabel(member) {
  if (!["accepted", "rejected", "closed"].includes(member.decision)) return null;
  const last = member.lastAcceptance;
  if (
    !member.decisionActor &&
    last?.evidence &&
    last.evidence === member.decisionEvidence &&
    last.decision === member.decision
  )
    return decisionActorLabel(last);
  return decisionActorLabel({
    decisionActor: member.decisionActor,
    decidedBy: member.decisionBy === "Human" ? null : member.decisionBy,
    source: member.source,
  });
}

/** Add display labels to status without overwriting recorded authority or decision metadata. */
export function withDecisionLabels(status) {
  if (!Array.isArray(status?.members)) return status;
  return {
    ...status,
    members: status.members.map((member) => ({
      ...member,
      ...(memberDecisionActorLabel(member) ? { decisionActorLabel: memberDecisionActorLabel(member) } : {}),
      ...(member.lastAcceptance
        ? {
            lastAcceptance: {
              ...member.lastAcceptance,
              decisionActorLabel: decisionActorLabel(member.lastAcceptance),
            },
          }
        : {}),
    })),
  };
}
