import type { PaseoApi } from "@getpaseo/client";
import { childRoles } from "../shared/role-tools.mjs";
import { allianceProvider } from "./runtime";

// The label Paseo puts on every child it creates for a caller agent (MCP create_agent, the CLI's
// PASEO_AGENT_ID caller, a WebSocket callerAgentId). agent.open.before is the earliest hook that sees it.
const PARENT_LABEL = "paseo.parent-agent-id";

// Paseo provider id of a harness -> the Alliance harness that governs the same CLI.
const ALLIANCE_HARNESS: Record<string, string> = {
  antigravity: "agy",
  claude: "claude",
  codex: "codex",
  pi: "pi",
  devin: "devin",
};

/** The refusal for a Supervisor parent, whatever it tries to create: its allowed child roles are none. */
export const SUPERVISOR_CREATES_NOTHING =
  "The Supervisor never creates agents; ask the Director or Lead (it is read-only and reports to the Director without steering workers).";

/** The provider (and cwd when available) of the agent a new session is created for, null for a session with no parent (the Human's own). */
export async function parentProvider(
  labels: Readonly<Record<string, string>>,
  paseo: PaseoApi,
): Promise<
  { id: string; provider: string | undefined; cwd?: string } | { id: string; error: string } | null
> {
  const id = labels[PARENT_LABEL]?.trim();
  if (!id) return null;
  try {
    const agent = (await paseo.agents.ref(id).refresh())?.agent;
    return { id, provider: agent?.provider, cwd: agent?.cwd };
  } catch (error) {
    return { id, error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Why creating this session is refused, or null. An Alliance member creates children only on
 * Alliance providers: a native provider would run the Human's daily profile, outside room policy.
 * A session with no parent (the Human's own) keeps every provider.
 */
export async function nativeChildRefusal(
  request: { reason: string; provider: string; labels: Readonly<Record<string, string>> },
  paseo: PaseoApi,
): Promise<string | null> {
  if (request.reason !== "create" || allianceProvider(request.provider)) return null;
  const found = await parentProvider(request.labels, paseo);
  if (!found) return null;
  if ("error" in found)
    return `${request.provider} child refused: cannot read parent ${found.id} to check it is not an Alliance member (${found.error})`;
  const parent = found.provider ? allianceProvider(found.provider) : null;
  if (!parent) return null;
  const harness = ALLIANCE_HARNESS[request.provider] ?? "<claude|codex|pi>";
  const roles = childRoles(parent.role);
  const advice = roles.length
    ? `Create the child on ${roles.map((role) => `alliance-${harness}-${role}/<model>`).join(" or ")}.`
    : SUPERVISOR_CREATES_NOTHING;
  return `${request.provider} is refused for Alliance members: it would run the Human's own ${request.provider} profile outside room policy. ${advice}`;
}
