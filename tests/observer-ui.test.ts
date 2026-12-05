import assert from "node:assert/strict";
import { lstat, readFile, writeFile } from "node:fs/promises";
import { test } from "node:test";
import {
  observerConfigPath,
  readObserverConfig,
  readObserverConfigState,
  readObserverRuntimeCredentials,
  saveObserverConfig,
} from "../server/observer-config";
import {
  DEFAULT_OBSERVER_SWEEP,
  DEFAULT_OBSERVER_SYSTEM1,
  DEFAULT_OBSERVER_SYSTEM2,
  ObserverConfigSaveInput,
  ObserverConfigState,
  type ObserverConfigStateRecord,
  ObserverEscalationAction,
  ObserverStoredConfig,
  ObserverSystem2Config,
} from "../shared/observer-contracts";
import {
  apiKeyBadgeState,
  buildObserverTestInput,
  createDefaultObserverDraft,
  createObserverDraft,
  defaultPinnedStrongModel,
  formatTestProbability,
  isObserverDraftDirty,
  isRevisionConflictError,
  LOCKED_OBSERVER_ESCALATION_ACTION,
  OBSERVER_HARNESSES,
  partitionStrongCatalogModels,
  redactObserverSecret,
  resolveStrongTierPreview,
  validateObserverDraft,
} from "../shared/observer-ui";
import type { HarnessSnapshotRecord, ResolvedTierRecord } from "../shared/routing";
import { temporary } from "./temp";

function makeState(overrides?: Partial<ObserverConfigStateRecord>): ObserverConfigStateRecord {
  return {
    version: 1,
    revision: "rev-1",
    source: "default",
    system1: {
      enabled: false,
      adapter: "openai-decisions",
      endpoint: "",
      model: "",
      warnProbability: 0.5,
      escalateProbability: 0.65,
      urgencyThreshold: 1.0,
      timeoutMs: 10_000,
      hasApiKey: false,
      apiKeyHint: null,
    },
    system2: {
      mode: "stateless",
      provider: null,
      model: null,
      effort: "high",
      escalationAction: "card-only",
    },
    sweep: {
      srcwalkPath: null,
      maxChunksPerSweep: 25,
      maxFilesPerChunk: 8,
      maxChunkBytes: 49_152,
      idleOnly: true,
    },
    resolvedSystem2: null,
    srcwalkDetected: { available: false, path: null },
    ...overrides,
  };
}

test("API key badge never displays raw key text and tracks staged/saved/clear transitions", () => {
  const secretValue = "observer-fixture-value-9876";
  const initialUnset = makeState();
  const draftUnset = createObserverDraft(initialUnset);
  assert.deepEqual(apiKeyBadgeState(draftUnset, initialUnset), {
    label: "Not set",
    tone: "muted",
    hasEffectiveKey: false,
  });

  const initialConfigured = makeState({
    system1: {
      ...initialUnset.system1,
      hasApiKey: true,
      apiKeyHint: "••••9876",
    },
  });
  const draftConfigured = createObserverDraft(initialConfigured);
  assert.deepEqual(apiKeyBadgeState(draftConfigured, initialConfigured), {
    label: "Configured ••••9876",
    tone: "ok",
    hasEffectiveKey: true,
  });

  draftConfigured.system1.newApiKey = secretValue;
  const staged = apiKeyBadgeState(draftConfigured, initialConfigured);
  assert.equal(staged.hasEffectiveKey, true);
  assert.equal(staged.tone, "warn");
  assert.doesNotMatch(staged.label, /observer-fixture-value|9876/);

  draftConfigured.system1.newApiKey = "";
  draftConfigured.system1.clearApiKey = true;
  const clearing = apiKeyBadgeState(draftConfigured, initialConfigured);
  assert.equal(clearing.hasEffectiveKey, false);
  assert.equal(clearing.tone, "warn");

  const leaked = `Upstream error for key=${secretValue} and encoded=${encodeURIComponent("a/b+c=9876")}`;
  assert.equal(redactObserverSecret(leaked, secretValue).includes(secretValue), false);
  assert.match(redactObserverSecret(leaked, secretValue), /\[REDACTED\]/);
  assert.equal(redactObserverSecret(leaked, "a/b+c=9876").includes(encodeURIComponent("a/b+c=9876")), false);
  assert.equal(redactObserverSecret("keep short ok", "ok"), "keep short ok");
});

test("System 1 validation enforces HTTPS/loopback endpoints, probability ordering, and strict integers", () => {
  const initial = makeState();

  // Disabled with blank endpoint/model is valid so System 2 / Sweep can be saved independently.
  const disabledDraft = createObserverDraft(initial);
  const disabledRes = validateObserverDraft(disabledDraft, initial);
  assert.equal(disabledRes.ok, true);
  if (disabledRes.ok) {
    assert.equal("apiKey" in disabledRes.payload.system1, false);
    assert.equal("clearApiKey" in disabledRes.payload.system1, false);
  }

  // Enabled without endpoint or model fails cleanly with field-level errors.
  const enabledMissing = createObserverDraft(initial);
  enabledMissing.system1.enabled = true;
  const missingRes = validateObserverDraft(enabledMissing, initial);
  assert.equal(missingRes.ok, false);
  if (!missingRes.ok) {
    assert.ok(missingRes.fieldErrors["system1.endpoint"]);
    assert.ok(missingRes.fieldErrors["system1.model"]);
  }

  // Plaintext remote HTTP and embedded URL credentials are rejected even when disabled.
  const embeddedCredsUrl = new URL("https://decisions.example.com/v1/decisions");
  embeddedCredsUrl.username = "alice";
  embeddedCredsUrl.password = "demo";
  for (const badUrl of [
    "http://decisions.example.com/v1/decisions",
    "ftp://decisions.example.com/v1/decisions",
    embeddedCredsUrl.toString(),
  ]) {
    const draft = createObserverDraft(initial);
    draft.system1.endpoint = badUrl;
    const res = validateObserverDraft(draft, initial);
    assert.equal(res.ok, false, `expected ${badUrl} to fail validation`);
    if (!res.ok) assert.ok(res.fieldErrors["system1.endpoint"]);
  }

  // Loopback HTTP and remote HTTPS are accepted.
  for (const goodUrl of [
    "https://api.example.com/v1/decisions",
    "http://127.0.0.1:8080/v1/decisions",
    "http://localhost:8080/v1/decisions",
    "http://[::1]:8080/v1/decisions",
  ]) {
    const draft = createObserverDraft(initial);
    draft.system1.enabled = true;
    draft.system1.endpoint = goodUrl;
    draft.system1.model = "gpt-6-luna";
    const res = validateObserverDraft(draft, initial);
    assert.equal(res.ok, true, `expected ${goodUrl} to pass validation`);
  }

  // Threshold invariants: warn <= escalate, urgency 0..2, integer timeout 1000..120000, no trailing junk.
  const badNumbers = createObserverDraft(initial);
  badNumbers.system1.warnProbability = "0.75";
  badNumbers.system1.escalateProbability = "0.65";
  badNumbers.system1.urgencyThreshold = "2.5";
  badNumbers.system1.timeoutMs = "10000.5";
  const badNumRes = validateObserverDraft(badNumbers, initial);
  assert.equal(badNumRes.ok, false);
  if (!badNumRes.ok) {
    assert.ok(badNumRes.fieldErrors["system1.warnProbability"]);
    assert.ok(badNumRes.fieldErrors["system1.urgencyThreshold"]);
    assert.ok(badNumRes.fieldErrors["system1.timeoutMs"]);
  }

  const junkNumber = createObserverDraft(initial);
  junkNumber.system1.warnProbability = "0.5abc";
  const junkRes = validateObserverDraft(junkNumber, initial);
  assert.equal(junkRes.ok, false);
  if (!junkRes.ok) assert.ok(junkRes.fieldErrors["system1.warnProbability"]);

  // Contradictory newApiKey + clearApiKey is rejected.
  const bothKeyActions = createObserverDraft(initial);
  bothKeyActions.system1.newApiKey = "demo-token-1234";
  bothKeyActions.system1.clearApiKey = true;
  const bothRes = validateObserverDraft(bothKeyActions, initial);
  assert.equal(bothRes.ok, false);
  if (!bothRes.ok) assert.ok(bothRes.fieldErrors["system1.apiKey"]);
});

test("dirty detection ignores equivalent formatting and Reset to defaults preserves saved API keys", () => {
  const initial = makeState({
    source: "user",
    system1: {
      enabled: true,
      adapter: "jev-native",
      endpoint: "https://jev.example.com/decide",
      model: "jev-1",
      warnProbability: 0.5,
      escalateProbability: 0.7,
      urgencyThreshold: 1.5,
      timeoutMs: 15_000,
      hasApiKey: true,
      apiKeyHint: "••••4321",
    },
    system2: {
      mode: "supervisor",
      provider: "claude",
      model: "claude-opus-5-5",
      effort: "xhigh",
      escalationAction: "card-only",
    },
    sweep: {
      srcwalkPath: "/usr/local/bin/srcwalk",
      maxChunksPerSweep: 40,
      maxFilesPerChunk: 10,
      maxChunkBytes: 65_536,
      idleOnly: false,
    },
  });

  const draft = createObserverDraft(initial);
  assert.equal(isObserverDraftDirty(draft, initial), false);

  // Equivalent formatting ("0.50" === 0.5, surrounding whitespace) stays clean.
  draft.system1.warnProbability = "0.50";
  draft.system1.endpoint = "  https://jev.example.com/decide  ";
  assert.equal(isObserverDraftDirty(draft, initial), false);

  // Toggling Auto -> back to Pin with original values stays clean.
  draft.system2.autoStrongTier = true;
  assert.equal(isObserverDraftDirty(draft, initial), true);
  draft.system2.autoStrongTier = false;
  assert.equal(isObserverDraftDirty(draft, initial), false);

  // Staging a new key or clearing an existing key marks draft dirty.
  draft.system1.clearApiKey = true;
  assert.equal(isObserverDraftDirty(draft, initial), true);
  draft.system1.clearApiKey = false;
  assert.equal(isObserverDraftDirty(draft, initial), false);

  // Reset to defaults restores defaults without silently staging clearApiKey.
  const resetDraft = createDefaultObserverDraft(initial);
  assert.equal(resetDraft.system1.enabled, false);
  assert.equal(resetDraft.system1.adapter, "openai-decisions");
  assert.equal(resetDraft.system1.clearApiKey, false);
  assert.equal(resetDraft.system1.newApiKey, "");
  assert.equal(resetDraft.system2.autoStrongTier, true);
  assert.equal(resetDraft.sweep.maxChunksPerSweep, "25");
  assert.equal(resetDraft.sweep.idleOnly, true);
  assert.equal(isObserverDraftDirty(resetDraft, initial), true);

  const resetValid = validateObserverDraft(resetDraft, initial);
  assert.equal(resetValid.ok, true);
  if (resetValid.ok) {
    assert.equal(resetValid.payload.system1.clearApiKey, undefined);
    assert.equal(resetValid.payload.system1.apiKey, undefined);
  }
});

test("Test Decision Endpoint gates unsaved endpoint/key on Human grant and allows saved endpoint without grant", () => {
  const initial = makeState({
    system1: {
      enabled: false,
      adapter: "openai-decisions",
      endpoint: "https://api.example.com/v1/decisions",
      model: "gpt-6-luna",
      warnProbability: 0.5,
      escalateProbability: 0.65,
      urgencyThreshold: 1.0,
      timeoutMs: 10_000,
      hasApiKey: true,
      apiKeyHint: "••••5555",
    },
  });

  // Unchanged endpoint & no new key -> allowed without grant, omits endpoint & apiKey overrides.
  const cleanDraft = createObserverDraft(initial);
  const savedTest = buildObserverTestInput(cleanDraft, initial);
  assert.equal(savedTest.ok, true);
  if (savedTest.ok) {
    assert.equal(savedTest.needsGrant, false);
    assert.equal(savedTest.input.endpoint, undefined);
    assert.equal(savedTest.input.apiKey, undefined);
    assert.equal(savedTest.input.model, "gpt-6-luna");
  }

  // Unsaved endpoint requires grant.
  const newEndpointDraft = createObserverDraft(initial);
  newEndpointDraft.system1.endpoint = "https://other.example.com/v1/decisions";
  const deniedEndpoint = buildObserverTestInput(newEndpointDraft, initial);
  assert.equal(deniedEndpoint.ok, false);
  const allowedEndpoint = buildObserverTestInput(newEndpointDraft, initial, "grant-token-0123456789012345");
  assert.equal(allowedEndpoint.ok, true);
  if (allowedEndpoint.ok) {
    assert.equal(allowedEndpoint.needsGrant, true);
    assert.equal(allowedEndpoint.input.endpoint, "https://other.example.com/v1/decisions");
    assert.equal(allowedEndpoint.input.grant, "grant-token-0123456789012345");
  }

  // Unsaved key requires grant.
  const newKeyDraft = createObserverDraft(initial);
  newKeyDraft.system1.newApiKey = "demo-observer-key-2468";
  assert.equal(buildObserverTestInput(newKeyDraft, initial).ok, false);
  const allowedKey = buildObserverTestInput(newKeyDraft, initial, "grant-token-0123456789012345");
  assert.equal(allowedKey.ok, true);
  if (allowedKey.ok) {
    assert.equal(allowedKey.needsGrant, true);
    assert.equal(allowedKey.input.apiKey, "demo-observer-key-2468");
  }

  // Staged clearApiKey refuses test until undone or saved.
  const clearingDraft = createObserverDraft(initial);
  clearingDraft.system1.clearApiKey = true;
  assert.equal(buildObserverTestInput(clearingDraft, initial, "grant-token-0123456789012345").ok, false);

  assert.equal(formatTestProbability(null), "—");
  assert.equal(formatTestProbability(0.125), "0.125 (13%)");
});

test("System 2 catalog partitioning highlights Opus/Neon strong models, rejects unsupported providers and weak pins", () => {
  assert.deepEqual(OBSERVER_HARNESSES, ["claude", "agy", "codex", "pi"]);

  const harnesses: HarnessSnapshotRecord[] = [
    {
      harness: "claude",
      installed: true,
      catalogStatus: "ok",
      quotaStatus: "ok",
      models: [
        { id: "claude-opus-5-5" },
        { id: "claude-fable-5-2" },
        { id: "claude-sonnet-5-5" },
        { id: "claude-haiku-4-5" },
        { id: "claude-hidden", isSelectable: false },
      ],
    },
    {
      harness: "agy",
      installed: true,
      catalogStatus: "ok",
      quotaStatus: "ok",
      models: [
        { id: "gemini-4-neon-high" },
        { id: "gemini-4-carbon-high" },
        { id: "gemini-4-hydrogen-medium" },
        { id: "claude-opus-5-5" }, // disallowed on AGY
      ],
    },
  ];

  const claudePart = partitionStrongCatalogModels(harnesses, "claude");
  assert.deepEqual(
    claudePart.strong.map((e) => e.model.id),
    ["claude-opus-5-5", "claude-fable-5-2", "claude-sonnet-5-5"],
  );
  assert.deepEqual(
    claudePart.other.map((e) => ({ id: e.model.id, isWeak: e.isWeak })),
    [{ id: "claude-haiku-4-5", isWeak: true }],
  );

  const agyPart = partitionStrongCatalogModels(harnesses, "agy");
  assert.deepEqual(
    agyPart.strong.map((e) => e.model.id),
    ["gemini-4-neon-high", "gemini-4-carbon-high"],
  );
  assert.deepEqual(
    agyPart.other.map((e) => ({ id: e.model.id, isWeak: e.isWeak })),
    [{ id: "gemini-4-hydrogen-medium", isWeak: true }],
  );

  // Pinning claude-* on AGY is rejected by validation.
  const initial = makeState();
  const badAgyDraft = createObserverDraft(initial);
  badAgyDraft.system2.autoStrongTier = false;
  badAgyDraft.system2.provider = "agy";
  badAgyDraft.system2.model = "claude-opus-5-5";
  const badAgyRes = validateObserverDraft(badAgyDraft, initial);
  assert.equal(badAgyRes.ok, false);
  if (!badAgyRes.ok) assert.match(badAgyRes.fieldErrors["system2.model"] ?? "", /AGY excludes/);

  // Unsupported System 2 provider ("devin") is rejected by validation.
  const devinDraft = createObserverDraft(initial);
  devinDraft.system2.autoStrongTier = false;
  devinDraft.system2.provider = "devin";
  devinDraft.system2.model = "claude-opus-5-5";
  const devinRes = validateObserverDraft(devinDraft, initial);
  assert.equal(devinRes.ok, false);
  if (!devinRes.ok) assert.match(devinRes.fieldErrors["system2.provider"] ?? "", /Unsupported System 2/);

  // Pinning a weak/fast model is rejected by validation (matching ObserverConfigSaveInput).
  for (const [provider, weakModel] of [
    ["agy", "gemini-4-hydrogen-medium"],
    ["claude", "claude-haiku-4-5"],
  ] as const) {
    const weakDraft = createObserverDraft(initial);
    weakDraft.system2.autoStrongTier = false;
    weakDraft.system2.provider = provider;
    weakDraft.system2.model = weakModel;
    const weakRes = validateObserverDraft(weakDraft, initial);
    assert.equal(weakRes.ok, false, `expected weak model ${weakModel} to be rejected`);
    if (!weakRes.ok) assert.match(weakRes.fieldErrors["system2.model"] ?? "", /weak\/fast/i);
  }

  // Unrecognized non-weak custom model is allowed with a non-blocking warning.
  const customDraft = createObserverDraft(initial);
  customDraft.system2.autoStrongTier = false;
  customDraft.system2.provider = "codex";
  customDraft.system2.model = "gpt-6.2-sol";
  const customRes = validateObserverDraft(customDraft, initial);
  assert.equal(customRes.ok, true);
  assert.ok(customRes.warnings.some((w) => /not recognized in the strong reasoning tier/i.test(w)));

  // Strong tier preview resolves server resolvedSystem2 first, then routing fallback order.
  const routingTiers: ResolvedTierRecord[] = [
    {
      tierId: "review-architecture",
      label: "Architecture review",
      description: "Deep critique",
      role: "lens",
      count: 1,
      crossFamily: false,
      effortFloor: "high",
      status: "ok",
      fallbackUsed: false,
      selected: [
        {
          index: 0,
          harness: "claude",
          role: "lens",
          provider: "alliance-claude-lens",
          model: "claude-opus-5-5",
          thinkingOptionId: "high",
          family: "anthropic",
          verified: true,
        },
      ],
      skipped: [],
    },
  ];
  const fromRouting = resolveStrongTierPreview(null, routingTiers);
  assert.equal(fromRouting?.tierId, "review-architecture");
  assert.equal(fromRouting?.model, "claude-opus-5-5");

  const fromServer = resolveStrongTierPreview(
    { harness: "agy", model: "gemini-4-neon-xhigh", effort: "xhigh", tierId: "observer-verify" },
    routingTiers,
  );
  assert.equal(fromServer?.tierId, "observer-verify");
  assert.equal(fromServer?.model, "gemini-4-neon-xhigh");

  assert.deepEqual(defaultPinnedStrongModel(harnesses, fromServer), {
    provider: "agy",
    model: "gemini-4-neon-xhigh",
  });
  // Never seeds a weak model or unsupported provider when preview is weak/unsupported.
  assert.deepEqual(
    defaultPinnedStrongModel(harnesses, {
      tierId: "x",
      harness: "devin",
      model: "gemini-4-hydrogen-medium",
      effort: "high",
      summary: "devin/gemini-4-hydrogen-medium",
    }),
    { provider: "claude", model: "claude-opus-5-5" },
  );
});

test("Sweep cap bounds and revision conflict error classification", () => {
  const initial = makeState();
  const badSweep = createObserverDraft(initial);
  badSweep.sweep.maxChunksPerSweep = "0";
  badSweep.sweep.maxFilesPerChunk = "99";
  badSweep.sweep.maxChunkBytes = "1024";
  const badRes = validateObserverDraft(badSweep, initial);
  assert.equal(badRes.ok, false);
  if (!badRes.ok) {
    assert.ok(badRes.fieldErrors["sweep.maxChunksPerSweep"]);
    assert.ok(badRes.fieldErrors["sweep.maxFilesPerChunk"]);
    assert.ok(badRes.fieldErrors["sweep.maxChunkBytes"]);
  }

  const goodSweep = createObserverDraft(initial);
  goodSweep.sweep.srcwalkPath = "   ";
  goodSweep.sweep.maxChunksPerSweep = "30";
  goodSweep.sweep.maxFilesPerChunk = "12";
  goodSweep.sweep.maxChunkBytes = "65536";
  goodSweep.sweep.idleOnly = false;
  const goodRes = validateObserverDraft(goodSweep, initial);
  assert.equal(goodRes.ok, true);
  if (goodRes.ok) {
    assert.equal(goodRes.payload.sweep.srcwalkPath, null);
    assert.equal(goodRes.payload.sweep.maxChunksPerSweep, 30);
    assert.equal(goodRes.payload.sweep.idleOnly, false);
  }

  assert.equal(isRevisionConflictError("HTTP 409: revision mismatch"), true);
  assert.equal(isRevisionConflictError("Observer config is stale; reload first."), true);
  assert.equal(isRevisionConflictError("Human-only: unlock account administration first."), false);
});

test("Demon Invariant #2 (signal_only_escalation): contracts & saveObserverConfig reject card-and-turn", async () => {
  assert.equal(DEFAULT_OBSERVER_SYSTEM2.escalationAction, "card-only");
  assert.equal(ObserverSystem2Config.parse({}).escalationAction, "card-only");
  assert.equal(ObserverEscalationAction.safeParse("card-only").success, true);

  const directReject = ObserverEscalationAction.safeParse("card-and-turn");
  assert.equal(directReject.success, false);
  if (!directReject.success) {
    assert.match(directReject.error.issues[0]?.message ?? "", /signal_only_escalation/);
  }

  const saveSchemaReject = ObserverConfigSaveInput.safeParse({
    system1: { ...DEFAULT_OBSERVER_SYSTEM1 },
    system2: { ...DEFAULT_OBSERVER_SYSTEM2, escalationAction: "card-and-turn" },
    sweep: { ...DEFAULT_OBSERVER_SWEEP },
  });
  assert.equal(saveSchemaReject.success, false);
  if (!saveSchemaReject.success) {
    assert.deepEqual(saveSchemaReject.error.issues[0]?.path, ["system2", "escalationAction"]);
    assert.match(saveSchemaReject.error.issues[0]?.message ?? "", /signal_only_escalation/);
  }

  const home = await temporary("alliance-observer-inv2-reject-");
  await assert.rejects(
    () =>
      saveObserverConfig(home, {
        system1: { ...DEFAULT_OBSERVER_SYSTEM1 },
        system2: { ...DEFAULT_OBSERVER_SYSTEM2, escalationAction: "card-and-turn" },
        sweep: { ...DEFAULT_OBSERVER_SWEEP },
      }),
    /signal_only_escalation/,
  );

  // Refused save must not create observer-config.json on disk.
  const cfgPath = observerConfigPath(home);
  assert.equal(await lstat(cfgPath).catch(() => null), null);

  // Default read on a fresh home yields card-only.
  const fresh = await readObserverConfig(home);
  assert.equal(fresh.source, "default");
  assert.equal(fresh.config.system2.escalationAction, "card-only");

  // Save a valid card-only config, then confirm a refused card-and-turn save leaves disk untouched.
  const validSaved = await saveObserverConfig(home, {
    system1: { ...DEFAULT_OBSERVER_SYSTEM1, timeoutMs: 11_000 },
    system2: { ...DEFAULT_OBSERVER_SYSTEM2, escalationAction: "card-only" },
    sweep: { ...DEFAULT_OBSERVER_SWEEP },
  });
  const beforeRejectedRaw = await readFile(cfgPath, "utf8");
  await assert.rejects(
    () =>
      saveObserverConfig(home, {
        revision: validSaved.revision,
        system1: { ...DEFAULT_OBSERVER_SYSTEM1, timeoutMs: 22_000 },
        system2: { ...DEFAULT_OBSERVER_SYSTEM2, escalationAction: "card-and-turn" },
        sweep: { ...DEFAULT_OBSERVER_SWEEP },
      }),
    /signal_only_escalation/,
  );
  assert.equal(await readFile(cfgPath, "utf8"), beforeRejectedRaw);
});

test("Demon Invariant #2: legacy disk config with card-and-turn coerces cleanly to card-only on read", async () => {
  const home = await temporary("alliance-observer-inv2-legacy-");
  const cfgPath = observerConfigPath(home);
  const legacyPayload = {
    version: 1,
    system1: { ...DEFAULT_OBSERVER_SYSTEM1, timeoutMs: 12_000 },
    system2: {
      mode: "supervisor",
      provider: null,
      model: null,
      effort: "xhigh",
      escalationAction: "card-and-turn",
    },
    sweep: { ...DEFAULT_OBSERVER_SWEEP },
  };
  const legacyRaw = `${JSON.stringify(legacyPayload, null, 2)}\n`;
  await writeFile(cfgPath, legacyRaw, { mode: 0o600 });

  // Direct schema coercion accepts full & partial legacy disk payloads without weakening other refinements.
  const storedParsed = ObserverStoredConfig.parse(legacyPayload);
  assert.equal(storedParsed.system2.escalationAction, "card-only");
  const partialLegacyParsed = ObserverStoredConfig.parse({
    version: 1,
    system2: { escalationAction: "card-and-turn" },
  });
  assert.equal(partialLegacyParsed.system2.escalationAction, "card-only");
  assert.equal(
    ObserverStoredConfig.safeParse({
      version: 1,
      system2: {
        escalationAction: "card-and-turn",
        provider: "claude",
        model: "claude-haiku-4-5",
      },
    }).success,
    false,
    "Legacy escalationAction coercion must still enforce strong System 2 model refinement",
  );

  // readObserverConfig / readObserverConfigState / readObserverRuntimeCredentials coerce cleanly without mutating disk.
  const loaded = await readObserverConfig(home);
  assert.equal(loaded.source, "user");
  assert.equal(loaded.config.system2.mode, "supervisor");
  assert.equal(loaded.config.system2.effort, "xhigh");
  assert.equal(loaded.config.system2.escalationAction, "card-only");
  assert.equal(
    await readFile(cfgPath, "utf8"),
    legacyRaw,
    "readObserverConfig must remain read-only on disk",
  );

  const state = await readObserverConfigState(home);
  assert.equal(state.system2.escalationAction, "card-only");
  assert.equal(ObserverConfigState.parse(state).system2.escalationAction, "card-only");

  const runtimeCreds = await readObserverRuntimeCredentials(home);
  assert.equal(runtimeCreds.config.system2.escalationAction, "card-only");

  // Saving an unrelated edit with the CAS revision upgrades the disk file to card-only.
  const saved = await saveObserverConfig(home, {
    revision: state.revision,
    system1: { ...DEFAULT_OBSERVER_SYSTEM1, timeoutMs: 15_000 },
    system2: { ...state.system2, escalationAction: "card-only" },
    sweep: { ...state.sweep },
  });
  assert.equal(saved.system2.escalationAction, "card-only");
  const diskAfterSave = JSON.parse(await readFile(cfgPath, "utf8")) as {
    system2: { escalationAction: string };
  };
  assert.equal(diskAfterSave.system2.escalationAction, "card-only");

  // Invalid unknown escalation actions on disk are still rejected (not blindly coerced).
  await writeFile(
    cfgPath,
    JSON.stringify({
      ...legacyPayload,
      system2: { ...legacyPayload.system2, escalationAction: "inject-prompt" },
    }),
    { mode: 0o600 },
  );
  await assert.rejects(() => readObserverConfig(home));
});

test("Demon Invariant #2: Observer UI draft stays locked to card-only and rejects tampered card-and-turn", () => {
  const legacyState = makeState({
    system2: {
      mode: "stateless",
      provider: null,
      model: null,
      effort: "high",
      escalationAction: "card-and-turn",
    },
  });

  const draft = createObserverDraft(legacyState);
  assert.equal(draft.system2.escalationAction, LOCKED_OBSERVER_ESCALATION_ACTION);
  assert.equal(draft.system2.escalationAction, "card-only");
  assert.equal(isObserverDraftDirty(draft, legacyState), false);

  const validated = validateObserverDraft(draft, legacyState);
  assert.equal(validated.ok, true);
  if (validated.ok) {
    assert.equal(validated.payload.system2.escalationAction, "card-only");
  }

  const defaultDraft = createDefaultObserverDraft(legacyState);
  assert.equal(defaultDraft.system2.escalationAction, "card-only");

  // Runtime tampering attempting card-and-turn is rejected cleanly with field error.
  const tampered = createObserverDraft(makeState());
  (tampered.system2 as { escalationAction: string }).escalationAction = "card-and-turn";
  const tamperedRes = validateObserverDraft(tampered, makeState());
  assert.equal(tamperedRes.ok, false);
  if (!tamperedRes.ok) {
    assert.match(tamperedRes.fieldErrors["system2.escalationAction"] ?? "", /signal_only_escalation/);
  }
});
