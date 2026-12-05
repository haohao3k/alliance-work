import { allowedModel, refusedModel } from "./model-rules.mjs";
import {
  DEFAULT_OBSERVER_SWEEP,
  DEFAULT_OBSERVER_SYSTEM1,
  DEFAULT_OBSERVER_SYSTEM2,
  isStrongObserverModel,
  isWeakObserverModel,
  OBSERVER_SYSTEM2_PROVIDERS,
  ObserverConfigSaveInput,
  type ObserverConfigSaveInputRecord,
  type ObserverConfigStateRecord,
  type ObserverConfigTestInputRecord,
  type ObserverResolvedSystem2Record,
  type ObserverSystem1AdapterName,
  type ObserverSystem2EffortName,
  type ObserverSystem2ModeName,
  ObserverSystem2Provider,
  type ObserverSystem2ProviderName,
  SIGNAL_ONLY_ESCALATION_ERROR,
  validateObserverEndpoint,
} from "./observer-contracts";
import type { CatalogModelInfoRecord, HarnessSnapshotRecord, ResolvedTierRecord } from "./routing";

export const OBSERVER_HARNESSES: readonly ObserverSystem2ProviderName[] = OBSERVER_SYSTEM2_PROVIDERS;
export const STRONG_TIER_FALLBACK_ORDER = ["observer-verify", "review-architecture", "orchestrate"] as const;
/** Demon Invariant #2 (`signal_only_escalation`): UI drafts are strictly locked to `"card-only"`. */
export const LOCKED_OBSERVER_ESCALATION_ACTION = "card-only" as const;

export function isSupportedSystem2Provider(value: string): value is ObserverSystem2ProviderName {
  return ObserverSystem2Provider.safeParse(value).success;
}

export type ObserverDraft = {
  baseRevision: string;
  system1: {
    enabled: boolean;
    adapter: ObserverSystem1AdapterName;
    endpoint: string;
    model: string;
    warnProbability: string;
    escalateProbability: string;
    urgencyThreshold: string;
    timeoutMs: string;
    /** Local unsaved API key typed/pasted by the Human; cleared immediately on save. */
    newApiKey: string;
    /** True when the Human explicitly stages removal of the host's saved API key. */
    clearApiKey: boolean;
  };
  system2: {
    mode: ObserverSystem2ModeName;
    /** True = Auto Strong Tier (provider=null, model=null); false = pin specific provider + model. */
    autoStrongTier: boolean;
    provider: string;
    model: string;
    effort: ObserverSystem2EffortName;
    /** Locked to `"card-only"` by Demon Invariant #2 (`signal_only_escalation`). */
    escalationAction: typeof LOCKED_OBSERVER_ESCALATION_ACTION;
  };
  sweep: {
    srcwalkPath: string;
    maxChunksPerSweep: string;
    maxFilesPerChunk: string;
    maxChunkBytes: string;
    idleOnly: boolean;
  };
};

export type ObserverFieldKey =
  | "system1.endpoint"
  | "system1.model"
  | "system1.apiKey"
  | "system1.warnProbability"
  | "system1.escalateProbability"
  | "system1.urgencyThreshold"
  | "system1.timeoutMs"
  | "system2.provider"
  | "system2.model"
  | "system2.escalationAction"
  | "sweep.srcwalkPath"
  | "sweep.maxChunksPerSweep"
  | "sweep.maxFilesPerChunk"
  | "sweep.maxChunkBytes";

export type ObserverFieldErrors = Partial<Record<ObserverFieldKey, string>>;

export type ObserverDraftValidation =
  | {
      ok: true;
      payload: Omit<ObserverConfigSaveInputRecord, "revision" | "grant">;
      warnings: string[];
    }
  | {
      ok: false;
      fieldErrors: ObserverFieldErrors;
      warnings: string[];
    };

export type ApiKeyBadgeState = {
  label: string;
  tone: "ok" | "warn" | "muted";
  hasEffectiveKey: boolean;
};

export type StrongTierPreview = {
  tierId: string;
  harness: string;
  model: string;
  effort: string;
  summary: string;
};

export type CatalogModelEntry = {
  model: CatalogModelInfoRecord;
  isStrong: boolean;
  isWeak: boolean;
};

export type PartitionedCatalog = {
  installed: boolean;
  catalogStatus: HarnessSnapshotRecord["catalogStatus"];
  quotaStatus: HarnessSnapshotRecord["quotaStatus"];
  strong: CatalogModelEntry[];
  other: CatalogModelEntry[];
};

export function createObserverDraft(state: ObserverConfigStateRecord): ObserverDraft {
  const autoStrongTier = state.system2.provider === null && state.system2.model === null;
  return {
    baseRevision: state.revision,
    system1: {
      enabled: state.system1.enabled,
      adapter: state.system1.adapter,
      endpoint: state.system1.endpoint,
      model: state.system1.model,
      warnProbability: String(state.system1.warnProbability),
      escalateProbability: String(state.system1.escalateProbability),
      urgencyThreshold: String(state.system1.urgencyThreshold),
      timeoutMs: String(state.system1.timeoutMs),
      newApiKey: "",
      clearApiKey: false,
    },
    system2: {
      mode: state.system2.mode,
      autoStrongTier,
      provider: state.system2.provider ?? "",
      model: state.system2.model ?? "",
      effort: state.system2.effort,
      escalationAction: LOCKED_OBSERVER_ESCALATION_ACTION,
    },
    sweep: {
      srcwalkPath: state.sweep.srcwalkPath ?? "",
      maxChunksPerSweep: String(state.sweep.maxChunksPerSweep),
      maxFilesPerChunk: String(state.sweep.maxFilesPerChunk),
      maxChunkBytes: String(state.sweep.maxChunkBytes),
      idleOnly: state.sweep.idleOnly,
    },
  };
}

/**
 * Reset draft fields to shipped defaults while preserving any saved API key on the host
 * (credentials are only cleared when the Human explicitly clicks "Clear key").
 */
export function createDefaultObserverDraft(base: ObserverConfigStateRecord): ObserverDraft {
  return {
    baseRevision: base.revision,
    system1: {
      enabled: DEFAULT_OBSERVER_SYSTEM1.enabled,
      adapter: DEFAULT_OBSERVER_SYSTEM1.adapter,
      endpoint: DEFAULT_OBSERVER_SYSTEM1.endpoint,
      model: DEFAULT_OBSERVER_SYSTEM1.model,
      warnProbability: String(DEFAULT_OBSERVER_SYSTEM1.warnProbability),
      escalateProbability: String(DEFAULT_OBSERVER_SYSTEM1.escalateProbability),
      urgencyThreshold: String(DEFAULT_OBSERVER_SYSTEM1.urgencyThreshold),
      timeoutMs: String(DEFAULT_OBSERVER_SYSTEM1.timeoutMs),
      newApiKey: "",
      clearApiKey: false,
    },
    system2: {
      mode: DEFAULT_OBSERVER_SYSTEM2.mode,
      autoStrongTier: true,
      provider: "",
      model: "",
      effort: DEFAULT_OBSERVER_SYSTEM2.effort,
      escalationAction: LOCKED_OBSERVER_ESCALATION_ACTION,
    },
    sweep: {
      srcwalkPath: DEFAULT_OBSERVER_SWEEP.srcwalkPath ?? "",
      maxChunksPerSweep: String(DEFAULT_OBSERVER_SWEEP.maxChunksPerSweep),
      maxFilesPerChunk: String(DEFAULT_OBSERVER_SWEEP.maxFilesPerChunk),
      maxChunkBytes: String(DEFAULT_OBSERVER_SWEEP.maxChunkBytes),
      idleOnly: DEFAULT_OBSERVER_SWEEP.idleOnly,
    },
  };
}

export function parseFiniteNumber(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed || !/^-?(?:\d+(?:\.\d*)?|\.\d+)$/.test(trimmed)) return null;
  const value = Number(trimmed);
  return Number.isFinite(value) ? value : null;
}

export function parseStrictInteger(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed || !/^\d+$/.test(trimmed)) return null;
  const value = Number(trimmed);
  return Number.isSafeInteger(value) ? value : null;
}

export function apiKeyBadgeState(draft: ObserverDraft, initial: ObserverConfigStateRecord): ApiKeyBadgeState {
  if (draft.system1.newApiKey.trim().length > 0) {
    return {
      label: "New key staged (unsaved)",
      tone: "warn",
      hasEffectiveKey: true,
    };
  }
  if (draft.system1.clearApiKey && initial.system1.hasApiKey) {
    return {
      label: "Will clear on save",
      tone: "warn",
      hasEffectiveKey: false,
    };
  }
  if (initial.system1.hasApiKey) {
    const hint = initial.system1.apiKeyHint?.trim();
    return {
      label: hint ? `Configured ${hint}` : "Configured",
      tone: "ok",
      hasEffectiveKey: true,
    };
  }
  return {
    label: "Not set",
    tone: "muted",
    hasEffectiveKey: false,
  };
}

/** Defensively strip any staged secret key from client error/notice text before rendering. */
export function redactObserverSecret(text: string, secret: string): string {
  const trimmed = secret.trim();
  if (!text || trimmed.length < 4) return text;
  let cleaned = text.split(trimmed).join("[REDACTED]");
  const encoded = encodeURIComponent(trimmed);
  if (encoded !== trimmed && encoded.length >= 4) {
    cleaned = cleaned.split(encoded).join("[REDACTED]");
  }
  return cleaned;
}

export function isObserverDraftDirty(draft: ObserverDraft, initial: ObserverConfigStateRecord): boolean {
  if (draft.system1.newApiKey.trim().length > 0) return true;
  if (draft.system1.clearApiKey && initial.system1.hasApiKey) return true;
  if (draft.system1.enabled !== initial.system1.enabled) return true;
  if (draft.system1.adapter !== initial.system1.adapter) return true;
  if (draft.system1.endpoint.trim() !== initial.system1.endpoint.trim()) return true;
  if (draft.system1.model.trim() !== initial.system1.model.trim()) return true;
  if (parseFiniteNumber(draft.system1.warnProbability) !== initial.system1.warnProbability) return true;
  if (parseFiniteNumber(draft.system1.escalateProbability) !== initial.system1.escalateProbability) {
    return true;
  }
  if (parseFiniteNumber(draft.system1.urgencyThreshold) !== initial.system1.urgencyThreshold) return true;
  if (parseStrictInteger(draft.system1.timeoutMs) !== initial.system1.timeoutMs) return true;

  if (draft.system2.mode !== initial.system2.mode) return true;
  const effProvider = draft.system2.autoStrongTier ? null : draft.system2.provider.trim() || null;
  const effModel = draft.system2.autoStrongTier ? null : draft.system2.model.trim() || null;
  if (effProvider !== initial.system2.provider) return true;
  if (effModel !== initial.system2.model) return true;
  if (draft.system2.effort !== initial.system2.effort) return true;

  const effSrcwalk = draft.sweep.srcwalkPath.trim() || null;
  if (effSrcwalk !== initial.sweep.srcwalkPath) return true;
  if (parseStrictInteger(draft.sweep.maxChunksPerSweep) !== initial.sweep.maxChunksPerSweep) return true;
  if (parseStrictInteger(draft.sweep.maxFilesPerChunk) !== initial.sweep.maxFilesPerChunk) return true;
  if (parseStrictInteger(draft.sweep.maxChunkBytes) !== initial.sweep.maxChunkBytes) return true;
  if (draft.sweep.idleOnly !== initial.sweep.idleOnly) return true;

  return false;
}

export function validateObserverDraft(
  draft: ObserverDraft,
  initial: ObserverConfigStateRecord,
): ObserverDraftValidation {
  const fieldErrors: ObserverFieldErrors = {};
  const warnings: string[] = [];

  const endpointTrimmed = draft.system1.endpoint.trim();
  const modelTrimmed = draft.system1.model.trim();
  const newApiKeyTrimmed = draft.system1.newApiKey.trim();

  if (endpointTrimmed.length > 512) {
    fieldErrors["system1.endpoint"] = "Endpoint URL must be 512 characters or fewer.";
  } else if (endpointTrimmed) {
    const valid = validateObserverEndpoint(endpointTrimmed);
    if (!valid.ok) fieldErrors["system1.endpoint"] = valid.error;
  } else if (draft.system1.enabled) {
    fieldErrors["system1.endpoint"] = "Endpoint URL is required when System 1 is enabled.";
  }

  if (modelTrimmed.length > 160) {
    fieldErrors["system1.model"] = "Model ID must be 160 characters or fewer.";
  } else if (draft.system1.enabled && !modelTrimmed) {
    fieldErrors["system1.model"] = "Model ID is required when System 1 is enabled.";
  }

  if (newApiKeyTrimmed.length > 512) {
    fieldErrors["system1.apiKey"] = "API key must be 512 characters or fewer.";
  }
  if (draft.system1.clearApiKey && newApiKeyTrimmed.length > 0) {
    fieldErrors["system1.apiKey"] = "Cannot set a new API key and clear the saved key at the same time.";
  }

  const warnProb = parseFiniteNumber(draft.system1.warnProbability);
  if (warnProb === null || warnProb < 0 || warnProb > 1) {
    fieldErrors["system1.warnProbability"] = "Warn probability must be a number between 0 and 1.";
  }

  const escalateProb = parseFiniteNumber(draft.system1.escalateProbability);
  if (escalateProb === null || escalateProb < 0 || escalateProb > 1) {
    fieldErrors["system1.escalateProbability"] = "Escalate probability must be a number between 0 and 1.";
  }

  if (
    warnProb !== null &&
    escalateProb !== null &&
    !fieldErrors["system1.warnProbability"] &&
    !fieldErrors["system1.escalateProbability"] &&
    warnProb > escalateProb
  ) {
    fieldErrors["system1.warnProbability"] =
      "Warn probability must be less than or equal to escalate probability.";
  }

  const urgencyThreshold = parseFiniteNumber(draft.system1.urgencyThreshold);
  if (urgencyThreshold === null || urgencyThreshold < 0 || urgencyThreshold > 2) {
    fieldErrors["system1.urgencyThreshold"] = "Urgency threshold must be a number between 0 and 2.";
  }

  const timeoutMs = parseStrictInteger(draft.system1.timeoutMs);
  if (timeoutMs === null || timeoutMs < 1_000 || timeoutMs > 120_000) {
    fieldErrors["system1.timeoutMs"] = "Timeout must be a whole number between 1000 and 120000 ms.";
  }

  const effProviderRaw = draft.system2.autoStrongTier ? null : draft.system2.provider.trim() || null;
  const effModel = draft.system2.autoStrongTier ? null : draft.system2.model.trim() || null;
  let validatedProvider: ObserverSystem2ProviderName | null = null;

  if (!draft.system2.autoStrongTier) {
    if (!effProviderRaw) {
      fieldErrors["system2.provider"] = "Select a provider harness or switch to Auto Strong Tier.";
    } else if (!isSupportedSystem2Provider(effProviderRaw)) {
      fieldErrors["system2.provider"] =
        `Unsupported System 2 provider "${effProviderRaw}". Choose one of: ${OBSERVER_SYSTEM2_PROVIDERS.join(", ")}.`;
    } else {
      validatedProvider = effProviderRaw;
    }
    if (!effModel) {
      fieldErrors["system2.model"] = "Select or enter a strong model ID, or switch to Auto Strong Tier.";
    } else if (effModel.length > 160) {
      fieldErrors["system2.model"] = "Model ID must be 160 characters or fewer.";
    } else if (effProviderRaw && !allowedModel(effProviderRaw, effModel)) {
      fieldErrors["system2.model"] = refusedModel(effModel);
    } else if (isWeakObserverModel(effModel)) {
      fieldErrors["system2.model"] =
        `System 2 verifier requires a strong reasoning model (Opus / Neon / strong tier); "${effModel}" is a weak/fast model.`;
    }
  }

  const escalationAction: string = draft.system2.escalationAction;
  if (escalationAction !== LOCKED_OBSERVER_ESCALATION_ACTION) {
    fieldErrors["system2.escalationAction"] = SIGNAL_ONLY_ESCALATION_ERROR;
  }

  const srcwalkTrimmed = draft.sweep.srcwalkPath.trim();
  if (srcwalkTrimmed.length > 512) {
    fieldErrors["sweep.srcwalkPath"] = "srcwalk path must be 512 characters or fewer.";
  }

  const maxChunksPerSweep = parseStrictInteger(draft.sweep.maxChunksPerSweep);
  if (maxChunksPerSweep === null || maxChunksPerSweep < 1 || maxChunksPerSweep > 200) {
    fieldErrors["sweep.maxChunksPerSweep"] = "Max chunks / sweep must be a whole number from 1 to 200.";
  }

  const maxFilesPerChunk = parseStrictInteger(draft.sweep.maxFilesPerChunk);
  if (maxFilesPerChunk === null || maxFilesPerChunk < 1 || maxFilesPerChunk > 50) {
    fieldErrors["sweep.maxFilesPerChunk"] = "Max files / chunk must be a whole number from 1 to 50.";
  }

  const maxChunkBytes = parseStrictInteger(draft.sweep.maxChunkBytes);
  if (maxChunkBytes === null || maxChunkBytes < 4_096 || maxChunkBytes > 262_144) {
    fieldErrors["sweep.maxChunkBytes"] = "Max chunk size must be a whole number from 4096 to 262144 bytes.";
  }

  // Helpful non-blocking warnings.
  const badge = apiKeyBadgeState(draft, initial);
  if (draft.system1.enabled && !badge.hasEffectiveKey) {
    warnings.push(
      "System 1 is enabled without an API key; remote HTTPS endpoints typically require a key before traffic succeeds.",
    );
  }
  if (
    !draft.system2.autoStrongTier &&
    validatedProvider &&
    effModel &&
    !isWeakObserverModel(effModel) &&
    !isStrongObserverModel(validatedProvider, effModel)
  ) {
    warnings.push(
      `"${effModel}" is not recognized in the strong reasoning tier (Opus / Neon / Carbon / Fable / Astra). Confirm it has strong verification quality.`,
    );
  }

  if (Object.keys(fieldErrors).length > 0) {
    return { ok: false, fieldErrors, warnings };
  }

  const clearApiKey = draft.system1.clearApiKey && initial.system1.hasApiKey && newApiKeyTrimmed.length === 0;
  const candidate: Omit<ObserverConfigSaveInputRecord, "revision" | "grant"> = {
    system1: {
      enabled: draft.system1.enabled,
      adapter: draft.system1.adapter,
      endpoint: endpointTrimmed,
      model: modelTrimmed,
      warnProbability: warnProb as number,
      escalateProbability: escalateProb as number,
      urgencyThreshold: urgencyThreshold as number,
      timeoutMs: timeoutMs as number,
      ...(newApiKeyTrimmed.length > 0 ? { apiKey: newApiKeyTrimmed } : {}),
      ...(clearApiKey ? { clearApiKey: true } : {}),
    },
    system2: {
      mode: draft.system2.mode,
      provider: validatedProvider,
      model: effModel,
      effort: draft.system2.effort,
      escalationAction: LOCKED_OBSERVER_ESCALATION_ACTION,
    },
    sweep: {
      srcwalkPath: srcwalkTrimmed || null,
      maxChunksPerSweep: maxChunksPerSweep as number,
      maxFilesPerChunk: maxFilesPerChunk as number,
      maxChunkBytes: maxChunkBytes as number,
      idleOnly: draft.sweep.idleOnly,
    },
  };

  // Final contract check so UI validation never diverges from Zod schema refinements.
  const parsed = ObserverConfigSaveInput.safeParse(candidate);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      const key = issue.path.join(".") as ObserverFieldKey;
      if (!fieldErrors[key]) {
        fieldErrors[key] = issue.message;
      }
    }
    return { ok: false, fieldErrors, warnings };
  }

  return {
    ok: true,
    payload: {
      system1: parsed.data.system1,
      system2: parsed.data.system2,
      sweep: parsed.data.sweep,
    },
    warnings,
  };
}

export function buildObserverTestInput(
  draft: ObserverDraft,
  initial: ObserverConfigStateRecord,
  grant?: string,
): { ok: true; input: ObserverConfigTestInputRecord; needsGrant: boolean } | { ok: false; error: string } {
  const endpointCheck = validateObserverEndpoint(draft.system1.endpoint);
  if (!endpointCheck.ok) {
    return { ok: false, error: endpointCheck.error };
  }
  const modelTrimmed = draft.system1.model.trim();
  if (!modelTrimmed) {
    return { ok: false, error: "Enter a Decision Model ID before testing the endpoint." };
  }
  const timeoutMs = parseStrictInteger(draft.system1.timeoutMs);
  if (timeoutMs === null || timeoutMs < 1_000 || timeoutMs > 120_000) {
    return { ok: false, error: "Timeout must be a whole number between 1000 and 120000 ms." };
  }

  const newKeyTrimmed = draft.system1.newApiKey.trim();
  const hasUnsavedEndpoint = endpointCheck.normalized !== initial.system1.endpoint.trim();
  const hasUnsavedKey = newKeyTrimmed.length > 0;

  if (draft.system1.clearApiKey && initial.system1.hasApiKey && !hasUnsavedKey) {
    return {
      ok: false,
      error: "API key removal is staged. Undo clear or save changes before testing.",
    };
  }

  const needsGrant = hasUnsavedEndpoint || hasUnsavedKey;
  if (needsGrant && !grant) {
    return {
      ok: false,
      error: "Unlock with your Human passphrase above to test an unsaved endpoint or API key.",
    };
  }

  const input: ObserverConfigTestInputRecord = {
    adapter: draft.system1.adapter,
    model: modelTrimmed,
    timeoutMs,
    ...(grant ? { grant } : {}),
    ...(hasUnsavedEndpoint ? { endpoint: endpointCheck.normalized } : {}),
    ...(hasUnsavedKey ? { apiKey: newKeyTrimmed } : {}),
  };

  return { ok: true, input, needsGrant };
}

export function isRevisionConflictError(message: string): boolean {
  return /\b409\b|revision|stale|modified concurrently|changed on the host/i.test(message);
}

export function partitionStrongCatalogModels(
  harnesses: readonly HarnessSnapshotRecord[] | undefined,
  harness: ObserverSystem2ProviderName,
): PartitionedCatalog {
  const snap = harnesses?.find((h) => h.harness === harness);
  if (!snap) {
    return {
      installed: false,
      catalogStatus: "uninstalled",
      quotaStatus: "unknown",
      strong: [],
      other: [],
    };
  }
  const strong: CatalogModelEntry[] = [];
  const other: CatalogModelEntry[] = [];
  for (const model of snap.models) {
    if (model.isSelectable === false) continue;
    if (!allowedModel(harness, model.id)) continue;
    const entry: CatalogModelEntry = {
      model,
      isStrong: isStrongObserverModel(harness, model.id),
      isWeak: isWeakObserverModel(model.id),
    };
    if (entry.isStrong) strong.push(entry);
    else other.push(entry);
  }
  return {
    installed: snap.installed,
    catalogStatus: snap.catalogStatus,
    quotaStatus: snap.quotaStatus,
    strong,
    other,
  };
}

export function resolveStrongTierPreview(
  serverResolved: ObserverResolvedSystem2Record | null | undefined,
  routingResolved: readonly ResolvedTierRecord[] | undefined,
): StrongTierPreview | null {
  if (serverResolved) {
    const effortSuffix = serverResolved.effort ? ` (${serverResolved.effort})` : "";
    return {
      tierId: serverResolved.tierId,
      harness: serverResolved.harness,
      model: serverResolved.model,
      effort: serverResolved.effort,
      summary: `${serverResolved.harness}/${serverResolved.model}${effortSuffix} via ${serverResolved.tierId}`,
    };
  }
  if (!routingResolved?.length) return null;
  for (const tierId of STRONG_TIER_FALLBACK_ORDER) {
    const tier = routingResolved.find((item) => item.tierId === tierId);
    const pick = tier?.selected[0];
    if (pick) {
      const effort = pick.thinkingOptionId ?? tier?.effortFloor ?? "high";
      return {
        tierId,
        harness: pick.harness,
        model: pick.model,
        effort,
        summary: `${pick.harness}/${pick.model} (${effort}) via ${tierId}`,
      };
    }
  }
  return null;
}

export function formatTestProbability(probability: number | null): string {
  if (probability === null) return "—";
  return `${probability.toFixed(3)} (${Math.round(probability * 100)}%)`;
}

export function defaultPinnedStrongModel(
  harnesses: readonly HarnessSnapshotRecord[] | undefined,
  preview: StrongTierPreview | null,
): { provider: ObserverSystem2ProviderName; model: string } {
  if (preview && isSupportedSystem2Provider(preview.harness) && !isWeakObserverModel(preview.model)) {
    return { provider: preview.harness, model: preview.model };
  }
  for (const harness of OBSERVER_HARNESSES) {
    const part = partitionStrongCatalogModels(harnesses, harness);
    if (part.installed && part.strong.length > 0) {
      return { provider: harness, model: part.strong[0].model.id };
    }
  }
  for (const harness of OBSERVER_HARNESSES) {
    const part = partitionStrongCatalogModels(harnesses, harness);
    const nonWeak = part.other.find((entry) => !entry.isWeak);
    if (part.installed && nonWeak) {
      return { provider: harness, model: nonWeak.model.id };
    }
  }
  return { provider: "claude", model: "claude-opus-5-5" };
}
