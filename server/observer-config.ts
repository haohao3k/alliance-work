import { createHash, randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { access, lstat, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import {
  DEFAULT_OBSERVER_SWEEP,
  DEFAULT_OBSERVER_SYSTEM1,
  DEFAULT_OBSERVER_SYSTEM2,
  maskObserverApiKey,
  ObserverConfigSaveInput,
  type ObserverConfigSaveInputRecord,
  type ObserverConfigStateRecord,
  type ObserverResolvedSystem2Record,
  type ObserverSrcwalkStatusRecord,
  ObserverStoredConfig,
  type ObserverStoredConfigRecord,
  ObserverSystem2Config,
  SIGNAL_ONLY_ESCALATION_ERROR,
  validateObserverEndpoint,
} from "../shared/observer-contracts";
import { assertNoLinks } from "./profile-integrity.mjs";
import { redact } from "./redact";

export const OBSERVER_CONFIG_FILE = "observer-config.json";
export const OBSERVER_CREDENTIALS_DIR = "credentials";
export const OBSERVER_CREDENTIALS_FILE = "observer.json";

export function observerConfigPath(home: string): string {
  return join(resolve(home), OBSERVER_CONFIG_FILE);
}

export function observerCredentialsPath(home: string): string {
  return join(resolve(home), OBSERVER_CREDENTIALS_DIR, OBSERVER_CREDENTIALS_FILE);
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function computeRevision(configJson: string, apiKey: string | null): string {
  const keyDigest = apiKey ? sha256(apiKey) : "none";
  return sha256(`${configJson}:${keyDigest}`).slice(0, 16);
}

async function atomicWriteOwnerOnly(filePath: string, content: string): Promise<void> {
  await assertNoLinks(filePath);
  await mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
  const staged = `${filePath}.${randomBytes(8).toString("hex")}.tmp`;
  try {
    await writeFile(staged, content, { mode: 0o600, flag: "wx" });
    await rename(staged, filePath);
  } finally {
    await rm(staged, { force: true }).catch(() => undefined);
  }
}

/**
 * Scrub standard credential patterns AND any exact configured Observer API key from text
 * before logging, returning errors, writing events.jsonl, or emitting timeline cards.
 */
export function redactObserverSecret(text: string, secret?: string | null): string {
  let cleaned = redact(text);
  const raw = (secret ?? "").trim();
  if (raw.length >= 4) {
    cleaned = cleaned.split(raw).join("[redacted]");
    const encoded = encodeURIComponent(raw);
    if (encoded !== raw) {
      cleaned = cleaned.split(encoded).join("[redacted]");
    }
  }
  return cleaned;
}

/**
 * Read the stored System 1 API key from `<allianceHome>/credentials/observer.json`.
 * Server-internal only: NEVER return this value from any read RPC or write it to rooms/logs.
 */
export async function readObserverSecret(home: string): Promise<string | null> {
  const credPath = observerCredentialsPath(home);
  await assertNoLinks(credPath);
  const info = await lstat(credPath).catch((error) => {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return null;
    throw error;
  });
  if (!info) return null;
  if (!info.isFile() || (info.mode & 0o077) !== 0) {
    throw new Error("Observer credentials must be a regular owner-only file (chmod 600).");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(credPath, "utf8"));
  } catch {
    throw new Error("Observer credentials file is malformed JSON. Its contents were not logged.");
  }
  if (!parsed || typeof parsed !== "object") {
    throw new Error("Observer credentials file has invalid structure.");
  }
  const key = (parsed as { apiKey?: unknown }).apiKey;
  if (typeof key !== "string" || !key.trim()) return null;
  return key.trim();
}

async function writeObserverSecret(home: string, apiKey: string): Promise<void> {
  const credPath = observerCredentialsPath(home);
  const payload = `${JSON.stringify(
    {
      version: 1,
      apiKey: apiKey.trim(),
      updatedAt: new Date().toISOString(),
    },
    null,
    2,
  )}\n`;
  await atomicWriteOwnerOnly(credPath, payload);
}

async function clearObserverSecret(home: string): Promise<void> {
  const credPath = observerCredentialsPath(home);
  await assertNoLinks(credPath);
  await rm(credPath, { force: true });
}

async function isExecutableFile(candidate: string): Promise<boolean> {
  try {
    const info = await stat(candidate);
    if (!info.isFile()) return false;
    await access(candidate, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Auto-detect `srcwalk` binary from an explicit configured path or `PATH`. */
export async function detectSrcwalkBinary(
  configuredPath?: string | null,
  envPath: string | undefined = process.env.PATH,
): Promise<ObserverSrcwalkStatusRecord> {
  const explicit = configuredPath?.trim();
  if (explicit) {
    const resolved = isAbsolute(explicit) ? explicit : resolve(explicit);
    const ok = await isExecutableFile(resolved);
    return { available: ok, path: ok ? resolved : null };
  }
  for (const dir of (envPath ?? "").split(delimiter)) {
    const trimmed = dir.trim();
    if (!trimmed) continue;
    const candidate = join(trimmed, "srcwalk");
    if (await isExecutableFile(candidate)) {
      return { available: true, path: candidate };
    }
  }
  return { available: false, path: null };
}

export interface LoadedObserverConfig {
  config: ObserverStoredConfigRecord;
  revision: string;
  source: "user" | "default";
  hasApiKey: boolean;
  apiKeyHint: string | null;
}

/**
 * Coerce legacy on-disk `system2.escalationAction: "card-and-turn"` to `"card-only"` on read
 * without mutating disk or swallowing invalid values (Demon Invariant #2 `signal_only_escalation`).
 */
function coerceLegacyObserverDiskConfig(raw: unknown): unknown {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
  const record = raw as Record<string, unknown>;
  const sys2 = record.system2;
  if (!sys2 || typeof sys2 !== "object" || Array.isArray(sys2)) return raw;
  const sys2Record = sys2 as Record<string, unknown>;
  if (sys2Record.escalationAction !== "card-and-turn") return raw;
  return {
    ...record,
    system2: {
      ...sys2Record,
      escalationAction: "card-only",
    },
  };
}

/**
 * Read non-secret Observer configuration + masked key metadata.
 * Legacy disk configs containing `escalationAction: "card-and-turn"` coerce cleanly to `"card-only"`
 * on read without throwing. Safe in read-only store mode: never mutates disk.
 */
export async function readObserverConfig(home: string): Promise<LoadedObserverConfig> {
  const configPath = observerConfigPath(home);
  await assertNoLinks(configPath);
  const info = await lstat(configPath).catch((error) => {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return null;
    throw error;
  });

  let config: ObserverStoredConfigRecord;
  let canonicalText: string;
  let source: "user" | "default";

  if (info) {
    if (!info.isFile()) {
      throw new Error("observer-config.json must be a regular file.");
    }
    const rawText = await readFile(configPath, "utf8");
    const parsedJson: unknown = JSON.parse(rawText);
    config = ObserverStoredConfig.parse(coerceLegacyObserverDiskConfig(parsedJson));
    canonicalText = rawText;
    source = "user";
  } else {
    config = ObserverStoredConfig.parse({
      version: 1,
      system1: DEFAULT_OBSERVER_SYSTEM1,
      system2: DEFAULT_OBSERVER_SYSTEM2,
      sweep: DEFAULT_OBSERVER_SWEEP,
    });
    canonicalText = `${JSON.stringify(config, null, 2)}\n`;
    source = "default";
  }

  const secret = await readObserverSecret(home);
  return {
    config,
    revision: computeRevision(canonicalText, secret),
    source,
    hasApiKey: Boolean(secret),
    apiKeyHint: maskObserverApiKey(secret),
  };
}

/** Assemble the full safe RPC read payload (`ObserverConfigState`, never returning raw API key). */
export async function readObserverConfigState(
  home: string,
  options: {
    resolvedSystem2?: ObserverResolvedSystem2Record | null;
    envPath?: string;
  } = {},
): Promise<ObserverConfigStateRecord> {
  const loaded = await readObserverConfig(home);
  const srcwalkDetected = await detectSrcwalkBinary(loaded.config.sweep.srcwalkPath, options.envPath);
  return {
    version: 1,
    revision: loaded.revision,
    source: loaded.source,
    system1: {
      ...loaded.config.system1,
      hasApiKey: loaded.hasApiKey,
      apiKeyHint: loaded.apiKeyHint,
    },
    system2: loaded.config.system2,
    sweep: loaded.config.sweep,
    resolvedSystem2: options.resolvedSystem2 ?? null,
    srcwalkDetected,
  };
}

/**
 * Save Observer configuration atomically (non-secret settings -> `observer-config.json` 0600,
 * secret API key -> `credentials/observer.json` 0600).
 * Enforces CAS revision check, endpoint URL validation, and read-only store protection.
 */
export async function saveObserverConfig(
  home: string,
  input: ObserverConfigSaveInputRecord,
  options: {
    readOnly?: boolean;
    resolvedSystem2?: ObserverResolvedSystem2Record | null;
    envPath?: string;
  } = {},
): Promise<ObserverConfigStateRecord> {
  if (options.readOnly) {
    throw new Error("Alliance store is read-only; observer configuration cannot be modified.");
  }

  const parsed = ObserverConfigSaveInput.parse(input);
  if (parsed.system2.escalationAction !== "card-only") {
    throw new Error(SIGNAL_ONLY_ESCALATION_ERROR);
  }
  const current = await readObserverConfig(home);
  if (parsed.revision !== undefined && current.revision !== parsed.revision) {
    throw new Error("Observer configuration changed concurrently; reload and apply your edit again.");
  }

  if (parsed.system1.endpoint) {
    const valid = validateObserverEndpoint(parsed.system1.endpoint);
    if (!valid.ok) throw new Error(valid.error);
  }

  const { apiKey, clearApiKey, ...system1Stored } = parsed.system1;
  const nextStored = ObserverStoredConfig.parse({
    version: 1,
    system1: system1Stored,
    system2: ObserverSystem2Config.parse(parsed.system2),
    sweep: parsed.sweep,
  });

  const configText = `${JSON.stringify(nextStored, null, 2)}\n`;
  await atomicWriteOwnerOnly(observerConfigPath(home), configText);

  if (clearApiKey) {
    await clearObserverSecret(home);
  } else if (typeof apiKey === "string" && apiKey.trim().length > 0) {
    await writeObserverSecret(home, apiKey.trim());
  }

  return readObserverConfigState(home, {
    resolvedSystem2: options.resolvedSystem2 ?? null,
    envPath: options.envPath,
  });
}

/**
 * Read both non-secret config and secret API key for internal System 1 execution only.
 * Never expose this object over RPC or serialize it to disk/logs.
 */
export async function readObserverRuntimeCredentials(home: string): Promise<{
  config: ObserverStoredConfigRecord;
  apiKey: string | null;
}> {
  const loaded = await readObserverConfig(home);
  const apiKey = await readObserverSecret(home);
  return { config: loaded.config, apiKey };
}
