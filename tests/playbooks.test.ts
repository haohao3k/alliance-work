import assert from "node:assert/strict";
import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { test } from "node:test";
import { loadManifest, prepareProfiles, projectRoot, verifyProfile } from "../scripts/profiles.mjs";
import { temporary } from "./temp";

const executables = {
  codex: "/usr/bin/false",
  claude: "/usr/bin/false",
  pi: "/usr/bin/false",
};
async function fixture() {
  const directory = await temporary("alliance-playbooks-");
  const root = join(directory, "source");
  await cp(join(projectRoot, "room"), join(root, "room"), { recursive: true });
  const options = {
    home: join(directory, "home"),
    isolatedRoot: join(directory, "roles"),
    root,
    executables,
  };
  return { directory, root, options };
}

test("bundled playbooks reach their intended roles with usable references and notices", async () => {
  const f = await fixture();
  const manifest = await prepareProfiles(f.options);
  const catalog = JSON.parse(await readFile(join(f.root, "room/skills.json"), "utf8"));
  const assigned: [string, string[]][] = Object.entries(catalog.skills);
  for (const profile of Object.values(manifest.profiles)) {
    const names = profile.skillDirectories.map((path) => basename(path));
    assert.deepEqual(
      [...names].sort(),
      assigned
        .filter(([, roles]) => roles.includes(profile.role))
        .map(([name]) => name)
        .sort(),
      `${profile.harness}/${profile.role}`,
    );
    for (const name of names.filter((name) =>
      ["alliance-test-audit", "alliance-blast-radius", "alliance-friction"].includes(name),
    )) {
      for (const file of [
        "SKILL.md",
        "NOTICE.md",
        ...(name === "alliance-friction" ? ["LICENSE-APACHE-2.0.txt"] : []),
      ])
        assert.deepEqual(
          await readFile(join(profile.home, "skills", name, file)),
          await readFile(join(f.root, "room/skills", name, file)),
        );
    }
    if (names.includes("alliance-test-audit"))
      assert.deepEqual(
        await readFile(join(profile.home, "skills/alliance-test-audit/references/audit.md")),
        await readFile(join(f.root, "room/skills/alliance-test-audit/references/audit.md")),
      );
    if (profile.harness === "pi")
      assert.deepEqual(profile.skillEntries.map((path) => basename(join(path, ".."))).sort(), names.sort());
    await verifyProfile(profile);
  }
});

test("the Supervisor observes and corrects; briefs belong to HQ and the Lead, the Lens brief to the Lead", async () => {
  const f = await fixture();
  const manifest = await prepareProfiles(f.options);
  const skills = (role: string) =>
    new Set(manifest.profiles[`codex-${role}`].skillDirectories.map((path) => basename(path)));
  assert.deepEqual([...skills("supervisor")], ["alliance-friction"]);
  assert(skills("hq").has("alliance-write-brief") && skills("lead").has("alliance-write-brief"));
  assert(skills("lead").has("alliance-lens"));
  assert(skills("hq").has("alliance-lens"), "HQ calls Lenses directly");
  for (const role of ["peer", "lens", "supervisor"]) assert(!skills(role).has("alliance-write-brief"), role);
  for (const profile of Object.values(manifest.profiles).filter((p) => p.role === "supervisor"))
    assert(
      profile.skillDirectories.some((path) => basename(path) === "alliance-friction"),
      `${profile.harness} supervisor`,
    );
});

test("playbook refresh removes only owned assets and rollback keeps pre-catalog discovery", async () => {
  const f = await fixture();
  const catalogPath = join(f.root, "room/skills.json");
  const catalog = JSON.parse(await readFile(catalogPath, "utf8"));
  const first = await prepareProfiles(f.options);
  for (const profile of Object.values(first.profiles)) await verifyProfile(profile);
  catalog.skills["alliance-friction"] = ["hq"];
  await writeFile(catalogPath, JSON.stringify(catalog));
  const refreshed = await prepareProfiles(f.options);
  for (const role of ["supervisor", "lead"]) {
    const profile = refreshed.profiles[`codex-${role}`];
    assert(!profile.skillDirectories.some((path) => basename(path) === "alliance-friction"));
    await assert.rejects(readFile(join(profile.home, "skills/alliance-friction/SKILL.md")), {
      code: "ENOENT",
    });
    await verifyProfile(profile);
  }
  const changed = join(first.profiles["codex-hq"].home, "skills/alliance-friction/NOTICE.md");
  await writeFile(changed, "Operator-owned revision\n");
  catalog.skills["alliance-friction"] = ["supervisor"];
  await writeFile(catalogPath, JSON.stringify(catalog));
  await assert.rejects(prepareProfiles(f.options), /modified managed file/);
  assert.equal(await readFile(changed, "utf8"), "Operator-owned revision\n");
  assert.deepEqual(await loadManifest(f.options.home), refreshed);
  await writeFile(changed, await readFile(join(f.root, "room/skills/alliance-friction/NOTICE.md")));
  // An older source has no catalog or new playbooks; today's installer must restore exactly that
  // source's former all-role local skill assembly.
  await rm(catalogPath);
  for (const name of ["alliance-test-audit", "alliance-blast-radius", "alliance-friction"])
    await rm(join(f.root, "room/skills", name), { recursive: true });
  const rolledBack = await prepareProfiles(f.options);
  for (const profile of Object.values(rolledBack.profiles)) {
    assert(profile.skillDirectories.some((path) => basename(path) === "alliance-write-brief"));
    assert(
      !profile.skillDirectories.some((path) => /alliance-(test-audit|blast-radius|friction)$/.test(path)),
    );
    await verifyProfile(profile);
  }
});

test("playbook generation rejects a skill the catalog does not route before writing a profile", async () => {
  const f = await fixture();
  await mkdir(join(f.root, "room/skills/accidental"));
  await writeFile(
    join(f.root, "room/skills/accidental/SKILL.md"),
    "---\nname: accidental\ndescription: Must be routed explicitly.\n---\n",
  );
  await assert.rejects(prepareProfiles(f.options), /catalog/);
  await assert.rejects(readFile(join(f.options.home, "profiles.json")), { code: "ENOENT" });
});

test("bundled policies and skills enforce SLP intent binding, traceability, and anomaly-driven governance", async () => {
  const read = (rel: string) => readFile(join(projectRoot, rel), "utf8");
  const [brief, duties, laws, supervisor, routing] = await Promise.all([
    read("room/skills/alliance-write-brief/SKILL.md"),
    read("room/policies/owner-duties.md"),
    read("room/policies/engineering-laws.md"),
    read("room/roles/supervisor.md"),
    read("room/model-routing.md"),
  ]);
  // Briefs must treat Human-stated constraints/technologies as binding, never casually revisable.
  assert.doesNotMatch(brief, /candidate its owner may revise/i);
  assert.match(brief, /Constraints \(binding\)/);
  assert.match(brief, /Choices \(revisable\)/);
  assert.match(brief, /explicit Human sign-off/);
  // Owner duties close the requirement-table contract referenced by regrounding() and enforce primary-source & loop discipline.
  assert.match(duties, /requirement table/i);
  assert.match(duties, /primary artifacts/i);
  assert.match(duties, /reproduced P0\/P1/);
  assert.match(duties, /2 compactions/);
  // Engineering laws enforce honest denominators, upfront blinding disclosure, real behavior over mocks, and current compaction recovery.
  assert.match(laws, /numerator, denominator/i);
  assert.match(laws, /weak-blinding/i);
  assert.match(laws, /HTTP-200 placeholder/i);
  assert.doesNotMatch(laws, /no universal compaction callback/i);
  // Supervisor is anomaly-driven and avoids mid-turn steering except active harm/infinite loop.
  assert.match(supervisor, /anomaly-driven/i);
  assert.match(supervisor, /Never steer a running agent mid-turn/i);
  // Model routing documents high effort floor for HQ, Lead, and Lens.
  assert.match(routing, /`hq`, `lead`, and `lens` default to \*\*`high`\*\*/);
});
