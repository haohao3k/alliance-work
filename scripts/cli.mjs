#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { lstat, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { diskHealth, withDiskWarnings } from "../server/disk-health.mjs";
import { Evidence, runVerification } from "../server/evidence.mjs";
import { assertNoLinks } from "../server/profile-integrity.mjs";
import { decisionActorLabel, withDecisionLabels } from "../shared/disposition-display.mjs";
import { IntegrationPlan } from "../shared/integration.mjs";
import { withStatusHealth } from "../shared/status-health.mjs";
import { setAgyAuthSource } from "./agy-auth.mjs";
import { authStatus, setAuthSource } from "./auth.mjs";
import { commandClient } from "./command-client.mjs";
import {
  BUSY_EXIT,
  bundleRelease,
  deploy,
  harnessPath,
  holdNeedsWait,
  sleep,
  waitForIdle,
} from "./deploy.mjs";
import { downloadRelease, isNewerRelease, releaseInfo, repository, run } from "./distribution.mjs";
import { fleetHosts, fleetStatus, formatFleet } from "./fleet.mjs";
import {
  activate,
  doctor,
  installation,
  onInterrupt,
  pauseScheduler,
  resumeScheduler,
  withMaintenance,
} from "./maintenance.mjs";
import { schedulerPausedAt } from "./paseo.mjs";
import { projectRoot } from "./profiles.mjs";
import { collectReleases, describeCollection, removeBundleBoot, summarizeCollection } from "./release-gc.mjs";
import { withWorkSafety } from "./work-safety.mjs";

const args = process.argv.slice(2);

function caller() {
  const id = process.env.PASEO_AGENT_ID || null;
  if (!id && (process.env.ALLIANCE_ROLE || process.env.ALLIANCE_BOUND_ROOM))
    throw new Error(
      "Inside an Alliance agent without PASEO_AGENT_ID; the deciding agent is unknown. Nothing recorded.",
    );
  return id;
}

async function daemonClient(home, clientId) {
  const current = await installation(home);
  if (!current) throw new Error("No Alliance installation exists for this home");
  const config = JSON.parse(await readFile(join(current.paseoHome, "config.json"), "utf8"));
  const client = commandClient({
    url: `ws://${config.daemon.listen}/ws`,
    clientId,
    paseoHome: current.paseoHome,
    password: process.env.ALLIANCE_PASEO_PASSWORD,
    connectTimeoutMs: 10000,
  });
  try {
    await client.connect();
    return client;
  } catch (error) {
    await client.close().catch(() => undefined);
    throw error;
  }
}

async function readMessageFile(filePath) {
  const abs = resolve(filePath);
  await assertNoLinks(abs);
  const info = await lstat(abs);
  if (!info.isFile() || info.size > 256 * 1024)
    throw new Error("--file must be a regular UTF-8 file of at most 256 KiB");
  const text = (await readFile(abs, "utf8")).replace(/^\uFEFF/, "").trim();
  if (!text) throw new Error(`Message file is empty: ${abs}`);
  return text;
}

const flags = {};
const positional = [];
let checkCommand = [];
const repeated = { "--input": [], "--artifact": [], "--unverified": [], "--host": [] };
const values = new Set([
  "--rework",
  "--phase",
  "--integration",
  "--home",
  "--owner",
  "--evidence",
  "--product",
  "--analysis-root",
  "--checkout",
  "--base",
  "--file",
  "--key",
  "--revision",
  "--reason",
  "--paseo-home",
  "--port",
  "--bin-dir",
  "--isolated-root",
  "--codex-auth-from",
  "--from",
  "--version-tag",
  "--project",
  "--output",
  "--scenario",
  "--kind",
  "--target",
  "--agent",
  "--report",
  "--assignment",
  "--timeout-ms",
  "--bundle",
  "--wait-idle",
  "--remote-home",
  "--min-age-minutes",
  "--tier",
  "--role",
  "--max-chunks",
  "--scope",
  "--milestone",
  "--room",
  "--override-radar",
  "--caller",
]);
const switches = new Set([
  "--help",
  "-h",
  "--version",
  "-v",
  "--check",
  "--refresh",
  "--detach",
  "--hold",
  "--remember",
  "--separate",
  "--separate-auth",
  "--json",
  "--interrupt",
  "--apply",
  "--park",
  "--dry-run",
  "--force",
  "--all",
  "--include-dormant",
]);

const help = `Alliance Work — lean isolated agent rooms on native Paseo

Coordination:
  alliance-work status [--json]
  alliance-work room name --kind KIND "the work in a few words"
  alliance-work tell <agent-id> (--file <path> | <message...>) [--caller NAME] [--interrupt]
  alliance-work handback [--agent ID] --phase active|review|blocked|waiting|archived --reason TEXT
  alliance-work verify --scenario NAME [--kind test|runtime|analysis] [--base BASE_SHA] -- COMMAND [ARGS...]
  alliance-work accept --agent ID --report /abs/report.json [--checkout DIR] [--product /abs/journey.json] [--integration /abs/plan.json] [--override-radar TEXT] [--dry-run]
  alliance-work reject --agent ID --reason TEXT [--rework TEXT | --park]
  alliance-work close --agent ID[,ID...] --reason TEXT
  alliance-work obligations list [--owner ID|Human] [--room ID] [--scope p0|milestone|backlog] [--milestone NAME] [--include-dormant] [--all] | milestone [get|set NAME|clear] [--room ID] | add|action --file FILE | history --key KEY
  alliance-work members owner --agent ID --owner ID|Human --revision N --evidence FILE
  alliance-work models show [--refresh] [--json]
  alliance-work models doctor [--json]
  alliance-work route resolve --tier TIER [--role director|hq|supervisor|lead|peer|lens] [--refresh] [--json]
  alliance-work observer status [--json] | scan [path] [--max-chunks N] [--force] [--json] | test [--json]
  alliance-work scratch clean [SUBPATH]

Operations & Auth (Human):
  alliance-work install [--codex-auth-from ~/.codex]
  alliance-work setup [--refresh]
  alliance-work doctor
  alliance-work auth status | auth codex --from ~/.codex | auth codex --separate | auth agy --from /abs/token-path
  alliance-work login <codex|claude|pi|devin|agy> <director|hq|supervisor|lead|peer|lens>
  alliance-work accounts import|status|select|set-passphrase|gate ...
  alliance-work update [--check] [--wait-idle MIN [--hold]] [--bundle DIR]
  alliance-work deploy --host H [--wait-idle MIN [--hold]] [--detach] [--remember]
  alliance-work fleet status [--host H ...] [--timeout-ms 30000] [--json]
  alliance-work cleanup releases [--apply] [--min-age-minutes 60]
  alliance-work rollback

Options: --home PATH, --paseo-home PATH, --bin-dir PATH, --port 6771, --json
`;

const obligationsHelp = `Record material future work so it survives the session; this grants no authority.

  alliance-work obligations add --file OBLIGATION.json
  alliance-work obligations action --file ACTION.json
  alliance-work obligations list [--owner ID|Human] [--room ID] [--scope p0|milestone|backlog] [--milestone NAME] [--include-dormant] [--all]
  alliance-work obligations milestone [get | set NAME | clear] [--room ID]
  alliance-work obligations history --key KEY

Default \`obligations list\` returns ONLY active P0 + Active Milestone items (stale >24h auto-dormant).
ACTION.json carries key, current ownerId, revision, action (observe|reconcile|handoff|reopen|fulfill|cancel),
and evidence (absolute regular file <= 4 MiB, SHA-256 recorded).
`;

const verifyHelp = `Bind proof to an immutable candidate (verify), then record the decision (accept).

  alliance-work verify --scenario NAME [--kind test|runtime|analysis] [--base BASE_SHA] -- COMMAND [ARGS...]
  alliance-work accept --agent ID --report /abs/report.json [--checkout DIR] [--product /abs/journey.json] [--override-radar TEXT] [--dry-run]

--dry-run runs all acceptance, integration, and Radar Conditional Hard Gate blockers without mutating state.
--override-radar "<technical justification >=16 chars>" overrides critical Radar hard blockers (Director/HQ/Human only; audited in SQLite + radar/events.jsonl).
`;

const removedCommands = {
  autonomy:
    "use `alliance-work handback --phase review|blocked|waiting|active --reason TEXT` (auto-continuation removed)",
  heartbeat:
    "removed; Alliance tracks running members natively via Paseo timeline streams (0 tokens) and routes anomalies and semantic-drift checkpoints to the room Supervisor",
  wakeups:
    "removed in v0.3; rely on Paseo native notifyOnFinish, zero-token native activity monitoring, and `alliance-work tell`",
  wait: "removed in v0.3; rely on Paseo native notifyOnFinish and zero-token native activity monitoring",
  jobs: "removed in v0.3; observe background processes directly in your session",
  maintenance: "removed in v0.3; use `alliance-work update --wait-idle MIN` when idle",
  usage: "removed in v0.3; inspect usage natively in Paseo",
  metrics: "removed in v0.3; inspect room decisions directly with `alliance-work status`",
};

try {
  const rawFirst = args[0] === "--home" ? args[2] : args[0];
  const rawSecond = args[0] === "--home" ? args[3] : args[1];
  if (rawFirst === "models" && rawSecond === "reset") {
    throw new Error(
      "alliance-work models reset: removed in 0.2.0; nothing replaces it; saved model lists are ignored and stay for a rollback.",
    );
  }
  if (rawFirst && Object.hasOwn(removedCommands, rawFirst)) {
    throw new Error(`alliance-work ${rawFirst}: ${removedCommands[rawFirst]}.`);
  }

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--") {
      checkCommand = args.slice(i + 1);
      break;
    }
    if (Object.hasOwn(repeated, arg)) {
      if (!args[i + 1]) throw new Error(`Missing value for ${arg}`);
      repeated[arg].push(args[++i]);
    } else if (values.has(arg)) {
      if (!args[i + 1] || args[i + 1].startsWith("--")) throw new Error(`Missing value for ${arg}`);
      flags[arg] = args[++i];
    } else if (switches.has(arg)) flags[arg] = true;
    else if (arg === "-") positional.push(arg);
    else if (arg.startsWith("-")) throw new Error(`Unknown option ${arg}`);
    else positional.push(arg);
  }

  const pkg = JSON.parse(await readFile(join(projectRoot, "package.json"), "utf8"));
  if (flags["--version"] || flags["-v"]) {
    console.log(pkg.version);
    process.exit(0);
  }

  const command = positional[0];
  if (!command || flags["--help"] || flags["-h"]) {
    console.log(
      command === "obligations"
        ? obligationsHelp
        : command === "verify" || command === "accept"
          ? verifyHelp
          : help,
    );
    process.exit(0);
  }

  const home = resolve(
    flags["--home"] ?? process.env.ALLIANCE_WORK_HOME ?? join(homedir(), ".alliance-work"),
  );
  const output = (value) => console.log(typeof value === "string" ? value : JSON.stringify(value, null, 2));
  const installOptions = {
    home,
    paseoHome: flags["--paseo-home"],
    port: flags["--port"],
    binDir: flags["--bin-dir"],
    isolatedRoot: flags["--isolated-root"],
    authFrom: flags["--codex-auth-from"],
    separateAuth: !!flags["--separate-auth"],
  };
  const releaseAge = () => {
    const minutes = flags["--min-age-minutes"];
    if (minutes === undefined) return {};
    if (!(Number(minutes) >= 0)) throw new Error("--min-age-minutes takes minutes (0 or more).");
    return { minAgeMs: Number(minutes) * 60000 };
  };

  function withEffortWarnings(result) {
    if (!result || typeof result !== "object" || Array.isArray(result) || !Array.isArray(result.members))
      return result;
    const warnings = result.members
      .filter((member) => !member.archived && member.effortWarning)
      .map((member) => ({
        agentId: member.id,
        role: member.role,
        model: member.effortWarning.model,
        effort: member.effortWarning.effort,
        expected: member.effortWarning.expected,
        message: member.effortWarning.message,
      }));
    return warnings.length ? { ...result, effortWarnings: warnings } : result;
  }

  if (command === "scratch") {
    const { scratchCommand } = await import("./scratch-cli.mjs");
    output(await scratchCommand(home, positional, flags));
  } else if (command === "accounts") {
    if (caller()) throw new Error("Claude account credentials and selection belong to the Human.");
    if (positional[1] === "set-passphrase") {
      const { setPassphraseCommand } = await import("./passphrase-cli.mjs");
      output(await setPassphraseCommand(home));
    } else if (positional[1] === "gate") {
      const { readGate, resetGate } = await import("../server/account-gate-store.mjs");
      if (positional[2] === "reset") {
        await resetGate(home);
        output({ reset: true, next: "alliance-work accounts set-passphrase" });
      } else if (positional[2] === "status" || !positional[2]) {
        const stored = await readGate(home);
        output({ configured: Boolean(stored), setAt: stored?.setAt ?? null });
      } else throw new Error("Usage: accounts gate status|reset");
    } else {
      const { claudeAccountsCommand } = await import("./claude-accounts-cli.mjs");
      output(await claudeAccountsCommand(home, positional.slice(1)));
    }
  } else if (command === "verify") {
    const timeoutMs = Number(flags["--timeout-ms"] ?? 600000);
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) throw new Error("Invalid verification timeout");
    const result = await runVerification({
      cwd: resolve(flags["--project"] ?? process.cwd()),
      output: resolve(
        flags["--output"] ?? join(process.env.ALLIANCE_ARTIFACTS ?? home, "evidence", randomUUID()),
      ),
      command: checkCommand,
      scenario: flags["--scenario"],
      kind: flags["--kind"] ?? "test",
      target: flags["--target"],
      inputs: repeated["--input"],
      allowedInputRoots: process.env.ALLIANCE_ARTIFACTS ? [process.env.ALLIANCE_ARTIFACTS] : [],
      artifacts: repeated["--artifact"],
      unverified: repeated["--unverified"],
      assignment: flags["--assignment"] ?? process.env.ALLIANCE_ASSIGNMENT ?? null,
      agentId: process.env.PASEO_AGENT_ID ?? null,
      timeoutMs,
      base: flags["--base"],
    });
    output({
      report: result.path,
      candidate: result.report.candidate.digest,
      verdict: result.report.verdict,
      kind: result.report.kind,
      unverified: result.report.unverified,
    });
    if (result.report.verdict !== "PASS") process.exitCode = 1;
  } else if (command === "tell") {
    const targetId = flags["--agent"] ?? positional[1];
    if (!targetId)
      throw new Error(
        "Usage: alliance-work tell <agent-id> (--file <path> | <message...>) [--caller NAME] [--interrupt]",
      );
    const inlineParts = flags["--agent"] ? positional.slice(1) : positional.slice(2);
    if (flags["--file"] && inlineParts.length)
      throw new Error("Choose --file <path> or an inline message, not both");
    const message = flags["--file"] ? await readMessageFile(flags["--file"]) : inlineParts.join(" ").trim();
    if (!message) throw new Error("Message cannot be empty");
    if (message === "-")
      throw new Error('Refusing bare "-": pass message text or use --file <path> instead of stdin.');
    const client = await daemonClient(home, "alliance-tell");
    try {
      output(
        await client.invokePluginRpc("alliance-work", "members.tell", {
          agentId: targetId,
          message,
          actorId: caller(),
          ...(flags["--caller"] ? { caller: flags["--caller"] } : {}),
          ...(flags["--interrupt"] ? { interrupt: true } : {}),
        }),
      );
    } finally {
      await client.close();
    }
  } else if (command === "handback") {
    const agentId = flags["--agent"] ?? process.env.PASEO_AGENT_ID;
    if (!agentId || !flags["--phase"] || !flags["--reason"])
      throw new Error(
        "Usage: alliance-work handback [--agent ID] --phase active|review|blocked|waiting|archived --reason TEXT",
      );
    const client = await daemonClient(home, "alliance-handback");
    try {
      output(
        await client.invokePluginRpc("alliance-work", "members.handback", {
          agentId,
          phase: flags["--phase"],
          reason: flags["--reason"],
          actorId: caller(),
        }),
      );
    } finally {
      await client.close();
    }
  } else if (["status", "members", "obligations", "room"].includes(command)) {
    const current = await installation(home);
    if (!current) throw new Error("No Alliance installation exists for this home");
    let method = "rooms.list";
    let input = {};
    if (command === "room") {
      if (positional[1] !== "name" || !flags["--kind"] || !positional[2])
        throw new Error('Usage: room name --kind KIND "the work in a few words"');
      method = "rooms.name";
      input = {
        cwd: resolve(flags["--project"] ?? process.cwd()),
        kind: flags["--kind"],
        task: positional[2],
      };
    } else if (command === "obligations") {
      const action = positional[1];
      if (action === "list") {
        method = "obligations.list";
        input = {
          ...(flags["--owner"] ? { ownerId: flags["--owner"] === "Human" ? null : flags["--owner"] } : {}),
          ...(flags["--room"] ? { roomId: flags["--room"] } : {}),
          ...(flags["--scope"] ? { scope: flags["--scope"] } : {}),
          ...(flags["--milestone"] ? { milestone: flags["--milestone"] } : {}),
          ...(flags["--all"] ? { all: true } : {}),
          ...(flags["--include-dormant"] ? { includeDormant: true } : {}),
        };
      } else if (action === "milestone") {
        method = "obligations.milestone";
        const sub = positional[2] ?? "get";
        if (sub === "get") {
          input = { ...(flags["--room"] ? { roomId: flags["--room"] } : {}) };
        } else if (sub === "set" && positional[3]) {
          input = { milestone: positional[3], ...(flags["--room"] ? { roomId: flags["--room"] } : {}) };
        } else if (sub === "clear") {
          input = { milestone: null, ...(flags["--room"] ? { roomId: flags["--room"] } : {}) };
        } else {
          throw new Error("Usage: obligations milestone [get | set NAME | clear] [--room ID]");
        }
      } else if (action === "history" && flags["--key"]) {
        method = "obligations.history";
        input = { key: flags["--key"] };
      } else if (["add", "action"].includes(action) && flags["--file"]) {
        method = `obligations.${action}`;
        input = JSON.parse(await readFile(resolve(flags["--file"]), "utf8"));
      } else
        throw new Error(
          "Usage: obligations list [--owner ID|Human] [--room ID] [--scope p0|milestone|backlog] [--milestone NAME] [--include-dormant] [--all] | milestone [get|set NAME|clear] [--room ID] | add|action --file FILE | history --key KEY",
        );
    } else if (command === "members") {
      if (positional[1] !== "owner")
        throw new Error("Usage: members owner --agent ID --owner ID|Human --revision N --evidence FILE");
      for (const flag of ["--agent", "--owner", "--revision", "--evidence"])
        if (flags[flag] === undefined) throw new Error(`Missing ${flag}`);
      method = "members.owner";
      input = {
        agentId: flags["--agent"],
        ownerId: flags["--owner"] === "Human" ? null : flags["--owner"],
        revision: Number(flags["--revision"]),
        evidence: resolve(flags["--evidence"]),
      };
    }
    const client = await daemonClient(home, "alliance-operations");
    try {
      const result = await client.invokePluginRpc("alliance-work", method, input);
      const health =
        command === "status"
          ? await diskHealth({ home, paseoHome: current.paseoHome }).catch(() => null)
          : null;
      output(
        command === "status"
          ? withStatusHealth(
              withEffortWarnings(
                withDecisionLabels(withDiskWarnings(await withWorkSafety(result, { home }), health)),
              ),
            )
          : result,
      );
    } finally {
      await client.close();
    }
  } else if (command === "models") {
    const sub = positional[1];
    if (sub !== "show" && sub !== "doctor")
      throw new Error("Usage: alliance-work models show [--refresh] [--json] | models doctor [--json]");
    const client = await daemonClient(home, "alliance-models");
    try {
      const state = await client.invokePluginRpc("alliance-work", "routing.read", {
        refresh: sub === "doctor" || Boolean(flags["--refresh"]),
      });
      if (flags["--json"]) {
        output(state);
        if (sub === "doctor" && state.diagnostics.some((d) => d.severity === "error")) process.exitCode = 1;
      } else if (sub === "doctor") {
        const errors = state.diagnostics.filter((d) => d.severity === "error");
        const warnings = state.diagnostics.filter((d) => d.severity === "warning");
        const infos = state.diagnostics.filter((d) => d.severity === "info");
        const lines = [
          `Routing doctor (${state.source === "user" ? "routing.json" : "shipped default"}, revision ${state.revision}): ${errors.length} error(s), ${warnings.length} warning(s), ${infos.length} info`,
          `Installed harnesses: ${
            state.harnesses
              .filter((h) => h.installed)
              .map(
                (h) =>
                  `${h.harness}(${h.catalogStatus === "ok" ? `${h.models.length} models` : h.catalogStatus}${h.quotaStatus === "limited" ? ", LIMITED" : ""})`,
              )
              .join(", ") || "none"
          }`,
        ];
        if (!state.diagnostics.length) {
          lines.push("OK: all routing tiers and economical defaults match live catalogs.");
        } else {
          for (const d of state.diagnostics) {
            lines.push(`- [${d.severity.toUpperCase()}] (${d.code}) ${d.message}`);
            if (d.suggestion) lines.push(`    -> ${d.suggestion}`);
          }
        }
        output(lines.join("\n"));
        if (errors.length > 0) process.exitCode = 1;
      } else {
        const lines = [
          `# Model routing (effective, ${state.source === "user" ? "routing.json" : "shipped default"}, revision ${state.revision})`,
          `Harnesses: ${state.harnesses
            .map((h) =>
              h.installed
                ? `${h.harness}=${h.quotaStatus === "limited" ? "LIMITED" : h.catalogStatus === "ok" ? `${h.models.length} models` : h.catalogStatus}`
                : `${h.harness}=off`,
            )
            .join(", ")}`,
          "",
          "| Tier | Role | Active route | Effort | Status |",
          "|---|---|---|---|---|",
          ...state.resolved.map((tier) => {
            const route = tier.selected.length
              ? tier.selected
                  .map(
                    (pick) =>
                      `${pick.provider}${tier.crossFamily ? ` (${pick.family})` : ""}${pick.verified ? "" : " [unverified]"}`,
                  )
                  .join(" + ")
              : "(none)";
            const effort = tier.selected.length
              ? tier.selected
                  .map((pick) =>
                    pick.harness === "agy"
                      ? `${pick.thinkingOptionId ?? "in-id"} (in ID)`
                      : (pick.thinkingOptionId ?? "default"),
                  )
                  .join(" / ")
              : "-";
            const status =
              tier.status === "ok" && !tier.fallbackUsed
                ? "primary"
                : tier.status === "ok"
                  ? "fallback"
                  : tier.status;
            return `| ${tier.tierId} | ${tier.role} | ${route} | ${effort} | ${status} |`;
          }),
        ];
        if (state.config.notes) lines.push("", `Note: ${state.config.notes}`);
        const errCount = state.diagnostics.filter((d) => d.severity === "error").length;
        const warnCount = state.diagnostics.filter((d) => d.severity === "warning").length;
        if (errCount || warnCount)
          lines.push(
            "",
            `Doctor: ${errCount} error(s), ${warnCount} warning(s). Run \`alliance-work models doctor\` for details.`,
          );
        lines.push(
          "",
          state.saved.length
            ? `Saved by an older release and ignored: ${state.saved.map((row) => `${row.roomId} (revision ${row.revision})`).join(", ")}. They stay for a rollback.`
            : "No model list saved by an older release.",
        );
        output(lines.join("\n"));
      }
    } finally {
      await client.close();
    }
  } else if (command === "route") {
    if (positional[1] !== "resolve" || !flags["--tier"])
      throw new Error(
        "Usage: alliance-work route resolve --tier TIER [--role director|hq|supervisor|lead|peer|lens] [--refresh] [--json]",
      );
    const client = await daemonClient(home, "alliance-route");
    try {
      const resolved = await client.invokePluginRpc("alliance-work", "routing.resolve", {
        tier: flags["--tier"],
        ...(flags["--role"] ? { role: flags["--role"] } : {}),
        refresh: Boolean(flags["--refresh"]),
      });
      if (flags["--json"]) {
        output(resolved);
      } else {
        const lines = [
          `Tier: ${resolved.tierId} (${resolved.label}) · role=${resolved.role} · status=${resolved.status}${resolved.fallbackUsed ? " (fallback)" : ""}`,
        ];
        for (const pick of resolved.selected) {
          lines.push(
            `  -> provider: ${pick.provider}${pick.thinkingOptionId ? ` · effort: ${pick.thinkingOptionId}` : ""}${pick.modeId ? ` · mode: ${pick.modeId}` : ""} · family: ${pick.family}${pick.verified ? "" : " [unverified]"}`,
          );
        }
        if (resolved.skipped.length) {
          lines.push("Skipped:");
          for (const skip of resolved.skipped) {
            lines.push(`  - #${skip.index + 1} ${skip.harness}/${skip.model} [${skip.code}]: ${skip.detail}`);
          }
        }
        output(lines.join("\n"));
      }
      if (resolved.status === "unavailable") process.exitCode = 1;
    } finally {
      await client.close();
    }
  } else if (command === "observer") {
    const sub = positional[1];
    if (!["status", "scan", "test"].includes(sub)) {
      throw new Error(
        "Usage: alliance-work observer status [--json] | scan [path] [--max-chunks N] [--force] [--json] | test [--json]",
      );
    }
    const client = await daemonClient(home, "alliance-observer");
    try {
      if (sub === "status") {
        const state = await client.invokePluginRpc("alliance-work", "observer.config.read", {});
        if (flags["--json"]) {
          output(state);
        } else {
          const s1 = state.system1;
          const s2 = state.system2;
          const sw = state.sweep;
          const sys2Route = state.resolvedSystem2
            ? `${state.resolvedSystem2.harness}/${state.resolvedSystem2.model} (${state.resolvedSystem2.effort}, tier=${state.resolvedSystem2.tierId})`
            : "unresolved";
          const keyLabel = s1.hasApiKey ? `configured (${s1.apiKeyHint ?? "••••"})` : "not set";
          const srcwalkLabel = state.srcwalkDetected?.available
            ? `available (${state.srcwalkDetected.path})`
            : "fallback (built-in import graph)";
          output(
            [
              `Observer (${state.source}, revision ${state.revision})`,
              `System 1: ${s1.enabled ? "ENABLED" : "disabled"} · adapter=${s1.adapter} · model=${s1.model || "(unset)"} · endpoint=${s1.endpoint || "(unset)"} · key=${keyLabel}`,
              `Thresholds: warn=${s1.warnProbability} · escalate=${s1.escalateProbability} · urgency=${s1.urgencyThreshold} · timeout=${s1.timeoutMs}ms`,
              `System 2: mode=${s2.mode} · effort=${s2.effort} · action=${s2.escalationAction} · route=${s2.provider && s2.model ? `${s2.provider}/${s2.model} (pinned)` : `Auto Strong Tier -> ${sys2Route}`}`,
              `Sweep: srcwalk=${srcwalkLabel} · caps=${sw.maxChunksPerSweep} chunks / ${sw.maxFilesPerChunk} files / ${sw.maxChunkBytes}B · idleOnly=${sw.idleOnly}`,
            ].join("\n"),
          );
        }
      } else if (sub === "test") {
        const result = await client.invokePluginRpc("alliance-work", "observer.config.test", {});
        if (flags["--json"]) {
          output(result);
        } else {
          output(
            result.ok
              ? `PASS · ${result.adapter}/${result.model} · HTTP ${result.status} · ${result.latencyMs}ms · p=${result.probability}`
              : `FAIL · ${result.adapter}/${result.model || "(unset)"} · HTTP ${result.status ?? "n/a"} · ${result.latencyMs}ms · ${result.error ?? "unknown error"}`,
          );
        }
        if (!result.ok) process.exitCode = 1;
      } else if (sub === "scan") {
        const targetPath = resolve(positional[2] ?? flags["--project"] ?? process.cwd());
        const maxChunks = flags["--max-chunks"] !== undefined ? Number(flags["--max-chunks"]) : undefined;
        if (maxChunks !== undefined && (!Number.isInteger(maxChunks) || maxChunks < 1 || maxChunks > 200)) {
          throw new Error("--max-chunks must be an integer between 1 and 200.");
        }
        const result = await client.invokePluginRpc("alliance-work", "observer.scan.run", {
          path: targetPath,
          ...(maxChunks !== undefined ? { maxChunks } : {}),
          ...(flags["--force"] ? { force: true } : {}),
        });
        if (flags["--json"]) {
          output(result);
        } else {
          output((result.summaryLines ?? []).join("\n"));
        }
        if (!result.ok) process.exitCode = 1;
      }
    } finally {
      await client.close();
    }
  } else if (command === "accept") {
    if (!flags["--agent"] || !flags["--report"])
      throw new Error(
        "Usage: alliance-work accept --agent ID --report /abs/report.json [--override-radar TEXT] [--dry-run]",
      );
    if (flags["--integration"] && !flags["--product"])
      throw new Error("--integration requires --product; technical acceptance remains accept --report");
    if (flags["--analysis-root"] && (flags["--product"] || flags["--integration"]))
      throw new Error("--analysis-root is technical analysis only; do not combine with product/integration");
    if (flags["--checkout"] && flags["--analysis-root"])
      throw new Error("--checkout names the checkout of a verify report; --analysis-root names a bundle");
    const integration = flags["--integration"]
      ? IntegrationPlan.parse(JSON.parse(await readFile(resolve(flags["--integration"]), "utf8")))
      : undefined;
    const actorId = caller();
    const reportPath = resolve(flags["--report"]);
    const report = await readFile(reportPath, "utf8")
      .then((text) => Evidence.parse(JSON.parse(text)))
      .catch((error) => {
        throw new Error(
          `--report takes the report that alliance-work verify writes: ${reportPath} is ${error.code === "ENOENT" ? "missing" : "not a valid verify report"}.`,
        );
      });
    const client = await daemonClient(home, "alliance-acceptance");
    try {
      const payload = {
        agentId: flags["--agent"],
        candidate: report.candidate.digest,
        evidence: reportPath,
        actorId,
        ...(flags["--analysis-root"] ? { analysisRoot: resolve(flags["--analysis-root"]) } : {}),
        ...(flags["--checkout"] ? { checkout: resolve(flags["--checkout"]) } : {}),
        ...(flags["--override-radar"] !== undefined ? { overrideRadar: flags["--override-radar"] } : {}),
        ...(integration ? { integration } : {}),
        ...(flags["--product"]
          ? { product: JSON.parse(await readFile(resolve(flags["--product"]), "utf8")) }
          : {}),
      };
      if (flags["--dry-run"]) {
        const result = await client.invokePluginRpc("alliance-work", "members.accept_check", payload);
        output({
          dryRun: true,
          ok: Boolean(result.ok),
          blockers: result.blockers ?? [],
          ...(result.radarWarnings?.length ? { radarWarnings: result.radarWarnings } : {}),
        });
        if (!result.ok) process.exitCode = 1;
      } else {
        const result = await client.invokePluginRpc("alliance-work", "members.disposition", {
          ...payload,
          decision: "accepted",
        });
        output({ ...result, decisionActorLabel: decisionActorLabel(result) });
      }
    } finally {
      await client.close();
    }
  } else if (command === "close") {
    const ids = [
      ...new Set(
        (flags["--agent"] ?? "")
          .split(",")
          .map((id) => id.trim())
          .filter(Boolean),
      ),
    ];
    if (!ids.length || !flags["--reason"])
      throw new Error("Usage: alliance-work close --agent ID[,ID...] --reason TEXT");
    const actorId = caller();
    const client = await daemonClient(home, "alliance-acceptance");
    try {
      const closed = [];
      const failed = [];
      for (const agentId of ids) {
        try {
          const result = await client.invokePluginRpc("alliance-work", "members.disposition", {
            agentId,
            decision: "closed",
            candidate: "handback",
            evidence: flags["--reason"],
            actorId,
          });
          closed.push({ agentId, ...result, decisionActorLabel: decisionActorLabel(result) });
        } catch (error) {
          failed.push({ agentId, error: error.message });
        }
      }
      output(
        ids.length === 1 && !failed.length ? closed[0] : { closed: closed.length, results: closed, failed },
      );
      if (failed.length) process.exitCode = 1;
    } finally {
      await client.close();
    }
  } else if (command === "reject") {
    if (!flags["--agent"] || !flags["--reason"])
      throw new Error("Usage: alliance-work reject --agent ID --reason TEXT [--rework TEXT | --park]");
    if (flags["--rework"] && flags["--park"]) throw new Error("Choose --rework TEXT or --park, not both");
    const actorId = caller();
    const client = await daemonClient(home, "alliance-acceptance");
    try {
      const result = await client.invokePluginRpc("alliance-work", "members.disposition", {
        agentId: flags["--agent"],
        decision: "rejected",
        candidate: "handback",
        evidence: flags["--reason"],
        actorId,
        ...(flags["--rework"] ? { rework: flags["--rework"] } : {}),
        ...(flags["--park"] ? { park: true } : {}),
      });
      const idleWarning =
        !flags["--rework"] && !flags["--park"]
          ? (result.warning ??
            `Warning: ${flags["--agent"]} was NOT woken because --rework was omitted. Pass --rework TEXT, use alliance-work tell, pass --park, or close the lane.`)
          : undefined;
      const body = { ...result, decisionActorLabel: decisionActorLabel(result) };
      if (flags["--park"]) delete body.warning;
      else if (idleWarning && !body.warning) body.warning = idleWarning;
      output(body);
      if (idleWarning) console.error(idleWarning);
      if (flags["--rework"] && !result.rework?.sent) {
        process.exitCode = 1;
        console.error(
          `The rejection is recorded but the rework was not delivered${result.rework?.error ? ` (${result.rework.error})` : ""}.`,
        );
      }
    } finally {
      await client.close();
    }
  } else if (command === "install" || (command === "setup" && flags["--refresh"])) {
    if (flags["--codex-auth-from"] && flags["--separate-auth"])
      throw new Error("Choose shared or separate auth, not both.");
    output(
      await withMaintenance(home, async () => {
        const result = await activate(installOptions);
        const collected = await collectReleases({ home, apply: true, ...releaseAge() }).catch((error) => ({
          error: error.message,
        }));
        const summary = summarizeCollection(collected);
        if (summary) result.releasesRemoved = summary;
        return result;
      }),
    );
  } else if (command === "doctor" || command === "setup") {
    const result = await doctor(home);
    output(result);
    if (!result.ok) process.exitCode = 1;
  } else if (command === "auth") {
    if (positional[1] === "status") {
      const status = await authStatus(home);
      output(status);
      if (status.ready === false) process.exitCode = 1;
    } else if (positional[1] === "agy" && flags["--from"]) {
      await withMaintenance(home, () => setAgyAuthSource(home, resolve(flags["--from"])));
      output("Dedicated Alliance AGY login selected. Native AGY owns refresh; role homes remain separate.");
    } else if (positional[1] === "codex" && !!flags["--from"] !== !!flags["--separate"]) {
      await withMaintenance(home, async () => {
        await setAuthSource(home, flags["--from"] ?? null);
      });
      output(await authStatus(home));
      output(
        "Applies to newly opened Codex sessions in every role. Existing sessions keep their current auth mode.",
      );
    } else
      throw new Error(
        "Usage: alliance-work auth status | auth codex --from ~/.codex | auth codex --separate | auth agy --from /absolute/native-token-path",
      );
  } else if (command === "login") {
    const [, harness, role] = positional;
    if (
      !["codex", "claude", "pi", "devin", "agy"].includes(harness) ||
      !["director", "hq", "supervisor", "lead", "peer", "lens"].includes(role)
    )
      throw new Error(
        "Usage: alliance-work login <codex|claude|pi|devin|agy> <director|hq|supervisor|lead|peer|lens>",
      );
    run(
      process.execPath,
      [
        join(projectRoot, "scripts/launch.mjs"),
        home,
        `${harness}-${role}`,
        ...(harness === "codex"
          ? ["login"]
          : harness === "claude" || harness === "devin"
            ? ["auth", "login"]
            : harness === "agy"
              ? ["acp", "--login"]
              : []),
      ],
      { stdio: "inherit" },
    );
  } else if (command === "update") {
    const waitMs = flags["--wait-idle"] === undefined ? 0 : Number(flags["--wait-idle"]) * 60000;
    if (!Number.isFinite(waitMs) || waitMs < 0) throw new Error("--wait-idle takes minutes (0 or more).");
    const hold = !!flags["--hold"];
    if (hold && !waitMs) throw new Error(holdNeedsWait);
    const release = flags["--bundle"]
      ? await bundleRelease(resolve(flags["--bundle"]))
      : releaseInfo(flags["--version-tag"]);
    const current = await installation(home);
    if (!release) {
      output(`No stable GitHub release is published in ${repository}. Installation unchanged.`);
      if (!flags["--check"]) process.exitCode = 1;
    } else if (flags["--check"])
      output({
        current: current?.version ?? pkg.version,
        latest: release.tagName,
        url: release.url,
        updateAvailable: isNewerRelease(release.tagName, current?.version ?? pkg.version),
      });
    else if (!current) throw new Error("Run ./install.sh first; this home has no installation record.");
    else if (!isNewerRelease(release.tagName, current.version))
      output(
        `Installed v${current.version}; no newer release. Use setup --refresh to refresh managed profiles.`,
      );
    else {
      if (waitMs && (process.env.PASEO_AGENT_ID || process.env.ALLIANCE_ROLE))
        throw new Error(
          "An agent waiting for idleness would wait for itself. Run this from a terminal, or use deploy --detach.",
        );
      const report = (line) => console.error(`[alliance-work] ${line}`);
      output(
        await withMaintenance(
          home,
          async () => {
            process.env.PATH = await harnessPath(home);
            const deadline = Date.now() + waitMs;
            const idle = () =>
              waitForIdle(current.paseoHome, Math.max(0, deadline - Date.now()), {
                report,
                refuseStopped: !!flags["--bundle"],
              });
            let since = null;
            const take = async () => {
              try {
                since ??= await pauseScheduler(home);
                return null;
              } catch (error) {
                if (/^Another maintenance operation/.test(error.message))
                  return "another maintenance command holds the scheduler pause";
                throw error;
              }
            };
            const unpause = async () => {
              await resumeScheduler(home);
              since = null;
            };
            const pause = async (state) => {
              const busy = await take();
              if (busy) return busy;
              if (state.daemon || (await schedulerPausedAt(current.paseoHome, since))) return null;
              if (!hold) await unpause();
              return "no scheduler round confirmed the pause";
            };
            if (!waitMs) await idle();
            const root = await downloadRelease(home, release);
            const removeStaged = () => rmSync(root, { recursive: true, force: true });
            onInterrupt.add(removeStaged);
            let activated = false;
            let keep = false;
            try {
              if (hold) {
                for (let busy = await take(); busy; busy = await take()) {
                  if (Date.now() >= deadline)
                    throw new Error(
                      `Update blocked before the wait (${busy}); wait deadline reached. Installation unchanged.`,
                    );
                  report(`Pause deferred: ${busy}. Waiting…`);
                  await sleep(20000);
                }
              }
              for (;;) {
                const state = await idle();
                const held = waitMs ? await pause(state) : null;
                if (held) {
                  if (Date.now() >= deadline)
                    throw new Error(
                      `Update blocked at activation (${held}); wait deadline reached. Installation unchanged.`,
                    );
                  report(`Activation deferred: ${held}. Waiting…`);
                  await sleep(20000);
                  continue;
                }
                const installed = await installation(home);
                if (!installed) throw new Error("The installation record disappeared; nothing activated.");
                if (!isNewerRelease(release.tagName, installed.version))
                  return `v${installed.version} is installed now; ${release.tagName} was not activated.`;
                onInterrupt.delete(removeStaged);
                const child = spawnSync(
                  process.execPath,
                  [
                    join(root, "scripts/cli.mjs"),
                    "install",
                    "--home",
                    home,
                    "--paseo-home",
                    current.paseoHome,
                  ],
                  {
                    stdio: "inherit",
                    env: { ...process.env, ALLIANCE_PARENT_MAINTENANCE: String(process.pid) },
                  },
                );
                if (child.status === 0) {
                  activated = true;
                  break;
                }
                if (child.status === BUSY_EXIT) {
                  onInterrupt.add(removeStaged);
                  if (waitMs && !hold) await unpause();
                  if (Date.now() < deadline) continue;
                  throw new Error(
                    "Update blocked at activation; wait deadline reached. Installation unchanged.",
                  );
                }
                keep = true;
                throw new Error(
                  `Candidate activation failed (${child.signal ? `interrupted by ${child.signal}` : `exit ${child.status}`}). Staged release kept at ${root}.`,
                );
              }
            } finally {
              onInterrupt.delete(removeStaged);
              if (!activated && !keep) await rm(root, { recursive: true, force: true });
            }
            if (flags["--bundle"]) await removeBundleBoot(resolve(flags["--bundle"])).catch(() => undefined);
            return { updated: release.tagName, root };
          },
          { pause: !waitMs },
        ),
      );
    }
  } else if (command === "deploy") {
    const fleetPath = join(home, "fleet.json");
    let hosts = repeated["--host"];
    if (!hosts.length)
      hosts = await readFile(fleetPath, "utf8")
        .then((text) => JSON.parse(text).hosts ?? [])
        .catch(() => []);
    const result = await deploy({
      hosts,
      tag: flags["--version-tag"],
      waitIdle: flags["--wait-idle"] === undefined ? 0 : Number(flags["--wait-idle"]),
      hold: !!flags["--hold"],
      detach: !!flags["--detach"],
      remoteHome: flags["--remote-home"],
    });
    if (flags["--remember"] && repeated["--host"].length)
      await writeFile(fleetPath, `${JSON.stringify({ hosts: repeated["--host"] }, null, 2)}\n`, {
        mode: 0o600,
      });
    output(result);
    if (result.results.some((r) => !r.ok && !r.detached)) process.exitCode = 1;
  } else if (command === "fleet" && positional[1] === "status") {
    const report = await fleetStatus({
      hosts: await fleetHosts(home, repeated["--host"]),
      home,
      remoteHome: flags["--remote-home"],
      timeoutMs: flags["--timeout-ms"] === undefined ? undefined : Number(flags["--timeout-ms"]),
    });
    console.log(flags["--json"] ? JSON.stringify(report, null, 2) : formatFleet(report));
    if (report.hosts.some((h) => !h.ok)) process.exitCode = 1;
  } else if (command === "cleanup" && positional[1] === "releases") {
    if (
      flags["--apply"] &&
      (process.env.PASEO_AGENT_ID || process.env.ALLIANCE_ROLE || process.env.ALLIANCE_BOUND_ROOM)
    )
      throw new Error("cleanup --apply belongs to the Human; run outside an agent session.");
    const collect = (apply) => collectReleases({ home, apply, ...releaseAge() });
    const result = flags["--apply"]
      ? await withMaintenance(home, () => collect(true), { pause: false })
      : await collect(false);
    output(flags["--json"] ? result : describeCollection(result));
    if (result.failed.length) process.exitCode = 1;
    if (!flags["--apply"] && result.remove.length)
      console.error(
        `Nothing deleted. Run with --apply to remove ${result.remove.length} of ${result.remove.length + result.keep.length}.`,
      );
  } else if (command === "rollback") {
    const current = await installation(home);
    if (!current?.previous) throw new Error("No previous installation is recorded.");
    output(
      await withMaintenance(home, async () => {
        const result = await activate({
          ...installOptions,
          root: current.previous.root,
          paseoHome: current.paseoHome,
        });
        return result;
      }),
    );
  } else {
    throw new Error(`Unknown command ${command}. Run alliance-work --help.`);
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  const busy =
    error instanceof Error &&
    /^Update blocked/.test(error.message) &&
    !/could not|unverified/i.test(error.message);
  process.exitCode = busy ? BUSY_EXIT : 1;
}
