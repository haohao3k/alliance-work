import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { claudeAccountsState } from "./claude-accounts.mjs";
import { assertNoLinks } from "./profile-integrity.mjs";

/**
 * The unified account registry. Plain .mjs: scripts/launch.mjs imports it. It WRAPS
 * claude-accounts.json and claude-project-accounts.json (they stay the source of their accounts and of
 * the pins the existing CLI/UI set) and adds <home>/account-pools.json for pools, bindings, labels and
 * codex accounts. Only paths and names are stored here; no credential ever.
 *
 * @typedef {import("../shared/account-pools").Account} Account
 * @typedef {import("../shared/account-pools").Pool} Pool
 * @typedef {import("../shared/account-pools").Binding} Binding
 * @typedef {import("../shared/account-pools").Harness} Harness
 */

export const POOLS_FILE = "account-pools.json";
const SIBLINGS = ["claude-accounts.json", "claude-project-accounts.json"];
export const HARNESS_LIST = ["claude", "codex"];
/** Claude's named accounts, in the order the migration pool tries them on equal quota: personal 20x, then company 5x. */
const CLAUDE_POOL_ORDER = ["20x", "5x"];
const emptyFile = () => ({ version: 1, configured: [], pools: [], bindings: [], labels: {}, codex: {} });

/** Owner-only text of a file, or null when absent. Anything else wrong with it throws a generic error. */
async function ownerOnlyText(path) {
  try {
    await assertNoLinks(path);
    const info = await lstat(path);
    if (!info.isFile() || info.mode & 0o077) throw new Error("not owner-only");
    return await readFile(path, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw new Error("Cannot read account pool settings; repair the host configuration.");
  }
}

async function plainText(path) {
  try {
    return await readFile(path, "utf8");
  } catch {
    return "";
  }
}

const STRING = (value, max = 80) => typeof value === "string" && value.length <= max;
const ID = /^[a-z0-9][a-z0-9-]{0,23}$/;

/** The pools file, shape-checked without zod (the launch script has no schema loader). Wrong shape = unreadable. */
function parseFile(text) {
  if (text === null) return emptyFile();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error("Cannot read account pool settings; repair the host configuration.");
  }
  const ok =
    data?.version === 1 &&
    Array.isArray(data.configured) &&
    Array.isArray(data.pools) &&
    Array.isArray(data.bindings) &&
    data.labels &&
    typeof data.labels === "object" &&
    data.codex &&
    typeof data.codex === "object" &&
    Object.entries(data.codex).every(
      ([id, entry]) =>
        ID.test(id) &&
        isAbsolute(entry?.authSource ?? "") &&
        (entry.label === undefined || STRING(entry.label)),
    );
  if (!ok) throw new Error("Cannot read account pool settings; repair the host configuration.");
  // A harness Alliance no longer runs (agy, written by 0.2.6 and older) is dropped here; the next save omits it.
  const known = (harness) => HARNESS_LIST.includes(harness);
  return {
    ...data,
    configured: data.configured.filter(known),
    pools: data.pools.filter((pool) => known(pool?.harness)),
    bindings: data.bindings.filter((binding) => known(binding?.harness)),
    labels: Object.fromEntries(Object.entries(data.labels).filter(([key]) => known(key.split(":")[0]))),
  };
}

/** The host's single Codex login: the file `auth-source.json` names, or null. */
export async function codexLegacySource(home) {
  const path = await readFile(join(home, "auth-source.json"), "utf8")
    .then((text) => JSON.parse(text).codex?.path)
    .catch(() => null);
  return typeof path === "string" && isAbsolute(path) ? path : null;
}

/** A regular, owner-only file: a login that can be used. lstat/stat only; the bytes are never read. */
export async function authFileUsable(path, follow = false) {
  try {
    if (!follow) await assertNoLinks(path);
    const info = await (follow ? stat(path) : lstat(path));
    return info.isFile() && !(info.mode & 0o077);
  } catch {
    return false;
  }
}

/** The pre-accounts pins of claude-accounts.json, as bindings. */
function legacyBindings({ claude }) {
  /** @type {Binding[]} */
  const out = [];
  const add = (harness, scope, accounts) =>
    out.push({ scope, harness, accounts, spill: false, origin: "legacy-pin" });

  // Claude: a host default of `legacy` is the untouched default (the migration pool takes over when accounts
  // are provisioned); a named default is a pin. Role and room pins always bind, `legacy` included.
  if (claude.defaultAccount !== "legacy") add("claude", { kind: "host" }, [claude.defaultAccount]);
  for (const [role, pin] of Object.entries(claude.roles))
    if (pin) add("claude", { kind: "role", role }, [pin]);
  for (const [id, pin] of Object.entries(claude.projects ?? {})) add("claude", { kind: "room", id }, [pin]);
  return out;
}

const sameScope = (a, b) =>
  a.harness === b.harness &&
  a.scope.kind === b.scope.kind &&
  (a.scope.kind === "host" ||
    (a.scope.kind === "room" ? a.scope.id === b.scope.id : a.scope.role === b.scope.role));

/** The pins carried over from the existing registries, for the writer to compare against. */
export const bindingsEqual = (a, b) =>
  sameScope(a, b) &&
  !!a.spill === !!b.spill &&
  a.accounts.length === b.accounts.length &&
  a.accounts.every((id, i) => id === b.accounts[i]);
export { sameScope };

/**
 * Everything the registry knows, composed. `defaulted` lists the harnesses whose pools are the migration
 * defaults. `legacyBindings` are the carried-over pins alone (what an explicit unbind cancels).
 * @returns {Promise<{revision: string, accounts: Account[], pools: Pool[], bindings: Binding[], defaulted: Harness[], legacyBindings: Binding[], file: any}>}
 */
export async function readRegistry(home) {
  const text = await ownerOnlyText(join(home, POOLS_FILE));
  const file = parseFile(text);
  const [{ config: claude }, siblings, codexLegacy] = await Promise.all([
    claudeAccountsState(home),
    Promise.all(SIBLINGS.map((name) => plainText(join(home, name)))),
    codexLegacySource(home),
  ]);
  const revision = createHash("sha256")
    .update(JSON.stringify([text ?? "", ...siblings]))
    .digest("hex");
  const label = (harness, id, fallback) => file.labels[`${harness}:${id}`] ?? fallback;

  /** @type {Account[]} */
  const accounts = [];
  accounts.push({
    harness: "claude",
    id: "legacy",
    label: label("claude", "legacy", "Claude (role login)"),
    plan: null,
    source: { kind: "host-login" },
    // The role home's own login is checked by Claude itself at launch; Alliance holds no copy to look at.
    loggedIn: true,
  });
  for (const id of claude.accounts)
    accounts.push({
      harness: "claude",
      id,
      label: label("claude", id, `Claude ${id}`),
      plan: null,
      source: { kind: "claude-credential" },
      // Provisioned = its token is in the OS credential store; reading it here would expose it.
      loggedIn: true,
    });
  if (codexLegacy)
    accounts.push({
      harness: "codex",
      id: "legacy",
      label: label("codex", "legacy", "Codex (shared login)"),
      plan: null,
      source: { kind: "host-login" },
      loggedIn: await authFileUsable(codexLegacy, true),
    });
  for (const [id, entry] of Object.entries(file.codex))
    accounts.push({
      harness: "codex",
      id,
      label: label("codex", id, entry.label ?? id),
      plan: null,
      source: { kind: "codex-auth-source", path: entry.authSource },
      loggedIn: await authFileUsable(entry.authSource, true),
    });

  // Pools: written ones for a configured harness, else the migration defaults.
  /** @type {Pool[]} */
  const pools = [];
  const defaulted = [];
  for (const harness of HARNESS_LIST) {
    if (file.configured.includes(harness)) {
      pools.push(...file.pools.filter((pool) => pool.harness === harness));
      continue;
    }
    defaulted.push(harness);
    const ids = accounts.filter((a) => a.harness === harness && a.id !== "legacy").map((a) => a.id);
    if (harness === "claude") {
      const ordered = [
        ...CLAUDE_POOL_ORDER.filter((id) => ids.includes(id)),
        ...ids.filter((id) => !CLAUDE_POOL_ORDER.includes(id)),
      ];
      if (ordered.length)
        pools.push({
          harness,
          id: "claude",
          label: "Claude",
          models: ["*"],
          accounts: ordered,
          overflowTo: [],
        });
    } else {
      const all = accounts.filter((a) => a.harness === "codex").map((a) => a.id);
      if (all.length)
        pools.push({ harness, id: "codex", label: "Codex", models: ["*"], accounts: all, overflowTo: [] });
    }
  }

  // Bindings: the carried-over pins, each replaced by a registry binding of the same scope when there is one.
  const carried = legacyBindings({ claude });
  const bindings = [
    ...carried.filter((pin) => !file.bindings.some((own) => sameScope(own, pin))),
    ...file.bindings.map((own) => ({ ...own, origin: "registry" })),
  ];
  return { revision, accounts, pools, bindings, defaulted, legacyBindings: carried, file };
}

/**
 * Where an account's login lives on this host, for the launch script: a codex auth-source file. null for an unregistered name; the caller refuses rather than guessing. Never a token.
 * @param {string} home @param {Harness} harness @param {string} id
 * @returns {Promise<{kind: "codex-auth-source"|"host-login"|"claude-credential", path: string|null}|null>}
 */
export async function accountSourcePath(home, harness, id) {
  if (harness === "codex") {
    if (id === "legacy") {
      const path = await codexLegacySource(home);
      return path ? { kind: "host-login", path } : null;
    }
    const entry = parseFile(await ownerOnlyText(join(home, POOLS_FILE))).codex[id];
    return entry ? { kind: "codex-auth-source", path: entry.authSource } : null;
  }
  if (id === "legacy") return { kind: "host-login", path: null };
  return (await claudeAccountsState(home)).config.accounts.includes(id)
    ? { kind: "claude-credential", path: null }
    : null;
}

/**
 * Change the pools file under a lock with a revision check; atomic, owner-only. `change` gets the current
 * file and returns the next one (already validated by the caller).
 * @returns {Promise<Awaited<ReturnType<typeof readRegistry>>>}
 */
export async function editRegistry(home, revision, change) {
  await assertNoLinks(home);
  await mkdir(home, { recursive: true, mode: 0o700 });
  const lock = join(home, ".account-pools-lock");
  await mkdir(lock, { mode: 0o700 }).catch(() => {
    throw new Error("Account pools are being edited; reload and retry.");
  });
  try {
    const state = await readRegistry(home);
    if (revision && state.revision !== revision)
      throw new Error("Account pools changed; reload before saving.");
    const next = await change(state);
    const path = join(home, POOLS_FILE);
    await assertNoLinks(path);
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    const staged = `${path}.${randomUUID()}.tmp`;
    try {
      await writeFile(staged, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600, flag: "wx" });
      await rename(staged, path);
    } finally {
      await rm(staged, { force: true });
    }
    return readRegistry(home);
  } finally {
    await rm(lock, { recursive: true });
  }
}

/**
 * Register a Codex login by the PATH of its auth-source file (the file stays where `codex login` wrote it,
 * owner-only; Alliance reads it read-only like the shared source). The pool-ui login flow calls this when
 * login finishes.
 */
export async function addCodexAccount(home, id, authSource, label) {
  if (!ID.test(id) || id === "legacy")
    throw new Error("Codex account name must be 1-24 chars of a-z, 0-9, -.");
  if (!isAbsolute(authSource)) throw new Error("Codex auth source must be an absolute path.");
  if (!(await authFileUsable(authSource, true)))
    throw new Error("The Codex auth source must be an existing owner-only file (chmod 600).");
  return editRegistry(home, null, ({ file }) => {
    const twin = Object.entries(file.codex).find(
      ([name, entry]) => name !== id && entry.authSource === authSource,
    );
    if (twin) throw new Error(`That login is already registered as ${twin[0]}.`);
    return {
      ...file,
      codex: { ...file.codex, [id]: { authSource, ...(label ? { label } : {}) } },
    };
  });
}
