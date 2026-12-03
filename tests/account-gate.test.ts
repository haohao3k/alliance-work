import assert from "node:assert/strict";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import {
  AccountGate,
  GATE_FILE,
  GateError,
  GRANT_IDLE_MS,
  GRANT_MAX_MS,
  LOCKOUT_MS,
  MAX_FAILURES,
} from "../server/account-gate";
import { changePassphrase, createPassphrase } from "../server/account-gate-store.mjs";
import { temporary } from "./temp";

const PASS = "correct horse battery";
async function fixture({ configured = true } = {}) {
  const home = await temporary("alliance-gate-");
  let now = Date.parse("2026-11-17T12:00:00Z");
  if (configured) await createPassphrase(home, PASS, now);
  const gate = new AccountGate(home, () => now);
  return {
    home,
    gate,
    at: () => now,
    advance: (ms: number) => {
      now += ms;
    },
  };
}
const refused = (promise: Promise<unknown>, code: string) =>
  assert.rejects(promise, (error: unknown) => error instanceof GateError && error.code === code);

test("with no passphrase set everything is refused, and nothing over RPC can set one", async () => {
  const { gate } = await fixture({ configured: false });
  await refused(gate.unlock(PASS), "not-configured");
  await refused(gate.unlock(""), "not-configured");
  await refused(gate.require(undefined), "no-grant");
  await refused(gate.require("x".repeat(43)), "no-grant");
  const status = await gate.status();
  assert.equal(status.configured, false);
  assert.equal(status.setCommand, "alliance-work accounts set-passphrase");
  assert.ok(!("setup" in gate), "the gate offers no way to set the first passphrase");
});

test("nothing mutating passes without a grant, whatever the caller", async () => {
  const { gate } = await fixture();
  await refused(gate.require(undefined), "no-grant");
  await refused(gate.require("x".repeat(43)), "no-grant");
  const { grant } = await gate.unlock(PASS);
  await gate.require(grant);
  await refused(gate.require(`${grant.slice(0, -1)}${grant.endsWith("A") ? "B" : "A"}`), "no-grant");
});

test("the passphrase is stored only as an owner-only hash and the set time is shown", async () => {
  const { home, gate } = await fixture();
  const status = await gate.status();
  assert.equal(status.setAt, "2026-11-17T12:00:00.000Z");
  assert.match(status.resetHint, /alliance-work accounts gate reset/);
  const path = join(home, GATE_FILE);
  assert.equal((await stat(path)).mode & 0o077, 0);
  const body = await readFile(path, "utf8");
  assert.ok(!body.includes(PASS));
  assert.match(JSON.parse(body).hash, /^[A-Za-z0-9+/=]{80,}$/);
});

test("the first passphrase cannot replace an existing one; changing it needs the old one and ends every grant", async () => {
  const { home, gate, at } = await fixture();
  await assert.rejects(createPassphrase(home, "another long passphrase", at()), /already set/);
  await assert.rejects(
    changePassphrase(home, "wrong wrong wrong", "a brand new passphrase", at()),
    /Wrong passphrase/,
  );
  const { grant } = await gate.unlock(PASS);
  await changePassphrase(home, PASS, "a brand new passphrase", at());
  await refused(gate.require(grant), "no-grant");
  await refused(gate.unlock(PASS), "wrong-passphrase");
  await gate.require((await gate.unlock("a brand new passphrase")).grant);
});

test("short passphrases are refused", async () => {
  const home = await temporary("alliance-gate-");
  await assert.rejects(createPassphrase(home, "short"), /at least 10/);
});

test("a grant expires after 10 idle minutes, renews with use, and ends after 30 minutes absolute", async () => {
  const { gate, advance } = await fixture();
  const { grant } = await gate.unlock(PASS);
  for (let i = 0; i < 3; i++) {
    advance(9 * 60_000);
    await gate.require(grant);
  }
  advance(GRANT_MAX_MS - 27 * 60_000 + 1000);
  await refused(gate.require(grant), "no-grant");
  const second = await gate.unlock(PASS);
  advance(GRANT_IDLE_MS + 1);
  await refused(gate.require(second.grant), "no-grant");
});

test("five wrong passphrases lock unlocking for 15 minutes, even for the right one", async () => {
  const { gate, advance } = await fixture();
  for (let i = 0; i < MAX_FAILURES - 1; i++) await refused(gate.unlock("nope nope nope"), "wrong-passphrase");
  await refused(gate.unlock("nope nope nope"), "locked-out");
  await refused(gate.unlock(PASS), "locked-out");
  assert.ok(((await gate.status()).lockedUntil ?? 0) > 0);
  advance(LOCKOUT_MS + 1000);
  assert.equal((await gate.status()).lockedUntil, null);
  await gate.require((await gate.unlock(PASS)).grant);
});

test("reset on the host forgets the passphrase and kills every live grant", async () => {
  const { gate, home, at } = await fixture();
  const { grant } = await gate.unlock(PASS);
  await gate.reset();
  await refused(gate.require(grant), "no-grant");
  assert.equal((await gate.status()).configured, false);
  await createPassphrase(home, "a different passphrase", at());
  await refused(gate.require(grant), "no-grant");
  await gate.require((await gate.unlock("a different passphrase")).grant);
});

test("lock ends a grant at once", async () => {
  const { gate } = await fixture();
  const { grant } = await gate.unlock(PASS);
  gate.lock(grant);
  await refused(gate.require(grant), "no-grant");
});
