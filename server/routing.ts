import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { copyFile, lstat, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type { AgentModelDefinition } from "@getpaseo/protocol/agent-types";
import type { RoleName } from "../shared/contracts";
import { harnessOf } from "../shared/operations";
import {
  type CatalogModelInfoRecord,
  diagnoseRoutingConfig,
  formatEffectiveRoutingPrompt,
  type HarnessSnapshotRecord,
  type ResolvedTierRecord,
  RoutingConfig,
  type RoutingConfigRecord,
  type RoutingDiagnosticRecord,
  type RoutingHarnessName,
  resolveAllTiers,
  resolveTier,
} from "../shared/routing";
import { limitsFromMembers, readPools } from "./account-pools";
import { assertNoLinks } from "./profile-integrity.mjs";
import type { MemberRecord } from "./store";

export const ROUTING_FILE = "routing.json";
const ALL_HARNESSES: readonly RoutingHarnessName[] = ["codex", "claude", "agy", "pi", "devin"];
const CATALOG_CACHE_MS = 60_000;
const CATALOG_TIMEOUT_MS = 4_000;

function revisionOf(text: string) {
  return createHash("sha256").update(text).digest("hex").slice(0, 16);
}

async function writeAtomic(path: string, value: string) {
  await assertNoLinks(path);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temp = `${path}.${randomUUID()}.tmp`;
  await writeFile(temp, value, { mode: 0o600, flag: "wx" });
  await rename(temp, path);
}

/** Seed routing.json on install only when absent; updates never overwrite Human edits. */
export async function seedRoutingConfig(home: string, root: string) {
  try {
    await mkdir(home, { recursive: true });
    const destination = join(home, ROUTING_FILE);
    await assertNoLinks(destination);
    await copyFile(join(root, "room", ROUTING_FILE), destination, constants.COPYFILE_EXCL);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "EEXIST" && code !== "ENOENT") throw error;
  }
}

export async function readShippedRoutingConfig(root: string): Promise<RoutingConfigRecord> {
  const raw = await readFile(join(root, "room", ROUTING_FILE), "utf8");
  return RoutingConfig.parse(JSON.parse(raw));
}

export async function readRoutingConfig(
  home: string,
  root: string,
): Promise<{ config: RoutingConfigRecord; revision: string; source: "user" | "default"; path: string }> {
  const userPath = join(home, ROUTING_FILE);
  await assertNoLinks(userPath);
  const info = await lstat(userPath).catch((error) => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  });
  if (info) {
    if (!info.isFile()) throw new Error("routing.json must be a regular file");
    const text = await readFile(userPath, "utf8");
    const config = RoutingConfig.parse(JSON.parse(text));
    return { config, revision: revisionOf(text), source: "user", path: userPath };
  }
  const shippedPath = join(root, "room", ROUTING_FILE);
  const text = await readFile(shippedPath, "utf8");
  const config = RoutingConfig.parse(JSON.parse(text));
  return { config, revision: revisionOf(text), source: "default", path: shippedPath };
}

export async function writeRoutingConfig(
  home: string,
  root: string,
  input: unknown,
  expectedRevision?: string,
) {
  const current = await readRoutingConfig(home, root);
  if (expectedRevision !== undefined && current.revision !== expectedRevision) {
    throw new Error("Model routing changed concurrently; reload and apply your edit again.");
  }
  const parsed = RoutingConfig.parse(input);
  const text = `${JSON.stringify(parsed, null, 2)}\n`;
  const destination = join(resolve(home), ROUTING_FILE);
  await writeAtomic(destination, text);
  return { config: parsed, revision: revisionOf(text), source: "user" as const, path: destination };
}

export async function resetRoutingConfig(home: string, root: string, expectedRevision?: string) {
  const shipped = await readShippedRoutingConfig(root);
  return writeRoutingConfig(home, root, shipped, expectedRevision);
}

export function normalizeCatalogModel(entry: AgentModelDefinition): CatalogModelInfoRecord {
  return {
    id: entry.id,
    ...(entry.label ? { label: entry.label } : {}),
    ...(entry.aliases?.length ? { aliases: [...entry.aliases] } : {}),
    ...(entry.isSelectable !== undefined ? { isSelectable: entry.isSelectable } : {}),
    ...(entry.thinkingOptions?.length
      ? {
          thinkingOptions: entry.thinkingOptions.map((opt) => ({
            id: opt.id,
            ...(opt.label ? { label: opt.label } : {}),
            ...(opt.isDefault !== undefined ? { isDefault: opt.isDefault } : {}),
          })),
        }
      : {}),
    ...(entry.defaultThinkingOptionId ? { defaultThinkingOptionId: entry.defaultThinkingOptionId } : {}),
  };
}

interface CatalogCacheEntry {
  at: number;
  status: "ok" | "unavailable";
  models: CatalogModelInfoRecord[];
  error: string | null;
}

export interface RoutingCollectorDeps {
  home: string;
  root: string;
  installedHarnesses: ReadonlySet<string>;
  members: readonly Pick<MemberRecord, "provider" | "limited" | "archivedAt">[];
  listCatalog?: (harness: RoutingHarnessName, role: RoleName) => Promise<AgentModelDefinition[]>;
  now?: () => number;
  forceRefresh?: boolean;
}

export class RoutingCatalogCache {
  private readonly entries = new Map<RoutingHarnessName, CatalogCacheEntry>();

  clear() {
    this.entries.clear();
  }

  async read(
    harness: RoutingHarnessName,
    loader: () => Promise<AgentModelDefinition[]>,
    now: number,
    force = false,
  ): Promise<CatalogCacheEntry> {
    const cached = this.entries.get(harness);
    if (!force && cached && now - cached.at < CATALOG_CACHE_MS) return cached;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const models = await Promise.race([
        loader(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error(`${harness} catalog probe timed out`)),
            CATALOG_TIMEOUT_MS,
          );
        }),
      ]);
      const fresh: CatalogCacheEntry = {
        at: now,
        status: "ok",
        models: models.map(normalizeCatalogModel),
        error: null,
      };
      this.entries.set(harness, fresh);
      return fresh;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      // Preserve last good catalog if refresh fails transiently, unless force=true (e.g. doctor).
      if (!force && cached?.status === "ok") return cached;
      const failed: CatalogCacheEntry = {
        at: now,
        status: "unavailable",
        models: [],
        error: message,
      };
      this.entries.set(harness, failed);
      return failed;
    } finally {
      clearTimeout(timer);
    }
  }
}

async function harnessQuotaState(
  home: string,
  harness: RoutingHarnessName,
  members: readonly Pick<MemberRecord, "provider" | "limited" | "archivedAt">[],
  now: number,
): Promise<{
  quotaStatus: "ok" | "limited" | "unknown";
  limitedUntil: number | null;
  quotaDetail: string | null;
}> {
  const activeMembers = members.filter(
    (member) =>
      !member.archivedAt &&
      harnessOf(member.provider) === harness &&
      member.limited &&
      member.limited.until > now,
  );
  // Check account-pool harnesses (claude, codex): limited only when ALL logged-in accounts are held
  // or when an unattributed harness-wide limit is active.
  if (harness === "claude" || harness === "codex") {
    const unscoped = activeMembers.filter((m) => !m.limited?.account);
    const unscopedUntil = unscoped.reduce((max, m) => Math.max(max, m.limited?.until ?? 0), 0);
    const pools = await readPools(home).catch(() => null);
    const loggedIn = (pools?.accounts ?? []).filter((a) => a.harness === harness && a.loggedIn);
    const loggedInById = new Map(loggedIn.map((a) => [a.id, a]));
    const harnessPools = (pools?.pools ?? []).filter((p) => p.harness === harness);
    const poolIds = new Set(harnessPools.flatMap((p) => p.accounts));
    const hostBinding = (pools?.bindings ?? []).find((b) => b.harness === harness && b.scope.kind === "host");
    const activeIds =
      hostBinding && !hostBinding.spill
        ? hostBinding.accounts.filter((id) => loggedInById.has(id))
        : poolIds.size > 0
          ? [...new Set([...(hostBinding?.accounts ?? []), ...poolIds])].filter((id) => loggedInById.has(id))
          : loggedIn.map((a) => a.id);
    if (activeIds.length > 0) {
      const limits = limitsFromMembers([...members], now).filter((l) => l.harness === harness);
      const resets = activeIds.map((id) => {
        const match = limits.filter((l) => l.account === id).reduce((m, l) => Math.max(m, l.until), 0);
        return match > now ? match : null;
      });
      if (resets.every((r) => r !== null)) {
        const earliest = Math.min(...(resets as number[]));
        const until = Math.max(earliest, unscopedUntil);
        return {
          quotaStatus: "limited",
          limitedUntil: until,
          quotaDetail: `All ${activeIds.length} ${harness} account(s) are limited until ${new Date(until).toISOString()}.`,
        };
      }
      if (unscopedUntil > now) {
        return {
          quotaStatus: "limited",
          limitedUntil: unscopedUntil,
          quotaDetail: `${harness} quota limited until ${new Date(unscopedUntil).toISOString()}.`,
        };
      }
      const limitedCount = resets.filter((r) => r !== null).length;
      return {
        quotaStatus: "ok",
        limitedUntil: null,
        quotaDetail:
          limitedCount > 0
            ? `${activeIds.length - limitedCount}/${activeIds.length} ${harness} account(s) available.`
            : null,
      };
    }
    if (activeMembers.length > 0) {
      const until = activeMembers.reduce((max, m) => Math.max(max, m.limited?.until ?? 0), 0);
      return {
        quotaStatus: "limited",
        limitedUntil: until,
        quotaDetail: `${harness} quota limited until ${new Date(until).toISOString()}.`,
      };
    }
    return { quotaStatus: "ok", limitedUntil: null, quotaDetail: null };
  }

  // Single-login harnesses (agy, pi, devin): active member limit marks the harness limited.
  if (activeMembers.length > 0) {
    const until = activeMembers.reduce((max, m) => Math.max(max, m.limited?.until ?? 0), 0);
    return {
      quotaStatus: "limited",
      limitedUntil: until,
      quotaDetail: `${harness} quota limited until ${new Date(until).toISOString()}.`,
    };
  }
  return { quotaStatus: "ok", limitedUntil: null, quotaDetail: null };
}

export async function collectHarnessSnapshots(
  deps: RoutingCollectorDeps,
  cache = new RoutingCatalogCache(),
): Promise<Map<RoutingHarnessName, HarnessSnapshotRecord>> {
  const now = deps.now?.() ?? Date.now();
  const entries = await Promise.all(
    ALL_HARNESSES.map(async (harness): Promise<[RoutingHarnessName, HarnessSnapshotRecord]> => {
      const installed = deps.installedHarnesses.has(harness);
      if (!installed) {
        return [
          harness,
          {
            harness,
            installed: false,
            catalogStatus: "uninstalled",
            catalogError: null,
            models: [],
            quotaStatus: "unknown",
            limitedUntil: null,
            quotaDetail: null,
          },
        ];
      }
      const listCatalog = deps.listCatalog;
      const [catalog, quota] = await Promise.all([
        listCatalog
          ? cache.read(harness, () => listCatalog(harness, "peer"), now, deps.forceRefresh)
          : Promise.resolve<CatalogCacheEntry>({
              at: now,
              status: "unavailable",
              models: [],
              error: "Live daemon unavailable",
            }),
        harnessQuotaState(deps.home, harness, deps.members, now),
      ]);
      return [
        harness,
        {
          harness,
          installed: true,
          catalogStatus: catalog.status,
          catalogError: catalog.error,
          models: catalog.models,
          quotaStatus: quota.quotaStatus,
          limitedUntil: quota.limitedUntil,
          quotaDetail: quota.quotaDetail,
        },
      ];
    }),
  );
  return new Map(entries);
}

export interface RoutingStateResult {
  config: RoutingConfigRecord;
  revision: string;
  source: "user" | "default";
  harnesses: HarnessSnapshotRecord[];
  resolved: ResolvedTierRecord[];
  diagnostics: RoutingDiagnosticRecord[];
}

export async function evaluateRoutingState(
  deps: RoutingCollectorDeps,
  options: { cache?: RoutingCatalogCache; legacyMarkdown?: string } = {},
): Promise<RoutingStateResult> {
  const { config, revision, source } = await readRoutingConfig(deps.home, deps.root);
  const snapshots = await collectHarnessSnapshots(deps, options.cache);
  const resolved = resolveAllTiers(config, snapshots);
  const diagnostics = diagnoseRoutingConfig(config, snapshots, {
    legacyMarkdown: options.legacyMarkdown,
  });
  return {
    config,
    revision,
    source,
    harnesses: [...snapshots.values()],
    resolved,
    diagnostics,
  };
}

export async function resolveSingleTier(
  deps: RoutingCollectorDeps,
  tierId: string,
  roleOverride?: RoleName,
  cache?: RoutingCatalogCache,
): Promise<ResolvedTierRecord> {
  const { config } = await readRoutingConfig(deps.home, deps.root);
  const tier = config.tiers.find((item) => item.id === tierId);
  if (!tier) {
    throw new Error(
      `Unknown routing tier "${tierId}". Available tiers: ${config.tiers.map((item) => item.id).join(", ")}`,
    );
  }
  const snapshots = await collectHarnessSnapshots(deps, cache);
  return resolveTier(tier, roleOverride ?? tier.defaultRole, snapshots);
}

export function buildEffectiveRoutingPrompt(state: RoutingStateResult): string {
  const snapshots = new Map(state.harnesses.map((snap) => [snap.harness, snap]));
  return formatEffectiveRoutingPrompt(state.config, state.resolved, snapshots);
}
