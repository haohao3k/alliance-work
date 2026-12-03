import { constants } from "node:fs";
import { copyFile, open, readdir, readFile, rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";

/**
 * Codex refuses a resumed thread whose reasoning items were encrypted for another account's session
 * or no longer verify: the turn fails with a 400 `invalid_encrypted_content` (willRetry=false). The
 * items are only the model's prior chain of thought; dropping them lets the same thread continue.
 */
export const invalidEncryptedContent = (error: string | undefined) =>
  !!error && /invalid_encrypted_content/.test(error);

type Item = { type?: unknown; encrypted_content?: unknown } & Record<string, unknown>;
const isItem = (value: unknown): value is Item =>
  !!value && typeof value === "object" && !Array.isArray(value);

/** Drop the reasoning items; elsewhere only the `encrypted_content` key goes, and compaction items stay whole. */
function stripItems(items: unknown[]) {
  let dropped = 0;
  const kept: unknown[] = [];
  for (const item of items) {
    if (isItem(item) && item.type === "reasoning") {
      dropped++;
      continue;
    }
    if (isItem(item) && item.type !== "compaction" && "encrypted_content" in item) {
      const { encrypted_content: _removed, ...rest } = item;
      dropped++;
      kept.push(rest);
    } else kept.push(item);
  }
  return { kept, dropped };
}

/**
 * The rollout (JSONL) without anything the other side cannot verify. Lines that need no change are
 * returned byte for byte, so the thread's history, ordering and tool results are untouched.
 */
export function stripReasoning(rollout: string) {
  let dropped = 0;
  const lines = rollout.split("\n");
  const out: string[] = [];
  for (const line of lines) {
    if (!line.trim()) {
      out.push(line);
      continue;
    }
    let record: { type?: unknown; payload?: unknown } & Record<string, unknown>;
    try {
      record = JSON.parse(line);
    } catch {
      out.push(line);
      continue;
    }
    const payload = record.payload;
    if (record.type === "response_item" && isItem(payload)) {
      if (payload.type === "reasoning") {
        dropped++;
        continue;
      }
      if (payload.type !== "compaction" && "encrypted_content" in payload) {
        const { encrypted_content: _removed, ...rest } = payload;
        dropped++;
        out.push(JSON.stringify({ ...record, payload: rest }));
        continue;
      }
    } else if (record.type === "compacted" && isItem(payload) && Array.isArray(payload.replacement_history)) {
      const history = stripItems(payload.replacement_history);
      if (history.dropped) {
        dropped += history.dropped;
        out.push(JSON.stringify({ ...record, payload: { ...payload, replacement_history: history.kept } }));
        continue;
      }
    }
    out.push(line);
  }
  return { text: out.join("\n"), dropped };
}

/**
 * Strip a rollout file in place: the original is kept once as `<path>.orig` (never overwritten by a
 * later strip), the stripped copy is written beside it and renamed over the rollout, so a crash leaves
 * either the whole old file or the whole new one. Returns how many items were dropped (0 = nothing to do).
 */
export async function stripRolloutFile(path: string) {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  let text: string;
  let mode: number;
  try {
    text = await handle.readFile("utf8");
    mode = (await handle.stat()).mode & 0o777;
  } finally {
    await handle.close();
  }
  const result = stripReasoning(text);
  if (!result.dropped) return 0;
  await copyFile(path, `${path}.orig`, constants.COPYFILE_EXCL).catch((error) => {
    if (error.code !== "EEXIST") throw error;
  });
  const staged = `${path}.${process.pid}.strip.tmp`;
  try {
    const out = await open(staged, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, mode);
    try {
      await out.writeFile(result.text);
      await out.sync();
    } finally {
      await out.close();
    }
    await rename(staged, path);
  } finally {
    await rm(staged, { force: true });
  }
  return result.dropped;
}

/** The thread's rollout under a CODEX_HOME (`sessions/YYYY/MM/DD/rollout-<time>-<threadId>.jsonl`), or null. */
export async function findRollout(codexHome: string, threadId: string) {
  if (!/^[0-9a-f-]{8,64}$/i.test(threadId)) return null;
  const root = join(codexHome, "sessions");
  const walk = async (dir: string, depth: number): Promise<string | null> => {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const path = join(dir, entry.name);
      if (entry.isDirectory() && !entry.isSymbolicLink() && depth < 3) {
        const found = await walk(path, depth + 1);
        if (found) return found;
      } else if (
        entry.isFile() &&
        entry.name.startsWith("rollout-") &&
        entry.name.endsWith(`-${threadId}.jsonl`) &&
        (await stat(path)).isFile()
      )
        return path;
    }
    return null;
  };
  return walk(root, 0);
}

/** The item id a Codex `invalid_encrypted_content` error names (`rs_…` for reasoning), or null. */
export const failedItemId = (error: string) => /\b(?:rs|fc|ctc|msg)_[A-Za-z0-9]{8,}/.exec(error)?.[0] ?? null;

/**
 * The rollout holding an item, among the newest rollouts under a CODEX_HOME. The failing turn names the
 * item, not the thread, and a role home holds the rollouts of every thread it ever ran.
 */
export async function findRolloutByItem(codexHome: string, itemId: string, limit = 60) {
  if (!/^[A-Za-z0-9_]+$/.test(itemId)) return null;
  const files: { path: string; mtime: number }[] = [];
  const walk = async (dir: string, depth: number): Promise<void> => {
    for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
      const path = join(dir, entry.name);
      if (entry.isDirectory() && !entry.isSymbolicLink() && depth < 3) await walk(path, depth + 1);
      else if (entry.isFile() && /^rollout-.*\.jsonl$/.test(entry.name))
        files.push({ path, mtime: (await stat(path)).mtimeMs });
    }
  };
  await walk(join(codexHome, "sessions"), 0);
  for (const { path } of files.sort((a, b) => b.mtime - a.mtime).slice(0, limit))
    if ((await readFile(path, "utf8").catch(() => "")).includes(itemId)) return path;
  return null;
}
