import { type PluginSurfaceProps, useRpc } from "@getpaseo/plugin/client";
import { Icon, ScrollView, TextInput } from "@getpaseo/plugin/client/react-native";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { type GateStatus, gateLock, gateStatus, gateUnlock } from "../shared/account-gate-contracts";
import {
  type ObserverConfigStateRecord,
  type ObserverConfigTestOutputRecord,
  type ObserverSystem1AdapterName,
  type ObserverSystem2EffortName,
  type ObserverSystem2ModeName,
  type ObserverSystem2ProviderName,
  observerConfigRead,
  observerConfigSave,
  observerConfigTest,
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
  isSupportedSystem2Provider,
  OBSERVER_HARNESSES,
  type ObserverDraft,
  partitionStrongCatalogModels,
  redactObserverSecret,
  resolveStrongTierPreview,
  validateObserverDraft,
} from "../shared/observer-ui";
import { routingRead } from "../shared/routing-contracts";
import { Btn, type Colors, Field, when } from "./account-ui";

const ADAPTER_OPTIONS: ReadonlyArray<{
  value: ObserverSystem1AdapterName;
  label: string;
  hint: string;
}> = [
  {
    value: "openai-decisions",
    label: "OpenAI /v1/decisions",
    hint: "POST /v1/decisions using predicate, choice, and score questions (Bearer auth).",
  },
  {
    value: "jev-native",
    label: "TypeSafe Jev Native",
    hint: "Native Jev protocol adapter using noul, choice, and score questions.",
  },
];

const SYSTEM2_MODES: ReadonlyArray<{
  value: ObserverSystem2ModeName;
  label: string;
  description: string;
}> = [
  {
    value: "stateless",
    label: "Stateless Strong Model",
    description:
      "Runs a dedicated read-only strong reasoning verifier on System 1 flagged checks to eliminate false positives.",
  },
  {
    value: "supervisor",
    label: "Supervisor -> Strong Fallback",
    description:
      "Routes System 1 triage digests to the room Supervisor when available, falling back to the stateless strong model.",
  },
  {
    value: "off",
    label: "Off",
    description: "Logs calibrated System 1 probabilities silently without running System 2 or emitting FAIL.",
  },
];

const EFFORT_OPTIONS: ReadonlyArray<{ value: ObserverSystem2EffortName; label: string }> = [
  { value: "high", label: "high" },
  { value: "xhigh", label: "xhigh" },
  { value: "max", label: "max" },
];

function StatusBadge({
  label,
  tone,
  colors: c,
}: {
  label: string;
  tone: "ok" | "warn" | "danger" | "muted";
  colors: Colors;
}) {
  const borderColor =
    tone === "ok"
      ? c.statusSuccess
      : tone === "warn"
        ? c.statusWarning
        : tone === "danger"
          ? c.statusDanger
          : c.border;
  const textColor =
    tone === "ok"
      ? c.statusSuccess
      : tone === "warn"
        ? c.statusWarning
        : tone === "danger"
          ? c.statusDanger
          : c.foregroundMuted;
  return (
    <View
      style={{
        paddingHorizontal: 8,
        paddingVertical: 4,
        borderRadius: 6,
        borderWidth: 1,
        borderColor,
        backgroundColor: c.surface0,
      }}
    >
      <Text style={{ color: textColor, fontSize: 11, fontWeight: "600" }}>{label}</Text>
    </View>
  );
}

function SelectChip({
  label,
  selected,
  onPress,
  colors: c,
  tone,
  disabled,
}: {
  label: string;
  selected?: boolean;
  onPress: () => void;
  colors: Colors;
  tone?: "ok" | "warn" | "muted";
  disabled?: boolean;
}) {
  const borderColor = selected
    ? c.accent
    : tone === "ok"
      ? c.statusSuccess
      : tone === "warn"
        ? c.statusWarning
        : c.border;
  const textColor = tone === "warn" ? c.statusWarning : tone === "muted" ? c.foregroundMuted : c.foreground;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ selected: Boolean(selected), disabled: Boolean(disabled) }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => ({
        paddingHorizontal: 10,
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
      <Text style={{ color: textColor, fontSize: 12, fontWeight: selected ? "600" : "500" }}>{label}</Text>
    </Pressable>
  );
}

function ActionButton({
  label,
  icon,
  onPress,
  colors: c,
  primary,
  danger,
  disabled,
}: {
  label: string;
  icon?: string;
  onPress: () => void;
  colors: Colors;
  primary?: boolean;
  danger?: boolean;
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
        minHeight: 36,
        paddingHorizontal: 12,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: danger ? c.statusDanger : primary ? c.accent : c.border,
        backgroundColor: pressed ? c.surface2 : c.surface0,
        opacity: disabled ? 0.45 : 1,
      })}
    >
      {icon && <Icon name={icon} size={14} color={danger ? c.statusDanger : c.foregroundMuted} />}
      <Text style={{ color: danger ? c.statusDanger : c.foreground, fontSize: 12, fontWeight: "500" }}>
        {label}
      </Text>
    </Pressable>
  );
}

function TogglePill({
  label,
  value,
  onToggle,
  colors: c,
  disabled,
}: {
  label: string;
  value: boolean;
  onToggle: () => void;
  colors: Colors;
  disabled?: boolean;
}) {
  return (
    <Pressable
      accessibilityRole="switch"
      accessibilityLabel={label}
      accessibilityState={{ checked: value, disabled: Boolean(disabled) }}
      disabled={disabled}
      onPress={onToggle}
      style={({ pressed }) => ({
        flexDirection: "row",
        alignItems: "center",
        gap: 8,
        paddingHorizontal: 10,
        paddingVertical: 6,
        minHeight: 32,
        borderRadius: 16,
        borderWidth: 1,
        borderColor: value ? c.statusSuccess : c.border,
        backgroundColor: value || pressed ? c.surface2 : c.surface0,
        opacity: disabled ? 0.45 : 1,
      })}
    >
      <View
        style={{
          width: 8,
          height: 8,
          borderRadius: 4,
          backgroundColor: value ? c.statusSuccess : c.foregroundMuted,
        }}
      />
      <Text style={{ color: value ? c.statusSuccess : c.foreground, fontSize: 12, fontWeight: "600" }}>
        {label}: {value ? "ON" : "OFF"}
      </Text>
    </Pressable>
  );
}

function InputField({
  label,
  value,
  onChangeText,
  colors: c,
  placeholder,
  hint,
  error,
  secret,
  disabled,
  minWidth = 140,
}: {
  label: string;
  value: string;
  onChangeText: (text: string) => void;
  colors: Colors;
  placeholder?: string;
  hint?: string;
  error?: string;
  secret?: boolean;
  disabled?: boolean;
  minWidth?: number;
}) {
  return (
    <View style={{ gap: 4, flexGrow: 1, minWidth }}>
      <Text style={{ color: c.foregroundMuted, fontSize: 12, fontWeight: "500" }}>{label}</Text>
      <TextInput
        accessibilityLabel={label}
        value={value}
        onChangeText={onChangeText}
        secureTextEntry={secret}
        autoCapitalize="none"
        autoCorrect={false}
        editable={!disabled}
        placeholder={placeholder}
        placeholderTextColor={c.foregroundMuted}
        style={{
          color: c.foreground,
          fontSize: 13,
          borderWidth: 1,
          borderColor: error ? c.statusDanger : c.border,
          borderRadius: 6,
          paddingHorizontal: 10,
          paddingVertical: 8,
          minHeight: 36,
          backgroundColor: c.surface0,
        }}
      />
      {error ? (
        <Text accessibilityRole="alert" style={{ color: c.statusDanger, fontSize: 11 }}>
          {error}
        </Text>
      ) : hint ? (
        <Text style={{ color: c.foregroundMuted, fontSize: 11 }}>{hint}</Text>
      ) : null}
    </View>
  );
}

function ObserverGatePanel({
  colors: c,
  status,
  error,
  unlocked,
  expiresAt,
  passphrase,
  setPassphrase,
  busy,
  onSubmit,
  onLock,
  onRecheck,
  hostLabel,
}: {
  colors: Colors;
  status: GateStatus | undefined;
  error: string;
  unlocked: boolean;
  expiresAt?: number;
  passphrase: string;
  setPassphrase: (value: string) => void;
  busy: boolean;
  onSubmit: () => void;
  onLock: () => void;
  onRecheck: () => void;
  hostLabel: string;
}) {
  const muted = { color: c.foregroundMuted, fontSize: 12, lineHeight: 18 };
  const locked = status?.lockedUntil ? status.lockedUntil > Date.now() : false;
  return (
    <View
      style={{
        gap: 8,
        padding: 12,
        borderWidth: 1,
        borderColor: unlocked ? c.statusSuccess : c.border,
        borderRadius: 10,
        backgroundColor: c.surface1,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          <Icon
            name={unlocked ? "Unlock" : "Lock"}
            size={14}
            color={unlocked ? c.statusSuccess : c.foregroundMuted}
          />
          <Text style={{ color: c.foreground, fontSize: 13, fontWeight: "600" }}>
            Human authorization (account-admin passphrase)
          </Text>
        </View>
        <StatusBadge label={unlocked ? "Unlocked" : "Locked"} tone={unlocked ? "ok" : "muted"} colors={c} />
      </View>
      {error ? (
        <Text accessibilityRole="alert" style={{ color: c.statusDanger, fontSize: 12 }}>
          {error}
        </Text>
      ) : null}
      {!status && !error && <Text style={muted}>Checking passphrase gate…</Text>}
      {status && unlocked && (
        <View
          style={{
            flexDirection: "row",
            flexWrap: "wrap",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
          }}
        >
          <Text style={{ color: c.statusSuccess, fontSize: 12 }}>
            Unlocked for saving Observer config and testing unsaved endpoints. Auto-locks after 10 idle
            minutes{expiresAt ? ` (about ${when(expiresAt)})` : ""}.
          </Text>
          <Btn label="Lock now" colors={c} onPress={onLock} />
        </View>
      )}
      {status && !unlocked && !status.configured && (
        <>
          <Text style={{ color: c.statusWarning, fontSize: 12, lineHeight: 18 }}>
            Set an account-admin passphrase first so agents cannot alter Observer endpoints or credentials. In
            a terminal on {hostLabel}, outside any agent session, run:
          </Text>
          <Text selectable style={{ color: c.foreground, fontSize: 13, fontWeight: "600" }}>
            {status.setCommand}
          </Text>
          <View style={{ flexDirection: "row" }}>
            <Btn label="I set it: check again" colors={c} onPress={onRecheck} />
          </View>
        </>
      )}
      {status && !unlocked && status.configured && (
        <>
          <Text style={muted}>
            Saving Observer settings or testing an unsaved endpoint/API key requires your Human passphrase
            (set {when(status.setAt)}).
          </Text>
          {locked && (
            <Text style={{ color: c.statusDanger, fontSize: 12 }}>
              Too many wrong passphrases. Locked until {when(status.lockedUntil)}.
            </Text>
          )}
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8, alignItems: "flex-end" }}>
            <Field
              label="Passphrase"
              value={passphrase}
              secret
              colors={c}
              disabled={busy || locked}
              onChange={setPassphrase}
              onSubmit={onSubmit}
            />
            <Btn
              label="Unlock"
              selected
              colors={c}
              disabled={busy || locked || !passphrase}
              onPress={onSubmit}
            />
          </View>
          <Text style={muted}>
            Forgot it? {status.resetHint} Change it with {status.setCommand}.
          </Text>
        </>
      )}
    </View>
  );
}

/**
 * Alliance Work v0.4.0 Observer Configuration tab:
 *   1. System 1 — Decision Model (/v1/decisions & TypeSafe Jev native)
 *   2. System 2 — Strong Reasoning Verifier (Opus / Neon) & Escalation
 *   3. Full-Project Sweep (srcwalk Dependency Chunker)
 */
export function ObserverEditor({
  host,
  theme,
  onOpenRouting,
}: Pick<PluginSurfaceProps, "host" | "theme"> & {
  onOpenRouting?: () => void;
}) {
  const c = theme.colors;
  const queryClient = useQueryClient();

  const readConfig = useRpc(observerConfigRead);
  const saveConfig = useRpc(observerConfigSave);
  const testConfig = useRpc(observerConfigTest);
  const readRouting = useRpc(routingRead);
  const readGate = useRpc(gateStatus);
  const unlockGate = useRpc(gateUnlock);
  const lockGate = useRpc(gateLock);

  const configKey = ["alliance-observer-config", host.id];
  const routingKey = ["alliance-routing", host.id];
  const gateKey = ["alliance-gate", host.id];

  const configQuery = useQuery({
    queryKey: configKey,
    queryFn: () => readConfig({}),
    retry: false,
    refetchOnWindowFocus: false,
  });

  const routingQuery = useQuery({
    queryKey: routingKey,
    queryFn: () => readRouting({ refresh: false }),
    retry: false,
    refetchOnWindowFocus: false,
  });

  const gateQuery = useQuery({
    queryKey: gateKey,
    queryFn: () => readGate({}),
    refetchInterval: 10_000,
    retry: false,
  });

  const [grant, setGrant] = useState<{ grant: string; expiresAt: number } | null>(null);
  const [passphrase, setPassphrase] = useState("");
  const [gateBusy, setGateBusy] = useState(false);
  const [draft, setDraft] = useState<ObserverDraft | null>(null);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [revisionConflict, setRevisionConflict] = useState(false);
  const [testResult, setTestResult] = useState<ObserverConfigTestOutputRecord | null>(null);
  const [testError, setTestError] = useState("");
  const [showOtherModels, setShowOtherModels] = useState(false);

  // Never carry over another host's passphrase grant, staged secret, draft, or probe result.
  useEffect(() => {
    void host.id;
    setGrant(null);
    setPassphrase("");
    setDraft(null);
    setNotice("");
    setError("");
    setRevisionConflict(false);
    setTestResult(null);
    setTestError("");
    setShowOtherModels(false);
  }, [host.id]);

  // Drop the in-memory passphrase grant once it can no longer be renewed on the host.
  useEffect(() => {
    if (!grant) return;
    const timer = setInterval(() => {
      if (Date.now() > grant.expiresAt + 30 * 60_000) setGrant(null);
    }, 30_000);
    return () => clearInterval(timer);
  }, [grant]);

  const data = configQuery.data;
  const effectiveDraft = useMemo<ObserverDraft | null>(() => {
    if (draft) return draft;
    return data ? createObserverDraft(data) : null;
  }, [draft, data]);

  const dirty = useMemo(
    () => Boolean(effectiveDraft && data && isObserverDraftDirty(effectiveDraft, data)),
    [effectiveDraft, data],
  );

  const stale = useMemo(
    () => Boolean(draft && data && draft.baseRevision !== data.revision) || revisionConflict,
    [draft, data, revisionConflict],
  );

  const validation = useMemo(() => {
    if (!effectiveDraft || !data) return null;
    return validateObserverDraft(effectiveDraft, data);
  }, [effectiveDraft, data]);

  const keyBadge = useMemo(() => {
    if (!effectiveDraft || !data) return null;
    return apiKeyBadgeState(effectiveDraft, data);
  }, [effectiveDraft, data]);

  const strongPreview = useMemo(
    () => resolveStrongTierPreview(data?.resolvedSystem2, routingQuery.data?.resolved),
    [data?.resolvedSystem2, routingQuery.data?.resolved],
  );

  const selectedHarness: ObserverSystem2ProviderName | null = isSupportedSystem2Provider(
    effectiveDraft?.system2.provider ?? "",
  )
    ? (effectiveDraft?.system2.provider as ObserverSystem2ProviderName)
    : null;

  const catalogPartition = useMemo(
    () =>
      selectedHarness
        ? partitionStrongCatalogModels(routingQuery.data?.harnesses, selectedHarness)
        : {
            installed: false,
            catalogStatus: "uninstalled" as const,
            quotaStatus: "unknown" as const,
            strong: [],
            other: [],
          },
    [routingQuery.data?.harnesses, selectedHarness],
  );

  const unlocked = Boolean(grant);

  const editDraft = (updater: (current: ObserverDraft) => ObserverDraft) => {
    if (!effectiveDraft) return;
    const next = updater(effectiveDraft);
    const connectionChanged =
      next.system1.adapter !== effectiveDraft.system1.adapter ||
      next.system1.endpoint !== effectiveDraft.system1.endpoint ||
      next.system1.model !== effectiveDraft.system1.model ||
      next.system1.timeoutMs !== effectiveDraft.system1.timeoutMs ||
      next.system1.newApiKey !== effectiveDraft.system1.newApiKey ||
      next.system1.clearApiKey !== effectiveDraft.system1.clearApiKey;
    if (connectionChanged) {
      setTestResult(null);
      setTestError("");
    }
    setNotice("");
    setError("");
    setDraft(next);
  };

  const refreshCatalog = useMutation({
    mutationFn: () => readRouting({ refresh: true }),
    onSuccess: (fresh) => {
      queryClient.setQueryData(routingKey, fresh);
      setNotice("Live model catalogs refreshed.");
    },
    onError: (err) => {
      setError(err instanceof Error ? err.message : String(err));
    },
  });

  const saveMutation = useMutation({
    mutationFn: async () => {
      if (!effectiveDraft || !data) throw new Error("Observer configuration has not loaded yet.");
      if (!grant) throw new Error("Unlock with your Human passphrase above before saving.");
      const checked = validateObserverDraft(effectiveDraft, data);
      if (!checked.ok) {
        throw new Error("Fix the highlighted validation errors before saving.");
      }
      return saveConfig({
        revision: effectiveDraft.baseRevision,
        grant: grant.grant,
        ...checked.payload,
      });
    },
    onSuccess: (next: ObserverConfigStateRecord) => {
      queryClient.setQueryData(configKey, next);
      setDraft(null);
      setError("");
      setRevisionConflict(false);
      setNotice("Observer configuration saved to host.");
      if (grant) setGrant({ ...grant, expiresAt: Date.now() + 10 * 60_000 });
    },
    onError: (err) => {
      const secret = effectiveDraft?.system1.newApiKey ?? "";
      const raw = err instanceof Error ? err.message : String(err);
      const message = redactObserverSecret(raw, secret);
      if (/Human-only/i.test(message)) setGrant(null);
      if (isRevisionConflictError(message)) {
        setRevisionConflict(true);
        void configQuery.refetch();
      }
      setError(message);
    },
  });

  const testMutation = useMutation({
    mutationFn: async () => {
      if (!effectiveDraft || !data) throw new Error("Observer configuration has not loaded yet.");
      const built = buildObserverTestInput(effectiveDraft, data, grant?.grant);
      if (!built.ok) throw new Error(built.error);
      return testConfig(built.input);
    },
    onSuccess: (result) => {
      const secret = effectiveDraft?.system1.newApiKey ?? "";
      setTestError("");
      setTestResult({
        ...result,
        error: result.error ? redactObserverSecret(result.error, secret) : null,
      });
      if (grant) setGrant({ ...grant, expiresAt: Date.now() + 10 * 60_000 });
    },
    onError: (err) => {
      const secret = effectiveDraft?.system1.newApiKey ?? "";
      const raw = err instanceof Error ? err.message : String(err);
      const message = redactObserverSecret(raw, secret);
      if (/Human-only/i.test(message)) setGrant(null);
      setTestResult(null);
      setTestError(message);
    },
  });

  const handleReloadAll = async () => {
    setNotice("");
    setError("");
    setRevisionConflict(false);
    setDraft(null);
    setTestResult(null);
    setTestError("");
    await Promise.all([configQuery.refetch(), routingQuery.refetch(), gateQuery.refetch()]);
  };

  const handleUnlock = async () => {
    setGateBusy(true);
    setError("");
    try {
      const entered = passphrase;
      setPassphrase("");
      setGrant(await unlockGate({ passphrase: entered }));
      await gateQuery.refetch();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Unlock failed");
      await gateQuery.refetch();
    } finally {
      setGateBusy(false);
    }
  };

  const handleLock = async () => {
    const token = grant?.grant;
    setGrant(null);
    if (token) await lockGate({ grant: token }).catch(() => undefined);
  };

  const fieldErrors = validation && !validation.ok ? validation.fieldErrors : {};
  const errorCount = Object.keys(fieldErrors).length;
  const warnings = validation?.warnings ?? [];
  const busy = saveMutation.isPending || testMutation.isPending || gateBusy;
  const muted = { color: c.foregroundMuted, fontSize: 12, lineHeight: 18 };
  const sectionCard = {
    padding: 14,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: c.border,
    backgroundColor: c.surface1,
    gap: 12,
  } as const;

  const activeAdapter = ADAPTER_OPTIONS.find((item) => item.value === effectiveDraft?.system1.adapter);
  const activeSystem2Mode = SYSTEM2_MODES.find((item) => item.value === effectiveDraft?.system2.mode);
  const testNeedsGrant = Boolean(
    effectiveDraft &&
      data &&
      (effectiveDraft.system1.endpoint.trim() !== data.system1.endpoint.trim() ||
        effectiveDraft.system1.newApiKey.trim().length > 0),
  );

  return (
    <View style={{ flex: 1, backgroundColor: c.surface0 }}>
      <ScrollView contentContainerStyle={{ padding: 14, gap: 14, paddingBottom: 28 }}>
        <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
          <View style={{ flex: 1, minWidth: 220, gap: 2 }}>
            <Text style={{ color: c.foreground, fontSize: 16, fontWeight: "600" }}>
              Observer · System 1 -&gt; System 2
            </Text>
            <Text style={muted}>
              Applies to {host.label} only. Layer 0 code sensors stay active at 0 tokens; System 1 triages via
              calibrated probabilities and escalates flagged checks to a strong System 2 verifier.
            </Text>
          </View>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
            {data && (
              <StatusBadge
                label={data.source === "user" ? "Custom config" : "Shipped defaults"}
                tone={data.source === "user" ? "ok" : "muted"}
                colors={c}
              />
            )}
            <ActionButton
              label={configQuery.isFetching ? "Reloading…" : "Reload"}
              icon="RefreshCw"
              colors={c}
              disabled={configQuery.isFetching || busy}
              onPress={() => void handleReloadAll()}
            />
          </View>
        </View>

        <ObserverGatePanel
          hostLabel={host.label}
          colors={c}
          status={gateQuery.data}
          error={
            gateQuery.error
              ? "Cannot reach the host's account-admin gate. Update the host plugin or retry."
              : ""
          }
          unlocked={unlocked}
          expiresAt={grant?.expiresAt}
          passphrase={passphrase}
          setPassphrase={setPassphrase}
          busy={gateBusy}
          onSubmit={() => void handleUnlock()}
          onLock={() => void handleLock()}
          onRecheck={() => void gateQuery.refetch()}
        />

        {!!notice && (
          <Text accessibilityLiveRegion="polite" style={{ color: c.statusSuccess, fontSize: 12 }}>
            {notice}
          </Text>
        )}

        {stale && (
          <View
            style={{
              padding: 12,
              borderRadius: 10,
              borderWidth: 1,
              borderColor: c.statusWarning,
              backgroundColor: c.surface1,
              gap: 8,
            }}
          >
            <Text
              accessibilityRole="alert"
              style={{ color: c.statusWarning, fontSize: 12, fontWeight: "600" }}
            >
              Revision conflict: Observer configuration changed on {host.label} after you started editing.
            </Text>
            <Text style={muted}>
              Saving now would overwrite concurrent host changes and will be rejected. Reload the latest
              configuration before applying edits.
            </Text>
            <View style={{ flexDirection: "row", gap: 8 }}>
              <ActionButton
                label="Reload latest config"
                icon="RefreshCw"
                primary
                colors={c}
                onPress={() => void handleReloadAll()}
              />
            </View>
          </View>
        )}

        {(error || configQuery.error) && (
          <Text accessibilityRole="alert" style={{ color: c.statusDanger, fontSize: 12 }}>
            {error ||
              (configQuery.error instanceof Error
                ? configQuery.error.message
                : "Unable to load Observer configuration.")}
          </Text>
        )}

        {!data && !configQuery.error && (
          <Text style={muted}>Loading Observer configuration from {host.label}…</Text>
        )}

        {data && effectiveDraft && keyBadge && (
          <>
            {/* Section 1: System 1 (Decision Model — /v1/decisions / Jev) */}
            <View style={sectionCard}>
              <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
                <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flex: 1, minWidth: 200 }}>
                  <Icon name="Zap" size={16} color={c.accent} />
                  <Text style={{ color: c.foreground, fontSize: 14, fontWeight: "600" }}>
                    1. System 1 — Decision Model (/v1/decisions / Jev)
                  </Text>
                </View>
                <TogglePill
                  label="System 1"
                  value={effectiveDraft.system1.enabled}
                  colors={c}
                  onToggle={() =>
                    editDraft((curr) => ({
                      ...curr,
                      system1: { ...curr.system1, enabled: !curr.system1.enabled },
                    }))
                  }
                />
              </View>
              <Text style={muted}>
                Evaluates typed predicate/noul, choice, and score questions in one forward pass and routes
                only flagged probabilities to System 2.
              </Text>

              <View style={{ gap: 6 }}>
                <Text style={{ color: c.foregroundMuted, fontSize: 12, fontWeight: "500" }}>
                  Protocol Adapter
                </Text>
                <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
                  {ADAPTER_OPTIONS.map((opt) => (
                    <SelectChip
                      key={opt.value}
                      label={opt.label}
                      selected={effectiveDraft.system1.adapter === opt.value}
                      colors={c}
                      onPress={() =>
                        editDraft((curr) => ({
                          ...curr,
                          system1: { ...curr.system1, adapter: opt.value },
                        }))
                      }
                    />
                  ))}
                </View>
                {activeAdapter && <Text style={muted}>{activeAdapter.hint}</Text>}
              </View>

              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 10 }}>
                <InputField
                  label="Endpoint URL"
                  value={effectiveDraft.system1.endpoint}
                  onChangeText={(text) =>
                    editDraft((curr) => ({ ...curr, system1: { ...curr.system1, endpoint: text } }))
                  }
                  colors={c}
                  minWidth={240}
                  placeholder="https://api.example.com/v1/decisions"
                  hint="Allows https:// or loopback http://127.0.0.1 / localhost / [::1]."
                  error={fieldErrors["system1.endpoint"]}
                />
                <InputField
                  label="Model ID"
                  value={effectiveDraft.system1.model}
                  onChangeText={(text) =>
                    editDraft((curr) => ({ ...curr, system1: { ...curr.system1, model: text } }))
                  }
                  colors={c}
                  minWidth={180}
                  placeholder={effectiveDraft.system1.adapter === "jev-native" ? "jev-1" : "gpt-6-luna"}
                  hint="e.g. gpt-6-luna or jev-1"
                  error={fieldErrors["system1.model"]}
                />
              </View>

              {/* Secure API Key block */}
              <View
                style={{
                  gap: 8,
                  padding: 10,
                  borderRadius: 8,
                  borderWidth: 1,
                  borderColor: c.border,
                  backgroundColor: c.surface0,
                }}
              >
                <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
                  <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flex: 1 }}>
                    <Icon name="KeyRound" size={14} color={c.foregroundMuted} />
                    <Text style={{ color: c.foreground, fontSize: 12, fontWeight: "600" }}>API Key</Text>
                  </View>
                  <StatusBadge label={keyBadge.label} tone={keyBadge.tone} colors={c} />
                </View>
                <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "flex-end", gap: 8 }}>
                  <InputField
                    label={data.system1.hasApiKey ? "Replace API key" : "Set API key"}
                    value={effectiveDraft.system1.newApiKey}
                    onChangeText={(text) =>
                      editDraft((curr) => ({
                        ...curr,
                        system1: {
                          ...curr.system1,
                          newApiKey: text,
                          clearApiKey: text.trim().length > 0 ? false : curr.system1.clearApiKey,
                        },
                      }))
                    }
                    secret
                    colors={c}
                    minWidth={200}
                    placeholder={
                      data.system1.hasApiKey ? "Paste new API key to replace stored key…" : "Paste API key…"
                    }
                    error={fieldErrors["system1.apiKey"]}
                  />
                  {effectiveDraft.system1.clearApiKey ? (
                    <ActionButton
                      label="Undo clear"
                      icon="RotateCcw"
                      colors={c}
                      onPress={() =>
                        editDraft((curr) => ({
                          ...curr,
                          system1: { ...curr.system1, clearApiKey: false },
                        }))
                      }
                    />
                  ) : (
                    <ActionButton
                      label="Clear key"
                      icon="Trash2"
                      danger
                      colors={c}
                      disabled={!data.system1.hasApiKey && effectiveDraft.system1.newApiKey.length === 0}
                      onPress={() =>
                        editDraft((curr) => ({
                          ...curr,
                          system1: {
                            ...curr.system1,
                            newApiKey: "",
                            clearApiKey: data.system1.hasApiKey,
                          },
                        }))
                      }
                    />
                  )}
                </View>
                <Text style={muted}>
                  Stored owner-only (0600) in credentials/observer.json. Raw key text is never echoed back or
                  displayed; unlock with your Human passphrase above before saving.
                </Text>
              </View>

              {/* Threshold controls */}
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 10 }}>
                <InputField
                  label="Warn Probability (0..1)"
                  value={effectiveDraft.system1.warnProbability}
                  onChangeText={(text) =>
                    editDraft((curr) => ({
                      ...curr,
                      system1: { ...curr.system1, warnProbability: text },
                    }))
                  }
                  colors={c}
                  minWidth={130}
                  placeholder="0.50"
                  error={fieldErrors["system1.warnProbability"]}
                />
                <InputField
                  label="Escalate Probability (0..1)"
                  value={effectiveDraft.system1.escalateProbability}
                  onChangeText={(text) =>
                    editDraft((curr) => ({
                      ...curr,
                      system1: { ...curr.system1, escalateProbability: text },
                    }))
                  }
                  colors={c}
                  minWidth={130}
                  placeholder="0.65"
                  error={fieldErrors["system1.escalateProbability"]}
                />
                <InputField
                  label="Urgency Threshold (0..2)"
                  value={effectiveDraft.system1.urgencyThreshold}
                  onChangeText={(text) =>
                    editDraft((curr) => ({
                      ...curr,
                      system1: { ...curr.system1, urgencyThreshold: text },
                    }))
                  }
                  colors={c}
                  minWidth={130}
                  placeholder="1.0"
                  error={fieldErrors["system1.urgencyThreshold"]}
                />
                <InputField
                  label="Timeout (ms)"
                  value={effectiveDraft.system1.timeoutMs}
                  onChangeText={(text) =>
                    editDraft((curr) => ({
                      ...curr,
                      system1: { ...curr.system1, timeoutMs: text },
                    }))
                  }
                  colors={c}
                  minWidth={130}
                  placeholder="10000"
                  error={fieldErrors["system1.timeoutMs"]}
                />
              </View>

              {/* Test Decision Endpoint */}
              <View style={{ gap: 8 }}>
                <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 10 }}>
                  <ActionButton
                    label={testMutation.isPending ? "Testing endpoint…" : "Test Decision Endpoint"}
                    icon="Activity"
                    colors={c}
                    disabled={testMutation.isPending || saveMutation.isPending}
                    onPress={() => {
                      setTestError("");
                      testMutation.mutate();
                    }}
                  />
                  {testNeedsGrant && !unlocked && (
                    <Text style={{ color: c.statusWarning, fontSize: 11 }}>
                      Unlock above to test an unsaved endpoint or API key.
                    </Text>
                  )}
                </View>

                {testError ? (
                  <View
                    style={{
                      padding: 10,
                      borderRadius: 8,
                      borderWidth: 1,
                      borderColor: c.statusDanger,
                      backgroundColor: c.surface0,
                      gap: 4,
                    }}
                  >
                    <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                      <StatusBadge label="FAIL" tone="danger" colors={c} />
                      <Text
                        accessibilityRole="alert"
                        style={{ color: c.statusDanger, fontSize: 12, flex: 1 }}
                      >
                        {testError}
                      </Text>
                    </View>
                  </View>
                ) : null}

                {testResult && (
                  <View
                    style={{
                      padding: 10,
                      borderRadius: 8,
                      borderWidth: 1,
                      borderColor: testResult.ok ? c.statusSuccess : c.statusDanger,
                      backgroundColor: c.surface0,
                      gap: 6,
                    }}
                  >
                    <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
                      <StatusBadge
                        label={testResult.ok ? "PASS" : "FAIL"}
                        tone={testResult.ok ? "ok" : "danger"}
                        colors={c}
                      />
                      <Text style={{ color: c.foreground, fontSize: 12, fontWeight: "500" }}>
                        HTTP {testResult.status ?? "—"} · {testResult.latencyMs} ms · Sample p ={" "}
                        {formatTestProbability(testResult.probability)}
                      </Text>
                    </View>
                    <Text style={muted}>
                      Adapter: {testResult.adapter} · Model: {testResult.model || "—"}
                    </Text>
                    {testResult.error && (
                      <Text accessibilityRole="alert" style={{ color: c.statusDanger, fontSize: 12 }}>
                        {testResult.error}
                      </Text>
                    )}
                  </View>
                )}
              </View>
            </View>

            {/* Section 2: System 2 (Strong Reasoning Verifier — Opus / Neon) */}
            <View style={sectionCard}>
              <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                <Icon name="ShieldCheck" size={16} color={c.accent} />
                <Text style={{ color: c.foreground, fontSize: 14, fontWeight: "600" }}>
                  2. System 2 — Strong Reasoning Verifier (Opus / Neon)
                </Text>
              </View>
              <Text style={muted}>
                Runs only on System 1 flagged candidates to inspect primary diffs/logs, dismiss false
                positives, and enforce evidence-bound FAIL verdicts.
              </Text>

              <View style={{ gap: 6 }}>
                <Text style={{ color: c.foregroundMuted, fontSize: 12, fontWeight: "500" }}>
                  Verifier Mode
                </Text>
                <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
                  {SYSTEM2_MODES.map((opt) => (
                    <SelectChip
                      key={opt.value}
                      label={opt.label}
                      selected={effectiveDraft.system2.mode === opt.value}
                      colors={c}
                      onPress={() =>
                        editDraft((curr) => ({
                          ...curr,
                          system2: { ...curr.system2, mode: opt.value },
                        }))
                      }
                    />
                  ))}
                </View>
                {activeSystem2Mode && <Text style={muted}>{activeSystem2Mode.description}</Text>}
              </View>

              <View style={{ gap: 8 }}>
                <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
                  <Text style={{ color: c.foregroundMuted, fontSize: 12, fontWeight: "500", flex: 1 }}>
                    Strong Model Selection
                  </Text>
                  <ActionButton
                    label={refreshCatalog.isPending ? "Refreshing…" : "Refresh catalog"}
                    icon="RefreshCw"
                    colors={c}
                    disabled={refreshCatalog.isPending}
                    onPress={() => refreshCatalog.mutate()}
                  />
                  {onOpenRouting && (
                    <ActionButton
                      label="Model routing"
                      icon="SlidersHorizontal"
                      colors={c}
                      onPress={onOpenRouting}
                    />
                  )}
                </View>

                <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
                  <SelectChip
                    label="Auto: Strong Tier — Opus / Neon"
                    selected={effectiveDraft.system2.autoStrongTier}
                    colors={c}
                    onPress={() =>
                      editDraft((curr) => ({
                        ...curr,
                        system2: { ...curr.system2, autoStrongTier: true },
                      }))
                    }
                  />
                  <SelectChip
                    label="Pin specific strong model"
                    selected={!effectiveDraft.system2.autoStrongTier}
                    colors={c}
                    onPress={() =>
                      editDraft((curr) => {
                        if (!curr.system2.autoStrongTier) return curr;
                        const seed =
                          curr.system2.provider && curr.system2.model
                            ? { provider: curr.system2.provider, model: curr.system2.model }
                            : defaultPinnedStrongModel(routingQuery.data?.harnesses, strongPreview);
                        return {
                          ...curr,
                          system2: {
                            ...curr.system2,
                            autoStrongTier: false,
                            provider: seed.provider,
                            model: seed.model,
                          },
                        };
                      })
                    }
                  />
                </View>

                {effectiveDraft.system2.autoStrongTier ? (
                  <View
                    style={{
                      padding: 10,
                      borderRadius: 8,
                      borderWidth: 1,
                      borderColor: c.border,
                      backgroundColor: c.surface0,
                      gap: 4,
                    }}
                  >
                    <Text style={{ color: c.foreground, fontSize: 12, fontWeight: "500" }}>
                      {strongPreview
                        ? `Resolved strong tier: ${strongPreview.summary}`
                        : "Resolves from observer-verify -> review-architecture -> orchestrate strong tier."}
                    </Text>
                    <Text style={muted}>
                      Prefers live Opus / Neon / Carbon / Fable / Astra strong reasoning models; never
                      downgrades to fast/weak models.
                    </Text>
                  </View>
                ) : (
                  <View
                    style={{
                      padding: 10,
                      borderRadius: 8,
                      borderWidth: 1,
                      borderColor: c.border,
                      backgroundColor: c.surface0,
                      gap: 10,
                    }}
                  >
                    <View style={{ gap: 6 }}>
                      <Text style={{ color: c.foregroundMuted, fontSize: 12, fontWeight: "500" }}>
                        Provider / Harness
                      </Text>
                      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                        {OBSERVER_HARNESSES.map((harness) => {
                          const part = partitionStrongCatalogModels(routingQuery.data?.harnesses, harness);
                          const selected = effectiveDraft.system2.provider === harness;
                          return (
                            <SelectChip
                              key={harness}
                              label={
                                part.installed
                                  ? `${harness}${part.strong.length ? ` (${part.strong.length} strong)` : ""}`
                                  : `${harness} (off)`
                              }
                              selected={selected}
                              tone={part.installed ? undefined : "muted"}
                              colors={c}
                              onPress={() => {
                                setShowOtherModels(false);
                                editDraft((curr) => {
                                  const nextModel =
                                    curr.system2.provider === harness
                                      ? curr.system2.model
                                      : (part.strong[0]?.model.id ??
                                        part.other.find((entry) => !entry.isWeak)?.model.id ??
                                        "");
                                  return {
                                    ...curr,
                                    system2: {
                                      ...curr.system2,
                                      autoStrongTier: false,
                                      provider: harness,
                                      model: nextModel,
                                    },
                                  };
                                });
                              }}
                            />
                          );
                        })}
                      </View>
                      {fieldErrors["system2.provider"] && (
                        <Text accessibilityRole="alert" style={{ color: c.statusDanger, fontSize: 11 }}>
                          {fieldErrors["system2.provider"]}
                        </Text>
                      )}
                    </View>

                    <InputField
                      label="Pinned Model ID"
                      value={effectiveDraft.system2.model}
                      onChangeText={(text) =>
                        editDraft((curr) => ({
                          ...curr,
                          system2: { ...curr.system2, autoStrongTier: false, model: text },
                        }))
                      }
                      colors={c}
                      placeholder="e.g. claude-opus-5-5 or gemini-4-neon-high"
                      hint={
                        effectiveDraft.system2.provider === "agy"
                          ? "AGY runs Gemini only (effort is encoded in the model ID, e.g. -high / -xhigh)."
                          : "Pick a strong model from the live catalog below or type a custom ID."
                      }
                      error={fieldErrors["system2.model"]}
                    />

                    {catalogPartition.strong.length > 0 && (
                      <View style={{ gap: 6 }}>
                        <Text style={{ color: c.statusSuccess, fontSize: 11, fontWeight: "600" }}>
                          Strong reasoning models ({catalogPartition.strong.length})
                        </Text>
                        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                          {catalogPartition.strong.map(({ model }) => (
                            <SelectChip
                              key={model.id}
                              label={`★ ${model.id}`}
                              selected={effectiveDraft.system2.model === model.id}
                              tone="ok"
                              colors={c}
                              onPress={() =>
                                editDraft((curr) => ({
                                  ...curr,
                                  system2: {
                                    ...curr.system2,
                                    autoStrongTier: false,
                                    provider: selectedHarness ?? curr.system2.provider,
                                    model: model.id,
                                  },
                                }))
                              }
                            />
                          ))}
                        </View>
                      </View>
                    )}

                    {catalogPartition.other.length > 0 && (
                      <View style={{ gap: 6 }}>
                        <View style={{ flexDirection: "row" }}>
                          <SelectChip
                            label={
                              showOtherModels
                                ? "Hide other catalog models"
                                : `Show ${catalogPartition.other.length} other catalog model(s)`
                            }
                            tone="muted"
                            colors={c}
                            onPress={() => setShowOtherModels((v) => !v)}
                          />
                        </View>
                        {showOtherModels && (
                          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                            {catalogPartition.other.map(({ model, isWeak }) => (
                              <SelectChip
                                key={model.id}
                                label={isWeak ? `${model.id} (fast · ineligible)` : model.id}
                                selected={effectiveDraft.system2.model === model.id}
                                tone={isWeak ? "muted" : undefined}
                                disabled={isWeak}
                                colors={c}
                                onPress={() =>
                                  editDraft((curr) => ({
                                    ...curr,
                                    system2: {
                                      ...curr.system2,
                                      autoStrongTier: false,
                                      provider: selectedHarness ?? curr.system2.provider,
                                      model: model.id,
                                    },
                                  }))
                                }
                              />
                            ))}
                          </View>
                        )}
                      </View>
                    )}

                    {routingQuery.error && (
                      <Text style={{ color: c.statusWarning, fontSize: 11 }}>
                        Live catalog unavailable ({String(routingQuery.error)}). You can still enter a model
                        ID manually.
                      </Text>
                    )}
                  </View>
                )}
              </View>

              <View style={{ gap: 6 }}>
                <Text style={{ color: c.foregroundMuted, fontSize: 12, fontWeight: "500" }}>
                  Reasoning Effort Floor
                </Text>
                <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
                  {EFFORT_OPTIONS.map((opt) => (
                    <SelectChip
                      key={opt.value}
                      label={opt.label}
                      selected={effectiveDraft.system2.effort === opt.value}
                      colors={c}
                      onPress={() =>
                        editDraft((curr) => ({
                          ...curr,
                          system2: { ...curr.system2, effort: opt.value },
                        }))
                      }
                    />
                  ))}
                </View>
                <Text style={muted}>
                  System 2 never drops below high reasoning effort; AGY effort is selected via the model ID.
                </Text>
              </View>

              <View
                style={{
                  gap: 6,
                  padding: 10,
                  borderRadius: 8,
                  borderWidth: 1,
                  borderColor: c.border,
                  backgroundColor: c.surface0,
                }}
              >
                <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
                  <View
                    style={{ flexDirection: "row", alignItems: "center", gap: 6, flex: 1, minWidth: 180 }}
                  >
                    <Icon name="Lock" size={14} color={c.statusSuccess} />
                    <Text style={{ color: c.foreground, fontSize: 12, fontWeight: "600" }}>
                      Escalation Policy (Signal-Only Invariant)
                    </Text>
                  </View>
                  <StatusBadge
                    label="Signal-Only Escalation (Card + Conditional Hard Gate)"
                    tone="ok"
                    colors={c}
                  />
                </View>
                <Text style={muted}>
                  Locked to card-only (Demon Invariant #2 · signal_only_escalation): Radar/Observer never
                  injects turns or prompts into workers, Leads, or Director. Confirmed FAILs emit 0-token
                  alliance-alert cards, write flat JSONL alerts, and gate accept on critical rules.
                </Text>
                {fieldErrors["system2.escalationAction"] && (
                  <Text accessibilityRole="alert" style={{ color: c.statusDanger, fontSize: 11 }}>
                    {fieldErrors["system2.escalationAction"]}
                  </Text>
                )}
              </View>
            </View>

            {/* Section 3: Full-Project Sweep (srcwalk Dependency Chunker) */}
            <View style={sectionCard}>
              <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
                <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flex: 1, minWidth: 200 }}>
                  <Icon name="Radar" size={16} color={c.accent} />
                  <Text style={{ color: c.foreground, fontSize: 14, fontWeight: "600" }}>
                    3. Full-Project Sweep (srcwalk Dependency Chunker)
                  </Text>
                </View>
                <StatusBadge
                  label={
                    data.srcwalkDetected.available
                      ? `srcwalk: ${data.srcwalkDetected.path ?? "detected"}`
                      : "Fallback: built-in import graph"
                  }
                  tone={data.srcwalkDetected.available ? "ok" : "muted"}
                  colors={c}
                />
              </View>
              <Text style={muted}>
                Clusters related repository files by dependency graph for `alliance-work observer scan` and
                enforces strict quota caps.
              </Text>

              <InputField
                label="srcwalk binary path"
                value={effectiveDraft.sweep.srcwalkPath}
                onChangeText={(text) =>
                  editDraft((curr) => ({ ...curr, sweep: { ...curr.sweep, srcwalkPath: text } }))
                }
                colors={c}
                minWidth={240}
                placeholder="Auto-detect on PATH (fallback: built-in import graph)"
                hint="Leave blank to auto-detect srcwalk on PATH and fall back to the built-in TS/JS/Go/Python import graph."
                error={fieldErrors["sweep.srcwalkPath"]}
              />

              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 10 }}>
                <InputField
                  label="Max chunks / sweep (1..200)"
                  value={effectiveDraft.sweep.maxChunksPerSweep}
                  onChangeText={(text) =>
                    editDraft((curr) => ({ ...curr, sweep: { ...curr.sweep, maxChunksPerSweep: text } }))
                  }
                  colors={c}
                  minWidth={140}
                  placeholder="25"
                  error={fieldErrors["sweep.maxChunksPerSweep"]}
                />
                <InputField
                  label="Max files / chunk (1..50)"
                  value={effectiveDraft.sweep.maxFilesPerChunk}
                  onChangeText={(text) =>
                    editDraft((curr) => ({ ...curr, sweep: { ...curr.sweep, maxFilesPerChunk: text } }))
                  }
                  colors={c}
                  minWidth={140}
                  placeholder="8"
                  error={fieldErrors["sweep.maxFilesPerChunk"]}
                />
                <InputField
                  label="Max chunk bytes (4096..262144)"
                  value={effectiveDraft.sweep.maxChunkBytes}
                  onChangeText={(text) =>
                    editDraft((curr) => ({ ...curr, sweep: { ...curr.sweep, maxChunkBytes: text } }))
                  }
                  colors={c}
                  minWidth={160}
                  placeholder="49152"
                  error={fieldErrors["sweep.maxChunkBytes"]}
                />
              </View>

              <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 10 }}>
                <TogglePill
                  label="Idle only"
                  value={effectiveDraft.sweep.idleOnly}
                  colors={c}
                  onToggle={() =>
                    editDraft((curr) => ({
                      ...curr,
                      sweep: { ...curr.sweep, idleOnly: !curr.sweep.idleOnly },
                    }))
                  }
                />
                <Text style={{ ...muted, flex: 1, minWidth: 200 }}>
                  Pause full-project sweeps while live dev agents are running.
                </Text>
              </View>
            </View>

            {/* Non-blocking warnings */}
            {warnings.length > 0 && (
              <View
                style={{
                  padding: 12,
                  borderRadius: 10,
                  borderWidth: 1,
                  borderColor: c.statusWarning,
                  backgroundColor: c.surface1,
                  gap: 4,
                }}
              >
                <Text style={{ color: c.statusWarning, fontSize: 12, fontWeight: "600" }}>
                  Configuration notices
                </Text>
                {warnings.map((warning) => (
                  <Text key={warning} style={{ color: c.statusWarning, fontSize: 11 }}>
                    • {warning}
                  </Text>
                ))}
              </View>
            )}

            {/* Save / Reset Controls */}
            <View
              style={{
                padding: 12,
                borderRadius: 10,
                borderWidth: 1,
                borderColor: dirty ? c.accent : c.border,
                backgroundColor: c.surface1,
                gap: 8,
              }}
            >
              <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 10 }}>
                <ActionButton
                  label={saveMutation.isPending ? "Saving…" : "Save Observer config"}
                  icon="Check"
                  primary
                  colors={c}
                  disabled={!unlocked || !dirty || errorCount > 0 || stale || busy}
                  onPress={() => saveMutation.mutate()}
                />
                <ActionButton
                  label="Discard edits"
                  colors={c}
                  disabled={!dirty || busy}
                  onPress={() => {
                    setDraft(null);
                    setError("");
                    setNotice("");
                  }}
                />
                <ActionButton
                  label="Reset to defaults"
                  icon="RotateCcw"
                  colors={c}
                  disabled={busy}
                  onPress={() => {
                    const defaults = createDefaultObserverDraft(data);
                    setError("");
                    setTestResult(null);
                    setTestError("");
                    if (!isObserverDraftDirty(defaults, data)) {
                      setDraft(null);
                      setNotice("Already using shipped defaults.");
                    } else {
                      setNotice(
                        "Loaded shipped defaults into draft (saved API key preserved). Save to apply.",
                      );
                      setDraft(defaults);
                    }
                  }}
                />
              </View>
              {errorCount > 0 ? (
                <Text accessibilityRole="alert" style={{ color: c.statusDanger, fontSize: 11 }}>
                  Fix {errorCount} validation error(s) above before saving.
                </Text>
              ) : stale ? (
                <Text style={{ color: c.statusWarning, fontSize: 11 }}>
                  Reload latest configuration above before saving.
                </Text>
              ) : !unlocked && dirty ? (
                <Text style={muted}>Unlock with your Human passphrase above to save changes.</Text>
              ) : dirty ? (
                <Text style={{ color: c.accent, fontSize: 11 }}>Unsaved changes ready to save.</Text>
              ) : (
                <Text style={muted}>All Observer settings match the saved host configuration.</Text>
              )}
            </View>
          </>
        )}
      </ScrollView>
    </View>
  );
}
