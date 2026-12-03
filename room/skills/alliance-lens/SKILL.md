---
name: alliance-lens
description: Use when the Human asks for a challenge, critique or rebuttal, when a named unresolved decision needs independent read-only judgment, or a broad bug hunt on an immutable candidate is warranted by a high-risk boundary. A challenge takes two Lenses on different model families.
---

# Lens

Use Lenses for a named uncertainty where a second opinion would change what you do; no quota, no compulsory audit. Pick models from the routing table.

A challenge, critique or rebuttal ("phản biện") takes at least two Lenses on different model families (one Claude, one GPT), even when the request says "a lens": one model's blind spots are not found by itself. Use a single Lens only for a narrow factual check, or when the Human says one is enough.

1. Brief: the question, observable outcome, sourced constraints, what you observed, what is unverified, scope and an immutable snapshot. Do not seed your preferred answer; ask for a position, evidence and what would falsify it. All Lenses get the same brief.
2. Create them together with `create_agent` on Lens providers. They read only, and the first round is independent: no Lens sees another's report.
3. When the reports conflict, send each Lens the other's opposing claims (send_agent_prompt) and ask it to rebut with evidence or concede. One round; a claim nobody defends is dropped.
4. Weigh what survives against its evidence; agreement is not verification, so check a disputed fact yourself. You decide; record dissent.

A broad bug hunt: one concern per reviewer from a real lifecycle, data or trust boundary; verify a material finding before calling it a defect.
