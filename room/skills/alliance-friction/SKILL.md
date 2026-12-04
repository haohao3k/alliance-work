---
name: alliance-friction
description: Use when you are the Supervisor woken by an anomaly or conducting a post-sprint workflow audit, or when HQ reviews an escalation. Verifies breaches and silent blind spots from primary records, recommends or prepares safe workflow fixes, and prunes unnecessary ceremony.
---

# Friction

Friction is cost the work did not need: a breach of rules, silent workaround blind spots, or work stuck/looping without progress. Find it in primary records (assignments, commits, diffs, native history, verification reports), never in an agent's summary of itself. Never poll active lanes; act on concrete anomalies or explicit post-sprint audit requests (including green sprints).

| Signal | Primary-record check |
|---|---|
| Delegation / collision | Unchanged outcome, binding Human constraints preserved verbatim, one write owner per checkout (isolated git worktrees may legitimately edit overlapping files), acceptance owner and evidence named, peer count within Human budget. |
| File-fence blind spots | Brief restricted files instead of domain, causing shims/wrappers, skipped cross-layer tests, outdated CLI/docs, or unfixed adjacent bugs despite isolated worktrees. |
| Handback / acceptance | Claim names candidate SHA, environment, time, and limits; owner inspected primary artifacts (no telephone game); proof matches contract (no mock-only pass); user benefit measured separately when promised. |
| Rework / thrash loop | Same finding/error >=2-3 times; retry with no changed condition or hypothesis; local phrasing/regex whack-a-mole instead of root-mechanism fix; threshold, scope, model, or budget lowered to manufacture progress. |
| Stall / compaction | Work open with nobody running, or owner compacted >=2 times and drifting from its requirement table: first rule out a legitimate wait, quota reset, or running job, then name who owes the next action or recommend a fresh-session reseat. |

Classes: `LOOP` same action or error with nothing new; `STALL`; `QUEUE` waiting on one agent or the Human; `REWORK` accepted work reopened or rejected twice alike; `COLLISION` two writers in the same checkout or one task briefed twice; `SHIM_FENCE` workaround/shim or missed layer caused by file-fencing; `CONTRADICTION` two instructions that cannot both hold; `GAP` requirement nobody owns; `PROXY` checks green while the outcome is missing; `AUTHORITY_LEAK` deciding outside a grant or bypassing the responsible owner; `GHOST_CAPABILITY` brief asks for an unavailable tool or permission; `RESULT_OPACITY` report unusable without the transcript; `CEREMONY` turns that changed no outcome; `LAW` evidence contradicts an engineering law.

Close each candidate as verified, dismissed (why), or unverified risk (the one check that settles it), after ruling out a legitimate wait or innocent reading. If nothing actionable is found, end quietly without messaging anyone.

## Correct and record

Wait for natural turn boundaries; interrupt a running agent mid-turn **only** for active harm or an infinite loop (state why). Send the violator one concise `alliance-work tell <id> ...` naming the rule, primary evidence, and smallest fix (and notify a Peer's Lead). Prefer the earliest structural layer (code guard/check, then brief, last a prompt rule). Escalate repeats, ignored corrections, or degraded compacted owners to HQ with evidence.

Record each verified durable lesson once (merging duplicates) in `<repo>/.alliance/lessons.md`, and cross-repo provider/safety traps in the Alliance home's global `lessons.md`:

    ## YYYY-MM-DD title
    what happened: …
    cause: …
    fix: …
    check/rule that prevents it: …
    evidence: /abs/path
    repeats: N        (omit at first; 2 on the second occurrence)

## Retrospective pruning (keep / simplify / remove)

After a sprint or major task (including green runs with zero anomalies), audit the orchestration system from primary records:

1. **Reconstruct the joined timeline:** read cross-role logs, assignments, diffs, and verify reports across HQ, Lead, Peers, and Lenses; mark unobservable steps as `not observed`.
2. **Judge mechanisms by outcome vs cost:** for each workflow mechanism used (briefs, drift checks, reviews, obligations, gates, handbacks, skills), check whether it prevented a defect or changed a decision and assign one verdict: **`keep`**, **`simplify`**, or **`remove`**. Prefer removing an unnecessary step over adding a new rule.
3. **Prepare safe, reversible workflow PRs:** for verified prompt/skill/tooling improvements (never product business logic), prepare a clean patch in an isolated branch/worktree with the exact verification signal for the next comparable run, and submit it to the Human or HQ for review before merging or reloading. If the signal persists, revert.
