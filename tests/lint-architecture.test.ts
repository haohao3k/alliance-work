import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { temporary } from "./temp";

const execFileAsync = promisify(execFile);
const root = resolve(import.meta.dirname, "..");
const biomeBin = join(root, "node_modules", ".bin", "biome");

async function lintProbe(sandbox: string, relPath: string, code: string) {
  const full = join(sandbox, relPath);
  await mkdir(dirname(full), { recursive: true });
  await writeFile(full, code);
  try {
    const { stdout, stderr } = await execFileAsync(biomeBin, ["lint", "--error-on-warnings", full], {
      cwd: sandbox,
      timeout: 15000,
    });
    return { code: 0, output: `${stdout}\n${stderr}` };
  } catch (error) {
    const err = error as { code?: number; stdout?: string; stderr?: string };
    return { code: err.code ?? 1, output: `${err.stdout ?? ""}\n${err.stderr ?? ""}` };
  }
}

test("Commit 5: package.json check runs zero-warning Biome lint and module boundaries forbid cross-layer imports", async () => {
  const pkg = JSON.parse(await readFile(join(root, "package.json"), "utf8")) as {
    scripts: Record<string, string>;
  };
  assert.match(pkg.scripts.lint ?? "", /biome check .*--error-on-warnings/);
  assert.match(pkg.scripts.check ?? "", /\bnpm run lint\b/);

  // Whole-repo zero-warning check passes cleanly.
  const { stdout, stderr } = await execFileAsync(biomeBin, ["check", "--error-on-warnings", "."], {
    cwd: root,
    timeout: 30000,
  });
  assert.doesNotMatch(`${stdout}\n${stderr}`, /Found \d+ warning/);

  // Test the tracked biome.json in an isolated temp sandbox.
  const sandbox = await temporary("alliance-c5-lint-");
  await copyFile(join(root, "biome.json"), join(sandbox, "biome.json"));

  // Allowed: client importing from shared.
  const allowedClient = await lintProbe(
    sandbox,
    "client/probe-ok.tsx",
    'import { Role } from "../shared/contracts";\nexport const x = Role;\n',
  );
  assert.equal(allowedClient.code, 0, allowedClient.output);

  // Forbidden: client importing from server or scripts; shared importing from server, client, or scripts.
  for (const [idx, [vpath, badImport, expectedHint]] of (
    [
      ["client/probe-1.tsx", "../server/store", /shared\/\* only/],
      ["client/probe-2.tsx", "../scripts/cli.mjs", /shared\/\* only/],
      ["index.client.tsx", "./server/store", /shared\/\* only/],
      ["shared/probe-1.ts", "../server/store", /environment-neutral/],
      ["shared/probe-2.ts", "../client/rooms", /environment-neutral/],
      ["shared/probe-3.ts", "../scripts/cli.mjs", /environment-neutral/],
    ] as const
  ).entries()) {
    const res = await lintProbe(
      sandbox,
      vpath,
      `import * as bad from "${badImport}";\nexport const y${idx} = bad;\n`,
    );
    assert.notEqual(res.code, 0, `${vpath} -> ${badImport} must fail lint`);
    assert.match(res.output, expectedHint, `${vpath} -> ${badImport} must print actionable boundary hint`);
  }
});
