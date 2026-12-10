---
'@dainamite/cpq': patch
---

Fix parallel order activations failing with 500 `Internal error`. Subscription and asset codes (`SUB-YYYY-NNNNN`, `AST-YYYY-NNNNN`) were "count + 1", so two activations of one organization running at the same time picked the same code and the second one failed on the unique code constraint. The code allocation now takes a transaction-scoped advisory lock per organization, so concurrent activations get consecutive codes. No API or schema change, no migration.
