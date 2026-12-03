---
name: alliance-write-brief
description: Use when delegating a workstream or subtask, when its direction changes, or when a decision must go to the Human. Writes the contract and ownership brief and leaves implementation choices to the recipient.
---

# Brief a delegation

Delegate a coherent, independent subproblem. A small task you will do yourself needs no brief. Split by **domain and contract seam**, never by file fences or arbitrary steps; changes that only work together belong to one write owner. Use isolated git worktrees for concurrent writable Peers and let Lead resolve merge conflicts at integration instead of restricting files. An unknown boundary gets a bounded investigation first.

Write the brief in the room's artifacts directory and link it from the agent's `assignments/AGENT_ID.md`. Present requirements and competing options in first person without authority quotes or model names. On a retry or changed direction, say what changed; model limits, budget and the acceptance contract carry over unless the Human changed them.

    Outcome: the usable result, project or checkout, and what is out of scope
    Context: paths to read first
    Scope: domain and worktree owned by the recipient (no file fences; touch every layer the domain needs)
    Contract: what others depend on, with an input/output example where ambiguity would break integration
    Constraints (binding): Human-stated requirements, technologies, non-goals, and external contracts copied verbatim with source
    Choices (revisable): unspecified design defaults and rationale that the recipient may challenge or revise with evidence
    Acceptance: required evidence, who accepts (your agent ID)
    Open: unknowns and what would reopen the brief
    Models and budget: the choice and one reason
    Scratch: where large data goes and how long it is kept
    Hand back: alliance-work handback --phase review --reason TEXT

Separate **Constraints** from **Choices** strictly. Human-stated requirements, named technologies, and non-goals are binding: copy them verbatim into `Constraints` and never silently revise them—changing a Human constraint requires concrete counterevidence AND explicit Human sign-off. Lock only external/Human constraints and cross-owner contracts; leave unspecified internal algorithms and layout in `Choices` for the recipient. A write boundary does not limit reading or questioning. Keep private conversation out; keep the source of any authority granted.

Create the agent with native `create_agent`, notification on, and give it the brief's path, your agent ID and the unchanged outcome.

## Decision for the Human

Return only what the owners should not resolve: product scope, material cost, external effects, irreversible risk, or a challenged Human constraint. Put the decision first: what cannot proceed and why now; two or three options with what each changes, rules out, and any caveats/limits; your recommendation; what continues meanwhile. Use `alliance-work handback --phase blocked --reason TEXT` only when nothing else can proceed.
