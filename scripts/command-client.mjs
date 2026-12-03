import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DaemonClient } from "@getpaseo/client/internal/daemon-client";

/**
 * The daemon writes `local-credential` into its home at start. A passworded daemon admits a
 * same-user client holding it, as `paseo` CLI does, so Alliance needs no password in its env.
 * Read on every connect: the daemon rotates it on restart.
 * @param {string} [paseoHome]
 */
export function localCredential(paseoHome) {
  if (!paseoHome) return undefined;
  return () => {
    try {
      const token = readFileSync(join(paseoHome, "local-credential"), "utf8").trim();
      return /^[A-Za-z0-9_-]{43}$/.test(token) ? token : undefined;
    } catch {
      return undefined;
    }
  };
}

/**
 * One-shot commands must finish when the host is unavailable. The SDK's connection
 * timeout bounds one attempt; its default reconnect policy otherwise retries forever.
 * Long-lived scheduler connections deliberately use their own reconnect policy.
 * @param {import("@getpaseo/client/internal/daemon-client").DaemonClientConfig & { paseoHome?: string }} config
 */
export function commandClient({ paseoHome, ...config }) {
  const credential = localCredential(paseoHome);
  return new DaemonClient({
    connectTimeoutMs: 10000,
    ...config,
    ...(credential ? { localCredential: credential } : {}),
    reconnect: { ...config.reconnect, enabled: false },
  });
}
