# Billing — Payments: Register, CSV Upload, Auto-Matching, Allocation and Credit (Spec C)

**Status**: Implemented
**Last synced with code**: 2026-12-09, main f2607504 (billing 2.0.0)

**Date**: 2026-11-14
**Owner**: Mac
**Target**: `@dainamite/billing`
**Umbrella**: [`2026-11-14-billing-improvements-requirements.md`](2026-11-14-billing-improvements-requirements.md) (WS-4, decisions D5, D6, D9, D12, D15)
**Depends on**: [Spec B](2026-11-14-billing-invoice-documents.md) (`due_date`, `outstanding_amount` maintained at post, `partially_paid` status, invoice number on the PDF as the payment title)

> **Amended by [Spec 0](2026-11-14-billing-standalone-invoice-ledger.md):** allocations update billing-owned `billing_invoices` (`paid_total`, `outstanding`, `status`). No `sales_invoices` writes anywhere.

---

## TLDR

A billing-owned **payment register**, fully detached from core `SalesPayment`:

1. **`BillingPayment`** is one money-in event (a bank line, manual entry or gateway capture), with a match status.
2. **`BillingPaymentAllocation`** links payment → invoice with an amount. Allocations drive the invoice's `paid_total_amount`, `outstanding_amount` and `posted → partially_paid → paid` status.
3. **CSV upload** on a new **Payments** page (demo-grade, fixed columns). Each row becomes a payment. The **auto-matcher** sets `allocated / partially_allocated / matched (account only) / unmatched`.
4. **Credit**: any unallocated amount on a payment matched to an account is **account credit**, auto-applied to the oldest open invoice (on match and on invoice post).
5. **Manual actions**: assign to account, allocate, un-allocate, ignore, **convert to top-up** (prepaid accounts).
6. The demo seed generates **`payments-sample.csv`** against the seeded posted invoices, covering every match outcome.

---

## Design Decisions

| # | Decision |
|---|---|
| C-D1 | **Auto-matching uses the invoice number in the payment description only.** No payer-IBAN learning, no customer numbers (later improvement). Payments without a recognisable invoice number are `unmatched`. The operator can assign them manually. |
| C-D2 | No FX. Currency mismatch → `unmatched` (`currency_mismatch`). |
| C-D3 | A payment that resolves to a **prepaid** account is `unmatched` (`prepaid_account`). The payment detail offers a manual **"Convert to top-up"** action. It creates a captured `BillingTopup` through the existing idempotent `captureTopup` path (balance credit + transaction + VAT receipt), and the payment becomes `converted_to_topup`. Prepaid logic itself is unchanged (D8). |
| C-D4 | Each upload is recorded as a `BillingPaymentImport` batch (file, uploader, counts per outcome, row errors). After upload, a summary screen is shown, and payments can be filtered by batch. *(Amended 2026-12-08 by the [performance spec](2026-12-08-billing-performance-100k.md), Phase 3b: the batch is processed by a queue worker; the upload answers 202 and the batch page shows the status and, once completed, the counts. Since 2026-12-09 (Phase 13) a `failed` batch whose file is still stored can be retried, and the file of a batch failed for 30 days is purged. Released in `@dainamite/billing` 2.0.0. See As-built notes.)* |

---

## Current State (verified 2026-11-14)

- The only path to "paid": subscriber `payment_gateways.payment.captured` with `paymentId == invoice.id` flips `posted → paid`. It records no amount, so partial payments are impossible.
- `sales_invoices.paid_total_amount` / `outstanding_amount` exist. The writer sets `outstanding = net` at draft time, and Spec B moves that to `outstanding = gross` at post. Nothing reduces it.
- `lib/creditStatus.ts` already sums `outstanding` for postpaid credit exposure. It becomes accurate once payments reduce `outstanding`.
- `BillingAccountTransaction` is the **prepaid balance ledger** (`balance = SUM(amount)`). Not reused (D9).

---

## Proposed Solution (outline)

### Status model

`BillingPayment.status`:
```
unmatched ──assign account──▶ matched ──allocate──▶ partially_allocated ──▶ allocated
    │  │                         ▲                         │ un-allocate
    │  └──ignore──▶ ignored      └─────────────────────────┘
    └──convert to top-up (prepaid account)──▶ converted_to_topup
```
- `matched`: account known, `unallocated_amount = amount`
- `partially_allocated`: `0 < unallocated_amount < amount`. The remainder is account credit.
- `allocated`: `unallocated_amount = 0`
- `ignored`: excluded from credit and matching (fees, misdirected transfers). Reversible.
- `converted_to_topup`: terminal. `topup_id` points to the created `BillingTopup`. Not reversible from the payment (reverse through the prepaid adjustment flow).

Invoice side, after every allocation change: `paid_total = Σ allocations`, `outstanding = gross − paid_total`, status = `paid` if outstanding = 0, `partially_paid` if paid_total > 0, else `posted`.

### Auto-matcher (per row, pure function + one batched lookup per file)
1. **Invoice reference**: tokenise `reference`, then look up *all* candidate tokens of the whole file in **one** query against posted / partially_paid invoice numbers of the org. Hit + same currency → account = the invoice's account, allocate `min(amount, outstanding)` to the referenced invoice(s), oldest due date first.
2. Otherwise → `unmatched` with a reason: `no_reference`, `currency_mismatch` (C-D2), `invoice_already_paid`, `prepaid_account` (C-D3), `invoice_void`.
   `payer_name` / `payer_account` are stored for the operator but not used for matching (C-D1).
4. Any remainder on a matched payment → **credit auto-apply** to the account's open invoices, oldest `due_date` first (D12).

Credit auto-apply also runs when an invoice is **posted** (subscriber on `billing.invoice.posted`), consuming available credit oldest-payment-first.

### CSV format (fixed, v1)
```
date,amount,currency,reference,payer_name,payer_account
2026-11-20,123.00,PLN,"Payment for FV/2026/11/0003",ACME Sp. z o.o.,PL61109010140000071219812874
```
- UTF-8, comma-separated, header required, `.` as decimal separator. Max 5,000 rows / 2 MB per upload, processed in one request (demo-grade, D5). *(As built since 2.0.0: the upload request only checks and stores the file; matching and allocation run in the `billing-payment-imports` queue worker. See As-built notes.)* Rows with amount ≤ 0 are rejected (refunds are out of scope).
- **Duplicate guard**: `source_ref = sha256(date|amount|currency|reference|payer_account|#occurrence-in-file)`, unique per org. Re-uploading the same file yields only duplicates.

### Sample CSV (demo seed)
Generated from the seeded posted invoices, so numbers and amounts line up:

| Row | Outcome shown |
|---|---|
| Exact amount, invoice number in title | `allocated`, invoice `paid` |
| Half the amount | `allocated`, invoice `partially_paid` |
| Amount + 50, invoice number | invoice `paid`, 50 credit, auto-applied to the next open invoice |
| Two invoice numbers in one title, sum of both | both invoices `paid` |
| No reference, known customer | `unmatched` → operator **assigns to account** → credit auto-applied to the oldest open invoice |
| Invoice number of a prepaid account's top-up receipt | `unmatched` (`prepaid_account`) → **Convert to top-up** → balance credited |
| Unknown payer, junk title | `unmatched` (`no_reference`) |
| EUR payment for a PLN invoice | `unmatched` (`currency_mismatch`) |
| Same line twice | 2nd counted as duplicate (the occurrence index makes both distinct within a file. Re-upload shows duplicates.) |

### Gateway subscriber (changed)
`payment_gateways.payment.captured` → instead of flipping status directly, create a `BillingPayment` (`source=gateway`, the captured amount), allocate it to the invoice, and recompute through the same allocation service. This is the single code path for "paid" (R4.7).

### UI
- **Payments** list page (`backend/billing/payments/page.tsx`): filters for status, account, batch, date range, and an "Upload CSV" button → result summary. Detail page `payments/[id]`: payment fields, match reason, allocations table, actions (Assign account, Allocate, Un-allocate, Ignore / Restore, Convert to top-up, shown only for a prepaid account with a matching currency).
- Invoice detail: a **Payments** section (allocations with links).
- Account detail: AR summary `credit_amount` filled in (from Spec B). A **Payments** section.

---

## Data Models (draft)

### BillingPayment: `billing_payments`
Standard columns + `received_at date`, `amount numeric(18,4)`, `currency_code`, `reference text?`, `payer_name text?`, `payer_account text?`, `source text` (`csv|manual|gateway`), `import_id uuid?`, `bill_account_id uuid?`, `status text`, `unallocated_amount numeric(18,4)`, `match_reason text?`, `source_ref text` (unique per tenant+org), `external_ref text?` (gateway transaction id), `topup_id uuid?` (C-D3).
Indexes: `(tenant_id, organization_id, status)`, `(bill_account_id, status)`, `(import_id)`.

### BillingPaymentAllocation: `billing_payment_allocations`
> **Amended by [Spec D](2026-11-14-billing-credit-debit-memos.md):** build this as **`BillingAllocation` (`billing_allocations`)** with `source_type` (`payment | credit_memo`) + `source_id` instead of `payment_id`, so credit memos reuse the same allocation and credit logic.

Standard columns + `payment_id uuid`, `invoice_id uuid` (FK string to `sales_invoices`), `bill_account_id uuid`, `amount numeric(18,4)`, `currency_code`, `allocated_by text` (`auto|credit|user`), `user_id uuid?`. Soft delete = un-allocate (keeps history).

### BillingPaymentImport: `billing_payment_imports` (C-D4)
Standard columns + `file_name`, `row_count`, `counts jsonb` (`allocated, partially_allocated, matched, unmatched, duplicate, rejected`), `errors jsonb` (row → message), `user_id`.
Added 2026-12-08 (`Migration20261208000000_billing_performance`): `status text` (`queued | processing | completed | failed`, default `completed` for older rows), `error_message text?`, `source_content text?` (the file, kept until completion, never returned by the API), `progress_job_id uuid?` (framework ProgressJob).

---

## API Contracts (draft)

| Method + path | Feature |
|---|---|
| `GET /api/billing/payments` | `billing.payment.view` |
| `POST /api/billing/payments` (manual entry) | `billing.payment.manage` |
| `POST /api/billing/payments/import` (multipart CSV or JSON `{ fileName, content }`); since 2026-12-08 answers **202** `{ ok, importId, progressJobId, fileName, rowCount, status: 'queued' }`, 503 `billing.payment_import.queue_unavailable` | `billing.payment.import` |
| `GET /api/billing/payment-imports`, `/{id}` (+ `status`, `error_message`, `progress_job_id` since 2026-12-08; `/{id}` also `file_stored` since 2026-12-09) | `billing.payment.view` |
| `POST /api/billing/payment-imports/{id}/retry` (no body; since 2026-12-09) answers **202** with the same body as the upload; 404 `billing.payment_import.not_found`, 409 `billing.payment_import.not_failed` / `billing.payment_import.file_purged`, 503 `billing.payment_import.queue_unavailable` | `billing.payment.import` |
| `GET /api/billing/payments/{id}` | `billing.payment.view` |
| `POST /api/billing/payments/assign` `{ paymentId, billAccountId }` | `billing.payment.manage` |
| `POST /api/billing/payments/unassign` (inverse of assign) | `billing.payment.manage` |
| `POST /api/billing/payments/convert-to-topup` `{ paymentId, billAccountId }` | `billing.payment.manage` + `billing.topup.create` |
| `POST /api/billing/payments/allocate` `{ paymentId, allocations: [{ invoiceId, amount }] }` | `billing.payment.manage` |
| `POST /api/billing/payments/unallocate` `{ allocationId }` | `billing.payment.manage` |
| `POST /api/billing/payments/ignore` / `restore` | `billing.payment.manage` |
| `GET /api/billing/invoices/{id}` (+ `allocations[]`) | existing |

Events: `billing.payment.created`, `billing.payment.converted_to_topup`, `billing.payment.allocated`, `billing.payment.unallocated`, `billing.payment_import.completed`, `billing.invoice.paid`, `billing.invoice.partially_paid` (`events.ts`).
Commands of the import (2.0.0): `billing.payments.import` (upload), `billing.payments.import_process` (worker), `billing.payments.import_retry` (retry).
Commands are undoable: allocate ↔ un-allocate, ignore ↔ restore, assign ↔ un-assign.

---

## Implementation Plan (draft)
1. **Phase 1, model + allocation service**: entities, migration, `allocationService` (allocate / unallocate / recompute invoice / credit auto-apply) with `withAtomicFlush` and a per-account advisory lock (concurrent imports vs post). Unit tests.
2. **Phase 2, matcher + CSV import**: parser (Zod per row), batched invoice-number lookup, duplicate guard, import entity. Unit tests per sample-CSV row.
3. **Phase 3, gateway subscriber refactor** onto the allocation service. Credit apply on `billing.invoice.posted`. Convert-to-top-up command (BillingTopup with `provider_key = 'bank_transfer'`, `payment_id = BillingPayment.id`, then `captureTopup`, which is idempotent through `source_ref = topup-{paymentId}`).
4. **Phase 4, UI**: Payments list/detail, invoice and account sections, i18n en/pl.
5. **Phase 5, demo**: sample CSV generator in the seed, manual section in `billing-ui-testing.md`, Playwright flow upload → summary → invoice paid.

---

## Risks (draft)

| Risk | Mitigation |
|---|---|
| Concurrent credit auto-apply (import + post at the same time) double-spends credit | Per-account advisory lock around allocation (reuse the `tenantLock` pattern). `unallocated_amount` is updated with a guarded `UPDATE … WHERE unallocated_amount >= ?`. |
| Low auto-match rate (customers often omit the invoice number) | Accepted for v1 (C-D1). The PDF prints "Title: <invoice number>". Payer-IBAN learning is a later improvement. |
| A false-positive invoice match (a token in the title that looks like an invoice number) | Exact match on full invoice number only, currency must match, and every auto allocation can be un-allocated (undoable). |
| Large files block the request | Hard limit of 5k rows (demo-grade). Done 2026-12-08: the import runs on the `billing-payment-imports` queue worker ([performance spec](2026-12-08-billing-performance-100k.md), Phase 3b). |
| Allocations drift from the invoice amounts | Always recompute invoice amounts from `Σ allocations` (never increment). Nightly reconcile could reuse the `reconcile-prepaid-balances` worker pattern later. |

---

## Changelog
- 2026-11-14 — Skeleton + design outline from umbrella D5, D6, D9, D12, D15.
- 2026-11-14 — C-Q1..C-Q4 resolved → C-D1..C-D4 (invoice-number matching only, prepaid → unmatched + convert to top-up, import batches).
- 2026-11-14 — Allocation entity generalised to source-typed `BillingAllocation` (Spec D).
- 2026-11-14 — Amended by Spec 0 (billing-owned invoice ledger).
- 2026-12-08: C-D4 amended by the performance spec: the CSV import runs as a queued job (202 contract, import status columns, two AI tools).
- 2026-12-09: spec-keeper sync with main `f2607504` (billing 2.0.0): retry route, `file_stored`, 30-day file purge, failure handling, AI tool `billing.retry_payment_import`, the unassign and detail routes in the API table, the "one request" CSV note amended.

---

## Implementation Status

Plan: [`.ai/runs/2026-11-14-billing-payments/PLAN.md`](../runs/2026-11-14-billing-payments/PLAN.md)

| Phase | Status | PR / commit | Date | Notes |
|-------|--------|-------------|------|-------|
| Phase 1: Model + allocation service | Done | PR #97 (`418d67c`) | 2026-11-15 | `Migration20261117000000_billing_payments`; `BillingPayment`, source-typed `BillingAllocation`, `BillingPaymentImport`; `lib/allocation.ts` with the per-account advisory lock (`lib/accountLock.ts`); amounts always recomputed. Scope indexes added in `Migration20261120000000_billing_allocation_scope_indexes` (`001405e`) |
| Phase 2: Matcher + CSV import | Done | PR #97 (`418d67c`) | 2026-11-15 | `lib/paymentCsv.ts` (RFC-4180), `lib/paymentMatcher.ts`, `lib/paymentImport.ts`; one batched number lookup per file, duplicate guard with occurrence index |
| Phase 3: Commands, gateway, credit on post | Done | PR #97 (`418d67c`) | 2026-11-15 | `commands/payments.ts`; reversals are explicit inverse commands (allocate / unallocate, assign / unassign, ignore / restore), no framework undo log. `subscribers/invoice-apply-credit.ts`, `payment-captured-to-paid.ts` |
| Phase 4: UI | Done | PR #97 (`418d67c`) | 2026-11-15 | `backend/billing/payments/page.tsx`, `payments/[id]/page.tsx`, `payments/imports/[id]/page.tsx`, invoice + account Payments sections, en/pl |
| Phase 5: Demo + docs | Done | PR #97 (`418d67c`) | 2026-11-15 | `mercato billing payments-sample` CLI (`cli.ts`, from real posted invoices, not a seed). `__integration__/TC-BILL-009.spec.ts` exists and runs in the CI `integration-tests` job (updated for the 202 contract in PR #172) |
| Queued import, retry, file purge (perf spec Phases 3, 3b, 13) | Done | PR #172 (`1ed96127`, `908d64a9`, `72ebd773`, `130efd1f`); released in billing 2.0.0 (PR #158) | 2026-12-08, 2026-12-09 | `commands/payments.ts`, `lib/paymentImport.ts`, `workers/process-payment-import.ts`, `workers/purge-payment-import-files.ts`, `api/payment-imports/[id]/retry/route.ts`. Tests: `__tests__/lib/paymentImport.test.ts`, `__tests__/commands/paymentImportCommands.test.ts`, `__tests__/workers/processPaymentImport.test.ts`, `__tests__/workers/purgePaymentImportFiles.test.ts`, `__tests__/api/queuedCommandRoutes.test.ts`, `__tests__/api/paymentImportDetailRoute.test.ts` |

## As-built notes

Verified against main (bafe00d) on 2026-12-01; the import notes re-verified against main `f2607504` (billing 2.0.0) on 2026-12-09.

- **Sample CSV is a CLI, not a seed.** Umbrella R4.8 asked the demo seed to generate `payments-sample.csv`. The code ships `mercato billing payments-sample [--out <file>]` (`packages/billing/src/modules/billing/cli.ts`), which builds the file from invoices that are really posted, because the seed posts none.
- **No list page for payment imports.** An import has a detail page (`backend/billing/payments/imports/[id]/page.tsx`), linked from the payment detail page, and a list API (`GET /api/billing/payment-imports`).
- **AI tools.** Payment allocate / assign / ignore have no AI tool (billing skill, "Known gaps"). Import has them since 2026-12-08: `billing.import_payments` (confirm-required mutation, `ai-tools/mutation-pack.ts`), `billing.get_payment_import` (read, `ai-tools/payments-ledger-pack.ts`) and, since 2026-12-09, `billing.retry_payment_import` (mutation, destructive, approval card with the file, rows and failure reason; features `billing.payment.import` + `billing.payment.view`). All three are in the billing agent's `allowedTools` (`ai-agents.ts`).
- **The import is a queued job (2026-12-08, perf/billing-100k).** The spec's synchronous contract (the upload returns `{ importId, fileName, rowCount, counts, errors[] }` and the dialog shows the counts) no longer holds. `POST /api/billing/payments/import` parses the file (a broken file still answers 400 / 413 at once), stores the batch as `queued` with the file text, opens a framework ProgressJob when `progressService` is in DI (`lib/progressJob.ts`), enqueues it on `billing-payment-imports` and answers **202** `{ ok, importId, progressJobId, fileName, rowCount, status: 'queued' }`. Commands: `billing.payments.import` (upload side; `enqueue: false` stores only) and `billing.payments.import_process` (run by `workers/process-payment-import.ts`, concurrency 1), which emits `billing.payment.created`, the allocation events and `billing.payment_import.completed` after its writes commit. The upload dialog shows the queued batch and opens its page; the import page shows the status and reloads on the progress job's lifecycle events. Duplicate guard unchanged (`source_ref`), now also enforced by `ON CONFLICT` on `billing_payments_source_ref_uq`. Why: a 4,902-row file took 372 s in one request on the 100k load test. Details: [`2026-12-08-billing-performance-100k.md`](2026-12-08-billing-performance-100k.md), Phase 3b and its As-built notes.
- **Failure, retry and file purge (2026-12-09, PR #172 Phase 13; released in billing 2.0.0).** The spec had no failure path. As built:
  - An exception in processing sets the batch `failed` with `error_message` and **keeps** `source_content`; the command rethrows so the queue retry resumes the same batch (the claim accepts `queued`, `processing` and `failed` while the file is stored). Rows a previous attempt stored are settled, not counted as duplicates, and the allocation effects of payments an earlier attempt settled are rebuilt, so their events are not lost (`lib/paymentImport.ts`).
  - When the progress job cannot be opened or the job cannot be enqueued (upload or retry), the batch and its job end `failed` with the file kept and the call answers 503 `billing.payment_import.queue_unavailable` (`queueImportProcessing` in `commands/payments.ts`).
  - Operator retry: `POST /api/billing/payment-imports/{id}/retry` (command `billing.payments.import_retry`, `requeueFailedImport`: one guarded UPDATE `failed` -> `queued` when `source_content IS NOT NULL`) opens a new progress job and enqueues the batch. `GET /api/billing/payment-imports/{id}` returns `file_stored` (`source_content IS NOT NULL`); the list route does not. The import page (`backend/billing/payments/imports/[id]/page.tsx`) shows "Retry import" with a confirm dialog for a failed batch whose file is stored, and asks to upload the file again when it is gone.
  - File purge: a daily tenant schedule row `purge-import-files` (queue `billing-purge-payment-import-files`, cron `0 4 * * *` UTC, `lib/billingSchedules.ts`) runs `workers/purge-payment-import-files.ts` (`billing:purge-payment-import-files`, concurrency 1), which clears `source_content` of batches `failed` with `updated_at` older than `FAILED_IMPORT_FILE_RETENTION_DAYS` (30) and of deleted batches (`purgeFailedImportFiles`, one UPDATE). Such a batch answers 409 `billing.payment_import.file_purged` on retry. A completed batch clears its file itself; queued and processing batches keep it.
  - Separate worker processes need `billing-payment-imports` and `billing-purge-payment-import-files` (`packages/billing/MIGRATION.md`, 2.0.0).
- **Wallet payments (2026-12-10, PR #177).** A second way in for payments: `POST /api/billing/wallet-payments` (`commands/walletPayments.ts`) records a `BillingPayment` for a prepaid account, settles its open invoices first and credits the rest to the wallet (status `converted_to_topup` when it funds the wallet). Since 2026-12-14 `externalReference` is optional. Specified in [`2026-12-10-billing-prepaid-funding-lifecycle.md`](2026-12-10-billing-prepaid-funding-lifecycle.md) (UC-B5) and [`2026-12-14-walix-initial-build-feedback.md`](2026-12-14-walix-initial-build-feedback.md) (B2). The CSV import and allocation rules of this spec are unchanged. The customer Billing tab lists payments with a `customerId` / `customerKind` filter ([Walix iteration 3](2026-12-15-walix-iteration-3-feedback.md), B4).
