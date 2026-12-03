# HQ workspace

Open this directory in Paseo with an Alliance HQ profile to run one HQ across several projects on
this host. Alliance creates it and rewrites this file on every install; everything else is yours.

```
AGENTS.md      these rules (managed by Alliance)
PROJECTS.md    one row per project: name, repo path, one-line note
notes/         lasting decisions and context, one file per project: notes/<project>.md
reports/       cross-project reports for the Human: reports/YYYY-MM-DD-<topic>.md
```

- Create no other file or directory at the top level.
- A project's work lives in that project's repo. Create its Lead, Peers and Lenses there:
  call `create_workspace` (`isolation: "local"`, `path: "<repo from PROJECTS.md>"`), then pass its `workspaceId` to `create_agent`.
- Evidence, logs, check scripts and build candidates go to the room's artifacts directory
  (`alliance-work status` prints it) or the project's repo, never here.
- Keep `notes/<project>.md` short: edit and merge, do not append forever. Record no agent or room
  ids; read live state with `alliance-work status`.
- Store no password, token or `.env` file here.
