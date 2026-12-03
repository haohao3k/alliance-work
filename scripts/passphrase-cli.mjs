import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";
import {
  changePassphrase,
  createPassphrase,
  MIN_PASSPHRASE,
  readGate,
} from "../server/account-gate-store.mjs";

/** One line typed on the terminal, not echoed. The label goes to stderr; nothing typed is ever written anywhere. */
async function readHidden(label, { input = process.stdin, labels = process.stderr } = {}) {
  labels.write(label);
  const silent = new Writable({
    write(_chunk, _encoding, done) {
      done();
    },
  });
  const reader = createInterface({ input, output: silent, terminal: true });
  try {
    return await reader.question("");
  } finally {
    reader.close();
    labels.write("\n");
  }
}

/**
 * `alliance-work accounts set-passphrase`: the ONLY way to set the account-admin passphrase. It needs a real
 * terminal (the passphrase is typed, never piped or passed as an argument) and the caller has already been
 * refused if an agent environment is set. Changing an existing passphrase asks for the old one first.
 */
export async function setPassphraseCommand(home, { input = process.stdin, errors = process.stderr } = {}) {
  if (!input.isTTY || !errors.isTTY)
    throw new Error(
      "set-passphrase needs a real terminal: the passphrase is typed on a hidden prompt, never piped or passed as an argument.",
    );
  const existing = await readGate(home);
  const old = existing ? await readHidden("Current passphrase: ", { input, labels: errors }) : null;
  const next = await readHidden(`New passphrase (at least ${MIN_PASSPHRASE} characters): `, {
    input,
    labels: errors,
  });
  const again = await readHidden("New passphrase again: ", { input, labels: errors });
  if (next !== again) throw new Error("The two entries differ. Nothing was changed.");
  const stored = existing ? await changePassphrase(home, old, next) : await createPassphrase(home, next);
  return {
    set: true,
    changed: Boolean(existing),
    setAt: stored.setAt,
    next: "Open Alliance Work settings, Accounts & pools, and unlock with this passphrase.",
  };
}
