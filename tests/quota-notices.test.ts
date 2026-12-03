import assert from "node:assert/strict";
import { test } from "node:test";
import type { PaseoApi } from "@getpaseo/client";
import { announceAccountLimit, quotaContact, quotaNotice } from "../server/claude-limit";
import { flushDueObserverDigests } from "../server/observer";
import { type MemberRecord, RoomStore } from "../server/store";
import { temporary } from "./temp";

const HOUR = 3_600_000;

async function fixture() {
  const home = await temporary("alliance-quota-notice-");
  const store = new RoomStore(home);
  for (const id of ["room", "parent-room"])
    store.addRoom({
      id,
      cwd: `${home}/${id}`,
      artifacts: home,
      title: id,
      mission: "",
      workspaceId: id,
      createdAt: "now",
    });
  let now = 10 * HOUR;
  const sent: { id: string; text: string }[] = [];
  const live = new Map<string, string>();
  const api = {
    agents: {
      ref: (id: string) => ({
        refresh: async () => ({
          agent: {
            status: live.get(id) ?? "idle",
            archivedAt: null,
            activeTurn: null,
            pendingPermissions: [],
            updatedAt: new Date(now - 2 * HOUR).toISOString(),
          },
        }),
        send: async (text: string) => {
          sent.push({ id, text });
        },
      }),
    },
  } as unknown as PaseoApi;

  function member(id: string, harness: string, patch: Partial<MemberRecord> = {}) {
    store.saveMember({
      id,
      roomId: "room",
      role: "peer",
      provider: `alliance-${harness}-peer`,
      parentId: null,
      assignment: `${home}/assignment.md`,
      lastOutcome: null,
      resultPath: null,
      decision: "open",
      decisionEvidence: null,
      launchKey: null,
      launchHash: null,
      ...patch,
    });
  }

  const limited = (id: string, account?: string) =>
    store.updateMember(id, {
      limited: { until: now + HOUR, messageId: null, ...(account ? { account } : {}) },
      lastOutcome: "failed",
      lastTurnEndedAt: now,
    });

  return {
    home,
    store,
    api,
    sent,
    live,
    member,
    limited,
    announce: (id: string) => announceAccountLimit(store, home, id, now),
    now: () => now,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

test("quota notice routes to an owner on another harness/account and notifies Supervisor once without spam", async () => {
  const f = await fixture();
  try {
    f.member("hq", "codex", {
      role: "hq",
      provider: "alliance-codex-hq",
      lastOutcome: "completed",
      lastTurnEndedAt: f.now() - 60_000,
    });
    f.member("sup", "codex", { role: "supervisor", provider: "alliance-codex-supervisor", parentId: "hq" });
    f.member("peer", "claude", { role: "peer", parentId: "hq", claudeAccount: "5x" });
    f.limited("peer", "5x");

    const notice = quotaNotice(f.store, "peer", f.now());
    assert.ok(notice);
    assert.equal(notice.ownerId, "hq");
    assert.equal(notice.harness, "claude");
    assert.match(notice.reason, /claude account 5x quota depleted/i);

    await f.announce("peer");
    await f.announce("peer"); // deduplicated
    assert.equal(await flushDueObserverDigests(f.api, f.store, f.now()), 2); // 1 owner + 1 supervisor
    assert.equal(f.sent.filter((m) => m.id === "hq").length, 1);
    assert.equal(f.sent.filter((m) => m.id === "sup").length, 1);
    assert.equal(await flushDueObserverDigests(f.api, f.store, f.now() + 1000), 0);
  } finally {
    f.store.close();
  }
});

test("quotaContact skips owners on the same depleted account and accepts owners on another Claude account", async () => {
  const f = await fixture();
  try {
    f.member("hq-same", "claude", { role: "hq", provider: "alliance-claude-hq", claudeAccount: "5x" });
    f.member("hq-other", "claude", { role: "hq", provider: "alliance-claude-hq", claudeAccount: "20x" });
    f.member("peer", "claude", { role: "peer", parentId: "hq-same", claudeAccount: "5x" });
    f.limited("peer", "5x");

    const peer = f.store.member("peer")!;
    assert.equal(quotaContact(f.store, peer, f.now()), "hq-other");
  } finally {
    f.store.close();
  }
});

test("a degraded Supervisor with emptyStreak >= 2 is skipped by contactAvailable and observer routing", async () => {
  const f = await fixture();
  try {
    f.member("hq", "codex", { role: "hq", provider: "alliance-codex-hq" });
    f.member("sup-bad", "codex", {
      role: "supervisor",
      provider: "alliance-codex-supervisor",
      parentId: "hq",
      emptyStreak: 2,
    });
    f.member("peer", "claude", { role: "peer", parentId: "hq" });
    f.limited("peer");
    await f.announce("peer");
    assert.equal(
      f.store.observerDigests({ observerId: "sup-bad" }).length,
      0,
      "degraded supervisor receives no observer digests",
    );
  } finally {
    f.store.close();
  }
});
