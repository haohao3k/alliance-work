/**
 * Appends top-level `degradedSupervisors` and `stalledMembers` summaries to
 * `alliance-work status` output for non-archived members. Omitted when empty and never mutates
 * `lifecycleSummary.needsHuman`.
 */
export function withStatusHealth(result) {
  if (!result || typeof result !== "object" || Array.isArray(result) || !Array.isArray(result.members))
    return result;
  const degraded = result.members
    .filter((member) => !member.archived && member.supervisorHealth)
    .map((member) => ({
      agentId: member.id,
      roomId: member.roomId,
      kind: member.supervisorHealth.kind,
      since: new Date(member.supervisorHealth.since).toISOString(),
      detail: member.supervisorHealth.detail,
    }));
  const stalled = result.members
    .filter((member) => !member.archived && member.stall)
    .map((member) => ({
      agentId: member.id,
      roomId: member.roomId,
      role: member.role,
      turnId: member.stall.turnId,
      kind: member.stall.kind,
      since: new Date(member.stall.since).toISOString(),
      detail: member.stall.detail,
    }));
  return {
    ...result,
    ...(degraded.length ? { degradedSupervisors: degraded } : {}),
    ...(stalled.length ? { stalledMembers: stalled } : {}),
  };
}
