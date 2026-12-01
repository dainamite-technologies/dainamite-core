# Lessons: Billing and connector (`@dainamite/billing`, `@dainamite/cpq-billing-connector`)

Format and rules: [README.md](README.md). Newest first.

- **A Bill Run's `running` row is never visible outside the run: the whole run is one transaction.** (2026-12-01, `feat/billing-scheduled-runs`)
  `runBillRun` inserts the `BillingRun` row inside `withTenantLock`'s transaction and commits only after the last account, so other sessions (runs list, reaper) never see `running`, and a crash rolls the row back instead of leaving a zombie. The lock-checked reaper is a backstop only. A test or UI that waits for a visible "running" state waits forever; check for a held tenant lock instead (`tryWithTenantLock`). For the same reason an "already ran?" check done before the lock lets a duplicate job wait for the in-flight run and then bill again: do it under the lock (`RunBillRunParams.precheck`).

- **Status-period credits work out which days `prorate=false` never charged from the item's current grid and `prorate` flag.** (2026-11-27, billing review F1)
  Changing `prorate`, or the account cycle day, after an item was billed can make a later pause credit or re-charge the wrong days. Billing refuses a billing-period change once the item is invoiced (`billing.item.billing_period_change_billed`), but not a `prorate` change. Do the same for `prorate`, or keep a per-day charged ledger, before relying on late pauses on such items.
- **`billing.items.bulk_create` validates the whole batch with one Zod parse: one bad entry fails every item of the event.** (2026-11-27, connector C3)
  Billing caps phases at 12 per item and the monthly line period at 24 (annual at 5); CPQ allows more (merged multi-charge schedules, up to 120-month periods). The connector refuses such a charge before the bulk write (`mapCharge` in `lib/chargeMapper.ts`) instead of trimming it, so the subscription's other items still bill.

- **Prepaid statements bucket the ledger by `created_at`, but period-close charges are stamped at run time.** (2026-11-18, #138)
  A catch-up or future-dated run creates charges long after (or before) their bill date. Attribute charges by `metadata.bill_date`, never by `created_at`, when computing a balance at a bill date (`sumLedgerBefore` in `prepaidPeriodClose.ts`).
