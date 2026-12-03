import assert from "node:assert/strict";
import { test } from "node:test";
import {
  agentTitle,
  namedWorkspace,
  namingInstruction,
  projectName,
  renamedWorkspace,
} from "../shared/naming";

test("task names retain project, role and multilingual task without host or implementation IDs", () => {
  assert.equal(agentTitle("ACME", "peer", "Rà soát phân quyền"), "[peer] [ACME] Rà soát phân quyền");
  assert.equal(agentTitle("Alliance Work", "hq"), "[hq] [Alliance Work]");
  assert.equal(
    agentTitle("Example Radar", "lead", "\n# Hoàn thiện dashboard\nDetails"),
    "[lead] [Example Radar] Hoàn thiện dashboard",
  );
});

test("long or hostile display text stays bounded and cannot inject extra lines or bidi controls", () => {
  const title = agentTitle("p".repeat(100), "supervisor", "😀".repeat(100) + "\u202e\ttext");
  assert.ok(title.length <= 160);
  assert.ok(!/[\p{Cc}\p{Cf}]/u.test(title));
  assert.ok(!title.includes("\ufffd"));
});

test("supplied child titles cannot omit or spoof the profile role and retain the actual project in shared workspaces", () => {
  assert.equal(
    agentTitle("Shared workspace", "peer", "ExampleApp C20 docs lane", ["ExampleApp"]),
    "[peer] [ExampleApp] C20 docs lane",
  );
  assert.equal(agentTitle("Shared workspace", "peer", "[hq] [ExampleApp] Docs"), "[peer] [ExampleApp] Docs");
  assert.equal(
    agentTitle("ExampleApp", "supervisor", "ExampleApp · Supervisor · Plan"),
    "[sup] [ExampleApp] Plan",
  );
  const title = agentTitle("ExampleApp", "lead", "Review");
  assert.equal(agentTitle("Shared workspace", "lead", title), title);
  assert.equal(
    agentTitle("[team] [ExampleApp] Shared workspace", "lens", "Review"),
    "[lens] [ExampleApp] Review",
  );
  assert.equal(agentTitle("App", "peer", "Apple diagnostics", ["App"]), "[peer] [App] Apple diagnostics");
});

test("only the roles that create agents are told how to title them", () => {
  for (const role of ["hq", "supervisor", "lead", "peer", "lens"] as const)
    assert.equal(namingInstruction(role) !== "", ["hq", "lead"].includes(role), role);
});

test("new work renames a workspace to a scientist of that kind of work", () => {
  const first = renamedWorkspace("[team] [net-audit]", "network", "rà soát rule firewall", []);
  assert.equal(first, "Shannon · net-audit — rà soát rule firewall");
  assert.deepEqual(namedWorkspace(first), {
    scientist: "Shannon",
    project: "net-audit",
    task: "rà soát rule firewall",
  });
  assert.equal(projectName(first), "net-audit");
  // Same kind of work: the scientist stays and only the task changes.
  assert.equal(
    renamedWorkspace(first, "network", "gỡ rule trùng", []),
    "Shannon · net-audit — gỡ rule trùng",
  );
  // Another kind of work: a scientist of that kind.
  assert.equal(renamedWorkspace(first, "debug", "sửa parser", []), "Feynman · net-audit — sửa parser");
  // A scientist another workspace carries is skipped until the kind runs out.
  assert.equal(renamedWorkspace("[team] [radar]", "network", "x", [first]), "Maxwell · radar — x");
  const all = ["Turing", "Rejewski", "Kerckhoffs", "Al-Kindi"].map((name) => `${name} · p — t`);
  assert.equal(renamedWorkspace("[team] [radar]", "security", "x", all), "Turing · radar — x");
  assert.ok(renamedWorkspace("[team] [radar]", "data", "y".repeat(100), []).length < 60);
});

test("a workspace title the Human wrote is never renamed", () => {
  for (const title of ["host-alpha | ACME", "Someone · radar — x", "radar"])
    assert.throws(() => renamedWorkspace(title, "debug", "x", []), /Human named/u, title);
});

test("agents in a named workspace carry its scientist", () => {
  const room = "Shannon · net-audit — rà soát rule firewall";
  assert.equal(agentTitle(room, "peer", "so khớp rule trùng"), "[peer] Shannon — so khớp rule trùng");
  assert.equal(agentTitle(room, "lead", "[lead] [net-audit] tích hợp"), "[lead] Shannon — tích hợp");
  assert.equal(agentTitle(room, "lens", "[lens] Shannon — review"), "[lens] Shannon — review");
  assert.equal(agentTitle(room, "hq"), "[hq] Shannon");
});
