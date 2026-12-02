---
'@dainamite/cpq': minor
---

Translated catalog rule errors, a lock for the bundle completeness rule, and no more native browser dialogs in the CPQ backoffice (XD-187, XD-223).

- Additive API change: every catalog rule refusal (`V-REL-1..5`, `V-OFF-2..8`, `V-SPEC-5`, `RELATIONSHIP_EXISTS`, `SPEC_NOT_FOUND`) now carries structured `params` (names of the offerings, slot group, slot and specifications, counts) next to the unchanged English `error`; the V-OFF-3..5 `details` entries carry their own `params`. `V-OFF-7` now answers with `code: 'V-OFF-7'` and `params` like the other rules. `V-SPEC-5` names the offerings, own slots and bundles that block a `specType` change (at most 10 per kind) next to the counts. Existing clients that read `error` see no change except the longer V-SPEC-5 message.
- The specification, offering, relationship, bundle slot and component screens show these errors in the operator's language (en, pl, de, es) with the rule code in front, falling back to the server text for anything unknown.
- V-OFF-8 checks are serialized per bundle specification: component delete / switch-off, slot create / update / switch-off, offering delete and bundle activation take a Postgres transaction-scoped advisory lock on the bundle specification before they check, so two concurrent removals of a required group's last two components can no longer both pass.
- The bundle slot edit form has an Active toggle (switching a slot off was only possible through the API); a refused switch-off shows the translated V-OFF-8 message.
- Behaviour: every confirmation in the CPQ backoffice (specification, offering, pricing table and subscription pages) uses the framework confirm dialog (Escape cancels, Cmd/Ctrl+Enter confirms) instead of `window.confirm`; refused deletes on the specification and offering pages now show their error instead of failing silently.
