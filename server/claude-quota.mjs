import { lstat, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { z } from "zod";
import { assertNoLinks } from "./profile-integrity.mjs";

const Registry = z
  .object({
    version: z.literal(1),
    accounts: z
      .array(
        z
          .object({
            id: z.string().regex(/^[\w-]{1,40}$/),
            label: z.string().max(80),
            configDir: z.string().refine(isAbsolute),
          })
          .strict(),
      )
      .max(20),
  })
  .strict();

async function privateJson(path) {
  await assertNoLinks(path);
  const info = await lstat(path);
  if (!info.isFile() || info.mode & 0o077) throw new Error("Private profile file required");
  return JSON.parse(await readFile(path, "utf8"));
}

export async function readQuotaRegistry(registry = join(homedir(), ".config/paseo/claude-accounts.json")) {
  let config;
  try {
    config = Registry.parse(await privateJson(registry));
  } catch (error) {
    if (error.code === "ENOENT") return { version: 1, accounts: [] };
    throw new Error("Invalid Claude quota registry on this host; credential contents were not logged.");
  }
  if (
    new Set(config.accounts.map((a) => a.id)).size !== config.accounts.length ||
    new Set(config.accounts.map((a) => a.configDir)).size !== config.accounts.length
  )
    throw new Error("Claude quota registry contains duplicate accounts.");
  return config;
}
