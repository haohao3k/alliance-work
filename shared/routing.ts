import { z } from "zod";
import { Harness, Role, type RoleName } from "./contracts";
import {
  allowedModel,
  BELOW_HIGH_EFFORTS,
  HIGH_EFFORT_ROLES,
  isBelowEffortFloor,
  modelFamily,
  refusedModel,
} from "./model-rules.mjs";
import { memberMode } from "./role-tools.mjs";

export const RoutingHarness = Harness;
export type RoutingHarnessName = z.infer<typeof RoutingHarness>;

export const RoutingTierId = z
  .string()
  .trim()
  .regex(/^[a-z0-9][a-z0-9-]{0,31}$/, "Tier ID must use lowercase letters, digits, or hyphens (max 32)");

export const EffortLevel = z.enum(["low", "medium", "high", "xhigh"]);
export type EffortLevelName = z.infer<typeof EffortLevel>;

const EFFORT_RANK: Record<string, number> = {
  off: 0,
  none: 0,
  minimal: 1,
  low: 2,
  medium: 3,
  high: 4,
  xhigh: 5,
  max: 6,
};

export const RouteCandidate = z.object({
  harness: RoutingHarness,
  model: z.string().trim().min(1).max(160),
  effort: z.string().trim().min(1).max(32).optional(),
  note: z.string().trim().max(200).optional(),
});
export type RouteCandidateRecord = z.infer<typeof RouteCandidate>;

export const RouteTier = z.object({
  id: RoutingTierId,
  label: z.string().trim().min(1).max(80),
  description: z.string().trim().min(1).max(300),
  defaultRole: Role.default("peer"),
  effortFloor: EffortLevel.optional(),
  count: z.number().int().min(1).max(4).default(1),
  crossFamily: z.boolean().default(false),
  candidates: z.array(RouteCandidate).min(1).max(12),
});
export type RouteTierRecord = z.infer<typeof RouteTier>;

export const EconomicalMap = z
  .object({
    codex: z.array(z.string().trim().min(1).max(160)).max(8).optional(),
    claude: z.array(z.string().trim().min(1).max(160)).max(8).optional(),
    agy: z.array(z.string().trim().min(1).max(160)).max(8).optional(),
    pi: z.array(z.string().trim().min(1).max(160)).max(8).optional(),
    devin: z.array(z.string().trim().min(1).max(160)).max(8).optional(),
  })
  .strict();

export const RoutingConfig = z
  .object({
    version: z.literal(1),
    economical: EconomicalMap.optional(),
    tiers: z.array(RouteTier).min(1).max(20),
    notes: z.string().trim().max(2000).optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    const seen = new Set<string>();
    for (let index = 0; index < value.tiers.length; index++) {
      const id = value.tiers[index].id;
      if (seen.has(id)) {
        ctx.addIssue({
          code: "custom",
          message: `Duplicate routing tier id: ${id}`,
          path: ["tiers", index, "id"],
        });
      }
      seen.add(id);
    }
  });
export type RoutingConfigRecord = z.infer<typeof RoutingConfig>;

export const CatalogThinkingOption = z.object({
  id: z.string(),
  label: z.string().optional(),
  isDefault: z.boolean().optional(),
});

export const CatalogModelInfo = z.object({
  id: z.string(),
  label: z.string().optional(),
  aliases: z.array(z.string()).optional(),
  isSelectable: z.boolean().optional(),
  thinkingOptions: z.array(CatalogThinkingOption).optional(),
  defaultThinkingOptionId: z.string().optional(),
});
export type CatalogModelInfoRecord = z.infer<typeof CatalogModelInfo>;

export const HarnessSnapshot = z.object({
  harness: RoutingHarness,
  installed: z.boolean(),
  catalogStatus: z.enum(["ok", "unavailable", "uninstalled"]),
  catalogError: z.string().nullable().optional(),
  models: z.array(CatalogModelInfo),
  quotaStatus: z.enum(["ok", "limited", "unknown"]),
  limitedUntil: z.number().nullable().optional(),
  quotaDetail: z.string().nullable().optional(),
});
export type HarnessSnapshotRecord = z.infer<typeof HarnessSnapshot>;

export const SkipReasonCode = z.enum([
  "disallowed-model",
  "uninstalled-harness",
  "missing-model",
  "catalog-unavailable",
  "invalid-effort",
  "quota-limited",
  "duplicate-family",
]);

export const SkippedCandidate = z.object({
  index: z.number().int().nonnegative(),
  harness: RoutingHarness,
  model: z.string(),
  effort: z.string().optional(),
  code: SkipReasonCode,
  detail: z.string(),
  limitedUntil: z.number().nullable().optional(),
});

export const ResolvedCandidate = z.object({
  index: z.number().int().nonnegative(),
  harness: RoutingHarness,
  role: Role,
  provider: z.string(),
  model: z.string(),
  thinkingOptionId: z.string().optional(),
  modeId: z.string().optional(),
  family: z.string(),
  verified: z.boolean(),
  note: z.string().optional(),
});
export type ResolvedCandidateRecord = z.infer<typeof ResolvedCandidate>;

export const ResolvedTier = z.object({
  tierId: z.string(),
  label: z.string(),
  description: z.string(),
  role: Role,
  count: z.number().int().min(1),
  crossFamily: z.boolean(),
  effortFloor: EffortLevel.optional(),
  status: z.enum(["ok", "degraded", "limited", "unavailable"]),
  fallbackUsed: z.boolean(),
  selected: z.array(ResolvedCandidate),
  skipped: z.array(SkippedCandidate),
});
export type ResolvedTierRecord = z.infer<typeof ResolvedTier>;

export const RoutingDiagnostic = z.object({
  severity: z.enum(["error", "warning", "info"]),
  code: z.string(),
  tierId: z.string().optional(),
  candidateIndex: z.number().int().nonnegative().optional(),
  message: z.string(),
  suggestion: z.string().optional(),
});
export type RoutingDiagnosticRecord = z.infer<typeof RoutingDiagnostic>;

function embeddedAgyEffort(model: string): string | undefined {
  return /-(low|medium|high|xhigh|max)$/.exec(model)?.[1];
}

function effortBelowFloor(effort: string | undefined, floor: EffortLevelName | undefined): boolean {
  if (!effort || !floor) return false;
  const actualRank = EFFORT_RANK[effort.trim().toLowerCase()];
  const floorRank = EFFORT_RANK[floor];
  return actualRank !== undefined && floorRank !== undefined && actualRank < floorRank;
}

function resolveCandidateEffort(
  candidate: RouteCandidateRecord,
  role: RoleName,
  tier: RouteTierRecord,
  catalogEntry: CatalogModelInfoRecord | undefined,
): { ok: true; thinkingOptionId?: string } | { ok: false; detail: string } {
  const requested =
    candidate.effort && candidate.effort.toLowerCase() !== "default" ? candidate.effort : undefined;
  if (candidate.harness === "agy") {
    const embedded = embeddedAgyEffort(catalogEntry?.id ?? candidate.model);
    if (requested && embedded && requested !== embedded) {
      return {
        ok: false,
        detail: `AGY effort "${requested}" conflicts with model ID "${catalogEntry?.id ?? candidate.model}" (embedded "${embedded}").`,
      };
    }
    return { ok: true, thinkingOptionId: embedded };
  }
  const options = catalogEntry?.thinkingOptions ?? [];
  if (requested) {
    if (catalogEntry && options.length > 0 && !options.some((opt) => opt.id === requested)) {
      return {
        ok: false,
        detail: `Effort "${requested}" is unavailable for ${catalogEntry.id}; offers ${options.map((opt) => opt.id).join(", ")}.`,
      };
    }
    return { ok: true, thinkingOptionId: requested };
  }
  const wantedFloor = tier.effortFloor ?? (HIGH_EFFORT_ROLES.has(role) ? "high" : undefined);
  if (wantedFloor) {
    if (options.some((opt) => opt.id === wantedFloor)) return { ok: true, thinkingOptionId: wantedFloor };
    if (wantedFloor === "xhigh" && options.some((opt) => opt.id === "high"))
      return { ok: true, thinkingOptionId: "high" };
  }
  const catalogDefault = options.find(
    (opt) => opt.id === catalogEntry?.defaultThinkingOptionId || opt.isDefault,
  )?.id;
  return { ok: true, thinkingOptionId: catalogDefault };
}

function findCatalogModel(
  snapshot: HarnessSnapshotRecord,
  modelId: string,
): CatalogModelInfoRecord | undefined {
  return snapshot.models.find(
    (entry) =>
      entry.isSelectable !== false &&
      allowedModel(snapshot.harness, entry.id) &&
      (entry.id === modelId || entry.aliases?.includes(modelId)),
  );
}

/**
 * Resolve one capability tier for a target role against installed profiles, live catalogs, hard
 * harness rules (AGY Gemini-only), quota holds, and optional cross-family Lens diversity.
 */
export function resolveTier(
  tier: RouteTierRecord,
  role: RoleName,
  snapshots: ReadonlyMap<RoutingHarnessName, HarnessSnapshotRecord>,
): ResolvedTierRecord {
  const selected: ResolvedCandidateRecord[] = [];
  const skipped: z.infer<typeof SkippedCandidate>[] = [];
  const usedFamilies = new Set<string>();
  const unverifiedPool: Array<{
    index: number;
    candidate: RouteCandidateRecord;
    thinkingOptionId?: string;
    family: string;
  }> = [];

  for (let index = 0; index < tier.candidates.length; index++) {
    const candidate = tier.candidates[index];
    if (!allowedModel(candidate.harness, candidate.model)) {
      skipped.push({
        index,
        harness: candidate.harness,
        model: candidate.model,
        effort: candidate.effort,
        code: "disallowed-model",
        detail: refusedModel(candidate.model),
      });
      continue;
    }
    const snapshot = snapshots.get(candidate.harness);
    if (!snapshot?.installed) {
      skipped.push({
        index,
        harness: candidate.harness,
        model: candidate.model,
        effort: candidate.effort,
        code: "uninstalled-harness",
        detail: `Harness "${candidate.harness}" is not installed in Alliance profiles.`,
      });
      continue;
    }
    if (snapshot.quotaStatus === "limited") {
      const untilText = snapshot.limitedUntil
        ? ` until ${new Date(snapshot.limitedUntil).toISOString()}`
        : "";
      skipped.push({
        index,
        harness: candidate.harness,
        model: candidate.model,
        effort: candidate.effort,
        code: "quota-limited",
        detail: snapshot.quotaDetail ?? `${candidate.harness} quota limited${untilText}.`,
        limitedUntil: snapshot.limitedUntil ?? null,
      });
      continue;
    }
    if (snapshot.catalogStatus !== "ok") {
      const effortResult = resolveCandidateEffort(candidate, role, tier, undefined);
      if (!effortResult.ok) {
        skipped.push({
          index,
          harness: candidate.harness,
          model: candidate.model,
          effort: candidate.effort,
          code: "invalid-effort",
          detail: effortResult.detail,
        });
        continue;
      }
      skipped.push({
        index,
        harness: candidate.harness,
        model: candidate.model,
        effort: candidate.effort,
        code: "catalog-unavailable",
        detail: snapshot.catalogError ?? `Live catalog unavailable for ${candidate.harness}.`,
      });
      unverifiedPool.push({
        index,
        candidate,
        thinkingOptionId: effortResult.thinkingOptionId,
        family: modelFamily(candidate.harness, candidate.model),
      });
      continue;
    }

    const entry = findCatalogModel(snapshot, candidate.model);
    if (!entry) {
      skipped.push({
        index,
        harness: candidate.harness,
        model: candidate.model,
        effort: candidate.effort,
        code: "missing-model",
        detail: `Model "${candidate.model}" is not in the live ${candidate.harness} catalog.`,
      });
      continue;
    }

    const effortResult = resolveCandidateEffort(candidate, role, tier, entry);
    if (!effortResult.ok) {
      skipped.push({
        index,
        harness: candidate.harness,
        model: candidate.model,
        effort: candidate.effort,
        code: "invalid-effort",
        detail: effortResult.detail,
      });
      continue;
    }

    const family = modelFamily(candidate.harness, entry.id);
    if (tier.crossFamily && usedFamilies.has(family)) {
      skipped.push({
        index,
        harness: candidate.harness,
        model: entry.id,
        effort: effortResult.thinkingOptionId,
        code: "duplicate-family",
        detail: `Skipped duplicate model family "${family}" to preserve cross-family independence.`,
      });
      continue;
    }

    if (selected.length < tier.count) {
      usedFamilies.add(family);
      selected.push({
        index,
        harness: candidate.harness,
        role,
        provider: `alliance-${candidate.harness}-${role}/${entry.id}`,
        model: entry.id,
        ...(effortResult.thinkingOptionId ? { thinkingOptionId: effortResult.thinkingOptionId } : {}),
        ...(memberMode(candidate.harness, role, undefined)
          ? { modeId: memberMode(candidate.harness, role, undefined) as string }
          : {}),
        family,
        verified: true,
        ...(candidate.note ? { note: candidate.note } : {}),
      });
    }
  }

  // If live catalog discovery failed for an installed healthy harness and we still lack enough slots,
  // allow an explicit unverified fallback (flagged `verified: false` and `status: "degraded"`).
  if (selected.length < tier.count) {
    for (const item of unverifiedPool) {
      if (selected.length >= tier.count) break;
      if (tier.crossFamily && usedFamilies.has(item.family)) continue;
      usedFamilies.add(item.family);
      selected.push({
        index: item.index,
        harness: item.candidate.harness,
        role,
        provider: `alliance-${item.candidate.harness}-${role}/${item.candidate.model}`,
        model: item.candidate.model,
        ...(item.thinkingOptionId ? { thinkingOptionId: item.thinkingOptionId } : {}),
        ...(memberMode(item.candidate.harness, role, undefined)
          ? { modeId: memberMode(item.candidate.harness, role, undefined) as string }
          : {}),
        family: item.family,
        verified: false,
        ...(item.candidate.note ? { note: item.candidate.note } : {}),
      });
    }
  }

  const anyLimited = skipped.some((item) => item.code === "quota-limited");
  const fallbackUsed =
    selected.length > 0 &&
    (selected[0].index > 0 ||
      (tier.count > 1 && selected.some((item, idx) => item.index !== idx)) ||
      selected.some((item) => !item.verified));

  let status: ResolvedTierRecord["status"];
  if (selected.length === 0) {
    status = anyLimited ? "limited" : "unavailable";
  } else if (selected.length < tier.count || selected.some((item) => !item.verified)) {
    status = "degraded";
  } else {
    status = "ok";
  }

  return {
    tierId: tier.id,
    label: tier.label,
    description: tier.description,
    role,
    count: tier.count,
    crossFamily: tier.crossFamily,
    ...(tier.effortFloor ? { effortFloor: tier.effortFloor } : {}),
    status,
    fallbackUsed,
    selected,
    skipped,
  };
}

export function resolveAllTiers(
  config: RoutingConfigRecord,
  snapshots: ReadonlyMap<RoutingHarnessName, HarnessSnapshotRecord>,
): ResolvedTierRecord[] {
  return config.tiers.map((tier) => resolveTier(tier, tier.defaultRole, snapshots));
}

function suggestAlternative(
  harness: RoutingHarnessName,
  snapshot: HarnessSnapshotRecord | undefined,
): string | undefined {
  if (snapshot?.catalogStatus !== "ok") return undefined;
  const usable = snapshot.models
    .filter((entry) => entry.isSelectable !== false && allowedModel(harness, entry.id))
    .map((entry) => entry.id);
  if (!usable.length) return undefined;
  return `Available ${harness} models: ${usable.slice(0, 6).join(", ")}${usable.length > 6 ? "…" : ""}`;
}

/**
 * Audit every tier candidate, economical default, and optional legacy `model-routing.md` file
 * against installed profiles, live catalogs, AGY Gemini-only rules, effort floors, and quota limits.
 */
export function diagnoseRoutingConfig(
  config: RoutingConfigRecord,
  snapshots: ReadonlyMap<RoutingHarnessName, HarnessSnapshotRecord>,
  options: { legacyMarkdown?: string } = {},
): RoutingDiagnosticRecord[] {
  const diagnostics: RoutingDiagnosticRecord[] = [];
  const unavailableReported = new Set<RoutingHarnessName>();
  const resolved = resolveAllTiers(config, snapshots);

  for (const [tierIndex, tier] of config.tiers.entries()) {
    const result = resolved[tierIndex];

    if (result.status === "unavailable") {
      diagnostics.push({
        severity: "error",
        code: "tier-unavailable",
        tierId: tier.id,
        message: `Tier "${tier.id}" has no usable route on this host.`,
        suggestion: "Add an installed harness and live-catalog model to this tier's fallback chain.",
      });
    } else if (result.status === "limited") {
      diagnostics.push({
        severity: "warning",
        code: "tier-limited",
        tierId: tier.id,
        message: `Tier "${tier.id}" has no unthrottled route right now (all available candidates are quota-limited).`,
        suggestion: "Add a fallback candidate on another harness or wait for the quota reset.",
      });
    } else if (result.selected.length < tier.count) {
      diagnostics.push({
        severity: "warning",
        code: "tier-shortfall",
        tierId: tier.id,
        message: `Tier "${tier.id}" requested ${tier.count}${tier.crossFamily ? " cross-family" : ""} route(s), but only ${result.selected.length} resolved.`,
        suggestion: tier.crossFamily
          ? "Ensure at least two distinct model families are configured on installed harnesses."
          : "Add another valid candidate to cover all slots.",
      });
    }

    for (let index = 0; index < tier.candidates.length; index++) {
      const candidate = tier.candidates[index];
      const snapshot = snapshots.get(candidate.harness);

      if (!allowedModel(candidate.harness, candidate.model)) {
        diagnostics.push({
          severity: "error",
          code: "disallowed-model",
          tierId: tier.id,
          candidateIndex: index,
          message: `Tier "${tier.id}" candidate #${index + 1} (${candidate.harness}/${candidate.model}): ${refusedModel(candidate.model)}`,
          suggestion: suggestAlternative(candidate.harness, snapshot),
        });
        continue;
      }

      if (!snapshot?.installed) {
        diagnostics.push({
          severity: "warning",
          code: "uninstalled-harness",
          tierId: tier.id,
          candidateIndex: index,
          message: `Tier "${tier.id}" candidate #${index + 1} targets uninstalled harness "${candidate.harness}".`,
          suggestion: `Install ${candidate.harness} profiles or remove this entry from routing.json.`,
        });
        continue;
      }

      if (snapshot.catalogStatus === "ok") {
        const entry = findCatalogModel(snapshot, candidate.model);
        if (!entry) {
          diagnostics.push({
            severity: "warning",
            code: "missing-model",
            tierId: tier.id,
            candidateIndex: index,
            message: `Tier "${tier.id}" candidate #${index + 1} model "${candidate.model}" is absent from the live ${candidate.harness} catalog.`,
            suggestion: suggestAlternative(candidate.harness, snapshot),
          });
          continue;
        }
        const effortResult = resolveCandidateEffort(candidate, tier.defaultRole, tier, entry);
        if (!effortResult.ok) {
          diagnostics.push({
            severity: "error",
            code: "invalid-effort",
            tierId: tier.id,
            candidateIndex: index,
            message: `Tier "${tier.id}" candidate #${index + 1}: ${effortResult.detail}`,
          });
        } else {
          const eff = effortResult.thinkingOptionId;
          if (effortBelowFloor(eff, tier.effortFloor) || isBelowEffortFloor(tier.defaultRole, eff)) {
            diagnostics.push({
              severity: "warning",
              code: "below-effort-floor",
              tierId: tier.id,
              candidateIndex: index,
              message: `Tier "${tier.id}" candidate #${index + 1} (${candidate.harness}/${entry.id}) resolves to effort "${eff}", below floor "${tier.effortFloor ?? "high"}".`,
              suggestion:
                candidate.harness === "agy"
                  ? "Pick a -high or -xhigh AGY model ID."
                  : `Raise effort to "${tier.effortFloor ?? "high"}" or higher.`,
            });
          }
        }
      } else if (snapshot.catalogStatus === "unavailable" && !unavailableReported.has(candidate.harness)) {
        unavailableReported.add(candidate.harness);
        const needsLogin = /authentication required|not logged in|not authenticated/i.test(
          snapshot.catalogError ?? "",
        );
        diagnostics.push({
          severity: "warning",
          code: "catalog-unavailable",
          message: `Live catalog for "${candidate.harness}" could not be read (${snapshot.catalogError ?? "unknown error"}).`,
          ...(candidate.harness === "agy" && needsLogin
            ? {
                suggestion:
                  "Sign in with `alliance-work login agy <role>` or link shared auth with `alliance-work auth agy --from <token-path>`.",
              }
            : {}),
        });
      }

      if (snapshot.quotaStatus === "limited" && index === 0) {
        const until = snapshot.limitedUntil ? new Date(snapshot.limitedUntil).toISOString() : "reset";
        const fallback = result.selected[0];
        diagnostics.push({
          severity: "info",
          code: "primary-quota-limited",
          tierId: tier.id,
          candidateIndex: index,
          message: `Tier "${tier.id}" primary ${candidate.harness}/${candidate.model} is quota-limited until ${until}${fallback ? `; currently routing to ${fallback.harness}/${fallback.model}` : ""}.`,
        });
      }
    }
  }

  // Validate per-harness economical defaults too (fallback preference lists: warn only if none match live catalog).
  for (const [harness, models] of Object.entries(config.economical ?? {}) as [
    RoutingHarnessName,
    string[] | undefined,
  ][]) {
    if (!models?.length) continue;
    const snapshot = snapshots.get(harness);
    for (const model of models) {
      if (!allowedModel(harness, model)) {
        diagnostics.push({
          severity: "error",
          code: "disallowed-economical-model",
          message: `Economical default ${harness}/${model}: ${refusedModel(model)}`,
        });
      }
    }
    if (
      snapshot?.installed &&
      snapshot.catalogStatus === "ok" &&
      !models.some((model) => allowedModel(harness, model) && findCatalogModel(snapshot, model))
    ) {
      diagnostics.push({
        severity: "warning",
        code: "missing-economical-model",
        message: `None of the economical defaults for ${harness} (${models.join(", ")}) exist in the live catalog.`,
        suggestion: suggestAlternative(harness, snapshot),
      });
    }
  }

  // Audit legacy model-routing.md for dead harness references so operators see why prose drifted.
  const legacy = options.legacyMarkdown?.trim();
  if (legacy) {
    const checks: Array<{ harness: RoutingHarnessName; pattern: RegExp }> = [
      { harness: "agy", pattern: /\b(?:AGY|gemini-4-)/i },
      { harness: "devin", pattern: /\bDevin\s+ACP\b/i },
    ];
    for (const { harness, pattern } of checks) {
      const snap = snapshots.get(harness);
      if (pattern.test(legacy) && !snap?.installed) {
        diagnostics.push({
          severity: "info",
          code: "stale-legacy-markdown",
          message: `Legacy model-routing.md still references "${harness}", which is not installed on this host. Active routing now uses routing.json.`,
          suggestion: "Edit routing.json (or Model Routing in Alliance Work UI); model-routing.md is legacy.",
        });
      }
    }
  }

  return diagnostics;
}

/**
 * Render a compact, live-filtered Effective Model Routing table for Director & Lead system prompts.
 * Only verified/usable routes are advertised so owners never guess dead harnesses or stale IDs.
 */
export function formatEffectiveRoutingPrompt(
  config: RoutingConfigRecord,
  resolved: readonly ResolvedTierRecord[],
  snapshots: ReadonlyMap<RoutingHarnessName, HarnessSnapshotRecord>,
): string {
  const installed = [...snapshots.values()]
    .filter((snap) => snap.installed)
    .map((snap) => {
      if (snap.quotaStatus === "limited") {
        const until = snap.limitedUntil ? ` until ${new Date(snap.limitedUntil).toISOString()}` : "";
        return `${snap.harness} (LIMITED${until})`;
      }
      return snap.harness;
    });

  const lines: string[] = [
    "# Model routing (effective, live-filtered; guidance, not a hard limit)",
    `Installed harnesses on this host: ${installed.length ? installed.join(", ") : "none"}.`,
    "AGY runs Gemini only (effort is encoded in the AGY model ID). Owner roles (`director`, `lead`) keep a `high` effort floor. Raise model or effort for a specific unresolved problem and record why in the assignment.",
    "Run `alliance-work route resolve --tier <tier> [--role <role>]` before delegating if quota shifts mid-session.",
    "",
    "| Tier | Work | Active route (`provider/model`) | Effort | Status |",
    "|---|---|---|---|---|",
  ];

  for (const tier of resolved) {
    const routeCell = tier.selected.length
      ? tier.selected
          .map(
            (pick) =>
              `\`${pick.provider}\`${tier.crossFamily ? ` (${pick.family})` : ""}${pick.verified ? "" : " [unverified]"}`,
          )
          .join(" + ")
      : "_none available_";
    const effortCell = tier.selected.length
      ? tier.selected
          .map((pick) =>
            pick.harness === "agy"
              ? `${pick.thinkingOptionId ?? "model-id"} (in ID)`
              : (pick.thinkingOptionId ?? "default"),
          )
          .join(" / ")
      : "—";
    const limitedPrimary = tier.skipped.find((s) => s.code === "quota-limited");
    const statusCell =
      tier.status === "ok" && !tier.fallbackUsed
        ? "primary"
        : tier.status === "ok" && tier.fallbackUsed
          ? limitedPrimary
            ? `fallback (${limitedPrimary.harness} limited)`
            : "fallback"
          : tier.status === "degraded"
            ? "degraded"
            : tier.status === "limited"
              ? "quota-limited"
              : "unavailable";
    lines.push(`| \`${tier.tierId}\` | ${tier.label} | ${routeCell} | ${effortCell} | ${statusCell} |`);
  }

  if (config.notes?.trim()) {
    lines.push("", `Operator note: ${config.notes.trim()}`);
  }
  return lines.join("\n");
}

/** Check whether an effort string is strictly below "high" (re-exported for UI validation). */
export const isBelowHighEffort = (effort: string | undefined) =>
  typeof effort === "string" && BELOW_HIGH_EFFORTS.has(effort.trim().toLowerCase());
