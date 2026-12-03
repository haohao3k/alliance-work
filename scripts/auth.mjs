import { readFile, unlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import { bridgeCodexAuth, readCodexAuth } from "../server/codex-auth-bridge.mjs";
import { atomicWrite } from "./profiles.mjs";

export { bridgeCodexAuth, readCodexAuth };

/**
 * The Codex auth-source file a session reads (a PATH; its contents are only ever read by readCodexAuth).
 * `account` is the account the open chose (ALLIANCE_CODEX_ACCOUNT): `legacy`/none is the host's single
 * login in auth-source.json, any other is resolved through the account registry and must be registered
 * with a source file. A named account never falls back to another login.
 */
export async function authSource(home, account) {
  if (account && account !== "legacy") {
    const { accountSourcePath } = await import("../server/account-registry.mjs");
    const source = await accountSourcePath(home, "codex", account);
    if (source?.kind === "codex-auth-source" && source.path) return source.path;
    if (source?.kind === "host-login") return authSource(home);
    throw new Error(`Codex account ${account} is not registered on this host; no other login was used.`);
  }
  const config = await readFile(join(home, "auth-source.json"), "utf8")
    .then(JSON.parse)
    .catch((error) => {
      if (error.code === "ENOENT") return {};
      throw error;
    });
  return config.codex?.path;
}

export async function setAuthSource(home, source) {
  if (!source) {
    await unlink(join(home, "auth-source.json")).catch((error) => {
      if (error.code !== "ENOENT") throw error;
    });
    return;
  }
  const path = resolve(source.endsWith(".json") ? source : join(source, "auth.json"));
  await readCodexAuth(path);
  await atomicWrite(join(home, "auth-source.json"), JSON.stringify({ codex: { path } }, null, 2) + "\n");
}

export async function authStatus(home) {
  const source = await authSource(home);
  if (!source) return { mode: "separate", ready: null };
  try {
    const credentials = await readCodexAuth(source);
    return { mode: "inherited", source, ready: true, type: credentials.type };
  } catch (error) {
    return { mode: "inherited", source, ready: false, error: error.message };
  }
}
