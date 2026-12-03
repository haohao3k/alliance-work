import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { AllianceRuntime, type SchedulerClient } from "../server/runtime";
import { temporary } from "./temp";

const ITEM = "rs_09a0ba673f8749a7016afc274535b087d0b33f4b390b83574f";
const error = JSON.stringify({
  type: "error",
  error: {
    message: `The encrypted content for item ${ITEM} could not be verified. Reason: Encrypted content could not be decrypted or parsed.`,
    type: "invalid_request_error",
    code: "invalid_encrypted_content",
  },
  status: 400,
});
const rollout = [
  { type: "session_meta", payload: { id: "t" } },
  { type: "response_item", payload: { type: "message", role: "user", content: "hi" } },
  { type: "response_item", payload: { type: "reasoning", id: ITEM, encrypted_content: "AAAA" } },
]
  .map((r) => JSON.stringify(r))
  .join("\n");

async function fixture() {
  const home = await temporary("alliance-codex-repair-");
  const codexHome = join(home, "codex-peer");
  await mkdir(join(codexHome, "sessions/2026/11/17"), { recursive: true });
  const path = join(
    codexHome,
    "sessions/2026/11/17/rollout-2026-11-17T10-00-00-01a1e8f9-3d2a-7702-95d0-cdb8e564a64e.jsonl",
  );
  await writeFile(path, rollout);
  await writeFile(
    join(home, "profiles.json"),
    JSON.stringify({
      home,
      root: home,
      profiles: { "codex-peer": { id: "codex-peer", harness: "codex", role: "peer", home: codexHome } },
    }),
  );
  const api = {
    agents: {
      list: async () => ({ entries: [] }),
      ref: () => ({
        refresh: async () => ({
          agent: { status: "idle", archivedAt: null, activeTurn: null, pendingPermissions: [], updatedAt: 1 },
        }),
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
  const member = (id: string, role: string, provider: string, parentId: string | null) =>
    runtime.store.saveMember({
      id,
      provider,
      parentId,
      role,
      roomId: "room",
      assignment: "brief.md",
      decision: "open",
      decisionEvidence: null,
      lastTurnId: null,
      lastOutcome: null,
      resultPath: null,
      launchKey: null,
      launchHash: null,
    } as never);
  member("lead", "lead", "alliance-claude-lead", null);
  member("w", "peer", "alliance-codex-peer", "lead");
  return {
    runtime,
    path,
    api,
    agent: {
      id: "w",
      provider: "alliance-codex-peer",
      cwd: home,
      workspaceId: "w",
      parentAgentId: "lead",
      title: null,
    },
  };
}

const fail = (f: Awaited<ReturnType<typeof fixture>>, turnId: string) =>
  f.runtime
    .endTurn(f.agent, turnId, { kind: "failed", error: { message: error } }, f.api as never)
    .catch(() => {});

test("a Codex turn that fails on invalid_encrypted_content has its reasoning stripped once, original kept", async (t) => {
  const f = await fixture();
  t.after(() => f.runtime.close());
  await fail(f, "turn-1");
  assert.ok(!(await readFile(f.path, "utf8")).includes("reasoning"));
  assert.equal(await readFile(`${f.path}.orig`, "utf8"), rollout);
  assert.equal(f.runtime.store.member("w")?.codexRepair?.dropped, 1);
  assert.equal(f.runtime.store.member("w")?.codexRepair?.stuck, undefined);
  assert.equal(f.runtime.store.observerDigests().length, 0, "the first failure needs nobody");
});

test("the same failure again stops its retries and records the stuck repair on the member, without a notice", async (t) => {
  const f = await fixture();
  t.after(() => f.runtime.close());
  await fail(f, "turn-1");
  await fail(f, "turn-2");
  const record = f.runtime.store.member("w")?.codexRepair;
  assert.equal(record?.stuck, true);
  assert.equal(record?.item, ITEM);
  assert.equal(f.runtime.store.observerDigests().length, 0, "status shows it; no notice is queued");
  await fail(f, "turn-3");
  assert.equal(f.runtime.store.observerDigests().length, 0);
});

test("a failure of any other kind leaves the rollout alone", async (t) => {
  const f = await fixture();
  t.after(() => f.runtime.close());
  await f.runtime
    .endTurn(
      f.agent,
      "turn-1",
      { kind: "failed", error: { message: "unexpected status 401 Unauthorized" } },
      f.api as never,
    )
    .catch(() => {});
  assert.equal(await readFile(f.path, "utf8"), rollout);
  assert.equal(f.runtime.store.member("w")?.codexRepair, undefined);
});
