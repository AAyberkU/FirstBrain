# Migration X.Y.Z to A.B.C

Document the exact managed paths changed, why each change is required, preconditions, external
backup contents, apply behavior, verification gates, rollback behavior, and fixture coverage.

Also document how an active Fast (DEV overlay) ledger is absorbed (`devOverlay`), which reviewed
`data-steps/` ids the edge runs (`dataSteps`), and how each is a no-op when a Fast overlay already
applied it.

No migration may overwrite portable user data or an installed managed file whose current hash does
not match the prior installed manifest or the record of an intact overlay ledger bound to it.
