---
'@dainamite/cpq': minor
---

Activate an order with an installation date (spec `.ai/specs/2026-12-10-cpq-dated-fulfillment-operations.md`, Phase 2, UC-C1).

`POST /api/cpq/orders/{orderId}/activate` takes an optional body `{ activationDate?, activateSubscription? }`. `activationDate` (`YYYY-MM-DD`, default today UTC) replaces "today" everywhere the activation stamps a date: the order's `activatedAt`, the `cpq.subscription.activated` event's `activationDate` (so billing starts on the installation day), the new assets' `purchaseDate` and, with `activateSubscription`, the subscription's `activatedAt`. It may not be before the order date, and a day after today needs `allowFutureProcessingDates` in the CPQ settings; both refusals are 422 `cpq.order.activation_date_out_of_range` with `params { activationDate, orderDate, today, reason }`. `activateSubscription: true` (new sales only, ignored for amend / renew / cancel orders) also moves the new subscription and its items from pending to active in the same step. Mutation guards get `activationDate` in their payload when one is sent. An empty body, or no body, activates as before.

The whole activation (subscription, items, assets, ARC changes, status moves) now runs in one database transaction: a refusal half-way activates nothing. Lifecycle events are still emitted after the commit.

The order page's Activate button opens a dialog with the activation date (default today) and, for new sales, "Activate the subscription now". No migration.
