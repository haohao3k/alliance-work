import type { PluginClientContext } from "@getpaseo/plugin/client";
import { AllianceAlertCard, AllianceWorkspaceBadge } from "./client/alerts";
import { Rooms } from "./client/rooms";
import { ALLIANCE_ALERT_KIND, ALLIANCE_ALERT_VERSION, AllianceAlertData } from "./shared/contracts";

export default function contribute(client: PluginClientContext) {
  const cleanups = [
    client.addSurface("rooms", Rooms),
    client.addSidebarItem({ id: "rooms", title: "Alliance Work", icon: "UsersRound", surface: "rooms" }),
    client.addWorkspaceRowBadgeItem({
      id: "alliance-attention",
      title: "Alliance Attention",
      icon: "AlertTriangle",
      Component: AllianceWorkspaceBadge,
    }),
    client.addTimelineRenderer({
      kind: ALLIANCE_ALERT_KIND,
      version: ALLIANCE_ALERT_VERSION,
      schema: AllianceAlertData,
      Component: AllianceAlertCard,
    }),
    client.addCommandCenterItem({
      id: "rooms",
      title: "Open Alliance Work",
      icon: "UsersRound",
      context: "global",
      onSelect({ openSurface }) {
        openSurface("rooms");
      },
    }),
  ];
  return () => {
    for (const cleanup of cleanups) cleanup();
  };
}
