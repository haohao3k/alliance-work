# Alliance Work

Lean, AFK-safe isolated agent rooms on native Paseo, with separate Codex, Claude Code, Pi, AGY and
optional macOS Devin homes for **Director** (legacy **HQ**), **Supervisor**, **Lead**, **Peer** and
**Lens**. Roles assign responsibility and authority rather than capability ceilings; agents retain
their native reasoning and tools. Standard topology:
**`Human <-> Director (~/.alliance-work) -> Lead (1 per repo) -> Peer/Lens (in worktree)`**. Run a
single **Director** globally (anchored at `~/.alliance-work` / `~/alliance-workspace`) to talk to
the Human and coordinate repositories: Director calls a Peer or Lens directly for one bounded task,
or opens **at most one live Lead per repo** so Lead delegates Peers in isolated git worktrees.
Legacy `hq` rooms and `alliance-<harness>-hq` providers stay supported as backwards-compatible
aliases of `director`.

[Hướng dẫn sử dụng tiếng Việt](docs/quickstart.vi.md) · [Installation, auth and operations](docs/operations.md) · [Video demo](https://github.com/haohao3k/alliance-work/releases/download/v0.1.3/alliance-work-demo.mp4)

## Editions

This is the public edition in `haohao3k/alliance-work`. Release downloads and updates target this
public repository exclusively.

## Install

Requires macOS or Linux, Node 24+, npm, Codex 0.160.0+ (0.167.0+ recommended) and Claude Code
2.1.289+. Paseo CLI/client/plugin **0.16.2** and Pi **1.5.0** are pinned and installed locally with
the package. This release requires a qualified **0.16.2** daemon; see the
[upgrade procedure](docs/operations.md#paseo-0162-upgrade). Release downloads use the public
repository through the GitHub CLI (`gh`).

From this checkout:

```sh
./install.sh --codex-auth-from "$HOME/.codex"
```

From a published GitHub release, without a checkout:

```sh
gh release download --repo haohao3k/alliance-work --pattern install.sh --dir /tmp/alliance-installer --clobber
sh /tmp/alliance-installer/install.sh --codex-auth-from "$HOME/.codex"
```

The release installer verifies `checksums.txt`, installs locked dependencies, checks the candidate
and registers `~/.local/bin/alliance-work` (add `~/.local/bin` to your `PATH`). Installation enables
the trusted Alliance plugin on its own dedicated Paseo instance (default **http://127.0.0.1:6771**;
existing installations keep their port) without altering any daily Paseo installation.

For direct Devin CLI sessions on macOS, see [Devin ACP setup](docs/operations.md#devin-acp-on-macos).

### Live monitor

Open a project in Paseo and start an **Alliance** profile. A missing room is created automatically;
an existing room is reused, including an unambiguous matching Git worktree. Give the agent its
assignment in the native chat.

**Alliance Work** in the Paseo sidebar provides the lean live monitor with three views: **Rooms**
(filter by `all`, `working`, `attention`, `idle`, search, **Add project**, **Show archived**, open
obligations, live 0-token Paseo tool activity, and one-click session jump), **Accounts & Pools**,
and **Observer** (System 1 `/v1/decisions` / Jev triage, strong System 2 verifier routing, and
`srcwalk` repo sweep caps). The sidebar
workspace badge highlights members needing Human decisions, degraded Supervisors, or stalls, and
the room Director/HQ timeline receives deduplicated zero-prompt alert cards (including Radar `FAIL`
cards) without starting an LLM turn.

### Better Paseo alongside Alliance

[Better Paseo](https://github.com/RoundRedDot/better-paseo) can enhance the native chat and add its
**Tasks** board on the same native Paseo home (`paseoHome` in `~/.alliance-work/installation.json`):

```sh
paseo plugin install roundreddot/better-paseo --home /absolute/path/to/paseo-home
```

No daemon restart is needed. **Tasks** reflects native agent activity; Alliance owns roles,
obligations and evidence-bound acceptance. A completed turn or a Done card never accepts a product
milestone.

## Authenticate once for all Codex roles

```sh
alliance-work auth codex --from "$HOME/.codex"
alliance-work auth status
alliance-work doctor
alliance-work status                # workSafety, owners, handback phases, decisions, alerts, live activity
```

Shared auth covers **Director (legacy HQ), Supervisor, Lead, Peer and Lens**. Alliance reads the source Codex access
token and supplies it to each native app-server in memory (`ephemeral` store). It copies no refresh
token, creates no auth symlink and imports no daily skills, plugins, MCP configuration or
instructions. The original Codex owns token renewal; if a token expires, refresh or run `codex login`
there and resume. See [authentication](docs/operations.md#authentication) for standalone Codex,
Claude, Pi and Devin logins.

Multi-account pools, bindings and quota live in **Alliance Work → Accounts & Pools** on each Paseo
host. Changing accounts, pools or bindings requires an operator passphrase set on the host terminal
with `alliance-work accounts set-passphrase`. Claude account switching preserves conversations and
waits for active turns and background tasks. See [Accounts and pools](docs/operations.md#accounts-and-pools)
and [Claude accounts and quota](docs/operations.md#claude-accounts-and-quota).

## Maintain

```sh
alliance-work setup                 # installed profile/runtime status
alliance-work setup --refresh       # regenerate managed assets and hot reload when idle
alliance-work update --check        # inspect latest public GitHub release without changing files
alliance-work update                # stage, verify and activate a release when idle
alliance-work update --wait-idle 60 --hold   # stage now, pause watcher, wait for idle, then activate
alliance-work deploy --host host-alpha --host host-beta --remember   # push release over SSH
alliance-work fleet status          # read-only version, disk, plugin and member summary across hosts
alliance-work rollback              # reactivate the previous recorded installation
alliance-work doctor
```

Updates target `haohao3k/alliance-work` exclusively, preserve credentials, sessions, rooms
and native listener/relay/WebUI settings, refuse unowned paths or modified managed files, never
restart a running daemon and restore managed files if activation fails. See
[Updates and recovery](docs/operations.md#updates-and-recovery).

## Homes and isolation

| Path | Contents |
| --- | --- |
| `~/.alliance-work` | Installation record, profile manifest, `rooms.sqlite`, `reports/`, room artifacts & `radar/events.jsonl`, releases and backups |
| `~/.codex-alliance-work/<role>` | Independent Codex configuration and sessions |
| `~/.claude-alliance-work/<role>` | Independent Claude configuration and credentials |
| `~/.pi-alliance-work/<role>` | Independent Pi configuration and credentials |
| `~/.devin-alliance-work/<role>` | Optional macOS Devin ACP configuration and credentials |
| `~/.agy-alliance-work/<role>` | Independent AGY (Antigravity) native ACP configuration and sessions (when `agy` is installed) |
| `~/.paseo-alliance-work` | Dedicated native Paseo instance |
| `~/.local/bin/alliance-work` | Managed CLI launcher |

Private `HOME`/`XDG` directories prevent automatic discovery of daily `~/.agents/skills` and other
user configuration (home isolation is a loading boundary, not an OS filesystem sandbox). Codex
disables `apps`, `goals`, `plugins`, `remote_plugin` and `tool_suggest`; Claude enforces strict MCP
and disables cloud/bundled skills, plugins and dynamic Workflows; Pi loads only explicit bundled
skills, native Paseo extensions and approved
[provider packages](docs/operations.md#pi-runtime-and-provider-packages).

## Rooms, coordination and acceptance

Paseo owns agents, workspaces, native MCP, `notifyOnFinish` and conversations. Alliance adds
three-layer SLP role prompts, deterministic AFK-safe supervision, durable obligations and
candidate-bound acceptance with no extra coordination MCP server or second message transport:

- **Hierarchy, singletons & backwards compatibility:** `Human <-> Director (~/.alliance-work) -> Lead (1 per repo) -> Peer/Lens (in worktree)`.
  Creation gates (`server/role-gate.ts`) allow **at most one live Director globally** and **at most
  one live Lead per repository**, naming the active ID so callers reuse or archive it. Existing
  persisted `hq` rooms, stores and `alliance-<harness>-hq` providers remain supported seamlessly as
  aliases of `director`.
- **Human Communication Contract (anti-bloat replies):** Director (and legacy HQ) replies to the
  Human are strictly **≤ 10 lines** answering only **3 core questions**: (1) **Status** (`Done` /
  `Blocked` / `In Progress`), (2) **Verification result** (test pass/fail, measured metrics), and
  (3) **Decision / action needed from Human**. Raw hashes (`commit hash`, `AST ID`, telemetry IDs,
  SHA-1/SHA-256) are forbidden unless the Human asks with `--verbose` or a debug command, and
  verbose self-justifications are forbidden. Full technical logs, diffs and hashes go to
  `~/.alliance-work/reports/<report>.md` with only a short path/link sent to the Human.
- **Three-layer SLP prompts & zero context leakage:** `shared/slp.mjs` compiles role instructions
  with strict per-role word budgets (`director`/`hq` ≤ 2400, `lead` ≤ 2300, `supervisor` ≤ 2100,
  `peer` ≤ 1200, `lens` ≤ 1000). All roles share [engineering laws](room/policies/engineering-laws.md);
  [owner duties](room/policies/owner-duties.md) load only for `director`, `hq`, `lead` and
  `supervisor` and never leak into `peer` or `lens`. See
  [Roles, SLP prompts and creation gates](docs/operations.md#roles-slp-prompts-and-creation-gates).
- **Worktrees, never file fences (Anti-File-Fence Dispatch Contract):** Leads and Directors are
  **forbidden** from listing `"Files you own / Files you must not touch"` (File Path Scope), which
  spawns **Accommodation Layer Shims** (temporary wrappers/aliases) and cross-layer **blind spots**
  (unfixed adjacent tests, stale docs/CLI). Dispatch **Objective / Behavior Scope** ONLY via
  `alliance-write-brief` (**Bounded Outcome**, **Invariants**, **Test Oracle (Frozen Gate)**,
  **Isolated Worktree**): give concurrent writable Peers isolated git worktrees via Paseo
  `create_workspace` (`isolation: "worktree"`), let each Peer edit every required layer, and let
  Lead resolve merge conflicts at integration. Creation gates block two concurrent writable
  `lead`/`peer` sessions in the same checkout. See
  [Worktrees, not file fences, and creation gates](docs/operations.md#worktrees-not-file-fences-and-creation-gates).
- **Embedded 24/7 Radar Plugin & Conditional Hard Gate:** Radar is a read-only **Observer / Judge
  at the Review / Accept Gate** (tollbooth)—**NOT an upfront constraint wall** erected in front of
  workers. Workers operate freely inside isolated git worktrees to build the clean, root-owner
  solution across layers while Radar runs in the Paseo plugin daemon via **PA1 (stateless 1-shot
  judge)** across 4 native hooks (`brief`, `scan`, `handback` + `diff`, and `accept`) to catch
  architectural slop, accommodation shims, silent fallbacks, and test/contract hollowing with
  **0 timer polling**, **zero auto-spawned Supervisor** and **zero prompt injection**:
  - **Layer 1 (0-token sensors)** catches mechanical signals (`tool-loop`, `silent-hang`,
    `scope-drift`, unanchored brief stubs, skipped tests/empty catches, ownership contention, secret
    hints); **Layer 2 (stateless 1-shot judge)** evaluates **Room-Radar (15+5 = 20 checks)** and
    **Decision-Radar (8+3 = 11 `DIFF_CODE` checks)** using the `radar` tier in `routing.json`
    (degrading cleanly to Layer 1 when offline).
  - Two strict code-enforced Demon invariants: **`evidence_bound_verdict`** (every `WARN` and
    `FAIL` must cite primary evidence—`file:line`, commit SHA, diff hunk, or multi-field log/command
    excerpt—or it is **auto-discarded**, never emitted; System 1 outputs probabilities only) and
    **`signal_only_escalation`** (strictly locked to `card-only` + passive Conditional Hard Gate,
    with **zero prompt/turn injection** into workers, Leads, or Director; clean `PASS` stays silent;
    confirmed `FAIL` emits a 0-token `alliance-alert` card). Every backed finding appends as a flat
    v2 JSONL line (`kind: "radar_alert"` / `"radar_override"`) to
    `~/.alliance-work/rooms/<id>/radar/events.jsonl` (zero `PASS` noise lines).
  - **Conditional Hard Gate:** evidence-bound `FAIL` verdicts on the 4 critical rules
    (`dropped_objection_or_risk`, `unsafe_state_mutation_or_blast_radius`,
    `test_or_contract_hollowing`, `evidence_lacks_support`) **hard-block** `accept --dry-run` and
    `accept` unless **Director / legacy HQ / Human** passes
    `--override-radar "<technical justification >=16 chars>"` (recorded in SQLite, `dispositions/*.json`
    and `radar/events.jsonl`; `lead`/`peer`/`lens`/`supervisor` are refused). Non-critical `FAIL`/`WARN`
    and critical `WARN` remain non-blocking `radarWarnings`. See
    [Plugin Radar engine and Conditional Hard Gate](docs/operations.md#plugin-radar-engine-and-conditional-hard-gate).
  - **Observer System 1 → System 2 & `srcwalk` sweep:** configure optional fast System 1 triage
    (`openai-decisions` `/v1/decisions` or `jev-native`, with API key stored `0600` in
    `~/.alliance-work/credentials/observer.json`) feeding strong System 2 verification
    (`observer-verify` tier—Opus / Neon at `high`+ effort, rejecting weak/fast pins; escalation
    policy locked to `card-only`) in
    **Alliance Work → Observer**, and inspect, probe, or sweep repositories with
    `alliance-work observer status | test | scan [path]`. See
    [Observer pipeline and srcwalk sweep](docs/operations.md#observer-pipeline-and-srcwalk-sweep).
- **Read-only on-demand Supervisor:** never auto-spawned, **0% product business logic**, creates
  zero agents, locked to read-only Paseo tools, and **never steers** Lead/Peer/Lens. Spawned only on
  explicit post-sprint / green-sprint audit requests to read `rooms/<id>/radar/events.jsonl` with
  `alliance-friction`, `alliance-room-radar` and `alliance-decision-radar`, record lessons in
  `<repo>/.alliance/lessons.md`, and open reversible workflow PRs in an isolated worktree for
  Human/Director review.
- **AFK-safe coordination CLI & zero-token native tracking:** replace runaway continuation and
  timer-polling loops with native Paseo `notifyOnFinish`, real-time `timeline.subscribe` monitoring
  (0 tokens), and two lean primitives:
  - `alliance-work tell <id> (--file <path> | <message...>) [--caller NAME] [--interrupt]` —
    non-interrupting by default (`steer`); `--interrupt` only for urgent harm or infinite loops;
    refuses bare `-` (Supervisor may only message Director/HQ; `--caller poke` enforces
    Director/HQ-only targeting and the Paseo MCP Gateway JSON reply contract).
  - `alliance-work handback --phase active|review|blocked|waiting|archived --reason TEXT` — explicit
    lightweight handback state with zero auto-continuation.
  See [Telling, handback and zero-token monitoring](docs/operations.md#telling-handback-and-zero-token-monitoring).
- **Deterministic Watcher & alerts:** a single 60-second sweep paired with Paseo-native
  `timeline.subscribe` streams tracks active members at **0 LLM tokens**—detecting 15-minute silent
  hangs, tool-failure loops, out-of-scope edits, 5-minute unattended non-Director approvals,
  45-minute turn stalls, and bounded 3x deadlock reminders (`needsHuman` with 0 further prompts).
  Director/HQ receives zero-prompt alert cards (`timeline.append`) and never wakes on a clock. See
  [Deterministic watcher, observer and alerts](docs/operations.md#deterministic-watcher-observer-and-alerts).
- **Three-layer live model routing & native AGY ACP:** owners choose any model and effort from the
  target role's live catalog (AGY runs native `agy acp` with Gemini-only enforcement and effort in
  the model ID). Capability-tier fallback chains (including the `radar` judge tier) live in
  `routing.json` (seeded once, never overwritten on update, editable in
  **Alliance Work → Model routing**). Director/HQ and Lead receive a live-filtered, quota-aware
  routing table; inspect and audit with `alliance-work models show`, `alliance-work models doctor`
  and `alliance-work route resolve --tier TIER`. See
  [model and effort choice](docs/operations.md#model-and-effort-choice) and
  [AGY setup](docs/operations.md#agy-antigravity).
- **Evidence-bound decisions & durable obligations:** owners verify candidates and close lanes
  explicitly—a completed turn never accepts work, and no member may self-accept.

```sh
alliance-work verify --scenario persistence --kind runtime --target local-test --input .env.local -- npm run test:e2e
alliance-work accept --agent CANDIDATE_OWNER_ID --report /absolute/report.json --dry-run
alliance-work accept --agent CANDIDATE_OWNER_ID --report /absolute/report.json [--override-radar "Technical rationale >=16 chars"]
alliance-work reject --agent CANDIDATE_OWNER_ID --reason "Missing error path" --rework "Handle 409 responses"
alliance-work close --agent ID[,ID...] --reason "Superseded by newer lane"
```

`verify` defaults to `--kind test` and binds checkout, Git `HEAD`/`--base`, tracked/untracked
files, `--input`, `--artifact` and `--unverified` outside the candidate tree. `accept` resolves
same-repo Git worktrees automatically, supports `--product JOURNEY.json` (required for Lead/HQ
unless Human decides), `--integration PLAN.json`, `--analysis-root`, `--override-radar TEXT`
(Director/HQ/Human only for critical Radar hard blocks) and `--dry-run`. Persist
cross-session future work in the CAS [durable obligation ledger](docs/operations.md#durable-obligations)
(`obligations list` defaults to active P0 + Active Milestone items only, auto-dormanting stale
items after 24h) and transfer supervisory responsibility with `alliance-work members owner`
([responsibility and ownership](docs/operations.md#responsibility-and-ownership)). See
[closing work by decision](docs/operations.md#closing-work-by-decision) and
[workflow details](docs/quickstart.vi.md).

Owners choose any model and effort in the target role's live catalog. When effort is omitted,
**Director** (legacy **HQ**), **Lead** and **Lens** default to `high` when offered; lowering
Director/HQ or Lead below `high` raises an effort warning. Edit `<alliance-home>/routing.json` (or
legacy `<alliance-home>/model-routing.md`) and inspect with `alliance-work models show`
([model and effort choice](docs/operations.md#model-and-effort-choice)).

### Project skills, scoped MCP and naming

- **Project skills:** register project-owned `.agents/skills/<name>` directories (and optional
  `disabledBundled` overrides) in `.alliance/skills.json`. Fresh Codex, Claude and Pi sessions load
  only the selected catalog while keeping daily profiles excluded. See
  [managing project skills](docs/operations.md#managing-project-skills).
- **Scoped MCP:** edit `<alliance-home>/scoped-mcp.json` to attach stdio MCP servers per canonical
  project root, harness list and optional exact-name `allow`/`deny` tool filter. See
  [project MCP settings](docs/operations.md#project-mcp-settings).
- **Session and workspace names:** owners pass `[role] [project] short purpose` on `create_agent`
  (e.g. `[peer] [ExampleApp] Review permissions`). Agents never rename themselves or workspaces
  (`update_agent` and `rename_workspace` are excluded); Human-chosen titles stay preserved.

## Development

Install Gitleaks and TruffleHog before pushing (macOS: `brew install gitleaks trufflehog`).
`npm ci` installs the tracked `.githooks/pre-push` hook via `prepare`; existing checkouts can run
`npm run hooks:install`. Other operating systems should use the official
[Gitleaks](https://github.com/gitleaks/gitleaks#installing) and
[TruffleHog](https://github.com/trufflesecurity/trufflehog#installation) distributions. Validated
locally with Gitleaks 8.30.1 and TruffleHog 3.99.8.

Every push scans the full reachable history of **each outgoing commit**, including branches other
than `HEAD` and annotated tags. Both scanners must pass; missing tools, timeouts, scan errors and
unapproved findings block the push. Run `npm run secrets:scan` to audit `HEAD`. TruffleHog runs
offline (`--no-verification`) and blocks unverified findings too. Raw output stays in a private
temp directory removed on exit; `.git/alliance-secret-scan.json` stores counts and locations only,
never secret values. Two narrowly reviewed synthetic fixtures live in `.gitleaks.toml` and
`scripts/secret-scan-allowlist.json`. Do not use `--no-verify` or override `core.hooksPath`. To
test against an isolated synthetic non-live fixture:
`ALLIANCE_SECRET_SCAN_TESTS=1 node --import tsx --test tests/secret-scan.test.ts`.

```sh
npm ci
npm run check
npm run test:native
npm run test:maintenance
```

Default tests do not call models. Native tests inspect actual Codex/Claude/Pi (and optional macOS
Devin) discovery and require those binaries. Maintenance tests exercise source switching and
failed-candidate recovery on disposable native Paseo instances (never run `./install.sh` or `setup`
for source checks). Real-model delegation/handback checks require usable credentials and are
verified separately. `room/skills.json` assigns all seven bundled skills in `room/skills/` to their
roles (including `alliance-room-radar` and `alliance-decision-radar`). Contributor and release rules live in [AGENTS.md](AGENTS.md) and
[Releasing](docs/operations.md#releasing).
