---
'@dainamite/cpq': minor
'@dainamite/cpq-billing-connector': patch
---

Change the amend effective date at activation (spec `.ai/specs/2026-12-10-cpq-dated-fulfillment-operations.md`, Phase 4 follow-up, UC-C5).

`@dainamite/cpq`:

- `POST /api/cpq/orders/{orderId}/activate` accepts an optional `effectiveDate` (`YYYY-MM-DD` or `null`) for amend orders. It replaces the order's `arcEffectiveDate` for this activation and is stored on the order in the activation transaction; `null` clears it (the amendment takes effect on the activation day); omitted keeps the order's date, as before. A date that went stale between quote and activation no longer needs a cancelled order and a new quote.
- The override is checked like the quote's date: 422 `cpq.arc.effective_date_out_of_range` with the same `reason` values (`before_processing_date`, `after_today`, `before_subscription_start`); a refusal activates nothing and keeps the order's date. It becomes the amendment change log's `effectiveAt`, the `cpq.subscription.amended` event's `effectiveDate`, and the `effectiveDate` of the mutation guard payload.
- A non-null `effectiveDate` on an order that is not an amendment answers 400 (validation) before guards run.
- The activation dialog of an amend order has an "Effective date" field, prefilled with the order's date (empty = the activation day) and sent only when changed; a date that has passed is pointed out.

`@dainamite/cpq-billing-connector`:

- The Billing tab hint "can be activated from" uses the same day as the activation guard: a dated amendment is compared on its effective date (the hint shows when that date is before billing starts, with its own message, `cpq_billing_connector.orderSetup.earliestEffectiveDate`), cancels and undated amendments still on today. `GET /api/cpq_billing_connector/order-setups/{orderId}` adds `effectiveDate` (amend orders with a date, otherwise null).
- The guard's refusal of a dated amendment now says the date can be changed on the quote or when activating.
