---
'@dainamite/billing': minor
---

VAT category on items, invoice lines and VAT summaries (spec `.ai/specs/2026-12-10-billing-prepaid-funding-lifecycle.md`, Phase 2, UC-B11). Opt-in; a category never changes an amount, and items without one bill exactly as before.

New setting `taxCategories` (`[{ code, labels: { en, es, de, pl } }]`, default `[]`, max 20, code `[a-z][a-z0-9_]{0,31}`), edited in the billing settings page. `PUT /api/billing/settings` replaces the list; removing a code still set on an item answers 409 `billing.settings.error.tax_category_in_use`. Billing items get an optional `taxCategory` (create, update, bulk create, the item form, `billing.list_items`); a code not in the list answers 422 `billing.item.tax_category_unknown`. A price change copies it to the new item.

Invoice lines snapshot `tax_category_code` and `tax_category_label` (label in the account's invoice language, then English, then the code): Bill Run lines (recurring, one-time, usage), operator lines (`add-line` / `edit-line` accept `taxCategory`) and memo lines copied from the corrected invoice. The VAT summary groups by (rate, category) in the PDF (label next to the rate, and on the line), on the invoice page (new VAT summary table), in `GET /api/billing/invoices/{id}` (new `vat_summary[]`, also returned by `billing.get_invoice` as `vatSummary`) and in the prepaid statement `vat_summary`. Category rows carry the additive keys `category` / `categoryLabel`; rows without a category keep their shape and order. New migration `Migration20261210010000_billing_vat_category` (additive).
