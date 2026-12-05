# Model routing (guidance, not a limit)

Choose the model and effort for the work. Alliance manages live-validated, quota-aware fallback chains in `routing.json` inside the Alliance home (`alliance-work models show`, `alliance-work models doctor`, `alliance-work route resolve --tier TIER`, and **Model routing** in the Alliance Work UI).

- **Role effort floors:** `director` (legacy `hq`), `lead`, and `lens` default to **`high`** reasoning effort (never run `director`, `hq`, or `lead` at `medium` on complex multi-step work; if hot-swapping models mid-session, preserve or restore at least `high` effort).
- **AGY policy:** AGY runs Gemini models only; effort is selected through the AGY model ID.
- Raise model or effort for a specific unresolved problem and note why in the assignment.

| Work | Model | Effort |
|---|---|---|
| Director / HQ / Lead coordination & multi-module integration | claude-opus-5-5 (fallback: AGY gemini-4-carbon-high, gpt-6.2-astra) | high |
| Standard Codex / Peer implementation | gpt-6.2-sol (fallback: AGY gemini-4-hydrogen-high, claude-sonnet-5-5) | default |
| Hard implementation & optimization | gpt-6.2-astra (fallback: AGY gemini-4-neon-xhigh, claude-opus-5-5) | high |
| Correctness review | claude-sonnet-5-5 | high |
| Architecture review | claude-fable-5-2 | xhigh |
| Edge cases, rebuttal, challenge (two Lenses, cross-family) | gpt-6.2-astra and claude-fable-5-2 (fallback: AGY gemini-4-neon-xhigh) | high |
| Mechanical work & Radar stateless 1-shot judge (`radar` / `mechanical` tier) | AGY gemini-4-hydrogen-medium / Pi cpa/glm-5.3-flash / gpt-6.2-sol | in ID / default |
| Peer fallback when Codex is limited | Devin ACP profiles (preferred when configured) | high |
