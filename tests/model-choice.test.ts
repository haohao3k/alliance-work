import assert from "node:assert/strict";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import type { AgentModelDefinition } from "@getpaseo/protocol/agent-types";
import { chooseModel } from "../server/model-choice";
import { RoomStore } from "../server/store";
import { temporary } from "./temp";

const roles = ["hq", "supervisor", "lead", "peer", "lens"] as const;
const efforts = ["low", "medium", "high", "xhigh"];
const model = (id: string, offered = efforts, extra: Partial<AgentModelDefinition> = {}) =>
  ({
    id,
    provider: "fixture",
    label: id,
    thinkingOptions: offered.map((effort) => ({ id: effort, label: effort })),
    ...extra,
  }) as AgentModelDefinition;
const catalogs = {
  codex: ["gpt-6.1-sol", "gpt-6-astra"].map((id) => model(id)),
  claude: ["claude-sonnet-5-5", "claude-opus-5-5", "claude-fable-5-2"].map((id) => model(id)),
  pi: ["zai/glm-5.3", "openai/gpt-6.1-sol", "anthropic/claude-opus-5-5"].map((id) => model(id)),
};

test("any model and effort the live catalog offers is accepted for every role through every harness", () => {
  for (const [harness, catalog] of Object.entries(catalogs))
    for (const role of roles)
      for (const entry of catalog)
        for (const effort of entry.thinkingOptions?.map((option) => option.id) ?? [])
          assert.deepEqual(chooseModel(role, harness, catalog, entry.id, effort), {
            model: entry.id,
            thinkingOptionId: effort,
          });
  // Peer and Lens included: a premium Peer and a light Lens are the owner's call.
  assert.equal(
    chooseModel("peer", "claude", catalogs.claude, "claude-fable-5-2", "xhigh").model,
    "claude-fable-5-2",
  );
  assert.equal(chooseModel("peer", "codex", catalogs.codex, "gpt-6-astra", "xhigh").model, "gpt-6-astra");
  assert.equal(
    chooseModel("lens", "claude", catalogs.claude, "claude-sonnet-5-5", "low").model,
    "claude-sonnet-5-5",
  );
});

test("the live catalog stays the truth for model and effort", () => {
  const claude = [
    model("claude-opus-5-5", ["low", "high"], { aliases: ["opus"] }),
    model("hidden", efforts, { isSelectable: false }),
  ];
  assert.equal(chooseModel("peer", "claude", claude, "opus").model, "claude-opus-5-5");
  assert.throws(
    () => chooseModel("peer", "claude", claude, "claude-sonnet-5-5"),
    /unavailable in the claude peer catalog/,
  );
  assert.throws(() => chooseModel("peer", "claude", claude, "hidden"), /unavailable/);
  assert.throws(() => chooseModel("lens", "claude", claude, "claude-opus-5-5", "xhigh"), /offers low, high/);
  assert.throws(() => chooseModel("lead", "codex", []), /offers no selectable model/);
});

test("an omitted model is the harness's economical one; hq/lead/lens default to high effort when offered", () => {
  const defaulted = (id: string, offered = efforts) =>
    model(id, offered, { isDefault: true, defaultThinkingOptionId: "medium" });
  const expected = {
    codex: "gpt-6.1-sol",
    claude: "claude-sonnet-5-5",
    pi: "openai/gpt-6.1-sol",
  };
  for (const role of roles)
    for (const [harness, id] of Object.entries(expected))
      assert.equal(chooseModel(role, harness, catalogs[harness as keyof typeof catalogs]).model, id);
  // HQ, Lead and Lens default to "high" when the model offers it, even if the catalog default is "medium".
  for (const role of ["hq", "lead", "lens"] as const) {
    assert.deepEqual(
      chooseModel(role, "claude", [defaulted("claude-opus-5-5"), defaulted("claude-sonnet-5-5")]),
      {
        model: "claude-sonnet-5-5",
        thinkingOptionId: "high",
      },
      role,
    );
    // When "high" is not offered by the model, fall back to the catalog's default effort.
    assert.deepEqual(
      chooseModel(role, "claude", [defaulted("claude-sonnet-5-5", ["low", "medium"])]),
      {
        model: "claude-sonnet-5-5",
        thinkingOptionId: "medium",
      },
      `${role} fallback`,
    );
  }
  // Peer and Supervisor keep the catalog's default effort when none is named.
  for (const role of ["peer", "supervisor"] as const)
    assert.deepEqual(
      chooseModel(role, "claude", [defaulted("claude-opus-5-5"), defaulted("claude-sonnet-5-5")]),
      {
        model: "claude-sonnet-5-5",
        thinkingOptionId: "medium",
      },
      role,
    );
  // A harness with no economical model offered falls back to the catalog's default, then its first.
  assert.equal(chooseModel("peer", "codex", [model("a"), defaulted("b")]).model, "b");
  assert.equal(chooseModel("peer", "codex", [model("a"), model("b")]).model, "a");
  assert.equal(chooseModel("peer", "codex", [model("a")]).thinkingOptionId, undefined);
  assert.throws(
    () => chooseModel("peer", "codex", catalogs.codex, undefined, "max"),
    /Effort max is unavailable/,
  );
});

// Shapes older releases saved: 0.1.17 routes without a role; 0.1.58 routes with a Fable rationale.
const legacy = {
  "role-less": {
    leadEffort: "medium",
    routes: [{ harness: "claude", model: "claude-sonnet-5-5", effort: "high", priority: 1 }],
  },
  "0.1.58": {
    leadEffort: "high",
    routes: [
      {
        role: "peer",
        harness: "claude",
        model: "claude-sonnet-5-5",
        effort: "high",
        priority: 1,
        difficulties: ["standard"],
      },
      {
        role: "lens",
        harness: "claude",
        model: "claude-sonnet-5-5",
        effort: "high",
        priority: 1,
        difficulties: ["frontier"],
      },
      // A route on a harness Alliance no longer runs: never read, so no member is created on it.
      {
        role: "peer",
        harness: "agy",
        model: "gemini-4-hydrogen-medium",
        effort: "medium",
        priority: 2,
        difficulties: ["standard"],
      },
    ],
    fable: { rationale: "kept for compatibility" },
  },
  unreadable: "{",
};
const room = (id: string, home: string) => ({
  id,
  title: `${id} room`,
  cwd: `/fixture/${id}`,
  workspaceId: id,
  mission: "",
  artifacts: `${home}/${id}`,
  createdAt: "2026-11-16",
});

test("model lists saved by earlier releases are listed, ignored and left byte for byte for a rollback", async () => {
  const home = await temporary("alliance-policy-legacy-");
  let store = new RoomStore(home);
  try {
    for (const id of Object.keys(legacy)) store.addRoom(room(id, home));
    store.close();
    const db = new DatabaseSync(join(home, "rooms.sqlite"));
    const rows = Object.entries(legacy).map(([id, value], index) => ({
      roomId: id,
      revision: index + 1,
      data: typeof value === "string" ? value : JSON.stringify(value),
    }));
    for (const row of rows)
      db.prepare("INSERT INTO room_model_policies(roomId,revision,data) VALUES(?,?,?)").run(
        row.roomId,
        row.revision,
        row.data,
      );
    db.close();
    const snapshot = () => {
      const read = new DatabaseSync(join(home, "rooms.sqlite"), { readOnly: true });
      try {
        return read
          .prepare("SELECT roomId,revision,data FROM room_model_policies ORDER BY roomId")
          .all()
          .map((row) => ({ ...row }));
      } finally {
        read.close();
      }
    };
    const before = snapshot();
    // Reopening, listing and choosing models, even where the saved list excludes the model, touch nothing.
    store = new RoomStore(home);
    assert.equal(
      chooseModel("peer", "claude", catalogs.claude, "claude-opus-5-5", "xhigh").model,
      "claude-opus-5-5",
    );
    store.close();
    assert.deepEqual(snapshot(), before);
  } finally {
    try {
      store.close();
    } catch {
      // already closed by the test body
    }
  }
});
