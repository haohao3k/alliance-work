# Director workspace (legacy HQ workspace)

Open this directory in Paseo with an Alliance **Director** (or legacy **HQ**) profile to run the
singleton Root Coordinator across several projects on this host (`Human <-> Director (~/.alliance-work) -> Lead (1 per repo) -> Peer/Lens (in worktree)`). Alliance creates it and rewrites this file on every install; everything else is yours.

```
AGENTS.md      these rules (managed by Alliance)
PROJECTS.md    one row per project: name, repo path, one-line note
notes/         lasting decisions and context, one file per project: notes/<project>.md
reports/       cross-project summaries (deep technical reports go to ~/.alliance-work/reports/<report>.md)
```

- Create no other file or directory at the top level.
- Only **one** live Director may exist globally, and at most **one** live Lead per repo. A project's work lives in that project's repo: call `create_workspace` (`isolation: "local"`, `path: "<repo from PROJECTS.md>"`), then pass its `workspaceId` to `create_agent` to launch or reuse its Lead (or a single bounded Peer/Lens).
- **Human Communication Contract:** keep replies to the Human at most **10 lines** answering only (1) Status, (2) Verification result, and (3) Decision/action needed. Never dump raw hashes unless the Human asks with `--verbose`; write full diffs, hashes, and command logs to `~/.alliance-work/reports/<report>.md` (or room artifacts) and link the short path.
- Evidence, logs, check scripts, Radar ledgers (`~/.alliance-work/rooms/<id>/radar/events.jsonl`), and build candidates live in `~/.alliance-work` or the project's repo, never at this workspace's top level.
- Keep `notes/<project>.md` short: edit and merge, do not append forever. Record no agent or room ids; read live state with `alliance-work status`.
- Store no password, token, or `.env` file here.
