---
name: billing-payments
description: "Payments in `@dainamite/billing`: manual payments, bank CSV import (queued job: worker, progress job, import status, operator retry, purge of failed files after 30 days) with duplicate guard and invoice-number auto-matching, assign / unassign to an account, allocate / unallocate to invoices and debit memos, ignore / restore, convert to top-up, account credit and its auto-apply, gateway capture to paid, invoice statuses partially_paid / paid / credited. Load when a task touches `billing_payments`, `billing_allocations`, `billing_payment_imports`, `/api/billing/payments/*`, `/api/billing/payment-imports*`, or the per-account lock."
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
| CSV parsing and import pipeline | `BL/lib/paymentCsv.ts`, `BL/lib/paymentImport.ts` (`createPaymentImport`, `processPaymentImport`, queue `PAYMENT_IMPORT_QUEUE = 'billing-payment-imports'`), `BL/lib/iban.ts` |
| Import worker (concurrency 1) | `BL/workers/process-payment-import.ts` (runs `billing.payments.import_process` through the command bus) |
| Failed import file purge (daily tenant schedule row, concurrency 1) | `BL/workers/purge-payment-import-files.ts` (`purgeFailedImportFiles` in `BL/lib/paymentImport.ts`; row in `BL/lib/billingSchedules.ts`) |
| Optional framework progress job (`progressService` resolved by name, no deep import; null when `progress` is absent) | `BL/lib/progressJob.ts`, job type `billing.payments.import` |
| Optional payment gateway | `BL/lib/paymentGateway.ts` (null when `payment_gateways` is not installed) |
| Commands | `BL/commands/payments.ts`: `billing.payments.{import,import_retry,import_process,create,assign,unassign,allocate,unallocate,ignore,restore,convert_to_topup}` |
| Routes | `BL/api/payments/route.ts`, `BL/api/payments/[id]/route.ts`, `BL/api/payments/{import,assign,unassign,allocate,unallocate,ignore,restore,convert-to-topup}/route.ts`, `BL/api/payment-imports/route.ts`, `BL/api/payment-imports/[id]/route.ts`, `BL/api/payment-imports/[id]/retry/route.ts` |
| Subscribers | `BL/subscribers/payment-captured-to-paid.ts`, `invoice-apply-credit.ts`, `debit-memo-apply-credit.ts` |
| UI | `BL/backend/billing/payments/` (list, `[id]`, `imports/[id]`), `BL/components/PaymentsTable.tsx` (pinned by `billAccountId`, `importId`, or `customerId` + `customerKind`), `AllocatePaymentDialog.tsx`, `ManualPaymentDialog.tsx`, `PaymentUploadDialog.tsx`, `AccountPaymentsSection.tsx` |
| Sample data CLI | `yarn mercato billing payments-sample` (`BL/cli.ts`, `BL/lib/seeds/paymentsSample.ts`), built from real posted invoices |
| AI tools | `BL/ai-tools/payments-ledger-pack.ts` (`billing.list_payments`, `billing.get_payment`, `billing.get_payment_import`), `BL/ai-tools/mutation-pack.ts` (`billing.record_payment`, `billing.import_payments`, `billing.retry_payment_import`) |

## Invariants

- **Recompute, never increment.** `paid_total`, `credited_total`, `outstanding = gross - paid - credited` and the status (`posted`, `partially_paid`, `paid`, `credited`) are recomputed from the sum of active allocations.
- **Sources never go negative.** A payment's `unallocated_amount` and a credit memo's `outstanding` are decremented with a guarded UPDATE.
- **Hold the account lock.** Every allocation function takes the transactional EM of `withAccountLock`. Posting a document takes the same lock.
- **Cents internally.** Documents are 2 dp, and the allocation math runs in integer cents.
- **Account credit** is spent oldest due date first (`applyAccountCredit`), on post (`invoice-apply-credit`, `debit-memo-apply-credit`) and after imports. It is safe to re-run because it only spends what is left.
- **Reversals are explicit inverse commands** (allocate and unallocate, assign and unassign, ignore and restore). Billing does not use the framework undo log here.
- **Matching is strict.** Only exact, full, case-insensitive invoice numbers from the reference count. A false positive is worse than a miss.
- **Import is a queued job** (perf spec 2026-12-08, Phase 3b). `POST /api/billing/payments/import` (feature `billing.payment.import`) runs `billing.payments.import`: parses the file (a fatal file error is 400; row errors are reported, never fatal), stores the batch `queued` with the file text in `source_content`, opens a `ProgressJob` when `progressService` is in DI, enqueues on `billing-payment-imports`, and answers **202** `{ ok, importId, progressJobId, fileName, rowCount, status: 'queued' }`. If the progress job cannot be opened or the enqueue fails (`queueImportProcessing`), the batch and the job end `failed` (file kept, so it can be retried; a batch left `queued` with no job could never be) and the call answers 503 `billing.payment_import.queue_unavailable`. `enqueue: false` (command input only, not part of the route body) stores the batch without queueing; the caller then runs `billing.payments.import_process` itself (demo seed `src/modules/demo_acme/seeds/billing.ts`).
- **Processing** (`billing.payments.import_process` `{ importId }`, `processPaymentImport`): claims the batch (`queued | processing | failed` to `processing`), so a queue retry resumes it; rows this import already stored are resumed, not counted as duplicates. One duplicate-guard query and one batched number lookup per file, set-based multi-row INSERT with `ON CONFLICT` on the `source_ref` unique index (no per-row queries), then settles each account inside `withAccountLock` on a fresh fork, then writes counts, sets `completed` and clears `source_content`. Events after commit: `billing.payment.created` per payment, the allocation events, `billing.payment_import.completed` (client broadcast); then the progress job completes. A failure marks the batch `failed` with `error_message` (file kept), fails the job and rethrows for the queue retry.
- **Import reads** (`GET /api/billing/payment-imports[/{id}]`) return `status` (`queued`, `processing`, `completed`, `failed`), `error_message`, `progress_job_id` and the counts (final only when `completed`), never `source_content`. The detail adds `file_stored` (whether `source_content` is still kept) and answers 404 for an id that is not a uuid (Postgres would 500 on the cast); the list answers 400 for an invalid query.
- **Retry** (perf spec Phase 13): `POST /api/billing/payment-imports/{id}/retry` (feature `billing.payment.import`, no body) runs `billing.payments.import_retry`: `requeueFailedImport` moves a `failed` batch with its file back to `queued` in one guarded UPDATE (else 404, 409 `billing.payment_import.not_failed` or `billing.payment_import.file_purged`), then the same progress-job-and-enqueue helper as the upload (`queueImportProcessing`, 503 on a dead queue). Processing resumes the batch. UI: "Retry import" on the import page; AI tool `billing.retry_payment_import`.
- **File retention**: a daily tenant schedule (`purge-import-files`, queue `billing-purge-payment-import-files`, `workers/purge-payment-import-files.ts`) runs `purgeFailedImportFiles`: clears `source_content` (payer names and bank accounts) of batches failed for more than `FAILED_IMPORT_FILE_RETENTION_DAYS` (30) days, and of deleted batches. After that a retry answers 409 `file_purged`.
- **Gateway capture is the single path to "paid"** from a gateway: it becomes a `BillingPayment` (`source = gateway`) allocated through the service, never a status flip.

## Traps

- Never update `paid_total` or `status` by hand in a new code path. Call the allocation service.
- `convert_to_topup` crosses into prepaid. Read [`prepaid`](../prepaid/SKILL.md) before changing it.
- An import does nothing without a queue worker: `mercato queue worker --all` (dev, `AUTO_SPAWN_WORKERS`) or `yarn mercato queue worker billing-payment-imports`. A batch stuck in `queued` usually means no worker.
- The upload answer has no counts. UI, tests and tools read the import by id: the upload dialog links to `/backend/billing/payments/imports/{id}`, that page and the payments list reload on `billing.payment_import.completed` (the import page also on the progress job's lifecycle events), `TC-BILL-009` polls `GET /api/billing/payment-imports/{id}`, and the agent calls `billing.get_payment_import`.
- `allocationEvents.ts` (only mocked) and `paymentGateway.ts` have no unit tests.
- A retry needs the stored file: after `purgeFailedImportFiles` (30 days after failing, or a deleted batch) the operator must upload the CSV again; rows the failed batch already stored then count as duplicates (the duplicate guard), so nothing is booked twice. Register the purge row for existing tenants with `yarn mercato billing schedule`.
- The payments list (`BL/api/payments/route.ts`, hand-written SQL) sorts by `received_at DESC, created_at DESC`, backed by `billing_payments_received_idx` (`Migration20261208000000_billing_performance`). A new sort or filter needs its own index at 100k-account volume.

## Tests to run

```bash
yarn test packages/billing/src/modules/billing/__tests__/lib/allocation.test.ts
yarn test packages/billing/src/modules/billing/__tests__/lib/paymentCsv.test.ts
yarn test packages/billing/src/modules/billing/__tests__/lib/paymentImport.test.ts
yarn test packages/billing/src/modules/billing/__tests__/lib/paymentsSample.test.ts
yarn test packages/billing/src/modules/billing/__tests__/lib/iban.test.ts
yarn test packages/billing/src/modules/billing/__tests__/commands/payments.test.ts
yarn test packages/billing/src/modules/billing/__tests__/commands/paymentImportCommands.test.ts
yarn test packages/billing/src/modules/billing/__tests__/workers/processPaymentImport.test.ts
yarn test packages/billing/src/modules/billing/__tests__/workers/purgePaymentImportFiles.test.ts
yarn test packages/billing/src/modules/billing/__tests__/api/queuedCommandRoutes.test.ts
yarn test packages/billing/src/modules/billing/__tests__/api/paymentImportDetailRoute.test.ts
yarn test packages/billing/src/modules/billing/__tests__/lib/progressJob.test.ts
```

Integration: `TC-BILL-009` (queued import polled to `completed`, auto-matching, allocation, credit; needs a queue worker) and
`TC-BILL-010` (memos as allocation sources).

## Related docs

- [`.ai/specs/2026-11-14-billing-payments.md`](../../../specs/2026-11-14-billing-payments.md) (Spec C)
- [`.ai/specs/2026-11-14-billing-credit-debit-memos.md`](../../../specs/2026-11-14-billing-credit-debit-memos.md) (Spec D, credit memo as a source)
- [`.ai/specs/2026-12-08-billing-performance-100k.md`](../../../specs/2026-12-08-billing-performance-100k.md) (Phase 3b, queued import)
- [`manuals/billing-ui-testing.md`](../../../../manuals/billing-ui-testing.md)
- [`packages/billing/MIGRATION.md`](../../../../packages/billing/MIGRATION.md) "Spec C" and "Performance at 100k accounts" (2.0.0, the breaking 202 import) sections
