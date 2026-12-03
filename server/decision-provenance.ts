import type { PaseoApi } from "@getpaseo/client";
import type { z } from "zod";
import { DecisionActor, Harness } from "../shared/contracts";
import type { RoomStore } from "./store";

/** Capture the actor after evidence validation. Configured model choices are not runtime evidence. */
export async function captureDecisionActor(
  store: Pick<RoomStore, "member">,
  actorId: string | null,
  paseo?: PaseoApi,
): Promise<z.infer<typeof DecisionActor>> {
  if (actorId === null) return { kind: "human", role: null, harness: null, model: null };
  const result: z.infer<typeof DecisionActor> = {
    kind: "ai",
    role: null,
    harness: null,
    model: null,
  };
  if (paseo) {
    try {
      const snapshot = await paseo.agents.ref(actorId).refresh();
      const runtime = snapshot?.agent.runtimeInfo;
      const provider = runtime?.provider ?? snapshot?.agent.provider;
      const harness = Harness.safeParse(
        typeof provider === "string"
          ? (/^alliance-(codex|claude|pi|devin|agy)-/.exec(provider)?.[1] ?? provider)
          : null,
      );
      result.harness = harness.success ? harness.data : null;
      result.model = typeof runtime?.model === "string" && runtime.model.trim() ? runtime.model.trim() : null;
    } catch {
      // An unavailable native snapshot cannot justify a selected/launch model fallback.
    }
  }
  result.role = store.member(actorId)?.role ?? null;
  return result;
}

/** Historical records never borrow today's actor configuration or runtime model. */
export function readDecisionActor(record: {
  decisionActor?: unknown;
  decidedBy?: unknown;
}): z.infer<typeof DecisionActor> {
  const parsed = DecisionActor.safeParse(record.decisionActor);
  if (parsed.success) return parsed.data;
  // A harness no longer run (agy) loses only its harness; the recorded role and model stay.
  const unknownHarness = DecisionActor.safeParse({ ...(record.decisionActor as object), harness: null });
  if (unknownHarness.success) return unknownHarness.data;
  return { kind: record.decidedBy === null ? "human" : "ai", role: null, harness: null, model: null };
}
