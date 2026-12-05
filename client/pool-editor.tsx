import { useState } from "react";
import { Text, View } from "react-native";
import {
  type Account,
  AGENT_ROLES,
  type Binding,
  type BindingScope,
  type Harness,
  type Pool,
} from "../shared/account-pools";
import {
  cleanPatterns,
  coverage,
  moveItem,
  newPool,
  removePool,
  replacePool,
  sameScope,
  setBinding,
  toggleItem,
} from "../shared/account-pools-edit";
import { bindingName } from "../shared/account-select";
import { Btn, Chip, type Colors, Field } from "./account-ui";

type Room = { id: string; title: string };

const PATTERN_HINT: Record<Harness, string> = {
  claude: "claude-opus-5*",
  codex: "gpt-6*",
};
const stripEffort = (model: string) => model.replace(/-(low|medium|high|xhigh|max|ultra)$/, "");

/** Pools of one harness: model patterns -> ordered accounts, overflow per pool (off unless chosen). */
export function PoolEditor({
  harness,
  pools,
  allPools,
  accounts,
  catalog,
  editable,
  colors: c,
  onChange,
}: {
  harness: Harness;
  pools: Pool[];
  allPools: Pool[];
  accounts: Account[];
  /** Live model ids of this harness on this host; empty when the host did not answer. */
  catalog: string[];
  editable: boolean;
  colors: Colors;
  onChange: (pools: Pool[]) => void;
}) {
  const [pattern, setPattern] = useState<Record<string, string>>({});
  const text = { color: c.foreground, fontSize: 13 };
  const muted = { color: c.foregroundMuted, fontSize: 12, lineHeight: 18 };
  const families = [...new Set(catalog.map(stripEffort))];
  // The catch-all `*` gives way once a specific pattern is added.
  const addPattern = (pool: Pool, edit: (change: (p: Pool) => Pool) => void) => {
    const typed = (pattern[pool.id] ?? "").trim();
    if (!typed) return;
    edit((p) => ({
      ...p,
      models: cleanPatterns([...p.models.filter((m) => m !== "*" || typed === "*"), typed]),
    }));
    setPattern({ ...pattern, [pool.id]: "" });
  };
  return (
    <View style={{ gap: 10 }}>
      {pools.length === 0 && (
        <Text style={muted}>No pool: sessions use this host's single {harness} login.</Text>
      )}
      {pools.map((pool) => {
        const others = pools.filter((p) => p.id !== pool.id);
        const cov = coverage(allPools, harness, pool, catalog);
        const edit = (change: (p: Pool) => Pool) => onChange(replacePool(allPools, harness, pool.id, change));
        return (
          <View
            key={pool.id}
            style={{ gap: 8, padding: 12, borderWidth: 1, borderColor: c.border, borderRadius: 8 }}
          >
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8, alignItems: "flex-end" }}>
              <Field
                label={`Pool name (${pool.id})`}
                value={pool.label}
                disabled={!editable}
                colors={c}
                onChange={(label) => edit((p) => ({ ...p, label }))}
              />
              {editable && (
                <Btn
                  label="Delete pool"
                  danger
                  colors={c}
                  onPress={() => onChange(removePool(allPools, harness, pool.id))}
                />
              )}
            </View>
            <Text style={muted}>
              Models (patterns, * is a wildcard; the most specific pattern wins; the effort suffix is ignored)
            </Text>
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
              {pool.models.map((model) => (
                <Chip
                  key={model}
                  label={editable ? `${model}  ✕` : model}
                  on
                  colors={c}
                  disabled={!editable}
                  onPress={() =>
                    edit((p) => ({ ...p, models: cleanPatterns(p.models.filter((m) => m !== model)) }))
                  }
                />
              ))}
            </View>
            {editable && (
              <View style={{ gap: 6 }}>
                <View style={{ flexDirection: "row", gap: 8, alignItems: "flex-end" }}>
                  <Field
                    label="Add a model pattern"
                    value={pattern[pool.id] ?? ""}
                    colors={c}
                    placeholder={PATTERN_HINT[harness]}
                    onChange={(value) => setPattern({ ...pattern, [pool.id]: value })}
                    onSubmit={() => addPattern(pool, edit)}
                  />
                  <Btn
                    label="Add"
                    colors={c}
                    disabled={!(pattern[pool.id] ?? "").trim()}
                    onPress={() => addPattern(pool, edit)}
                  />
                </View>
                {families.length > 0 && (
                  <View style={{ gap: 4 }}>
                    <Text style={muted}>Models this host offers (tap to add a pattern):</Text>
                    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                      {families.map((family) => (
                        <Chip
                          key={family}
                          label={family}
                          on={pool.models.includes(`${family}*`)}
                          colors={c}
                          onPress={() =>
                            edit((p) => ({
                              ...p,
                              models: cleanPatterns(
                                p.models.includes(`${family}*`)
                                  ? p.models.filter((m) => m !== `${family}*`)
                                  : [...p.models.filter((m) => m !== "*"), `${family}*`],
                              ),
                            }))
                          }
                        />
                      ))}
                    </View>
                  </View>
                )}
              </View>
            )}
            {catalog.length > 0 && (
              <Text style={muted}>
                Serves {cov.served.length} of {catalog.length} models on this host
                {cov.unserved.length ? ` · ${cov.unserved.length} model(s) match no pool` : ""}.
              </Text>
            )}
            <Text style={muted}>Accounts, in the order they are tried when quota is equal</Text>
            <View style={{ gap: 6 }}>
              {pool.accounts.map((id, index) => (
                <View key={id} style={{ flexDirection: "row", gap: 8, alignItems: "center" }}>
                  <Text style={{ ...text, flex: 1 }}>
                    {index + 1}. {accounts.find((a) => a.id === id)?.label ?? id}
                  </Text>
                  {editable && (
                    <>
                      <Btn
                        label="Up"
                        colors={c}
                        disabled={index === 0}
                        onPress={() => edit((p) => ({ ...p, accounts: moveItem(p.accounts, index, -1) }))}
                      />
                      <Btn
                        label="Down"
                        colors={c}
                        disabled={index === pool.accounts.length - 1}
                        onPress={() => edit((p) => ({ ...p, accounts: moveItem(p.accounts, index, 1) }))}
                      />
                      <Btn
                        label="Remove"
                        colors={c}
                        onPress={() => edit((p) => ({ ...p, accounts: p.accounts.filter((a) => a !== id) }))}
                      />
                    </>
                  )}
                </View>
              ))}
              {editable && (
                <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                  {accounts
                    .filter((a) => a.id !== "legacy" && !pool.accounts.includes(a.id))
                    .map((a) => (
                      <Chip
                        key={a.id}
                        label={`+ ${a.label}`}
                        on={false}
                        colors={c}
                        onPress={() => edit((p) => ({ ...p, accounts: [...p.accounts, a.id] }))}
                      />
                    ))}
                </View>
              )}
            </View>
            <Text style={muted}>
              When every account of this pool is spent:{" "}
              {pool.overflowTo.length
                ? `use ${pool.overflowTo.join(" → ")} (overflow ON: another account's quota is spent)`
                : "refuse and name the earliest reset (default)"}
            </Text>
            {others.length > 0 && (
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                {others.map((other) => (
                  <Chip
                    key={other.id}
                    label={`Overflow to ${other.label || other.id}`}
                    on={pool.overflowTo.includes(other.id)}
                    colors={c}
                    disabled={!editable}
                    onPress={() => edit((p) => ({ ...p, overflowTo: toggleItem(p.overflowTo, other.id) }))}
                  />
                ))}
              </View>
            )}
          </View>
        );
      })}
      {editable && (
        <Btn
          label="Add pool"
          colors={c}
          onPress={() => onChange([...allPools, newPool(harness, allPools)])}
        />
      )}
    </View>
  );
}

const ROLE_SCOPES: BindingScope[] = AGENT_ROLES.filter((role) => role !== "hq").map((role) => ({
  kind: "role",
  role,
}));

export const scopeLabel = (scope: BindingScope, rooms: Room[]) =>
  scope.kind === "room"
    ? `Room: ${rooms.find((r) => r.id === scope.id)?.title ?? scope.id}`
    : scope.kind === "role"
      ? scope.role === "hq"
        ? "Role: hq (legacy director)"
        : `Role: ${scope.role}`
      : "Host default";

/**
 * Bindings of one harness: a room, a role or the host is tied to a list of accounts. When those are spent
 * the open is refused, unless spill is switched on for that binding (off by default).
 */
export function BindingEditor({
  harness,
  bindings,
  allBindings,
  accounts,
  rooms,
  focusRoomId,
  editable,
  colors: c,
  onChange,
}: {
  harness: Harness;
  bindings: Binding[];
  allBindings: Binding[];
  accounts: Account[];
  rooms: Room[];
  focusRoomId?: string;
  editable: boolean;
  colors: Colors;
  onChange: (bindings: Binding[]) => void;
}) {
  const [adding, setAdding] = useState<BindingScope | null>(
    focusRoomId ? { kind: "room", id: focusRoomId } : null,
  );
  const muted = { color: c.foregroundMuted, fontSize: 12, lineHeight: 18 };
  const text = { color: c.foreground, fontSize: 13 };
  const usable = accounts;
  const everyScope: BindingScope[] = [
    { kind: "host" },
    ...ROLE_SCOPES,
    ...rooms.map((room): BindingScope => ({ kind: "room", id: room.id })),
  ];
  const free = everyScope.filter(
    (scope) => !bindings.some((b) => b.accounts.length && sameScope(b.scope, scope)),
  );
  return (
    <View style={{ gap: 10 }}>
      <Text style={muted}>
        A binding wins over the model pool. When its accounts are spent the open is refused with the reset
        time, unless spill is switched on for that binding.
      </Text>
      {bindings.filter((b) => b.accounts.length).length === 0 && <Text style={muted}>No bindings.</Text>}
      {bindings
        .filter((b) => b.accounts.length)
        .map((binding) => (
          <View
            key={bindingName(binding.scope)}
            style={{ gap: 8, padding: 12, borderWidth: 1, borderColor: c.border, borderRadius: 8 }}
          >
            <Text style={text}>
              {scopeLabel(binding.scope, rooms)}
              {binding.origin === "legacy-pin" ? "  · from an earlier pin" : ""}
            </Text>
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
              {usable.map((a) => (
                <Chip
                  key={a.id}
                  label={a.label}
                  on={binding.accounts.includes(a.id)}
                  colors={c}
                  disabled={!editable}
                  onPress={() =>
                    onChange(
                      setBinding(allBindings, harness, binding.scope, toggleItem(binding.accounts, a.id)),
                    )
                  }
                />
              ))}
            </View>
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8, alignItems: "center" }}>
              <Chip
                label={binding.spill ? "Spill ON" : "Spill off"}
                on={binding.spill}
                colors={c}
                disabled={!editable}
                onPress={() =>
                  onChange(setBinding(allBindings, harness, binding.scope, binding.accounts, !binding.spill))
                }
              />
              <Text style={{ ...muted, flex: 1 }}>
                {binding.spill
                  ? "When these are spent, this scope may use the model pool (other accounts)."
                  : "When these are spent: refuse with the earliest reset."}
              </Text>
              {editable && (
                <Btn
                  label="Remove binding"
                  danger
                  colors={c}
                  onPress={() => onChange(setBinding(allBindings, harness, binding.scope, []))}
                />
              )}
            </View>
          </View>
        ))}
      {editable && (
        <View style={{ gap: 6 }}>
          <Text style={muted}>Add a binding for</Text>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
            {free.map((scope) => (
              <Chip
                key={bindingName(scope)}
                label={scopeLabel(scope, rooms)}
                on={Boolean(adding && sameScope(adding, scope))}
                colors={c}
                onPress={() => setAdding(adding && sameScope(adding, scope) ? null : scope)}
              />
            ))}
          </View>
          {adding && (
            <View style={{ gap: 6 }}>
              <Text style={muted}>Pick the accounts for {scopeLabel(adding, rooms)} (spill starts off)</Text>
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                {usable.map((a) => (
                  <Btn
                    key={a.id}
                    label={`Bind to ${a.label}`}
                    colors={c}
                    onPress={() => {
                      onChange(setBinding(allBindings, harness, adding, [a.id]));
                      setAdding(null);
                    }}
                  />
                ))}
              </View>
              <Text style={muted}>Add more accounts to it afterwards.</Text>
            </View>
          )}
        </View>
      )}
    </View>
  );
}
