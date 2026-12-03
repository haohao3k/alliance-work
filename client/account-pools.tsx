import { type PluginSurfaceProps, usePaseo, useRpc } from "@getpaseo/plugin/client";
import { Modal, ScrollView } from "@getpaseo/plugin/client/react-native";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { Text, View } from "react-native";
import {
  gateLock,
  gateStatus,
  gateUnlock,
  type LoginStatus,
  loginStart,
} from "../shared/account-gate-contracts";
import {
  accountsRemove,
  accountsRename,
  poolsRead,
  poolsUsage,
  poolsWrite,
} from "../shared/account-pool-contracts";
import { type Account, type Binding, HARNESSES, type Harness, type Pool } from "../shared/account-pools";
import { accountRule, bindingsHolding, usageLines, withoutOrigin } from "../shared/account-pools-edit";
import { claudeAccountsRead, claudeAccountsSwitchNow } from "../shared/claude-account-contracts";
import { LoginPanel } from "./account-login-panel";
import { Btn, type Colors, Field, when } from "./account-ui";
import { BindingEditor, PoolEditor, scopeLabel } from "./pool-editor";

type Room = { id: string; title: string; cwd: string };
const HARNESS_TITLE: Record<Harness, string> = {
  claude: "Claude",
  codex: "Codex (ChatGPT)",
};
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/**
 * One Settings place for accounts, pools and bindings on THIS host: the Paseo host picked in the
 * host switcher serves it, so its logins, quota and files are the ones shown. Changing anything needs the
 * Human's account-admin passphrase (a grant that lives only in this page's memory).
 */
export function AccountPools({
  host,
  theme,
  rooms,
  focusRoomId,
  onClose,
}: Pick<PluginSurfaceProps, "host" | "theme"> & {
  rooms: Room[];
  focusRoomId?: string;
  onClose: () => void;
}) {
  const c = theme.colors;
  const queries = useQueryClient();
  const read = useRpc(poolsRead);
  const readUsage = useRpc(poolsUsage);
  const write = useRpc(poolsWrite);
  const remove = useRpc(accountsRemove);
  const rename = useRpc(accountsRename);
  const gate = useRpc(gateStatus);
  const unlock = useRpc(gateUnlock);
  const lock = useRpc(gateLock);
  const startLogin = useRpc(loginStart);
  const text = { color: c.foreground, fontSize: 13, lineHeight: 19 };
  const muted = { color: c.foregroundMuted, fontSize: 12, lineHeight: 18 };

  const gateQuery = useQuery({
    queryKey: ["alliance-gate", host.id],
    queryFn: () => gate({}),
    refetchInterval: 10000,
    retry: false,
  });
  const state = useQuery({
    queryKey: ["alliance-pools", host.id],
    queryFn: () => read({}),
    refetchInterval: 8000,
    retry: false,
  });
  const usage = useQuery({
    queryKey: ["alliance-pools-usage", host.id],
    queryFn: () => readUsage({}),
    refetchInterval: 60000,
    retry: false,
  });
  const [grant, setGrant] = useState<{ grant: string; expiresAt: number } | null>(null);
  const [passphrase, setPassphrase] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [draft, setDraft] = useState<{ revision: string; pools: Pool[]; bindings: Binding[] } | null>(null);
  const [login, setLogin] = useState<LoginStatus | null>(null);
  const [adding, setAdding] = useState<{ harness: Harness; id: string; label: string } | null>(null);
  const [renaming, setRenaming] = useState<{ key: string; label: string } | null>(null);
  const [confirmRemove, setConfirmRemove] = useState<string | null>(null);
  const [active, setActive] = useState<Harness>("claude");

  // The grant is renewed by use on the host (10 idle minutes); drop it here when it can no longer be valid.
  useEffect(() => {
    if (!grant) return;
    const timer = setInterval(() => {
      if (Date.now() > grant.expiresAt + 30 * 60_000) setGrant(null);
    }, 30_000);
    return () => clearInterval(timer);
  }, [grant]);

  const data = state.data;
  const pools = draft?.pools ?? data?.pools ?? [];
  const bindings = draft?.bindings ?? data?.bindings ?? [];
  const dirty = Boolean(
    draft && data && (!same(draft.pools, data.pools) || !same(draft.bindings, data.bindings)),
  );
  const stale = Boolean(draft && data && draft.revision !== data.revision);
  const unlocked = Boolean(grant);
  const config = { accounts: data?.accounts ?? [], pools, bindings };

  const act = async (work: (grantValue: string) => Promise<unknown>) => {
    if (!grant) return setError("Unlock account administration first.");
    setBusy(true);
    setError("");
    try {
      await work(grant.grant);
      setGrant({ ...grant, expiresAt: Date.now() + 10 * 60_000 });
    } catch (e) {
      const message = e instanceof Error ? e.message : "Request failed";
      if (/Human-only/.test(message)) setGrant(null);
      setError(message);
    } finally {
      setBusy(false);
    }
  };
  const refresh = async () => {
    await Promise.all([state.refetch(), usage.refetch(), gateQuery.refetch()]);
  };
  const edit = (next: { pools?: Pool[]; bindings?: Binding[] }) =>
    data &&
    setDraft({
      revision: draft?.revision ?? data.revision,
      pools: next.pools ?? pools,
      bindings: next.bindings ?? bindings,
    });

  const cards = useMemo(
    () => new Map((usage.data ?? []).map((card) => [`${card.harness}:${card.account}`, card])),
    [usage.data],
  );
  const catalogs: Record<Harness, string[]> = {
    claude: useCatalog(host.id, "claude", rooms[0]?.cwd),
    codex: useCatalog(host.id, "codex", rooms[0]?.cwd),
  };

  const save = () =>
    act(async (token) => {
      if (!draft || !data) return;
      const result = await write({
        revision: draft.revision,
        grant: token,
        ...(same(draft.pools, data.pools) ? {} : { pools: draft.pools }),
        ...(same(draft.bindings, data.bindings) ? {} : { bindings: draft.bindings.map(withoutOrigin) }),
      });
      queries.setQueryData(["alliance-pools", host.id], result);
      setDraft(null);
      await usage.refetch();
    });

  const begin = (harness: Harness, id: string, label?: string) =>
    act(async (token) => {
      setLogin(await startLogin({ grant: token, harness, id, ...(label ? { label } : {}) }));
      setAdding(null);
    });

  const renderAccount = (account: Account) => {
    const card = cards.get(`${account.harness}:${account.id}`);
    const key = `${account.harness}:${account.id}`;
    const holders = bindingsHolding(bindings, account.harness, account.id, (scope) =>
      scopeLabel(scope, rooms),
    );
    return (
      <View key={key} style={{ gap: 6, padding: 12, borderWidth: 1, borderColor: c.border, borderRadius: 8 }}>
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8, alignItems: "center" }}>
          <Text style={{ ...text, flex: 1 }}>
            {account.label} <Text style={muted}>· {account.id}</Text>
            {account.plan ? <Text style={muted}> · {account.plan}</Text> : null}
          </Text>
          <Text style={{ color: account.loggedIn ? c.statusSuccess : c.statusWarning, fontSize: 12 }}>
            {account.loggedIn ? "Signed in" : "Not signed in"}
          </Text>
        </View>
        <Text style={muted}>
          Host: {host.label}
          {account.source.kind === "host-login" ? " · the host's existing single login" : ""}
        </Text>
        {card ? (
          usageLines(card, (value) => when(value)).map((line) => (
            <Text
              key={line.text}
              style={{
                ...muted,
                color:
                  line.level === "bad"
                    ? c.statusDanger
                    : line.level === "warn"
                      ? c.statusWarning
                      : c.foregroundMuted,
              }}
            >
              {line.text}
            </Text>
          ))
        ) : (
          <Text style={muted}>{usage.isFetching ? "Reading usage…" : "Usage unknown"}</Text>
        )}
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
          {account.id !== "legacy" && (
            <Btn
              label={account.loggedIn ? "Sign in again" : "Sign in"}
              colors={c}
              disabled={!unlocked || busy || login !== null}
              onPress={() => void begin(account.harness, account.id)}
            />
          )}
          <Btn
            label="Rename"
            colors={c}
            disabled={!unlocked || busy}
            onPress={() => setRenaming({ key, label: account.label })}
          />
          {account.id !== "legacy" && (
            <Btn
              label={confirmRemove === key ? "Confirm remove" : "Remove"}
              colors={c}
              danger
              disabled={!unlocked || busy || holders.length > 0}
              onPress={() => {
                if (confirmRemove !== key) return setConfirmRemove(key);
                setConfirmRemove(null);
                void act(async (token) => {
                  if (!data) return;
                  const next = await remove({
                    harness: account.harness,
                    id: account.id,
                    revision: data.revision,
                    grant: token,
                  });
                  queries.setQueryData(["alliance-pools", host.id], next);
                  setDraft(null);
                });
              }}
            />
          )}
        </View>
        {holders.length > 0 && (
          <Text style={{ ...muted, color: c.statusWarning }}>
            Bound by {holders.join(", ")}: change that binding before removing this account.
          </Text>
        )}
        {confirmRemove === key && (
          <Text style={{ ...muted, color: c.statusWarning }}>
            Removes it from {host.label}'s pools
            {account.harness === "claude" ? " and deletes its stored token" : ""}. Press again to confirm.
          </Text>
        )}
        {renaming?.key === key && (
          <View style={{ flexDirection: "row", gap: 8, alignItems: "flex-end" }}>
            <Field
              label="New label"
              value={renaming.label}
              colors={c}
              onChange={(label) => setRenaming({ key, label })}
            />
            <Btn
              label="Save label"
              colors={c}
              disabled={!renaming.label.trim() || busy}
              onPress={() =>
                void act(async (token) => {
                  if (!data) return;
                  const next = await rename({
                    harness: account.harness,
                    id: account.id,
                    label: renaming.label.trim(),
                    revision: data.revision,
                    grant: token,
                  });
                  queries.setQueryData(["alliance-pools", host.id], next);
                  setRenaming(null);
                })
              }
            />
          </View>
        )}
      </View>
    );
  };

  return (
    <Modal
      open
      title={`Accounts & pools · ${host.label}`}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <Modal.Content contentContainerStyle={{ padding: 16 }}>
        <ScrollView contentContainerStyle={{ gap: 16 }}>
          <Text style={muted}>
            Applies to {host.label} only: its daemon runs the sign-ins and holds the logins. Select another
            Paseo host to configure that host. Tokens never pass through this page.
          </Text>

          <GatePanel
            hostLabel={host.label}
            onRecheck={() => void gateQuery.refetch()}
            colors={c}
            status={gateQuery.data}
            error={
              gateQuery.error
                ? "Cannot reach the host's account service. Update the host plugin or retry."
                : ""
            }
            unlocked={unlocked}
            expiresAt={grant?.expiresAt}
            passphrase={passphrase}
            setPassphrase={setPassphrase}
            busy={busy}
            onSubmit={async () => {
              setBusy(true);
              setError("");
              try {
                const entered = passphrase;
                setPassphrase("");
                setGrant(await unlock({ passphrase: entered }));
                await gateQuery.refetch();
              } catch (e) {
                setError(e instanceof Error ? e.message : "Request failed");
                await gateQuery.refetch();
              } finally {
                setBusy(false);
              }
            }}
            onLock={async () => {
              const token = grant?.grant;
              setGrant(null);
              if (token) await lock({ grant: token }).catch(() => undefined);
            }}
          />

          {(error || state.error) && (
            <Text accessibilityRole="alert" style={{ color: c.statusDanger, fontSize: 13 }}>
              {error || "Unable to load accounts. Update the host plugin or retry."}
            </Text>
          )}
          {!data && !state.error && <Text style={text}>Loading…</Text>}

          {draft && (
            <View style={{ gap: 8, padding: 12, borderWidth: 1, borderColor: c.accent, borderRadius: 8 }}>
              <Text style={text}>{dirty ? "Unsaved changes to pools and bindings." : "No changes."}</Text>
              {stale && (
                <Text accessibilityRole="alert" style={{ color: c.statusWarning, fontSize: 12 }}>
                  Accounts changed on the host after you started editing. Reload to see them; saving would be
                  refused.
                </Text>
              )}
              <View style={{ flexDirection: "row", gap: 8 }}>
                <Btn
                  label="Save changes"
                  selected
                  colors={c}
                  disabled={!unlocked || busy || !dirty || stale}
                  onPress={() => void save()}
                />
                <Btn
                  label={stale ? "Reload (discard my edits)" : "Discard"}
                  colors={c}
                  onPress={() => {
                    setDraft(null);
                    void refresh();
                  }}
                />
              </View>
              {!unlocked && <Text style={muted}>Unlock above to save.</Text>}
            </View>
          )}

          {login && (
            <LoginPanel
              hostLabel={host.label}
              hostId={host.id}
              grant={grant?.grant ?? ""}
              initial={login}
              colors={c}
              onSettled={() => void refresh()}
              onClose={() => setLogin(null)}
              onGrantRefused={() => setGrant(null)}
            />
          )}

          {data && (
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
              {HARNESSES.map((harness) => (
                <Btn
                  key={harness}
                  label={HARNESS_TITLE[harness]}
                  selected={active === harness}
                  colors={c}
                  onPress={() => setActive(harness)}
                />
              ))}
            </View>
          )}
          {data &&
            HARNESSES.filter((harness) => harness === active).map((harness) => {
              const accounts = data.accounts.filter((a) => a.harness === harness);
              const mine = pools.filter((p) => p.harness === harness);
              return (
                <View key={harness} style={{ gap: 12 }}>
                  <Text style={{ color: c.foreground, fontSize: 17, fontWeight: "600" }}>
                    {HARNESS_TITLE[harness]}
                    {data.defaulted.includes(harness) ? (
                      <Text style={muted}> · pools are the defaults (not edited yet)</Text>
                    ) : null}
                  </Text>
                  <Text style={{ ...muted, marginBottom: -4 }}>Accounts</Text>
                  {accounts.length === 0 && <Text style={muted}>No account yet.</Text>}
                  {accounts.map(renderAccount)}
                  {adding?.harness === harness ? (
                    <View
                      style={{ gap: 8, padding: 12, borderWidth: 1, borderColor: c.border, borderRadius: 8 }}
                    >
                      <Text style={muted}>
                        The {HARNESS_TITLE[harness]} sign-in runs on {host.label}, in its own home for this
                        account.
                      </Text>
                      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
                        <Field
                          label="Account name (a-z, 0-9, -)"
                          value={adding.id}
                          colors={c}
                          onChange={(id) => setAdding({ ...adding, id: id.toLowerCase() })}
                        />
                        <Field
                          label="Label"
                          value={adding.label}
                          colors={c}
                          onChange={(label) => setAdding({ ...adding, label })}
                        />
                      </View>
                      <View style={{ flexDirection: "row", gap: 8 }}>
                        <Btn
                          label="Add and sign in"
                          selected
                          colors={c}
                          disabled={
                            !unlocked ||
                            busy ||
                            login !== null ||
                            !/^[a-z0-9][a-z0-9-]{0,15}$/.test(adding.id) ||
                            adding.id === "legacy" ||
                            accounts.some((a) => a.id === adding.id)
                          }
                          onPress={() => void begin(harness, adding.id, adding.label.trim() || undefined)}
                        />
                        <Btn label="Cancel" colors={c} onPress={() => setAdding(null)} />
                      </View>
                    </View>
                  ) : (
                    <View style={{ flexDirection: "row", gap: 8 }}>
                      <Btn
                        label={`Add ${harness} account`}
                        colors={c}
                        disabled={!unlocked || busy}
                        onPress={() => setAdding({ harness, id: "", label: "" })}
                      />
                    </View>
                  )}

                  <Text style={{ ...muted, marginBottom: -4 }}>Pools (by model)</Text>
                  <PoolEditor
                    harness={harness}
                    pools={mine}
                    allPools={pools}
                    accounts={accounts}
                    catalog={catalogs[harness]}
                    editable={unlocked}
                    colors={c}
                    onChange={(next) => edit({ pools: next })}
                  />
                  <Text style={{ ...muted, marginBottom: -4 }}>Bindings (rooms, roles, host)</Text>
                  <BindingEditor
                    harness={harness}
                    bindings={bindings.filter((b) => b.harness === harness)}
                    allBindings={bindings}
                    accounts={accounts}
                    rooms={rooms}
                    focusRoomId={focusRoomId}
                    editable={unlocked}
                    colors={c}
                    onChange={(next) => edit({ bindings: next })}
                  />
                  <Text style={muted}>
                    Without a binding a session uses {accountRule(config, harness, {})}.
                  </Text>
                </View>
              );
            })}

          <View style={{ flexDirection: "row", gap: 8 }}>
            <Btn
              label={usage.isFetching ? "Reading usage…" : "Refresh usage"}
              colors={c}
              disabled={usage.isFetching}
              onPress={() =>
                void readUsage({ force: true }).then((cardsNow) =>
                  queries.setQueryData(["alliance-pools-usage", host.id], cardsNow),
                )
              }
            />
            <Btn label="Reload" colors={c} onPress={() => void refresh()} />
          </View>
          <ClaudeSessions hostId={host.id} colors={c} grant={grant?.grant} unlocked={unlocked} act={act} />
        </ScrollView>
      </Modal.Content>
    </Modal>
  );
}

/** The live model ids this host offers for a harness; empty when no project exists yet or the host does not answer. */
function useCatalog(hostId: string, harness: Harness, cwd: string | undefined) {
  const paseo = usePaseo();
  return (
    useQuery({
      queryKey: ["alliance-model-catalog-ids", hostId, harness],
      enabled: Boolean(cwd),
      retry: false,
      staleTime: 60_000,
      queryFn: async () => {
        const result = await paseo.providers.listModels(`alliance-${harness}-peer`, { cwd });
        return (result.models ?? []).map((model: { id: string }) => model.id);
      },
    }).data ?? []
  );
}

function GatePanel({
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
  status: import("../shared/account-gate-contracts").GateStatus | undefined;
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
  const text = { color: c.foreground, fontSize: 13, lineHeight: 19 };
  const locked = status?.lockedUntil ? status.lockedUntil > Date.now() : false;
  return (
    <View
      style={{
        gap: 8,
        padding: 12,
        borderWidth: 1,
        borderColor: unlocked ? c.statusSuccess : c.border,
        borderRadius: 8,
      }}
    >
      <Text style={text}>Account administration (Human only)</Text>
      {error ? <Text style={{ color: c.statusDanger, fontSize: 12 }}>{error}</Text> : null}
      {!status && !error && <Text style={muted}>Checking…</Text>}
      {status && unlocked && (
        <>
          <Text style={{ color: c.statusSuccess, fontSize: 12 }}>
            Unlocked. Locks itself after 10 idle minutes{expiresAt ? ` (about ${when(expiresAt)})` : ""}.
          </Text>
          <View style={{ flexDirection: "row" }}>
            <Btn label="Lock now" colors={c} onPress={onLock} />
          </View>
        </>
      )}
      {status && !unlocked && !status.configured && (
        <>
          <Text style={{ color: c.statusWarning, fontSize: 12, lineHeight: 18 }}>
            Set a passphrase first. Until one is set, nobody, including agents, can sign in, remove or edit
            accounts, pools or bindings. In a terminal on {hostLabel}, outside any agent session, run:
          </Text>
          <Text selectable style={{ color: c.foreground, fontSize: 13, fontWeight: "600" }}>
            {status.setCommand}
          </Text>
          <Text style={muted}>
            It asks for the passphrase on a hidden prompt (at least 10 characters). It is never set from this
            page.
          </Text>
          <View style={{ flexDirection: "row" }}>
            <Btn label="I set it: check again" colors={c} onPress={onRecheck} />
          </View>
        </>
      )}
      {status && !unlocked && status.configured && (
        <>
          <Text style={muted}>
            Signing in, removing and editing accounts, pools and bindings needs the account-admin passphrase.
            Agents cannot do any of it without it. Passphrase set {when(status.setAt)}.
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
            Did not set it, or forgot it? {status.resetHint} Change it with {status.setCommand} (asks for the
            old one).
          </Text>
        </>
      )}
    </View>
  );
}

/** The older per-session view: which account a Claude session runs on, and Switch now at a safe point. */
function ClaudeSessions({
  hostId,
  colors: c,
  grant,
  unlocked,
  act,
}: {
  hostId: string;
  colors: Colors;
  grant: string | undefined;
  unlocked: boolean;
  act: (work: (grant: string) => Promise<unknown>) => Promise<void>;
}) {
  const read = useRpc(claudeAccountsRead);
  const switchNow = useRpc(claudeAccountsSwitchNow);
  const sessions = useQuery({
    queryKey: ["alliance-claude-sessions", hostId],
    queryFn: () => read({}),
    refetchInterval: 10000,
    retry: false,
  });
  const rows = sessions.data?.sessions ?? [];
  const muted = { color: c.foregroundMuted, fontSize: 12, lineHeight: 18 };
  if (!rows.length) return null;
  void grant;
  return (
    <View style={{ gap: 8 }}>
      <Text style={{ color: c.foreground, fontSize: 15, fontWeight: "600" }}>Claude sessions</Text>
      <Text style={muted}>
        Idle sessions move to their selected account at the next turn. Switch now stops a running turn and
        continues it on the selected account.
      </Text>
      {rows.map((session) => (
        <View key={session.agentId} style={{ gap: 4 }}>
          <Text style={{ color: c.foreground, fontSize: 13 }}>{session.title}</Text>
          <Text style={muted}>
            In use: {session.current ?? (session.state === "ready" ? "no active process" : "unknown")} ·
            selected: {session.selected}
            {session.reason ? ` · ${session.reason}` : ""}
          </Text>
          {session.state === "pending" && (
            <View style={{ flexDirection: "row" }}>
              <Btn
                label="Switch now · stop turn and resume"
                colors={c}
                disabled={!unlocked}
                onPress={() =>
                  void act(async (token) => {
                    await switchNow({
                      agentId: session.agentId,
                      selected: session.selected,
                      grant: token,
                    });
                    await sessions.refetch();
                  })
                }
              />
            </View>
          )}
        </View>
      ))}
    </View>
  );
}
