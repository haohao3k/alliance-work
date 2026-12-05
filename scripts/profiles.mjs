import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename, rmdir, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { seedModelRouting, seedRoutingConfig } from "../server/model-routing.mjs";
import {
  assertNoLinks,
  codexTrust,
  managedDigest,
  nativePiSettingsFile,
  nativeTrustFile,
  preservePiPreferences,
} from "../server/profile-integrity.mjs";
import { paseoToolPolicy } from "../shared/role-tools.mjs";
import { assembleRolePrompt } from "../shared/slp.mjs";
import { contextTokenLimit } from "./context-policy.mjs";
import { devinConfig } from "./devin-profile.mjs";
import { bundledPi } from "./pi-runtime.mjs";

export { assertNoLinks, digest, managedDigest, verifyProfile } from "../server/profile-integrity.mjs";

// Native account sync must not populate a managed role with daily/cloud integrations, and Codex's
// own goal loop would continue a turn outside Alliance's checkpoints and wakeups.
export const codexIsolationFeatures = {
  apps: false,
  goals: false,
  plugins: false,
  remote_plugin: false,
  tool_suggest: false,
};
export const roles = ["director", "hq", "supervisor", "lead", "peer", "lens"];
export const harnesses = ["codex", "claude", "pi"];
export const projectRoot = fileURLToPath(new URL("../", import.meta.url));
/** @typedef {{harness:string,role:string,home:string,osHome:string,executable:string,files:Record<string,string>,skillDirectories:string[],skillEntries:string[],extensionPaths:string[]}} Profile */
export async function atomicWrite(path, value) {
  await assertNoLinks(path);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomUUID()}.tmp`;
  await writeFile(temporary, value, { mode: 0o600, flag: "wx" });
  await rename(temporary, path);
}
export async function loadManifest(home) {
  await assertNoLinks(home);
  return JSON.parse(await readFile(join(home, "profiles.json"), "utf8"));
}
/** @param {{home: string, executables: Record<string,string>, isolatedRoot?: string, root?: string}} options */
export async function prepareProfiles({ home, executables, isolatedRoot = undefined, root = projectRoot }) {
  home = resolve(home);
  root = resolve(root);
  if (!isAbsolute(home)) throw new Error("Alliance home must be absolute");
  await assertNoLinks(home);
  const prior = await loadManifest(home).catch((e) => {
    if (e.code === "ENOENT") return null;
    throw e;
  });
  isolatedRoot ??= prior?.isolatedRoot;
  const pi = await bundledPi(root);
  const writes = new Map();
  const removals = [];
  const ownership = await readFile(join(root, "room/policies/agent-ownership.md"), "utf8");
  const operating = await readFile(join(root, "room/policies/operating-contract.md"), "utf8");
  // Releases before 0.1.19 have no owner duties and give every role the same policies. Rollback
  // builds their profiles with this code, so a root without the file keeps that assembly.
  const ownerDuties = await readFile(join(root, "room/policies/owner-duties.md"), "utf8").catch((e) => {
    if (e.code === "ENOENT") return null;
    throw e;
  });
  const laws = await readFile(join(root, "room/policies/engineering-laws.md"), "utf8");
  // Releases before 0.1.19 give every role a model policy instead of owner duties; rolling back to one
  // rebuilds that assembly from its own root, which may lack the file.
  const legacyPolicies =
    ownerDuties === null
      ? await readFile(join(root, "room/policies/model-selection.md"), "utf8").then(
          (text) => `${text}\n\n`,
          (e) => {
            if (e.code === "ENOENT") return "";
            throw e;
          },
        )
      : "";
  const localSkills = [];
  const collect = async (directory) => {
    for (const name of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, name.name);
      if (name.isDirectory()) await collect(path);
      else if (name.isFile()) localSkills.push(path);
      else throw new Error(`Unsupported bundled skill: ${path}`);
    }
  };
  await collect(join(root, "room/skills"));
  const catalog = await readFile(join(root, "room/skills.json"), "utf8")
    .then(JSON.parse)
    .catch((error) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
  // Rollback to a release without a catalog preserves its original all-role local skills.
  if (catalog) {
    if (
      catalog.version !== 1 ||
      !catalog.skills ||
      typeof catalog.skills !== "object" ||
      Array.isArray(catalog.skills)
    )
      throw new Error("Invalid bundled skill catalog");
    const names = new Set(localSkills.map((path) => relative(join(root, "room/skills"), path).split("/")[0]));
    for (const name of names) {
      if (
        !Object.hasOwn(catalog.skills, name) ||
        !localSkills.includes(join(root, "room/skills", name, "SKILL.md"))
      )
        throw new Error(`Bundled skill missing from catalog or missing SKILL.md: ${name}`);
    }
    for (const [name, selectedRoles] of Object.entries(catalog.skills)) {
      if (
        !names.has(name) ||
        !Array.isArray(selectedRoles) ||
        !selectedRoles.length ||
        new Set(selectedRoles).size !== selectedRoles.length ||
        selectedRoles.some((role) => !roles.includes(role))
      )
        throw new Error(`Invalid bundled skill catalog entry: ${name}`);
    }
  }
  /** @type {Record<string, Profile>} */
  const profiles = {};
  if (executables.devin && process.platform !== "darwin")
    throw new Error("The native Devin ACP pilot is available on macOS.");
  const enabledHarnesses = [
    ...harnesses,
    ...(executables.devin ? ["devin"] : []),
    ...(executables.agy ? ["agy"] : []),
  ];
  /** @type {Record<string, Record<string, string>>} */
  const retiredLookup = { ...(prior?.retiredProfiles ?? {}) };
  let backupsScanned = false;
  const archivedHashFor = async (id, path) => {
    if (retiredLookup[id]?.[path]) return retiredLookup[id][path];
    if (backupsScanned) return undefined;
    backupsScanned = true;
    const backupRoot = join(home, "backups");
    const entries = await readdir(backupRoot, { withFileTypes: true }).catch((e) => {
      if (e.code === "ENOENT") return [];
      throw e;
    });
    const manifestKey = join(home, "profiles.json");
    for (const entry of entries
      .filter((item) => item.isDirectory())
      .map((item) => item.name)
      .sort()
      .reverse()) {
      const file = join(backupRoot, entry, "managed-files.json");
      try {
        await assertNoLinks(file);
        const data = JSON.parse(await readFile(file, "utf8"));
        const raw = data?.[manifestKey]?.bytes;
        if (typeof raw !== "string") continue;
        const past = JSON.parse(Buffer.from(raw, "base64").toString("utf8"));
        for (const [pid, prof] of Object.entries(past?.profiles ?? {})) {
          if (!retiredLookup[pid] && prof && typeof prof.files === "object" && prof.files)
            retiredLookup[pid] = prof.files;
        }
      } catch {
        // Ignore unreadable or older backup formats; ownership must still be proven by an exact hash match.
      }
    }
    return retiredLookup[id]?.[path];
  };
  for (const harness of enabledHarnesses) {
    if (!isAbsolute(executables[harness] ?? ""))
      throw new Error(`An absolute ${harness} executable is required`);
    for (const role of roles) {
      const id = `${harness}-${role}`;
      const roleHome = join(
        isolatedRoot ? resolve(isolatedRoot, harness) : join(homedir(), `.${harness}-alliance-work`),
        role,
      );
      if (prior?.profiles[id] && prior.profiles[id].home !== roleHome)
        throw new Error(`Refusing to silently move ${id}'s login/session home`);
      /** @type {Profile} */
      const profile = {
        harness,
        role,
        home: roleHome,
        osHome: join(roleHome, "os-home"),
        executable: executables[harness],
        files: {},
        skillDirectories: [],
        skillEntries: [],
        extensionPaths: harness === "pi" ? (pi?.extensions ?? []) : [],
      };
      await assertNoLinks(roleHome);

      const manage = async (path, bytes) => {
        const old = await readFile(path).catch((e) => {
          if (e.code === "ENOENT") return null;
          throw e;
        });
        const oldDigest = old ? managedDigest(profile, path, old) : null;
        const knownHash =
          prior?.profiles[id]?.files[path] ??
          (old && !prior?.profiles[id] ? await archivedHashFor(id, path) : undefined);
        if (old && oldDigest !== managedDigest(profile, path, bytes) && oldDigest !== knownHash)
          throw new Error(`Refusing to overwrite unowned file: ${path}`);
        await assertNoLinks(path);
        if (old && nativeTrustFile(profile, path)) {
          bytes =
            managedDigest(profile, path, old) === managedDigest(profile, path, bytes)
              ? old
              : Buffer.from(
                  bytes.toString().trimEnd() + "\n" + (old.toString().match(codexTrust) ?? []).join("\n"),
                );
        }
        if (old && nativePiSettingsFile(profile, path)) bytes = preservePiPreferences(bytes, old);
        writes.set(path, bytes);
        profile.files[path] = managedDigest(profile, path, bytes);
      };
      for (const file of localSkills
        .filter(
          (path) =>
            !catalog ||
            catalog.skills[relative(join(root, "room/skills"), path).split("/")[0]].includes(role),
        )
        .map((path) => ({ path: path.slice(root.length + 1) }))) {
        const bytes = await readFile(join(root, file.path));
        const relative = file.path.split("/").slice(2).join("/");
        const path = join(roleHome, "skills", relative);
        await manage(path, bytes);
        const skillDir = join(roleHome, "skills", relative.split("/")[0]);
        if (!profile.skillDirectories.includes(skillDir)) profile.skillDirectories.push(skillDir);
        if (relative.endsWith("/SKILL.md") && harness === "pi") {
          const name = relative.split("/")[0];
          const description = /^description: (.*)$/m.exec(bytes.toString())?.[1];
          if (!description) throw new Error(`Missing bundled playbook description: ${file.path}`);
          const entry = join(roleHome, "pi-skill-index", name, "SKILL.md");
          await manage(
            entry,
            `---\nname: ${name}\ndescription: ${JSON.stringify(description)}\n---\nRead and apply the bundled playbook at ${JSON.stringify(path)}. Resolve its references relative to that source file. The Alliance operating contract still applies.\n`,
          );
          profile.skillEntries.push(entry);
        }
      }
      const roleText = await readFile(join(root, "room/roles", `${role}.md`), "utf8").catch((error) => {
        if (error.code === "ENOENT" && role === "director")
          return readFile(join(root, "room/roles", "hq.md"), "utf8");
        if (error.code === "ENOENT" && role === "hq")
          return readFile(join(root, "room/roles", "director.md"), "utf8");
        throw error;
      });
      // SLP three-layer separation via shared/slp.mjs (pre-0.1.19 rollbacks keep legacy assembly).
      const instructions =
        ownerDuties === null
          ? `${ownership}\n\n${laws}\n\n${operating}\n\n${legacyPolicies}${roleText}`
          : assembleRolePrompt(
              /** @type {"director" | "hq" | "lead" | "supervisor" | "peer" | "lens"} */ (role),
              {
                ownership,
                laws,
                operating,
                ownerDuties,
                roleText,
              },
            );
      await manage(join(roleHome, "root-instructions.md"), instructions);
      if (harness === "devin") {
        const directory = join(profile.osHome, ".config/devin");
        await manage(join(directory, "AGENTS.md"), instructions);
        await manage(join(directory, "config.json"), devinConfig(root));
      }
      if (harness === "codex")
        await manage(
          join(roleHome, "config.toml"),
          `cli_auth_credentials_store = "file"\nmodel_auto_compact_token_limit = ${contextTokenLimit}\nmodel_auto_compact_token_limit_scope = "total"\n[agents]\nenabled = false\n[features]\n` +
            Object.entries(codexIsolationFeatures)
              .map(([name, value]) => `${name} = ${value}\n`)
              .join(""),
        );
      if (harness === "claude")
        await manage(
          join(roleHome, "settings.json"),
          JSON.stringify(
            {
              disableBundledSkills: true,
              syncClaudeAiSkills: false,
              syncClaudeAiPlugins: false,
              disableClaudeAiConnectors: true,
              disableWorkflows: true,
              enabledPlugins: {},
              autoCompactWindow: contextTokenLimit,
            },
            null,
            2,
          ) + "\n",
        );
      if (harness === "pi") {
        await manage(
          join(roleHome, "settings.json"),
          JSON.stringify({ packages: [], compaction: { enabled: true } }, null, 2) + "\n",
        );
        await manage(join(roleHome, "mcp.json"), '{"mcpServers":{}}\n');
      }
      profiles[id] = profile;
    }
  }
  // Validate the whole update before touching any managed file.
  for (const old of Object.values(prior?.profiles ?? {})) {
    // A harness turned off for this refresh (e.g. --no-devin or --no-agy) leaves the manifest, but
    // its role home holds the Human's logins: nothing in it is removed or checked.
    if (!enabledHarnesses.includes(old.harness)) continue;
    for (const [path, hash] of Object.entries(old.files)) {
      if (Object.values(profiles).some((profile) => path in profile.files)) continue;
      await assertNoLinks(path);
      const bytes = await readFile(path).catch((error) => {
        if (error.code === "ENOENT") return null;
        throw error;
      });
      if (bytes && managedDigest(old, path, bytes) !== hash)
        throw new Error(`Refusing to remove modified managed file: ${path}`);
      if (bytes) removals.push(path);
    }
  }
  await assertNoLinks(join(home, "reports"));
  await mkdir(join(home, "reports"), { recursive: true, mode: 0o700 });
  for (const profile of Object.values(profiles))
    await mkdir(profile.osHome, { recursive: true, mode: 0o700 });
  for (const [path, bytes] of writes) await atomicWrite(path, bytes);
  for (const path of removals) {
    await unlink(path);
    let parent = dirname(path);
    while (parent !== dirname(parent)) {
      try {
        await rmdir(parent);
      } catch {
        break;
      }
      parent = dirname(parent);
    }
  }
  await seedModelRouting(home, root);
  await seedRoutingConfig(home, root);
  const retiredProfiles = { ...(prior?.retiredProfiles ?? {}) };
  for (const [oldId, old] of Object.entries(prior?.profiles ?? {})) {
    if (!enabledHarnesses.includes(old.harness)) retiredProfiles[oldId] = old.files;
  }
  for (const id of Object.keys(profiles)) delete retiredProfiles[id];
  const manifest = {
    version: 1,
    root,
    home,
    isolatedRoot,
    profiles,
    ...(Object.keys(retiredProfiles).length ? { retiredProfiles } : {}),
  };
  await atomicWrite(join(home, "profiles.json"), JSON.stringify(manifest, null, 2) + "\n");
  const providers = Object.fromEntries(
    Object.entries(profiles).map(([id, profile]) => {
      const acp = profile.harness === "devin" || profile.harness === "agy";
      return [
        `alliance-${id}`,
        {
          extends: acp ? "acp" : profile.harness,
          ...(acp ? { options: { clientCapabilities: { terminal: false } } } : {}),
          label: `Alliance · ${profile.harness} · ${profile.role}`,
          command: [process.execPath, join(root, "scripts/launch.mjs"), home, id, ...(acp ? ["acp"] : [])],
          enabled: true,
          paseoTools: paseoToolPolicy(profile.role),
        },
      ];
    }),
  );
  await atomicWrite(join(home, "providers.json"), JSON.stringify(providers, null, 2) + "\n");
  return manifest;
}
