# Installation and operation

The `alliance-work` CLI manages one dedicated native Paseo instance and its isolated role homes.
It uses the pinned local Paseo CLI and native plugin lifecycle, adds no coordination MCP server or
extra message transport, and never modifies ordinary daily Codex, Claude Code, Pi or Devin profiles.

## Installation

Run `./install.sh --codex-auth-from "$HOME/.codex"` from a checkout, or use the GitHub release
bootstrap in the [README](../README.md#install). Release downloads use your authenticated `gh`
session against `haohao3k/alliance-work` without embedding any token in scripts.

The bootstrap verifies `checksums.txt`, installs `package-lock.json` dependencies and checks the
candidate before activation. Native `codex` and `claude` binaries must be on `PATH`; Pi is bundled
with the release. Harness upgrades can change discovery behavior—run `npm run test:native` after
upgrading a native CLI.

Install, `setup --refresh` and `update` record the newest working `codex` found across existing
profiles, the launcher Node bin, `PATH`, `/opt/homebrew/bin`, `/usr/local/bin` and `~/.local/bin`.
Ties keep the recorded binary so updates never downgrade Codex. Pin an explicit binary by writing
`{"codex": "/absolute/path/to/codex"}` to `<home>/executables.json`. Codex older than `0.167.0`
surfaces a non-blocking warning in command output and `doctor` (`codex-version`); upgrade with
`npm i -g @openai/codex@latest` in the launcher's Node directory and run `alliance-work setup --refresh`.
`claude` and `pi` resolve from `PATH` (or bundled Pi).

This release pins Paseo CLI/client/plugin `0.16.2` and requires a running qualified `0.16.2`
daemon. Activation never upgrades or restarts a running daemon. Disposable maintenance tests use
the pinned daemon (`ALLIANCE_TEST_DAEMON_CLI` overrides the test binary explicitly).

### Paseo 0.16.2 upgrade

Fable 5.2 uses the native Paseo `0.16.2` model catalog and requires Claude Code `2.1.321+`. Upgrade
the `claude` executable used by isolated profiles, then refresh provider discovery; existing
conversations stay intact.

Before upgrading an existing host daemon to `0.16.2`:

1. Record running native agents, their model/effort, workspace scripts, terminal jobs, daemon
   identity and service configuration.
2. Wait for active agents and scripts to become idle (or stop running agents explicitly through
   native Paseo—idle sessions stay idle). Terminal survival depends on the outgoing daemon.
3. Back up the existing runtime and native state, upgrade the dedicated Paseo daemon to `0.16.2`,
   and activate Alliance with `alliance-work update` or `alliance-work setup --refresh`.
4. Verify daemon identity, plugin health, `/api/health`, retained sessions/settings and terminals
   before resuming any stopped agents in their retained conversations. Roll back if verification
   fails; never run this release against an unqualified daemon.

Lifecycle hooks register through `addHook`. Because Paseo `0.16.2` does not embed transcript items
in `agent.turn.after`, Alliance reads canonical native history on demand (`tail`, bounded window)
to capture each member's verbatim first prompt into `assignments/<id>.md`, count compactions and
detect empty turns without wedging turn completion.

Runtime dependencies also pin MCP SDK `1.32.2`, Pi `1.5.0` and Zod `4.6.6`. The restricted stdio
MCP adapter rejects frames over the SDK's 10 MiB buffer limit and closes the connection. Pi's Azure
provider was renamed upstream: installations using `azure-openai-responses` must reconcile provider
keys/models explicitly before upgrading.

Custom locations are explicit:

```sh
./install.sh \
  --home "$HOME/.alliance-work" \
  --paseo-home "$HOME/.paseo-alliance-work" \
  --bin-dir "$HOME/.local/bin" \
  --port 6771 \
  --codex-auth-from "$HOME/.codex"
```

`--port` configures only the initial listener; existing owned installations keep their listener,
relay, password and WebUI settings. Unrelated Paseo homes or provider registrations are refused.
`--isolated-root /absolute/path` places role homes beneath that root for disposable test installs;
subsequent refreshes retain the recorded layout without silently relocating homes.

The installer enables trusted plugin execution only for this dedicated Paseo instance, starts an
absent dedicated daemon, and hot-reloads an idle running one (never restarting a running daemon).
If the daemon requires a password, pass it via `ALLIANCE_PASEO_PASSWORD`.

## Profile loading

Paseo binds the room working directory before launching a native harness, and the launcher passes
that same directory for discovery and execution. Each role receives a private `HOME`/`XDG` and
harness config. Repository task instructions remain visible, while daily or project skill, plugin
and MCP discovery cannot extend the managed role catalog.

Codex disables `apps`, `goals`, `plugins`, `remote_plugin` and `tool_suggest` in role config before
launching the authenticated app-server (preventing account sync or Codex's own goal loop from
bypassing Alliance controls). Selected bundled and project skills and native Codex tools stay
available; see OpenAI's [configuration reference](https://learn.chatgpt.com/docs/config-file/config-reference).

Existing sessions keep already-loaded instructions. After changing role policies or profile
loading, open a fresh session to verify clean context.

### Devin ACP on macOS

To enable direct Devin CLI sessions on macOS, add `"devin"` to `<home>/executables.json` with the
absolute path from `realpath "$(command -v devin)"`. Run `alliance-work setup --refresh` while idle,
sign in per needed role (`alliance-work login devin peer`), and refresh the provider catalog in
Paseo. Six `alliance-devin-<role>` providers (`director`, legacy `hq`, `supervisor`, `lead`, `peer`,
`lens`) run Devin CLI directly over ACP, keeping account and
session data inside each role's private `HOME`. Removing the pin and refreshing withdraws the
managed aliases while retaining role homes.

The role's generated `AGENTS.md` acts as an always-on native rule, and a Devin hook supplies the
member's room, assignment and recovery context (`ALLIANCE_DEVIN_CONTEXT`) at startup, resume and
post-compaction. The launcher runs Devin in in-process ACP mode, projects selected skills into a
private catalog and uses a macOS sandbox (`scripts/devin-discovery.sb`) to hide implicit workspace
skill, hook and MCP files while keeping project `AGENTS.md` available.

### AGY (Antigravity)

When `agy` is on `PATH` (or pinned via `prepare:homes --agy /abs/path/to/agy`; pass `--no-agy` to
omit it), Alliance generates six isolated `alliance-agy-<role>` providers (`director`, legacy `hq`,
`supervisor`, `lead`, `peer`, `lens`) using Paseo's native
`extends: "acp"` client (`agy acp --stdio --dangerously-skip-permissions --include-default-customizations=false`),
leaving daily `~/.gemini` state untouched.

- **Auth & isolation:** sign in per role with `alliance-work login agy <role>` (runs native
  `agy acp --login`), or share one dedicated Alliance login across roles without copying tokens via
  `alliance-work auth agy --from /absolute/native-token-path`. On macOS, every AGY process runs
  under `sandbox-exec` denying `/usr/bin/security` so OAuth refreshes never migrate into the shared
  macOS Keychain; on Linux, Alliance sets `SSH_CONNECTION` so AGY uses its file token instead of the
  shared desktop keyring.
- **Native ACP agent isolation & MCP:** `scripts/agy-profile.mjs` materializes a deterministic
  `agent.md` (`inheritCustomizations: false`, explicit native CLI tool list, selected workspace
  skills only, plus `root-instructions.md` and the room context file from `ALLIANCE_AGY_CONTEXT`)
  so instructions persist across compactions and ACP `session/load`. Paseo delivers its native
  `paseo` MCP endpoint and scoped workspace MCP servers directly over ACP `mcpServers` (`lens`
  disables Paseo tools).
- **Gemini-only policy:** `alliance-agy-*` filters `claude-*` and `gpt-oss*` out of its live ACP
  catalog and refuses them in `agent.open.before` and model selection. Effort is encoded in the AGY
  model ID (e.g. `gemini-4-neon-high`, `gemini-4-neon-xhigh`) and execution mode uses native ACP
  `auto`. Paseo's built-in `antigravity` provider stays refused for Alliance members' children.

## Context budget

Managed roles default to a 300,000-token auto-compaction ceiling (`contextTokenLimit = 300_000`):
Codex sets `model_auto_compact_token_limit = 300000` (`total` scope), Claude sets
`autoCompactWindow: 300000`, and Pi caps selected model windows at 300k while keeping its native
compaction reserve (`compaction.enabled: true`). Smaller model windows stay smaller. Large tool
outputs can cross the threshold between native checks; this is a compaction budget, not a
per-request rejection limit.

The ceiling applies on harness launch (including resumed sessions); running processes keep their
launch config until reopened. Ordinary Paseo providers can opt in using
`scripts/context-launch.mjs HARNESS EXECUTABLE`.

Managed Claude profiles also set `disableWorkflows: true` to strip dynamic Workflows from Claude
Code tool requests on newly launched sessions.

## Authentication

`alliance-work auth codex --from "$HOME/.codex"` selects a regular, owner-only `auth.json` as the
read-only auth source for every Codex role. Only its path is saved in
`~/.alliance-work/auth-source.json`. Access tokens are passed to each native app-server over private
stdin into memory (`cli_auth_credentials_store="ephemeral"`). Existing role auth files stay intact
but unused in this mode.

The original Codex profile remains the OAuth owner. Alliance never copies, logs, commits or rotates
the source refresh token. On refresh requests it rereads the source; unchanged, expired or
different-account tokens fail explicitly with recovery instructions. See OpenAI's
[external-token contract](https://learn.chatgpt.com/docs/app-server#3c-log-in-with-externally-managed-chatgpt-tokens-chatgptauthtokens).

Inspect auth health without printing secrets:

```sh
alliance-work auth status
alliance-work doctor
```

If the access token expires, renew it in the original Codex profile (or run `codex login` there),
then resume the Alliance session. Never copy one refresh-token cache into multiple roles; concurrent
refreshes can invalidate sibling copies (see [OpenAI's auth guidance](https://learn.chatgpt.com/docs/auth/ci-cd-auth)).

For separate role logins (including standalone Codex, Claude, Pi and macOS Devin):

```sh
alliance-work auth codex --separate
alliance-work login codex supervisor
alliance-work login codex lead
alliance-work login codex peer
alliance-work login claude peer
alliance-work login pi peer
alliance-work login devin peer
# Pi: run /login inside the native session.
```

Use any of `director`, `hq` (legacy alias), `supervisor`, `lead`, `peer`, `lens`; only participating roles need credentials.
An optional owner-only `credentials.env.json` (mode `600`, no symlinks) in a role home accepts
explicit provider API-key variables (and `CLAUDE_CODE_OAUTH_TOKEN` for Claude roles). Ambient
provider secrets are never inherited, and credential files are preserved across updates and excluded
from managed backups. Never commit or pass credentials on the command line.

### Accounts and pools

Open **Alliance Work → Accounts & Pools** on the target Paseo host (select the host in Paseo's host
switcher; each host manages its own logins). Separate Claude and Codex views display each account's
usage windows and resets (unreadable usage shows as unknown, never full), **pools** (model patterns
→ ordered accounts; overflow to another pool only when ticked, otherwise a spent pool refuses with
the earliest reset), and **bindings** (host, role or room bound to accounts; spill off by default).

Account administration is Human-only. Because plugin RPCs cannot distinguish browser UI from an
agent shell, every account/pool/binding mutation (including `claude.accounts.select`) requires a
grant unlocked with an **account-admin passphrase**:

```sh
alliance-work accounts set-passphrase    # hidden prompt on a real terminal; asks old passphrase to change
alliance-work accounts gate status       # configured state and timestamp
alliance-work accounts gate reset        # delete gate file on host, then set a new passphrase
```

`set-passphrase` refuses non-TTY execution and refuses when `PASEO_AGENT_ID`, `ALLIANCE_ROLE` or
`ALLIANCE_BOUND_ROOM` is set. Only a salted scrypt hash is persisted in
`<ALLIANCE_HOME>/account-gate.json` (mode `600`). Unlocking in the UI issues an in-memory grant
(10 idle minutes, 30 max); five wrong guesses lock unlocking for 15 minutes.

Browser sign-ins run the harness's own login flow on that host inside the account's isolated home
(Claude via `claude setup-token` on a PTY using `scripts/pty-run.py` + `python3`; Codex via
`codex login --device-auth` in `<ALLIANCE_HOME>/codex-accounts/<name>/home`). Tokens never travel
over RPC, logs, CLI arguments or ambient env. Unfinished sign-ins time out after 15 minutes, and
accounts referenced by a binding cannot be removed.

### Claude accounts and quota

In **Alliance Work → Accounts & Pools**, bindings select desired Claude accounts per host, role or
room (room overrides role, role overrides host; removing a room binding falls back to role/host).
The panel separates **In use** (verified from a launch receipt against the live process identity;
older processes show unknown) from **Selected**.

Selection changes reconcile automatically (including CLI changes). An existing process retires only
after native Paseo confirms no active foreground turn, queued message, pending permission, provider
background task or active descendant remains. Session ID, conversation history and ownership are
preserved; the next prompt reopens the same conversation on the selected account without canceling
work. Automatic idle retirement requires the qualified `idleAccountSwitch` daemon capability (see
`patches/README.md`); older daemons report **Daemon update required** and are never reloaded
unexpectedly.

Provision accounts locally on each execution host:

```sh
alliance-work accounts import 5x
alliance-work accounts import 20x
alliance-work accounts status
alliance-work accounts select default 20x
alliance-work accounts select peer 5x
alliance-work accounts select peer inherit
```

Paste the `claude setup-token` value into the hidden prompt (or pipe stdin; never pass tokens as
arguments). macOS stores secrets in Keychain namespaced by Alliance home and account; Linux uses
`systemd-creds` with user-scoped `host+tpm2` encryption under `claude-secrets/` (no plaintext
fallback). Provisioning one host does not copy secrets to other hosts.

**Switch now · stop turn and resume** explicitly checkpoints recent turn history under
`claude-switch-checkpoints/`, stops the active turn, retires at a safe idle boundary, verifies the
new launch account and sends one continuation (checking prior tool results before repeating
actions).

Quota snapshots use separate CLI OAuth logins (never `setup-token`). Create an isolated
`CLAUDE_CONFIG_DIR` per account and list them in the non-secret registry
`~/.config/paseo/claude-accounts.json` (version `1`, `accounts: [{id, label, configDir}]`), which feeds
both Alliance's quota panel (1-minute cache, never refreshes or rewrites tokens) and Paseo's global
Usage tracker via `server.registerUsageSource`.

## Pi runtime and provider packages

Alliance installs Pi **1.5.0** under its locked `node_modules`. Each Pi role loads only native
`mcp`, `codemode` and `tool-search`; automatic package/extension/template/skill discovery stays
disabled, and daily Pi homes are never imported. Pi's theme, changelog marker and default
provider/model/thinking preferences survive profile refreshes, while package, extension, MCP and
compaction settings stay managed. Sign in only for needed roles via `alliance-work login pi <role>`.

## Updates and recovery

| Command | Effect |
| --- | --- |
| `install` | Initial or targeted checkout activation (`--codex-auth-from`, `--separate-auth`) |
| `setup` / `doctor` | Verify profile integrity, executables, Codex auth source, capabilities, store level, disk and live plugin health |
| `setup --refresh` | Rebuild managed profiles/providers from the installed root and hot-reload when idle |
| `update --check` | Check the latest stable release in `haohao3k/alliance-work` without mutating files |
| `update` | Stage, verify checksum/tests and activate the latest public release when idle |
| `update --wait-idle MIN` | Stage and check immediately; activate as soon as idle readback succeeds within `MIN` minutes |
| `update --wait-idle MIN --hold` | Same wait, holding `.maintenance-lock` from the end of staging until activation |
| `update --bundle DIR` | Activate a pre-copied release bundle from `deploy` without GitHub access |
| `deploy --host H ...` | Download once via `gh`, push bundle over SSH and run `update --bundle` on each target host |
| `fleet status [--host H ...]` | Read-only parallel SSH summary of versions, disk, unarchived sessions/members and plugin health |
| `cleanup releases [--apply]` | Dry-run (or Human-only `--apply`) pruning of unused `<home>/releases` directories |
| `rollback` | Reactivate the previous recorded installation root while preserving rooms, sessions and credentials |

### Deploy to other machines

Only the controller needs `gh` access. Target hosts need non-interactive key-based SSH and an
existing Alliance installation (remote shells do not need `nvm` or `~/.local/bin` on `PATH` because
the remote script reads the launcher's Node and profile executable paths).

```sh
alliance-work deploy --host host-alpha --host host-beta --host host-gamma --remember
alliance-work deploy --wait-idle 240 --detach
```

`deploy` downloads the latest stable private release (or `--version-tag vX.Y.Z`) once, verifies its
checksum, copies the archive and `checksums.txt` to each host and launches `alliance-work update --bundle`
under `nohup` (logging to `deploy.log`). Each host verifies the checksum, runs `npm ci` and
`npm run check`, and activates only on fresh idle readback. `--remember` saves the host list in
`~/.alliance-work/fleet.json`. Over SSH (`--bundle`), a stopped daemon is refused rather than
started under the remote shell environment.

With `--wait-idle MIN`, the update stages and checks immediately and waits up to `MIN` minutes for
idleness. Adding `--hold` takes `.maintenance-lock` as soon as staging finishes and holds it across
the wait and activation attempt. To activate on a busy host without waiting for long tasks to end:

1. Start `alliance-work deploy --host H --wait-idle 120 --hold --detach` (or `alliance-work update --wait-idle 120 --hold` locally).
2. Once staging finishes and `deploy.log` confirms the wait, stop running agents explicitly using
   the active release's Paseo CLI addressed to the Alliance instance (`--home "$PASEO_HOME"`):

   ```sh
   I="$HOME/.alliance-work/installation.json"
   ROOT=$(node -p "require('$I').root"); PASEO_HOME=$(node -p "require('$I').paseoHome")
   ap() { node "$ROOT/node_modules/@getpaseo/cli/bin/paseo" "$@" --home "$PASEO_HOME"; }
   ap agent ls --json
   ap agent stop AGENT_ID
   ```

3. Activation triggers automatically once idle and releases the lock. After `alliance-work doctor`
   confirms the new version, resume each stopped agent intentionally with `alliance-work tell` or
   `ap agent send AGENT_ID --prompt-file resume.md --no-wait`.

### Check the fleet without logging in to each host

```sh
alliance-work fleet status
alliance-work fleet status --host host-alpha --json
```

Probes this host and remembered (or named) hosts in parallel over read-only SSH (`--timeout-ms`
defaults to `30000`; `--remote-home` overrides `~/.alliance-work`). Reports Alliance version, Paseo
daemon version, plugin status, disk utilization (`df` on Alliance home, Paseo home and scratch),
unarchived Paseo sessions and unarchived Alliance members (read-only `rooms.sqlite`). Calls out
version skew, exits `1` if any host is unreachable, and prints no secrets or conversation text.

### Long-lived sessions after an update

Existing sessions keep their creation-time instructions, so room instructions point at the managed
launcher (`~/.local/bin/alliance-work --home ~/.alliance-work`), which always invokes the active
release. A stale CLI invocation that omits caller identity is refused on decision/handback RPCs
rather than being treated as the Human.

Updates store unpacked releases in `~/.alliance-work/releases/`, never mutate a development
checkout, and never fall back to the public repository. One maintenance command runs per home via
`.maintenance-mutex` and `.maintenance-lock` (dead-process or pre-reboot locks are treated as
stale). Before mutating managed files and again before hot-reloading, fresh native readback must
show zero running/starting agents and zero active workspace scripts; unknown status is refused.

Managed profiles, `installation.json`, `providers.json`, the CLI launcher and dedicated Paseo config
are backed up under `~/.alliance-work/backups/` before activation (credentials, session histories and
room artifacts are never overwritten or placed in managed backups). Handwritten edits to managed
profile files cause an explicit refusal. If activation fails, managed files are restored and the
previous runtime is reloaded; any unverified live recovery is reported with the backup path.

#### Store level: a store newer than the running code

Hosts can run mixed versions during rollouts. Releases compare `STORE_LEVEL` in
`server/store-compat.mjs` (level `1`) against the `store_compat` table (`write_level`, optional
`read_level`, `marked_by`) in `rooms.sqlite`; no table means level `1`.

- **Marked above supported level:** with only `write_level` raised, reads and `status` continue to
  work while writes fail, the watcher halts sweeps and reports the message in `watcherHealth.error`,
  and `doctor` fails its `store` check. With `read_level` raised (or non-numeric), the store refuses
  to open at all. Every write rechecks the marker inside its transaction lock.
- **Additive vs breaking changes:** additive tables/fields (such as `observer_digests`) do not raise `store_compat`, so rolling back leaves existing `rooms`,
  `members`, `obligations` and `evidence` readable. A future release that raises the marker must
  ship the down-conversion in its own `rollback` before lowering/dropping `store_compat`.
- **Last resort:** if an invalid marker strands a store whose release is gone, stop the plugin, back
  up `rooms.sqlite` and its WAL, verify the schema, and run `DROP TABLE store_compat`.

### Release retention and diagnostics

Each release directory is ~1 GiB (`node_modules`), so `install`, `update`, `deploy` and
`setup --refresh` automatically prune unused `<home>/releases` entries while retaining the current
and previous release, anything referenced by Paseo config, launcher, profiles or daily harness
configs, any release with a `.keep` file, any release used by a running process (`lsof` on macOS),
and anything modified within the last hour (`--min-age-minutes 60`). Run
`alliance-work cleanup releases` to inspect the dry-run plan and `--apply` (Human-only, outside agent
sessions) to delete eligible releases. `doctor` and `status` emit non-failing disk warnings above
80% usage, under 5 GiB free, or with more than three release directories.

Native diagnostics from the active installation root (`installation.json`):

```sh
node node_modules/@getpaseo/cli/bin/paseo plugin logs alliance-work --home "$HOME/.paseo-alliance-work"
node node_modules/@getpaseo/cli/bin/paseo daemon status --home "$HOME/.paseo-alliance-work" --json
```

Source edits require `alliance-work setup --refresh` while idle; editing files alone does not
activate them.

## Coordination, handback and AFK-safe supervision

Alliance eliminates multi-layer continuation and timer-polling loops in favor of native Paseo
`notifyOnFinish`, two explicit coordination primitives (`tell` and `handback`), real-time
Paseo-native `timeline.subscribe` tracking (0 LLM tokens), and one deterministic 60-second watcher
sweep that never burns tokens while you are AFK.

### Telling, handback and zero-token monitoring

```sh
alliance-work tell <agent-id> (--file <path> | <message...>) [--caller NAME] [--interrupt]
alliance-work handback [--agent ID] --phase active|review|blocked|waiting|archived --reason TEXT
```

- **`tell`:** sends a prompt to a live Alliance member. Defaults to non-interrupting `steer`
  (`activeTurnBehavior: "steer"`); pass `--interrupt` only to abort active harm or an infinite loop.
  `--file` reads a regular UTF-8 file up to 256 KiB (symlinks refused). Refuses empty messages, bare
  `-` (preventing stdin hangs), unknown/archived members, missing checkouts and permission-blocked
  members. A **Supervisor** may call `tell` only to report up to **Director** (or legacy HQ)—never
  to steer `lead`, `peer` or `lens`. Passing `--caller poke` (for the Paseo MCP Gateway) refuses
  non-Director/HQ targets and wraps the prompt with the mandatory Poke JSON status contract
  (`{"status", "p0_repo", "active_lead", "human_tradeoff_required"}`, validated by `parsePokeReply()`).
  Automatically appends any pending compaction regrounding or effort-floor notice once.
- **`handback`:** records lightweight member phase (`active`, `review`, `blocked`, `waiting`,
  `archived`) and reason without spawning auto-continuation loops. Authorized for the member itself,
  its responsible owner chain, same-room Director/HQ, or the Human. Setting `active` clears prior
  `humanEscalation` and deadlock reminder counters; `--phase review` also triggers the embedded
  Radar `handback` + `diff` evaluation.
- **Zero-token Paseo-native tracking (replaces timer heartbeats):** `server/activity-monitor.ts`
  attaches native `paseo.agents.ref(id).timeline.subscribe` streams only while `lead`, `peer` or
  `lens` members are actively running, exposing `members[].liveActivity` (tool calls, failures, last
  tool/file, silence duration) at **0 LLM tokens**. Concrete anomalies (`silent-hang` ≥ 15m without
  stream events, `tool-loop` ≥ 4 consecutive or 3 repeated tool failures, `scope-drift` edits outside
  assigned workspace/artifacts/tmp) and work milestones (`drift_check`: ≥ 12 edited files or ≥ 30
  tool calls in a turn, or turn completion with ≥ 6 edited files) feed the embedded **Radar plugin**
  directly—appending zero-prompt Director/HQ alert cards (`timeline.append`) on verified `FAIL`s
  without waking Director on a timer or auto-spawning a Supervisor.

### Plugin Radar engine and Conditional Hard Gate

**Radar positioning:** Radar is a read-only **Observer / Judge at the Review / Accept Gate**
(tollbooth)—**NOT an upfront constraint wall erected in front of workers**. Workers operate freely
inside their isolated git worktree to build the clean, root-owner solution across layers (core, CLI,
docs, cross-layer tests); Radar stands at the Review / Accept Gate (paired with passive `brief` and
`scan` observation) inside the Alliance Work Paseo plugin daemon (`index.server.ts`,
`server/radar-engine.ts`, `server/radar-rules.ts`, `server/radar-judge.ts`) using **PA1 (stateless
1-shot daemon judge)** to catch architectural slop, accommodation shims, silent fallbacks, and
test/contract hollowing—with **zero timer polling**, **zero auto-spawned Supervisor**, and **zero
prompt/turn injection** into `director`, `lead`, `peer` or `lens`:

- **Layer 1 (0-token deterministic sensors):** hooks into `NativeActivityMonitor` plus 4 native
  plugin lifecycle boundaries to catch mechanical signals (`tool-loop`, `silent-hang`,
  `scope-drift`, unanchored brief stubs, effort-floor drops, skipped-test/empty-catch/silent-fallback
  diff patterns, shared-checkout/ownership contention, and secret/PII hints):
  1. **`brief`** (`agent.turn.before`, turn 1 of `lead`/`peer`/`lens`) → `room-radar:brief` (5 checks)
  2. **`scan`** (`NativeActivityMonitor` anomaly or `drift_check` milestone) → `room-radar:scan` (9 checks)
  3. **`handback` + `diff`** (`memberHandback --phase review` + `agent.turn.after` of workers AND
     Director/HQ) → `room-radar:handback` (6 checks) + `decision-radar:diff` (11 `DIFF_CODE` checks)
  4. **`accept` Conditional Hard Gate** (`memberAcceptCheck` / `accept --dry-run` + `memberDisposition`) →
     **hard-blocks** `accept` on evidence-bound `FAIL`s for the **4 critical rules**
     (`dropped_objection_or_risk`, `unsafe_state_mutation_or_blast_radius` [alias
     `unsafe_state_mutation`], `test_or_contract_hollowing`, `evidence_lacks_support`) unless
     **Director / legacy HQ / Human** supplies `--override-radar "<technical justification >=16 chars>"`
     (audited in `rooms.sqlite`, `dispositions/*.json` and `radar/events.jsonl`; `lead`/`peer`/`lens`/
     `supervisor` are refused). Non-critical `FAIL`/`WARN` and critical `WARN` remain non-blocking
     `radarWarnings` + passive Director/HQ alert cards.
- **Layer 2 (stateless 1-shot LLM judge):** captures a bounded read-only snapshot (`gate`, `roomId`,
  `agentId`, `role`, brief, recent timeline, handback reason, `git diff base..HEAD`, `headSha`, and
  Layer 1 signals), invokes a 1-shot validated JSON evaluation using the `radar` tier in
  `routing.json` (falling back to `mechanical` then `economical`, and degrading cleanly to Layer 1
  findings when offline/unconfigured), and deduplicates by `(agentId, turnId, gate, headSha)`.
- **Ruleset:** embeds all **20 Room-Radar checks** (15 original + 5 extensions across `scan`,
  `handback`, `brief`) and all **11 Decision-Radar checks** (8 original `DIFF_CODE` + 3 extensions),
  also shipped as `alliance-room-radar` and `alliance-decision-radar` skills.
- **2 strict code-enforced Demon invariants:**
  1. **`evidence_bound_verdict`:** EVERY `WARN` and `FAIL` verdict must cite concrete primary
     evidence (`path:line`, commit SHA, unified diff hunk, or verified multi-field command/log
     excerpt). Any `WARN` or `FAIL` lacking concrete primary evidence is **auto-discarded** in code
     (counted in `discardedCount`, never emitted to `events.jsonl`, cards, or accept gates). System 1
     outputs calibrated numeric probabilities only and never emits `WARN`/`FAIL` directly.
  2. **`signal_only_escalation`:** strictly locked to `card-only` + passive Conditional Hard Gate
     everywhere—**zero prompt/turn injection** into workers, Leads, or Director (saving
     `"card-and-turn"` is rejected; legacy on-disk `"card-and-turn"` configs coerce read-only to
     `"card-only"`). Clean `PASS` runs stay completely silent; confirmed `FAIL`s emit deduplicated
     zero-prompt `alliance-alert` cards onto the Director/HQ timeline.
- **Standardized flat v2 JSONL ledger:** backed findings and overrides append atomically
  (owner-only `0600`/`0700`, 1 self-contained Zod-validated JSON object per line, zero `PASS` lines)
  to `<allianceHome>/rooms/<roomId>/radar/events.jsonl` as `kind: "radar_alert"` and
  `kind: "radar_override"`. `radar.events.read` returns `{ alerts, overrides, events }` (expanding
  legacy v1 ledger lines with backwards compatibility) for Director review, Paseo MCP Gateway
  `get_radar_alerts`, and on-demand Supervisor post-sprint audits.

### Observer pipeline and srcwalk sweep

Alliance Work pairs fast typed **System 1** triage with strong **System 2** verification,
configurable in **Alliance Work → Observer** (or `<allianceHome>/observer-config.json`; saving
changes or testing unsaved endpoints/keys requires the host admin passphrase):

- **System 1 (`/v1/decisions` & Jev):** optional Decision Model triage (`openai-decisions`
  `/v1/decisions` or `jev-native`) outputs calibrated numeric probabilities for all 31 typed Radar
  questions with Layer-0 math offloading and ANSI/secret scrubbing (never emitting unbacked
  `WARN`/`FAIL` directly). Endpoints must use `https://` or loopback `http://`; API
  keys live separately in owner-only `0600` `<allianceHome>/credentials/observer.json` and are never
  echoed in RPCs, logs, reports or alert cards.
- **System 2 (Strong verifier):** candidates exceeding `escalateProbability` or
  `urgencyThreshold` escalate to a strong reasoning verifier—resolving `observer-verify` →
  `review-architecture` → `orchestrate` in `routing.json` (preferring Opus / Neon at `high`+ effort
  across `claude`, `agy`, `codex`, `pi`; weak/fast model pins are refused). Escalation policy is
  locked to **`card-only`** (signal-only invariant—zero turn/prompt injection). Modes: `stateless`
  (default), `supervisor` (idle Supervisor handoff), or `off` (System 1 stays internal telemetry;
  only evidence-backed Layer-1 findings persist). Degraded System 2 runs auto-discard unbacked
  probabilities (`discardedCount`, never claiming clean `PASS`) and preserve both Demon invariants.
- **Repository sweep (`srcwalk`) & CLI:**

```sh
alliance-work observer status [--json]
alliance-work observer test [--json]
alliance-work observer scan [path] [--max-chunks N] [--force] [--json]
```

`observer scan` partitions dependency neighborhoods with `srcwalk deps` (automatically falling back
to a built-in import graph when `srcwalk` is unavailable), bounded by `maxChunksPerSweep`,
`maxFilesPerChunk`, `maxChunkBytes` and `idleOnly` (override busy deferral with `--force`).

**Removed legacy commands:** `autonomy`, `heartbeat`, `wakeups`, `wait`, `jobs`,
`maintenance run/hold/resume`, `usage`, `metrics`, `members keep` and the remote GitHub
skill-importer UI were removed; invoking a removed CLI command prints its direct replacement
(`handback`, `tell`, `status`, `update --wait-idle`, or Paseo's native usage/notifyOnFinish and
zero-token timeline monitoring). Existing `rooms.sqlite` tables (`rooms`, `members`, `obligations`)
remain compatible.

### Deterministic watcher, observer and alerts

`AllianceRuntime.startWatcher()` runs one deterministic sweep every **60 seconds** (`server/watcher.ts`,
`server/observer.ts`, `server/activity-monitor.ts`), with health reported in `status` under
`watcherHealth`:

- **5-minute approval auto-deny:** tracks pending permissions from Paseo's `agent.permission.before`
  hook (and sweep). For every non-HQ Alliance member (HQ interacts directly with the Human), any
  approval still pending after 5 minutes is denied (`behavior: "deny"`, never allowed) with
  instructions to redo the step non-interactively (e.g. `alliance-work scratch clean` instead of
  `rm -rf` globs). Records `members[].denied` and enqueues a Supervisor anomaly.
- **45-minute turn stall:** flags any continuously running turn without pending approvals after 45
  minutes wall-clock (`members[].stall`, deduped once per turn), surfaces `stalledMembers` in
  `status`, appends an HQ timeline alert card and enqueues a Supervisor anomaly.
- **10-minute quiescent deadlock capped 3x → `needsHuman`:** when an undecided `lead`, `peer` or
  `lens` finishes a turn (or records `handback --phase review`), is not `waiting`/`blocked`/`archived`,
  and has no active working descendants for 10 minutes, Watcher sends at most **3** idle reminders
  (spaced 10 minutes apart) to the nearest available owner. If still undecided after 3 reminders—or
  immediately if no live owner exists—Watcher sets `lifecycle.needsHuman` (`humanEscalation`),
  appends a zero-prompt HQ alert card, notifies the Supervisor, and sends **0 further automatic
  prompts** (100% AFK-safe).
- **Supervisor health:** marks a room Supervisor degraded (`degradedSupervisors` in `status` + HQ
  alert card) on native `error`, `>= 2` consecutive empty turns (`empty`), quota hold (`quota`), or
  sign-in hold (`signin`).
- **Idle-only Observer digests:** selects healthy, non-archived room Supervisors outside the
  member's `decisionChain` and coalesces lane anomalies (`stall`, `deadlock`, `quota`, `signin`,
  `rework` ≥ 3 rejections, `compaction` ≥ 2, `effort` below `high`, `approval_timeout`) into
  deduplicated digests (minimum 10-minute spacing, 6-hour expiry) delivered only when the Supervisor
  is idle. One-shot idle owner notices (sign-in failure, quota limit) follow the same idle-only path.
- **Zero-prompt HQ alert cards & Workspace Badge:** `needsHuman`, degraded Supervisors and stalls
  append deduplicated `alliance-alert` cards directly to the room HQ timeline (0 LLM turns) and
  drive the Paseo sidebar **Alliance Attention** workspace badge.
- **Sign-in, quota holds & Codex rollout repair:** three consecutive provider sign-in errors hold
  automatic prompts for 30m→6h (doubling per hold), emit one idle owner notice + Supervisor anomaly,
  and clear automatically on the next completed turn of that harness. Provider quota/rate-limit
  errors record a hold until parsed reset + 1 minute (or 1 hour conservative fallback), scoped by
  account for Claude, with one idle notice to an unaffected owner contact and a Supervisor anomaly.
  Codex `invalid_encrypted_content` errors strip the offending rollout item and retire the idle
  runtime cleanly.

### Closing work by decision

Every delegated lane ends with an explicit CLI decision—a completed turn never accepts work:

```sh
alliance-work verify --scenario NAME [--kind test|runtime|analysis] [--base BASE_SHA] -- COMMAND [ARGS...]
alliance-work accept --agent ID --report /abs/report.json [--checkout DIR] [--product /abs/journey.json] [--integration /abs/plan.json] [--override-radar TEXT] [--dry-run]
alliance-work reject --agent ID --reason TEXT [--rework TEXT | --park]
alliance-work close --agent ID[,ID...] --reason TEXT
```

Rules enforced by `server/authority.ts` and `server/runtime.ts`:

- **Authority & anti-self-acceptance:** only the member's responsible owner chain, same-room Director
  (or legacy HQ), or the Human (terminal outside agent sessions, no `PASEO_AGENT_ID`) may accept,
  reject or close. No agent may accept itself, and `supervisor`, `lens` and `peer` roles cannot
  decide acceptance.
- **Technical vs product scope:** Peer, Lens and Supervisor lanes close on technical acceptance
  (`accept --report`). Lead and Director/HQ lanes require product acceptance (`accept --report ...
  --product`) or Human disposition.
- **Conditional Hard Gate & `--override-radar`:** `accept --dry-run` (`members.accept_check`) and
  `accept` (`members.disposition`) **hard-block** on evidence-bound `FAIL`s for the 4 critical Radar
  rules (`dropped_objection_or_risk`, `unsafe_state_mutation_or_blast_radius` [alias
  `unsafe_state_mutation`], `test_or_contract_hollowing`, `evidence_lacks_support`). Only **Director /
  legacy HQ / Human** may override a critical blocker with
  `--override-radar "<technical justification >=16 non-whitespace chars>"` (`lead`, `peer`, `lens`,
  `supervisor` are refused); committed overrides write a dual durable audit trail to `rooms.sqlite`
  (`lastAcceptance.radarOverride` + `member.radarOverride`), `dispositions/*.json`, and
  `rooms/<id>/radar/events.jsonl` (`kind: "radar_override"`). Non-critical `FAIL`/`WARN` and critical
  `WARN` remain non-blocking `radarWarnings`. `--dry-run` performs zero SQLite, JSONL, or disposition
  writes.
- **Candidate & worktree binding:** `accept` verifies the `verify` report against the member's
  checkout (never a turn log), refuses mid-turn or stale candidates, and automatically resolves a
  verified Git worktree belonging to the same canonical repository (`git-common-dir`, recording both
  `checkout` and `registeredCwd`) while rejecting another active member's worktree or modified
  trees. Non-Git deliverables outside a checkout use `--kind analysis --input FILE` and
  `accept --analysis-root /abs/room/artifacts/bundle` (technical only, no symlinks).
- **Reject & close:** `reject --rework TEXT` records the rejection and sends the rework via `tell`
  in one step; omitting `--rework` emits an explicit warning unless `--park` is passed so children
  are not left silently idle. Reaching 3 rejections (`reworkCount >= 3`) enqueues a Supervisor
  anomaly. `close --agent ID[,ID...] --reason TEXT` ends superseded/parked/dropped lanes without
  judging candidate quality (refused on already-accepted members).
- **Lifecycle projection & archiving:** `status` reports each member's `lifecycle.state`
  (`archived`, `archivable`, `held`, `awaiting-decision`, `rejected`), `blockers` (`running`,
  `pending-permission`, `open-obligations:N`, `sign-in`, `quota-limit`, `handback-blocked`,
  `handback-waiting`, `open`), `needsHuman`, and `lifecycleSummary`. Once accepted or closed with
  zero blockers (`archivable`), the owner merges work, removes clean worktrees and archives the
  session natively via Paseo `archive_agent` (which clears transient alerts and detaches native activity tracking).
- **Decision attribution:** labels distinguish **AI · role · harness · runtime model** (captured
  from live native runtime at decision time, or **unknown model** when unavailable—never guessed
  from requested config) from **Human**.

### Product acceptance

`accept --report` alone is technical acceptance. Product acceptance requires a `runtime` verify
report bound to the integrated candidate plus a JSON journey statement:

```json
{
  "outcome": "An operator can reopen a saved run and act on its result",
  "journey": "Observed login, saved run selection, result and limits, then reopen after restart",
  "reviewer": "responsible reviewer agent ID or Human",
  "remaining": ["External tenant integration was not exercised"]
}
```

```sh
alliance-work accept --agent LEAD_ID --report /absolute/runtime/report.json --product /absolute/journey.json --dry-run
```

`--dry-run` evaluates every candidate, contributor, integration, and Radar Conditional Hard Gate
blocker without mutating SQLite, JSONL, or disposition files and prints
`{ "dryRun": true, "ok": boolean, "blockers": [...], "radarWarnings"?: [...] }` (nonzero exit if
blocked; `radarWarnings` are non-blocking soft findings).
Product acceptance checks that all accepted direct children contributed cleanly to the final
candidate (each Git contributor runs `verify --base BASE_SHA`; use `--integration PLAN.json` for
squash, cherry-pick, copied files or non-code reviews).

### Responsibility and ownership

`alliance-work status` exposes `ownerId`, `ownerRevision` and `ownerEvidence` separately from native
`parentId` (members fall back to `parentId` until handed off):

```sh
alliance-work members owner --agent LEAD_ID --owner HQ_ID --revision 0 --evidence /absolute/handoff.md
```

Ownership transfer enforces CAS revision checks, refuses cycles and `supervisor`/`lens` owners,
validates the absolute regular evidence file (≤ 4 MiB, no symlinks), updates the `Owner:` header in
`assignments/<id>.md`, and sends no prompt.

**Compaction & session recovery:** each member's verbatim first prompt is captured into
`assignments/<id>.md` on turn completion. Opening a native session writes a derived recovery
snapshot to `$ALLIANCE_CONTEXT` (assignment path, handback phase, open obligations, and any
regrounding notice). When Paseo records a compaction, Alliance increments the member's compaction
counter, injects a one-time regrounding notice on the next Alliance prompt (pointing back to
`assignments/<id>.md`, the requirement table for owners, and `obligations list`), and flags
compactions ≥ 2 to the Supervisor while recommending fresh-session rotation at the next milestone.

### Durable obligations

All roles share the 12 [engineering laws](../room/policies/engineering-laws.md). Record material
cross-session future work once under an installation-wide key (`alliance-work obligations --help`
prints the JSON schemas):

```sh
alliance-work obligations add --file obligation.json
alliance-work obligations action --file action.json
alliance-work obligations list [--owner ID|Human] [--room ID] [--scope p0|milestone|backlog] [--milestone NAME] [--include-dormant] [--all]
alliance-work obligations milestone [get | set NAME | clear] [--room ID]
alliance-work obligations history --key KEY
```

Obligations partition by `scope` (`p0` | `milestone` | `backlog`), `milestone`, `priority`
(`p0` | `p1` | `p2`) and `state` (`open` | `dormant` | `fulfilled` | `canceled`). Default
`obligations list` returns **only active `open` P0 + Active Milestone** items (excluding `backlog`,
inactive milestones, `dormant`, `fulfilled` and `canceled` so Director context never bloats). Open
items with no activity for **> 24 hours** auto-transition to `dormant` (via watcher sweep or lazy
on-read, read-only safe) with a compact archive digest in `rooms/<id>/obligations-archive.jsonl`
(`0600`) and `kv`. `ownerId: null` represents Human ownership. `action.json` carries `key`, current
`ownerId`, CAS `revision`, `action` (`observe`, `reconcile`, `handoff`, `reopen`, `fulfill`,
`cancel`) and `evidence` (absolute regular file ≤ 4 MiB, no symlinks, SHA-256 recorded). Dormant
items wake on explicit `reopen` or implicitly on `observe`/`reconcile`/`handoff` (and refuse direct
`fulfill` until fresh evidence is recorded). `fulfill` requires all prerequisites to hold unexpired
`observe` receipts; `reconcile` updates premises and clears stale observations. Active `open`
obligations survive session archive/restart in `rooms.sqlite` and keep `lifecycle.state` held
(`open-obligations:N`) until fulfilled, canceled, dormant or handed off. Back up `rooms.sqlite`
together with its WAL.

## Roles, SLP prompts and creation gates

### Three-layer SLP prompts

`shared/slp.mjs` compiles managed role instructions into `root-instructions.md` at profile build
time (persisting through compaction) with strict layer separation and hard word budgets verified by
`tests/lean-orchestration.test.ts`:

| Role | Layers loaded | Word budget |
| --- | --- | ---: |
| `director` | Ownership + 12 Engineering Laws + Operating Contract + Owner Duties + `director.md` (+ `model-routing.md`) | ≤ 2400 |
| `hq` *(legacy alias)* | Ownership + 12 Engineering Laws + Operating Contract + Owner Duties + `hq.md` (+ `model-routing.md`) | ≤ 2400 |
| `lead` | Ownership + 12 Engineering Laws + Operating Contract + Owner Duties + `lead.md` (+ `model-routing.md`) | ≤ 2300 |
| `supervisor` | Ownership + 12 Engineering Laws + Operating Contract + Owner Duties + `supervisor.md` | ≤ 2100 |
| `peer` | Ownership + 12 Engineering Laws + Operating Contract + `peer.md` (no Owner Duties) | ≤ 1200 |
| `lens` | Ownership + 12 Engineering Laws + `lens.md` (unframed: no Operating Contract, no Owner Duties, no Lessons) | ≤ 1000 |

### Human Communication Contract and report directory

`room/roles/director.md` (and backwards-compatible `room/roles/hq.md`) enforces strict anti-bloat
reporting rules for every reply from Director/HQ to the Human:

- **Maximum 10 lines, 3 core questions only:** every report to the Human is at most **10 lines** and
  answers only (1) **Status** (`Done` / `Blocked` / `In Progress`), (2) **Verification result**
  (test pass/fail, measured metrics), and (3) **Decision / action needed from Human** (if any).
- **No raw hashes or verbose excuses:** dumping raw hashes (`commit hash`, `AST ID`, telemetry IDs,
  raw SHA-1/SHA-256) is forbidden unless the Human explicitly asks with `--verbose` or a debug
  command; verbose self-justifications ("cosplay giải trình dài dòng") and trivial step enumeration
  are forbidden.
- **Dedicated report storage & Poke caller contract:** Alliance provisions `<allianceHome>/reports/` (`~/.alliance-work/reports/`,
  mode `0700`, exposed via `ALLIANCE_REPORTS_DIR` and room instructions). Deep technical details,
  diffs, hashes and command logs are written to `.alliance-work/reports/<report>.md`, with only a
  short path/link returned to the Human. When called via `alliance-work tell --caller poke`,
  Director/HQ replies with only `{"status", "p0_repo", "active_lead", "human_tradeoff_required"}`
  (plus at most one short question line when `human_tradeoff_required` is `true`).

`room/policies/owner-duties.md` embeds:

- **8 planning & execution anti-patterns:** lock outcomes before solutions, prove the riskiest
  blocker first, skip artificial transition phases, lock contracts (not Markdown pseudocode), map
  each criterion to end-to-end proof & gate every printed check metric, never invent approval gates,
  match topology & session scope, and signal outcomes / close lanes decisively.
- **Anti-bias framing:** present briefs and competing options in first person without authority
  quotes or model names.
- **Two-axis verification & measured user benefit:** verify both correctness and architecture (no
  workaround shims); when user benefit is promised, require comparable before/after proof separate
  from unit tests.
- **Round-2+ review discipline:** after round 1 on the same change, rework only reproduced P0/P1
  defects; after 2 rework rounds on one failure class, require a root-mechanism fix.

### Worktrees, not file fences, and creation gates

**Anti-File-Fence Dispatch Contract:** Leads and Directors are **FORBIDDEN** from listing
`"Files you own / Files you must not touch"` (or any File Path Scope / path-locking list) when
dispatching Peers. Path-locking spawns **Accommodation Layer Shims** (temporary wrappers/aliases)
and creates **blind spots** (unfixed adjacent tests, stale docs/CLI, cross-layer breakage).

Standardized Peer briefs (`alliance-write-brief`) MUST use **Objective / Behavior Scope**—never
File Path Scope—dispatching ONLY:

1. **Bounded Outcome**
2. **Invariants** (verbatim mandatory constraints & contracts)
3. **Test Oracle (Frozen Gate)** (exact falsifiable acceptance commands/criteria)
4. **Isolated Worktree** (Peer has full freedom to edit every layer required—core, CLI, docs,
   cross-layer tests; **Lead owns resolving merge conflicts at integration**).

`server/role-gate.ts` enforces hierarchy, singleton and creation invariants on `agent.open.before`
(`reason === "create"`):

- **Topology & legacy `hq` compatibility:** standard hierarchy is
  `Human <-> Director (~/.alliance-work) -> Lead (1 per repo) -> Peer/Lens (in worktree)`.
  Canonical root coordinator profiles use `alliance-<harness>-director`; persisted legacy `hq`
  rooms, SQLite records, account pools, routing files and `alliance-<harness>-hq` providers remain
  supported seamlessly as backwards-compatible aliases of `director`.
- **Singleton Director guard:** refuses spawning a second live (unarchived) `director` (or legacy
  `hq`) while one live Director/HQ already exists globally—naming the active Director ID so callers
  reuse or archive it.
- **Singleton per-repo Lead guard:** refuses spawning a second live (unarchived) `lead` for the same
  canonical Git repository or project root—naming the active Lead ID so callers reuse or archive it.
- **Supervisor creates nothing:** any creation attempt by a Supervisor is refused, and Supervisors
  are never auto-spawned.
- **Director/HQ workspace reservation:** non-coordinator roles cannot be created in directories
  listed under `"hq"` in `<home>/hq-workspaces.json` (`{"hq": ["/abs/dir"], "exempt": ["/abs/dir"]}`;
  `exempt` wins).
- **One writer per checkout:** a Lead may delegate to one Peer in its own checkout, but spawning a
  second concurrent active writable `lead`/`peer` in the same checkout is refused. Use Paseo
  `create_workspace` (`isolation: "worktree"`) or `paseo agent run --new-workspace local` for
  isolated git worktrees. Read-only `lens` and `supervisor` sessions may share any checkout.
- **Scratch `cwd` refusal & ephemeral workspace auto-archive:** spawning a non-root member (`lead`,
  `peer`, `lens`, `supervisor`) with a raw scratch/temp `cwd` (`/tmp`, `/var/tmp`, `os.tmpdir()`,
  or `$ALLIANCE_SCRATCH` / `alliance-<uid>`) from a persistent project is refused so junk Paseo
  projects are never created—keep `cwd` on the project repo or open a Paseo worktree via
  `create_workspace` (`isolation: "worktree"`), and store scratch files in `$ALLIANCE_SCRATCH` /
  `$TMPDIR`. When the last unarchived agent in an ephemeral Paseo workspace (worktree or
  scratch/temp workspace) is archived, the plugin automatically archives that empty workspace while
  never auto-archiving persistent user project directories (`archive_workspace` stays denied to LLM
  roles).
- **Non-Alliance children & no-approval mode:** children spawned by Alliance members on non-Alliance
  providers (`claude/...`, `codex/...`) are refused. Every role except `director` / `hq` launches in
  its harness's no-approval mode (`claude: bypassPermissions`, `codex: full-access`, `devin: bypass`,
  `agy: auto`); `director` / `hq` keeps the Human's chosen mode.

### Safe Workflow Maintainer Supervisor and lessons

The on-demand **Supervisor** owns **0% product business logic**: it is **never auto-spawned**,
creates zero agents, never edits product code, never switches/resets product checkouts, never
decides acceptance, and **never steers** Lead, Peer or Lens. Continuous 24/7 monitoring is handled
by the embedded Radar plugin; spawn a Supervisor explicitly when you need deep investigation or
workflow maintenance:

- Reads the Radar plugin ledger (`<allianceHome>/rooms/<roomId>/radar/events.jsonl`) alongside
  primary assignments, commits, diffs and verify reports using `alliance-room-radar`,
  `alliance-decision-radar` and `alliance-friction`.
- Conducts **post-sprint audits—including green sprints** when requested by Human or Director/HQ—to
  uncover silent blind spots (`SHIM_FENCE`, proxy passes, skipped cross-layer tests/docs, ceremony
  bloat) and assign **`keep` / `simplify` / `remove`** verdicts to every workflow mechanism.
- Reports structured, evidence-bound findings **only up to Director** (or legacy HQ) and stays
  silent when clean (`evidence_bound_verdict` + `signal_only_escalation`).
- Prepares **reversible workflow PRs** for `.alliance/skills`, workflow prompts, templates or
  orchestration tooling in an **isolated branch/worktree** for Human/Director review before merge or
  reload.
- Records durable lessons once (merging duplicates) in `<repo>/.alliance/lessons.md` and cross-repo
  host/harness traps in `<home>/lessons.md`. Fresh `director`/`hq` sessions load up to 300 words and
  `lead`/`peer`/`supervisor` up to 600 words as fenced untrusted data (entries with `repeats: N`
  ≥ 2 first, then newest; `lens` loads none; symlinks or files > 256 KiB are skipped cleanly).

### Role tool surface

Each role receives a strict Paseo MCP tool allowlist (`shared/role-tools.mjs`):

- **Director / HQ & Lead (11 tools):** `archive_agent`, `cancel_agent`, `create_agent`,
  `create_workspace`, `get_agent_activity`, `get_agent_status`, `list_agents`, `list_models`,
  `list_providers`, `respond_to_permission`, `send_agent_prompt`. (`update_agent` and
  `rename_workspace` stay excluded.)
- **Supervisor (15 read-only tools — zero worker steering):** `capture_terminal`,
  `get_agent_activity`, `get_agent_status`, `inspect_schedule`, `list_agents`, `list_hosts`,
  `list_models`, `list_pending_permissions`, `list_profiles`, `list_providers`, `list_schedules`,
  `list_terminals`, `list_workspace_scripts`, `list_workspaces`, `schedule_logs`.
  (`send_agent_prompt` is excluded; `alliance-work tell` allows Supervisor to report only up to
  Director/HQ.)
- **Peer (1 tool):** `send_agent_prompt`.
- **Lens (0 tools):** no Paseo MCP endpoint is attached.

Claude roles also receive an explicit built-in `--tools` allowlist (`Bash`, `Edit`, `Glob`, `Grep`,
`Monitor`, `NotebookEdit`, `Read`, `Skill`, `TaskOutput`, `TaskStop`, `ToolSearch`, `WebFetch`,
`WebSearch`, `Write`). MCP/built-in allowlists are session tool policies, not OS sandboxes against
arbitrary `paseo` CLI calls from Bash.

### Peer concurrency

Managed Codex profiles set `[agents] enabled = false` so Codex's internal collaboration pool is not
mistaken for a room peer budget. The Human sets the concurrent-peer budget per assignment, and Lead
counts active Paseo peers (excluding itself and Supervisor).

### Model and effort choice

Owners choose any model and effort present in the target role's live catalog (subject to AGY's
Gemini-only policy; invalid IDs/efforts are refused). Omitted model uses the harness's configured
`economical` preference list from `routing.json` before falling back to `economicalModel` in
`shared/model-rules.mjs`. Omitted effort defaults to `high` for `director`, `hq`, `lead` and `lens`
when offered (AGY encodes effort in its model ID); dropping `director`, `hq` or `lead` below `high`
surfaces an `effortWarning` in `status`, the Rooms UI, regrounding and Observer anomalies.

Structured three-layer routing lives in `<home>/routing.json` (guidance, not a hard limit; install
seeds it from `room/routing.json` only when absent and updates never overwrite it). Each capability
tier (`orchestrate`, `code-standard`, `code-hard`, `review-correctness`, `review-architecture`,
`review-challenge`, `observer-verify`, `radar`, `mechanical`) declares an ordered fallback chain of `{ harness, model, effort? }`
entries plus optional `effortFloor`, `count`, and `crossFamily` diversity:

- **Live-filtered & quota-aware resolution:** when opening HQ/Lead (or running
  `alliance-work route resolve --tier TIER [--role ROLE] [--refresh] [--json]`), Alliance checks
  installed profiles, cached live catalogs, AGY's Gemini-only rule, and active quota holds (for
  multi-account Claude/Codex pools, a harness is marked limited only when every active account is
  held). HQ and Lead receive only live-verified, ready-to-use `provider/model` routes in their room
  prompt.
- **Drift audit & UI editor:** run `alliance-work models show [--refresh] [--json]` to inspect
  effective routes (along with any historical `room_model_policies` rows saved by earlier releases
  in `rooms.sqlite`, ignored by v0.3 for rollback compatibility), `alliance-work models doctor [--json]`
  to flag uninstalled harnesses, missing catalog models, disallowed AGY models, below-floor efforts,
  or stale legacy `model-routing.md` references, or open **Alliance Work → Model routing** to edit
  chains with CAS revision checks and live preview.

## Work in a safe place

`alliance-work status` opens with `workSafety` (read-only Git checks across active rooms, skipping
paths inside `--home`):

- `no-vcs`: directory is not under version control.
- `no-remote`: Git repo has no remote configured.
- `unpushed`: local branches have commits absent from known remote-tracking refs.
- `detached`: commits reachable only from a detached worktree `HEAD`.
- `core-bare`: `core.bare = true` in a normal `.git` checkout.
- `worktree-merged`: linked worktree branch holds no commits beyond the main branch (ready to clean up).
- `worktree-behind`: unmerged linked worktree branch is ≥ 20 commits behind the main branch.
- `path-missing`, `git-missing`, `check-incomplete`: inspection failed without failing `status`.

The check never fetches, pushes or edits Git config; push branches, clean merged worktrees, add a
remote or run `git config core.bare false` to clear warnings.

## Managing project skills

Project-owned skills live under `<repo>/.agents/skills/<name>` and are enabled per repository (or
per Git worktree) via versioned `<repo>/.alliance/skills.json`:

```json
{
  "version": 1,
  "skills": [".agents/skills/design-review"],
  "disabledBundled": []
}
```

- `skills`: array of `.agents/skills/<name>` paths (`[]` disables all project skills while keeping
  their files on disk).
- `disabledBundled` (optional): bundled playbook names from `room/skills.json` to disable for this
  project. The seven bundled playbooks are `alliance-test-audit` (`lead`, `peer`, `lens`),
  `alliance-blast-radius` (`lead`, `peer`, `lens`), `alliance-write-brief` (`director`, `hq`, `lead`),
  `alliance-lens` (`director`, `hq`, `lead`), `alliance-friction` (`director`, `hq`, `supervisor`),
  `alliance-room-radar` (`director`, `hq`, `supervisor`, `lead`), and `alliance-decision-radar`
  (`director`, `hq`, `supervisor`, `lead`, `lens`).

The `skills.read` and `skills.save` plugin RPCs validate manifests with a project lock
(`.alliance/.skills-lock`), content revision hash and automatic backups in
`.alliance/skill-backups/`. Fresh sessions load the effective selection natively: Claude loads a
selected-only skill plugin with implicit discovery disabled, Pi receives explicit skill paths, and
Codex disables unselected discovered paths. Existing sessions keep their already-loaded context.

After changing bundled skill metadata under `room/skills/`, regenerate the catalog with
`node scripts/update-bundled-skill-catalog.mjs`. Verify all five roles across Codex, Claude and Pi
with `npm run test:native`.

## Project MCP settings

`ALLIANCE_HOME/scoped-mcp.json` is an operator-owned, additive stdio MCP allowlist (regular file, no
group/world write, no symlinks, never read from a project, no credentials):

```json
{
  "version": 1,
  "projects": [{
    "root": "/absolute/canonical/project",
    "harnesses": ["codex", "claude", "pi"],
    "servers": {
      "approved-tool": {
        "command": "/absolute/executable",
        "args": ["/absolute/helper", "--stdio"],
        "tools": { "allow": ["jira_get_issue", "jira_search"], "deny": ["jira_create_issue"] }
      }
    }
  }]
}
```

Session `cwd` is canonicalized before matching `root` or descendants; detached worktrees outside
`root` require their own entry. `paseo` and JavaScript prototype keys are reserved. When `tools` is
present, deny wins over allow across both `tools/list` and `tools/call` (restricted servers proxy
tools only; omit `tools` to expose the full MCP protocol). Claude merges servers under strict MCP
config, Codex receives launcher and per-thread MCP tables, and Pi registers them session-locally
via `registerMcpServer()`. Policies snapshot at session launch; recreate the session to apply edits
or revocations.

## Session scratch and disk hygiene

Each Alliance session opens with a private scratch directory under
`/var/tmp/alliance-<uid>/<installation>/<room>/<agent>` (`TMPDIR` and `ALLIANCE_SCRATCH`; override
root with absolute `ALLIANCE_SCRATCH_ROOT`). Keep builds, clones and large test data in scratch and
keep room artifacts concise; never pass `/tmp`, `/var/tmp` or `$ALLIANCE_SCRATCH` as a child
agent's `cwd` (use repo `cwd` or `create_workspace(isolation: "worktree")`). Empty ephemeral Paseo
workspaces (worktrees and scratch/temp workspaces) auto-archive once their last agent archives,
while persistent user project directories are never auto-archived.

Run `alliance-work scratch clean [SUBPATH]` inside an agent session to empty that session's own
scratch (or one subpath inside it; links are removed, never followed). Before deleting, `scratch clean`
scans room `evidence/*/report.json`, `dispositions/*.json`, open obligations and any legacy running
job records in `rooms.sqlite`, refusing (with no override) if any pending or unarchived owner-chain
evidence still references files under the target. Alliance deletes nothing by age and never removes
a Git worktree.

## Candidate identity and connection bounds

Activation verifies required runtime capabilities (`scripts/capabilities.mjs`) and records a SHA-256
source digest in `installation.json`; `doctor` checks for source drift against that pin.

One-shot CLI and installer WebSocket connections time out after 10 seconds with no indefinite
reconnect loop; the watcher bounds its initial daemon connect to 5 seconds before enabling SDK
reconnects. Evidence hashing streams files in 64 KiB chunks (SHA-256 + Git blob digest in one pass)
and refuses files modified mid-read. Status batches native agent reads at concurrency 8.

## Releasing

Publish releases to `haohao3k/alliance-work` after running the local verification and secret-scan
gates.

Bump `package.json` and `package-lock.json` together, commit clean changes, then run:

```sh
npm run check
npm run test:native
npm run test:maintenance
npm run secrets:scan
npm run release:pack
```

`release:pack` uses `git archive HEAD` (refusing dirty trees) and writes the versioned tarball,
`checksums.txt` and `install.sh` into ignored `dist/`. Pushing a matching `vMAJOR.MINOR.PATCH` tag
runs `.github/workflows/release.yml` (`npm run check` + public release asset upload); native
harness, disposable Paseo maintenance and real-model handback checks remain local. Existing tags are
immutable. To dispatch manually:

```sh
gh workflow run release.yml --repo haohao3k/alliance-work --ref main -f tag=v0.4.0
```
