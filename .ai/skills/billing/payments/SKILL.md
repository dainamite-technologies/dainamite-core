---
name: billing-payments
description: "Payments in `@dainamite/billing`: manual payments, bank CSV import with duplicate guard and invoice-number auto-matching, assign / unassign to an account, allocate / unallocate to invoices and debit memos, ignore / restore, convert to top-up, account credit and its auto-apply, gateway capture to paid, invoice statuses partially_paid / paid / credited. Load when a task touches `billing_payments`, `billing_allocations`, `billing_payment_imports`, `/api/billing/payments/*`, `/api/billing/payment-imports*`, or the per-account lock."
---

# Billing: Payments and Allocation

Read the parent [`billing`](../SKILL.md) skill first (invariants 5 and 8).
`BL` = `packages/billing/src/modules/billing`.

## Purpose

Record money received, match it to receivables, and keep invoice totals and
statuses right. Unallocated money is **account credit** and is spent
automatically on open receivables.

## Canonical files

| Concern | File |
|---|---|
| Entities | `BL/data/entities.ts`: `BillingPayment`, `BillingAllocation`, `BillingPaymentImport` |
| Allocation service (source: payment or credit memo; receivable: invoice or debit memo) | `BL/lib/allocation.ts`, events in `BL/lib/allocationEvents.ts` |
| Per-account advisory lock | `BL/lib/accountLock.ts` (`withAccountLock`) |
| Auto-matcher (invoice numbers in the reference) | `BL/lib/paymentMatcher.ts` |
| CSV parsing and import pipeline | `BL/lib/paymentCsv.ts`, `BL/lib/paymentImport.ts`, `BL/lib/iban.ts` |
| Optional payment gateway | `BL/lib/paymentGateway.ts` (null when `payment_gateways` is not installed) |
| Commands | `BL/commands/payments.ts`: `billing.payments.{import,create,assign,unassign,allocate,unallocate,ignore,restore,convert_to_topup}` |
| Routes | `BL/api/payments/route.ts`, `BL/api/payments/[id]/route.ts`, `BL/api/payments/{import,assign,unassign,allocate,unallocate,ignore,restore,convert-to-topup}/route.ts`, `BL/api/payment-imports/route.ts`, `BL/api/payment-imports/[id]/route.ts` |
| Subscribers | `BL/subscribers/payment-captured-to-paid.ts`, `invoice-apply-credit.ts`, `debit-memo-apply-credit.ts` |
| UI | `BL/backend/billing/payments/` (list, `[id]`, `imports/[id]`), `BL/components/PaymentsTable.tsx`, `AllocatePaymentDialog.tsx`, `ManualPaymentDialog.tsx`, `PaymentUploadDialog.tsx`, `AccountPaymentsSection.tsx` |
| Sample data CLI | `yarn mercato billing payments-sample` (`BL/cli.ts`, `BL/lib/seeds/paymentsSample.ts`), built from real posted invoices |
| AI tools | `BL/ai-tools/payments-ledger-pack.ts` (`billing.list_payments`, `billing.get_payment`), `BL/ai-tools/mutation-pack.ts` (`billing.record_payment`) |

## Invariants

- **Recompute, never increment.** `paid_total`, `credited_total`, `outstanding = gross - paid - credited` and the status (`posted`, `partially_paid`, `paid`, `credited`) are recomputed from the sum of active allocations.
- **Sources never go negative.** A payment's `unallocated_amount` and a credit memo's `outstanding` are decremented with a guarded UPDATE.
- **Hold the account lock.** Every allocation function takes the transactional EM of `withAccountLock`. Posting a document takes the same lock.
- **Cents internally.** Documents are 2 dp, and the allocation math runs in integer cents.
- **Account credit** is spent oldest due date first (`applyAccountCredit`), on post (`invoice-apply-credit`, `debit-memo-apply-credit`) and after imports. It is safe to re-run because it only spends what is left.
- **Reversals are explicit inverse commands** (allocate and unallocate, assign and unassign, ignore and restore). Billing does not use the framework undo log here.
- **Matching is strict.** Only exact, full, case-insensitive invoice numbers from the reference count. A false positive is worse than a miss.
- **Import** parses (row errors are reported, never fatal), runs one duplicate-guard query and one batched number lookup per file, then allocates per account under the lock. No per-row queries.
- **Gateway capture is the single path to "paid"** from a gateway: it becomes a `BillingPayment` (`source = gateway`) allocated through the service, never a status flip.

## Traps

- Never update `paid_total` or `status` by hand in a new code path. Call the allocation service.
- `convert_to_topup` crosses into prepaid. Read [`prepaid`](../prepaid/SKILL.md) before changing it.
- `allocationEvents.ts` and `paymentGateway.ts` have no unit tests.

## Tests to run

```bash
yarn test packages/billing/src/modules/billing/__tests__/lib/allocation.test.ts
yarn test packages/billing/src/modules/billing/__tests__/lib/paymentCsv.test.ts
yarn test packages/billing/src/modules/billing/__tests__/lib/paymentImport.test.ts
yarn test packages/billing/src/modules/billing/__tests__/lib/paymentsSample.test.ts
yarn test packages/billing/src/modules/billing/__tests__/lib/iban.test.ts
yarn test packages/billing/src/modules/billing/__tests__/commands/payments.test.ts
```

Integration: `TC-BILL-009` (import, auto-matching, allocation, credit) and
`TC-BILL-010` (memos as allocation sources).

## Related docs

- [`.ai/specs/2026-11-14-billing-payments.md`](../../../specs/2026-11-14-billing-payments.md) (Spec C)
- [`.ai/specs/2026-11-14-billing-credit-debit-memos.md`](../../../specs/2026-11-14-billing-credit-debit-memos.md) (Spec D, credit memo as a source)
- [`manuals/billing-ui-testing.md`](../../../../manuals/billing-ui-testing.md)
- [`packages/billing/MIGRATION.md`](../../../../packages/billing/MIGRATION.md) "Spec C" section
