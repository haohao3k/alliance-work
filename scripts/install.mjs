import { readFile } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { commandClient } from "./command-client.mjs";
import { bootstrapHqWorkspace, ensureReportsDir, hqWorkspacePath } from "./hq-workspace.mjs";
import {
  ACTIVATION_SETTLE_MS,
  instanceState,
  paseo,
  reloadRegisteredPlugin,
  requireIdleSettled,
  settle,
  verifyRuntime,
} from "./paseo.mjs";
import { atomicWrite, loadManifest, projectRoot } from "./profiles.mjs";

/**
 * Recognizes a pre-ACP `alliance-agy-<role>` command written by this same Alliance installation
 * (e.g. left in `config.json` from 0.2.6 when 0.2.7–0.2.9 retired AGY), without accepting commands
 * pointing at another Alliance home or outside this installation's release roots.
 */
export function ownedLegacyAgyCommand(id, command, { home, root, previousRoot }) {
  if (!/^alliance-agy-(director|hq|supervisor|lead|peer|lens)$/.test(id)) return false;
  if (!Array.isArray(command) || command.length !== 4) return false;
  const resolvedHome = resolve(home);
  if (command[2] !== resolvedHome || command[3] !== id.slice("alliance-".length)) return false;
  if (typeof command[1] !== "string") return false;
  const script = resolve(command[1]);
  if (
    script === resolve(root, "scripts/launch.mjs") ||
    script === resolve(previousRoot, "scripts/launch.mjs")
  )
    return true;
  const rel = relative(resolve(resolvedHome, "releases"), script);
  return /^[^/\\]+\/scripts\/launch\.mjs$/.test(rel);
}

export async function install({ home, paseoHome, port = 6771, root = projectRoot, previousRoot = root }) {
  home = resolve(home);
  paseoHome = resolve(paseoHome);
  if (!Number.isInteger(Number(port)) || Number(port) < 1024 || Number(port) > 65535)
    throw new Error("Port must be an integer from 1024 to 65535.");
  await loadManifest(home);
  const providers = JSON.parse(await readFile(join(home, "providers.json"), "utf8"));
  const path = join(paseoHome, "config.json");
  const ownerPath = join(paseoHome, "alliance-instance.json");
  let config;
  try {
    config = JSON.parse(await readFile(path, "utf8"));
    const owner = JSON.parse(
      await readFile(ownerPath, "utf8").catch(() => {
        throw new Error("Existing Paseo home has no Alliance ownership marker. It was not changed.");
      }),
    );
    if (owner.allianceHome !== home) throw new Error("Paseo home belongs to another Alliance installation.");
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    config = {
      version: 1,
      daemon: {
        listen: `127.0.0.1:${port}`,
        relay: { enabled: false },
        mcp: { enabled: true, injectIntoAgents: true },
      },
      features: { webUi: { enabled: true } },
      agents: {
        providers: Object.fromEntries(
          ["codex", "claude", "pi", "antigravity", "opencode", "copilot", "omp"].map((id) => [
            id,
            { enabled: false },
          ]),
        ),
      },
    };
  }
  const installed = config.plugins?.["alliance-work"];
  if (
    installed &&
    (installed.source !== "directory" ||
      ![resolve(root), resolve(previousRoot)].includes(resolve(installed.path ?? "")))
  )
    throw new Error("Alliance plugin ID belongs to another source.");
  const existing = config.agents?.providers ?? {};
  // Removing an optional Devin or AGY pin withdraws only aliases created by this installation.
  for (const [id, entry] of Object.entries(existing)) {
    if (providers[id] || !/^alliance-(devin|agy)-(director|hq|supervisor|lead|peer|lens)$/.test(id)) continue;
    const owned =
      [previousRoot, root].some(
        (base) =>
          JSON.stringify(entry.command) ===
          JSON.stringify([
            process.execPath,
            join(base, "scripts/launch.mjs"),
            home,
            id.slice("alliance-".length),
            "acp",
          ]),
      ) || ownedLegacyAgyCommand(id, entry.command, { home, root, previousRoot });
    if (owned) delete existing[id];
  }
  for (const [id, provider] of Object.entries(providers)) {
    if (!existing[id]) continue;
    const expectedOld = [...provider.command];
    expectedOld[1] = join(previousRoot, "scripts/launch.mjs");
    if (
      ![JSON.stringify(provider.command), JSON.stringify(expectedOld)].includes(
        JSON.stringify(existing[id].command),
      ) &&
      !ownedLegacyAgyCommand(id, existing[id].command, { home, root, previousRoot })
    )
      throw new Error(`Provider ID belongs to another installation: ${id}`);
  }
  const state = await instanceState(paseoHome, root);
  if (state?.localDaemon === "running") await requireIdleSettled(paseoHome, root);
  else if (state && state.localDaemon !== "stopped")
    throw new Error("Daemon state unknown; installation refused.");
  config.agents = { ...config.agents, providers: { ...existing, ...providers } };
  config.pluginsEnabled = true;
  config.daemon = { ...config.daemon, mcp: { ...config.daemon?.mcp, enabled: true, injectIntoAgents: true } };
  if (installed) config.plugins["alliance-work"] = { ...installed, path: root };
  await bootstrapHqWorkspace(hqWorkspacePath(home), root);
  await ensureReportsDir(home);
  await atomicWrite(ownerPath, JSON.stringify({ allianceHome: home, root }) + "\n");
  await atomicWrite(path, JSON.stringify(config, null, 2) + "\n");
  // Native start is idempotent. Source/config updates use hot reload, never daemon restart.
  await settle("Daemon", async () => paseo(["daemon", "start"], paseoHome, root));
  await settle("Daemon", async () => paseo(["daemon", "reload"], paseoHome, root));
  if (installed) await reloadRegisteredPlugin(paseoHome, root);
  else paseo(["plugin", "install", root, "--id", "alliance-work"], paseoHome, root);
  await settle("Plugin", async () => {
    const client = commandClient({
      url: `ws://${config.daemon.listen}/ws`,
      clientId: "alliance-installer",
      paseoHome,
      password: process.env.ALLIANCE_PASEO_PASSWORD,
      connectTimeoutMs: 10000,
    });
    try {
      await client.connect();
      const settings = await client.invokePluginRpc("alliance-work", "settings.alliance.read", {});
      if (settings.status !== "ready") throw new Error(settings.error);
      if (settings.values.home !== home) {
        const saved = await client.invokePluginRpc("alliance-work", "settings.alliance.write", {
          revision: settings.revision,
          values: { ...settings.values, home },
        });
        if (saved.status !== "saved") throw new Error(saved.error);
      }
    } finally {
      await client.close().catch(() => undefined);
    }
  });
  return verifyRuntime(paseoHome, root, { windowMs: ACTIVATION_SETTLE_MS });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const option = (name) => args[args.indexOf(name) + 1];
  try {
    if (!args.includes("--home") || !args.includes("--paseo-home"))
      throw new Error("Both --home and --paseo-home are required. Prefer alliance-work install.");
    console.log(
      JSON.stringify(
        await install({
          home: option("--home"),
          paseoHome: option("--paseo-home"),
          port: args.includes("--port") ? option("--port") : 6771,
        }),
        null,
        2,
      ),
    );
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
