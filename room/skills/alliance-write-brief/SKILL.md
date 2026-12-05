---
name: alliance-write-brief
description: Use when delegating a workstream or subtask, when its direction changes, or when a decision must go to the Human. Writes an Objective/Behavior Scope brief (never file fences) and leaves implementation choices to the recipient.
---

# Brief a delegation

Delegate a coherent, independent subproblem. A small task you will do yourself needs no brief. Split by **Objective / Behavior Scope** (domain and contract seam)—**NEVER by File Path Scope** or arbitrary steps; changes that only work together belong to one write owner. An unknown boundary gets a bounded investigation first.

## Hard Anti-Pattern: Anti-File-Fence Dispatch Contract

- **FORBIDDEN:** Leads and Directors MUST NEVER list `"Files you own / Files you must not touch"` (or any path-locking / File Path Scope rule) when dispatching Peers.
- **Explicit Warning:** Path-locking / file-fencing spawns **Accommodation Layer Shims** (temporary wrappers, compatibility aliases, or shadow state) and creates **blind spots** (unfixed adjacent tests, stale docs/CLI, cross-layer breakage).
- **Root cure:** Give concurrent writable Peers isolated git worktrees (`create_workspace` with `isolation: "worktree"`) and let **Lead** own resolving merge conflicts at integration.

## Standardized Lead Brief Template (Objective / Behavior Scope)

Write the brief in the room's artifacts directory and link it from the agent's `assignments/AGENT_ID.md`. Present requirements and competing options in first person without authority quotes or model names. On a retry or changed direction, say what changed; model limits, budget and the acceptance contract carry over unless the Human changed them.

Scope MUST be **Objective / Behavior Scope**—NEVER File Path Scope. Lead dispatches ONLY these 4 core sections (plus optional operational fields below):

1. **Bounded Outcome:** the usable result, objective/behavior scope, target project or checkout, and explicit non-goals (never file path lists).
2. **Invariants:**
   - **Constraints (binding):** Human-stated requirements, named technologies, non-goals, and external/cross-owner contracts copied verbatim with source (include input/output examples where ambiguity would break integration).
   - **Choices (revisable):** unspecified internal design defaults and rationale that the recipient may challenge or revise with evidence.
3. **Test Oracle (Frozen Gate):** exact falsifiable acceptance commands/criteria, required evidence, and acceptance owner (`your agent ID`).
4. **Isolated Worktree:** the Peer's isolated git worktree (`create_workspace` with `isolation: "worktree"` for concurrent writers). Peer has full freedom to edit every layer required—core, CLI, docs, cross-layer tests; **Lead owns resolving merge conflicts at integration**.

Operational metadata (as needed, never file restrictions): `Context` (paths to read first), `Open` (unknowns that reopen the brief), `Models and budget` (choice + one reason), `Scratch` (where large data goes and how long it is kept), and `Hand back` (`alliance-work handback --phase review --reason TEXT`).

Separate **Constraints (binding)** from **Choices (revisable)** strictly. Human-stated requirements, named technologies, and non-goals are binding: copy them verbatim into `Invariants` (`Constraints (binding)`) and never silently revise them—changing a Human constraint requires concrete counterevidence AND explicit Human sign-off. Lock only external/Human constraints and cross-owner contracts; leave unspecified internal algorithms and layout in `Choices (revisable)` for the recipient. A write boundary does not limit reading or questioning. Keep private conversation out; keep the source of any authority granted.

Create the agent with native `create_agent`, notification on, and give it the brief's path, your agent ID and the unchanged outcome.

## Decision for the Human

Return only what the owners should not resolve: product scope, material cost, external effects, irreversible risk, or a challenged Human constraint. Put the decision first: what cannot proceed and why now; two or three options with what each changes, rules out, and any caveats/limits; your recommendation; what continues meanwhile. Use `alliance-work handback --phase blocked --reason TEXT` only when nothing else can proceed.
