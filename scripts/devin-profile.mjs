import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { materializeSkillBundle } from "../server/project-skills.mjs";

const shellQuote = (word) => "'" + word.replaceAll("'", "'\\''") + "'";

export function devinConfig(root) {
  const command = [process.execPath, join(root, "scripts/devin-context-hook.mjs")].map(shellQuote).join(" ");
  const hook = [{ hooks: [{ type: "command", command }] }];
  return (
    JSON.stringify(
      {
        version: 1,
        subagents_enabled: false,
        read_config_from: {
          agents_standard: true,
          claude: false,
          codex: false,
          copilot: false,
          cursor: false,
          kiro: false,
          opencode: false,
          windsurf: false,
          zed: false,
          cloud: false,
        },
        hooks: { SessionStart: hook, PostCompaction: hook, UserPromptSubmit: hook },
      },
      null,
      2,
    ) + "\n"
  );
}

export async function devinLaunch(profile, bundle, env, args, cwd) {
  if (process.platform !== "darwin")
    throw new Error("The Devin ACP pilot requires macOS workspace discovery isolation.");
  const directory = join(profile.osHome, ".config/devin");
  const config = await readFile(join(directory, "config.json"), "utf8");
  const rule = await readFile(join(directory, "AGENTS.md"), "utf8");
  const revision = createHash("sha256").update(bundle.digest).update(config).update(rule).digest("hex");
  const configHome = join(profile.home, "devin-catalogs", revision);
  await materializeSkillBundle(join(configHome, "devin"), bundle, { "AGENTS.md": rule });
  const policy = fileURLToPath(new URL("./devin-discovery.sb", import.meta.url));
  return {
    executable: "/usr/bin/sandbox-exec",
    args: [
      "-f",
      policy,
      profile.executable,
      "--config",
      join(directory, "config.json"),
      "--process-model",
      "in-process",
      ...args,
    ],
    env: { ...env, XDG_CONFIG_HOME: configHome, ALLIANCE_DEVIN_RULE: join(configHome, "devin/AGENTS.md") },
    cwd,
    authSource: undefined,
  };
}
