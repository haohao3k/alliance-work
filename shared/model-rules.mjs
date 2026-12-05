// Shared with the plain-Node operations CLI; model IDs may carry a Pi backend prefix.

/** Hard rule on model choice: AGY runs Gemini only (excludes claude-* and gpt-oss*). */
export const allowedModel = (harness, model) =>
  harness !== "agy" || !/(?:^|\/)(?:claude-|gpt-oss)[^/]*$/i.test(model);

export const refusedModel = (model) =>
  `AGY excludes claude-* and gpt-oss* models; ${model} is refused for every role. Choose another live-catalog model.`;

// Fallback economical models when routing.json omits a harness default: first live-catalog match wins.
const ECONOMICAL = {
  claude: ["claude-sonnet-5-5"],
  codex: ["gpt-6.2-sol", "gpt-6.1-sol"],
  agy: ["gemini-4-hydrogen-medium", "gemini-4-hydrogen-high", "gemini-4-argon-medium"],
  pi: [
    "cpa/glm-5.3-flash",
    "openai/gpt-6.2-sol",
    "openai/gpt-6.1-sol",
    "openai-codex/gpt-6.2-sol",
    "openai-codex/gpt-6.1-sol",
    "anthropic/claude-sonnet-5-5",
  ],
  devin: [],
};

/** @param {string} harness @param {string[]} ids live catalog model IDs @param {string[]} [preferred] */
export const economicalModel = (harness, ids, preferred) => {
  const candidates = [...(preferred ?? []), ...(ECONOMICAL[harness] ?? [])];
  return candidates.find((id) => ids.includes(id) && allowedModel(harness, id));
};

/** The economical model to name in a replacement suggestion when no catalog is at hand. */
export const economicalModelOf = (harness) => ECONOMICAL[harness]?.[0];

/** Model family used to guarantee cross-family challenge Lenses (independent reasoning lineages). */
export function modelFamily(harness, model) {
  const leaf = String(model ?? "")
    .trim()
    .split("/")
    .at(-1)
    ?.toLowerCase();
  if (leaf) {
    if (/^(gpt-|o[134]-|o[134]$|codex)/.test(leaf)) return "openai";
    if (/^claude-/.test(leaf)) return "anthropic";
    if (/^gemini-/.test(leaf)) return "google";
    if (/^glm-/.test(leaf)) return "glm";
    if (/^deepseek-/.test(leaf)) return "deepseek";
    if (/^qwen/.test(leaf)) return "qwen";
    if (/^grok/.test(leaf)) return "xai";
    if (/^kimi/.test(leaf)) return "moonshot";
    if (/^minimax/.test(leaf)) return "minimax";
    if (/^devin/.test(leaf)) return "cognition";
  }
  if (harness === "codex") return "openai";
  if (harness === "claude") return "anthropic";
  if (harness === "agy") return "google";
  if (harness === "devin") return "cognition";
  return harness || "unknown";
}

/** Roles whose omitted effort defaults to "high" whenever the model catalog offers it. */
export const HIGH_EFFORT_ROLES = new Set(["director", "hq", "lead", "lens"]);
/** Owner roles that should not silently run below the "high" thinking effort floor after hot-swap. */
export const OWNER_HIGH_EFFORT_ROLES = new Set(["director", "hq", "lead"]);
/** Thinking option IDs strictly below "high". */
export const BELOW_HIGH_EFFORTS = new Set(["off", "none", "minimal", "low", "medium"]);
/** Shared auto-compaction context ceiling applied across Claude, Codex, and Pi harnesses. */
export const contextTokenLimit = 300_000;
/** @param {string} role @param {string | null | undefined} effort */
export const isBelowEffortFloor = (role, effort) =>
  OWNER_HIGH_EFFORT_ROLES.has(role) &&
  typeof effort === "string" &&
  BELOW_HIGH_EFFORTS.has(effort.trim().toLowerCase());
