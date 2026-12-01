---
name: billing-documents
description: "Billing-owned documents in `@dainamite/billing`: draft and posted invoices, draft line edits with audit, posting, gap-free numbering and number masks, VAT (net / gross price basis), due date and overdue, invoice PDF (frozen at post), email sending and auto-send, invoice languages, credit and debit memos, receipts, seller / bank / terms settings, GDPR account export. Load when a task touches `billing_invoices`, `billing_invoice_lines`, `billing_document_sequences`, `billing_settings`, `/api/billing/invoices/*`, `/api/billing/settings*` or `/backend/config/billing`."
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
| Numbering, masks, gap-free claim at post | `BL/lib/numbering.ts` |
| Document types and parties | `BL/lib/documentTypes.ts`, `BL/lib/documentParties.ts` |
| Due date, overdue | `BL/lib/dueDate.ts`, `BL/lib/overdue.ts` |
| Settings resolution | `BL/lib/billingSettings.ts`, seed `BL/lib/seeds/sellerSettings.ts` |
| PDF model, template, frozen attachment | `BL/lib/pdf/invoiceModel.ts`, `BL/lib/pdf/invoiceTemplate.ts`, `BL/lib/pdf/invoicePdf.ts`, `BL/lib/pdf/attachmentStore.ts`, fonts in `BL/lib/pdf/fonts/` |
| Email delivery log | `BL/lib/invoiceDelivery.ts`, `BL/lib/invoiceLanguages.ts` |
| Memo guards | `BL/lib/memoGuards.ts` |
| Commands | `BL/commands/invoices.ts` (`billing.invoices.post`, `edit_draft_line`, `add_draft_line`, `remove_draft_line`, `wipe_test`, `send`), `BL/commands/memos.ts` (`create_memo`, `delete_draft`), `BL/commands/settings.ts` |
| Routes | `BL/api/invoices/route.ts`, `BL/api/invoices/[id]/route.ts`, `BL/api/invoices/[id]/pdf/route.ts`, `BL/api/invoices/[id]/send/route.ts`, `BL/api/invoices/[id]/memos/route.ts`, `BL/api/invoices/{post,add-line,edit-line,remove-line,delete-draft}/route.ts`, `BL/api/settings/route.ts`, `BL/api/settings/number-preview/route.ts`, `BL/api/export/account/[id]/route.ts` |
| Subscribers | `BL/subscribers/invoice-auto-send.ts`, `credit-memo-auto-send.ts`, `debit-memo-auto-send.ts`, `invoice-apply-credit.ts`, `debit-memo-apply-credit.ts` |
| UI | `BL/backend/billing/invoices/` (list + `[id]`), `BL/backend/config/billing/`, `BL/components/InvoicesTable.tsx`, `LineFormDialog.tsx`, `CreateMemoDialog.tsx`, `InvoiceLineExtras.tsx`, `AccountInvoicesSection.tsx` |
| AI tools | `BL/ai-tools/invoices-pack.ts` (`billing.list_invoices`, `billing.get_invoice`; reads only) |

## Invariants

- **Post** (`BL/commands/invoices.ts`) refuses non-drafts, test-run drafts (`billing.invoice.test_run`) and incomplete seller settings. In one transaction it claims the next number of the series (`invoice`, `credit_memo`, `receipt`), freezes the buyer and seller snapshots, sets `issue_date`, `due_date` (issue date + payment terms), `outstanding = total_gross`, `status = posted`, and keeps the old `DRAFT-...` number in `metadata.draft_number`.
- **After commit:** the PDF is frozen as an attachment (best effort), then `billing.invoice.posted`, one `billing.invoice.line_posted` per line, then the credit events.
- **Numbers are gap-free.** The counter row `(tenant, org, series, scope_key)` is claimed by an upsert inside the post transaction. A rollback releases it. Unposted drafts carry a temporary number and consume no sequence.
- **Posted documents are never edited, deleted or voided.** Corrections: `billing.invoices.create_memo` creates a draft credit or debit memo against a posted, partially paid or paid invoice. A reason is required. Memo amounts are stored positive, and a credit memo without lines credits the whole invoice. Memos are posted through the same post command.
- **Draft line edits** write a `BillingDraftInvoiceEdit` audit row (before / after JSON).
- **VAT.** `tax_rate` is snapshotted from the item. `price_basis = gross` keeps the typed gross exact on the document. Tiered usage rates are always net. Rounding is per line, and totals are sums of rounded lines.
- **Auto-send** is persistent and idempotent: a redelivered event finds the `sent` entry in `metadata.deliveries` and does nothing. Receipts, test documents and placeholder emails are skipped. Failures are logged as `failed` and not retried automatically.
- **Credit auto-apply on post** spends the account's unapplied credit on open receivables, oldest due date first (see [`payments`](../payments/SKILL.md)).
- **Invoice list and detail use hand-written SQL.** Engine-written documents have no query-index entries.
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
yarn test packages/billing/src/modules/billing/__tests__/lib/vat.test.ts
yarn test packages/billing/src/modules/billing/__tests__/lib/lineAmounts.test.ts
yarn test packages/billing/src/modules/billing/__tests__/lib/invoiceDelivery.test.ts
yarn test packages/billing/src/modules/billing/__tests__/lib/pdf
```

Integration: `TC-BILL-006` (ledger), `TC-BILL-007` (VAT, due date, PDF),
`TC-BILL-008` (email), `TC-BILL-010` (memos), `TC-BILL-013` (gross basis).
Missing: unit tests for `commands/settings.ts`, `lib/documentParties.ts`, the
memo auto-send and debit-memo credit subscribers.

## Related docs

- [`.ai/specs/2026-11-14-billing-standalone-invoice-ledger.md`](../../../specs/2026-11-14-billing-standalone-invoice-ledger.md) (Spec 0)
- [`.ai/specs/2026-11-14-billing-invoice-documents.md`](../../../specs/2026-11-14-billing-invoice-documents.md) (Spec B)
- [`.ai/specs/2026-11-14-billing-credit-debit-memos.md`](../../../specs/2026-11-14-billing-credit-debit-memos.md) (Spec D)
- [`.ai/specs/2026-11-15-billing-multi-language.md`](../../../specs/2026-11-15-billing-multi-language.md)
- [`manuals/billing-ui-testing.md`](../../../../manuals/billing-ui-testing.md)
- [`packages/billing/MIGRATION.md`](../../../../packages/billing/MIGRATION.md) "Spec 0", "Spec B", "Spec D" sections
