# Lessons: Billing and connector (`@dainamite/billing`, `@dainamite/cpq-billing-connector`)

Format and rules: [README.md](README.md). Newest first.

- **A connector retry runs minutes after its event, so a newer CPQ event of the same subscription can overtake it.** (2026-12-02, `fix/connector-retry-queue`)
  The inline handlers are written for in-order delivery, and each newer event acts on what billing holds at that moment: a cancel that runs while the activation waits for a retry finds no items (no-op), so the late activation would bill an ended subscription; a resume that runs before a failed pause finds no period, so the late pause would stay open for good; `superseded` (emitted after `merged`) would end the source's items before a delayed merge re-links them, stopping the merged subscription's billing. Retrying the older event alone is not enough: give each retry a stale check against CPQ's current state (status, newest change-log order, current or scheduled item status) and make dependent events wait (`SubscriptionNotInBillingError`, `MergeNotInBillingError`). See `CN/lib/connectorRetry.ts`, `CN/lib/arcRetry.ts`.

- **Two billing commands in a row are not atomic: a retry must find what the failed run already wrote.** (2026-12-02, `fix/connector-retry-queue`)
  The activation creates the account (`billing.accounts.create`) and records it on the order setup (`markApplied`) in two transactions. `source_ref` dedupes items but accounts have no stable key, so in "new account" mode a failure between the two made the re-run create a second account. Fix pattern: carry the time the first run started in the retry job and reuse a matching row created since then (`reuseCreatedSince` in `resolveBillingAccount`).

- **A Bill Run's `running` row is never visible outside the run: the whole run is one transaction.** (2026-12-01, `feat/billing-scheduled-runs`)
  `runBillRun` inserts the `BillingRun` row inside `withTenantLock`'s transaction and commits only after the last account, so other sessions (runs list, reaper) never see `running`, and a crash rolls the row back instead of leaving a zombie. The lock-checked reaper is a backstop only. A test or UI that waits for a visible "running" state waits forever; check for a held tenant lock instead (`tryWithTenantLock`). For the same reason an "already ran?" check done before the lock lets a duplicate job wait for the in-flight run and then bill again: do it under the lock (`RunBillRunParams.precheck`).

- **Status-period credits work out which days `prorate=false` never charged from the item's current grid and `prorate` flag.** (2026-11-27, billing review F1)
  Changing `prorate`, or the account cycle day, after an item was billed can make a later pause credit or re-charge the wrong days. Billing refuses a billing-period change once the item is invoiced (`billing.item.billing_period_change_billed`), but not a `prorate` change. Do the same for `prorate`, or keep a per-day charged ledger, before relying on late pauses on such items.
- **`billing.items.bulk_create` validates the whole batch with one Zod parse: one bad entry fails every item of the event.** (2026-11-27, connector C3)
  Billing caps phases at 12 per item and the monthly line period at 24 (annual at 5); CPQ allows more (merged multi-charge schedules, up to 120-month periods). The connector refuses such a charge before the bulk write (`mapCharge` in `lib/chargeMapper.ts`) instead of trimming it, so the subscription's other items still bill.

- **Prepaid statements bucket the ledger by `created_at`, but period-close charges are stamped at run time.** (2026-11-18, #138)
  A catch-up or future-dated run creates charges long after (or before) their bill date. Attribute charges by `metadata.bill_date`, never by `created_at`, when computing a balance at a bill date (`sumLedgerBefore` in `prepaidPeriodClose.ts`).
