# Impact analysis: stale code comments
base: bafe00d2727ad53c5a938affd1aa89ac181144f3
scope: 4 comment edits (billing lib + route, billing lib, demo_puffin acl) + billing patch changeset

## Must change
- None beyond the diff. Every changed TS line is a comment (checked: no non-comment +/- lines in the diff).

## Must test
- None: no executable change. Lint on changed lines.

## Risks
- None. The changeset bumps @dainamite/billing patch with no behaviour change.
