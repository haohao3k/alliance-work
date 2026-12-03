import { constants } from "node:fs";
import { copyFile, mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";

const file = "model-routing.md";
const routingFile = "routing.json";

/**
 * The Human's legacy Markdown routing table in the Alliance home, else the release's default.
 * Retained for compatibility; structured live-validated routing lives in `routing.json`.
 */
export async function modelRouting(home, root) {
  for (const path of [join(home, file), join(root, "room", file)]) {
    try {
      return (await readFile(path, "utf8")).trim();
    } catch {
      /* Try the shipped default. */
    }
  }
  return "";
}

/** Read only the Human's own legacy model-routing.md in the Alliance home (empty string if absent). */
export async function readUserLegacyRouting(home) {
  try {
    return (await readFile(join(home, file), "utf8")).trim();
  } catch {
    return "";
  }
}

/** Install and update copy the default only when the Human has no file; an existing file is never touched. */
export async function seedModelRouting(home, root) {
  try {
    await mkdir(home, { recursive: true });
    await copyFile(join(root, "room", file), join(home, file), constants.COPYFILE_EXCL);
  } catch (error) {
    if (error.code !== "EEXIST" && error.code !== "ENOENT") throw error;
  }
}

/** Install and update copy default routing.json only when absent; Human edits are never overwritten. */
export async function seedRoutingConfig(home, root) {
  try {
    await mkdir(home, { recursive: true });
    await copyFile(join(root, "room", routingFile), join(home, routingFile), constants.COPYFILE_EXCL);
  } catch (error) {
    if (error.code !== "EEXIST" && error.code !== "ENOENT") throw error;
  }
}
