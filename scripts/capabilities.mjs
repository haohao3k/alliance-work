import { createHash } from "node:crypto";
import { lstat, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

const required = {
  "claude-idle-switch": [
    "server/claude-switch.ts",
    "server/claude-runtime.mjs",
    "scripts/paseo-0.16.2-idle-switch.json",
  ],
  "context-300k": ["scripts/context-policy.mjs", "scripts/pi-context-limit.mjs"],
  "slp-prompts": ["shared/slp.mjs", "room/policies/owner-duties.md", "room/roles/supervisor.md"],
  "deterministic-watcher": ["server/watcher.ts", "server/observer.ts", "server/activity-monitor.ts"],
  "durable-obligations": [
    "server/obligations.ts",
    "shared/obligations.ts",
    "room/policies/engineering-laws.md",
  ],
  "responsible-ownership": ["server/runtime.ts", "server/authority.ts", "shared/contracts.ts"],
  "fleet-deploy": ["scripts/deploy.mjs", "scripts/distribution.mjs"],
};
const roots = [
  "package.json",
  "package-lock.json",
  "paseo-plugin.json",
  "index.server.ts",
  "index.client.tsx",
  "scripts",
  "server",
  "shared",
  "client",
  "room",
  ".alliance",
];

// Source identity excludes mutable dependencies, evidence and operator data.
export async function sourceIdentity(root) {
  const files = [];
  async function walk(relative) {
    const stat = await lstat(join(root, relative));
    if (stat.isSymbolicLink()) throw new Error(`Source identity refuses symlink: ${relative}`);
    if (stat.isDirectory()) {
      for (const entry of (await readdir(join(root, relative))).sort()) await walk(`${relative}/${entry}`);
    } else if (stat.isFile()) files.push(relative);
    else throw new Error(`Unsupported source entry: ${relative}`);
  }
  for (const path of roots) await walk(path);
  const digest = createHash("sha256");
  for (const path of files.sort()) {
    const bytes = await readFile(join(root, path));
    digest.update(`${path}\0${bytes.length}\0`).update(bytes);
  }
  return digest.digest("hex");
}

export async function inspectCapabilities(root, expected) {
  /** @type {Record<string, boolean>} */
  const capabilities = {};
  for (const [name, files] of Object.entries(required)) {
    capabilities[name] = (
      await Promise.all(
        files.map(async (path) => {
          try {
            return (await lstat(join(root, path))).isFile();
          } catch {
            return false;
          }
        }),
      )
    ).every(Boolean);
  }
  const digest = await sourceIdentity(root);
  return {
    ok: Object.values(capabilities).every(Boolean) && (!expected || digest === expected),
    capabilities,
    sourceDigest: digest,
    pinned: Boolean(expected),
    matches: expected ? digest === expected : null,
  };
}
