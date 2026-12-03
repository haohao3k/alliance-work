import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { bindingReferences, namedUnder } from "../server/evidence-refs.mjs";
import { cleanOwnScratch, ownScratch } from "../server/scratch.mjs";

const human = (bytes) =>
  bytes >= 2 ** 30
    ? `${(bytes / 2 ** 30).toFixed(1)} GiB`
    : bytes >= 2 ** 20
      ? `${(bytes / 2 ** 20).toFixed(1)} MiB`
      : bytes >= 2 ** 10
        ? `${(bytes / 2 ** 10).toFixed(1)} KiB`
        : `${bytes} B`;

/** Rooms and members, read straight from the store so a stopped daemon does not matter. */
export function snapshot(home) {
  const path = join(home, "rooms.sqlite");
  if (!existsSync(path)) return { rooms: [], members: [], jobs: [], obligations: [] };
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const tables = new Set(
      db
        .prepare("SELECT name FROM sqlite_master WHERE type='table'")
        .all()
        .map((row) => row.name),
    );
    const optional = (table) =>
      tables.has(table)
        ? db
            .prepare(`SELECT data FROM ${table}`)
            .all()
            .map((row) => JSON.parse(row.data))
        : [];
    return {
      jobs: optional("jobs"),
      obligations: optional("obligations"),
      rooms: db
        .prepare("SELECT data FROM rooms")
        .all()
        .map((row) => JSON.parse(row.data)),
      members: db
        .prepare("SELECT data FROM members")
        .all()
        .map((row) => JSON.parse(row.data)),
    };
  } finally {
    db.close();
  }
}

/** `scratch clean [PATH]`: empties this session's own scratch, never evidence a record still names. */
export async function scratchCommand(home, positional, flags, env = process.env) {
  const [, action] = positional;
  if (action !== "clean") throw new Error("Usage: alliance-work scratch clean [PATH]");
  const own = await ownScratch(home, env);
  const aim = own ? (positional[2] ? resolve(own, positional[2]) : own) : null;
  const reason = aim ? namedUnder(aim, await bindingReferences(snapshot(home))) : null;
  if (reason)
    throw new Error(
      `Warning: ${reason}; nothing was removed. Preserve the evidence or record replacement evidence before cleaning.`,
    );
  const result = await cleanOwnScratch(home, env, positional[2]);
  return flags["--json"]
    ? result
    : `${positional[2] ? "Removed" : "Emptied"} ${result.path}: ${result.removed} entries, ${human(result.bytes)}${result.skipped.length ? `; left ${result.skipped.length} (other filesystem or unremovable)` : ""}`;
}
