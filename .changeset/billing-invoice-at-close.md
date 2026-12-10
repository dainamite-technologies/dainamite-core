---
'@dainamite/billing': minor
---

Invoice at prepaid close, settled from the wallet (spec `.ai/specs/2026-12-10-billing-prepaid-funding-lifecycle.md`, Phase 4, UC-B1).

New setting `prepaidCloseDocument` (`statement` by default, or `invoice`). `invoice` needs `prepaidTaxPoint = consumption`: the settings update answers 422 `billing.settings.error.close_document_needs_consumption` for any other pair. With `statement` nothing changes on any path.

With `invoice`, each prepaid close writes one draft invoice per account and bill date from exactly the lines it charges (service periods, proration, phases, VAT rate and VAT category snapshot), and one wallet debit (new ledger type `invoice`, `invoice_id` set, `source_ref = close-invoice-{billDate}`) of `min(gross, max(balance, 0))`, so the wallet never goes negative in this mode; no statement and no per-line debits. The debit clamps and settles the open reservation (funding mode `reserve`), which now records the invoice. After the Bill Run chunk commits, the drafts are posted through the existing bulk post: dated at the bill date, numbered per issue date, and settled from the wallet by a `wallet` allocation (`paid`, or `partially_paid` with the rest open). A later wallet payment settles that rest first. A rerun of the same bill date returns the existing invoice and debit. Top-ups write no fiscal receipt in this mode. A `wallet` allocation cannot be removed (409 `billing.allocation.wallet_settlement`); a leftover close draft posted on its own (`billing.invoices.post` or the run's post drafts) gets the same date and settlement.

New migration `Migration20261210030000_billing_invoice_at_close` (additive): `billing_settings.prepaid_close_document`, `billing_account_transactions.invoice_id`, `billing_invoices.settled_from_wallet`.
