import { type PluginSurfaceProps, useRpc } from "@getpaseo/plugin/client";
import { Icon, Modal, ScrollView, TextInput } from "@getpaseo/plugin/client/react-native";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { poolsRead } from "../shared/account-pool-contracts";
import { directoryList, roomCreate, roomList } from "../shared/contracts";
import { memberDecisionActorLabel } from "../shared/disposition-display.mjs";
import { activityState } from "../shared/monitor";
import { acceptanceLabel } from "../shared/operations";
import {
  filterRoomBoard,
  indexRoomBoard,
  needsAttention,
  projectIsExpanded,
  type SessionFilter,
} from "../shared/room-board";
import { AccountPools } from "./account-pools";
import { ElapsedTime } from "./elapsed-time";
import { ObserverEditor } from "./observer-editor";
import { RoutingEditor } from "./routing-editor";

type Props = PluginSurfaceProps;
type Colors = Props["theme"]["colors"];

function Button({
  label,
  icon,
  onPress,
  colors: c,
  disabled,
  selected,
  primary,
}: {
  label: string;
  icon?: string;
  onPress: () => void;
  colors: Colors;
  disabled?: boolean;
  selected?: boolean;
  primary?: boolean;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled: Boolean(disabled), selected: Boolean(selected) }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => ({
        flexDirection: "row",
        alignItems: "center",
        gap: 6,
        minHeight: 36,
        paddingHorizontal: 10,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: selected || primary ? c.accent : c.border,
        backgroundColor: selected || pressed ? c.surface2 : c.surface0,
        opacity: disabled ? 0.45 : 1,
      })}
    >
      {icon && <Icon name={icon} size={14} color={c.foregroundMuted} />}
      <Text style={{ color: c.foreground, fontSize: 12, fontWeight: "500" }}>{label}</Text>
    </Pressable>
  );
}

function ProjectPicker({
  theme,
  host,
  onClose,
  onCreated,
}: {
  theme: Props["theme"];
  host: Props["host"];
  onClose: () => void;
  onCreated: (id: string) => void;
}) {
  const c = theme.colors;
  const suggest = useRpc(directoryList);
  const create = useRpc(roomCreate);
  const [path, setPath] = useState("");
  const [query, setQuery] = useState("");
  useEffect(() => {
    const timer = setTimeout(() => setQuery(path), 200);
    return () => clearTimeout(timer);
  }, [path]);
  const folders = useQuery({
    queryKey: ["alliance-directories", host.id, query],
    queryFn: () => suggest({ query }),
    retry: false,
  });
  const add = useMutation({
    mutationFn: () => create({ cwd: folders.data?.current ?? "" }),
    onSuccess: (room) => onCreated(room.id),
  });
  return (
    <Modal
      title="Add project"
      icon={<Icon name="FolderPlus" size={18} color={c.foregroundMuted} />}
      open
      onOpenChange={(open) => {
        if (!open && !add.isPending) onClose();
      }}
    >
      <Modal.Content contentContainerStyle={{ padding: 16, gap: 12 }}>
        <TextInput
          value={path}
          onChangeText={setPath}
          placeholder="/absolute/path/to/repo"
          placeholderTextColor={c.foregroundMuted}
          style={{
            color: c.foreground,
            borderWidth: 1,
            borderColor: c.border,
            borderRadius: 8,
            paddingHorizontal: 10,
            paddingVertical: 8,
            fontSize: 13,
          }}
        />
        {(folders.data?.paths ?? []).slice(0, 8).map((candidate) => (
          <Pressable
            key={candidate}
            onPress={() => setPath(candidate)}
            style={{ paddingVertical: 6, paddingHorizontal: 8, borderRadius: 6, backgroundColor: c.surface1 }}
          >
            <Text style={{ color: c.foreground, fontSize: 12 }}>{candidate}</Text>
          </Pressable>
        ))}
        {add.error && (
          <Text style={{ color: c.statusDanger, fontSize: 12 }}>
            {add.error instanceof Error ? add.error.message : String(add.error)}
          </Text>
        )}
        <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 8 }}>
          <Button label="Cancel" onPress={onClose} colors={c} />
          <Button
            label={add.isPending ? "Creating..." : "Add project"}
            primary
            disabled={!folders.data?.current || add.isPending}
            onPress={() => add.mutate()}
            colors={c}
          />
        </View>
      </Modal.Content>
    </Modal>
  );
}

export function Rooms(props: Props) {
  const { theme, host, navigation } = props;
  const c = theme.colors;
  const queryClient = useQueryClient();
  const listRooms = useRpc(roomList);
  const readPools = useRpc(poolsRead);

  const [tab, setTab] = useState<"rooms" | "accounts" | "observer">("rooms");
  const [filter, setFilter] = useState<SessionFilter>("all");
  const [search, setSearch] = useState("");
  const [showArchived, setShowArchived] = useState(false);
  const [picking, setPicking] = useState(false);
  const [routingOpen, setRoutingOpen] = useState(false);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});

  const data = useQuery({
    queryKey: ["alliance-rooms", host.id],
    queryFn: () => listRooms({}),
    refetchInterval: 10_000,
    retry: false,
  });

  const pools = useQuery({
    queryKey: ["alliance-pools", host.id],
    queryFn: () => readPools({}),
    retry: false,
  });

  const board = useMemo(() => indexRoomBoard(data.data, showArchived), [data.data, showArchived]);
  const groups = useMemo(
    () => filterRoomBoard(board, { project: null, filter, search }),
    [board, filter, search],
  );

  if (tab === "accounts") {
    return (
      <View style={{ flex: 1, backgroundColor: c.surface0 }}>
        <View
          style={{
            flexDirection: "row",
            flexWrap: "wrap",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
            padding: 12,
            borderBottomWidth: 1,
            borderColor: c.border,
          }}
        >
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
            <Button label="Rooms" icon="UsersRound" onPress={() => setTab("rooms")} colors={c} />
            <Button
              label="Accounts & Pools"
              icon="KeyRound"
              selected
              onPress={() => setTab("accounts")}
              colors={c}
            />
            <Button label="Observer" icon="Radar" onPress={() => setTab("observer")} colors={c} />
          </View>
          <Text style={{ color: c.foregroundMuted, fontSize: 12 }}>{host.label}</Text>
        </View>
        <AccountPools
          theme={theme}
          host={host}
          rooms={data.data?.rooms ?? []}
          onClose={() => setTab("rooms")}
        />
      </View>
    );
  }

  if (tab === "observer") {
    return (
      <View style={{ flex: 1, backgroundColor: c.surface0 }}>
        <View
          style={{
            flexDirection: "row",
            flexWrap: "wrap",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
            padding: 12,
            borderBottomWidth: 1,
            borderColor: c.border,
          }}
        >
          <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
            <Button label="Rooms" icon="UsersRound" onPress={() => setTab("rooms")} colors={c} />
            <Button
              label={`Accounts (${pools.data?.accounts.length ?? 0})`}
              icon="KeyRound"
              onPress={() => setTab("accounts")}
              colors={c}
            />
            <Button
              label="Model routing"
              icon="SlidersHorizontal"
              onPress={() => setRoutingOpen(true)}
              colors={c}
            />
            <Button label="Observer" icon="Radar" selected onPress={() => setTab("observer")} colors={c} />
          </View>
          <Text style={{ color: c.foregroundMuted, fontSize: 12 }}>{host.label}</Text>
        </View>
        <ObserverEditor key={host.id} host={host} theme={theme} onOpenRouting={() => setRoutingOpen(true)} />
        {routingOpen && (
          <RoutingEditor
            hostId={host.id}
            hostLabel={host.label}
            theme={theme}
            onClose={() => setRoutingOpen(false)}
          />
        )}
      </View>
    );
  }

  const summary = data.data?.lifecycleSummary;
  return (
    <View style={{ flex: 1, backgroundColor: c.surface0 }}>
      <View
        style={{
          flexDirection: "row",
          flexWrap: "wrap",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
          padding: 12,
          borderBottomWidth: 1,
          borderColor: c.border,
        }}
      >
        <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
          <Button label="Rooms" icon="UsersRound" selected onPress={() => setTab("rooms")} colors={c} />
          <Button
            label={`Accounts (${pools.data?.accounts.length ?? 0})`}
            icon="KeyRound"
            onPress={() => setTab("accounts")}
            colors={c}
          />
          <Button
            label="Model routing"
            icon="SlidersHorizontal"
            onPress={() => setRoutingOpen(true)}
            colors={c}
          />
          <Button label="Observer" icon="Radar" onPress={() => setTab("observer")} colors={c} />
          <Button label="Add project" icon="FolderPlus" onPress={() => setPicking(true)} colors={c} />
        </View>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <Button
            label={showArchived ? "Hide archived" : "Show archived"}
            selected={showArchived}
            onPress={() => setShowArchived((v) => !v)}
            colors={c}
          />
          <Button
            label="Refresh"
            icon="RefreshCw"
            onPress={() => void queryClient.invalidateQueries({ queryKey: ["alliance-rooms", host.id] })}
            colors={c}
          />
        </View>
      </View>

      <View
        style={{
          flexDirection: "row",
          flexWrap: "wrap",
          alignItems: "center",
          gap: 8,
          paddingHorizontal: 12,
          paddingVertical: 8,
          borderBottomWidth: 1,
          borderColor: c.border,
        }}
      >
        {(["all", "working", "attention", "idle"] as const).map((key) => (
          <Button
            key={key}
            label={`${key} (${board.counts[key]})`}
            selected={filter === key}
            onPress={() => setFilter(key)}
            colors={c}
          />
        ))}
        <TextInput
          value={search}
          onChangeText={setSearch}
          placeholder="Filter rooms or members..."
          placeholderTextColor={c.foregroundMuted}
          style={{
            flex: 1,
            minWidth: 180,
            color: c.foreground,
            borderWidth: 1,
            borderColor: c.border,
            borderRadius: 8,
            paddingHorizontal: 10,
            paddingVertical: 6,
            fontSize: 12,
          }}
        />
      </View>

      {data.data?.watcherHealth.error && (
        <View
          style={{ padding: 10, backgroundColor: c.surface2, borderBottomWidth: 1, borderColor: c.border }}
        >
          <Text style={{ color: c.statusDanger, fontSize: 12 }}>
            Watcher notice: {data.data.watcherHealth.error}
          </Text>
        </View>
      )}

      {summary && (summary.needsHuman > 0 || summary.awaitingDecision > 0) && (
        <View
          style={{
            flexDirection: "row",
            gap: 14,
            paddingHorizontal: 12,
            paddingVertical: 8,
            backgroundColor: c.surface1,
            borderBottomWidth: 1,
            borderColor: c.border,
          }}
        >
          <Text style={{ color: c.foreground, fontSize: 12 }}>
            Awaiting decision: {summary.awaitingDecision}
          </Text>
          {summary.needsHuman > 0 && (
            <Text style={{ color: c.statusDanger, fontSize: 12, fontWeight: "600" }}>
              Needs Human: {summary.needsHuman}
            </Text>
          )}
          <Text style={{ color: c.foregroundMuted, fontSize: 12 }}>
            Open obligations: {board.openObligations.length}
          </Text>
        </View>
      )}

      <ScrollView contentContainerStyle={{ padding: 12, gap: 12 }}>
        {data.isLoading && <Text style={{ color: c.foregroundMuted, fontSize: 13 }}>Loading rooms...</Text>}
        {data.error && (
          <Text style={{ color: c.statusDanger, fontSize: 13 }}>
            {data.error instanceof Error ? data.error.message : String(data.error)}
          </Text>
        )}
        {groups.map(({ room, members, obligations, attention }) => {
          const isOpen = projectIsExpanded(Boolean(expanded[room.id]), {
            focused: groups.length === 1,
            filter,
            search,
          });
          return (
            <View
              key={room.id}
              style={{
                borderWidth: 1,
                borderColor: attention > 0 ? c.accent : c.border,
                borderRadius: 10,
                backgroundColor: c.surface1,
                overflow: "hidden",
              }}
            >
              <Pressable
                onPress={() => setExpanded((prev) => ({ ...prev, [room.id]: !isOpen }))}
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "space-between",
                  padding: 12,
                }}
              >
                <View style={{ flex: 1, gap: 2 }}>
                  <Text style={{ color: c.foreground, fontSize: 14, fontWeight: "600" }}>{room.title}</Text>
                  <Text style={{ color: c.foregroundMuted, fontSize: 11 }}>{room.cwd}</Text>
                </View>
                <Text style={{ color: c.foregroundMuted, fontSize: 12 }}>
                  {members.length} members{attention ? ` · ${attention} attention` : ""}
                  {obligations.length ? ` · ${obligations.length} obs` : ""}
                </Text>
              </Pressable>

              {isOpen && (
                <View style={{ borderTopWidth: 1, borderColor: c.border, padding: 10, gap: 8 }}>
                  {members.map((member) => {
                    const state = activityState(member);
                    const flagged = needsAttention(member);
                    const actorLabel = memberDecisionActorLabel(member);
                    const live = member.liveActivity;
                    return (
                      <Pressable
                        key={member.id}
                        onPress={() => navigation?.openAgent({ agentId: member.id, serverId: host.id })}
                        style={{
                          padding: 10,
                          borderRadius: 8,
                          borderWidth: 1,
                          borderColor: flagged ? c.statusDanger : c.border,
                          backgroundColor: c.surface0,
                          gap: 4,
                        }}
                      >
                        <View style={{ flexDirection: "row", justifyContent: "space-between", gap: 8 }}>
                          <Text style={{ color: c.foreground, fontSize: 13, fontWeight: "600", flex: 1 }}>
                            [{member.role}] {member.title}
                          </Text>
                          <Text
                            style={{
                              color: flagged ? c.statusDanger : c.foregroundMuted,
                              fontSize: 11,
                              fontWeight: "600",
                            }}
                          >
                            {state.label}
                          </Text>
                        </View>
                        <Text style={{ color: c.foregroundMuted, fontSize: 11 }}>
                          Owner: {member.ownerLabel} · Model: {member.model ?? "—"} · Phase:{" "}
                          {member.handbackPhase ?? "active"} · Decision: {acceptanceLabel(member)}
                          {actorLabel ? ` (${actorLabel})` : ""}
                          {live
                            ? ` · ${live.toolCalls} tools${live.lastTool ? ` (${live.lastTool})` : ""}${live.failedToolCalls ? ` · ${live.failedToolCalls} err` : ""}`
                            : ""}
                        </Text>
                        {member.updatedAt && (
                          <Text style={{ color: c.foregroundMuted, fontSize: 11 }}>
                            Updated <ElapsedTime timestamp={member.updatedAt} />
                          </Text>
                        )}
                        {member.lifecycle.needsHuman && (
                          <Text style={{ color: c.statusDanger, fontSize: 11 }}>
                            Needs Human: {member.lifecycle.needsHuman.reason}
                          </Text>
                        )}
                        {member.stall && (
                          <Text style={{ color: c.statusDanger, fontSize: 11 }}>
                            Stall: {member.stall.detail}
                          </Text>
                        )}
                        {live?.anomaly && (
                          <Text style={{ color: c.statusDanger, fontSize: 11 }}>
                            Activity ({live.anomaly}): {live.anomalyDetail ?? live.anomaly}
                          </Text>
                        )}
                        {member.supervisorHealth && (
                          <Text style={{ color: c.statusDanger, fontSize: 11 }}>
                            Supervisor degraded ({member.supervisorHealth.kind}):{" "}
                            {member.supervisorHealth.detail}
                          </Text>
                        )}
                        {member.effortWarning && (
                          <Text style={{ color: c.accent, fontSize: 11 }}>
                            {member.effortWarning.message}
                          </Text>
                        )}
                      </Pressable>
                    );
                  })}

                  {obligations.length > 0 && (
                    <View style={{ paddingTop: 6, gap: 4 }}>
                      <Text style={{ color: c.foreground, fontSize: 12, fontWeight: "600" }}>
                        Open obligations ({obligations.length})
                      </Text>
                      {obligations.map((ob) => (
                        <Text key={ob.key} style={{ color: c.foregroundMuted, fontSize: 11 }}>
                          • {ob.key} (owner: {ob.ownerLabel}, rev {ob.revision}) — {ob.nextAction}
                        </Text>
                      ))}
                    </View>
                  )}
                </View>
              )}
            </View>
          );
        })}
      </ScrollView>
      {routingOpen && (
        <RoutingEditor
          hostId={host.id}
          hostLabel={host.label}
          theme={theme}
          onClose={() => setRoutingOpen(false)}
        />
      )}
      {picking && (
        <ProjectPicker
          theme={theme}
          host={host}
          onClose={() => setPicking(false)}
          onCreated={() => {
            setPicking(false);
            void queryClient.invalidateQueries({ queryKey: ["alliance-rooms", host.id] });
          }}
        />
      )}
    </View>
  );
}
