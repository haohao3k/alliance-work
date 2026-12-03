import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { temporary } from "./temp";

export async function scratchFixture() {
  const root = await temporary("alliance-scratch-");
  const scratchRoot = join(root, "var-tmp");
  const home = join(root, "home");
  await mkdir(home, { recursive: true });
  await mkdir(scratchRoot);
  return { root, home, env: { ALLIANCE_SCRATCH_ROOT: scratchRoot } as NodeJS.ProcessEnv, scratchRoot };
}
