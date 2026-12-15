---
"@dainamite/cpq": minor
---

Walix iteration 2 (spec `2026-12-15-walix-iteration-2-feedback`, C1 to C4).

- **Internal quotes.** `POST /api/cpq/quotes` accepts `internal: true` for a quote an order-entry flow creates in the background. The flag is stored (`cpq_quote_configurations.is_internal`, migration `Migration20261215100000_cpq_quote_internal`), mirrored into `SalesQuote.metadata.cpqInternal`, returned as `internal` and fixed after create; a clone is a standard quote. `GET /api/cpq/quotes` and `cpq.list_quotes` leave internal quotes out unless `includeInternal=true`. Order, subscription, asset and change-log reads return `sourceQuoteInternal`, and the pages hide the Source Quote link for it.
- **Subscription list customer.** List rows of `GET /api/cpq/inventory/subscriptions` (and `/expiring`) carry `customerName` and `customerKind`; the Subscriptions table has a Customer column linking to the person or company.
- **Change history.** Device details are grouped by asset: the device name once, then one `{attribute}: {value}` (or `{attribute}: {from} → {to}`) line per attribute.
- **Card spot.** New injection spot `cpq.subscription.detail:cards` (`CPQ_SUBSCRIPTION_DETAIL_CARDS_SPOT` from `@dainamite/cpq/header-actions`), rendered after the subscription detail cards with context `{ recordId, record, reload }`.

**Consumer action.** Run the migration. An app that uses internal quotes revokes `sales.quotes.view` from its operators: the core Sales quotes list cannot filter them out. App overrides of the i18n keys `...changeLog.fulfillmentInitialValue` / `...fulfillmentValue` move to `...fulfillmentAttributeValue` / `...fulfillmentAttributeChange`.
