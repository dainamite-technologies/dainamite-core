---
name: billing-prepaid
description: "Prepaid balance billing in `@dainamite/billing` (SPEC-002, XD-304): `billing_mode = prepaid`, the balance cache and append-only transaction ledger, real-time usage consume, top-ups through payment gateways and their VAT receipts, top-up lifecycle (captured / failed / expired / cancelled), prepaid period close and consumption statements, tax point (topup vs consumption), manual balance adjustments, credit limit and credit status (both modes), low-balance threshold, balance reconciliation. Load when a task touches `billing_account_balances`, `billing_account_transactions`, `billing_topups`, `billing_statements`, or any `prepaid*` / `topup*` / `balance*` / `credit*` file."
---

# Billing: Prepaid Balance

Read the parent [`billing`](../SKILL.md) skill first (invariants 9 and 10).
`BL` = `packages/billing/src/modules/billing`.

## Purpose

In the default close document (`prepaidCloseDocument = statement`) a prepaid
account never gets a payable invoice. Money comes in as top-ups (with a
receipt). Usage is debited in real time, recurring and one-time charges are
debited at each bill date, and each period closes with a non-fiscal
**statement**.

Opt-in **invoice at close** (`prepaidCloseDocument = invoice`, spec
2026-12-10 UC-B1, needs VAT at consumption): each bill date gets ONE fiscal
invoice settled from the wallet instead of the statement, and top-ups get no
receipt.

Opt-in **funded prepaid** (`prepaidFundingMode = reserve`, spec 2026-12-10
UC-B2 to UC-B4): the wallet reserves the next close's debit, and each account
has a funding state (`not_started`, `funded`, `grace`, `lapsed`) that billing
reports with events. Billing never suspends a line (D6): a consumer maps the
events to status actions.

## Canonical files

| Concern | File |
|---|---|
| Entities | `BL/data/entities.ts`: `BillingAccountBalance`, `BillingAccountTransaction`, `BillingTopup`, `BillingStatement` |
| Ledger primitives (atomic `UPDATE ... RETURNING` + paired insert) | `BL/lib/balanceLedger.ts`, events `BL/lib/balanceEvents.ts`, status `BL/lib/balanceStatus.ts` |
| Real-time usage consume | `BL/lib/prepaidConsume.ts`, called from `BL/commands/usage.ts` (`billing.usage.create`; `billing.usage.bulk_create` calls the same consume per prepaid record, in input order, on a fresh EntityManager fork each) |
| Period close and statements | `BL/lib/prepaidPeriodClose.ts` (called by the Bill Run engine) |
| Invoice at close (UC-B1) | `BL/lib/prepaidPeriodClose.ts` (`closePrepaidPeriodWithInvoice`: draft + one wallet debit), `BL/lib/closeInvoices.ts` (post after the chunk commit), `BL/lib/walletSettlement.ts` (bill date as issue date, `wallet` allocation), used by `BL/lib/bulkPostDrafts.ts` and `billing.invoices.post` |
| Tax point | `BL/lib/prepaidTaxPoint.ts`, per-org config `BL/lib/prepaidConfig.ts` |
| Top-ups | `BL/lib/topupCapture.ts`, `BL/lib/topupReceipt.ts`, `BL/lib/topupTransition.ts`, `BL/commands/topups.ts` |
| Credit line (both modes, report only) | `BL/lib/creditStatus.ts` |
| Manual adjustment | `BL/commands/transactions.ts` (`billing.transactions.adjust`) |
| Statements on demand | `BL/commands/statements.ts` (`billing.statements.generate`) |
| Routes | `BL/api/accounts/[id]/balance/route.ts`, `BL/api/accounts/[id]/credit-status/route.ts`, `BL/api/accounts/[id]/topups/route.ts`, `BL/api/topups/route.ts`, `BL/api/transactions/route.ts`, `BL/api/transactions/adjust/route.ts`, `BL/api/statements/route.ts`, `BL/api/statements/generate/route.ts`, `BL/api/usage/route.ts` (returns the balance for prepaid accounts), `BL/api/usage/bulk/route.ts` (per-record balance fields, no tier breakdown) |
| Subscribers | `BL/subscribers/prepaid-topup-captured.ts`, `prepaid-topup-failed.ts`, `prepaid-topup-expired.ts`, `prepaid-topup-cancelled.ts` |
| Worker (scheduled daily at 03:30 UTC, one scheduler row per tenant, xd-249) | `BL/workers/reconcile-prepaid-balances.ts` |
| UI | `BL/backend/billing/topups/`, `BL/backend/billing/statements/`, `BL/backend/billing/transactions/` (list + `[id]` each), `BL/components/PrepaidPanel.tsx`, `BL/components/TransactionDescription.tsx` |
| Wallet card reads per role (parent invariant 18) | `BL/lib/prepaidStatus.ts` (`loadPrepaidStatus`: balance and credit read independently; `loadCredit = null` without `billing.credit.view`, so credit-status is never called), `PrepaidPanel.tsx` (Top up needs `billing.topup.create`, Adjust `billing.balance.adjust`), `ReservationPanel.tsx` (hidden without `billing.funding.view`) |
| AI tools | `BL/ai-tools/payments-ledger-pack.ts` (`billing.list_transactions`, `billing.list_statements`, `billing.get_statement`) |
| Funded prepaid: reservation (UC-B2) | `BL/lib/reservation.ts` (`refreshReservation`, increase / release / preview, `readFunding`; `allowShortfall` for `onShortfall: 'grace'`, whose grace is `graceOnShortIncrease` / `endGraceOfReleasedIncrease` in `BL/lib/fundingState.ts`), `BL/lib/reservationStore.ts` (row lock order, settle at close), `forecastPrepaidRequirement` in `BL/lib/prepaidPeriodClose.ts`, `BL/components/ReservationPanel.tsx` |
| Funded prepaid: funding state and reactivation (UC-B3, UC-B4) | `BL/lib/fundingState.ts` (activation, renewal at close, payment hooks, `reactivateOnPayment`, `quoteReactivation`, funding check, `readFundingState`), `BL/lib/accountWindows.ts` (unfunded windows), `BL/commands/fundingCheck.ts`, routes `BL/api/accounts/[id]/funding/route.ts`, `BL/api/funding-check/route.ts`, AI tools `BL/ai-tools/funding-pack.ts` |
| Grace on the account page (spec 2026-12-15 iteration 3): grace days in force (`accountGraceDays`, `/summary` `prepaid.grace`, null in `off` mode), `graceDaysLeft` (UTC day or the latest decision day; negative = ended, waiting for the funding check), `expectedGraceUntil` (same inputs as `decideActivation`), header tag (only in `reserve` mode: the stored state outlives a switch to `off`) | `BL/lib/accountSummary.ts`, `readFundingState` in `BL/lib/fundingState.ts`, `BL/lib/accountFundingLabel.ts`, `BL/components/account/useAccountSummary.ts` (one `/summary` read per page), `ReservationPanel.tsx`. After a balance change `PrepaidPanel` calls `onChanged`; do not bump the page's `refreshKey` for it, that remounts the tab |
| Modify Period (spec 2026-12-28): moves the running grace and / or the renewal grace days; a passed day needs `confirmLapse` and lapses at once; not a funding decision, so `lastDecisionDate` stays; event `billing.account.funding_grace_changed` | `BL/lib/modifyGrace.ts`, `BL/lib/graceDates.ts`, `BL/commands/modifyGrace.ts`, `BL/api/accounts/[id]/funding/modify-grace/route.ts`, `BL/components/ModifyPeriodDialog.tsx` |
| Display settings for every signed-in user (period end, future dates) | `BL/api/display-settings/route.ts`, `BL/components/useBillingDisplaySettings.ts` (`useServicePeriodEnd`: use it for every period end on a screen) |
| Funding on the accounts list (spec 2026-12-15 B1): `fundingState` / `hasShortfall` / `needsAttention` filters, `funding_state`, `grace_until`, `unfunded_from`, `shortfall` row fields (also read by the connector's subscription card) | `BL/lib/accountIssues.ts`, parent skill invariant 17 |

## Invariants

- **Ledger.** `BillingAccountTransaction` is the source of truth and is append-only. `BillingAccountBalance` is the O(1) cache. `balance == SUM(amount) == latest.balance_after` must always hold. Every ledger function runs inside `em.transactional(...)`. Events are returned and fired after commit.
- **Concurrency.** The single-statement `UPDATE ... RETURNING` on the balance row serializes debits, so N concurrent uploads give N distinct `balance_after` values with no lost update.
- **Usage is never rejected.** A missing price or an empty balance still records the usage, and the response reports the status so the client can throttle.
- **Top-up capture is idempotent:** `source_ref = topup-{paymentId}`. In one transaction it credits the balance, appends the transaction, creates the paid receipt (`document_type = receipt`, series `receipt`) and moves the top-up to `captured`. With `prepaidCloseDocument = invoice` it writes **no receipt** (BD7: the close invoice is the only fiscal document; the payment and the ledger row are the record).
- **Period close** for each due bill date D (same catch-up cap and real / test / dry modes as postpaid): charge recurring items per `charge_timing` / `prorate` using `computeRecurringLines`, charge `one_time` items on the first overlapping bill date, then build the statement for `[D - cycle, D - 1]`. Usage is summarised, never re-rated. The first period is clamped to the earliest `bill_start_date`.
- **Guards:** item `billed_to_date`, deterministic charge `source_ref`, unique statement `(bill_account_id, period_start, period_end)`.
- **Invoice at close (UC-B1, opt-in).** Effective only as `prepaidCloseDocument = invoice` AND `prepaidTaxPoint = consumption` (`closeDocumentOf`; the settings command refuses the other pair with 422 `billing.settings.error.close_document_needs_consumption`). Per bill date the close writes one **draft** (`settled_from_wallet`, lines = the descriptors it charges, VAT category snapshot included) and ONE ledger row `type = invoice`, `invoice_id` = the draft, `source_ref = close-invoice-{billDate}`, amount `-min(gross, max(balance, 0))`: the wallet never goes negative in this mode. No statement, no per-line debits. The close takes the account lock and the balance row even in funding mode `off`. After the chunk commits, `postCloseInvoices` posts the drafts with `postDraftsInBulk` (A1): issue date = bill date, one number claim per issue date, the debit becomes a `wallet` allocation (counts as paid), so the invoice ends `paid` or `partially_paid`. A rerun of the bill date returns the existing invoice and debit; a rerun charging something not on it fails the account.
- **A8 in invoice mode.** A prepaid account can then hold a `partially_paid` close invoice. The wallet payment (`billing.wallet_payments.record`) settles it first (oldest due first), then funds the wallet. The CSV matcher keeps C-D3 (a payment that resolves to a prepaid account is `unmatched`). A `wallet` allocation cannot be removed (409 `billing.allocation.wallet_settlement`).
- **Funded prepaid (`reserve`, UC-B2 to UC-B4).** Every wallet writer takes `withAccountLock`, then the balance row (`lockBalanceRow`), then reads the reservation. `reserved = min(requirement, max(balance, 0))`; debits clamp it in the same statement (usage is never rejected); credits refresh it; the close settles it. Funding decisions return their events and the caller emits them **after the commit**, once per transition (`last_transition_key`).
- **Lifecycle.** A real close decides activation (installation grace from the first item's start) and the renewal (next period reserved; short = renewal grace, `graceUntil = graceEndDate(bill date, grace days)`: the start day is the first grace day, 0 and 1 end alike). The funding check (last step of the scheduled Bill Run, API, CLI) lapses accounts past `graceUntil`. A **payment** (wallet payment, gateway top-up capture, convert-to-top-up: one hook set, never run twice; the wallet payment passes `funding: false` to `captureTopup`) applies a due lapse first, restores an account in grace whose shortfall it cleared, and **reactivates a lapsed account** when balance minus open invoice amounts covers one full period (plus the unfunded days that are charged: all of them with `unfundedDaysPolicy = charge`, only the grace days with `waive`). Manual adjustments are not payments.
- **Reactivation re-anchors** the cycle on the payment day: `billCycleDay` = that day, `nextBillDate` = +1 cycle (29 to 31 clamp), `lastBillDate` = payment day - 1, so the next close bills exactly one period, no alignment stub. The unfunded window `[unfundedFrom, payment day - 1]` is split by `splitUnfundedWindow` (with `waive`: grace days charged, lapsed days waived) and stored in `billing_account_no_charge_windows`: `unfunded_waived` days are excluded for every recurring item, `unfunded_charged` days get their own line ("Unfunded days, charged"). Both act on days not billed yet only (A3). The close and the forecast read the windows in `reserve` mode only.
- **A funding or reservation change clears the accounts list cache.** The list filters on funding state and shortfall, and `buildFilters` does not re-run on a cache hit. `runFundingCheck` clears `billing.account` after a chunk that judged an account (option `cache`; the command, the scheduled Bill Run and the CLI pass their container), the wallet payment always, `captureTopup` and `billing.transactions.adjust` in `reserve` mode. A new path that moves a funding state or a reservation must clear it too (`invalidateBillingListCache`).
- **Attribute by `metadata.bill_date`, never `created_at`** (`sumLedgerBefore`; lessons, "Billing").
- **Tax point.** `topup` (default): VAT is on the receipt, so debits are taken as entered. `consumption`: each debit is the line gross at the item's rate and basis. Period close and real-time consume share `prepaidTaxPoint.ts`, so they cannot drift.
- **Credit limit is reported, never enforced.** Consumers decide what to do.
- **`billing_mode` cannot change after create.**
- **`payment_gateways` is optional.** Without it, top-ups cannot start a gateway session.

## Traps

- Do not compute a historical balance from the cache row. Sum the ledger by bill date.
- The Top up button also needs `billing.settings.view`: the gateway capability comes from the settings route (`useOptionalBillingSettings`), so a role with `billing.topup.create` alone sees no button (known limit, spec 2026-12-15 "UI test follow-up").
- The reconciliation worker only logs drift, never fixes it. It checks every balance in scope (no row cap since perf spec 2026-12-08, Phase 8): a keyset scan on `id` in pages of 1,000, each page read on a fresh fork and each account reconciled on its own fork, so memory stays flat at 100k balances. It runs daily per tenant (one tenant-scoped scheduler row, `BL/lib/billingSchedules.ts`) once the rows are registered (`mercato billing schedule` for existing tenants; setup and the `directory.*.created` subscribers for new ones); unit tests stay the real guard.
- `prepaidConfig.ts`, `balanceEvents.ts`, `commands/statements.ts`, the single `billing.usage.create` in `commands/usage.ts` (only its list-cache clearing is tested, `usageListCache.test.ts`; `billing.usage.bulk_create` has `usageBulk.test.ts`) and the four `prepaid-topup-*` subscribers (only their cache wiring, `prepaidTopupListCache.test.ts`) have no unit tests (`topupTransition.ts` is covered through `topupCapture.test.ts`). There is no Playwright coverage for top-ups or statements (only `TC-BILL-011` for period close).

## Tests to run

```bash
yarn test packages/billing/src/modules/billing/__tests__/lib/balanceLedger.test.ts
yarn test packages/billing/src/modules/billing/__tests__/lib/prepaidConsume.test.ts
yarn test packages/billing/src/modules/billing/__tests__/lib/prepaidPeriodClose.test.ts
yarn test packages/billing/src/modules/billing/__tests__/lib/prepaidInvoiceAtClose.test.ts
yarn test packages/billing/src/modules/billing/__tests__/lib/closeInvoiceSettlement.test.ts
yarn test packages/billing/src/modules/billing/__tests__/lib/invoiceAtCloseSettings.test.ts
yarn test packages/billing/src/modules/billing/__tests__/lib/reservation.test.ts
yarn test packages/billing/src/modules/billing/__tests__/lib/fundingState.test.ts
yarn test packages/billing/src/modules/billing/__tests__/lib/fundingReactivation.test.ts
yarn test packages/billing/src/modules/billing/__tests__/lib/accountIssues.test.ts
yarn test packages/billing/src/modules/billing/__tests__/lib/prepaidTaxPoint.test.ts
yarn test packages/billing/src/modules/billing/__tests__/lib/topupCapture.test.ts
yarn test packages/billing/src/modules/billing/__tests__/lib/topupReceipt.test.ts
yarn test packages/billing/src/modules/billing/__tests__/lib/creditStatus.test.ts
yarn test packages/billing/src/modules/billing/__tests__/lib/prepaidStatus.test.ts
yarn test packages/billing/src/modules/billing/__tests__/commands/topups.test.ts
yarn test packages/billing/src/modules/billing/__tests__/commands/transactions.test.ts
yarn test packages/billing/src/modules/billing/__tests__/commands/usageBulk.test.ts
yarn test packages/billing/src/modules/billing/__tests__/workers/reconcilePrepaidBalances.test.ts
```

Mock EM helper: `BL/__tests__/helpers/prepaidMockEm.ts`. Integration: `TC-BILL-011`.

## Related docs

- [`.ai/specs/SPEC-002-2026-06-17-prepaid-billing.md`](../../../specs/SPEC-002-2026-06-17-prepaid-billing.md)
- [`.ai/specs/2026-12-10-billing-prepaid-funding-lifecycle.md`](../../../specs/2026-12-10-billing-prepaid-funding-lifecycle.md) (funded prepaid: reservation, invoice at close, funding state, reactivation)
- [`.ai/specs/2026-11-15-billing-operator-feedback.md`](../../../specs/2026-11-15-billing-operator-feedback.md) (Spec F: F4 / F4b period close, F5 tax point)
- [`packages/billing/MIGRATION.md`](../../../../packages/billing/MIGRATION.md) "SPEC-002" section (its claim that `payment_gateways` is required is out of date)
