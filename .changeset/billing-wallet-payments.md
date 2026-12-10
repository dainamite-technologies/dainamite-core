---
'@dainamite/billing': minor
---

Idempotent wallet payments (spec `.ai/specs/2026-12-10-billing-prepaid-funding-lifecycle.md`, Phase 1, UC-B5).

New `POST /api/billing/wallet-payments` (command `billing.wallet_payments.record`, AI tool `billing.record_wallet_payment`, feature `billing.payment.manage`): records a cash, bank transfer or digital payment on a prepaid account in one step, under the account lock and in one transaction. The payment settles the account's open invoices oldest first and the rest is credited to the wallet as a captured top-up (same ledger transaction and receipt as `convert-to-topup`). It is idempotent on (method, externalReference): the same reference with the same amount, currency, date and account returns the original payment with `replayed: true` and writes nothing; different data answers 409 `billing.payment.reference_conflict`.

`POST /api/billing/payments` (and the AI tool `billing.record_payment`) accepts the same optional `method` + `externalReference` pair with the same idempotency; without them nothing changes. Payments get a `method` column. New setting `allowFutureProcessingDates` (default off): without it a wallet payment dated after today answers 422 `billing.processing_date.future_not_allowed`. New migration `Migration20261210000000_billing_wallet_payments` (additive).
