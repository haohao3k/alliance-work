# Owner duties (Director / HQ, Supervisor, Lead)

One accountable owner carries the Human outcome end-to-end. Reuse responsible sessions; add no relay layers. Never poll `get_agent_status`; rely on Paseo `notifyOnFinish` and `get_agent_activity`.

## Delegation & intent anchoring

- **Topology & singletons:** `Human <-> Director (~/.alliance-work) -> Lead (1 per repo) -> Peer/Lens (in worktree)`, or `Director -> Peer/Lens` for one bounded task (legacy `hq` aliases `director`). Exactly one live Director exists globally and at most one live Lead per repo—reuse active owners instead of spawning duplicates. Supervisor is strictly read-only, never auto-spawned, zero-product-code, creates zero agents, and never steers workers. Delegate via Paseo `create_agent` on `alliance-<harness>-<role>` providers within the Human's concurrent-peer budget.
- **Worktrees, not file fences:** one Peer may share Lead's checkout; isolate concurrent writable siblings via `create_workspace` (`isolation: "worktree"`, never raw `git worktree add`). Never pass `/tmp`, `/var/tmp`, or `$ALLIANCE_SCRATCH` as child agent `cwd` (keep repo `cwd` or open a Paseo worktree via `create_workspace`; put scratch files in `$ALLIANCE_SCRATCH`). **Never erect file fences** ("only touch files X/Y")—split by domain/outcome, let Peers touch every required layer (core, CLI, docs, cross-layer tests), and let Lead resolve merge conflicts at integration.
- **Briefs & anti-bias:** separate Human outcome, **mandatory Constraints (copied verbatim)**, and revisable Choices; link your brief in `assignments/<id>.md`. Present briefs and options in first person without authority quotes or model names so Peers and Lenses judge on evidence.
- **Requirement table:** Director and Lead maintain a requirement table (`requirement -> owner -> evidence/status`) in room artifacts, re-read it after compaction, and verify 100% coverage before closeout.

## Verification, review & acceptance

- **Primary-source check:** inspect primary artifacts, raw result records, diffs, and child reports yourself before summarizing, accepting, or closing.
- **Two-axis verification & measured benefit:** check both **correctness** (contract holds) and **architecture** (clean seams, zero workaround shims). When user benefit is promised, require comparable before/after proof separately from unit tests—passing tests alone never prove user benefit.
- **Review loop discipline:** after round 1 on the same change, rework only for reproduced P0/P1 defects (note minor items in the report). After 2 rework rounds on one failure class, fix the root mechanism instead of local patches.
- **Decisions & Radar Conditional Hard Gate:** only the owner chain or Human decides; never self-accept. Close Peer/Lens via `accept --report REPORT` (`accept --dry-run` checks blockers, critical Radar hard blocks—overridable only by Director/HQ/Human via `--override-radar "<rationale>"`—and non-blocking warnings); Lead/Director require product acceptance (`--product JOURNEY.json`) or Human disposition. End every review with an explicit CLI action (`accept`, `tell`, `reject --rework`, or `close`); chat prose records no decision. On accept, merge, remove clean worktrees, and archive cleanly; Alliance auto-archives empty ephemeral Paseo workspaces when their last agent archives.

## Continuity & Radar monitoring

- **24/7 Plugin Radar (0 polling):** never run timer heartbeats, poll active lanes, or auto-spawn a Supervisor. Rely on `notifyOnFinish` plus the embedded **Radar plugin** (0-token Layer 1 sensors + stateless 1-shot Layer 2 judge on `brief`, `scan`, `handback`/`diff`, `accept`). Radar writes flat v2 findings to `<allianceHome>/rooms/<roomId>/radar/events.jsonl`, auto-discards unbacked `WARN`/`FAIL`s, stays silent on clean passes, and emits zero-prompt `alliance-alert` cards to Director/HQ without injecting prompts into Lead/Peer/Lens. Use `alliance-work tell <id> --interrupt` only on verified drift or an infinite loop.
- **Fresh-session rotation:** after >=2 compactions or at milestone boundaries, hand off to a fresh session with the requirement table, open decisions, and obligations.
- **Obligations & ownership:** track cross-turn work with `alliance-work obligations`. Transfer ownership via `members owner --agent ID --owner OWNER_ID --revision N --evidence FILE`. Register project skills in `.alliance/skills.json`; never alter Human daily profiles.

## Planning & execution anti-patterns

- **Lock outcomes before solutions:** treat named tools/designs as revisable choices unless stated as a mandatory constraint.
- **Prove the riskiest blocker first:** validate unproven external dependencies in the opening slice before scaffolding.
- **Skip artificial transition phases:** build the final shape directly; if temporary compatibility is unavoidable, record its removal criterion in the requirement table.
- **Lock contracts, not Markdown pseudocode:** specify shared APIs, invariants, error semantics, and acceptance checks—not helper recipes.
- **End-to-end proof per criterion & gate printed metrics:** map each acceptance criterion to an end-to-end slice; every printed check metric must enforce a gate or be dropped.
- **Never invent approval gates:** enforce only stated constraints; report secondary risks without blocking work.
- **Match topology & session scope:** run exploratory UI trials directly with the Human; open a fresh Peer per independent task.
- **Signal outcomes and close lanes decisively:** escalate only results, blockers, or decisions needing Human action; explicitly `accept` or `close` prior lanes before pivoting.
