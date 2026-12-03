import assert from "node:assert/strict";
import { chmod, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { resolveCodex } from "../scripts/executables.mjs";
import { doctor, findExecutable } from "../scripts/maintenance.mjs";
import { prepareProfiles } from "../scripts/profiles.mjs";
import { CODEX_MIN_VERSION } from "../shared/role-tools.mjs";
import { temporary } from "./temp";

// Versions far above any real Codex, so a codex installed on the machine running the test never wins.
async function shim(dir: string, name: string, body: string) {
  await mkdir(dir, { recursive: true });
  const path = join(dir, name);
  await writeFile(path, `#!/bin/sh\n${body}\n`);
  await chmod(path, 0o755);
  return path;
}
const reports = (version: string) => `echo "codex-cli ${version}"`;
const env = (...dirs: string[]) => ({ PATH: dirs.join(":") });

async function fixture() {
  const root = await temporary("alliance-codex-select-");
  return { root, home: join(root, "home"), dir: (name: string) => join(root, name) };
}

test("the newest codex on the search path wins, whatever the PATH order", async () => {
  const f = await fixture();
  const old = await shim(f.dir("first"), "codex", reports("98.1.0"));
  const newest = await shim(f.dir("second"), "codex", reports("98.10.0"));
  assert.equal(
    (await resolveCodex(f.home, { env: env(f.dir("first"), f.dir("second")) })).executable,
    newest,
  );
  assert.equal(
    (await resolveCodex(f.home, { env: env(f.dir("second"), f.dir("first")) })).executable,
    newest,
  );
  assert.notEqual(newest, old);
});

test("a codex pinned in the Alliance home wins over a newer one, and a missing pin is an error", async () => {
  const f = await fixture();
  await shim(f.dir("new"), "codex", reports("98.9.0"));
  const pinned = await shim(f.dir("pin"), "codex", reports("98.1.0"));
  await mkdir(f.home, { recursive: true });
  await writeFile(join(f.home, "executables.json"), JSON.stringify({ codex: pinned }));
  const chosen = await resolveCodex(f.home, { env: env(f.dir("new")) });
  assert.equal(chosen.executable, pinned);
  assert.equal(chosen.pinned, true);
  await writeFile(join(f.home, "executables.json"), JSON.stringify({ codex: join(f.dir("pin"), "gone") }));
  await assert.rejects(resolveCodex(f.home, { env: env(f.dir("new")) }), /executables\.json/);
});

test("an update never replaces the recorded codex with an older or equal one", async () => {
  const f = await fixture();
  const recorded = await shim(f.dir("recorded"), "codex", reports("98.5.0"));
  const equal = await shim(f.dir("equal"), "codex", reports("98.5.0"));
  const older = await shim(f.dir("older"), "codex", reports("98.1.0"));
  await prepareProfiles({
    home: f.home,
    isolatedRoot: join(f.root, "profiles"),
    executables: { codex: recorded, claude: "/usr/bin/false", pi: "/usr/bin/false" },
  });
  const chosen = await resolveCodex(f.home, { env: env(f.dir("older"), f.dir("equal")) });
  assert.equal(chosen.executable, recorded);
  assert.notEqual(chosen.executable, equal);
  assert.notEqual(chosen.executable, older);
  const newer = await shim(f.dir("newer"), "codex", reports("98.6.0"));
  assert.equal((await resolveCodex(f.home, { env: env(f.dir("older"), f.dir("newer")) })).executable, newer);
});

test("a codex whose --version fails or hangs is skipped", async () => {
  const f = await fixture();
  await shim(f.dir("broken"), "codex", "exit 3");
  await shim(f.dir("hung"), "codex", "sleep 30");
  const good = await shim(f.dir("good"), "codex", reports("98.1.0"));
  const chosen = await resolveCodex(f.home, {
    env: env(f.dir("broken"), f.dir("hung"), f.dir("good")),
    timeout: 5000,
  });
  assert.equal(chosen.executable, good);
});

test("doctor warns about a codex below the minimum without failing that check", async () => {
  const f = await fixture();
  const old = await shim(f.dir("old"), "codex", reports("0.162.1"));
  await prepareProfiles({
    home: f.home,
    isolatedRoot: join(f.root, "profiles"),
    executables: { codex: old, claude: "/usr/bin/false", pi: "/usr/bin/false" },
  });
  type Finding = { check: string; ok: boolean; version?: string | null; required?: string; warning?: string };
  const findings = (await doctor(f.home)).findings as Finding[];
  const finding = findings.find((entry) => entry.check === "codex-version");
  assert.ok(finding);
  assert.equal(finding.ok, true, "advice only: it never fails doctor or blocks an update");
  assert.equal(finding.version, "0.162.1");
  assert.equal(finding.required, CODEX_MIN_VERSION);
  for (const part of [old, "0.162.1", CODEX_MIN_VERSION, "npm i -g @openai/codex@latest", "setup --refresh"])
    assert.ok(finding.warning?.includes(part), `the warning names ${part}`);
});

test("claude keeps the first copy on PATH, whatever its version", async () => {
  const f = await fixture();
  const first = await shim(f.dir("first"), "claude", reports("1.0.0"));
  await shim(f.dir("second"), "claude", reports("9.0.0"));
  const before = process.env.PATH;
  process.env.PATH = [f.dir("first"), f.dir("second")].join(":");
  try {
    assert.equal(await findExecutable("claude"), first);
    await assert.rejects(findExecutable("pi"), /missing from PATH/);
  } finally {
    process.env.PATH = before;
  }
});
