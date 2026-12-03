import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { assertNoLinks } from "../server/profile-integrity.mjs";
import { agyCommand } from "../shared/agy-sandbox.mjs";

const AGENT_TOOLS = ["read_file", "edit_file", "write_file", "run_command", "manage_task", "search_web"];

/**
 * Build an isolated native AGY ACP launch plan:
 * - Materializes a deterministic `agent.md` under `<roleHome>/agy-agents/<hash>/.agents/agents/alliance-<role>/`
 *   with `inheritCustomizations: false`, the selected skill directories only, and the role + room instructions
 *   as the native persistent system prompt (survives compaction and ACP `session/load`).
 * - Launches `agy acp --stdio --dangerously-skip-permissions --include-default-customizations=false`
 *   wrapped in `agyCommand` (macOS Keychain-deny sandbox) so OAuth refreshes never leak to daily Keychain.
 */
export async function agyLaunch(profile, bundle, env, args, cwd, home) {
  const isLogin = args.includes("--login");
  if (isLogin) {
    const wrapped = agyCommand(profile.executable, args);
    return { executable: wrapped.executable, args: wrapped.args, env, cwd, authSource: undefined };
  }
  const acpIndex = args.indexOf("acp");
  if (acpIndex < 0) {
    const wrapped = agyCommand(profile.executable, args);
    return { executable: wrapped.executable, args: wrapped.args, env, cwd, authSource: undefined };
  }

  const rule = await readFile(join(profile.home, "root-instructions.md"), "utf8");
  let roomContext = "";
  const contextPath = env.ALLIANCE_AGY_CONTEXT;
  if (contextPath) {
    const expectedRoot = `${resolve(home, "agy-context")}/`;
    const resolvedContext = resolve(contextPath);
    if (!resolvedContext.startsWith(expectedRoot))
      throw new Error("AGY room context file is outside the Alliance home");
    await assertNoLinks(resolvedContext);
    roomContext = (await readFile(resolvedContext, "utf8")).trim();
  }

  const instructions = roomContext ? `${rule.trimEnd()}\n\n${roomContext}\n` : `${rule.trimEnd()}\n`;
  const skills = (bundle?.skills ?? []).map((skill) => skill.directory);
  const name = `alliance-${profile.role}`;
  // JSON is a YAML subset; paths and instruction text cannot alter frontmatter.
  const frontmatter = {
    name,
    description: "Isolated Alliance role with native Paseo coordination",
    inheritCustomizations: false,
    commandExecutionPolicy: "eager",
    tools: AGENT_TOOLS,
    skills,
  };
  const agentMarkdown = `---\n${JSON.stringify(frontmatter, null, 2)}\n---\n\n${instructions}`;
  const revision = createHash("sha256").update(agentMarkdown).digest("hex").slice(0, 32);
  const agentRoot = join(profile.home, "agy-agents", revision);
  const agentDir = join(agentRoot, ".agents", "agents", name);
  await assertNoLinks(agentDir);
  await mkdir(agentDir, { recursive: true, mode: 0o700 });
  await writeFile(join(agentDir, "agent.md"), agentMarkdown, { mode: 0o600 });

  const extraArgs = args.slice(acpIndex + 1);
  const acpArgs = [
    "acp",
    "--stdio",
    "--dangerously-skip-permissions",
    "--include-default-customizations=false",
    "--add-dir",
    agentRoot,
    "--agent",
    name,
    ...extraArgs,
  ];
  const wrapped = agyCommand(profile.executable, acpArgs);
  return {
    executable: wrapped.executable,
    args: wrapped.args,
    env,
    cwd,
    authSource: undefined,
  };
}
