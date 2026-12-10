---
'@dainamite/cpq': minor
'@dainamite/cpq-billing-connector': minor
---

Amend with an effective date, and the performer on every change log (spec `.ai/specs/2026-12-10-cpq-dated-fulfillment-operations.md`, Phase 4, UC-C5).

`@dainamite/cpq`:

- An amend quote can carry an effective date: `effectiveDate` (`YYYY-MM-DD`) on `POST /api/cpq/quotes/from-subscription` (type `amend` only; another type answers 400), and the new `POST /api/cpq/quotes/{quoteId}/amend-meta` `{ effectiveDate: 'YYYY-MM-DD' | null }` (feature `cpq.arc.amend.manage`) to set or clear it on an editable amend quote. The date is copied to the order at conversion and returned as `arcEffectiveDate` on the quote and the order.
- Bounds (CD2, CD3): not before today (no backdating; at activation, not before the activation date when that is later), not before the start date of a target subscription, and a day after today needs `allowFutureProcessingDates` in the CPQ settings. Refusals are 422 `cpq.arc.effective_date_out_of_range` with `params { effectiveDate, reason, processingDate?, today, subscriptionId?, subscriptionCode?, subscriptionStartDate? }`, `reason` `before_processing_date`, `after_today` or `before_subscription_start`. The date is checked when it is set and again when the order is activated; a refusal activates nothing.
- At activation the chosen date becomes the amendment change log's `effectiveAt` (midnight UTC of that day) and the `cpq.subscription.amended` event's `effectiveDate`, so billing switches on that day. The subscription items are still replaced at activation. Without a date nothing changes: the amendment takes effect when the order is activated.
- Every change log the activation writes (created, amend, renew, cancel, merge, device details) records the authenticated user in `performedByUserId` and the new `performedAt` (when it was performed). The change-log API adds `performedByName` and `performedByEmail`, and the subscription's Change History shows who did it and, for a later effective date, "Effective {date}".
- The activate route tells mutation guards the amend effective date: payload `{ action: 'activate', orderId, activationDate?, effectiveDate? }`.
- UI: the ARC drawer has an "Effective date" step for amend quotes; the quote banner and the activation dialog show when the amendment takes effect.
- Migration `Migration20261210110000_cpq_arc_effective_date` (additive): `arc_effective_date` (date, null) on `cpq_quote_configurations` and `cpq_order_configurations`, `performed_at` (timestamptz, null) on `cpq_subscription_change_logs`.

`@dainamite/cpq-billing-connector`:

- The `activation-before-billing-start` guard compares the amend `effectiveDate` from the guard payload instead of today (CA2): a dated amendment is refused only when its effective date is before billing of a target subscription starts, and is allowed when the date is on or after it even if the order is activated earlier. Cancel orders and undated amendments are still checked against today. A refusal for a dated amendment carries `effectiveDate` in the body and says to choose a later effective date (new i18n key `cpq_billing_connector.errors.effectiveDateBeforeBillingStart`).
