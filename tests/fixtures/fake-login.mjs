// A stand-in for a harness's login program: a plain script that prints a sign-in URL, reads one line and
// writes a FAKE credential. Never a real claude/codex. Usage: fake-login.mjs --mode=MODE ...harness args
import { appendFileSync, chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const args = process.argv.slice(2);
const mode = args.find((arg) => arg.startsWith("--mode="))?.slice(7) ?? "ok";
const rest = args.filter((arg) => !arg.startsWith("--mode="));
const ESC = String.fromCharCode(27);
const BEL = String.fromCharCode(7);
export const FAKE_TOKEN = "sk-ant-oat01-FAKEFAKEFAKEFAKEFAKEFAKEFAKE0123456789";
const log = join(process.env.HOME, "fake-login-seen.json");
mkdirSync(dirname(log), { recursive: true });
writeFileSync(
  log,
  JSON.stringify({
    pid: process.pid,
    argv: rest,
    env: process.env,
    tty: [process.stdin.isTTY, process.stdout.isTTY],
  }),
);

const readLine = () =>
  new Promise((resolve) => {
    let buffer = "";
    process.stdin.setEncoding("utf8");
    if (process.stdin.isTTY) process.stdin.setRawMode(true);
    process.stdin.on("data", (chunk) => {
      buffer += chunk;
      const end = buffer.search(/[\r\n]/);
      if (end >= 0) resolve(buffer.slice(0, end));
    });
  });
const writeSecret = (path, body) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, body, { mode: mode === "loose" ? 0o644 : 0o600 });
  if (mode === "loose") chmodSync(path, 0o644);
};
const hang = () => new Promise(() => setInterval(() => {}, 1000));

if (rest[0] === "login" && rest.includes("--device-auth")) {
  // codex: device flow, nothing pasted; auth.json appears in CODEX_HOME.
  console.log(`Follow these steps to sign in with ChatGPT using device code authorization:\n`);
  console.log(
    `1. Open this link in your browser and sign in to your account\n   ${ESC}[94mhttps://auth.openai.com/codex/device${ESC}[0m\n`,
  );
  console.log(
    `2. Enter this one-time code ${ESC}[90m(expires in 15 minutes)${ESC}[0m\n   ${ESC}[94mN80F-SIO7A${ESC}[0m\n`,
  );
  if (mode === "hang") await hang();
  await new Promise((resolve) => setTimeout(resolve, mode === "slow" ? 6000 : 200));
  if (mode !== "no-token")
    writeSecret(join(process.env.CODEX_HOME, "auth.json"), '{"tokens":{"refresh_token":"FAKE-REFRESH"}}\n');
  process.exit(mode === "reject" ? 1 : 0);
} else if (rest[0] === "setup-token") {
  // claude: refuses a non-terminal, prints an OSC-8 link, reads the pasted code, prints the token.
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    console.error("raw mode is not supported");
    process.exit(2);
  }
  const url = "https://claude.com/cai/oauth/authorize?code=true&client_id=fake&state=xyz";
  if (mode === "foreign") process.stdout.write("Open https://evil.example/phish first\r\n");
  process.stdout.write(`${ESC}[2GBrowser didn't open? Use the URL below${ESC}[0m\r\n`);
  process.stdout.write(`${ESC}]8;id=1;${url}${BEL}${url.slice(0, 40)}${ESC}]8;;${BEL}\r\n`);
  process.stdout.write("Paste code here if prompted > ");
  if (mode === "hang") await hang();
  const line = await readLine();
  if (line === "bad" || mode === "reject") process.exit(1);
  appendFileSync(join(process.env.HOME, "pasted-length"), String(line.length));
  if (mode !== "no-token")
    process.stdout.write(
      `\r\n${ESC}[32m✓${ESC}[0m Long-lived token:\r\n${ESC}[1m${FAKE_TOKEN}${ESC}[0m\r\nStore it safely.\r\n`,
    );
  process.exit(0);
} else {
  console.error("unexpected arguments");
  process.exit(3);
}
