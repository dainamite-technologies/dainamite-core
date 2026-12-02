---
'@dainamite/cpq': patch
---

Deleting a subscription (or a subscription item) in the CPQ inventory now ends its billing. After the soft delete CPQ emits `cpq.subscription.terminated`, effective today: whole subscription for a subscription delete, item-level for an item delete. The billing connector ends the Billing Items as for a terminate (`bill_end_date` = yesterday; items already ending earlier stay as they are). Before, a delete emitted nothing and billing kept invoicing the deleted subscription.
