import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { access, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { promisify } from "node:util";
import { CODEX_MIN_VERSION } from "../shared/role-tools.mjs";
import { loadManifest } from "./profiles.mjs";

const execFileAsync = promisify(execFile);
const wellKnown = () => ["/opt/homebrew/bin", "/usr/local/bin", join(homedir(), ".local/bin")];

/** @returns {number[] | null} the first x.y.z in the text */
export function parseVersion(text) {
  const found = /(\d+)\.(\d+)\.(\d+)/.exec(text ?? "");
  return found ? [Number(found[1]), Number(found[2]), Number(found[3])] : null;
}
export const compareVersions = (a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
export const isOlderThanMinimum = (version) => compareVersions(version, parseVersion(CODEX_MIN_VERSION)) < 0;

/** The version a binary reports, or null when it fails, hangs past the bound or prints none. */
export async function binaryVersion(executable, timeout = 5000) {
  try {
    const { stdout } = await execFileAsync(executable, ["--version"], { timeout, killSignal: "SIGKILL" });
    return parseVersion(stdout);
  } catch {
    return null;
  }
}

async function executableAt(path) {
  try {
    await access(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** `codex` in every search directory, in order: this Node's bin, the caller's PATH, then well-known dirs. */
async function codexCandidates(env) {
  const dirs = [dirname(process.execPath), ...(env.PATH ?? "").split(":"), ...wellKnown()].filter(Boolean);
  const seen = new Set();
  const found = [];
  for (const dir of dirs) {
    const path = resolve(dir, "codex");
    if (seen.has(path) || !(await executableAt(path))) continue;
    seen.add(path);
    found.push(path);
  }
  return found;
}

/** `<home>/executables.json` → `{"codex": "/absolute/path"}`: the one way to pin a harness executable. */
export async function configuredExecutable(home, name) {
  const config = await readFile(join(home, "executables.json"), "utf8")
    .then(JSON.parse)
    .catch((error) => {
      if (error.code === "ENOENT") return {};
      throw new Error(`Cannot read ${join(home, "executables.json")}: ${error.message}`);
    });
  const path = config?.[name];
  if (path === undefined) return undefined;
  if (typeof path !== "string" || !isAbsolute(path) || !(await executableAt(path)))
    throw new Error(`${join(home, "executables.json")}: ${name} must be an absolute executable path.`);
  return path;
}

/**
 * The codex the manifest records. A pin in `executables.json` wins. Otherwise the newest version
 * among the installed profiles' own codex and every `codex` on the search path (ties keep the
 * earlier, so a recorded executable is never swapped for an equal one, and never for an older
 * one). A candidate whose `--version` fails or hangs is skipped; when none reports a version the
 * first one found is kept, as before.
 * @returns {Promise<{executable: string, version: number[] | null, pinned: boolean, warning?: string}>}
 */
export async function resolveCodex(home, { env = process.env, timeout = 5000 } = {}) {
  const pinned = await configuredExecutable(home, "codex");
  const manifest = await loadManifest(home).catch(() => null);
  const recorded = [
    ...new Set(
      Object.values(manifest?.profiles ?? {})
        .filter((profile) => profile.harness === "codex" && typeof profile.executable === "string")
        .map((profile) => profile.executable),
    ),
  ];
  const paths = pinned ? [pinned] : [...new Set([...recorded, ...(await codexCandidates(env))])];
  const found = (
    await Promise.all(
      paths.map(async (path) =>
        (await executableAt(path)) ? { path, version: await binaryVersion(path, timeout) } : null,
      ),
    )
  ).filter(Boolean);
  const running = found.filter((candidate) => candidate.version);
  let best = running[0];
  for (const candidate of running) if (compareVersions(candidate.version, best.version) > 0) best = candidate;
  const chosen = best ?? found[0];
  if (!chosen) throw new Error("codex is missing from PATH. Install the native harness, then rerun setup.");
  return {
    executable: chosen.path,
    version: chosen.version,
    pinned: !!pinned,
    ...(chosen.version && isOlderThanMinimum(chosen.version)
      ? { warning: codexWarning(chosen.path, chosen.version) }
      : {}),
  };
}

export const codexWarning = (executable, version) =>
  `Codex ${version.join(".")} at ${executable} is older than ${CODEX_MIN_VERSION}, which Alliance's role tools need. Run \`npm i -g @openai/codex@latest\` in the Node directory the launcher uses, then \`alliance-work setup --refresh\`. Pin another copy in <home>/executables.json.`;

/** Doctor's view: the codex the manifest records, with the same warning. */
export async function recordedCodexFinding(manifest) {
  const executables = [
    ...new Set(
      Object.values(manifest?.profiles ?? {})
        .filter((profile) => profile.harness === "codex")
        .map((profile) => profile.executable),
    ),
  ];
  const findings = [];
  for (const executable of executables) {
    const version = await binaryVersion(executable);
    findings.push({
      check: "codex-version",
      ok: true,
      executable,
      version: version?.join(".") ?? null,
      required: CODEX_MIN_VERSION,
      ...(version && isOlderThanMinimum(version) ? { warning: codexWarning(executable, version) } : {}),
    });
  }
  return findings;
}
