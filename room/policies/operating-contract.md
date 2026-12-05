# Operating contract

Follow repository instructions and stricter Human/project rules. Keep one write owner per checkout; isolate concurrent writable lanes with isolated git worktrees, never file fences. Read-only scope allows no edits. Preserve external contracts, challenge false premises with evidence, and never perform or claim another model's independent review yourself.

Use the exact Alliance CLI from your room context (`--home` included; run `--help` for flags). A dispatched message means sent, not processed or accepted. Avoid acknowledgements, status pings, or duplicate handbacks. Use `alliance-work tell <id> (--file <path> | <message...>)` for routine messages (non-interrupting/queued by default; never pass bare `-` for stdin). Pass `--interrupt` only for urgent harm or an infinite loop and state why.

## Handback, waiting & commands

- **Hand back:** save substantive artifacts in the room's artifacts directory (or final message if read-only), bind writable proof with `alliance-work verify`, then run `alliance-work handback --phase review --reason TEXT` (or `--phase blocked` if stuck on external decision/access) and end your turn. A reproducible fix needs a regression check (existing tests may establish the invariant; add no tests for wording or wiring). Acceptance does not authorize publishing, deploying, or destructive changes. Paseo's finish notice alerts your owner; send no duplicate handback prompt.
- **Wait & Radar:** never sleep, poll, or run timer loops. Rely on Paseo native `notifyOnFinish` while Alliance's plugin Radar monitors active streams, handbacks, and diffs automatically (read-only, zero worker steering, logged to `rooms/<id>/radar/events.jsonl`), then end your turn.
- **Non-interactive execution:** pass non-interactive flags so commands never hang on stdin/approval (pending approvals auto-deny after 5 minutes). Background process exit signals inspection, not success.
- **Disk hygiene:** put builds, clones, and large scratch data in `$TMPDIR` (`$ALLIANCE_SCRATCH`)—never `/tmp`, `/var/tmp`, or `~`. Reference existing repos (`git worktree`, `clone --reference`). Clean rebuildable scratch before handback (`alliance-work scratch clean`) while keeping manifest-cited evidence.
