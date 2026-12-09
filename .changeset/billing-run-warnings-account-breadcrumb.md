---
'@dainamite/billing': patch
---

Bill Run detail: the outcome warnings read as text (usage with no matching item, item currency differs from the account, draft total below zero, catch-up limit reached) instead of raw JSON, and items in warnings and in the skipped-items table show their description instead of their id. `GET /api/billing/run-outcomes` adds `item_names` (item description by id, for the items the warnings name). The billing account detail breadcrumb ends with the account's name.
