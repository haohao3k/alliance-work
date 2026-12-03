import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { localCredential } from "../scripts/command-client.mjs";

test("localCredential reads the daemon home's token on every call and ignores malformed files", () => {
  const home = mkdtempSync(join(tmpdir(), "alliance-local-credential-"));
  const read = localCredential(home);
  assert.ok(read);
  assert.equal(read(), undefined, "no file yet");
  const first = "a".repeat(43);
  writeFileSync(join(home, "local-credential"), `${first}\n`);
  assert.equal(read(), first);
  const rotated = "B_-".repeat(14) + "c";
  writeFileSync(join(home, "local-credential"), rotated);
  assert.equal(read(), rotated, "a daemon restart rotates the token");
  writeFileSync(join(home, "local-credential"), "short");
  assert.equal(read(), undefined);
  assert.equal(localCredential(undefined), undefined);
});
