import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { projectRoot } from "../scripts/profiles.mjs";
import { readDecisionActor } from "../server/decision-provenance";
import { decisionActorLabel } from "../shared/disposition-display.mjs";
import { temporary } from "./temp";

const ai = { kind: "ai", role: "hq", harness: "claude", model: "claude-fable-5-2" };
const label = "AI · HQ · claude · claude-fable-5-2";
const source = { messageId: "human-message", timestamp: "2026-11-16T00:00:00.000Z" };

async function cliFixture(
  reply: Record<string, unknown> = { saved: true, decidedBy: "hq", decisionActor: ai },
  actorId?: string,
) {
  const home = await temporary("alliance-disposition-display-");
  const paseoHome = join(home, "paseo");
  await mkdir(paseoHome);
  await writeFile(join(home, "installation.json"), JSON.stringify({ version: "0.0.0", paseoHome }));
  await writeFile(join(paseoHome, "config.json"), JSON.stringify({ daemon: { listen: "127.0.0.1:9" } }));
  const loader = join(home, "loader.mjs");
  await writeFile(
    loader,
    `export async function resolve(specifier, context, next) {
    if (specifier === './command-client.mjs') return {url:new URL('./client.mjs',import.meta.url).href,shortCircuit:true};
    return next(specifier,context);
  }`,
  );
  const acceptance = {
    decision: "accepted",
    evidence: "saved-decision.json",
    decidedBy: "hq",
    decisionActor: ai,
  };
  await writeFile(
    join(home, "client.mjs"),
    `import {appendFileSync} from 'node:fs';
    export function commandClient() {return {connect:async()=>{},close:async()=>{},
      invokePluginRpc:async (_plugin,method,input)=>{
        appendFileSync(${JSON.stringify(join(home, "calls.jsonl"))},JSON.stringify({method,input})+'\\n');
        if(method==='members.disposition') return ${JSON.stringify(reply)};
        return {rooms:[],members:[{id:'worker',decision:'accepted',decisionEvidence:'saved-decision.json',
          decisionBy:'hq',model:'requested-model-is-not-the-reviewer',lastAcceptance:${JSON.stringify(acceptance)}}]};
      }}};
  `,
  );
  const env = { ...process.env };
  for (const name of ["PASEO_AGENT_ID", "ALLIANCE_ROLE", "ALLIANCE_BOUND_ROOM"]) delete env[name];
  if (actorId) env.PASEO_AGENT_ID = actorId;
  const run = (...args: string[]) =>
    spawnSync(process.execPath, ["--loader", loader, join(projectRoot, "scripts/cli.mjs"), ...args], {
      cwd: projectRoot,
      encoding: "utf8",
      env: { ...env, ALLIANCE_WORK_HOME: home },
    });
  return { home, run };
}

test("decision provenance preserves active AGY harness and degrades unknown retired harnesses cleanly", () => {
  const agy = { kind: "ai", role: "peer", harness: "agy", model: "gemini-4-hydrogen-medium" };
  assert.equal(decisionActorLabel({ decisionActor: agy }), "AI · PEER · agy · gemini-4-hydrogen-medium");
  assert.deepEqual(readDecisionActor({ decisionActor: agy, decidedBy: "peer" }), agy);
  const retired = { kind: "ai", role: "peer", harness: "legacy-retired", model: "legacy-model-1" };
  assert.equal(decisionActorLabel({ decisionActor: retired }), "AI · PEER · legacy-model-1");
  assert.deepEqual(readDecisionActor({ decisionActor: retired, decidedBy: "peer" }), {
    ...retired,
    harness: null,
  });
});

test("CLI status and rejection identify the AI reviewer without changing decision authority", async () => {
  const f = await cliFixture();
  const status = f.run("status", "--json");
  assert.equal(status.status, 0, status.stderr);
  const member = JSON.parse(status.stdout).members[0];
  assert.equal(member.decisionActorLabel, label);
  assert.equal(member.lastAcceptance.decisionActorLabel, label);
  assert.equal(member.decisionBy, "hq");
  assert.equal(member.model, "requested-model-is-not-the-reviewer");
  const rejected = f.run("reject", "--agent", "worker", "--reason", "Revise fixture");
  assert.equal(rejected.status, 0, rejected.stderr);
  assert.equal(JSON.parse(rejected.stdout).decisionActorLabel, label);
  const calls = (await readFile(join(f.home, "calls.jsonl"), "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.deepEqual(calls.find((call) => call.method === "members.disposition").input, {
    agentId: "worker",
    decision: "rejected",
    candidate: "handback",
    evidence: "Revise fixture",
    actorId: null,
  });
});

test("decision labels keep recorded actor facts and conservative legacy attribution", async () => {
  const { decisionActorLabel, memberDecisionActorLabel, withDecisionLabels } = await import(
    "../shared/disposition-display.mjs"
  );
  const legacy = {
    decidedBy: "old-hq",
    role: "hq",
    model: "a-current-model",
    runtimeInfo: { model: "another-model" },
  };
  assert.equal(decisionActorLabel({ decisionActor: ai, decidedBy: "hq" }), label);
  assert.equal(decisionActorLabel(legacy), "AI · unknown model");
  assert.equal(decisionActorLabel({}), "AI · unknown model");
  assert.equal(
    decisionActorLabel({ decisionActor: { kind: "human" }, decidedBy: "old-hq" }),
    "AI · unknown model",
    "malformed actor metadata cannot promote an AI record to Human",
  );
  assert.equal(decisionActorLabel({ decidedBy: null }), "Human");
  assert.equal(
    decisionActorLabel({ decisionActor: { kind: "ai", role: "lead", harness: "codex", model: null } }),
    "AI · LEAD · codex · unknown model",
  );
  assert.equal(
    decisionActorLabel({
      decisionActor: { kind: "human", role: null, harness: null, model: null },
      decidedBy: "hq",
      source,
    }),
    "Human (message human-message)",
  );
  assert.equal(
    decisionActorLabel({ decisionActor: ai, decidedBy: "hq", source }),
    label,
    "an AI actor is not promoted to Human by a source-like field",
  );
  const last = {
    decision: "accepted",
    evidence: "old.json",
    decisionActor: { kind: "human", role: null, harness: null, model: null },
    source,
  };
  const member = {
    decision: "accepted",
    decisionEvidence: "new.json",
    decisionBy: "lead",
    lastAcceptance: last,
  };
  assert.equal(
    memberDecisionActorLabel(member),
    "AI · unknown model",
    "history cannot attribute a different decision",
  );
  assert.equal(
    memberDecisionActorLabel({ ...member, decisionEvidence: "old.json" }),
    "Human (message human-message)",
  );
  assert.equal(
    memberDecisionActorLabel({ ...member, decision: "open" }),
    null,
    "a prior decision is not current acceptance",
  );
  const status = { members: [member] };
  const before = structuredClone(status);
  const display = withDecisionLabels(status);
  assert.deepEqual(status, before, "labels never rewrite authority or source records");
  assert.equal(display.members[0].decisionActorLabel, "AI · unknown model");
  assert.equal(display.members[0].lastAcceptance.decisionActorLabel, "Human (message human-message)");
});

test("CLI labels a terminal decision Human, with no message to cite", async () => {
  const terminal = await cliFixture({
    saved: true,
    decidedBy: null,
    decisionActor: { kind: "human", role: null, harness: null, model: null },
  });
  const direct = terminal.run("reject", "--agent", "worker", "--reason", "Revise fixture");
  assert.equal(direct.status, 0, direct.stderr);
  assert.equal(JSON.parse(direct.stdout).decisionActorLabel, "Human");
  assert.equal(
    JSON.parse(direct.stdout).source,
    undefined,
    "a terminal command does not invent a Human message",
  );
});

test("a record an older release attested to a Human message still carries the message in its label", () => {
  const human = { kind: "human", role: "hq", harness: "claude", model: "claude-fable-5-2" };
  assert.equal(
    decisionActorLabel({ decidedBy: "hq", decisionActor: human, source }),
    "Human (message human-message)",
  );
});
