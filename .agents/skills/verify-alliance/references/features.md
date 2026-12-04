# Alliance verification map

| ID | Entry and observable outcome | Check |
| --- | --- | --- |
| project-skills | Register `.agents/skills/NAME` (and optional `disabledBundled`) in `.alliance/skills.json` (or via `skills.save` RPC); open a fresh Alliance session. Selected skill is discoverable on Codex, Claude and Pi; an unselected sentinel is absent. | `npm run test:native` |
| devin-acp-role | On macOS, set `ALLIANCE_TEST_DEVIN` to the Devin CLI executable. Open the same checkout with separate Devin roles and inspect their native rule and skill selection. Logged-in compaction, resume and handback require a separate model run. | `npm run test:native` |
| slp-prompts | Assemble 3-layer SLP role instructions via `shared/slp.mjs`. Every role fits its word budget (`hq`/`lead` ≤ 2200, `supervisor` ≤ 1950, `peer` ≤ 1200, `lens` ≤ 1000); anti-patterns, anti-bias and Demonthorn rules load for `hq`/`lead`/`supervisor` and never leak into `peer`/`lens`. | `npm run check` |
| lean-coordination | Exercise `tell` (default non-interrupting `steer`, `--interrupt`, bare `-` and archived refusal), `handback`, Paseo-native zero-token activity tracking (`silent-hang`, `tool-loop`, `scope-drift`, `drift_check` Supervisor routing, removed `heartbeat`), deterministic Watcher (5m auto-deny, 45m stall, 3x deadlock -> `needsHuman` with 0 further prompts) and idle-only Observer digests. | `npm run check` |
| agy-core | Prepare profiles with `agy` on PATH; verify isolated role homes, native `extends: "acp"` providers, macOS Keychain deny sandbox, `agent.md` skill/context isolation, Gemini-only catalog/session guard, and live `agy acp` `initialize` handshake. Live AGY turn execution requires signed-in role or shared auth. | `npm run check`; `npm run test:native` |
| model-routing | Seed/edit `routing.json`, resolve capability tiers with live catalogs, cross-family Lenses and quota fallback, and run `models show` / `models doctor` / `route resolve`. | `npm run check` |
| role-gates | Enforce Supervisor creates 0 agents, HQ workspace reservation (`hq-workspaces.json`) and concurrent writable checkout collision refusal while isolated git worktrees and read-only Lens/Supervisor succeed. | `npm run check`; native tool policy in `npm run test:maintenance` |
| evidence-binding | Run `alliance-work verify --scenario NAME -- COMMAND`; check blockers with `accept --dry-run`, then submit its report through `accept` or `members.disposition`. Matching candidate (including same-repo worktree) is accepted; invented evidence, changed source/ignored input/artifact, self-acceptance and failed checks are refused. | `npm run check`; native RPC path in `npm run test:maintenance` |
| native-assignment | Open an Alliance profile in a new workspace; inspect its member assignment. A durable pointer identifies the owner/session/checkout without inventing unavailable initial text and captures the verbatim first prompt on turn completion. | `npm run test:maintenance` |
| lead-choice | Create Lead on a supported model/effort outside the worker preference. It launches with that explicit selection and flags lower-than-`high` effort on HQ/Lead. | `npm run test:maintenance` |
| release-recovery | Activate a candidate, then a broken candidate, in an isolated native instance. Selected source becomes active; failed activation restores the prior plugin, credentials and room artifacts. | `npm run test:maintenance` |

These cover CLI/native boundaries. They do not cover all browser UI entry points, cross-host
network paths or real-model delegation/handbacks. Mark those as unverified unless exercised
explicitly.
