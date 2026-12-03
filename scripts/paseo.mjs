import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { commandClient } from "./command-client.mjs";
import { projectRoot } from "./profiles.mjs";

// addHook and on-demand turn readback require the exact qualified SDK/daemon release.
export function requireCompatibleDaemon(version, pinned) {
  if (version && version !== pinned)
    throw new Error(`Running Paseo ${version} is not validated for this Alliance release (CLI ${pinned}).`);
}

/**
 * How long an activation waits for a daemon that host load makes slow before it declares the
 * activation failed and restores. host-alpha, 0.1.58 and 0.1.60, load 27-29: both runs ended with
 * "daemon is not reachable after installation" and no missed-initialize retry line. The cause is
 * `paseo daemon status`: it connects with a 1.5 s timeout and asks with another 1.5 s, and reports
 * connectedDaemon "unreachable" (without failing) when a starved daemon answers later, right after
 * a reload. A plugin reload has Paseo's 30 s initialize deadline and the config connect 10 s.
 * Each phase (reload, then readiness) gets its own window; nothing here restarts the daemon.
 */
export const ACTIVATION_SETTLE_MS = 240000;
const SETTLE_BACKOFF_MS = [5000, 15000, 30000];

// Symptoms of a daemon or plugin child that is slow, not wrong. A source mismatch, a provider in
// error or a plugin that fails on its own are none of these and fail at once.
const BUSY_SYMPTOM =
  /did not initialize|not reachable|did not reach running state|timed out|ETIMEDOUT|ECONNREFUSED|ECONNRESET|unreachable|not_ready|DAEMON_REQUEST_TIMEOUT|Status details unavailable|aborted due to timeout|fetch failed|returned 50[234]/i;

/**
 * Run `step` until it succeeds, retrying only a busy-host symptom, with growing pauses (the last
 * one repeats) until `windowMs` has passed since the first attempt; then the last error stands.
 * `now`, `sleep` and `log` are injectable.
 */
export async function settle(
  label,
  step,
  {
    windowMs = ACTIVATION_SETTLE_MS,
    backoffMs = SETTLE_BACKOFF_MS,
    now = Date.now,
    sleep: pause = sleep,
    log = (line) => console.error(line),
  } = {},
) {
  const started = now();
  for (let attempt = 1; ; attempt++) {
    try {
      return await step();
    } catch (error) {
      if (!BUSY_SYMPTOM.test(error?.message ?? "")) throw error;
      const elapsed = now() - started;
      const wait = Math.min(backoffMs[Math.min(attempt - 1, backoffMs.length - 1)], windowMs - elapsed);
      if (wait <= 0) throw error;
      log(
        `${label} still starting under load; waiting ${Math.round(wait / 1000)} s (attempt ${attempt}, ${Math.round(elapsed / 1000)} s of ${Math.round(windowMs / 1000)} s): ${error.message.split("\n")[0].slice(0, 160)}`,
      );
      await pause(wait);
    }
  }
}

export function paseo(command, home, root = projectRoot) {
  const result = spawnSync(
    process.execPath,
    [join(root, "node_modules/@getpaseo/cli/bin/paseo"), ...command, "--home", home, "--json"],
    {
      encoding: "utf8",
      timeout: command[0] === "plugin" && command[1] === "reload" ? 180000 : 60000,
      maxBuffer: 8 * 1024 * 1024,
    },
  );
  if (result.error || result.status !== 0)
    throw new Error(
      `Paseo ${command.join(" ")} failed: ${result.error?.message ?? result.stderr.trim().slice(0, 1200)}`,
    );
  try {
    return JSON.parse(result.stdout);
  } catch {
    throw new Error(`Paseo ${command.join(" ")} returned an unknown status.`);
  }
}

export function requireIdleState(agents, scripts) {
  if (!Array.isArray(agents) || !Array.isArray(scripts))
    throw new Error("Idle state is unknown; no update applied.");
  const busy = agents.filter(
    (agent) => !["idle", "error", "closed", "stopped", "archived"].includes(agent.status),
  );
  const active = scripts.filter((script) => script.lifecycle !== "stopped");
  if (busy.length || active.length)
    throw new Error(
      `Update blocked: agents ${busy.map((a) => `${a.id}:${a.status}`).join(", ") || "none"}; scripts ${active.map((s) => `${s.scriptName}:${s.lifecycle}`).join(", ") || "none"}. Finish the work before setup/update.`,
    );
}

export function requireIdle(home, root = projectRoot) {
  const agents = paseo(["agent", "ls"], home, root);
  const workspaces = paseo(["workspace", "ls"], home, root);
  if (!Array.isArray(workspaces)) throw new Error("Workspace state unknown; no update applied.");
  const scripts = workspaces.flatMap((workspace) => {
    if (!workspace.workspaceId) throw new Error("Workspace identity unknown; no update applied.");
    return paseo(["script", "ls", "--workspace", workspace.workspaceId], home, root);
  });
  requireIdleState(agents, scripts);
  return { agents: agents.length, activeAgents: 0, activeScripts: 0 };
}

/** requireIdle for an activation: a read that times out under load is repeated within the window. */
export async function requireIdleSettled(home, root = projectRoot, options = {}) {
  return settle("Idle readback", async () => requireIdle(home, root), options);
}

export async function instanceState(home, root = projectRoot) {
  try {
    await readFile(join(home, "config.json"));
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
  return paseo(["daemon", "status"], home, root);
}

// Paseo's daemon reload deliberately retains in-memory plugin sources. Register the
// selected source through its native config API before reloading that plugin. The patch is
// applied once; only an attempt that never reached the daemon is repeated.
export async function reloadRegisteredPlugin(home, root = projectRoot, options = {}) {
  const config = JSON.parse(await readFile(join(home, "config.json"), "utf8"));
  const source = config.plugins?.["alliance-work"];
  if (source?.source !== "directory" || resolve(source.path ?? "") !== resolve(root))
    throw new Error("Persisted Alliance source does not match the selected installation.");
  await settle(
    "Daemon",
    async () => {
      const client = commandClient({
        url: `ws://${config.daemon.listen}/ws`,
        clientId: "alliance-source-activation",
        paseoHome: home,
        password: process.env.ALLIANCE_PASEO_PASSWORD,
        connectTimeoutMs: 10000,
      });
      try {
        await client.connect();
        await client.patchDaemonConfig({ plugins: config.plugins });
      } finally {
        await client.close().catch(() => undefined);
      }
    },
    options,
  );
  await reloadPlugin(home, root, options);
}

/**
 * Paseo gives a plugin child 30 s to initialize and terminates it when it misses that; a loaded
 * host misses it and loads on a later reload. A reload that fails with a busy-host symptom is
 * repeated within the settle window; any other failure stands.
 */
export async function reloadPlugin(home, root = projectRoot, options = {}) {
  return settle("Plugin", async () => paseo(["plugin", "reload", "alliance-work"], home, root), options);
}

/**
 * True once no scheduler round that began before `since` (epoch ms) can still send a prompt: the
 * plugin reports a round started later (rounds run one at a time and read the pause first, since
 * 0.1.16), or no Alliance plugin is running. False after `timeoutMs`, e.g. while a round is stuck.
 */
export async function schedulerPaused(since, { health, running, timeoutMs = 120000, interval = 3000 }) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const { checkedAt } = await health();
      if (checkedAt && Date.parse(checkedAt) > since) return true;
    } catch {
      // Without an answer only a plugin that is not running shows that no round is in flight.
      if (!(await running().catch(() => true))) return true;
    }
    if (Date.now() >= deadline) return false;
    await sleep(interval);
  }
}

/** schedulerPaused for this Paseo home: the plugin's wakeupHealth via rooms.list. */
export async function schedulerPausedAt(home, since, root = projectRoot) {
  const config = JSON.parse(await readFile(join(home, "config.json"), "utf8"));
  const client = commandClient({
    url: `ws://${config.daemon.listen}/ws`,
    clientId: "alliance-maintenance",
    paseoHome: home,
    password: process.env.ALLIANCE_PASEO_PASSWORD,
    connectTimeoutMs: 10000,
  });
  let connected = false;
  try {
    return await schedulerPaused(since, {
      health: async () => {
        if (!connected) {
          await client.connect();
          connected = true;
        }
        const status = await client.invokePluginRpc("alliance-work", "rooms.list", {});
        return status.watcherHealth ?? status.wakeupHealth;
      },
      running: async () => {
        const plugins = paseo(["plugin", "ls"], home, root);
        const plugin = (Array.isArray(plugins) ? plugins : plugins.plugins)?.find(
          (p) => p.id === "alliance-work",
        );
        return plugin?.status === "running";
      },
    });
  } finally {
    await client.close().catch(() => undefined);
  }
}

/**
 * Each activation makes Paseo probe every provider once per registered workspace target; a target
 * whose cwd is gone fails with "spawn <node> ENOENT" and publishes status=error into the shared
 * entry, which only a global-scope probe (the diagnostic) overwrites. Wait out probes still
 * loading, probe each alliance-* entry in error once, and fail only for those still in error.
 * An unavailable provider list leaves the other runtime checks standing.
 */
/**
 * An unsigned-in native ACP provider (e.g. a freshly installed or unused `alliance-agy-*` role)
 * completes ACP `initialize` and then replies `Authentication required` to `session/new`. That
 * proves the launcher and binary work; only participating roles need credentials, so sign-in
 * absence must not roll back an activation or update.
 */
const isUnsignedAcpProvider = (entry) =>
  entry.provider.startsWith("alliance-agy-") &&
  typeof entry.error === "string" &&
  /authentication required|not logged in|not authenticated/i.test(entry.error);

export async function requireProvidersSettled(
  client,
  { timeoutMs = 30000, interval = 1000, concurrency = 4, prefix = "alliance-" } = {},
) {
  const read = async () =>
    (await client.getProvidersSnapshot()).entries.filter((entry) => entry.provider.startsWith(prefix));
  let remaining;
  try {
    await client.connect();
    const deadline = Date.now() + timeoutMs;
    let entries = await read();
    while ((!entries.length || entries.some((e) => e.status === "loading")) && Date.now() < deadline) {
      await sleep(interval);
      entries = await read();
    }
    const failing = entries.filter((e) => e.status === "error" && !isUnsignedAcpProvider(e));
    for (let i = 0; i < failing.length; i += concurrency)
      await Promise.allSettled(
        failing.slice(i, i + concurrency).map((e) => client.getProviderDiagnostic(e.provider)),
      );
    remaining = failing.length
      ? (await read()).filter((e) => e.status === "error" && !isUnsignedAcpProvider(e))
      : [];
  } catch {
    return;
  } finally {
    await client.close().catch(() => undefined);
  }
  if (remaining.length)
    throw new Error(
      `Providers still in error after a global probe: ${remaining.map((e) => `${e.provider} (${e.error ?? "no detail"})`).join("; ")}. A registered workspace whose directory no longer exists is the likely cause: restore the directory or archive that workspace if it is abandoned, then run paseo provider diagnostic <provider>.`,
    );
}

// Doctor reads the runtime as it is; an activation passes a settle window.
export async function verifyRuntime(home, root = projectRoot, options = { windowMs: 0 }) {
  const { state, plugin } = await settle(
    "Daemon",
    async () => {
      const state = await instanceState(home, root);
      if (state?.localDaemon !== "running" || state.connectedDaemon !== "reachable")
        throw new Error("Alliance daemon is not reachable after installation.");
      const plugins = paseo(["plugin", "ls"], home, root);
      const plugin = (Array.isArray(plugins) ? plugins : plugins.plugins)?.find(
        (p) => p.id === "alliance-work",
      );
      if (plugin?.status !== "running" || plugin.error)
        throw new Error("Alliance plugin did not reach running state.");
      return { state, plugin };
    },
    options,
  );
  if (resolve(plugin.path ?? "") !== resolve(root))
    throw new Error("Running Alliance plugin is not the selected candidate source.");
  await requireProvidersSettled(
    commandClient({
      url: `ws://${state.listen}/ws`,
      clientId: "alliance-provider-check",
      paseoHome: home,
      password: process.env.ALLIANCE_PASEO_PASSWORD,
      connectTimeoutMs: 10000,
    }),
  );
  const url = `http://${state.listen}`;
  const get = (path) => fetch(url + path, { signal: AbortSignal.timeout(10000) });
  for (const path of ["/api/health", "/"]) {
    await settle(
      "Daemon",
      async () => {
        // A pooled keep-alive socket left idle while the paseo calls above blocked the event loop may
        // already be closed by the daemon; its reuse fails with ECONNRESET. Retry once on a new one.
        const response = await get(path).catch((error) => {
          if (error?.cause?.code !== "ECONNRESET") throw error;
          return get(path);
        });
        if (!response.ok) throw new Error(`Alliance ${path} returned ${response.status}.`);
      },
      options,
    );
  }
  return { version: state.daemonVersion, url, plugin: plugin.status };
}

/** A plugin hot reload cannot retrofit the native admission lock. Read before activation. */
export async function requireIdleSwitchDaemon(home) {
  const config = JSON.parse(await readFile(join(home, "config.json"), "utf8"));
  const client = commandClient({
    url: `ws://${config.daemon.listen}/ws`,
    clientId: "alliance-switch-capability",
    paseoHome: home,
    password: process.env.ALLIANCE_PASEO_PASSWORD,
  });
  try {
    await client.connect();
    if (client.getLastServerInfoMessage()?.features?.idleAccountSwitch !== true)
      throw new Error(
        "Daemon lacks safe idle account switching. Candidate retained; no activation. Wait for an owned idle native daemon maintenance window; do not restart running work.",
      );
  } finally {
    await client.close();
  }
}
