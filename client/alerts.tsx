import {
  type PluginTimelineItemProps,
  type PluginWorkspaceRowBadgeItemProps,
  useRpc,
} from "@getpaseo/plugin/client";
import { Icon, WorkspaceRowBadge } from "@getpaseo/plugin/client/react-native";
import { useQuery } from "@tanstack/react-query";
import { Text, View } from "react-native";
import type { z } from "zod";
import { type AllianceAlertData, roomList } from "../shared/contracts";

export function AllianceWorkspaceBadge({ workspaceId, host }: PluginWorkspaceRowBadgeItemProps) {
  const listRooms = useRpc(roomList);
  const { data } = useQuery({
    queryKey: ["alliance-rooms", host.id],
    queryFn: () => listRooms({}),
    staleTime: 10_000,
    refetchInterval: 15_000,
    retry: false,
  });
  if (!data) return null;
  const roomIds = new Set(
    data.rooms.filter((room) => room.workspaceId === workspaceId).map((room) => room.id),
  );
  if (!roomIds.size) return null;
  const active = data.members.filter((member) => !member.archived && roomIds.has(member.roomId));
  let attention = 0;
  let hasDanger = false;
  for (const member of active) {
    const needsHuman = Boolean(member.lifecycle?.needsHuman);
    if (needsHuman || member.supervisorHealth || member.stall) {
      attention++;
      if (needsHuman || member.supervisorHealth) hasDanger = true;
    }
  }
  if (!attention) return null;
  return (
    <WorkspaceRowBadge
      icon="AlertTriangle"
      label={`${attention}`}
      tone={hasDanger ? "danger" : "warning"}
      accessibilityLabel={`Alliance attention (${attention})`}
    />
  );
}

export function AllianceAlertCard({
  item,
  theme,
}: PluginTimelineItemProps<z.infer<typeof AllianceAlertData>>) {
  const c = theme.colors;
  const { title, detail, memberId } = item.data;
  return (
    <View
      style={{
        borderWidth: 1,
        borderColor: c.border,
        backgroundColor: c.surface1,
        borderRadius: 10,
        padding: 12,
        gap: 4,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
        <Icon name="AlertTriangle" size={14} color={c.accent} />
        <Text style={{ color: c.foreground, fontSize: 13, fontWeight: "600", flexShrink: 1 }}>{title}</Text>
      </View>
      <Text style={{ color: c.foregroundMuted, fontSize: 12 }}>{detail}</Text>
      <Text style={{ color: c.foregroundMuted, fontSize: 11 }}>{`Member: ${memberId}`}</Text>
    </View>
  );
}
