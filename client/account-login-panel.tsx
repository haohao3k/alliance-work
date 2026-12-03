import { useRpc } from "@getpaseo/plugin/client";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Linking, Text, View } from "react-native";
import { type LoginStatus, loginCancel, loginStatus, loginSubmit } from "../shared/account-gate-contracts";
import { Btn, type Colors, Field } from "./account-ui";

const ACTIVE = ["starting", "awaiting-code", "awaiting-device", "finishing"];

/**
 * One sign-in in progress on this host. The harness's own login program runs there; this panel shows its
 * link, takes the pasted code (claude) and nothing else. The code goes to the host's login process only.
 */
export function LoginPanel({
  hostLabel,
  hostId,
  grant,
  initial,
  colors: c,
  onSettled,
  onClose,
  onGrantRefused,
}: {
  hostLabel: string;
  hostId: string;
  grant: string;
  initial: LoginStatus;
  colors: Colors;
  /** The login finished (done, failed, cancelled or expired): refresh the account list. */
  onSettled: () => void;
  onClose: () => void;
  onGrantRefused: () => void;
}) {
  const status = useRpc(loginStatus);
  const submit = useRpc(loginSubmit);
  const cancel = useRpc(loginCancel);
  const [code, setCode] = useState("");
  const [error, setError] = useState("");
  const queries = useQueryClient();
  const key = ["alliance-login", hostId, initial.sessionId];
  const setLocal = (next: LoginStatus) => {
    queries.setQueryData(key, next);
    if (!ACTIVE.includes(next.state)) onSettled();
  };
  const query = useQuery({
    queryKey: key,
    queryFn: async () => {
      const next = await status({ grant, sessionId: initial.sessionId });
      if (!ACTIVE.includes(next.state)) onSettled();
      return next;
    },
    initialData: initial,
    refetchInterval: (q) => (ACTIVE.includes((q.state.data ?? initial).state) ? 1500 : false),
    retry: false,
    gcTime: 0,
  });
  const s = query.data ?? initial;
  const refused = (e: unknown) => {
    const message = e instanceof Error ? e.message : "Request failed";
    if (/Human-only/.test(message)) onGrantRefused();
    setError(message);
  };
  const text = { color: c.foreground, fontSize: 13, lineHeight: 19 };
  const muted = { color: c.foregroundMuted, fontSize: 12, lineHeight: 18 };
  const active = ACTIVE.includes(s.state);
  return (
    <View style={{ gap: 8, padding: 12, borderWidth: 1, borderColor: c.accent, borderRadius: 8 }}>
      <Text style={text}>
        Sign in {s.harness} · {s.id} · on {hostLabel}
      </Text>
      {s.state === "starting" && (
        <Text style={muted}>
          Starting the {s.harness} sign-in on {hostLabel}…
        </Text>
      )}
      {(s.state === "awaiting-code" || s.state === "awaiting-device") && s.url && (
        <View style={{ gap: 6 }}>
          <Text style={muted}>
            1. Open this link in your browser and sign in
            {s.state === "awaiting-device" ? " (it is the page of the account to add)." : "."}
          </Text>
          <Text selectable style={text}>
            {s.url}
          </Text>
          <View style={{ flexDirection: "row", gap: 8 }}>
            <Btn
              label="Open link"
              colors={c}
              onPress={() => void Linking.openURL(s.url ?? "").catch(() => undefined)}
            />
          </View>
        </View>
      )}
      {s.state === "awaiting-device" && (
        <View style={{ gap: 4 }}>
          <Text style={muted}>2. Enter this code on that page. Nothing to paste back here.</Text>
          <Text selectable style={{ color: c.foreground, fontSize: 22, fontWeight: "600", letterSpacing: 2 }}>
            {s.userCode}
          </Text>
          <Text style={muted}>Waiting for you to finish signing in…</Text>
        </View>
      )}
      {s.state === "awaiting-code" && (
        <View style={{ gap: 6 }}>
          <Text style={muted}>
            2. Paste the code the page shows (or the full address of the page you land on). It goes to the{" "}
            {s.harness} sign-in on {hostLabel} and nowhere else.
          </Text>
          <Field label="Code" value={code} onChange={setCode} colors={c} placeholder="Paste the code" />
          <View style={{ flexDirection: "row", gap: 8 }}>
            <Btn
              label="Submit code"
              colors={c}
              selected
              disabled={!code.trim()}
              onPress={() => {
                const pasted = code;
                setCode("");
                setError("");
                submit({ grant, sessionId: s.sessionId, code: pasted }).then(setLocal).catch(refused);
              }}
            />
          </View>
        </View>
      )}
      {s.state === "finishing" && <Text style={muted}>Finishing the sign-in…</Text>}
      {s.state === "done" && (
        <Text style={{ color: c.statusSuccess, fontSize: 13 }}>Signed in. The account is ready to use.</Text>
      )}
      {["failed", "expired", "cancelled"].includes(s.state) && (
        <Text accessibilityRole="alert" style={{ color: c.statusDanger, fontSize: 13 }}>
          {s.state === "cancelled" ? "Sign-in cancelled." : (s.error ?? "Sign-in did not complete.")}
        </Text>
      )}
      {error && (
        <Text accessibilityRole="alert" style={{ color: c.statusDanger, fontSize: 12 }}>
          {error}
        </Text>
      )}
      {active && (
        <Text style={muted}>
          This sign-in is stopped on {hostLabel} after{" "}
          {Math.max(0, Math.round((s.expiresAt - Date.now()) / 60000))} min.
        </Text>
      )}
      <View style={{ flexDirection: "row", gap: 8 }}>
        {active ? (
          <Btn
            label="Cancel sign-in"
            colors={c}
            danger
            onPress={() => void cancel({ grant, sessionId: s.sessionId }).then(setLocal).catch(refused)}
          />
        ) : (
          <Btn label="Close" colors={c} onPress={onClose} />
        )}
      </View>
    </View>
  );
}
