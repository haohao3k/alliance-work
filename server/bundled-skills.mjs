import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { bundledSkills } from "../shared/bundled-skill-catalog.mjs";
import { projectSkills, readSkillDirectory, skillDigest, skillMetadata } from "./project-skills.mjs";

export async function bundledSkillCatalog() {
  return structuredClone(bundledSkills);
}

export async function readBundledSkillCatalog(root) {
  const local = JSON.parse(await readFile(join(root, "room/skills.json"), "utf8"));
  const result = [];
  for (const [name, roles] of Object.entries(local.skills)) {
    const body = await readFile(join(root, "room/skills", name, "SKILL.md"), "utf8");
    result.push({ name, roles, source: "Alliance", description: skillMetadata(body).description });
  }
  return result.sort((a, b) => a.name.localeCompare(b.name));
}

// One selection path for native launchers and Alliance's instruction catalog.
export async function effectiveSkills(cwd, profile) {
  const project = await projectSkills(cwd);
  const disabled = new Set(project.disabledBundled);
  const bundled = [];
  for (const directory of profile.skillDirectories) {
    const name = directory.split(/[\\/]/).at(-1);
    if (!disabled.has(name)) bundled.push({ ...(await readSkillDirectory(directory)), bundled: true });
  }
  const skills = [...bundled, ...project.skills];
  return { ...project, skills, digest: skillDigest(skills, project.disabledBundled) };
}
