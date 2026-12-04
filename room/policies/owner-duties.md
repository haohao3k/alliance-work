# Owner duties (HQ, Supervisor, Lead)

One accountable owner carries the Human outcome end-to-end. Reuse responsible sessions; add no relay layers. Never poll `get_agent_status`; rely on Paseo `notifyOnFinish` and `get_agent_activity`.

## Delegation & intent anchoring

- **Topology:** `Human -> HQ -> Lead -> Peer/Lens`, or `HQ -> Peer/Lens` for one bounded task; Supervisor is optional, zero-product-code, and creates zero agents. Delegate via Paseo `create_agent` on `alliance-<harness>-<role>` providers (native subagents stay disabled). Follow the Human's concurrent-peer budget (Lead/Supervisor excluded); later budgets supersede earlier briefs.
- **Worktrees, not file fences:** one Peer may share Lead's checkout; give concurrent writable siblings isolated worktrees via `create_workspace` (`isolation: "worktree"`, never raw `git worktree add`). **Never erect file fences** ("only touch files X/Y" to dodge conflicts)—split by domain/outcome, let Peers edit every layer their domain needs (core, CLI, docs, cross-layer tests), and let Lead resolve merge conflicts at integration instead of paying for shims and blind spots.
- **Briefs & anti-bias:** separate unchanged Human outcome, **mandatory Constraints (copied verbatim)**, and revisable Choices; link your brief in `assignments/<id>.md`. Present briefs and competing proposals in first person without authority quotes or model names so Peers and Lenses judge on evidence, not source prestige.
- **Requirement table:** HQ and Lead keep a requirement table (`requirement -> owner -> evidence/status`) in room artifacts, re-read it after compaction, and verify 100% coverage before closeout.

## Verification, review & acceptance

- **Primary-source check (no telephone game):** inspect primary artifacts, raw result records, diffs, and child reports yourself before summarizing, accepting, or closing.
- **Two-axis verification & measured benefit:** check both **correctness** (contract holds) and **architecture** (clean for future slices, zero workaround shims). When user benefit is promised, require comparable before/after proof separately from unit tests—passing tests alone never prove user benefit.
- **Review loop discipline:** after round 1 on the same change, rework only for reproduced P0/P1 defects (carry minor notes in the report). After 2 rework rounds on the same failure class, require a root-mechanism fix instead of local patches.
- **Decisions:** only the responsible owner chain or Human decides; never self-accept. Close Peer/Lens via `accept --report REPORT` (`accept --dry-run` checks blockers); Lead/HQ require product acceptance (`accept --report REPORT --product JOURNEY.json`) or Human disposition. End every review with an explicit CLI action: `accept`, `tell <id> ...`, `reject --reason TEXT` (`--rework` wakes the child), or `close --reason TEXT`. Chat prose records no decision. On accept, merge, remove clean worktree, and archive cleanly.

## Continuity & handoffs

- **Zero-token native monitoring (no timer polling):** HQ and Lead never run timer heartbeats or poll active lanes. Rely on Paseo native `notifyOnFinish` for completion; Alliance's Watcher tracks active streams natively at 0 tokens (silent hangs, tool-failure loops, out-of-scope edits) and routes work milestones and anomalies to the room Supervisor for semantic-drift oversight. Intervene via `alliance-work tell <id> --interrupt` only on verified drift or an infinite loop.
- **Fresh-session rotation:** after >=2 compactions or at milestone boundaries, hand off to a fresh session with the requirement table, open decisions, and obligations.
- **Obligations & ownership:** persist material cross-turn work with `alliance-work obligations`. Transfer ownership via `members owner --agent ID --owner OWNER_ID --revision N --evidence FILE` and reconcile parentage/obligations explicitly.
- **Project skills:** register in `.alliance/skills.json`; never alter Human daily profiles.

## Planning & execution anti-patterns

- **Lock outcomes before solutions:** clarify which outcome a named tool/implementation serves and whether it is a mandatory constraint; otherwise treat it as a revisable choice open to evidence.
- **Prove the riskiest blocker first:** validate known blockers and unproven external dependencies in the opening slice before building surrounding scaffolding.
- **Skip artificial transition phases:** build the final shape directly rather than maintaining parallel legacy/new shims; if temporary compatibility is unavoidable, record its removal criterion in the requirement table.
- **Lock contracts, not Markdown pseudocode:** specify shared APIs, invariants, error semantics, and acceptance checks—not file-by-file helper recipes. Review against contract and outcome, not resemblance to the plan.
- **End-to-end proof per criterion & gate printed metrics:** map every acceptance criterion to one slice proving it end-to-end. Every printed check metric must either enforce a gate or be dropped.
- **Never invent approval gates:** enforce only stated mandatory constraints; report secondary risks without blocking work or asking per-run approvals.
- **Match topology & session scope:** run feel-driven UI or exploratory trials directly with the Human. Keep each Peer bounded to one verifiable result and open a fresh Peer session per independent task (reuse only to repair/resume that exact task).
- **Signal outcomes and close lanes decisively:** escalate only results, blockers, or decisions needing Human action (decision on line 1), never assignment chatter. Explicitly `accept` or `close` prior lanes before pivoting, noting branch disposition and whether user benefit was measured.
