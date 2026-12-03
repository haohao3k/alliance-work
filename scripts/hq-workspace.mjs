import { copyFile, mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { projectRoot } from "./profiles.mjs";

const MANAGED = ["AGENTS.md", "CLAUDE.md"];
const PROJECTS = "# Projects on this host\n\n| Project | Repo | Note |\n|---|---|---|\n";

/** The directory for an HQ that runs several projects: beside the Alliance home (`~/alliance-workspace`). */
export const hqWorkspacePath = (home) => join(dirname(home), "alliance-workspace");

/**
 * Creates the HQ workspace's fixed layout. The rules files are Alliance's and are rewritten on every
 * install; PROJECTS.md, notes/ and reports/ are the Human's and HQ's, created once and never touched again.
 */
export async function bootstrapHqWorkspace(directory, root = projectRoot) {
  for (const name of ["notes", "reports"]) await mkdir(join(directory, name), { recursive: true });
  for (const name of MANAGED) await copyFile(join(root, "room/hq-workspace", name), join(directory, name));
  await writeFile(join(directory, "PROJECTS.md"), PROJECTS, { flag: "wx" }).catch((error) => {
    if (error.code !== "EEXIST") throw error;
  });
  return directory;
}
