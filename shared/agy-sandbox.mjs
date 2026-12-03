/**
 * AGY can migrate its file token into the macOS user's shared Keychain on refresh, which would
 * collide between accounts. Every agy process Alliance starts (sessions, models, /usage, login)
 * runs under this profile on macOS; other platforms run agy directly.
 */
export const AGY_KEYCHAIN_DENY =
  '(version 1) (allow default) (deny process-exec (literal "/usr/bin/security"))';

export function agyCommand(executable, args, platform = process.platform) {
  return platform === "darwin"
    ? { executable: "/usr/bin/sandbox-exec", args: ["-p", AGY_KEYCHAIN_DENY, executable, ...args] }
    : { executable, args };
}

/**
 * On Linux agy probes the Secret Service keyring before its token file, and a keyring entry is keyed
 * by service and user, not HOME, so one entry would be shared by every role and account. agy uses
 * its file when it sees an SSH session, so every agy process Alliance starts says it is in one
 * (a real SSH_CONNECTION is kept). macOS isolates the Keychain by sandbox.
 */
export function agyEnv(ambient = process.env, platform = process.platform) {
  return platform === "darwin" ? {} : { SSH_CONNECTION: ambient.SSH_CONNECTION || "alliance 0 alliance 0" };
}
