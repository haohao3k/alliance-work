import assert from "node:assert/strict";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { findExecutable } from "../scripts/maintenance.mjs";
import { prepareProfiles } from "../scripts/profiles.mjs";
import { allianceProvider } from "../server/runtime";

test("an opted-in Devin peer is a native ACP room member with its own persistent rule", {
  skip: process.platform !== "darwin",
}, async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "devin-role-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, "alliance");
  const manifest = await prepareProfiles({
    home,
    isolatedRoot: join(root, "roles"),
    executables: {
      codex: process.execPath,
      claude: process.execPath,
      pi: process.execPath,
      devin: process.execPath,
    },
  });
  const peer = manifest.profiles["devin-peer"];
  assert.ok(peer, "explicit executable must enable the peer profile");
  assert.deepEqual(allianceProvider("alliance-devin-peer"), {
    harness: "devin",
    role: "peer",
    id: "devin-peer",
  });
  const providers = JSON.parse(await readFile(join(home, "providers.json"), "utf8"));
  assert.equal(providers["alliance-devin-peer"].extends, "acp");
  assert.equal(providers["alliance-devin-peer"].command.at(-1), "acp");
  assert.equal(
    await readFile(join(peer.osHome, ".config/devin/AGENTS.md"), "utf8"),
    await readFile(join(peer.home, "root-instructions.md"), "utf8"),
  );
});

test("compaction restores one member's full role on its next prompt, using durable hook state", async (t) => {
  const { writeFile } = await import("node:fs/promises");
  const { devinHook } = await import("../scripts/devin-context-hook.mjs");
  const state = await realpath(await mkdtemp(join(tmpdir(), "devin-compact-")));
  t.after(() => rm(state, { recursive: true, force: true }));
  const role = join(state, "role.md");
  const room = join(state, "room.md");
  await writeFile(role, "Unique assigned duty");
  await writeFile(room, "Unique room mission");
  const env = {
    XDG_STATE_HOME: state,
    PASEO_AGENT_ID: "first",
    ALLIANCE_BOUND_ROOM: "room",
    ALLIANCE_ROLE: "peer",
    ALLIANCE_DEVIN_RULE: role,
    ALLIANCE_DEVIN_CONTEXT: room,
  };
  const event = (name: string, id = "session-1") => ({ hook_event_name: name, session_id: id });
  const turn = event("UserPromptSubmit");
  assert.match(
    (await devinHook(event("SessionStart"), env))!.hookSpecificOutput.additionalContext,
    /Unique room mission/,
  );
  assert.equal(await devinHook(turn, env), undefined);
  await devinHook(event("PostCompaction"), env);
  assert.equal(await devinHook(turn, { ...env, PASEO_AGENT_ID: "other" }), undefined);
  assert.equal(await devinHook(event("UserPromptSubmit", "other"), env), undefined);
  const restored = await devinHook(turn, env);
  assert.match(restored!.hookSpecificOutput.additionalContext, /Unique assigned duty/);
  assert.match(restored!.hookSpecificOutput.additionalContext, /Unique room mission/);
  assert.equal(await devinHook(turn, env), undefined);
  assert.match(
    (await devinHook({ ...event("SessionStart"), source: "resume" }, env))!.hookSpecificOutput
      .additionalContext,
    /Unique room mission/,
  );
});

test("Devin CLI discovers the Peer rule and only selected project skills in the shared checkout", {
  skip: process.env.ALLIANCE_NATIVE_TESTS !== "1" || process.platform !== "darwin",
}, async (t) => {
  const { execFileSync } = await import("node:child_process");
  const { mkdir, writeFile } = await import("node:fs/promises");
  const { launchPlan } = await import("../scripts/launch.mjs");
  const binary = process.env.ALLIANCE_TEST_DEVIN ?? (await findExecutable("devin").catch(() => null));
  if (!binary)
    return t.skip("Set ALLIANCE_TEST_DEVIN to the native CLI path to exercise this optional harness");
  const root = await realpath(await mkdtemp(join(tmpdir(), "devin-native-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cwd = join(root, "workspace"),
    home = join(root, "home");
  for (const [source, name] of [
    [".agents", "selected"],
    [".agents", "unselected"],
    [".devin", "unmanaged"],
  ]) {
    const path = join(cwd, source, "skills", name);
    await mkdir(path, { recursive: true });
    await writeFile(
      join(path, "SKILL.md"),
      `---\nname: ${name}\ndescription: Catalog test\n---\nLook up ${name}.\n`,
    );
  }
  await mkdir(join(cwd, ".alliance"));
  await writeFile(
    join(cwd, ".alliance/skills.json"),
    JSON.stringify({ version: 1, skills: [".agents/skills/selected"] }),
  );
  const m = await prepareProfiles({
    home,
    isolatedRoot: join(root, "roles"),
    executables: { codex: process.execPath, claude: process.execPath, pi: process.execPath, devin: binary },
  });
  for (const role of ["peer", "lead", "supervisor"]) {
    const id = "devin-" + role;
    const native = async (args: string[]) => {
      const p = await launchPlan(home, id, args, { PATH: process.env.PATH }, cwd);
      return execFileSync(p.executable, p.args, { env: p.env, cwd, encoding: "utf8", timeout: 10000 });
    };
    const rules = await native(["rules", "show", "AGENTS"]);
    assert.ok(
      rules.includes((await readFile(join(m.profiles[id].home, "root-instructions.md"), "utf8")).trim()),
    );
    const skills = await native(["skills", "list"]);
    assert.match(skills, /\/selected \[/);
    assert.doesNotMatch(skills, /\/(unselected|unmanaged) \[/);
  }
});
