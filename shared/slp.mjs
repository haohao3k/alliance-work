/** @type {Readonly<Record<"hq" | "lead" | "supervisor" | "peer" | "lens", number>>} */
export const ROLE_WORD_BUDGETS = Object.freeze({
  hq: 2200,
  lead: 2200,
  supervisor: 1950,
  peer: 1200,
  lens: 1000,
});

/** @param {string} text */
export function countWords(text) {
  const matches = text.trim().match(/\S+/g);
  return matches ? matches.length : 0;
}

/**
 * @param {string} text
 * @param {number} maxWords
 */
export function clipWords(text, maxWords) {
  const words = text.trim().match(/\S+/g);
  if (!words || words.length <= maxWords) return text.trim();
  return `${words.slice(0, maxWords).join(" ")}\n\n[truncated to ${maxWords} words]`;
}

/**
 * Assemble the 3-layer SLP role prompt:
 * - Layer 1 (all 5 roles): agent-ownership + engineering-laws
 * - Layer 2 (all except lens): operating-contract
 * - Layer 3 (hq, lead, supervisor): owner-duties (anti-patterns, anti-bias & Demonthorn rules)
 * - Role text: roles/<role>.md
 * @param {"hq" | "lead" | "supervisor" | "peer" | "lens"} role
 * @param {{ ownership: string, laws: string, operating: string, ownerDuties: string, roleText: string }} layers
 */
export function assembleRolePrompt(role, layers) {
  const parts = [layers.ownership.trim(), layers.laws.trim()];
  if (role !== "lens") parts.push(layers.operating.trim());
  if (role === "hq" || role === "lead" || role === "supervisor") parts.push(layers.ownerDuties.trim());
  parts.push(layers.roleText.trim());
  return `${parts.join("\n\n")}\n`;
}
