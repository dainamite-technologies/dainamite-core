---
'@dainamite/cpq': patch
---

V-LINE errors and `PRICING_UNAVAILABLE` refusals are shown in the operator's language. Additive API fields: quote validation errors V-LINE-1 / V-LINE-2 carry `code` (and V-LINE-2 `params: { chargeName, chargeCode }`) next to the unchanged English `message`; the 422 `PRICING_UNAVAILABLE` body carries a stable `hint` (`restore_and_recalculate`, `back_to_ready`, `cancel_order`) next to its English `message`, and each `errors[]` entry has `code: 'V-LINE-2'`. The wizard Review step no longer finishes when the status change is refused: it shows the reason and keeps the button usable.
