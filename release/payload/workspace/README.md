# Workspaces

This directory contains real source repositories. Each direct child keeps its own `.git` history,
project instructions, build tools, dependencies, and remotes.

Example:

```text
workspace/
  Puzzle/
    .git/
    AGENTS.md
    <source files>
```

The directory location does not determine Git ownership. A direct child with a `.git` file or
directory is independent and must have its exact `/workspace/<project>/` entry in the root
`.gitignore` ownership block; every checkpoint adds entries for new repositories and drops entries
whose directory was deleted. A direct child without `.git` belongs to Brain root Git and can be
included by an explicitly requested manual checkpoint. Brain notes about a project belong under
`projects/` unless they are intentionally part of the project itself.

Before working on a repository, Kilo must read its `AGENTS.md` when present and run repository
commands with that repository as the working directory. Brain automation must never write generated
memory, compiled knowledge, or other generated project content under `workspace/`. Automatic
checkpoint never stages workspace paths.
