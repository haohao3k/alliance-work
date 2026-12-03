import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { AllianceRuntime, type SchedulerClient } from "../server/runtime";
import { temporary } from "./temp";

async function fixture(provider: string, member: Record<string, unknown>) {
  const home = await temporary("alliance-limit-attribution-");
  await writeFile(join(home, "profiles.json"), JSON.stringify({ home, root: home, profiles: {} }));
  const now = Date.now();
  const native = {
    status: "idle",
    archivedAt: null,
    activeTurn: null,
    pendingPermissions: [],
    updatedAt: new Date(now).toISOString(),
  };
  const api = {
    agents: {
      list: async () => ({ entries: [] }),
      ref: () => ({
        refresh: async () => ({ agent: native }),
        timeline: { refetch: async () => ({ error: "history unavailable", entries: [] }) },
      }),
    },
    close: async () => {},
  } as unknown as SchedulerClient;
  const runtime = await new AllianceRuntime(home, async (_h, seen) => {
    seen({ version: "0.16.2", agentMessageProvenance: true });
    return api;
  }).ready();
  runtime.store.addRoom({
    id: "room",
    cwd: home,
    artifacts: join(home, "artifacts"),
    workspaceId: "w",
    title: "t",
    mission: "",
    createdAt: "now",
  });
  runtime.store.saveMember({
    id: "w",
    provider,
    parentId: null,
    role: "peer",
    roomId: "room",
    assignment: "brief.md",
    decision: "open",
    decisionEvidence: null,
    lastTurnId: "turn",
    lastOutcome: null,
    resultPath: null,
    turnStartedAt: now - 60000,
    launchKey: null,
    launchHash: null,
    ...member,
  } as never);
  return {
    runtime,
    api,
    agent: { id: "w", provider, cwd: home, workspaceId: "w", parentAgentId: null, title: null },
  };
}

for (const [harness, field, account, message] of [
  ["codex", "codexAccount", "plus", "You've hit your usage limit. Try again at 2099-11-12T08:00:00Z."],
  ["claude", "claudeAccount", "5x", "You've hit your session limit · resets 11:00pm (UTC)"],
] as const)
  test(`${harness}: a limit is recorded against the account the session ran on, so the other accounts stay usable`, async (t) => {
    const f = await fixture(`alliance-${harness}-peer`, { [field]: account });
    t.after(() => f.runtime.close());
    await f.runtime
      .endTurn(f.agent, "turn", { kind: "failed", error: { message } }, f.api as never)
      .catch(() => {});
    const limited = f.runtime.store.member("w")?.limited;
    assert.equal(limited?.account, account);
    assert.ok((limited?.until ?? 0) > Date.now());
  });
