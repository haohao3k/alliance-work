import { type PluginSurfaceProps, useRpc } from "@getpaseo/plugin/client";
import { Icon, Modal, ScrollView, TextInput } from "@getpaseo/plugin/client/react-native";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { z } from "zod";
import { allowedModel } from "../shared/model-rules.mjs";
import {
  diagnoseRoutingConfig,
  type EffortLevelName,
  type HarnessSnapshotRecord,
  type RouteCandidateRecord,
  type RouteTierRecord,
  type RoutingConfigRecord,
  type RoutingHarnessName,
  resolveTier,
} from "../shared/routing";
import { type RoutingStateOutput, routingRead, routingReset, routingSave } from "../shared/routing-contracts";

type Colors = PluginSurfaceProps["theme"]["colors"];
type RoutingState = z.infer<typeof RoutingStateOutput>;

const ALL_HARNESSES: readonly RoutingHarnessName[] = ["codex", "claude", "agy", "pi", "devin"];
const STANDARD_EFFORTS = ["default", "low", "medium", "high", "xhigh"] as const;
const FLOOR_OPTIONS: ReadonlyArray<{ label: string; value: EffortLevelName | undefined }> = [
  { label: "None", value: undefined },
  { label: "High", value: "high" },
  { label: "XHigh", value: "xhigh" },
];

function Chip({
  label,
  selected,
  onPress,
  colors: c,
  tone,
  disabled,
}: {
  label: string;
  selected?: boolean;
  onPress?: () => void;
  colors: Colors;
  tone?: "ok" | "warn" | "danger" | "muted";
  disabled?: boolean;
}) {
  const borderColor = selected
    ? c.accent
    : tone === "danger"
      ? c.statusDanger
      : tone === "warn"
        ? c.statusWarning
        : c.border;
  const textColor =
    tone === "danger"
      ? c.statusDanger
      : tone === "warn"
        ? c.statusWarning
        : tone === "muted"
          ? c.foregroundMuted
          : c.foreground;
  if (!onPress) {
    return (
      <View
        style={{
          paddingHorizontal: 8,
          paddingVertical: 4,
          borderRadius: 6,
          borderWidth: 1,
          borderColor,
          backgroundColor: c.surface1,
        }}
      >
        <Text style={{ color: textColor, fontSize: 11, fontWeight: "500" }}>{label}</Text>
      </View>
    );
  }
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ selected: Boolean(selected), disabled: Boolean(disabled) }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => ({
        paddingHorizontal: 9,
        paddingVertical: 6,
        minHeight: 32,
        justifyContent: "center",
        borderRadius: 7,
        borderWidth: 1,
        borderColor,
        backgroundColor: selected || pressed ? c.surface2 : c.surface0,
        opacity: disabled ? 0.45 : 1,
      })}
    >
      <Text style={{ color: textColor, fontSize: 11, fontWeight: selected ? "600" : "500" }}>{label}</Text>
    </Pressable>
  );
}

function ActionButton({
  label,
  icon,
  onPress,
  colors: c,
  primary,
  disabled,
}: {
  label: string;
  icon?: string;
  onPress: () => void;
  colors: Colors;
  primary?: boolean;
  disabled?: boolean;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled: Boolean(disabled) }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => ({
        flexDirection: "row",
        alignItems: "center",
        gap: 6,
        minHeight: 38,
        paddingHorizontal: 12,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: primary ? c.accent : c.border,
        backgroundColor: pressed ? c.surface2 : c.surface0,
        opacity: disabled ? 0.45 : 1,
      })}
    >
      {icon && <Icon name={icon} size={14} color={c.foregroundMuted} />}
      <Text style={{ color: c.foreground, fontSize: 12, fontWeight: "500" }}>{label}</Text>
    </Pressable>
  );
}

export function RoutingEditor({
  hostId,
  hostLabel,
  theme,
  onClose,
}: {
  hostId: string;
  hostLabel: string;
  theme: PluginSurfaceProps["theme"];
  onClose: () => void;
}) {
  const c = theme.colors;
  const read = useRpc(routingRead);
  const cache = useQueryClient();
  const queryKey = ["alliance-routing", hostId];
  const [notice, setNotice] = useState("");
  const state = useQuery({
    queryKey,
    queryFn: () => read({ refresh: false }),
    retry: false,
    refetchOnWindowFocus: false,
  });
  const refresh = useMutation({
    mutationFn: () => read({ refresh: true }),
    onSuccess: (fresh) => {
      cache.setQueryData(queryKey, fresh);
      setNotice("Live model catalogs refreshed.");
    },
  });

  return (
    <Modal
      open
      title={`Model routing · ${hostLabel}`}
      icon={<Icon name="SlidersHorizontal" size={18} color={c.foregroundMuted} />}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <Modal.Content contentContainerStyle={{ padding: 16, gap: 12 }}>
        {!!notice && (
          <Text accessibilityLiveRegion="polite" style={{ color: c.accent, fontSize: 12 }}>
            {notice}
          </Text>
        )}
        {(state.error || refresh.error) && (
          <Text accessibilityRole="alert" style={{ color: c.statusDanger, fontSize: 12 }}>
            {String(state.error ?? refresh.error)}
          </Text>
        )}
        {!state.data && !state.error && (
          <Text style={{ color: c.foregroundMuted, fontSize: 12 }}>
            Loading live routing state and provider catalogs…
          </Text>
        )}
        {state.data ? (
          <EditorBody
            key={state.data.revision}
            initial={state.data}
            colors={c}
            refreshing={refresh.isPending}
            onRefresh={() => {
              setNotice("");
              refresh.mutate();
            }}
            onSaved={(next, message) => {
              cache.setQueryData(queryKey, next);
              setNotice(message);
            }}
          />
        ) : (
          <ActionButton
            label="Retry"
            icon="RefreshCw"
            colors={c}
            onPress={() => {
              void state.refetch();
            }}
          />
        )}
      </Modal.Content>
    </Modal>
  );
}

function EditorBody({
  initial,
  colors: c,
  refreshing,
  onRefresh,
  onSaved,
}: {
  initial: RoutingState;
  colors: Colors;
  refreshing: boolean;
  onRefresh: () => void;
  onSaved: (next: RoutingState, message: string) => void;
}) {
  const saveRpc = useRpc(routingSave);
  const resetRpc = useRpc(routingReset);
  const [draft, setDraft] = useState<RoutingConfigRecord>(() => structuredClone(initial.config));
  const [expandedCatalog, setExpandedCatalog] = useState<string | null>(null);
  const [error, setError] = useState("");

  const snapshotMap = useMemo(
    () => new Map<RoutingHarnessName, HarnessSnapshotRecord>(initial.harnesses.map((h) => [h.harness, h])),
    [initial.harnesses],
  );

  const liveResolved = useMemo(
    () => draft.tiers.map((tier) => resolveTier(tier, tier.defaultRole, snapshotMap)),
    [draft, snapshotMap],
  );
  const liveDiagnostics = useMemo(() => diagnoseRoutingConfig(draft, snapshotMap), [draft, snapshotMap]);

  const dirty = useMemo(
    () => JSON.stringify(draft) !== JSON.stringify(initial.config),
    [draft, initial.config],
  );

  const save = useMutation({
    mutationFn: () => saveRpc({ config: draft, revision: initial.revision }),
    onSuccess: (next) => {
      setError("");
      onSaved(next, "Routing saved to routing.json. New Director/Lead launches will use it immediately.");
    },
    onError: (err) => setError(err instanceof Error ? err.message : String(err)),
  });

  const reset = useMutation({
    mutationFn: () => resetRpc({ revision: initial.revision }),
    onSuccess: (next) => {
      setError("");
      onSaved(next, "Routing reset to shipped defaults.");
    },
    onError: (err) => setError(err instanceof Error ? err.message : String(err)),
  });

  const updateTier = (tierIndex: number, updater: (tier: RouteTierRecord) => RouteTierRecord) => {
    setDraft((current) => ({
      ...current,
      tiers: current.tiers.map((tier, index) => (index === tierIndex ? updater(tier) : tier)),
    }));
  };

  const updateCandidate = (
    tierIndex: number,
    candidateIndex: number,
    updater: (candidate: RouteCandidateRecord) => RouteCandidateRecord,
  ) => {
    updateTier(tierIndex, (tier) => ({
      ...tier,
      candidates: tier.candidates.map((cand, index) => (index === candidateIndex ? updater(cand) : cand)),
    }));
  };

  const moveCandidate = (tierIndex: number, from: number, delta: -1 | 1) => {
    updateTier(tierIndex, (tier) => {
      const to = from + delta;
      if (to < 0 || to >= tier.candidates.length) return tier;
      const next = [...tier.candidates];
      [next[from], next[to]] = [next[to], next[from]];
      return { ...tier, candidates: next };
    });
  };

  const removeCandidate = (tierIndex: number, candidateIndex: number) => {
    updateTier(tierIndex, (tier) => {
      if (tier.candidates.length <= 1) return tier;
      return { ...tier, candidates: tier.candidates.filter((_, idx) => idx !== candidateIndex) };
    });
  };

  const addCandidate = (tierIndex: number) => {
    const firstInstalled = initial.harnesses.find((h) => h.installed) ?? initial.harnesses[0];
    const harness: RoutingHarnessName = firstInstalled?.harness ?? "codex";
    const firstModel =
      firstInstalled?.models.find((m) => m.isSelectable !== false && allowedModel(harness, m.id))?.id ??
      (harness === "agy" ? "gemini-4-neon-high" : "gpt-6.2-sol");
    updateTier(tierIndex, (tier) => ({
      ...tier,
      candidates: [...tier.candidates, { harness, model: firstModel }],
    }));
  };

  const errorCount = liveDiagnostics.filter((d) => d.severity === "error").length;
  const warnCount = liveDiagnostics.filter((d) => d.severity === "warning").length;

  return (
    <ScrollView style={{ maxHeight: 560 }} contentContainerStyle={{ gap: 14, paddingBottom: 12 }}>
      <View
        style={{
          padding: 12,
          borderRadius: 10,
          borderWidth: 1,
          borderColor: c.border,
          backgroundColor: c.surface1,
          gap: 10,
        }}
      >
        <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
          <Text style={{ color: c.foreground, fontSize: 13, fontWeight: "600", flex: 1 }}>
            Installed harnesses & live quota
          </Text>
          <ActionButton
            label={refreshing ? "Refreshing…" : "Refresh catalogs"}
            icon="RefreshCw"
            colors={c}
            disabled={refreshing}
            onPress={onRefresh}
          />
        </View>
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
          {initial.harnesses.map((snap) => {
            const label = !snap.installed
              ? `${snap.harness}: not installed`
              : snap.quotaStatus === "limited"
                ? `${snap.harness}: LIMITED (${snap.models.length} models)`
                : snap.catalogStatus === "ok"
                  ? `${snap.harness}: ${snap.models.length} models`
                  : `${snap.harness}: catalog unavailable`;
            const tone = !snap.installed
              ? "muted"
              : snap.quotaStatus === "limited" || snap.catalogStatus !== "ok"
                ? "warn"
                : "ok";
            return <Chip key={snap.harness} label={label} colors={c} tone={tone} />;
          })}
        </View>
        <Text style={{ color: c.foregroundMuted, fontSize: 11 }}>
          Source: {initial.source === "user" ? "routing.json (custom)" : "shipped default"} · AGY runs Gemini
          only (effort is selected through the AGY model ID).
        </Text>
      </View>

      {liveDiagnostics.length > 0 && (
        <View
          style={{
            padding: 12,
            borderRadius: 10,
            borderWidth: 1,
            borderColor: errorCount > 0 ? c.statusDanger : warnCount > 0 ? c.statusWarning : c.border,
            backgroundColor: c.surface1,
            gap: 6,
          }}
        >
          <Text
            style={{
              color: errorCount > 0 ? c.statusDanger : warnCount > 0 ? c.statusWarning : c.foreground,
              fontSize: 12,
              fontWeight: "600",
            }}
          >
            Routing doctor: {errorCount} error(s), {warnCount} warning(s)
          </Text>
          {liveDiagnostics.slice(0, 8).map((diag) => (
            <View
              key={`${diag.code}:${diag.tierId ?? ""}:${diag.candidateIndex ?? ""}:${diag.message}`}
              style={{ gap: 2 }}
            >
              <Text
                style={{
                  color:
                    diag.severity === "error"
                      ? c.statusDanger
                      : diag.severity === "warning"
                        ? c.statusWarning
                        : c.foregroundMuted,
                  fontSize: 11,
                }}
              >
                [{diag.severity.toUpperCase()}] {diag.message}
              </Text>
              {diag.suggestion && (
                <Text style={{ color: c.foregroundMuted, fontSize: 11 }}>↳ {diag.suggestion}</Text>
              )}
            </View>
          ))}
        </View>
      )}

      {draft.tiers.map((tier, tierIndex) => {
        const resolved = liveResolved[tierIndex];
        const statusTone =
          resolved.status === "ok" ? "ok" : resolved.status === "unavailable" ? "danger" : "warn";
        const activeSummary = resolved.selected.length
          ? resolved.selected
              .map(
                (pick) =>
                  `${pick.harness}/${pick.model}${pick.thinkingOptionId ? ` (${pick.thinkingOptionId})` : ""}${tier.crossFamily ? ` [${pick.family}]` : ""}`,
              )
              .join(" + ")
          : "No usable route";

        return (
          <View
            key={tier.id}
            style={{
              padding: 12,
              borderRadius: 10,
              borderWidth: 1,
              borderColor: c.border,
              backgroundColor: c.surface1,
              gap: 10,
            }}
          >
            <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
              <View style={{ flex: 1, minWidth: 180, gap: 2 }}>
                <Text style={{ color: c.foreground, fontSize: 13, fontWeight: "600" }}>
                  {tier.label}{" "}
                  <Text style={{ color: c.foregroundMuted, fontWeight: "400" }}>({tier.id})</Text>
                </Text>
                <Text style={{ color: c.foregroundMuted, fontSize: 11 }}>{tier.description}</Text>
              </View>
              <Chip
                label={
                  resolved.status === "ok"
                    ? resolved.fallbackUsed
                      ? `Fallback: ${activeSummary}`
                      : `Active: ${activeSummary}`
                    : `${resolved.status.toUpperCase()}: ${activeSummary}`
                }
                colors={c}
                tone={statusTone}
              />
            </View>

            <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
              <Text style={{ color: c.foregroundMuted, fontSize: 11 }}>Slots:</Text>
              {([1, 2] as const).map((cnt) => (
                <Chip
                  key={cnt}
                  label={cnt === 1 ? "1 agent" : "2 agents"}
                  selected={tier.count === cnt}
                  colors={c}
                  onPress={() =>
                    updateTier(tierIndex, (t) => ({
                      ...t,
                      count: cnt,
                      crossFamily: cnt === 1 ? false : t.crossFamily,
                    }))
                  }
                />
              ))}
              {tier.count > 1 && (
                <Chip
                  label={tier.crossFamily ? "Cross-family: ON" : "Cross-family: OFF"}
                  selected={tier.crossFamily}
                  colors={c}
                  onPress={() => updateTier(tierIndex, (t) => ({ ...t, crossFamily: !t.crossFamily }))}
                />
              )}
              <Text style={{ color: c.foregroundMuted, fontSize: 11, marginLeft: 4 }}>Floor:</Text>
              {FLOOR_OPTIONS.map((opt) => (
                <Chip
                  key={opt.label}
                  label={opt.label}
                  selected={tier.effortFloor === opt.value}
                  colors={c}
                  onPress={() => updateTier(tierIndex, (t) => ({ ...t, effortFloor: opt.value }))}
                />
              ))}
            </View>

            {tier.candidates.map((candidate, candidateIndex) => {
              const snap = snapshotMap.get(candidate.harness);
              const catalogModels = (snap?.models ?? []).filter(
                (m) => m.isSelectable !== false && allowedModel(candidate.harness, m.id),
              );
              const matchedModel = catalogModels.find(
                (m) => m.id === candidate.model || m.aliases?.includes(candidate.model),
              );
              const rowKey = `${tier.id}:${candidateIndex}`;
              const skippedInfo = resolved.skipped.find((s) => s.index === candidateIndex);
              const isSelected = resolved.selected.some((s) => s.index === candidateIndex);
              const effortChoices =
                candidate.harness === "agy"
                  ? []
                  : matchedModel?.thinkingOptions?.length
                    ? ["default", ...matchedModel.thinkingOptions.map((o) => o.id)]
                    : [...STANDARD_EFFORTS];

              return (
                <View
                  key={rowKey}
                  style={{
                    padding: 10,
                    borderRadius: 8,
                    borderWidth: 1,
                    borderColor: isSelected ? c.accent : skippedInfo ? c.statusWarning : c.border,
                    backgroundColor: c.surface0,
                    gap: 8,
                  }}
                >
                  <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
                    <Text style={{ color: c.foregroundMuted, fontSize: 11, fontWeight: "600" }}>
                      #{candidateIndex + 1}
                    </Text>
                    {ALL_HARNESSES.map((h) => {
                      const installed = snapshotMap.get(h)?.installed ?? false;
                      return (
                        <Chip
                          key={h}
                          label={installed ? h : `${h} (off)`}
                          selected={candidate.harness === h}
                          tone={installed ? undefined : "muted"}
                          colors={c}
                          onPress={() => {
                            const nextSnap = snapshotMap.get(h);
                            const nextModel =
                              nextSnap?.models.find((m) => m.isSelectable !== false && allowedModel(h, m.id))
                                ?.id ?? candidate.model;
                            updateCandidate(tierIndex, candidateIndex, (curr) => ({
                              ...curr,
                              harness: h,
                              model: curr.harness === h ? curr.model : nextModel,
                              ...(h === "agy" ? { effort: undefined } : {}),
                            }));
                          }}
                        />
                      );
                    })}
                    <View style={{ flex: 1 }} />
                    <Chip
                      label="↑"
                      colors={c}
                      disabled={candidateIndex === 0}
                      onPress={() => moveCandidate(tierIndex, candidateIndex, -1)}
                    />
                    <Chip
                      label="↓"
                      colors={c}
                      disabled={candidateIndex === tier.candidates.length - 1}
                      onPress={() => moveCandidate(tierIndex, candidateIndex, 1)}
                    />
                    <Chip
                      label="✕"
                      colors={c}
                      disabled={tier.candidates.length <= 1}
                      onPress={() => removeCandidate(tierIndex, candidateIndex)}
                    />
                  </View>

                  <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
                    <TextInput
                      accessibilityLabel={`${tier.id} candidate ${candidateIndex + 1} model`}
                      value={candidate.model}
                      onChangeText={(text) =>
                        updateCandidate(tierIndex, candidateIndex, (curr) => ({ ...curr, model: text }))
                      }
                      autoCapitalize="none"
                      autoCorrect={false}
                      placeholder="Model ID…"
                      placeholderTextColor={c.foregroundMuted}
                      style={{
                        flex: 1,
                        minWidth: 180,
                        paddingHorizontal: 10,
                        paddingVertical: 8,
                        borderWidth: 1,
                        borderColor: c.border,
                        borderRadius: 6,
                        color: c.foreground,
                        fontSize: 12,
                      }}
                    />
                    {catalogModels.length > 0 && (
                      <Chip
                        label={expandedCatalog === rowKey ? "Hide catalog" : `Pick (${catalogModels.length})`}
                        colors={c}
                        onPress={() => setExpandedCatalog(expandedCatalog === rowKey ? null : rowKey)}
                      />
                    )}
                  </View>

                  {expandedCatalog === rowKey && catalogModels.length > 0 && (
                    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                      {catalogModels.map((model) => (
                        <Chip
                          key={model.id}
                          label={model.id}
                          selected={candidate.model === model.id}
                          colors={c}
                          onPress={() => {
                            updateCandidate(tierIndex, candidateIndex, (curr) => ({
                              ...curr,
                              model: model.id,
                            }));
                            setExpandedCatalog(null);
                          }}
                        />
                      ))}
                    </View>
                  )}

                  {candidate.harness === "agy" ? (
                    <Text style={{ color: c.foregroundMuted, fontSize: 11 }}>
                      AGY effort is encoded in the model ID (e.g. -medium, -high, -xhigh). Gemini only.
                    </Text>
                  ) : (
                    <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
                      <Text style={{ color: c.foregroundMuted, fontSize: 11 }}>Effort:</Text>
                      {effortChoices.map((eff) => {
                        const selected = eff === "default" ? !candidate.effort : candidate.effort === eff;
                        return (
                          <Chip
                            key={eff}
                            label={eff}
                            selected={selected}
                            colors={c}
                            onPress={() =>
                              updateCandidate(tierIndex, candidateIndex, (curr) => ({
                                ...curr,
                                effort: eff === "default" ? undefined : eff,
                              }))
                            }
                          />
                        );
                      })}
                    </View>
                  )}

                  {skippedInfo && (
                    <Text style={{ color: c.statusWarning, fontSize: 11 }}>
                      Skipped ({skippedInfo.code}): {skippedInfo.detail}
                    </Text>
                  )}
                </View>
              );
            })}

            <View style={{ flexDirection: "row", justifyContent: "flex-start" }}>
              <Chip
                label="+ Add fallback"
                colors={c}
                disabled={tier.candidates.length >= 12}
                onPress={() => addCandidate(tierIndex)}
              />
            </View>
          </View>
        );
      })}

      <View style={{ gap: 6 }}>
        <Text style={{ color: c.foreground, fontSize: 12, fontWeight: "600" }}>
          Operator note (appended to Director/Lead effective routing prompt)
        </Text>
        <TextInput
          accessibilityLabel="Operator routing note"
          value={draft.notes ?? ""}
          onChangeText={(text) => setDraft((curr) => ({ ...curr, notes: text || undefined }))}
          multiline
          placeholder="Optional guidance…"
          placeholderTextColor={c.foregroundMuted}
          style={{
            minHeight: 60,
            padding: 10,
            borderWidth: 1,
            borderColor: c.border,
            borderRadius: 8,
            color: c.foreground,
            fontSize: 12,
          }}
        />
      </View>

      {!!error && (
        <Text accessibilityRole="alert" style={{ color: c.statusDanger, fontSize: 12 }}>
          {error}
        </Text>
      )}

      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 10 }}>
        <ActionButton
          label={save.isPending ? "Saving…" : "Save routing"}
          icon="Check"
          primary
          colors={c}
          disabled={!dirty || save.isPending || errorCount > 0}
          onPress={() => save.mutate()}
        />
        <ActionButton
          label={reset.isPending ? "Resetting…" : "Reset to defaults"}
          icon="RotateCcw"
          colors={c}
          disabled={reset.isPending}
          onPress={() => reset.mutate()}
        />
        {errorCount > 0 && (
          <Text style={{ color: c.statusDanger, fontSize: 11 }}>
            Fix {errorCount} error(s) above before saving.
          </Text>
        )}
      </View>
    </ScrollView>
  );
}
