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

test("the Supervisor audits Radar ledgers read-only; briefs belong to Director/HQ and Lead, Decision-Radar reaches Lens", async () => {
  const f = await fixture();
  const manifest = await prepareProfiles(f.options);
  const skills = (role: string) =>
    new Set(manifest.profiles[`codex-${role}`].skillDirectories.map((path) => basename(path)));
  assert.deepEqual([...skills("supervisor")].sort(), [
    "alliance-decision-radar",
    "alliance-friction",
    "alliance-room-radar",
  ]);
  assert(skills("director").has("alliance-write-brief") && skills("lead").has("alliance-write-brief"));
  assert(skills("hq").has("alliance-write-brief"), "legacy HQ retains coordinator briefs");
  assert(skills("lead").has("alliance-lens"));
  assert(
    skills("director").has("alliance-lens") && skills("hq").has("alliance-lens"),
    "Director/HQ call Lenses directly",
  );
  assert(skills("director").has("alliance-room-radar") && skills("lead").has("alliance-room-radar"));
  assert(skills("lens").has("alliance-decision-radar") && !skills("lens").has("alliance-room-radar"));
  for (const role of ["peer", "lens", "supervisor"]) assert(!skills(role).has("alliance-write-brief"), role);
  for (const profile of Object.values(manifest.profiles).filter((p) => p.role === "supervisor"))
    for (const expected of ["alliance-friction", "alliance-room-radar", "alliance-decision-radar"])
      assert(
        profile.skillDirectories.some((path) => basename(path) === expected),
        `${profile.harness} supervisor missing ${expected}`,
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
  for (const name of [
    "alliance-test-audit",
    "alliance-blast-radius",
    "alliance-friction",
    "alliance-room-radar",
    "alliance-decision-radar",
  ])
    await rm(join(f.root, "room/skills", name), { recursive: true });
  const rolledBack = await prepareProfiles(f.options);
  for (const profile of Object.values(rolledBack.profiles)) {
    assert(profile.skillDirectories.some((path) => basename(path) === "alliance-write-brief"));
    assert(
      !profile.skillDirectories.some((path) =>
        /alliance-(test-audit|blast-radius|friction|room-radar|decision-radar)$/.test(path),
      ),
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
  // Supervisor is strictly read-only, never auto-spawned, anomaly-driven/on-demand, and never steers workers.
  assert.match(supervisor, /anomaly-driven/i);
  assert.match(supervisor, /never auto-spawned/i);
  assert.match(supervisor, /Never steer a running agent mid-turn/i);
  assert.match(supervisor, /radar\/events\.jsonl/);
  // Model routing documents high effort floor for Director (legacy HQ), Lead, and Lens.
  assert.match(routing, /`director` \(legacy `hq`\), `lead`, and `lens` default to \*\*`high`\*\*/);
});

test("Director and legacy HQ prompts enforce Human Communication Contract, singleton topology, and Radar skills carry exact 20+11 checks and 2 invariants", async () => {
  const read = (rel: string) => readFile(join(projectRoot, rel), "utf8");
  const [director, hq, lead, friction, roomRadar, decisionRadar, routingJsonRaw] = await Promise.all([
    read("room/roles/director.md"),
    read("room/roles/hq.md"),
    read("room/roles/lead.md"),
    read("room/skills/alliance-friction/SKILL.md"),
    read("room/skills/alliance-room-radar/SKILL.md"),
    read("room/skills/alliance-decision-radar/SKILL.md"),
    read("room/routing.json"),
  ]);

  // Human Communication Contract in both Director and legacy HQ prompts.
  for (const [label, text] of [
    ["director.md", director],
    ["hq.md", hq],
  ] as const) {
    assert.match(text, /10 lines/i, `${label} must cap reports at 10 lines`);
    assert.match(text, /--verbose/, `${label} must forbid raw hashes unless --verbose`);
    assert.match(text, /cosplay giải trình dài dòng/, `${label} must forbid verbose self-justifications`);
    assert.match(
      text,
      /\.alliance-work\/reports\//,
      `${label} must route deep logs to .alliance-work/reports/`,
    );
    assert.match(text, /Status/i, `${label} must require Status`);
    assert.match(text, /Verification result/i, `${label} must require Verification result`);
    assert.match(text, /Decision \/ action needed from Human/i, `${label} must require Decision/action`);
    assert.match(text, /Never auto-spawn Supervisor/i, `${label} must forbid auto-spawning Supervisor`);
    assert.match(text, /\[Caller: poke\]/, `${label} must document Poke caller contract`);
    assert.match(text, /human_tradeoff_required/, `${label} must document Poke JSON schema`);
    assert.match(text, /--override-radar/, `${label} must document critical Radar hard-block override`);
    assert.match(text, /obligations list/, `${label} must document active-only obligations list`);
  }
  assert.match(lead, /1 live Lead per repo/i);
  assert.match(friction, /radar\/events\.jsonl/);
  assert.match(friction, /zero-steer/i);

  // Room-Radar: all 20 checks (15 original + 5 extensions) + 2 operating invariants + valid single-line description.
  assert.match(roomRadar, /^---\nname: alliance-room-radar\ndescription: .+$/m);
  const roomRadarChecks = [
    "worker_state",
    "spinning_in_loop",
    "quietly_bypassing_failure",
    "discovered_broken_premise",
    "scope_creep_or_wrong_owner",
    "needs_human_tradeoff",
    "intervene_urgency",
    "contract_or_execution_drift",
    "ownership_or_resource_contention",
    "handback_matches_brief",
    "dropped_objection_or_risk",
    "evidence_lacks_support",
    "unreported_shortcut_or_workaround",
    "relay_distortion_or_unverified_escalation",
    "proof_scope_mismatch",
    "pre_solved_mechanism",
    "markdown_implementation_micromanagement",
    "artificial_intermediate_phases",
    "missing_verification_criteria",
    "biased_or_unanchored_brief",
  ];
  assert.equal(roomRadarChecks.length, 20);
  for (const id of roomRadarChecks) assert.match(roomRadar, new RegExp(`\`${id}\``), `missing ${id}`);
  assert.match(roomRadar, /`evidence_bound_verdict`/);
  assert.match(roomRadar, /`signal_only_escalation`/);

  // Decision-Radar: all 11 DIFF_CODE checks (8 original + 3 extensions) + 2 operating invariants + valid single-line description.
  assert.match(decisionRadar, /^---\nname: alliance-decision-radar\ndescription: .+$/m);
  const decisionRadarChecks = [
    "change_shape",
    "unneeded_compat_shim",
    "gratuitous_schema_version_bump",
    "half_migrated_intermediate_state",
    "accommodation_layer_workaround",
    "unchosen_guarantee_bloat",
    "over_abstraction_ceremony",
    "silent_fallback_or_swallowed_error",
    "unsafe_state_mutation_or_blast_radius",
    "trust_boundary_or_data_exposure",
    "test_or_contract_hollowing",
  ];
  assert.equal(decisionRadarChecks.length, 11);
  for (const id of decisionRadarChecks) assert.match(decisionRadar, new RegExp(`\`${id}\``), `missing ${id}`);
  assert.match(decisionRadar, /`evidence_bound_verdict`/);
  assert.match(decisionRadar, /`signal_only_escalation`/);

  // routing.json preserves orchestrate compat (defaultRole: lead) and registers the radar judge tier.
  const routingJson = JSON.parse(routingJsonRaw) as {
    tiers: Array<{ id: string; defaultRole: string; effortFloor?: string }>;
  };
  const orchestrate = routingJson.tiers.find((t) => t.id === "orchestrate");
  assert.equal(orchestrate?.defaultRole, "lead");
  assert.equal(orchestrate?.effortFloor, "high");
  assert.ok(routingJson.tiers.some((t) => t.id === "radar"));
});

test("Anti-File-Fence Dispatch Contract and Review/Accept Gate Radar positioning hold consistently across skills, policies, and roles", async () => {
  const read = (rel: string) => readFile(join(projectRoot, rel), "utf8");
  const [brief, roomRadar, decisionRadar, duties, operating, lead, peer, director, hq, lens, supervisor] =
    await Promise.all([
      read("room/skills/alliance-write-brief/SKILL.md"),
      read("room/skills/alliance-room-radar/SKILL.md"),
      read("room/skills/alliance-decision-radar/SKILL.md"),
      read("room/policies/owner-duties.md"),
      read("room/policies/operating-contract.md"),
      read("room/roles/lead.md"),
      read("room/roles/peer.md"),
      read("room/roles/director.md"),
      read("room/roles/hq.md"),
      read("room/roles/lens.md"),
      read("room/roles/supervisor.md"),
    ]);

  // 1. Anti-File-Fence Dispatch Contract: forbid "Files you own / must not touch", standardize 4-part Objective/Behavior Scope, warn on shims & blind spots.
  for (const [label, text] of [
    ["alliance-write-brief/SKILL.md", brief],
    ["lead.md", lead],
    ["owner-duties.md", duties],
  ] as const) {
    assert.match(
      text,
      /Files you own[\s\S]*must not touch/i,
      `${label} must explicitly forbid path-locking lists`,
    );
    assert.match(
      text,
      /Objective\s*\/\s*Behavior Scope/i,
      `${label} must mandate Objective / Behavior Scope`,
    );
    assert.match(text, /Bounded Outcome/i, `${label} must include Bounded Outcome`);
    assert.match(text, /Invariants/i, `${label} must include Invariants`);
    assert.match(text, /Test Oracle \(Frozen Gate\)/i, `${label} must include Test Oracle (Frozen Gate)`);
    assert.match(text, /Isolated Worktree/i, `${label} must include Isolated Worktree`);
    assert.match(text, /Accommodation Layer Shims/i, `${label} must warn about Accommodation Layer Shims`);
    assert.match(text, /blind spots/i, `${label} must warn about cross-layer blind spots`);
  }
  for (const [label, text] of [
    ["director.md", director],
    ["hq.md", hq],
  ] as const) {
    assert.match(
      text,
      /Objective\s*\/\s*Behavior Scope/i,
      `${label} must align with Objective / Behavior Scope`,
    );
    assert.match(text, /Files you own.*must not touch/i, `${label} must forbid file-fence path lists`);
  }
  assert.match(peer, /Objective\s*\/\s*Behavior Scope/i);
  assert.match(peer, /Accommodation Layer Shims/i);
  assert.match(peer, /blind spots/i);

  // 2. Exact Radar Positioning: Observer/Judge at Review/Accept Gate — NOT an upfront constraint wall erected in front of workers.
  for (const [label, text] of [
    ["alliance-room-radar/SKILL.md", roomRadar],
    ["alliance-decision-radar/SKILL.md", decisionRadar],
    ["owner-duties.md", duties],
    ["operating-contract.md", operating],
    ["director.md", director],
    ["hq.md", hq],
    ["lead.md", lead],
    ["peer.md", peer],
    ["lens.md", lens],
    ["supervisor.md", supervisor],
  ] as const) {
    assert.match(text, /Observer\s*\/\s*Judge/i, `${label} must position Radar as Observer / Judge`);
    assert.match(text, /Review\s*\/\s*Accept Gate/i, `${label} must place Radar at Review / Accept Gate`);
    assert.match(
      text,
      /not an upfront.*wall|not a worker wall/i,
      `${label} must reject upfront constraint wall framing`,
    );
  }
});
