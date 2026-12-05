import { copyFile, mkdir, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { assertNoLinks } from "../server/profile-integrity.mjs";
import { projectRoot } from "./profiles.mjs";

const MANAGED = ["AGENTS.md", "CLAUDE.md"];
const PROJECTS = "# Projects on this host\n\n| Project | Repo | Note |\n|---|---|---|\n";

/** The directory for a Director/HQ that runs several projects: beside the Alliance home (`~/alliance-workspace`). */
export const hqWorkspacePath = (home) => join(dirname(home), "alliance-workspace");
export const directorWorkspacePath = hqWorkspacePath;

/** Deep technical reports directory under Alliance home (`~/.alliance-work/reports/`). */
export const reportsDirPath = (home) => join(resolve(home), "reports");

/** Ensure `<allianceHome>/reports/` exists owner-only (0700) without following symlinks. */
export async function ensureReportsDir(home) {
  const dir = reportsDirPath(home);
  await assertNoLinks(dir);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  return dir;
}

/**
 * Creates the Director/HQ workspace's fixed layout. The rules files are Alliance's and are rewritten on every
 * install; PROJECTS.md, notes/ and reports/ are the Human's and Director's, created once and never touched again.
 */
export async function bootstrapHqWorkspace(directory, root = projectRoot) {
  for (const name of ["notes", "reports"]) await mkdir(join(directory, name), { recursive: true });
  for (const name of MANAGED) await copyFile(join(root, "room/hq-workspace", name), join(directory, name));
  await writeFile(join(directory, "PROJECTS.md"), PROJECTS, { flag: "wx" }).catch((error) => {
    if (error.code !== "EEXIST") throw error;
  });
  return directory;
}
export const bootstrapDirectorWorkspace = bootstrapHqWorkspace;
