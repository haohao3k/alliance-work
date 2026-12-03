import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/**
 * Stable OS process start identity for a PID so a reused PID cannot spoof a recorded runtime.
 * Returns null when the PID is not running or cannot be verified.
 * @param {number} pid
 * @returns {Promise<string | null>}
 */
export async function processIdentity(pid) {
  if (!Number.isSafeInteger(pid) || pid < 2) return null;
  try {
    if (process.platform === "linux") {
      const stat = await readFile(`/proc/${pid}/stat`, "utf8");
      const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      const start = fields[19];
      return start ? `linux:${pid}:${start}` : null;
    }
    const { stdout } = await execFileAsync("ps", ["-p", String(pid), "-o", "lstart="], {
      timeout: 3000,
    });
    const started = stdout.trim();
    return started ? `posix:${pid}:${started}` : null;
  } catch {
    return null;
  }
}
