import { createHash } from "node:crypto";
import { mkdir, readFile, stat, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

// Devin accepts additionalContext on SessionStart and UserPromptSubmit. PostCompaction only
// signals that the summary was committed. Its next prompt reattaches the role once.
export async function devinHook(event, env) {
  if (!env.PASEO_AGENT_ID || !env.ALLIANCE_BOUND_ROOM) return;
  const { hook_event_name: name, session_id: session } = event;
  if (typeof session !== "string" || !session) throw new Error("Devin hook lacks its native session ID");
  const key = createHash("sha256")
    .update(JSON.stringify([env.PASEO_AGENT_ID, session]))
    .digest("hex");
  const state = join(env.XDG_STATE_HOME, "alliance-devin");
  const marker = join(state, key);
  if (name === "PostCompaction") {
    await mkdir(state, { recursive: true, mode: 0o700 });
    await writeFile(marker, "", { mode: 0o600 });
    return;
  }
  if (name !== "UserPromptSubmit" && name !== "SessionStart") return;
  const compacted = await stat(marker).then(
    () => true,
    (error) => {
      if (error.code === "ENOENT") return false;
      throw error;
    },
  );
  if (name === "UserPromptSubmit" && !compacted) return;
  const context = [`Your Alliance role is ${env.ALLIANCE_ROLE}. Room: ${env.ALLIANCE_BOUND_ROOM}.`];
  if (compacted) context.push(await readFile(env.ALLIANCE_DEVIN_RULE, "utf8"));
  if (env.ALLIANCE_DEVIN_CONTEXT) context.push(await readFile(env.ALLIANCE_DEVIN_CONTEXT, "utf8"));
  if (env.ALLIANCE_ASSIGNMENT) context.push(`Your durable assignment: ${env.ALLIANCE_ASSIGNMENT}`);
  if (env.ALLIANCE_CONTEXT)
    context.push(`Recover current ownership and obligations from ${env.ALLIANCE_CONTEXT}.`);
  if (compacted) {
    const consumed = await unlink(marker).then(
      () => true,
      (error) => {
        if (error.code === "ENOENT") return false;
        throw error;
      },
    );
    if (!consumed && name === "UserPromptSubmit") return;
  }
  return { hookSpecificOutput: { hookEventName: name, additionalContext: context.join("\n\n") } };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let input = "";
  for await (const chunk of process.stdin) input += chunk;
  const result = await devinHook(JSON.parse(input), process.env);
  if (result) process.stdout.write(JSON.stringify(result));
}
