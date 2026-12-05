import { join } from "node:path";
import { agyEnv } from "../shared/agy-sandbox.mjs";

export function profileEnvironment(
  profile,
  home,
  ambient = process.env,
  credentials = {},
  osHome = profile.osHome,
) {
  /** @type {Record<string,string>} */
  const env = {};
  for (const [key, value] of Object.entries(ambient)) {
    if (
      value !== undefined &&
      /^(PATH|LANG|LC_.*|TZ|TERM|COLORTERM|TMPDIR|TMP|TEMP|USER|LOGNAME|PASEO_.*|ALLIANCE_CLAUDE_ACCOUNT|ALLIANCE_CODEX_ACCOUNT|ALLIANCE_AGY_CONTEXT|ALLIANCE_BOUND_ROOM|ALLIANCE_WORKSPACE_CWD|ALLIANCE_ASSIGNMENT|ALLIANCE_ARTIFACTS|ALLIANCE_REPORTS_DIR|ALLIANCE_SCRATCH|ALLIANCE_SCRATCH_ROOT|ALLIANCE_CONTEXT|ALLIANCE_DEVIN_CONTEXT|SSL_CERT_FILE|SSL_CERT_DIR|HTTPS?_PROXY|NO_PROXY)$/i.test(
        key,
      )
    )
      env[key] = value;
  }
  for (const [key, value] of Object.entries(credentials)) {
    if (
      typeof value !== "string" ||
      (key === "CLAUDE_CODE_OAUTH_TOKEN" && profile.harness !== "claude") ||
      !/^(CLAUDE_CODE_OAUTH_TOKEN|ANTHROPIC_API_KEY|ANTHROPIC_BASE_URL|OPENAI_API_KEY|OPENAI_BASE_URL|GEMINI_API_KEY|GOOGLE_API_KEY)$/.test(
        key,
      )
    )
      throw new Error(`Unsupported Alliance credential variable: ${key}`);
    env[key] = value;
  }
  Object.assign(env, {
    HOME: osHome,
    XDG_CONFIG_HOME: join(osHome, ".config"),
    XDG_DATA_HOME: join(osHome, ".local/share"),
    XDG_STATE_HOME: join(osHome, ".local/state"),
    XDG_CACHE_HOME: join(osHome, ".cache"),
    ALLIANCE_WORK_HOME: home,
    ALLIANCE_REPORTS_DIR: join(home, "reports"),
    ALLIANCE_ROLE: profile.role,
    CODEX_HOME: profile.harness === "codex" ? profile.home : join(osHome, ".codex"),
    CLAUDE_CONFIG_DIR: profile.harness === "claude" ? profile.home : join(osHome, ".claude"),
    PI_CODING_AGENT_DIR: profile.harness === "pi" ? profile.home : join(osHome, ".pi"),
    ...(profile.harness === "agy" ? agyEnv(ambient) : {}),
  });
  if (profile.harness === "pi") env.PI_CURSOR_SYSTEM_CREDENTIALS = "0";
  return env;
}
