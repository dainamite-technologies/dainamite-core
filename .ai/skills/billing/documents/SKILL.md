---
name: billing-documents
description: "Billing-owned documents in `@dainamite/billing`: draft and posted invoices, draft line edits with audit, posting (single, and bulk for a run's drafts), gap-free numbering and number masks, VAT (net / gross price basis), due date and overdue, invoice PDF (frozen after post by a queue worker), email sending and auto-send, invoice languages, credit and debit memos, receipts, seller / bank / terms settings, GDPR account export. Load when a task touches `billing_invoices`, `billing_invoice_lines`, `billing_document_sequences`, `billing_settings`, `/api/billing/invoices/*`, `/api/billing/settings*` or `/backend/config/billing`."
---

# Billing: Invoices, Memos and Settings

Read the parent [`billing`](../SKILL.md) skill first (invariants 6, 7, 11, 12).
`BL` = `packages/billing/src/modules/billing`.

## Purpose

Billing owns its documents (Spec 0). It does **not** use core `sales`
invoices, whatever the README or `xd-249-billing-spec.md` say. Runs write
drafts, operators edit and post them, and corrections are memos.

## Canonical files

| Concern | File |
|---|---|
| Entities | `BL/data/entities.ts`: `BillingInvoice`, `BillingInvoiceLine`, `BillingDraftInvoiceEdit`, `BillingDocumentSequence`, `BillingSettings` |
| Draft writer (runs and manual lines) | `BL/lib/invoiceWriter.ts`, `BL/lib/lineAmounts.ts`, `BL/lib/linePeriod.ts` |
| VAT arithmetic (half-up, `net + tax = gross` exact) | `BL/lib/vat.ts`, `BL/lib/money.ts` |
| Numbering, masks, gap-free claim at post (`claimDocumentNumber`, bulk `claimDocumentNumbers`) | `BL/lib/numbering.ts` |
| Bulk post of a run's drafts, events of a post (shared with the single post) | `BL/lib/bulkPostDrafts.ts`, `BL/lib/invoicePostEvents.ts` |
| Document types and parties | `BL/lib/documentTypes.ts`, `BL/lib/documentParties.ts` |
| Due date, overdue, issue date of a post (`todayUtc`) | `BL/lib/dueDate.ts`, `BL/lib/overdue.ts` |
| Translated invoice status (invoice list, detail header; literal i18n keys `billing.invoices.status.*`, an unknown value humanised, never raw) | `BL/lib/invoiceStatusLabel.ts` (`invoiceStatusLabel`) |
| Settings resolution | `BL/lib/billingSettings.ts`, seed `BL/lib/seeds/sellerSettings.ts` |
| PDF model, template, frozen attachment | `BL/lib/pdf/invoiceModel.ts`, `BL/lib/pdf/invoiceTemplate.ts`, `BL/lib/pdf/invoicePdf.ts`, `BL/lib/pdf/attachmentStore.ts`, fonts in `BL/lib/pdf/fonts/` |
| PDF freeze queue (`queueInvoicePdfFreeze`, batch `queueInvoicePdfFreezes` on one queue connection) and worker | `BL/lib/pdf/freezeQueue.ts`, `BL/workers/freeze-invoice-pdf.ts` (queue `billing-freeze-invoice-pdf`) |
| Email delivery log | `BL/lib/invoiceDelivery.ts`, `BL/lib/invoiceLanguages.ts`, `BL/lib/invoiceDeliveryStatus.ts` (list `delivery_status` + `delivery` filter SQL) |
| Memo guards | `BL/lib/memoGuards.ts` |
| Commands | `BL/commands/invoices.ts` (`billing.invoices.post`, `edit_draft_line`, `add_draft_line`, `remove_draft_line`, `wipe_test`, `send`), `BL/commands/memos.ts` (`create_memo`, `delete_draft`), `BL/commands/settings.ts` |
| Routes | `BL/api/invoices/route.ts`, `BL/api/invoices/[id]/route.ts`, `BL/api/invoices/[id]/pdf/route.ts`, `BL/api/invoices/[id]/send/route.ts`, `BL/api/invoices/[id]/memos/route.ts`, `BL/api/invoices/{post,add-line,edit-line,remove-line,delete-draft}/route.ts`, `BL/api/settings/route.ts`, `BL/api/settings/number-preview/route.ts`, `BL/api/export/account/[id]/route.ts` |
| Subscribers | `BL/subscribers/invoice-auto-send.ts`, `credit-memo-auto-send.ts`, `debit-memo-auto-send.ts`, `invoice-apply-credit.ts`, `debit-memo-apply-credit.ts`, `invoice-send-failed-notify.ts`, `invoice-sent-clear-notify.ts` |
| UI | `BL/backend/billing/invoices/` (list + `[id]`), `BL/backend/config/billing/`, `BL/components/InvoicesTable.tsx` (pinned by `billAccountId`, or by `customerId` + `customerKind` on the customer Billing tab, where test runs are always left out), `LineFormDialog.tsx`, `CreateMemoDialog.tsx`, `InvoiceLineExtras.tsx`, `AccountInvoicesSection.tsx` |
| AI tools | `BL/ai-tools/invoices-pack.ts` (`billing.list_invoices`, `billing.get_invoice`; reads only), `BL/ai-tools/mutation-pack.ts` (`billing.post_bill_run_drafts`, posts a real run's drafts batch by batch) |

## Invariants

- **Post** (`BL/commands/invoices.ts`) refuses non-drafts, test-run drafts (`billing.invoice.test_run`) and incomplete seller settings. In one transaction it claims the next number of the series (`invoice`, `credit_memo`, `receipt`), freezes the buyer and seller snapshots, sets `issue_date`, `due_date` (issue date + payment terms), `outstanding = total_gross`, `status = posted`, and keeps the old `DRAFT-...` number in `metadata.draft_number`.
- **After commit:** one job is enqueued on `billing-freeze-invoice-pdf` (invoices and memos), then `billing.invoice.posted`, one `billing.invoice.line_posted` per line, then the credit events. The post never renders the PDF (perf spec 2026-12-08, Phase 7). The worker `BL/workers/freeze-invoice-pdf.ts` renders and stores it; it is idempotent (already frozen, deleted, draft or test = no-op) and needs a queue worker process (`mercato queue worker --all`, or `yarn mercato queue worker billing-freeze-invoice-pdf`). An enqueue failure is logged and never fails the post.
- **PDF freeze race:** a download or the auto-send (`getInvoicePdf`) that comes before the worker renders and freezes the PDF itself. `freezeInvoicePdf` claims `pdf_attachment_id` with a conditional update; the loser deletes the attachment it stored (`deleteAttachment`) and returns the winner's id, so there is never an orphan file and every reader gets the same frozen PDF. Do not read `pdf_attachment_id` right after a post and expect it set.
- **Numbers are gap-free.** The counter row `(tenant, org, series, scope_key)` is claimed by an upsert inside the post transaction. A rollback releases it. Unposted drafts carry a temporary number and consume no sequence. `claimDocumentNumbers(em, scope, series, mask, issueDate, count)` reserves `count` consecutive numbers with ONE upsert (`next_value + count`, returns `firstSeq`); `claimDocumentNumber` is now that with `count = 1`, same result shape.
- **Bulk post of a run's drafts** (perf spec 2026-12-08, Phase 11; `BL/lib/bulkPostDrafts.ts`). `billing.runs.post_drafts` (`BL/commands/runs.ts`) reads the settings once per batch and calls `postDraftsInBulk`: ONE transaction re-reads the drafts row-locked (`draft`, not test, `invoice` only; a draft gone meanwhile is `billing.invoice.not_draft`, a missing account `billing.invoice.account_missing`), reads the accounts in one query, takes every per-account advisory lock in one statement with sorted keys (`lockAccounts` in `BL/lib/accountLock.ts`, same key as `withAccountLock`, so bulk and single posts serialize and two bulk callers cannot deadlock), locks the rows in id order but claims the numbers in the caller's draft order, bill date then id (`claimDocumentNumbers`), sets every field the single post sets, one flush. After the commit, never throwing (the batch is posted; failures are logged per invoice or account): one queue for all PDF freezes (`queueInvoicePdfFreezes`), one line read for the batch, the same `posted` + `line_posted` events per invoice (`emitInvoicePostedEvents`, `BL/lib/invoicePostEvents.ts`, shared with the single post), then the postpaid credit crossing once per account with the outstanding of its invoices in posting order (`buildPostpaidCreditCrossingEvents` takes `string | string[]` and checks invoice by invoice: a sum alone can miss a near-limit crossing). Credit auto-apply and auto-send still run, from their `billing.invoice.posted` subscribers.
- **Bulk post fallback.** The batch goes one by one through `billing.invoices.post` (old behaviour, per-invoice errors such as `billing.invoice.number_conflict`) when `postDraftsInBulk` returns null (any error rolls back the whole bulk transaction) or when `singlePostIsIntercepted()` sees a command interceptor whose `targetCommand` matches `billing.invoices.post` (the bulk path would bypass it). Incomplete seller settings skip the bulk path: the first single post fails and the batch stops (`stoppedReason`). A change to the single post (new field, new check, new after-commit effect) must be made in `postDraftsInBulk` too, or the two paths drift; `bulkPostDrafts.test.ts` pins the field list.
- **Posted documents are never edited, deleted or voided.** Corrections: `billing.invoices.create_memo` creates a draft credit or debit memo against a posted, partially paid or paid invoice. A reason is required. Memo amounts are stored positive, and a credit memo without lines credits the whole invoice. Memos are posted through the same post command.
- **Draft line edits** write a `BillingDraftInvoiceEdit` audit row (before / after JSON).
- **VAT.** `tax_rate` is snapshotted from the item. `price_basis = gross` keeps the typed gross exact on the document. Tiered usage rates are always net. Rounding is per line, and totals are sums of rounded lines.
- **Auto-send** is persistent and idempotent: a redelivered event finds the `sent` entry in `metadata.deliveries` and does nothing. Receipts, test documents and placeholder emails are skipped. Failures are logged as `failed` and not retried automatically.
- **Delivery state is a rollup column** (2026-12-17). `billing_invoices.delivery_status` (`sent` once any attempt was accepted, else `failed`; null before the first attempt) is written ONLY by `appendDelivery` (`BL/lib/invoiceDelivery.ts`) in the same UPDATE as the `metadata.deliveries` entry; anything else that appends to the log must set it too. Indexed (`billing_invoices_delivery_idx`). The list maps it to `not_sent` / `sent` / `failed` (`null` for drafts, test documents and top-up receipts) and filters on it (`BL/lib/invoiceDeliveryStatus.ts`, SQL without placeholders). It is not part of `status` (payment lifecycle). `sent` = accepted by the provider; bounces are not tracked (OM `sendEmail()` returns no provider message id). A failed AUTO send notifies `billing.invoice.send` users (`invoice-send-failed-notify.ts`, notification type `billing.invoice.send_failed`, one per invoice via `groupKey`); email-not-set-up errors (`isEmailSetupError`) collapse into one per organization (source `billing:invoice_email_setup`); manual sends are not notified; a later successful send deletes both (`invoice-sent-clear-notify.ts`, source `billing:invoice_delivery`).
- **Credit auto-apply on post** spends the account's unapplied credit on open receivables, oldest due date first (see [`payments`](../payments/SKILL.md)).
- **Invoice list and detail use hand-written SQL.** Engine-written documents have no query-index entries. The list sorts by `created_at DESC` (index `billing_invoices_created_idx`) and `search` is an OR over the visible columns (number, account name, dates, amounts, status words; `BL/lib/listSearch.ts`), so the GIN trigram index `billing_invoices_number_trgm_idx` alone does not serve it. Both indexes come from `BL/migrations/Migration20261208000000_billing_performance.ts`, which needs the `pg_trgm` extension. A new sort or filter on this list needs its own index: at 100k accounts the table holds close to a million rows. An invalid query (for example `pageSize` over 100) answers 400 `Invalid query` with the Zod issues, not 500.
- **Languages** come from `invoiceLanguages.ts` (`en`, `es`, `de`, `pl` today; `MIGRATION.md` Spec E still says `en`, `pl`). Unsupported codes are rejected. The connector falls back to `en`.

## Traps

- Seller settings must be complete before any post. Integration specs seed them with `BL/__integration__/sellerSettings.ts`.
- `BL/api/test-invoices/wipe/route.ts` hard-deletes test documents (`metadata.test_run = true`) only. Never point it at real data.
- The PDF fonts are a subset (`packages/billing/scripts/embed-pdf-fonts.mjs`). A new language with new glyphs needs the fonts embedded again.

## Tests to run

```bash
yarn test packages/billing/src/modules/billing/__tests__/commands/invoices.test.ts
yarn test packages/billing/src/modules/billing/__tests__/commands/memos.test.ts
yarn test packages/billing/src/modules/billing/__tests__/lib/invoiceWriter.test.ts
yarn test packages/billing/src/modules/billing/__tests__/lib/numbering.test.ts
yarn test packages/billing/src/modules/billing/__tests__/lib/bulkPostDrafts.test.ts
yarn test packages/billing/src/modules/billing/__tests__/commands/runsPostDrafts.test.ts
yarn test packages/billing/src/modules/billing/__tests__/lib/accountLock.test.ts
yarn test packages/billing/src/modules/billing/__tests__/lib/accountStatus.test.ts
yarn test packages/billing/src/modules/billing/__tests__/lib/vat.test.ts
yarn test packages/billing/src/modules/billing/__tests__/lib/invoiceStatusLabel.test.ts
yarn test packages/billing/src/modules/billing/__tests__/lib/dueDate.test.ts
yarn test packages/billing/src/modules/billing/__tests__/lib/lineAmounts.test.ts
yarn test packages/billing/src/modules/billing/__tests__/lib/invoiceDelivery.test.ts
yarn test packages/billing/src/modules/billing/__tests__/lib/pdf
yarn test packages/billing/src/modules/billing/__tests__/workers/freezeInvoicePdf.test.ts
```

Integration: `TC-BILL-006` (ledger), `TC-BILL-007` (VAT, due date, PDF),
`TC-BILL-008` (email), `TC-BILL-010` (memos), `TC-BILL-013` (gross basis).
Missing: unit tests for `commands/settings.ts` (beyond the schedule part),
`lib/documentParties.ts` (only used as the expected value in
`bulkPostDrafts.test.ts`), the memo auto-send and debit-memo credit
subscribers, and a Playwright test of "Post invoices" on a run.

## Related docs

- [`.ai/specs/2026-11-14-billing-standalone-invoice-ledger.md`](../../../specs/2026-11-14-billing-standalone-invoice-ledger.md) (Spec 0)
- [`.ai/specs/2026-11-14-billing-invoice-documents.md`](../../../specs/2026-11-14-billing-invoice-documents.md) (Spec B)
- [`.ai/specs/2026-11-14-billing-credit-debit-memos.md`](../../../specs/2026-11-14-billing-credit-debit-memos.md) (Spec D)
- [`.ai/specs/2026-11-15-billing-multi-language.md`](../../../specs/2026-11-15-billing-multi-language.md)
- [`.ai/specs/2026-12-08-billing-performance-100k.md`](../../../specs/2026-12-08-billing-performance-100k.md) (Phase 7 PDF freeze queue, Phase 11 bulk post of a run's drafts)
- [`manuals/billing-ui-testing.md`](../../../../manuals/billing-ui-testing.md)
- [`packages/billing/MIGRATION.md`](../../../../packages/billing/MIGRATION.md) "Spec 0", "Spec B", "Spec D" sections
