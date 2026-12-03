import assert from "node:assert/strict";
import { test } from "node:test";
import type { PaseoApi } from "@getpaseo/client";
import { nativeChildRefusal } from "../server/native-gate";
import { childRoles } from "../shared/role-tools.mjs";

const agents: Record<string, string> = {
  hq: "alliance-claude-hq",
  supervisor: "alliance-claude-supervisor",
  lead: "alliance-claude-lead",
  peer: "alliance-codex-peer",
  human: "claude",
};
const paseo = {
  agents: {
    ref: (id: string) => ({
      refresh: async () => {
        if (id === "unreadable") throw new Error("daemon unavailable");
        return agents[id] ? { agent: { provider: agents[id] } } : null;
      },
    }),
  },
} as unknown as PaseoApi;
const open = (provider: string, parent?: string, reason = "create") => ({
  reason,
  provider,
  labels: (parent ? { "paseo.parent-agent-id": parent } : {}) as Record<string, string>,
});

test("an Alliance member's child on a native provider is refused and told the Alliance provider", async () => {
  const lead = await nativeChildRefusal(open("claude", "lead"), paseo);
  assert.match(
    lead ?? "",
    /claude is refused for Alliance members.*alliance-claude-peer\/<model> or alliance-claude-lens\/<model>/,
  );
  assert.match((await nativeChildRefusal(open("codex", "peer"), paseo)) ?? "", /alliance-codex-peer/);
  assert.match(
    (await nativeChildRefusal(open("antigravity", "lead"), paseo)) ?? "",
    /alliance-agy-peer\/<model> or alliance-agy-lens\/<model>/,
  );
  assert.match(
    (await nativeChildRefusal(open("opencode", "lead"), paseo)) ?? "",
    /alliance-<claude\|codex\|pi>-peer\/<model> or alliance-<claude\|codex\|pi>-lens/,
  );
});

test("the refusal never offers an empty alternative and names only roles the parent may create", async () => {
  for (const role of ["hq", "supervisor", "lead", "peer"]) {
    const refusal = (await nativeChildRefusal(open("claude", role), paseo)) ?? "";
    assert.ok(refusal, `${role} child on a native provider is refused`);
    assert.doesNotMatch(refusal, /\bon\s*(\.|or\b)/, `${role}: no empty alternative`);
    const named = [...refusal.matchAll(/alliance-claude-(\w+)\//g)].map((match) => match[1]);
    assert.deepEqual(named, childRoles(role), `${role}: names exactly the roles it may create`);
  }
  assert.match((await nativeChildRefusal(open("claude", "supervisor"), paseo)) ?? "", /never creates agents/);
});

test("an Alliance member may create Alliance children; the Human's sessions keep native providers", async () => {
  assert.equal(await nativeChildRefusal(open("alliance-claude-peer", "lead"), paseo), null);
  assert.equal(await nativeChildRefusal(open("claude"), paseo), null);
  assert.equal(await nativeChildRefusal(open("claude", "human"), paseo), null);
  assert.equal(await nativeChildRefusal(open("claude", "gone"), paseo), null);
});

test("only creation is gated, and an unreadable parent is refused rather than assumed to be the Human's", async () => {
  assert.equal(await nativeChildRefusal(open("claude", "lead", "resume"), paseo), null);
  assert.match(
    (await nativeChildRefusal(open("claude", "unreadable"), paseo)) ?? "",
    /cannot read parent unreadable/,
  );
});
