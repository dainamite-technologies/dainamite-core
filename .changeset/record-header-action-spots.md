---
'@dainamite/cpq': minor
'@dainamite/billing': minor
---

Injection spots for buttons in the header action row of every record page (`<module>.<entity>.detail:header-actions`).

Open Mercato's `form-header:detail` spot renders below the header, so an injected button always got its own row. Now every CPQ and billing record page renders its header buttons through a new `DetailHeaderActions` component, which merges the page's own buttons with the widgets on the page's spot into one row. Order comes from `priority` in the injection table: higher renders further left, the page's built-in buttons use fixed priorities (500, 400, ...; Delete 100), a widget without a priority goes after them, and a "More actions" / "..." menu always stays last. Widgets get `context = { recordId, record, reload? }` and `data = record`.

New spots, CPQ: `cpq.quote.detail`, `cpq.order.detail`, `cpq.subscription.detail`, `cpq.asset.detail`, `cpq.offering.detail`, `cpq.specification.detail`, `cpq.price_rule.detail`, `cpq.pricing_table.detail`, `cpq.wizard_definition.detail` (each `:header-actions`). Billing: `billing.account.detail`, `billing.invoice.detail`, `billing.item.detail`, `billing.payment.detail`, `billing.payment_import.detail`, `billing.bill_run.detail`, `billing.statement.detail`, `billing.topup.detail`, `billing.transaction.detail` (each `:header-actions`). Spot ids and built-in priorities: `lib/detailHeaderActions.ts` in each package and the README's "Header action spots" table.

With nothing injected the pages render the same buttons in the same order as before. No migration.
