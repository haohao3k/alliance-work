import type { RoleName } from "./contracts";

const labels: Record<RoleName, string> = {
  director: "director",
  hq: "hq",
  supervisor: "sup",
  lead: "lead",
  peer: "peer",
  lens: "lens",
};

/** Display text only: never used as an identity, path, ownership or launch key. */
function compact(value: string, limit: number): string {
  const clean = value
    .replace(/[\p{Cc}\p{Cf}]/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  if (clean.length <= limit) return clean;
  let prefix = "";
  for (const point of clean) {
    if (prefix.length + point.length >= limit) break;
    prefix += point;
  }
  return `${prefix}…`;
}

/** A workspace carries one scientist from the kind of work it was last given. Dead scientists only. */
export const scientists = {
  security: ["Turing", "Rejewski", "Kerckhoffs", "Al-Kindi"],
  network: ["Shannon", "Maxwell", "Faraday", "Tesla", "Hertz"],
  debug: ["Feynman", "Hopper", "Pasteur", "Snow"],
  research: ["Curie", "Darwin", "Galileo", "Kepler", "Hubble"],
  backend: ["von Neumann", "Lovelace", "Babbage", "Dijkstra"],
  data: ["Gauss", "Bayes", "Laplace", "Nightingale"],
  algorithm: ["Euler", "Noether", "Ramanujan", "Gödel"],
  design: ["Da Vinci", "Huygens", "Alhazen"],
  docs: ["Sagan", "Copernicus", "Lê Quý Đôn"],
  release: ["Einstein", "Newton", "Tạ Quang Bửu", "Trần Đại Nghĩa"],
} as const;
export type WorkKind = keyof typeof scientists;
export const workKinds = Object.keys(scientists) as [WorkKind, ...WorkKind[]];
const everyScientist = new Set<string>(Object.values(scientists).flat());

/** The parts of a title Alliance wrote as `Scientist · project — task`; null for any other title. */
export function namedWorkspace(title: string): { scientist: string; project: string; task: string } | null {
  const match = /^(.+?) · (.+?)(?: — (.*))?$/u.exec(title.trim());
  if (!match || !everyScientist.has(match[1])) return null;
  return { scientist: match[1], project: match[2], task: match[3] ?? "" };
}

/** Keep project identity separate from task text, including already formatted titles. */
export function projectName(value: string): string {
  const formatted = /^\[(?:director|hq|sup|supervisor|lead|peer|lens|team)\]\s*\[([^\]]+)\]/iu.exec(value);
  return (
    compact((formatted?.[1] ?? namedWorkspace(value)?.project ?? value).replace(/[[\]]/gu, " "), 48) ||
    "Project"
  );
}

/**
 * The title for a workspace given new work. The scientist stays while the kind of work stays;
 * otherwise the first one of the new kind that no other workspace carries. A title Alliance did
 * not write belongs to the Human and is refused.
 */
export function renamedWorkspace(current: string, kind: WorkKind, task: string, others: string[]): string {
  const named = namedWorkspace(current);
  if (!named && !/^\[team\]\s*\[[^\]]+\]$/iu.test(current.trim()))
    throw new Error("The Human named this workspace; its title is kept.");
  const pool: readonly string[] = scientists[kind];
  const taken = new Set(others.map((title) => namedWorkspace(title)?.scientist));
  const scientist =
    named && pool.includes(named.scientist)
      ? named.scientist
      : (pool.find((name) => !taken.has(name)) ?? pool[0]);
  const summary = compact(task, 40);
  return `${scientist} · ${projectName(current)}${summary ? ` — ${summary}` : ""}`;
}

export function workspaceTitle(project: string): string {
  return `[team] [${projectName(project)}]`;
}

export function agentTitle(project: string, role: RoleName, task = "", knownProjects: string[] = []): string {
  let summary = (task.split(/\r?\n/u).find((line) => line.trim()) ?? "").replace(/^\s*#{1,6}\s+/u, "").trim();
  const formatted = /^\[(?:director|hq|sup|supervisor|lead|peer|lens)\]\s*\[([^\]]+)\]\s*(.*)$/iu.exec(
    summary,
  );
  let name = projectName(formatted?.[1] ?? project);
  if (formatted) summary = formatted[2];
  else {
    summary = summary.replace(
      /^(?:\[(?:director|hq|sup|supervisor|lead|peer|lens)\]|(?:director|hq|supervisor|lead|peer|lens)\s*[·|:–-])\s*/iu,
      "",
    );
    const candidates = [...new Set([name, ...knownProjects.map(projectName)])].sort(
      (a, b) => b.length - a.length,
    );
    const match = candidates.find(
      (candidate) =>
        summary === candidate ||
        (summary.startsWith(candidate) && /^[\s·|:–-]/u.test(summary.slice(candidate.length))),
    );
    if (match) {
      name = match;
      summary = summary
        .slice(match.length)
        .replace(/^[\s·|:–-]+/u, "")
        .replace(/^(?:Director|HQ|Supervisor|Lead|Peer|Lens)(?:\s*[·|:–-]\s*|$)/iu, "");
    }
  }
  const named = namedWorkspace(project);
  if (named && name === projectName(project)) {
    if (summary.startsWith(named.scientist))
      summary = summary.slice(named.scientist.length).replace(/^[\s—–-]+/u, "");
    return `[${labels[role]}] ${named.scientist}${summary ? ` — ${compact(summary, 60)}` : ""}`;
  }
  return `[${labels[role]}] [${name}]${summary ? ` ${compact(summary, 60)}` : ""}`;
}

/** Paseo requires a title on create_agent; only the roles that create agents are told how to name them. */
export function namingInstruction(role: RoleName): string {
  if (role !== "director" && role !== "hq" && role !== "lead") return "";
  return "Title each agent you create with its purpose, a few words in the Human's language; Alliance adds the role and the workspace name.";
}

/** Any member may name the workspace; the kind of work picks the scientist. */
export const workspaceNamingInstruction = `When the Human gives this workspace new work, name it: alliance-work room name --kind ${workKinds.join("|")} "the work, a few words in the Human's language".`;
