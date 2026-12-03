import { randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { assertNoLinks } from "./profile-integrity.mjs";

/**
 * The account-admin passphrase on disk: `<home>/account-gate.json`, owner-only, a salted scrypt hash and the
 * wrong-attempt counter. Shared by the plugin (unlock) and the Human's terminal command (set / change).
 * The first passphrase is set ONLY by the terminal command, never over RPC.
 */
export const GATE_FILE = "account-gate.json";
export const MIN_PASSPHRASE = 10;
export const MAX_FAILURES = 5;
export const LOCKOUT_MS = 15 * 60_000;
export const SET_COMMAND = "alliance-work accounts set-passphrase";

export class GateError extends Error {
  /** @param {string} message @param {"not-configured"|"already-configured"|"locked-out"|"wrong-passphrase"|"no-grant"|"weak"} code */
  constructor(message, code) {
    super(message);
    this.code = code;
  }
}

/** @typedef {{version: 1, setAt: string, salt: string, hash: string, failures: number, lockedUntil: number|null}} Stored */

const derive = (passphrase, salt) =>
  new Promise((resolve, reject) =>
    scrypt(
      passphrase.normalize("NFKC"),
      salt,
      64,
      { N: 2 ** 15, r: 8, p: 1, maxmem: 128 * 1024 * 1024 },
      (error, key) => (error ? reject(error) : resolve(key)),
    ),
  );

/** Owner-only, atomic: a half-written gate file never exists. */
async function atomicWrite(path, value) {
  await assertNoLinks(path);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const staged = `${path}.${randomBytes(8).toString("hex")}.tmp`;
  try {
    await writeFile(staged, value, { mode: 0o600, flag: "wx" });
    await rename(staged, path);
  } finally {
    await rm(staged, { force: true });
  }
}

const file = (home) => join(home, GATE_FILE);
/** @returns {Promise<Stored|null>} */
export async function readGate(home) {
  try {
    const value = JSON.parse(await readFile(file(home), "utf8"));
    return value?.version === 1 ? value : null;
  } catch {
    return null;
  }
}
const write = (home, stored) => atomicWrite(file(home), `${JSON.stringify(stored, null, 2)}\n`);
/** What a grant is bound to: a new passphrase invalidates every grant. */
export const generationOf = (stored) => `${stored.setAt}:${stored.hash.slice(0, 16)}`;

/** First passphrase. Refused when one exists (changing needs the old one). Called by the terminal command only. */
export async function createPassphrase(home, passphrase, now = Date.now()) {
  if (await readGate(home))
    throw new GateError(
      "A passphrase is already set. Change it with the old one, or reset it on this host.",
      "already-configured",
    );
  return store(home, passphrase, now);
}
async function store(home, passphrase, now) {
  if (typeof passphrase !== "string" || passphrase.length < MIN_PASSPHRASE)
    throw new GateError(`The passphrase needs at least ${MIN_PASSPHRASE} characters.`, "weak");
  const salt = randomBytes(16);
  /** @type {Stored} */
  const next = {
    version: 1,
    setAt: new Date(now).toISOString(),
    salt: salt.toString("base64"),
    hash: (await derive(passphrase, salt)).toString("base64"),
    failures: 0,
    lockedUntil: null,
  };
  await write(home, next);
  return next;
}

/** The stored gate when `passphrase` is right; counts a wrong one, and locks out after MAX_FAILURES. */
export async function checkPassphrase(home, passphrase, now = Date.now()) {
  const stored = await readGate(home);
  if (!stored)
    throw new GateError(
      `No account-admin passphrase is set. Set one in a terminal on this host: ${SET_COMMAND}`,
      "not-configured",
    );
  if (stored.lockedUntil && stored.lockedUntil > now)
    throw new GateError(
      `Too many wrong passphrases. Locked until ${new Date(stored.lockedUntil).toISOString()}.`,
      "locked-out",
    );
  const expected = Buffer.from(stored.hash, "base64");
  const actual = await derive(passphrase, Buffer.from(stored.salt, "base64"));
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
    const failures = (stored.lockedUntil && stored.lockedUntil <= now ? 0 : stored.failures) + 1;
    const lockedUntil = failures >= MAX_FAILURES ? now + LOCKOUT_MS : null;
    await write(home, { ...stored, failures: lockedUntil ? 0 : failures, lockedUntil });
    throw new GateError(
      lockedUntil
        ? `Too many wrong passphrases. Locked until ${new Date(lockedUntil).toISOString()}.`
        : "Wrong passphrase.",
      lockedUntil ? "locked-out" : "wrong-passphrase",
    );
  }
  if (stored.failures || stored.lockedUntil) await write(home, { ...stored, failures: 0, lockedUntil: null });
  return stored;
}

/** Change: needs the old passphrase (counted and locked out like an unlock). */
export async function changePassphrase(home, oldPassphrase, newPassphrase, now = Date.now()) {
  await checkPassphrase(home, oldPassphrase, now);
  return store(home, newPassphrase, now);
}

/** The reset: forget the passphrase (and with it every grant). Done on the host by the Human. */
export async function resetGate(home) {
  await rm(file(home), { force: true });
}
