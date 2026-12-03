import assert from "node:assert/strict";
import { cp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { inspectCapabilities } from "../scripts/capabilities.mjs";
import { projectRoot } from "../scripts/profiles.mjs";
import { processIdentity } from "../server/process-check.mjs";
import { acceptanceLabel, ownerState } from "../shared/operations";
import { temporary } from "./temp";

test("ownerState, acceptanceLabel, and processIdentity preserve operational invariants", async () => {
  const selfId = await processIdentity(process.pid);
  assert.ok(selfId?.includes(String(process.pid)));
  assert.equal(await processIdentity(0), null);
  assert.equal(ownerState("gone", []).ownerStatus, "needs-owner");
  assert.equal(
    ownerState("a", [{ id: "a", title: "Lead", archived: true, status: "idle" }]).ownerStatus,
    "needs-owner",
  );
  assert.equal(acceptanceLabel({ decision: "accepted", kind: "analysis" }), "Accepted analysis");
  assert.equal(
    acceptanceLabel({ decision: "open", lastOutcome: "completed" }),
    "Turn finished · awaiting acceptance",
  );
});

test("capability checks reject missing coverage and modified pinned runtime bytes", async () => {
  const root = await temporary("alliance-capabilities-");
  for (const path of [
    "package.json",
    "package-lock.json",
    "paseo-plugin.json",
    "index.server.ts",
    "index.client.tsx",
    "scripts",
    "server",
    "shared",
    "client",
    "room",
    ".alliance",
  ])
    await cp(join(projectRoot, path), join(root, path), { recursive: true });
  const baseline = await inspectCapabilities(root);
  assert.equal(baseline.ok, true);
  assert.equal((await inspectCapabilities(root, baseline.sourceDigest)).ok, true);
  await writeFile(join(root, "server/watcher.ts"), "changed runtime");
  assert.equal((await inspectCapabilities(root, baseline.sourceDigest)).ok, false);
  await rm(join(root, "server/obligations.ts"));
  assert.equal((await inspectCapabilities(root)).capabilities["durable-obligations"], false);
});
