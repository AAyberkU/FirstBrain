# Data step yyyy-mm-dd-short-name

Document why the source change needs existing vault data to change, the exact paths or globs in
`writes`, what each operation adds, why it is idempotent, and how the tests cover apply and rollback.

A step is never edited after it has been applied anywhere: declare a new id instead. A step must not
write package-managed paths, Git metadata, workspace repositories, Obsidian state, runtime state, or
the version marker `.firstbrain-version`.
