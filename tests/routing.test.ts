import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import type { PaseoApi } from "@getpaseo/client";
import type { AgentModelDefinition } from "@getpaseo/protocol/agent-types";
import { prepareProfiles, projectRoot } from "../scripts/profiles.mjs";
import { chooseModel } from "../server/model-choice";
import {
  evaluateRoutingState,
  RoutingCatalogCache,
  readRoutingConfig,
  resetRoutingConfig,
  writeRoutingConfig,
} from "../server/routing";
import { AllianceRuntime } from "../server/runtime";
import {
  diagnoseRoutingConfig,
  formatEffectiveRoutingPrompt,
  type HarnessSnapshotRecord,
  RoutingConfig,
  type RoutingHarnessName,
  resolveAllTiers,
  resolveTier,
} from "../shared/routing";
import { temporary } from "./temp";

const executables = {
  codex: "/usr/bin/false",
  claude: "/usr/bin/false",
  pi: "/usr/bin/false",
  agy: "/usr/bin/false",
};

const modelDef = (id: string, efforts: string[] = ["low", "medium", "high", "xhigh"]): AgentModelDefinition =>
  ({
    id,
    provider: "fixture",
    label: id,
    thinkingOptions: efforts.map((e) => ({ id: e, label: e })),
    defaultThinkingOptionId: efforts.includes("medium") ? "medium" : efforts[0],
  }) as AgentModelDefinition;

function snapshotMap(
  overrides: Partial<Record<RoutingHarnessName, Partial<HarnessSnapshotRecord>>> = {},
): Map<RoutingHarnessName, HarnessSnapshotRecord> {
  const defaults: Record<RoutingHarnessName, HarnessSnapshotRecord> = {
    codex: {
      harness: "codex",
      installed: true,
      catalogStatus: "ok",
      models: [modelDef("gpt-6.2-sol"), modelDef("gpt-6.2-astra")],
      quotaStatus: "ok",
      limitedUntil: null,
      quotaDetail: null,
    },
    claude: {
      harness: "claude",
      installed: true,
      catalogStatus: "ok",
      models: [modelDef("claude-opus-5-5"), modelDef("claude-sonnet-5-5"), modelDef("claude-fable-5-2")],
      quotaStatus: "ok",
      limitedUntil: null,
      quotaDetail: null,
    },
    agy: {
      harness: "agy",
      installed: true,
      catalogStatus: "ok",
      models: [
        { id: "gemini-4-carbon-high", label: "Carbon High", thinkingOptions: [{ id: "high" }] },
        { id: "gemini-4-neon-high", label: "Neon High", thinkingOptions: [{ id: "high" }] },
        { id: "gemini-4-neon-xhigh", label: "Neon XHigh", thinkingOptions: [{ id: "xhigh" }] },
        { id: "gemini-4-hydrogen-high", label: "Hydrogen High", thinkingOptions: [{ id: "high" }] },
        { id: "gemini-4-hydrogen-medium", label: "Hydrogen Medium", thinkingOptions: [{ id: "medium" }] },
      ],
      quotaStatus: "ok",
      limitedUntil: null,
      quotaDetail: null,
    },
    pi: {
      harness: "pi",
      installed: true,
      catalogStatus: "ok",
      models: [modelDef("cpa/glm-5.3-flash", ["low", "medium"])],
      quotaStatus: "ok",
      limitedUntil: null,
      quotaDetail: null,
    },
    devin: {
      harness: "devin",
      installed: false,
      catalogStatus: "uninstalled",
      models: [],
      quotaStatus: "unknown",
      limitedUntil: null,
      quotaDetail: null,
    },
  };
  const map = new Map<RoutingHarnessName, HarnessSnapshotRecord>();
  for (const harness of ["codex", "claude", "agy", "pi", "devin"] as const) {
    map.set(harness, { ...defaults[harness], ...(overrides[harness] ?? {}) });
  }
  return map;
}

test("resolveTier skips uninstalled harnesses, missing models, and quota-limited primaries to pick healthy fallbacks", () => {
  const tier = {
    id: "code-standard",
    label: "Standard code",
    description: "Standard feature work",
    defaultRole: "peer" as const,
    count: 1,
    crossFamily: false,
    candidates: [
      { harness: "devin" as const, model: "devin-v1", effort: "high" },
      { harness: "codex" as const, model: "gpt-99-missing", effort: "high" },
      { harness: "codex" as const, model: "gpt-6.2-sol" },
      { harness: "agy" as const, model: "gemini-4-hydrogen-high" },
    ],
  };

  // Uninstalled devin + missing codex model -> picks codex/gpt-6.2-sol cleanly.
  const ok = resolveTier(tier, "peer", snapshotMap());
  assert.equal(ok.status, "ok");
  assert.equal(ok.fallbackUsed, true);
  assert.equal(ok.selected[0]?.provider, "alliance-codex-peer/gpt-6.2-sol");
  assert.deepEqual(
    ok.skipped.map((s) => s.code),
    ["uninstalled-harness", "missing-model"],
  );

  // When codex is quota-limited, automatically slides down to healthy AGY fallback.
  const limitedUntil = Date.parse("2026-12-02T15:00:00.000Z");
  const fallback = resolveTier(
    tier,
    "peer",
    snapshotMap({ codex: { quotaStatus: "limited", limitedUntil } }),
  );
  assert.equal(fallback.status, "ok");
  assert.equal(fallback.fallbackUsed, true);
  assert.equal(fallback.selected[0]?.provider, "alliance-agy-peer/gemini-4-hydrogen-high");
  assert.equal(fallback.selected[0]?.thinkingOptionId, "high");
  assert.equal(fallback.selected[0]?.modeId, "auto");
  assert.ok(fallback.skipped.some((s) => s.code === "quota-limited" && s.limitedUntil === limitedUntil));
});

test("cross-family challenge tier enforces distinct model families and adapts when one family is limited", () => {
  const tier = {
    id: "review-challenge",
    label: "Challenge",
    description: "Two cross-family Lenses",
    defaultRole: "lens" as const,
    effortFloor: "high" as const,
    count: 2,
    crossFamily: true,
    candidates: [
      { harness: "codex" as const, model: "gpt-6.2-astra", effort: "high" },
      { harness: "codex" as const, model: "gpt-6.2-sol", effort: "high" },
      { harness: "claude" as const, model: "claude-fable-5-2", effort: "high" },
      { harness: "agy" as const, model: "gemini-4-neon-xhigh" },
    ],
  };

  // Skips the second OpenAI candidate (gpt-6.2-sol) to pair OpenAI + Anthropic.
  const healthy = resolveTier(tier, "lens", snapshotMap());
  assert.equal(healthy.status, "ok");
  assert.equal(healthy.selected.length, 2);
  assert.deepEqual(
    healthy.selected.map((s) => s.family),
    ["openai", "anthropic"],
  );
  assert.ok(healthy.skipped.some((s) => s.code === "duplicate-family" && s.model === "gpt-6.2-sol"));

  // When Claude is quota-limited, pairs OpenAI + Google (AGY) cleanly.
  const claudeLimited = resolveTier(
    tier,
    "lens",
    snapshotMap({ claude: { quotaStatus: "limited", limitedUntil: Date.now() + 3600_000 } }),
  );
  assert.equal(claudeLimited.status, "ok");
  assert.deepEqual(
    claudeLimited.selected.map((s) => [s.harness, s.family]),
    [
      ["codex", "openai"],
      ["agy", "google"],
    ],
  );
});

test("AGY Gemini-only hard rule and effort conflict are rejected by resolver, doctor, and chooseModel", () => {
  assert.throws(
    () =>
      chooseModel(
        "peer",
        "agy",
        [modelDef("claude-opus-5-5-high"), modelDef("gemini-4-neon-high")],
        "claude-opus-5-5-high",
      ),
    /AGY excludes claude-\* and gpt-oss\* models/,
  );

  const config = RoutingConfig.parse({
    version: 1,
    tiers: [
      {
        id: "orchestrate",
        label: "Orchestrate",
        description: "Lead work",
        defaultRole: "lead",
        effortFloor: "high",
        count: 1,
        crossFamily: false,
        candidates: [
          { harness: "agy", model: "claude-opus-5-5-high" },
          { harness: "agy", model: "gemini-4-neon-high", effort: "low" },
          { harness: "agy", model: "gemini-4-hydrogen-medium" },
        ],
      },
    ],
  });

  const snaps = snapshotMap({ devin: { installed: false } });
  const resolved = resolveAllTiers(config, snaps)[0];
  assert.equal(resolved.selected[0]?.model, "gemini-4-hydrogen-medium");
  assert.deepEqual(
    resolved.skipped.map((s) => s.code),
    ["disallowed-model", "invalid-effort"],
  );

  const diagnostics = diagnoseRoutingConfig(config, snaps, {
    legacyMarkdown: "| Fallback | Devin ACP profiles | high |",
  });
  assert.ok(diagnostics.some((d) => d.severity === "error" && d.code === "disallowed-model"));
  assert.ok(diagnostics.some((d) => d.severity === "error" && d.code === "invalid-effort"));
  assert.ok(diagnostics.some((d) => d.severity === "warning" && d.code === "below-effort-floor"));
  assert.ok(diagnostics.some((d) => d.severity === "info" && d.code === "stale-legacy-markdown"));
});

test("routing.json seeds once, preserves user edits, enforces CAS revisions, and drives runtime prompt + economical defaults", async () => {
  const root = await temporary("alliance-routing-json-");
  const home = join(root, "home");
  const cwd = join(root, "repo");
  await mkdir(cwd, { recursive: true });
  await prepareProfiles({ home, isolatedRoot: join(root, "profiles"), executables });

  // Seeded once with shipped routing.json.
  const seeded = await readRoutingConfig(home, projectRoot);
  assert.equal(seeded.source, "user");
  assert.ok(seeded.config.tiers.some((t) => t.id === "review-challenge" && t.crossFamily));

  // CAS write updates economical defaults and rejects stale revision.
  const custom = {
    ...seeded.config,
    economical: { ...seeded.config.economical, codex: ["gpt-6.2-astra", "gpt-6.2-sol"] },
    notes: "Prefer Astra on this repo.",
  };
  const saved = await writeRoutingConfig(home, projectRoot, custom, seeded.revision);
  assert.notEqual(saved.revision, seeded.revision);
  await assert.rejects(
    writeRoutingConfig(home, projectRoot, custom, seeded.revision),
    /changed concurrently/,
  );

  // Refreshing profiles never overwrites user routing.json edits.
  await prepareProfiles({ home, isolatedRoot: join(root, "profiles"), executables });
  const afterRefresh = await readRoutingConfig(home, projectRoot);
  assert.equal(afterRefresh.config.notes, "Prefer Astra on this repo.");

  // Runtime selectModel honors routing.json economical defaults, and HQ prompt carries live-filtered routes.
  const runtime = await new AllianceRuntime(home).ready();
  try {
    const fakePaseo = {
      workspaces: {
        open: async () => ({
          id: "ws-1",
          refresh: async () => ({ id: "ws-1", title: "Demo", projectDisplayName: "Demo" }),
          setTitle: async () => undefined,
        }),
        ref: () => ({
          id: "ws-1",
          refresh: async () => ({ id: "ws-1", title: "Demo", projectDisplayName: "Demo" }),
          setTitle: async () => undefined,
        }),
      },
      providers: {
        listModels: async (provider: string) => {
          if (provider.includes("-codex-"))
            return { models: [modelDef("gpt-6.2-sol"), modelDef("gpt-6.2-astra")] };
          if (provider.includes("-claude-"))
            return {
              models: [
                modelDef("claude-opus-5-5"),
                modelDef("claude-sonnet-5-5"),
                modelDef("claude-fable-5-2"),
              ],
            };
          if (provider.includes("-agy-"))
            return {
              models: [
                modelDef("gemini-4-carbon-high", ["high"]),
                modelDef("gemini-4-neon-high", ["high"]),
                modelDef("gemini-4-neon-xhigh", ["xhigh"]),
                modelDef("gemini-4-hydrogen-high", ["high"]),
                modelDef("gemini-4-hydrogen-medium", ["medium"]),
              ],
            };
          if (provider.includes("-pi-")) return { models: [modelDef("cpa/glm-5.3-flash", ["low"])] };
          return { models: [] };
        },
      },
    } as unknown as PaseoApi;

    const room = await runtime.ensureRoom(cwd, fakePaseo);
    const chosen = await runtime.selectModel(room.id, "alliance-codex-peer", fakePaseo);
    assert.equal(chosen.model, "gpt-6.2-astra", "routing.json economical preference overrides fallback");

    const hqPrompt = await runtime.instruction("alliance-codex-hq", cwd, fakePaseo);
    assert.match(hqPrompt, /# Model routing \(effective, live-filtered/);
    assert.match(hqPrompt, /alliance-codex-peer\/gpt-6\.2-sol/);
    assert.match(hqPrompt, /Prefer Astra on this repo\./);
    assert.doesNotMatch(hqPrompt, /alliance-codex-peer\/gpt-6\.1-sol/);

    const peerPrompt = await runtime.instruction("alliance-codex-peer", cwd, fakePaseo);
    assert.doesNotMatch(peerPrompt, /# Model routing/);

    // Reset restores shipped defaults.
    const reset = await resetRoutingConfig(home, projectRoot, saved.revision);
    assert.notEqual(reset.config.notes, "Prefer Astra on this repo.");
  } finally {
    await runtime.close();
  }
});

test("evaluateRoutingState stays quota-healthy when a multi-account Claude pool still has an unthrottled account", async () => {
  const root = await temporary("alliance-routing-pool-");
  const home = join(root, "home");
  await mkdir(home, { recursive: true });
  // Create 2 provisioned Claude accounts (only 1 limited -> pool still healthy; both limited -> limited).
  await writeFile(
    join(home, "claude-accounts.json"),
    JSON.stringify({
      version: 1,
      defaultAccount: "legacy",
      accounts: ["20x", "5x"],
      roles: {},
    }),
    { mode: 0o600 },
  );

  const now = Date.parse("2026-12-02T12:00:00.000Z");
  const baseDeps = {
    home,
    root: projectRoot,
    installedHarnesses: new Set(["claude", "codex", "agy"]),
    listCatalog: async (harness: RoutingHarnessName) =>
      harness === "claude"
        ? [modelDef("claude-opus-5-5"), modelDef("claude-sonnet-5-5"), modelDef("claude-fable-5-2")]
        : harness === "codex"
          ? [modelDef("gpt-6.2-sol"), modelDef("gpt-6.2-astra")]
          : [modelDef("gemini-4-carbon-high", ["high"]), modelDef("gemini-4-neon-xhigh", ["xhigh"])],
    now: () => now,
  };

  // Only 20x is limited -> claude stays healthy!
  const oneLimited = await evaluateRoutingState(
    {
      ...baseDeps,
      members: [
        {
          provider: "alliance-claude-lead",
          limited: { until: now + 3600_000, messageId: null, account: "20x" },
        },
      ],
    },
    { cache: new RoutingCatalogCache() },
  );
  const claudeSnap1 = oneLimited.harnesses.find((h) => h.harness === "claude");
  assert.equal(claudeSnap1?.quotaStatus, "ok");

  // Both 20x and 5x are limited -> claude becomes limited and orchestrate falls back to AGY carbon!
  const bothLimited = await evaluateRoutingState(
    {
      ...baseDeps,
      members: [
        {
          provider: "alliance-claude-lead",
          limited: { until: now + 3600_000, messageId: null, account: "20x" },
        },
        {
          provider: "alliance-claude-peer",
          limited: { until: now + 1800_000, messageId: null, account: "5x" },
        },
      ],
    },
    { cache: new RoutingCatalogCache() },
  );
  const claudeSnap2 = bothLimited.harnesses.find((h) => h.harness === "claude");
  assert.equal(claudeSnap2?.quotaStatus, "limited");
  assert.equal(claudeSnap2?.limitedUntil, now + 1800_000);
  const orchestrate = bothLimited.resolved.find((t) => t.tierId === "orchestrate");
  assert.equal(orchestrate?.selected[0]?.provider, "alliance-agy-lead/gemini-4-carbon-high");
  assert.equal(orchestrate?.fallbackUsed, true);

  const promptText = formatEffectiveRoutingPrompt(
    bothLimited.config,
    bothLimited.resolved,
    new Map(bothLimited.harnesses.map((h) => [h.harness, h])),
  );
  assert.match(promptText, /claude \(LIMITED/);
  assert.match(promptText, /fallback \(claude limited\)/);
  assert.ok(await readFile(join(projectRoot, "room/routing.json"), "utf8"));
});
