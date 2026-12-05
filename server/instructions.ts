import { isDirectorRole } from "../shared/contracts";
import type { MemberRecord } from "./store";

const BEGIN = "<!-- alliance-work:instructions -->";
const END = "<!-- /alliance-work:instructions -->";

// Native scheduled agents may inherit their parent's systemPrompt. Replace only our
// leading generated block, retaining any caller-supplied instructions after it.
export function composeInstruction(roleInstruction: string, inherited = "") {
  let remaining = inherited;
  if (remaining.startsWith(BEGIN)) {
    const boundary = remaining.indexOf(END);
    if (boundary < 0) throw new Error("Incomplete Alliance instruction block");
    remaining = remaining.slice(boundary + END.length).trimStart();
  }
  return `${BEGIN}\n${roleInstruction}\n${END}\n\n${remaining}`;
}

/** What a natively created member's assignment record says until its first turn ends. */
export const REQUEST_UNKNOWN =
  "Initial chat text is not exposed by Paseo's create hook; this record does not invent it.";
const REQUEST_CHARS = 64 * 1024;

/**
 * The assignment record with the member's first prompt in place of the line that says it is unknown.
 * Undefined when that line is gone: the prompt is already there, or the owner wrote the record over.
 */
export function withFirstPrompt(record: string, turnId: string | null, text: string) {
  if (!record.includes(REQUEST_UNKNOWN)) return undefined;
  const kept =
    text.length > REQUEST_CHARS
      ? `${text.slice(0, REQUEST_CHARS)}\n[cut after ${REQUEST_CHARS} characters; the native chat has the rest]`
      : text;
  return record.replace(
    REQUEST_UNKNOWN,
    () => `## First prompt (verbatim, turn ${turnId ?? "unknown"})\n\n${kept}`,
  );
}

/**
 * The native assignment record with its leading `Owner:` header line updated to `ownerId` (or "Human").
 * Anchored strictly at byte 0 so any `Owner:` text inside the verbatim brief body is never touched.
 * Undefined when the header is absent or already matches.
 */
export function withAssignmentOwner(record: string, ownerId: string | null) {
  const match = /^(# Native assignment [^\n]+\n\n)Owner: ([^\n]+)(\nAgent: )/m.exec(record);
  if (match?.index !== 0) return undefined;
  const nextOwner = ownerId ?? "Human";
  if (match[2] === nextOwner) return undefined;
  return `${match[1]}Owner: ${nextOwner}${match[3]}${record.slice(match[0].length)}`;
}

export function effortFloorNotice(role: string, model: string, effort: string) {
  return `Effort mismatch: ${role} is running ${model} at "${effort}" effort (below "high" floor). Ask your owner or the Human to raise effort to "high" or higher before making governance or architecture decisions.`;
}

/**
 * What the next Alliance prompt says to a member whose context was compacted since Alliance last told
 * it (a summary replaced what it knew, and the durable records did not change) or whose owner effort
 * dropped below the "high" floor. Empty otherwise.
 */
export function regrounding(
  member: Pick<MemberRecord, "id" | "role" | "assignment" | "compactions"> &
    Partial<Pick<MemberRecord, "effortWarning">>,
) {
  const notices: string[] = [];
  const compactions = member.compactions;
  if (compactions && !compactions.told) {
    const owner = isDirectorRole(member.role) || member.role === "lead";
    notices.push(
      `Your context was compacted (${compactions.count} time${compactions.count === 1 ? "" : "s"} in this session): what you remember of earlier turns is a summary. Before you decide anything, read ${member.assignment}${owner ? ", your requirement table" : ""} and alliance-work obligations list --owner ${member.id} (returns active P0 and current-milestone obligations only; dormant >24h and backlog items stay excluded unless --all is passed).${owner && compactions.count >= 2 ? " At the next milestone boundary hand the outcome to a fresh session with that table and the open decisions, instead of carrying on from summaries." : ""}`,
    );
  }
  const effortWarning = member.effortWarning;
  if (effortWarning && !effortWarning.told) notices.push(effortWarning.message);
  return notices.join("\n");
}
